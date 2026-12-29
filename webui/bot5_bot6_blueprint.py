"""
webui/bot5_bot6_blueprint.py — Independent Python Flask Blueprint & 24/7 Paper Runner
for BOT-05 (NEON-5 Trend Runner) and BOT-06 (NEON-6 GTX Maker Arbiter).

Enforces:
- AGENTS.md #1: Zero-float Decimal accounting across all balances, fees, slippage, and PnL.
- AGENTS.md #8: Fail-closed PAPER-only on PC (never places live Binance orders).
- Darwin Arena dynamic non-chop asset discovery (hard-blocks CELL_C_TOXIC_CHOP).
- Adaptive Live-Trade Memory (293 live trades + ongoing closed outcomes).
- All 16 REST endpoints matching webui/static/js/bot5_bot6_dash.js 1:1.
"""

from __future__ import annotations

import datetime
import hashlib
import json
import logging
import os
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Callable, Dict, List, Optional, Set

from flask import Blueprint, jsonify, render_template, request

from src.quant.bot5_neon_trend import (
    BOT5_COOLDOWN_LEDGER,
    evaluate_bot5_position_ratchet,
    evaluate_bot5_universe,
    load_bot5_config,
    run_bot5_causal_backtest,
    save_bot5_config,
    step_bot5_position_bar,
)
from src.quant.bot6_neon_maker import (
    BOT6_COOLDOWN_LEDGER,
    evaluate_bot6_universe,
    load_bot6_config,
    run_bot6_causal_backtest,
    save_bot6_config,
    step_bot6_resting_order,
)
from src.quant.neon_twin_base import (
    DATA_DIR,
    Q_LEDGER,
    Q_PRICE,
    Q_USD,
    ZERO,
    build_live_foundation_summary,
    build_twin_chart_overlay,
    compute_adaptive_symbol_memory,
    dec,
    load_darwin_arena_snapshot,
    resolve_darwin_neon_universe,
)

logger = logging.getLogger("kronos.bot5_bot6_blueprint")

BOT5_STATE_PATH = os.path.join(DATA_DIR, "bot5_paper_state.json")
BOT6_STATE_PATH = os.path.join(DATA_DIR, "bot6_paper_state.json")
KLINE_HISTORY_DIR = os.path.join(DATA_DIR, "bot56_klines_history")
FOCUS_ROSTER_PATH = os.path.join(DATA_DIR, "bot56_focus_roster.json")
FOCUS_ROSTER_SIZE = 30
FOCUS_ROSTER_TTL_MS = 4 * 3600 * 1000  # 4-hour pinned Darwin focus window
BINANCE_FAPI_KLINES = "https://fapi.binance.com/fapi/v1/klines"

# Persistent in-memory + disk historical 1h kline store (preserves >= 48h..512h, never deletes!)
_KLINE_MEM_CACHE: Dict[str, tuple[float, List[Dict[str, Any]]]] = {}
_KLINE_CACHE_LOCK = threading.Lock()
_KLINE_REFRESH_TTL_SEC = 300.0  # 5m delta refresh for 1h bars


def _now_ms() -> int:
    return int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)


def _atomic_write_json(path: str, payload: Any) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    os.replace(tmp, path)


def _normalize_kline_rows(raw: List[Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for k in raw:
        if isinstance(k, dict) and k.get("open_time"):
            out.append(k)
        elif isinstance(k, (list, tuple)) and len(k) >= 6:
            open_ms = int(k[0])
            out.append({
                "open_time": open_ms,
                "time": open_ms // 1000,
                "timestamp": datetime.datetime.fromtimestamp(open_ms / 1000.0, tz=datetime.timezone.utc).isoformat(),
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
            })
    return out


def _fetch_1h_klines(symbol: str, limit: int = 160) -> List[Dict[str, Any]]:
    """
    Preserves historical 1h klines (up to 512 bars = ~21 days) in memory & disk so
    reloads are instant (<1ms) and historical data is NEVER deleted; after 5m TTL
    only fetches a tiny 12-bar delta tail and merges by open_time.
    """
    sym = str(symbol or "").strip().upper()
    now_ts = time.time()
    hist_path = os.path.join(KLINE_HISTORY_DIR, f"{sym}_1h.json")

    with _KLINE_CACHE_LOCK:
        cached = _KLINE_MEM_CACHE.get(sym)
        if cached and (now_ts - cached[0]) < _KLINE_REFRESH_TTL_SEC and len(cached[1]) >= min(limit, 48):
            return cached[1][-limit:]

    # Load preserved disk history if memory cache is cold
    existing: List[Dict[str, Any]] = cached[1] if cached else []
    if not existing and os.path.exists(hist_path):
        try:
            with open(hist_path, "r", encoding="utf-8") as f:
                disk_rows = json.load(f)
            if isinstance(disk_rows, list):
                existing = _normalize_kline_rows(disk_rows)
        except Exception:
            existing = []

    # Delta fetch: if we already have >= max(limit, 48) preserved bars, only fetch latest 12 bars!
    fetch_limit = 12 if len(existing) >= max(limit, 48) else max(limit, 160)
    raw: List[Any] = []
    try:
        from src.quant.shared_market_cache import get_shared_klines
        raw = get_shared_klines(sym, interval="1h", limit=fetch_limit, ttl_seconds=300, timeout=5) or []
    except Exception:
        raw = []

    if not raw:
        try:
            url = f"{BINANCE_FAPI_KLINES}?symbol={sym}&interval=1h&limit={fetch_limit}"
            req = urllib.request.Request(url, headers={"User-Agent": "Kronos-Bot56/2.1"})
            with urllib.request.urlopen(req, timeout=5.0) as resp:
                raw = json.loads(resp.read().decode("utf-8"))
        except Exception:
            raw = []

    fresh = _normalize_kline_rows(raw)
    if fresh:
        by_ts = {int(b["open_time"]): b for b in existing if b.get("open_time")}
        for b in fresh:
            by_ts[int(b["open_time"])] = b
        merged = [by_ts[k] for k in sorted(by_ts.keys())][-512:]
        try:
            _atomic_write_json(hist_path, merged)
        except Exception:
            pass
    else:
        merged = existing[-512:]

    with _KLINE_CACHE_LOCK:
        _KLINE_MEM_CACHE[sym] = (now_ts, merged)
    return merged[-limit:]


def _fetch_tickers_map(symbols: List[str]) -> Dict[str, Any]:
    tickers: Dict[str, Any] = {}
    try:
        from src.quant.shared_market_cache import get_shared_tickers
        raw = get_shared_tickers(ttl_seconds=20, timeout=5) or {}
        if isinstance(raw, dict):
            for s in symbols:
                if s in raw:
                    tickers[s] = raw[s]
        elif isinstance(raw, list):
            for row in raw:
                sym = str(row.get("symbol") or "").upper()
                if sym in symbols:
                    tickers[sym] = row
    except Exception:
        pass
    return tickers


def _default_paper_state(bot_id: str, initial_equity: str = "200.00") -> Dict[str, Any]:
    return {
        "bot_id": bot_id,
        "initial_equity_usd": initial_equity,
        "equity_usd": initial_equity,
        "realized_pnl_usd": "0.00",
        "ratchet_saves_count": 0,
        "maker_fee_savings_usd": "0.00",
        "expired_unfilled_limits_count": 0,
        "open_positions": [],
        "closed_trades": [],
        "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }


class NeonTwinPaperController:
    """
    Thread-safe, fail-closed PAPER controller managing BOT-05 (NEON_5) & BOT-06 (NEON_6)
    with Darwin Arena discovery, adaptive live-trade memory, and UnifiedLedgerWriter sync.
    """

    def __init__(
        self,
        darwin_daemon: Any = None,
        experience_recorder: Any = None,
        kline_fetcher: Optional[Callable[[str, int], List[Dict[str, Any]]]] = None,
        ticker_fetcher: Optional[Callable[[List[str]], Dict[str, Any]]] = None,
        bot5_state_path: str = BOT5_STATE_PATH,
        bot6_state_path: str = BOT6_STATE_PATH,
        start_watchdog: bool = True,
    ) -> None:
        self.darwin_daemon = darwin_daemon
        self.experience_recorder = experience_recorder
        self.kline_fetcher = kline_fetcher or _fetch_1h_klines
        self.ticker_fetcher = ticker_fetcher or _fetch_tickers_map
        self.bot5_state_path = bot5_state_path
        self.bot6_state_path = bot6_state_path
        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._watchdog_thread: Optional[threading.Thread] = None

        self.state5 = self._load_state(self.bot5_state_path, "NEON_5")
        self.state6 = self._load_state(self.bot6_state_path, "NEON_6")
        self._backtest_cache: Dict[str, Dict[str, Any]] = {}
        self._symbol_coordinator: Any = None
        try:
            from webui.core_base_blueprint import _SHARED_COORDINATOR
            self._symbol_coordinator = _SHARED_COORDINATOR
        except Exception:
            self._symbol_coordinator = None

        if start_watchdog:
            self.start_daemon()

    def start_daemon(self) -> None:
        if self._watchdog_thread is not None and self._watchdog_thread.is_alive():
            return
        self._stop_event.clear()
        self._watchdog_thread = threading.Thread(
            target=self._watchdog_loop,
            name="bot5-bot6-paper-watchdog",
            daemon=True,
        )
        self._watchdog_thread.start()

    def _load_state(self, path: str, bot_id: str) -> Dict[str, Any]:
        base = _default_paper_state(bot_id)
        if os.path.exists(path):
            try:
                with open(path, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                if isinstance(saved, dict):
                    base.update(saved)
            except Exception:
                pass
        return base

    def _save_state(self, bot_id: str) -> None:
        path = self.bot5_state_path if bot_id == "NEON_5" else self.bot6_state_path
        st = self.state5 if bot_id == "NEON_5" else self.state6
        st["updated_at_utc"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
        _atomic_write_json(path, st)

    def _get_darwin_snapshot(self) -> Optional[Dict[str, Any]]:
        try:
            if self.darwin_daemon is not None and hasattr(self.darwin_daemon, "get_snapshot"):
                snap = self.darwin_daemon.get_snapshot()
                if isinstance(snap, dict):
                    return snap
        except Exception:
            pass
        return load_darwin_arena_snapshot()

    def _get_adaptive_memory(self) -> Dict[str, Dict[str, Any]]:
        extra = list(self.state5.get("closed_trades") or []) + list(self.state6.get("closed_trades") or [])
        return compute_adaptive_symbol_memory(extra_trades=extra, now_ms=_now_ms())

    def _record_closed_to_ledger(self, trade: Dict[str, Any]) -> None:
        try:
            from ledger.writer import UnifiedLedgerWriter
            writer = UnifiedLedgerWriter(start_async_worker=False)
            try:
                tid = hashlib.sha256(
                    f"{trade['bot_id']}:{trade['symbol']}:{trade['side']}:{trade['closed_at_ms']}".encode("utf-8")
                ).hexdigest()[:24]
                writer.record_trade({
                    "trade_id": tid,
                    "mode": "PAPER",
                    "bot_id": trade["bot_id"],
                    "symbol": trade["symbol"],
                    "side": trade["side"],
                    "entry_price": trade["entry_price"],
                    "exit_price": trade["exit_price"],
                    "quantity": trade["quantity"],
                    "gross_pnl_usd": trade["gross_pnl_usd"],
                    "fee_usd": trade["fee_usd"],
                    "net_pnl_usd": trade["net_pnl_usd"],
                    "exit_reason": trade["exit_reason"],
                    "opened_at_utc": trade.get("opened_at_utc"),
                    "closed_at_utc": trade.get("closed_at_utc"),
                })
            finally:
                writer.close()
        except Exception:
            pass

        if self.experience_recorder is not None and hasattr(self.experience_recorder, "seal_closed_trade"):
            try:
                from src.quant.alpha.schemas import TradeProvenance
                ep = dec(trade["entry_price"])
                xp = dec(trade["exit_price"])
                notl = max(Decimal("0.01"), dec(trade.get("notional_usd") or (ep * dec(trade["quantity"]))))
                net_d = dec(trade["net_pnl_usd"])
                fee_d = dec(trade["fee_usd"])
                self.experience_recorder.seal_closed_trade(
                    trade_key=str(trade.get("position_id") or trade["trade_id"]),
                    bot_id=trade["bot_id"],
                    symbol=trade["symbol"],
                    side=trade["side"],
                    provenance=TradeProvenance.REALISTIC_PAPER,
                    strategy_archetype="TREND" if trade["bot_id"] == "NEON_5" else "MEAN_REVERSION",
                    entry_price=ep,
                    exit_price=xp,
                    stop_loss=dec(trade.get("stop_loss") or ep),
                    take_profit=dec(trade.get("take_profit") or ep),
                    notional_usd=notl,
                    expected_slippage_pct=Decimal("0.0004") if trade["bot_id"] == "NEON_5" else Decimal("0.0001"),
                    realized_slippage_pct=Decimal("0.0004") if trade["bot_id"] == "NEON_5" else Decimal("0.0001"),
                    fee_pct=max(Decimal("0.0004"), fee_d / notl),
                    net_return_pct=(net_d / notl) * Decimal("100"),
                    entry_ts_ms=int(trade.get("opened_at_ms") or trade["closed_at_ms"]),
                    exit_ts_ms=int(trade["closed_at_ms"]),
                )
            except Exception:
                pass

    def _resolve_focus_roster(
        self,
        darwin_snap: Optional[Dict[str, Any]],
        open_syms: Set[str],
        mem: Dict[str, Dict[str, Any]],
        allow_quarantined: bool,
    ) -> List[str]:
        """
        4-Hour Pinned Top-30 Darwin Focus Roster:
        - Pins the top 30 healthiest Darwin perpetuals for 4 hours to avoid universe thrashing.
        - Instant Auto-Kick: immediately evicts any pinned symbol that turns toxic
          (CELL_C_TOXIC_CHOP, HARD_BLOCK, bleeder_quarantined, COOLDOWN_BENCH, or adaptive-blocked)
          and backfills from the next highest-ranked healthy Darwin candidate.
        """
        fresh_syms, slot_map, _ = resolve_darwin_neon_universe(
            darwin_snapshot=darwin_snap,
            active_symbols=open_syms,
            adaptive_memory=mem,
            max_symbols=FOCUS_ROSTER_SIZE,
            allow_quarantined=allow_quarantined,
        )
        now_ms = _now_ms()
        roster: Dict[str, Any] = {}
        if os.path.exists(FOCUS_ROSTER_PATH):
            try:
                with open(FOCUS_ROSTER_PATH, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    roster = loaded
            except Exception:
                roster = {}

        pinned_at = int(roster.get("pinned_at_ms") or 0)
        pinned_syms = [str(s).upper() for s in (roster.get("symbols") or []) if s]
        expired = (not pinned_syms) or ((now_ms - pinned_at) >= FOCUS_ROSTER_TTL_MS)

        if expired:
            selected = list(fresh_syms[:FOCUS_ROSTER_SIZE])
            pinned_at = now_ms
        else:
            # Instant auto-kick for any pinned symbol that turned toxic/bleeder
            kept: List[str] = []
            for s in pinned_syms:
                if s in open_syms:
                    kept.append(s)
                    continue
                slot = slot_map.get(s)
                if slot:
                    if (
                        slot.get("cell_micro") == "CELL_C_TOXIC_CHOP"
                        or slot.get("toxicity_verdict") == "HARD_BLOCK"
                        or slot.get("bleeder_quarantined")
                        or slot.get("stage") == "COOLDOWN_BENCH"
                    ):
                        continue
                m_entry = mem.get(s)
                if m_entry and m_entry.get("blocked") and not allow_quarantined:
                    continue
                kept.append(s)

            # Backfill open slots up to FOCUS_ROSTER_SIZE from fresh Darwin candidates
            seen = set(kept)
            for cand in fresh_syms:
                if len(kept) >= FOCUS_ROSTER_SIZE:
                    break
                if cand not in seen:
                    kept.append(cand)
                    seen.add(cand)
            selected = kept[:FOCUS_ROSTER_SIZE]

        if selected != pinned_syms or expired:
            try:
                _atomic_write_json(
                    FOCUS_ROSTER_PATH,
                    {
                        "pinned_at_ms": pinned_at,
                        "ttl_ms": FOCUS_ROSTER_TTL_MS,
                        "max_symbols": FOCUS_ROSTER_SIZE,
                        "symbols": selected,
                        "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    },
                )
            except Exception:
                pass
        return selected

    def _gather_market_data(self, bot_id: str, focus_symbol: Optional[str] = None) -> tuple:
        st = self.state5 if bot_id == "NEON_5" else self.state6
        cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
        open_syms: Set[str] = {str(p["symbol"]).upper() for p in (st.get("open_positions") or [])}
        darwin_snap = self._get_darwin_snapshot()
        mem = self._get_adaptive_memory()
        syms = self._resolve_focus_roster(
            darwin_snap=darwin_snap,
            open_syms=open_syms,
            mem=mem,
            allow_quarantined=bool(cfg.get("allow_quarantined_symbols", False)),
        )
        if focus_symbol:
            fs = str(focus_symbol).strip().upper()
            if fs and fs not in syms:
                syms.insert(0, fs)

        tickers = self.ticker_fetcher(syms)
        candles_map: Dict[str, List[Dict[str, Any]]] = {}

        def _fetch_one(sym: str) -> tuple[str, List[Dict[str, Any]]]:
            try:
                return sym, self.kline_fetcher(sym, 160) or []
            except Exception:
                return sym, []

        if len(syms) > 4:
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(_fetch_one, syms))
        else:
            results = [_fetch_one(s) for s in syms]

        for s, bars in results:
            if bars:
                candles_map[s] = bars
                if s not in tickers:
                    c0 = float(bars[0]["close"])
                    c1 = float(bars[-1]["close"])
                    chg = ((c1 - c0) / c0 * 100.0) if c0 > 0 else 0.0
                    tickers[s] = {"lastPrice": str(c1), "priceChangePercent": f"{chg:.2f}"}
        return syms, tickers, candles_map, darwin_snap, mem, open_syms

    def scan(self, bot_id: str, focus_symbol: Optional[str] = None) -> Dict[str, Any]:
        with self._lock:
            st = self.state5 if bot_id == "NEON_5" else self.state6
            cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
            _, tickers, candles_map, darwin_snap, mem, open_syms = self._gather_market_data(bot_id, focus_symbol)
            eq = dec(st.get("equity_usd", "200.00"))
            if bot_id == "NEON_5":
                return evaluate_bot5_universe(
                    tickers=tickers,
                    account_equity=eq,
                    live_candles_map=candles_map,
                    config=cfg,
                    active_symbols=open_syms,
                    darwin_snapshot=darwin_snap,
                    adaptive_memory=mem,
                )
            return evaluate_bot6_universe(
                tickers=tickers,
                account_equity=eq,
                live_candles_map=candles_map,
                config=cfg,
                active_symbols=open_syms,
                darwin_snapshot=darwin_snap,
                adaptive_memory=mem,
            )

    def get_chart(self, bot_id: str, symbol: str, scan_res: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        sym = str(symbol or "BTCUSDT").strip().upper()
        cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
        bars = self.kline_fetcher(sym, 160)
        offset_d = dec(cfg.get("limit_pullback_atr_offset", "0.25"))
        overlay = build_twin_chart_overlay(
            bars,
            interval=str(cfg.get("timeframe", "1h")),
            require_closed=bool(cfg.get("require_closed_candle", True)),
            limit_offset_atr=offset_d,
        )
        st = self.state5 if bot_id == "NEON_5" else self.state6
        active_pos = next((p for p in (st.get("open_positions") or []) if p.get("symbol") == sym), None)
        ev = None
        if scan_res and isinstance(scan_res.get("evaluations"), list):
            ev = next((e for e in scan_res["evaluations"] if e.get("symbol") == sym), None)
        return {
            "symbol": sym,
            "overlay": overlay,
            "active_position": active_pos,
            "evaluation": ev,
        }

    def run_backtest(self, bot_id: str, symbol: str) -> Dict[str, Any]:
        sym = str(symbol or "BTCUSDT").strip().upper()
        bars = self.kline_fetcher(sym, 512)
        if bot_id == "NEON_5":
            res = run_bot5_causal_backtest(sym, bars, config=load_bot5_config())
        else:
            res = run_bot6_causal_backtest(sym, bars, config=load_bot6_config())
        self._backtest_cache[f"{bot_id}:{sym}"] = res
        return res

    def get_state(self, bot_id: str, symbol: Optional[str] = None) -> Dict[str, Any]:
        with self._lock:
            st = self.state5 if bot_id == "NEON_5" else self.state6
            cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
            scan_res = self.scan(bot_id, focus_symbol=symbol)
            evals = scan_res.get("evaluations") or []
            chosen_sym = str(symbol or (evals[0]["symbol"] if evals else "BTCUSDT")).strip().upper()
            chart = self.get_chart(bot_id, chosen_sym, scan_res=scan_res)
            bt_key = f"{bot_id}:{chosen_sym}"
            bt = self._backtest_cache.get(bt_key) or self.run_backtest(bot_id, chosen_sym)

            init_eq = dec(st.get("initial_equity_usd", "200.00"))
            curr_eq = dec(st.get("equity_usd", "200.00"))
            ret_pct = float(((curr_eq - init_eq) / init_eq * Decimal("100")).quantize(Decimal("0.01"))) if init_eq > ZERO else 0.0
            mem = self._get_adaptive_memory()

            return {
                "config": cfg,
                "account": {
                    "equity_usd": str(curr_eq.quantize(Q_USD, rounding=ROUND_HALF_UP)),
                    "initial_equity_usd": str(init_eq.quantize(Q_USD, rounding=ROUND_HALF_UP)),
                    "realized_pnl_usd": str(dec(st.get("realized_pnl_usd", "0")).quantize(Q_USD)),
                    "return_pct": ret_pct,
                    "open_slots": len(st.get("open_positions") or []),
                    "max_slots": int(cfg.get("max_concurrent_positions", 2)),
                    "ratchet_saves_count": int(st.get("ratchet_saves_count", 0)),
                    "maker_fee_savings_usd": str(dec(st.get("maker_fee_savings_usd", "0")).quantize(Q_USD)),
                    "expired_unfilled_limits_count": int(st.get("expired_unfilled_limits_count", 0)),
                },
                "scanner": scan_res,
                "chart": chart,
                "backtest": bt,
                "open_positions": list(st.get("open_positions") or []),
                "closed_trades": list(st.get("closed_trades") or [])[-40:],
                "live_foundation": build_live_foundation_summary(mem),
                "adaptive_memory": mem,
            }

    def open_paper_order(self, bot_id: str, symbol: str, force: bool = False) -> Dict[str, Any]:
        with self._lock:
            st = self.state5 if bot_id == "NEON_5" else self.state6
            cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
            sym = str(symbol or "").strip().upper()
            max_slots = int(cfg.get("max_concurrent_positions", 2))
            open_list = st.setdefault("open_positions", [])
            if len(open_list) >= max_slots:
                return {"success": False, "error": f"Max concurrent slots ({max_slots}) reached"}
            if any(p.get("symbol") == sym for p in open_list):
                return {"success": False, "error": f"{sym} already open in {bot_id}"}

            scan_res = self.scan(bot_id, focus_symbol=sym)
            ev = next((e for e in (scan_res.get("evaluations") or []) if e.get("symbol") == sym), None)
            if not ev or not ev.get("ticket"):
                return {"success": False, "error": f"No directional setup available for {sym}"}
            if not force and not ev.get("approved"):
                return {"success": False, "error": ev.get("veto_reason") or "Gates not approved"}

            tk = ev["ticket"]
            now_ms = _now_ms()
            is_bot6 = bot_id == "NEON_6"
            bot_slot = "BOT-06" if is_bot6 else "BOT-05"
            coord_side = "LONG" if str(tk["side"]).upper() == "BUY" else "SHORT"
            if self._symbol_coordinator is not None and not force:
                try:
                    ok_lease, lease_reason = self._symbol_coordinator.acquire("PAPER", sym, bot_slot, coord_side)
                    if not ok_lease:
                        return {"success": False, "error": f"FleetSymbolCoordinator blocked {sym}: {lease_reason}"}
                except Exception:
                    pass

            cancel_min = int(cfg.get("limit_cancel_timeout_minutes", 45))
            max_hold_h = int(cfg.get("max_hold_hours", 10 if not is_bot6 else 6))
            pos_id = f"{bot_id}_{sym}_{now_ms}"
            pos = {
                "position_id": pos_id,
                "bot_id": bot_id,
                "symbol": sym,
                "side": tk["side"],
                "direction": ev["direction"],
                "order_type": "POST_ONLY_MAKER_LIMIT" if is_bot6 else "CONFIRMED_CLOSE_HYBRID",
                "order_state": "RESTING_POST_ONLY" if is_bot6 else "BRACKETS_ACTIVE",
                "entry_price": tk["entry_price"],
                "initial_stop_loss": tk["stop_loss"],
                "stop_loss": tk["stop_loss"],
                "take_profit": tk["take_profit"],
                "be_lock_trigger": tk["be_lock_trigger"],
                "be_lock_sl": tk["be_lock_sl"],
                "trail_start_trigger": tk.get("trail_start_trigger", tk["take_profit"]),
                "quantity": tk["quantity"],
                "notional_usd": tk["notional_usd"],
                "leverage": str(cfg.get("max_leverage", "3.0" if is_bot6 else "3.5")),
                "be_locked": False,
                "trail_active": False,
                "peak_favorable_price": tk["entry_price"],
                "mfe_pct": "0.00",
                "mae_pct": "0.00",
                "bars_held": 0,
                "opened_at_ms": now_ms,
                "opened_at_utc": datetime.datetime.fromtimestamp(now_ms / 1000.0, tz=datetime.timezone.utc).isoformat(),
                "expires_at_ms": now_ms + max_hold_h * 3600 * 1000,
                "limit_expires_at_ms": (now_ms + cancel_min * 60 * 1000) if is_bot6 else None,
                "last_mark_price": ev["mark_price"],
                "unrealized_pnl_usd": "0.00",
            }
            open_list.append(pos)
            self._save_state(bot_id)

            # 1. Capture 18D entry state for BOT-13 ALPHA Meta-Brain
            if self.experience_recorder is not None and hasattr(self.experience_recorder, "capture_entry_state"):
                try:
                    self.experience_recorder.capture_entry_state(
                        trade_key=pos_id,
                        bot_id=bot_id,
                        symbol=sym,
                        side=tk["side"],
                        entry_ts_ms=now_ms,
                    )
                except Exception:
                    pass

            # 2. Fire real-time trade signal alert with exact TP/SL
            try:
                from src.quant.trade_signal_notifier import trade_signal_notifier
                trade_signal_notifier.notify_trade_signal_async(
                    bot_name=bot_slot,
                    symbol=sym,
                    side=tk["side"],
                    entry_price=dec(tk["entry_price"]),
                    take_profit=dec(tk["take_profit"]),
                    stop_loss=dec(tk["stop_loss"]),
                    probability=float(ev.get("conviction_pct", 80)),
                    rationale=f"{bot_slot} {bot_id} entry ({ev.get('darwin_cell', 'DARWIN')})",
                )
            except Exception:
                pass

            # 3. Emit signed TradeIntent to AWS Headless Executioner v1.0 (SHADOW/MICRO/LIVE gated on AWS)
            try:
                from src.quant.aws_executioner import sign_intent_payload
                from src.quant.aws_telemetry_bridge import aws_bridge
                if aws_bridge and aws_bridge.is_connected() and os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
                    intent_payload = {
                        "intent_id": pos_id,
                        "bot_id": bot_slot,
                        "symbol": sym,
                        "side": coord_side,
                        "entry_price": tk["entry_price"],
                        "stop_loss": tk["stop_loss"],
                        "take_profit": tk["take_profit"],
                        "notional_usd": tk["notional_usd"],
                        "leverage": int(float(cfg.get("max_leverage", "3.0"))),
                        "strategy_tag": "NEON_6_GTX_MAKER_V2" if is_bot6 else "NEON_5_TREND_RUNNER_V2",
                        "created_at_ms": now_ms,
                        "expires_at_ms": now_ms + 60_000,
                    }
                    exec_secret = os.getenv("KRONOS_EXECUTIONER_SECRET", "").strip()
                    if exec_secret:
                        intent_payload["signature"] = sign_intent_payload(intent_payload, exec_secret)
                    aws_bridge.post_remote_json("/api/executioner/intent", intent_payload, timeout=5.0)
            except Exception:
                pass

            return {"success": True, "position": pos}

    def close_paper_position(self, bot_id: str, position_id: str, reason: str = "MANUAL_FLATTEN") -> Dict[str, Any]:
        with self._lock:
            st = self.state5 if bot_id == "NEON_5" else self.state6
            cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
            open_list = st.setdefault("open_positions", [])
            idx = next((i for i, p in enumerate(open_list) if p.get("position_id") == position_id), None)
            if idx is None:
                return {"success": False, "error": "Position not found"}

            pos = open_list.pop(idx)
            now_ms = _now_ms()
            bot_slot = "BOT-06" if bot_id == "NEON_6" else "BOT-05"
            if self._symbol_coordinator is not None:
                try:
                    self._symbol_coordinator.release("PAPER", pos["symbol"], bot_slot)
                except Exception:
                    pass
            if pos.get("order_state") == "RESTING_POST_ONLY":
                st["expired_unfilled_limits_count"] = int(st.get("expired_unfilled_limits_count", 0)) + 1
                self._save_state(bot_id)
                return {"success": True, "canceled_unfilled": True, "fee_usd": "0.00"}

            exit_px = dec(pos.get("last_mark_price") or pos["entry_price"])
            entry_d = dec(pos["entry_price"])
            qty_d = dec(pos["quantity"])
            is_long = str(pos["direction"]).upper() == "LONG"
            gross_d = (((exit_px - entry_d) * qty_d) if is_long else ((entry_d - exit_px) * qty_d)).quantize(Q_LEDGER)
            taker_rate = dec(cfg.get("taker_fee_rate", "0.0005"))
            maker_rate = dec(cfg.get("maker_fee_rate", "0.0002"))
            entry_rate = maker_rate if bot_id == "NEON_6" else taker_rate
            notional_d = qty_d * entry_d
            fee_d = (notional_d * entry_rate + (qty_d * exit_px) * taker_rate).quantize(Q_LEDGER)
            net_d = (gross_d - fee_d).quantize(Q_LEDGER)

            new_eq = (dec(st.get("equity_usd", "200.00")) + net_d).quantize(Q_LEDGER)
            new_realized = (dec(st.get("realized_pnl_usd", "0.00")) + net_d).quantize(Q_LEDGER)
            st["equity_usd"] = str(new_eq.quantize(Q_USD))
            st["realized_pnl_usd"] = str(new_realized.quantize(Q_USD))

            closed = {
                "trade_id": f"TRD_{bot_id}_{now_ms}",
                "position_id": pos.get("position_id"),
                "bot_id": bot_id,
                "symbol": pos["symbol"],
                "side": pos["side"],
                "direction": pos["direction"],
                "entry_price": pos["entry_price"],
                "exit_price": str(exit_px.quantize(Q_PRICE)),
                "stop_loss": pos.get("stop_loss", pos["entry_price"]),
                "take_profit": pos.get("take_profit", pos["entry_price"]),
                "notional_usd": str(notional_d.quantize(Q_USD)),
                "quantity": pos["quantity"],
                "gross_pnl_usd": str(gross_d),
                "fee_usd": str(fee_d),
                "net_pnl_usd": str(net_d),
                "exit_reason": reason,
                "opened_at_ms": pos.get("opened_at_ms", now_ms),
                "opened_at_utc": pos["opened_at_utc"],
                "closed_at_utc": datetime.datetime.fromtimestamp(now_ms / 1000.0, tz=datetime.timezone.utc).isoformat(),
                "closed_at_ms": now_ms,
                "equity_after_usd": st["equity_usd"],
            }
            st.setdefault("closed_trades", []).append(closed)
            cd_ledger = BOT5_COOLDOWN_LEDGER if bot_id == "NEON_5" else BOT6_COOLDOWN_LEDGER
            cd_min = int(cfg.get("tp_cooldown_minutes", 15)) if net_d > ZERO else int(cfg.get("sl_cooldown_minutes", 45))
            cd_ledger.record_exit_cooldown(pos["symbol"], minutes=cd_min, now_ms=now_ms)
            self._save_state(bot_id)
            self._record_closed_to_ledger(closed)
            return {"success": True, "closed_trade": closed}

    def reset_paper_account(self, bot_id: str, initial_equity: str = "200.00") -> Dict[str, Any]:
        with self._lock:
            eq_str = str(dec(initial_equity, "200.00").quantize(Q_USD))
            fresh = _default_paper_state(bot_id, initial_equity=eq_str)
            if bot_id == "NEON_5":
                self.state5 = fresh
            else:
                self.state6 = fresh
            self._save_state(bot_id)
            return {"success": True, "equity_usd": eq_str}

    def run_paper_tick(self) -> None:
        """One fail-closed 24/7 PAPER maintenance cycle for BOT-05 and BOT-06."""
        for bot_id in ("NEON_5", "NEON_6"):
            try:
                cfg = load_bot5_config() if bot_id == "NEON_5" else load_bot6_config()
                if not cfg.get("enabled", True):
                    continue
                with self._lock:
                    st = self.state5 if bot_id == "NEON_5" else self.state6
                    now_ms = _now_ms()
                    # Monitor existing open positions / resting GTX limits
                    for pos in list(st.get("open_positions") or []):
                        sym = pos["symbol"]
                        bars = self.kline_fetcher(sym, 40)
                        if not bars:
                            continue
                        last_bar = bars[-1]
                        mark_d = dec(last_bar["close"])
                        pos["last_mark_price"] = str(mark_d.quantize(Q_PRICE))

                        if bot_id == "NEON_6" and pos.get("order_state") == "RESTING_POST_ONLY":
                            status = step_bot6_resting_order(
                                pos,
                                bar_low=dec(last_bar["low"]),
                                bar_high=dec(last_bar["high"]),
                                now_ms=now_ms,
                                timeout_minutes=int(cfg.get("limit_cancel_timeout_minutes", 45)),
                            )
                            if status == "EXPIRED_UNFILLED_GTX":
                                st["open_positions"] = [p for p in st["open_positions"] if p["position_id"] != pos["position_id"]]
                                st["expired_unfilled_limits_count"] = int(st.get("expired_unfilled_limits_count", 0)) + 1
                                self._save_state(bot_id)
                                continue
                            elif status == "FILLED_MAKER":
                                self._save_state(bot_id)
                            else:
                                continue

                        # Update unrealized PnL & check SL/TP
                        entry_d = dec(pos["entry_price"])
                        qty_d = dec(pos["quantity"])
                        is_l = pos["direction"] == "LONG"
                        unr_d = ((mark_d - entry_d) * qty_d) if is_l else ((entry_d - mark_d) * qty_d)
                        pos["unrealized_pnl_usd"] = str(unr_d.quantize(Q_USD))

                        sl_d = dec(pos["stop_loss"])
                        tp_d = dec(pos["take_profit"])
                        hit_sl = (dec(last_bar["low"]) <= sl_d) if is_l else (dec(last_bar["high"]) >= sl_d)
                        hit_tp = (dec(last_bar["high"]) >= tp_d) if is_l else (dec(last_bar["low"]) <= tp_d)
                        if hit_sl:
                            pos["last_mark_price"] = pos["stop_loss"]
                            self.close_paper_position(bot_id, pos["position_id"], reason="STOP_LOSS")
                        elif hit_tp:
                            pos["last_mark_price"] = pos["take_profit"]
                            self.close_paper_position(bot_id, pos["position_id"], reason="TAKE_PROFIT")
                        elif now_ms >= int(pos.get("expires_at_ms") or 0):
                            self.close_paper_position(bot_id, pos["position_id"], reason="TIME_SWEEP")
                        elif bot_id == "NEON_5":
                            peak_d = dec(pos.get("peak_favorable_price", entry_d))
                            new_peak = max(peak_d, dec(last_bar["high"])) if is_l else min(peak_d, dec(last_bar["low"]))
                            pos["peak_favorable_price"] = str(new_peak)
                            r = evaluate_bot5_position_ratchet(
                                side=pos["side"],
                                entry_price=entry_d,
                                initial_stop_loss=dec(pos.get("initial_stop_loss", sl_d)),
                                current_stop_loss=sl_d,
                                peak_favorable_price=new_peak,
                                atr_price_units=max(entry_d * Decimal("0.005"), abs(dec(last_bar["high"]) - dec(last_bar["low"]))),
                                config=cfg,
                            )
                            if r["should_update"]:
                                pos["stop_loss"] = str(r["recommended_stop_loss"].quantize(Q_PRICE))
                                pos["be_locked"] = True
                                if r["stage"] == "STAGE_2_ATR_TRAIL":
                                    pos["trail_active"] = True
                                self._save_state(bot_id)

                    # Auto-dispatch paper entries when auto_trade=True
                    if cfg.get("auto_trade", False):
                        scan_res = self.scan(bot_id)
                        for sig in (scan_res.get("approved_signals") or []):
                            if len(st.get("open_positions") or []) >= int(cfg.get("max_concurrent_positions", 2)):
                                break
                            self.open_paper_order(bot_id, sig["symbol"], force=False)
            except Exception as exc:
                logger.debug("[BOT5/6 PAPER TICK] %s error: %s", bot_id, exc)

    def _watchdog_loop(self) -> None:
        while not self._stop_event.wait(60.0):
            self.run_paper_tick()


def create_bot5_bot6_blueprint(
    darwin_daemon: Any = None,
    experience_recorder: Any = None,
    controller: Optional[NeonTwinPaperController] = None,
    start_watchdog: bool = True,
) -> Blueprint:
    bp = Blueprint("bot5_bot6_twins", __name__)
    ctrl = controller or NeonTwinPaperController(
        darwin_daemon=darwin_daemon,
        experience_recorder=experience_recorder,
        start_watchdog=start_watchdog,
    )
    bp.twin_controller = ctrl  # type: ignore[attr-defined]

    # Dedicated page routes
    @bp.route("/bot-5", methods=["GET"])
    @bp.route("/bot05", methods=["GET"])
    def page_bot5():
        return render_template("index.html", initial_view="bot5")

    @bp.route("/bot-6", methods=["GET"])
    @bp.route("/bot06", methods=["GET"])
    def page_bot6():
        return render_template("index.html", initial_view="bot6")

    # ---- BOT-05 (NEON-5 Trend Runner) 8 Endpoints ----
    @bp.route("/api/bot5/state", methods=["GET"])
    def api_bot5_state():
        sym = request.args.get("symbol")
        return jsonify({"success": True, "state": ctrl.get_state("NEON_5", symbol=sym)})

    @bp.route("/api/bot5/scan", methods=["GET"])
    def api_bot5_scan():
        sym = request.args.get("symbol")
        return jsonify({"success": True, "scanner": ctrl.scan("NEON_5", focus_symbol=sym)})

    @bp.route("/api/bot5/chart/<symbol>", methods=["GET"])
    @bp.route("/api/bot5/symbol/<symbol>", methods=["GET"])
    def api_bot5_chart(symbol: str):
        scan_res = ctrl.scan("NEON_5", focus_symbol=symbol)
        ch = ctrl.get_chart("NEON_5", symbol, scan_res=scan_res)
        return jsonify({"success": True, "symbol": ch["symbol"], "chart": ch, "candles": ch["overlay"]["candles"], "overlays": ch["overlay"], "evaluation": ch["evaluation"]})

    @bp.route("/api/bot5/config", methods=["POST"])
    def api_bot5_config():
        patch = request.get_json(silent=True) or {}
        cfg = save_bot5_config(patch)
        return jsonify({"success": True, "config": cfg})

    @bp.route("/api/bot5/order", methods=["POST"])
    def api_bot5_order():
        body = request.get_json(silent=True) or {}
        res = ctrl.open_paper_order("NEON_5", str(body.get("symbol") or ""), force=bool(body.get("force", False)))
        return jsonify(res), (200 if res.get("success") else 400)

    @bp.route("/api/bot5/close", methods=["POST"])
    def api_bot5_close():
        body = request.get_json(silent=True) or {}
        res = ctrl.close_paper_position("NEON_5", str(body.get("position_id") or ""))
        return jsonify(res), (200 if res.get("success") else 400)

    @bp.route("/api/bot5/reset", methods=["POST"])
    def api_bot5_reset():
        body = request.get_json(silent=True) or {}
        res = ctrl.reset_paper_account("NEON_5", str(body.get("initial_equity_usd") or "200.00"))
        return jsonify(res)

    @bp.route("/api/bot5/backtest", methods=["POST"])
    def api_bot5_backtest():
        body = request.get_json(silent=True) or {}
        sym = str(body.get("symbol") or "BTCUSDT").strip().upper()
        return jsonify({"success": True, "backtest": ctrl.run_backtest("NEON_5", sym)})

    # ---- BOT-06 (NEON-6 GTX Maker Arbiter) 8 Endpoints ----
    @bp.route("/api/bot6/state", methods=["GET"])
    def api_bot6_state():
        sym = request.args.get("symbol")
        return jsonify({"success": True, "state": ctrl.get_state("NEON_6", symbol=sym)})

    @bp.route("/api/bot6/scan", methods=["GET"])
    def api_bot6_scan():
        sym = request.args.get("symbol")
        return jsonify({"success": True, "scanner": ctrl.scan("NEON_6", focus_symbol=sym)})

    @bp.route("/api/bot6/chart/<symbol>", methods=["GET"])
    @bp.route("/api/bot6/symbol/<symbol>", methods=["GET"])
    def api_bot6_chart(symbol: str):
        scan_res = ctrl.scan("NEON_6", focus_symbol=symbol)
        ch = ctrl.get_chart("NEON_6", symbol, scan_res=scan_res)
        return jsonify({"success": True, "symbol": ch["symbol"], "chart": ch, "candles": ch["overlay"]["candles"], "overlays": ch["overlay"], "evaluation": ch["evaluation"]})

    @bp.route("/api/bot6/config", methods=["POST"])
    def api_bot6_config():
        patch = request.get_json(silent=True) or {}
        cfg = save_bot6_config(patch)
        return jsonify({"success": True, "config": cfg})

    @bp.route("/api/bot6/order", methods=["POST"])
    def api_bot6_order():
        body = request.get_json(silent=True) or {}
        res = ctrl.open_paper_order("NEON_6", str(body.get("symbol") or ""), force=bool(body.get("force", False)))
        return jsonify(res), (200 if res.get("success") else 400)

    @bp.route("/api/bot6/close", methods=["POST"])
    def api_bot6_close():
        body = request.get_json(silent=True) or {}
        res = ctrl.close_paper_position("NEON_6", str(body.get("position_id") or ""))
        return jsonify(res), (200 if res.get("success") else 400)

    @bp.route("/api/bot6/reset", methods=["POST"])
    def api_bot6_reset():
        body = request.get_json(silent=True) or {}
        res = ctrl.reset_paper_account("NEON_6", str(body.get("initial_equity_usd") or "200.00"))
        return jsonify(res)

    @bp.route("/api/bot6/backtest", methods=["POST"])
    def api_bot6_backtest():
        body = request.get_json(silent=True) or {}
        sym = str(body.get("symbol") or "LINKUSDT").strip().upper()
        return jsonify({"success": True, "backtest": ctrl.run_backtest("NEON_6", sym)})

    return bp
