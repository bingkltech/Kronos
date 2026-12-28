#!/usr/bin/env python3
"""
scripts/neon_paper_daemon.py — 24/7 Local PAPER Daemon for BOT-05 (NEON-5) & BOT-06 (NEON-6) v2.0.

Zero-float (`Decimal`) accounting, closed-bar only (`iloc[:-1]`), realistic Binance Futures
fees + exit slippage, escalating anti-revenge 2-loss 24h lockout, persistent watermarks, and
deterministic SHA-256 `trade_id`s written directly to `data/unified_trade_ledger.db`.

Fail-closed PAPER-only: NEVER places real orders or touches AWS live execution.
"""

from __future__ import annotations

import argparse
import datetime
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import logging
import os
import signal
import sys
import time
from typing import Any, Callable, Dict, List, Optional
import urllib.request

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from ledger.writer import UnifiedLedgerWriter
from src.quant.neon_strategy import (
    NEON_ALPHA_UTC_HOURS,
    NEON_BLEED_BLOCKLIST,
    NEON_CORE_UNIVERSE,
    calc_adx,
    calc_atr,
    calc_ema,
    calc_rolling_vwap,
    evaluate_neon_v2_conviction,
    load_neon_config,
)

logger = logging.getLogger("kronos.neon_paper_daemon")

ZERO = Decimal("0")
Q6 = Decimal("0.000001")
Q4 = Decimal("0.0001")
BINANCE_FAPI_KLINES = "https://fapi.binance.com/fapi/v1/klines"
BINANCE_VISION_KLINES = "https://data-api.binance.vision/api/v3/klines"
DEFAULT_STATE_PATH = os.path.join(PROJECT_ROOT, "logs", "neon_paper_status.json")
DEFAULT_WATERMARK_PATH = os.path.join(PROJECT_ROOT, "logs", "neon_paper_last_seen.json")


def _d(v: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(v))
    except Exception:
        return Decimal(default)


def fetch_1h_klines(symbol: str, limit: int = 120) -> List[Dict[str, Any]]:
    """Read-only public Binance USD-M Futures 1h klines via Kronos shared cache (180s TTL)."""
    raw: List[Any] = []
    try:
        from src.quant.shared_market_cache import get_shared_klines
        raw = get_shared_klines(symbol.upper(), interval="1h", limit=limit, ttl_seconds=180, timeout=8) or []
    except Exception:
        raw = []

    if not raw:
        for base in (BINANCE_FAPI_KLINES, BINANCE_VISION_KLINES):
            try:
                url = f"{base}?symbol={symbol.upper()}&interval=1h&limit={limit}"
                req = urllib.request.Request(url, headers={"User-Agent": "Kronos-NeonPaper/2.0"})
                with urllib.request.urlopen(req, timeout=8.0) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                if raw:
                    break
            except Exception:
                continue

    candles: List[Dict[str, Any]] = []
    for k in raw:
        ts = datetime.datetime.fromtimestamp(int(k[0]) / 1000.0, tz=datetime.timezone.utc).isoformat()
        candles.append({
            "timestamp": ts,
            "open": float(k[1]),
            "high": float(k[2]),
            "low": float(k[3]),
            "close": float(k[4]),
            "volume": float(k[5]),
        })
    return candles


def _det_trade_id(bot_id: str, symbol: str, side: str, ts_open: str, ts_close: str) -> str:
    raw = f"{bot_id}|{symbol}|{side}|{ts_open}|{ts_close}"
    return "NEON-" + hashlib.sha256(raw.encode("utf-8")).hexdigest()[:20]


class NeonPaperEngine:
    """Single NEON v2.0 paper book (used independently for BOT-05 NEON-5 and BOT-06 NEON-6)."""

    def __init__(
        self,
        bot_id: str,
        ledger: UnifiedLedgerWriter,
        equity_usd: Decimal = Decimal("200.00"),
        min_adx_floor: float = 20.0,
        max_cost_ratio_pct: Decimal = Decimal("12.0"),
        max_concurrent: int = 3,
    ):
        self.bot_id = bot_id
        self.ledger = ledger
        self.equity_usd = _d(equity_usd, "200.00")
        self.min_adx_floor = float(min_adx_floor)
        self.max_cost_ratio_pct = _d(max_cost_ratio_pct, "12.0")
        self.max_concurrent = max(1, int(max_concurrent))

        self.positions: Dict[str, Dict[str, Any]] = {}
        self.last_loss_ts: Dict[str, float] = {}
        self.consec_losses: Dict[str, int] = {}
        self.last_seen_ts: Dict[str, str] = {}
        self.closed_count: int = 0
        self.wins_count: int = 0
        self._darwin_router = None
        self._alpha_recorder = None
        try:
            from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter
            from src.quant.alpha.experience_recorder import AlphaExperienceRecorder
            self._darwin_router = DarwinFileSnapshotRouter()
            self._alpha_recorder = AlphaExperienceRecorder()
        except Exception:
            pass

    def _compute_pnl(
        self,
        pos: Dict[str, Any],
        exit_px: Decimal,
        is_maker_exit: bool,
        cfg: Dict[str, Any],
    ) -> tuple[Decimal, Decimal, Decimal, Decimal]:
        """Return `(fees_usd, slippage_usd, net_pnl_usd, net_pnl_pct)` in exact Decimal."""
        entry = pos["entry_d"]
        qty = pos["qty_d"]
        is_long = pos["side"] == "LONG"
        gross = (exit_px - entry) * qty if is_long else (entry - exit_px) * qty
        maker_rate = _d(cfg.get("maker_fee_rate", "0.0002"))
        taker_rate = _d(cfg.get("taker_fee_rate", "0.00045"))
        slip_rate = _d(cfg.get("slippage_bps", "2.0")) / Decimal("10000")
        exit_fee_rate = maker_rate if is_maker_exit else taker_rate

        fees = (entry * qty * maker_rate + exit_px * qty * exit_fee_rate).quantize(Q6, rounding=ROUND_HALF_UP)
        slip = ZERO if is_maker_exit else (exit_px * qty * slip_rate).quantize(Q6, rounding=ROUND_HALF_UP)
        net = (gross - fees - slip).quantize(Q6, rounding=ROUND_HALF_UP)
        pct = (net / self.equity_usd).quantize(Q6, rounding=ROUND_HALF_UP) if self.equity_usd > ZERO else ZERO
        return fees, slip, net, pct

    def _close_position(
        self,
        sym: str,
        bar: Dict[str, Any],
        exit_px: Decimal,
        reason: str,
        is_maker_exit: bool,
        cfg: Dict[str, Any],
    ) -> Dict[str, Any]:
        pos = self.positions.pop(sym)
        fees, slip, net, pct = self._compute_pnl(pos, exit_px, is_maker_exit, cfg)
        self.equity_usd = max(Decimal("1.00"), (self.equity_usd + net).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
        self.closed_count += 1
        try:
            ts_sec = datetime.datetime.fromisoformat(bar["timestamp"].replace("Z", "+00:00")).timestamp()
        except Exception:
            ts_sec = time.time()

        if net > ZERO:
            self.wins_count += 1
            self.consec_losses[sym] = 0
        else:
            self.last_loss_ts[sym] = ts_sec
            self.consec_losses[sym] = self.consec_losses.get(sym, 0) + 1

        tid = _det_trade_id(self.bot_id, sym, pos["side"], pos["opened_at"], bar["timestamp"])
        slip_bps = ZERO if is_maker_exit else _d(cfg.get("slippage_bps", "2.0"))
        rec = {
            "trade_id": tid,
            "timestamp_open": pos["opened_at"],
            "timestamp_close": bar["timestamp"],
            "bot_id": self.bot_id,
            "mode": "PAPER",
            "strategy_tag": f"NEON_V2_{reason}",
            "symbol": sym,
            "side": pos["side"],
            "entry_price": str(pos["entry_d"]),
            "exit_price": str(exit_px),
            "position_size": str(pos["qty_d"]),
            "fees_paid": str(fees),
            "slippage_bps": str(slip_bps),
            "net_pnl": str(net),
            "net_pnl_pct": str(pct),
            "exit_reason": reason,
            "market_regime_snapshot": {
                "regime": pos["macro_regime"],
                "slippage_usd": str(slip),
                "realism_version": "v2_neon_paper",
                "adx_14": round(pos["entry_adx"], 1),
                "alpha_shadow_multiplier": pos.get("alpha_shadow_multiplier", "1.0000"),
                "alpha_shadow_verdict": pos.get("alpha_shadow_verdict", "UNAVAILABLE"),
            },
        }
        self.ledger.enqueue_trade(rec)
        # Emit closed-trade outcome to ALPHA 18D ExperienceRecorder (unified with all other bots)
        if self._alpha_recorder is not None:
            try:
                exp_id = pos.get("alpha_exp_id")
                if exp_id:
                    gross_r = (
                        ((exit_px - pos["entry_d"]) / pos["entry_d"])
                        if pos["side"] == "LONG"
                        else ((pos["entry_d"] - exit_px) / pos["entry_d"])
                    )
                    notional = pos["entry_d"] * pos["qty_d"]
                    net_r = (net / notional) if notional > ZERO else pct
                    self._alpha_recorder.record_exit(
                        exp_id=exp_id,
                        gross_ret_pct=gross_r,
                        net_ret_pct=net_r,
                        exit_reason=reason,
                    )
            except Exception:
                pass
        return rec

    def step_symbol(self, symbol: str, candles_raw: List[Dict[str, Any]], macro_regime: str = "NEUTRAL") -> int:
        """Evaluate latest newly closed 1h bar strictly without lookahead. Returns event count."""
        sym = symbol.upper()
        if sym in NEON_BLEED_BLOCKLIST or len(candles_raw) < 62:
            return 0
        # Strip forming unclosed 1h bar to guarantee zero intra-bar repainting
        candles = candles_raw[:-1]
        latest = candles[-1]
        prev = candles[-2]
        last_ts = self.last_seen_ts.get(sym)
        if last_ts is None:
            self.last_seen_ts[sym] = latest["timestamp"]
            logger.info("[%s] Seeded closed-bar watermark %s @ %s", self.bot_id, sym, latest["timestamp"])
            return 0
        if latest["timestamp"] <= last_ts:
            return 0
        self.last_seen_ts[sym] = latest["timestamp"]

        cfg = load_neon_config()
        if not cfg.get("enabled", True):
            return 0

        closes = [c["close"] for c in candles]
        e9 = calc_ema(closes, 9)
        e21 = calc_ema(closes, 21)
        e55 = calc_ema(closes, 55)
        a14 = calc_atr(candles, 14)
        x14 = calc_adx(candles, 14)
        i = len(candles) - 1

        # 1. Manage open position (check existing SL/TP FIRST before ratcheting trail for next bar)
        pos = self.positions.get(sym)
        if pos is not None:
            pos["bars_held"] += 1
            is_long = pos["side"] == "LONG"
            fav = Decimal(str(latest["high"] if is_long else latest["low"]))
            adv = Decimal(str(latest["low"] if is_long else latest["high"]))
            sl = pos["sl_d"]
            tp = pos["tp_d"]
            if (is_long and adv <= sl) or (not is_long and adv >= sl):
                self._close_position(sym, latest, sl, "RATCHET_PROFIT" if pos["be_locked"] else "STOP_LOSS", False, cfg)
                return 1
            if (is_long and fav >= tp) or (not is_long and fav <= tp):
                self._close_position(sym, latest, tp, "TP_TARGET", True, cfg)
                return 1
            if pos["bars_held"] >= int(cfg.get("max_hold_hours", 18)):
                self._close_position(sym, latest, Decimal(str(latest["close"])), "TIME_SWEEP", False, cfg)
                return 1

            risk_dist = pos["risk_dist_d"]
            fav_r = ((fav - pos["entry_d"]) / risk_dist) if is_long else ((pos["entry_d"] - fav) / risk_dist)
            if fav_r >= _d(cfg.get("be_lock_r_multiple", "1.25")) and not pos["be_locked"]:
                pos["be_locked"] = True
                pos["sl_d"] = (pos["entry_d"] * Decimal("1.0014" if is_long else "0.9986")).quantize(Q6)
            if fav_r >= _d(cfg.get("trail_start_r_multiple", "1.65")):
                t_mult = _d(cfg.get("trail_atr_multiplier", "1.5"))
                atr_d = Decimal(str(max(1e-9, a14[i])))
                cand_sl = (fav - atr_d * t_mult) if is_long else (fav + atr_d * t_mult)
                pos["sl_d"] = max(pos["sl_d"], cand_sl).quantize(Q6) if is_long else min(pos["sl_d"], cand_sl).quantize(Q6)
            return 0

        # 2. Entry check on newly closed 1h bar
        if len(self.positions) >= self.max_concurrent:
            return 0
        try:
            dt = datetime.datetime.fromisoformat(latest["timestamp"].replace("Z", "+00:00"))
            utc_hour = dt.hour
            now_sec = dt.timestamp()
        except Exception:
            return 0

        if cfg.get("session_gate_enabled", True) and utc_hour not in NEON_ALPHA_UTC_HOURS:
            return 0
        eff_min_adx = max(self.min_adx_floor, float(cfg.get("min_adx_14", 20)))
        if x14[i] < eff_min_adx:
            return 0

        vwap24 = calc_rolling_vwap(candles, i, 24)
        up = e9[i] > e21[i] > e55[i] and latest["close"] > vwap24
        dn = e9[i] < e21[i] < e55[i] and latest["close"] < vwap24
        ext = abs(latest["close"] - e21[i]) / max(1e-9, a14[i])
        if ext > float(cfg.get("max_atr_extension", 2.2)):
            return 0

        side: Optional[str] = None
        if up and (latest["low"] <= e9[i] * 1.002 or prev["low"] <= e21[i - 1] * 1.002) and latest["close"] > latest["open"] and latest["close"] > prev["high"]:
            side = "LONG"
        elif dn and (latest["high"] >= e9[i] * 0.998 or prev["high"] >= e21[i - 1] * 0.998) and latest["close"] < latest["open"] and latest["close"] < prev["low"]:
            side = "SHORT"
        if side is None:
            return 0

        entry_d = Decimal(str(latest["close"])).quantize(Q6)
        sl_floor = entry_d * (_d(cfg.get("min_noise_floor_sl_pct", "0.75")) / Decimal("100"))
        sl_dist = max(sl_floor, Decimal(str(a14[i])) * _d(cfg.get("sl_atr_multiplier", "1.4"))).quantize(Q6)
        tp_mult = _d(cfg.get("tp_r_multiple", "2.5"))
        tp_dist = (sl_dist * tp_mult).quantize(Q6)
        tp_pct = tp_dist / entry_d if entry_d > ZERO else ZERO

        mins_since_loss = ((now_sec - self.last_loss_ts[sym]) / 60.0) if sym in self.last_loss_ts else None
        gate = evaluate_neon_v2_conviction(
            side=side,
            macro_regime=macro_regime,
            adx_14=x14[i],
            tp_distance_pct=tp_pct,
            cfg=cfg,
            consecutive_losses=self.consec_losses.get(sym, 0),
            minutes_since_last_loss=mins_since_loss,
        )
        if not gate.get("allowed"):
            return 0
        if _d(gate.get("cost_ratio_pct", "0")) > self.max_cost_ratio_pct:
            return 0

        risk_usd = self.equity_usd * (_d(cfg.get("risk_per_trade_pct", "1.5")) / Decimal("100")) * _d(gate.get("risk_scale", "1.0"))
        qty_d = (risk_usd / sl_dist).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
        max_notl = self.equity_usd * _d(cfg.get("max_leverage", "3.5"))
        if entry_d * qty_d > max_notl:
            qty_d = (max_notl / entry_d).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
        if qty_d <= ZERO:
            return 0

        # Advisory / shadow consultation of 24/7 AlphaSovereignLearner at entry (zero execution impact)
        alpha_shadow_mult = "1.0000"
        alpha_shadow_verdict = "UNAVAILABLE"
        try:
            from src.quant.alpha.sovereign_learner import AlphaSovereignLearner
            _sov = AlphaSovereignLearner()
            _alloc = _sov.recommend_risk_multiplier(
                self.bot_id, "NEON_V2", sym, side, utc_hour=utc_hour
            )
            alpha_shadow_mult = str(_alloc.get("multiplier", "1.0000"))
            alpha_shadow_verdict = str(_alloc.get("verdict", "NEUTRAL"))
        except Exception:
            pass

        alpha_exp_id = None
        if self._alpha_recorder is not None and self._darwin_router is not None:
            try:
                sv_info = self._darwin_router.get_live_state_vector(sym)
                if sv_info and len(sv_info.get("state_vector", [])) == 18:
                    alpha_exp_id = self._alpha_recorder.record_entry(
                        bot_id=self.bot_id,
                        symbol=sym,
                        side=side,
                        entry_price=entry_d,
                        state_vector=sv_info["state_vector"],
                        cell=str(sv_info.get("cell", "CELL_A_TREND")),
                        provenance="PAPER_V3",
                    )
            except Exception:
                pass

        is_long = side == "LONG"
        sl_d = (entry_d - sl_dist) if is_long else (entry_d + sl_dist)
        tp_d = (entry_d + tp_dist) if is_long else (entry_d - tp_dist)
        self.positions[sym] = {
            "side": side,
            "entry_d": entry_d,
            "sl_d": sl_d.quantize(Q6),
            "tp_d": tp_d.quantize(Q6),
            "risk_dist_d": sl_dist,
            "qty_d": qty_d,
            "opened_at": latest["timestamp"],
            "bars_held": 0,
            "be_locked": False,
            "macro_regime": macro_regime,
            "entry_adx": x14[i],
            "alpha_shadow_multiplier": alpha_shadow_mult,
            "alpha_shadow_verdict": alpha_shadow_verdict,
            "alpha_exp_id": alpha_exp_id,
        }
        logger.info("[%s] OPEN PAPER %s %s @ %s | SL %s | TP %s | qty %s", self.bot_id, side, sym, entry_d, sl_d, tp_d, qty_d)
        return 1


def _load_seen(path: str) -> Dict[str, Dict[str, str]]:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_seen(path: str, data: Dict[str, Dict[str, str]]) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)


def _write_heartbeat(path: str, engines: List[NeonPaperEngine], cycle: int, events: int) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    payload = {
        "mode": "PAPER",
        "version": "2.0.0",
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "cycle_count": cycle,
        "last_cycle_events": events,
        "engines": {
            e.bot_id: {
                "equity_usd": str(e.equity_usd),
                "open_positions": len(e.positions),
                "open_symbols": sorted(e.positions.keys()),
                "closed_count": e.closed_count,
                "wins_count": e.wins_count,
            }
            for e in engines
        },
    }
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    os.replace(tmp, path)


def _load_darwin_fleet_allocations(state_path: Optional[str] = None) -> Dict[str, Any]:
    """Reads live Darwin allocations for BOT-05_NEON5 & BOT-06_NEON6 (zero REST weight)."""
    path = state_path or os.path.join(PROJECT_ROOT, "data", "darwin_arena_state.json")
    if not os.path.exists(path):
        return {}
    try:
        if (time.time() - os.path.getmtime(path)) > 300.0:
            return {}
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        return {
            "allocations": data.get("fleet_allocations") or {},
            "quarantined": set((data.get("win_lift_proof") or {}).get("quarantined_symbols") or []),
        }
    except Exception:
        return {}


def run_cycle(
    engines: List[NeonPaperEngine],
    fetcher: Callable[[str, int], List[Dict[str, Any]]] = fetch_1h_klines,
    symbols: Optional[List[str]] = None,
) -> Dict[str, Any]:
    darwin_info = _load_darwin_fleet_allocations() if symbols is None else {}
    darwin_allocs = darwin_info.get("allocations", {})
    darwin_quarantined = darwin_info.get("quarantined", set())
    bot_key_map = {"NEON_5": "BOT-05_NEON5", "NEON_6": "BOT-06_NEON6"}

    # Build per-engine clean symbol lists (unified with Darwin Sovereign Fleet Supply)
    per_engine_syms: Dict[str, List[str]] = {}
    all_fetch_syms: List[str] = []
    seen_fetch = set()

    for eng in engines:
        open_syms = list(eng.positions.keys())
        if symbols is not None:
            eng_syms = [s for s in symbols if s not in NEON_BLEED_BLOCKLIST]
        else:
            d_entry = darwin_allocs.get(bot_key_map.get(eng.bot_id, ""), {})
            d_syms = [s for s in (d_entry.get("symbols") or []) if s not in NEON_BLEED_BLOCKLIST]
            d_mode = str(d_entry.get("mode", "ADVISORY")).upper()
            if d_syms and d_mode == "ENFORCE":
                base_list = d_syms
            else:
                clean_core = [s for s in NEON_CORE_UNIVERSE if s not in NEON_BLEED_BLOCKLIST and s not in darwin_quarantined]
                base_list = list(dict.fromkeys(d_syms + clean_core))
            eng_syms = list(dict.fromkeys(open_syms + base_list))
        per_engine_syms[eng.bot_id] = eng_syms
        for s in eng_syms:
            if s not in seen_fetch:
                seen_fetch.add(s)
                all_fetch_syms.append(s)

    if "BTCUSDT" not in seen_fetch:
        all_fetch_syms.append("BTCUSDT")

    # Fetch once per symbol and share across NEON-5 and NEON-6 (zero duplicate API calls!)
    cache: Dict[str, List[Dict[str, Any]]] = {}
    errors: Dict[str, str] = {}
    for sym in all_fetch_syms:
        try:
            cache[sym] = fetcher(sym, 120)
        except Exception as exc:
            errors[sym] = str(exc)

    btc = cache.get("BTCUSDT", [])
    macro_regime = "NEUTRAL"
    if len(btc) >= 60:
        bc = [c["close"] for c in btc[:-1]]
        macro_regime = "BULLISH" if bc[-1] > calc_ema(bc, 55)[-1] else "BEARISH"

    total_ev = 0
    for eng in engines:
        for sym in per_engine_syms.get(eng.bot_id, []):
            cands = cache.get(sym)
            if cands:
                total_ev += eng.step_symbol(sym, cands, macro_regime=macro_regime)
    return {"symbols": all_fetch_syms, "events": total_ev, "macro_regime": macro_regime, "errors": errors}


def main() -> int:
    parser = argparse.ArgumentParser(description="Kronos 24/7 NEON v2.0 Paper Daemon (BOT-05 NEON-5 & BOT-06 NEON-6)")
    parser.add_argument("--poll-sec", type=int, default=120)
    parser.add_argument("--equity", default="200.00")
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--status-path", default=DEFAULT_STATE_PATH)
    parser.add_argument("--watermark-path", default=DEFAULT_WATERMARK_PATH)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    ledger = UnifiedLedgerWriter(start_async_worker=True)
    neon5 = NeonPaperEngine("NEON_5", ledger, equity_usd=_d(args.equity), min_adx_floor=20.0, max_cost_ratio_pct=Decimal("12.0"))
    neon6 = NeonPaperEngine("NEON_6", ledger, equity_usd=_d(args.equity), min_adx_floor=22.0, max_cost_ratio_pct=Decimal("8.0"))
    engines = [neon5, neon6]

    saved_seen = _load_seen(args.watermark_path)
    for eng in engines:
        eng.last_seen_ts.update(saved_seen.get(eng.bot_id) or {})

    stop_flag = {"stop": False}
    signal.signal(signal.SIGINT, lambda *_: stop_flag.update(stop=True))
    signal.signal(signal.SIGTERM, lambda *_: stop_flag.update(stop=True))

    cycle = 0
    logger.info("Starting NEON v2.0 24/7 PAPER daemon | engines=[NEON_5, NEON_6] | poll=%ss | fail-closed PAPER only", args.poll_sec)
    try:
        while not stop_flag["stop"]:
            cycle += 1
            res = run_cycle(engines)
            _save_seen(args.watermark_path, {e.bot_id: e.last_seen_ts for e in engines})
            _write_heartbeat(args.status_path, engines, cycle, res["events"])
            logger.info("Cycle #%d | regime=%s | syms=%s | events=%d | errors=%d", cycle, res["macro_regime"], res["symbols"], res["events"], len(res["errors"]))
            if args.once:
                break
            time.sleep(max(15, args.poll_sec))
    finally:
        ledger.close()
        logger.info("NEON v2.0 PAPER daemon stopped cleanly.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
