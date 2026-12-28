"""
src/quant/darwin/edge_memory.py — Empirical Edge Memory, Bleeder Auto-Quarantine & Win-Lift Proof.

Closes the feedback loop between real trading outcomes and Darwin Natural Selection:
1. Reads strictly READ-ONLY from settled fleet ledgers:
     - `data/live_audit_summary.json` (exchange-settled LIVE trades -> 10x authority)
     - `data/lessons.db -> trade_outcomes` (LIVE trades -> 10x authority)
     - `data/unified_trade_ledger.db -> unified_trade_ledger` (realism-v3 fleet trades -> 1x / 10x LIVE)
     - `data/tiger_trades.db -> tiger_trades`
2. Computes strict-Decimal per-symbol Win Rate, Profit Factor, Expectancy, Consecutive Loss Streak,
   Fee-Killed Win Count, and Empirical Edge Multiplier in [0.25, 1.45].
3. Auto-Quarantines Chronic Bleeders (`>= 3` consecutive recent net losses OR `>= 8` trades with
   `WR < 40%` and negative expectancy) — with manual Pin / Ban / Unban overrides persisted cleanly.
4. Computes the Empirical Win-Lift Proof Scoreboard (Fleet WR & Expectancy WITH vs. WITHOUT Darwin
   bleeder filtering) so `/darwin-arena` proves empirically whether Darwin increases wins.

Strictly adheres to AGENTS.md Invariant #1 (Zero Float Financial Math with Decimal).
"""

from __future__ import annotations

from dataclasses import dataclass, field
import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import logging
import os
import sqlite3
import threading
import time
from typing import Any, Dict, List, Optional, Set, Tuple


logger = logging.getLogger("kronos.darwin.edge_memory")

ZERO = Decimal("0")
ONE = Decimal("1")
Q4 = Decimal("0.0001")
Q2 = Decimal("0.01")
LIVE_WEIGHT = Decimal("10.0")
PAPER_WEIGHT = Decimal("1.0")


def _dec(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


@dataclass
class _OutcomePoint:
    ts_sort: str
    symbol: str
    bot_id: str
    is_live: bool
    net_ret_pct: Decimal
    gross_ret_pct: Optional[Decimal] = None

    @property
    def fee_killed(self) -> bool:
        return self.gross_ret_pct is not None and self.gross_ret_pct > ZERO and self.net_ret_pct <= ZERO


@dataclass(frozen=True)
class SymbolEdgeProfile:
    """Empirical performance & quarantine verdict for a single symbol across the fleet."""
    symbol: str
    total_trades: int
    live_trades: int
    wins: int
    losses: int
    win_rate_pct: Decimal
    profit_factor: Decimal
    expectancy_pct: Decimal
    weighted_expectancy_pct: Decimal
    consecutive_losses: int
    fee_killed_count: int
    edge_multiplier: Decimal        # Scales Darwin physics Opportunity Score S_i in [0.25, 1.45]
    auto_quarantined: bool
    quarantine_reason: str
    manual_status: str = "AUTO"     # "AUTO" | "PINNED" | "BANNED" | "UNBANNED"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "symbol": self.symbol,
            "total_trades": self.total_trades,
            "live_trades": self.live_trades,
            "wins": self.wins,
            "losses": self.losses,
            "win_rate_pct": str(self.win_rate_pct),
            "profit_factor": str(self.profit_factor),
            "expectancy_pct": str(self.expectancy_pct),
            "weighted_expectancy_pct": str(self.weighted_expectancy_pct),
            "consecutive_losses": self.consecutive_losses,
            "fee_killed_count": self.fee_killed_count,
            "edge_multiplier": str(self.edge_multiplier),
            "auto_quarantined": self.auto_quarantined,
            "quarantine_reason": self.quarantine_reason,
            "manual_status": self.manual_status,
        }


class DarwinEmpiricalEdgeMemory:
    """
    Thread-safe read-only empirical outcome aggregator & Bleeder Quarantine Governor.
    Refreshes lazily (default every 60s) so live WS ticks stay sub-millisecond.
    """

    def __init__(
        self,
        data_dir: str = "data",
        controls_path: Optional[str] = None,
        refresh_interval_sec: float = 60.0,
        loss_streak_quarantine_threshold: int = 3,
        chronic_min_trades: int = 8,
        chronic_max_wr_pct: Decimal = Decimal("40.0"),
    ):
        self.data_dir = data_dir
        self.controls_path = controls_path or os.path.join(data_dir, "darwin_controls.json")
        self.refresh_interval_sec = max(5.0, float(refresh_interval_sec))
        self.loss_streak_threshold = max(2, int(loss_streak_quarantine_threshold))
        self.chronic_min_trades = max(4, int(chronic_min_trades))
        self.chronic_max_wr_pct = chronic_max_wr_pct

        self._lock = threading.Lock()
        self._last_refresh_sec: float = 0.0
        self._profiles: Dict[str, SymbolEdgeProfile] = {}
        self._win_lift_proof: Dict[str, Any] = {}
        self._sources_loaded: List[str] = []

        # Persisted operator controls
        self.pinned_symbols: Set[str] = set()
        self.banned_symbols: Set[str] = set()
        self.unbanned_symbols: Set[str] = set()
        self.per_bot_modes: Dict[str, str] = {}
        # Per-bot operator-pushed asset pins with TTL: {bot_id: {symbol: {"pinned_at_utc", "expires_at_ts", "ttl_hours", "source"}}}
        self.bot_pins: Dict[str, Dict[str, Dict[str, Any]]] = {}
        self._load_controls()

    # ------------------------------------------------------------------
    # Persisted Controls (Pin / Ban / Unban / Per-Bot ENFORCE-ADVISORY)
    # ------------------------------------------------------------------
    def _load_controls(self) -> None:
        if not os.path.exists(self.controls_path):
            return
        try:
            with open(self.controls_path, "r", encoding="utf-8") as f:
                raw = json.load(f)
            self.pinned_symbols = {str(s).upper() for s in (raw.get("pinned_symbols") or [])}
            self.banned_symbols = {str(s).upper() for s in (raw.get("banned_symbols") or [])}
            self.unbanned_symbols = {str(s).upper() for s in (raw.get("unbanned_symbols") or [])}
            self.per_bot_modes = {
                str(k).upper(): str(v).upper()
                for k, v in (raw.get("per_bot_modes") or {}).items()
                if str(v).upper() in ("ENFORCE", "ADVISORY")
            }
            raw_bp = raw.get("bot_pins") or {}
            loaded_bp: Dict[str, Dict[str, Dict[str, Any]]] = {}
            now_ts = time.time()
            for bid, sym_map in raw_bp.items():
                if not isinstance(sym_map, dict):
                    continue
                b_u = str(bid).upper()
                kept: Dict[str, Dict[str, Any]] = {}
                for sym, meta in sym_map.items():
                    if not isinstance(meta, dict):
                        continue
                    exp = float(meta.get("expires_at_ts") or 0.0)
                    if exp > now_ts:
                        kept[str(sym).upper()] = dict(meta)
                if kept:
                    loaded_bp[b_u] = kept
            self.bot_pins = loaded_bp
        except Exception as exc:
            logger.debug("Darwin controls load notice: %s", exc)

    def _save_controls(self) -> None:
        try:
            parent = os.path.dirname(self.controls_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            payload = {
                "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "pinned_symbols": sorted(self.pinned_symbols),
                "banned_symbols": sorted(self.banned_symbols),
                "unbanned_symbols": sorted(self.unbanned_symbols),
                "per_bot_modes": dict(sorted(self.per_bot_modes.items())),
                "bot_pins": {k: dict(sorted(v.items())) for k, v in sorted(self.bot_pins.items()) if v},
            }
            tmp = f"{self.controls_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.controls_path)
        except Exception as exc:
            logger.debug("Darwin controls save notice: %s", exc)

    def set_symbol_action(self, symbol: str, action: str) -> Dict[str, Any]:
        """Operator override: PIN | BAN | UNBAN | RESET."""
        sym = str(symbol or "").strip().upper()
        act = str(action or "").strip().upper()
        if not sym:
            raise ValueError("symbol is required.")
        if act not in ("PIN", "BAN", "UNBAN", "RESET"):
            raise ValueError("action must be PIN, BAN, UNBAN, or RESET.")
        with self._lock:
            self.pinned_symbols.discard(sym)
            self.banned_symbols.discard(sym)
            self.unbanned_symbols.discard(sym)
            if act == "PIN":
                self.pinned_symbols.add(sym)
                self.unbanned_symbols.add(sym)
            elif act == "BAN":
                self.banned_symbols.add(sym)
            elif act == "UNBAN":
                self.unbanned_symbols.add(sym)
            self._save_controls()
            self._last_refresh_sec = 0.0
        self.refresh(force=True)
        prof = self.get_profile(sym)
        return {"symbol": sym, "action": act, "profile": prof.to_dict() if prof else None}

    def set_bot_mode(self, bot_key: str, mode: str) -> str:
        bk = str(bot_key or "").strip().upper()
        m = str(mode or "").strip().upper()
        if m not in ("ENFORCE", "ADVISORY"):
            raise ValueError("mode must be ENFORCE or ADVISORY.")
        with self._lock:
            self.per_bot_modes[bk] = m
            self._save_controls()
        return m

    def get_bot_mode(self, bot_key: str, default_mode: str = "ADVISORY") -> str:
        bk = str(bot_key or "").strip().upper()
        with self._lock:
            return self.per_bot_modes.get(bk, default_mode.upper())

    def set_bot_pin(self, bot_id: str, symbol: str, ttl_hours: float = 4.0) -> Dict[str, Any]:
        """Persist a TTL-bounded operator push (`OPERATOR_PUSH`) for one `(bot_id, symbol)` pair."""
        bid = str(bot_id or "").strip().upper()
        sym = str(symbol or "").strip().upper()
        ttl = max(0.5, min(24.0, float(ttl_hours)))
        if not bid or not sym:
            raise ValueError("bot_id and symbol are required.")
        now_ts = time.time()
        entry = {
            "symbol": sym,
            "bot_id": bid,
            "source": "OPERATOR_PUSH",
            "ttl_hours": ttl,
            "pinned_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "expires_at_ts": now_ts + (ttl * 3600.0),
        }
        with self._lock:
            self.bot_pins.setdefault(bid, {})[sym] = entry
            self._save_controls()
        return dict(entry)

    def remove_bot_pin(self, bot_id: str, symbol: str) -> bool:
        """Remove an operator push pin for `(bot_id, symbol)`."""
        bid = str(bot_id or "").strip().upper()
        sym = str(symbol or "").strip().upper()
        removed = False
        with self._lock:
            if bid in self.bot_pins and sym in self.bot_pins[bid]:
                del self.bot_pins[bid][sym]
                if not self.bot_pins[bid]:
                    del self.bot_pins[bid]
                removed = True
                self._save_controls()
        return removed

    def get_active_bot_pins(self, bot_id: Optional[str] = None, now_ts: Optional[float] = None) -> Dict[str, Any]:
        """Returns non-expired operator push pins (pruning any expired TTL pins automatically)."""
        ts = now_ts if now_ts is not None else time.time()
        pruned = False
        with self._lock:
            for bid in list(self.bot_pins.keys()):
                sym_map = self.bot_pins[bid]
                for sym in list(sym_map.keys()):
                    if float(sym_map[sym].get("expires_at_ts") or 0.0) <= ts:
                        del sym_map[sym]
                        pruned = True
                if not sym_map:
                    del self.bot_pins[bid]
                    pruned = True
            if pruned:
                self._save_controls()
            if bot_id is not None:
                return dict(self.bot_pins.get(str(bot_id).strip().upper(), {}))
            return {k: dict(v) for k, v in self.bot_pins.items()}

    # ------------------------------------------------------------------
    # Read-Only Fleet Ledger Hydration
    # ------------------------------------------------------------------
    def _collect_outcomes(self) -> Tuple[List[_OutcomePoint], List[str]]:
        points: List[_OutcomePoint] = []
        sources: List[str] = []

        # 1. Exchange-settled LIVE audit summary (10x Sovereign Authority)
        live_audit = os.path.join(self.data_dir, "live_audit_summary.json")
        if os.path.exists(live_audit):
            try:
                with open(live_audit, "r", encoding="utf-8") as f:
                    d = json.load(f)
                added = 0
                for bucket in ("macro_trades", "scalp_trades"):
                    for t in (d.get(bucket) or []):
                        sym = str(t.get("symbol") or "").upper()
                        notl = _dec(t.get("notional"), "0")
                        net_p = _dec(t.get("net_pnl"), "0")
                        gross_p = _dec(t.get("gross_pnl"), str(net_p))
                        fee_u = abs(_dec(t.get("fee"), "0"))
                        if not sym or notl <= ZERO or (net_p == ZERO and fee_u == ZERO):
                            continue
                        net_r = max(Decimal("-0.10"), min(Decimal("0.10"), net_p / notl)).quantize(Q4)
                        gross_r = max(Decimal("-0.10"), min(Decimal("0.10"), gross_p / notl)).quantize(Q4)
                        ts = str(t.get("exit_time") or t.get("entry_time") or "")
                        points.append(_OutcomePoint(ts, sym, f"LIVE_{bucket.upper()}", True, net_r, gross_r))
                        added += 1
                if added > 0:
                    sources.append(f"live_audit_summary.json({added})")
            except Exception as exc:
                logger.debug("edge_memory live_audit notice: %s", exc)

        # 2. lessons.db -> trade_outcomes (LIVE rows only -> 10x authority; pre-L2 paper skipped)
        lessons_db = os.path.join(self.data_dir, "lessons.db")
        if os.path.exists(lessons_db):
            try:
                conn = sqlite3.connect(f"file:{lessons_db}?mode=ro", uri=True)
                rows = conn.execute(
                    "SELECT symbol, realized_pnl_usd, created_at FROM trade_outcomes "
                    "WHERE UPPER(execution_mode) = 'LIVE' ORDER BY created_at ASC"
                ).fetchall()
                conn.close()
                added = 0
                for sym, pnl_usd, ts in rows:
                    sym_u = str(sym or "").upper()
                    if not sym_u:
                        continue
                    pnl_d = _dec(pnl_usd, "0")
                    net_r = max(Decimal("-0.10"), min(Decimal("0.10"), pnl_d / Decimal("50.00"))).quantize(Q4)
                    points.append(_OutcomePoint(str(ts or ""), sym_u, "MACRO_LIVE", True, net_r, (net_r + Decimal("0.0010")).quantize(Q4)))
                    added += 1
                if added > 0:
                    sources.append(f"lessons.db:LIVE({added})")
            except Exception as exc:
                logger.debug("edge_memory lessons.db notice: %s", exc)

        # 3. unified_trade_ledger.db -> settled realism-v3 fleet trades
        utl_db = os.path.join(self.data_dir, "unified_trade_ledger.db")
        if os.path.exists(utl_db):
            try:
                conn = sqlite3.connect(f"file:{utl_db}?mode=ro", uri=True)
                rows = conn.execute(
                    "SELECT symbol, bot_id, mode, net_pnl_pct, timestamp_close "
                    "FROM unified_trade_ledger WHERE net_pnl_pct IS NOT NULL ORDER BY timestamp_close ASC"
                ).fetchall()
                conn.close()
                added = 0
                for sym, bid, mode, ret_pct, ts in rows:
                    sym_u = str(sym or "").upper()
                    if not sym_u:
                        continue
                    r_val = _dec(ret_pct, "0")
                    # Guard unit sanity (ledger stores fraction e.g. -0.0068; clamp extremes)
                    if abs(r_val) > Decimal("0.50"):
                        r_val = r_val / Decimal("100")
                    net_r = max(Decimal("-0.10"), min(Decimal("0.10"), r_val)).quantize(Q4)
                    is_live = str(mode or "").upper() == "LIVE"
                    points.append(_OutcomePoint(str(ts or ""), sym_u, str(bid or "FLEET").upper(), is_live, net_r, None))
                    added += 1
                if added > 0:
                    sources.append(f"unified_trade_ledger.db({added})")
            except Exception as exc:
                logger.debug("edge_memory unified_trade_ledger notice: %s", exc)

        # 4. tiger_trades.db -> settled Stalking Tiger trades
        tiger_db = os.path.join(self.data_dir, "tiger_trades.db")
        if os.path.exists(tiger_db):
            try:
                conn = sqlite3.connect(f"file:{tiger_db}?mode=ro", uri=True)
                rows = conn.execute(
                    "SELECT symbol, execution_mode, net_pnl_pct, closed_at_utc "
                    "FROM tiger_trades WHERE net_pnl_pct IS NOT NULL ORDER BY closed_at_utc ASC"
                ).fetchall()
                conn.close()
                added = 0
                for sym, mode, ret_f, ts in rows:
                    sym_u = str(sym or "").upper()
                    if not sym_u:
                        continue
                    net_r = max(Decimal("-0.10"), min(Decimal("0.10"), _dec(ret_f, "0"))).quantize(Q4)
                    is_live = str(mode or "").upper() == "LIVE"
                    points.append(_OutcomePoint(str(ts or ""), sym_u, "STALKING_TIGER", is_live, net_r, (net_r + Decimal("0.0010")).quantize(Q4)))
                    added += 1
                if added > 0:
                    sources.append(f"tiger_trades.db({added})")
            except Exception as exc:
                logger.debug("edge_memory tiger_trades notice: %s", exc)

        points.sort(key=lambda p: p.ts_sort)
        return points, sources

    def refresh(self, force: bool = False) -> Dict[str, Any]:
        now = time.time()
        if not force and (now - self._last_refresh_sec) < self.refresh_interval_sec and self._profiles:
            return self.get_summary()

        points, sources = self._collect_outcomes()
        by_sym: Dict[str, List[_OutcomePoint]] = {}
        for pt in points:
            by_sym.setdefault(pt.symbol, []).append(pt)

        profiles: Dict[str, SymbolEdgeProfile] = {}
        bleeder_syms: Set[str] = set()

        with self._lock:
            pinned = set(self.pinned_symbols)
            banned = set(self.banned_symbols)
            unbanned = set(self.unbanned_symbols)

        for sym, seq in by_sym.items():
            n = len(seq)
            live_n = sum(1 for x in seq if x.is_live)
            wins = sum(1 for x in seq if x.net_ret_pct > ZERO)
            losses = sum(1 for x in seq if x.net_ret_pct < ZERO)
            fee_killed = sum(1 for x in seq if x.fee_killed)

            g_win = sum((x.net_ret_pct for x in seq if x.net_ret_pct > ZERO), ZERO)
            g_loss = sum((abs(x.net_ret_pct) for x in seq if x.net_ret_pct < ZERO), ZERO)
            pf = (g_win / g_loss).quantize(Q2, rounding=ROUND_HALF_UP) if g_loss > ZERO else (Decimal("9.99") if wins > 0 else ZERO)
            wr_pct = ((Decimal(wins) / Decimal(n)) * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP) if n > 0 else ZERO
            exp_pct = ((sum((x.net_ret_pct for x in seq), ZERO) / Decimal(n)) * Decimal("100")).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)

            # Weighted expectancy (LIVE = 10x, PAPER = 1x)
            w_sum = ZERO
            w_ret = ZERO
            for x in seq:
                w = LIVE_WEIGHT if x.is_live else PAPER_WEIGHT
                w_sum += w
                w_ret += x.net_ret_pct * w
            w_exp_pct = ((w_ret / w_sum) * Decimal("100")).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP) if w_sum > ZERO else ZERO

            # Tail consecutive net loss streak
            streak = 0
            for x in reversed(seq):
                if x.net_ret_pct < ZERO:
                    streak += 1
                else:
                    break

            auto_q = False
            q_reason = ""
            manual_st = "AUTO"
            if sym in banned:
                auto_q = True
                q_reason = "MANUAL_BANNED"
                manual_st = "BANNED"
            elif sym in pinned:
                auto_q = False
                q_reason = ""
                manual_st = "PINNED"
            elif sym in unbanned:
                auto_q = False
                q_reason = ""
                manual_st = "UNBANNED"
            else:
                if streak >= self.loss_streak_threshold and w_exp_pct <= ZERO:
                    auto_q = True
                    q_reason = f"BLEEDER_LOSS_STREAK({streak})"
                elif n >= self.chronic_min_trades and wr_pct < self.chronic_max_wr_pct and w_exp_pct < ZERO:
                    auto_q = True
                    q_reason = f"CHRONIC_BLEEDER(WR={wr_pct}%,EXP={w_exp_pct}%)"

            if auto_q:
                bleeder_syms.add(sym)

            # Compute Empirical Edge Multiplier in [0.25, 1.45]
            if sym in pinned:
                mult = Decimal("1.35")
            elif auto_q:
                mult = Decimal("0.25")
            elif n >= 5:
                # Reward proven positive weighted expectancy & WR > 52%, gently damp weak performers
                if w_exp_pct > Decimal("0.05") and wr_pct >= Decimal("55"):
                    mult = Decimal("1.35")
                elif w_exp_pct > ZERO and wr_pct >= Decimal("48"):
                    mult = Decimal("1.15")
                elif w_exp_pct < Decimal("-0.10"):
                    mult = Decimal("0.55")
                elif w_exp_pct < ZERO:
                    mult = Decimal("0.80")
                else:
                    mult = ONE
            else:
                mult = ONE

            profiles[sym] = SymbolEdgeProfile(
                symbol=sym,
                total_trades=n,
                live_trades=live_n,
                wins=wins,
                losses=losses,
                win_rate_pct=wr_pct,
                profit_factor=pf,
                expectancy_pct=exp_pct,
                weighted_expectancy_pct=w_exp_pct,
                consecutive_losses=streak,
                fee_killed_count=fee_killed,
                edge_multiplier=mult.quantize(Q2, rounding=ROUND_HALF_UP),
                auto_quarantined=auto_q,
                quarantine_reason=q_reason,
                manual_status=manual_st,
            )

        # Ensure manually banned/pinned symbols without historical trades still have a profile
        for sym in (pinned | banned):
            if sym not in profiles:
                is_ban = sym in banned
                if is_ban:
                    bleeder_syms.add(sym)
                profiles[sym] = SymbolEdgeProfile(
                    symbol=sym,
                    total_trades=0,
                    live_trades=0,
                    wins=0,
                    losses=0,
                    win_rate_pct=ZERO,
                    profit_factor=ZERO,
                    expectancy_pct=ZERO,
                    weighted_expectancy_pct=ZERO,
                    consecutive_losses=0,
                    fee_killed_count=0,
                    edge_multiplier=Decimal("0.25") if is_ban else Decimal("1.35"),
                    auto_quarantined=is_ban,
                    quarantine_reason="MANUAL_BANNED" if is_ban else "",
                    manual_status="BANNED" if is_ban else "PINNED",
                )

        # Compute Empirical Win-Lift Proof: ALL Fleet Trades vs. Darwin-Clean Trades (bleeders removed)
        win_lift = self._compute_win_lift(points, bleeder_syms)

        with self._lock:
            self._profiles = profiles
            self._win_lift_proof = win_lift
            self._sources_loaded = sources
            self._last_refresh_sec = now

        return self.get_summary()

    def _compute_win_lift(self, points: List[_OutcomePoint], bleeder_syms: Set[str]) -> Dict[str, Any]:
        if not points:
            return {
                "available": False,
                "total_trades": 0,
                "clean_trades": 0,
                "blocked_bleeder_trades": 0,
                "all_wr_pct": "0.00",
                "darwin_clean_wr_pct": "0.00",
                "wr_lift_pct": "0.00",
                "all_expectancy_pct": "0.000",
                "darwin_clean_expectancy_pct": "0.000",
                "expectancy_lift_pct": "0.000",
                "avoided_net_loss_pct": "0.00",
                "quarantined_symbols": sorted(bleeder_syms),
            }

        def _stats(seq: List[_OutcomePoint]) -> Tuple[Decimal, Decimal, Decimal]:
            if not seq:
                return ZERO, ZERO, ZERO
            w = sum(1 for x in seq if x.net_ret_pct > ZERO)
            wr = ((Decimal(w) / Decimal(len(seq))) * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)
            exp = ((sum((x.net_ret_pct for x in seq), ZERO) / Decimal(len(seq))) * Decimal("100")).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)
            sum_pct = (sum((x.net_ret_pct for x in seq), ZERO) * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)
            return wr, exp, sum_pct

        clean = [p for p in points if p.symbol not in bleeder_syms]
        blocked = [p for p in points if p.symbol in bleeder_syms]
        all_wr, all_exp, _ = _stats(points)
        cln_wr, cln_exp, _ = _stats(clean)
        _, _, blk_sum = _stats(blocked)

        return {
            "available": True,
            "total_trades": len(points),
            "clean_trades": len(clean),
            "blocked_bleeder_trades": len(blocked),
            "all_wr_pct": str(all_wr),
            "darwin_clean_wr_pct": str(cln_wr),
            "wr_lift_pct": str((cln_wr - all_wr).quantize(Q2, rounding=ROUND_HALF_UP)),
            "all_expectancy_pct": str(all_exp),
            "darwin_clean_expectancy_pct": str(cln_exp),
            "expectancy_lift_pct": str((cln_exp - all_exp).quantize(Decimal("0.001"), rounding=ROUND_HALF_UP)),
            "avoided_net_loss_pct": str((-blk_sum).quantize(Q2, rounding=ROUND_HALF_UP)),
            "quarantined_symbols": sorted(bleeder_syms),
        }

    def get_profile(self, symbol: str) -> Optional[SymbolEdgeProfile]:
        self.refresh(force=False)
        with self._lock:
            return self._profiles.get(symbol.upper())

    def is_quarantined(self, symbol: str) -> Tuple[bool, str]:
        prof = self.get_profile(symbol)
        if prof is not None and prof.auto_quarantined:
            return True, prof.quarantine_reason
        return False, ""

    def get_edge_multiplier(self, symbol: str) -> Decimal:
        prof = self.get_profile(symbol)
        return prof.edge_multiplier if prof is not None else ONE

    def get_summary(self) -> Dict[str, Any]:
        with self._lock:
            all_p = list(self._profiles.values())
            winners = sorted(
                [p for p in all_p if p.total_trades >= 5 and p.weighted_expectancy_pct > ZERO],
                key=lambda p: p.weighted_expectancy_pct,
                reverse=True,
            )[:6]
            bleeders = sorted(
                [p for p in all_p if p.auto_quarantined],
                key=lambda p: (p.weighted_expectancy_pct, -p.consecutive_losses),
            )[:12]
            return {
                "sources_loaded": list(self._sources_loaded),
                "symbols_tracked": len(all_p),
                "win_lift_proof": dict(self._win_lift_proof),
                "top_proven_winners": [p.to_dict() for p in winners],
                "quarantined_bleeders": [p.to_dict() for p in bleeders],
                "pinned_symbols": sorted(self.pinned_symbols),
                "banned_symbols": sorted(self.banned_symbols),
                "per_bot_modes": dict(self.per_bot_modes),
            }
