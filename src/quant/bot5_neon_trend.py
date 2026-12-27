"""
src/quant/bot5_neon_trend.py — BOT-05 (NEON-5): Standalone Confirmed-Close Trend Runner Engine.

Dissected from NEON Twin Foundation to own Multi-Hour Trend Continuation (1h–10h sweet spot):
  - Strictly evaluates confirmed closed 1h bars (zero intra-bar wick repainting).
  - Wilder RMA ADX(14) in [22.0, 55.0] + EMA 9 > 21 > 55 + 24h VWAP alignment.
  - Top-25 Candlestick Anti-Knife Gate 6 Veto (blocks Shooting Star / Bearish Engulfing entries).
  - Honest VIP0 Hybrid Friction Hurdle (9.5 bps round-trip fee + slippage <= 14% of TP).
  - Live 2-Stage Stop-Loss Ratchet (0.85R -> Entry + 0.18% fee lock; 1.30R -> 1.0x ATR trail).
  - Persistent 45m Post-SL / 15m Post-TP Symbol Quarantine Cooldown.
"""

from __future__ import annotations

import datetime
import json
import os
from decimal import Decimal, ROUND_DOWN
from typing import Any, Dict, List, Optional, Set

from src.quant.neon_twin_base import (
    DATA_DIR,
    HUNDRED,
    NEON_ALPHA_UTC_HOURS,
    NEON_CORE_UNIVERSE,
    NEON_QUARANTINED_SYMBOLS,
    ONE,
    PersistentCooldownLedger,
    ZERO,
    calc_ema,
    calc_rolling_vwap,
    calc_rsi,
    calc_wilder_adx,
    calc_wilder_atr,
    compute_live_ratchet_stop,
    dec,
    detect_closed_bar_knife_veto,
    get_session_label,
    slice_confirmed_closed_candles,
)

BOT5_CONFIG_PATH = os.path.join(DATA_DIR, "bot5_neon_trend_config.json")
BOT5_COOLDOWN_LEDGER = PersistentCooldownLedger("bot5_cooldowns.json")

DEFAULT_BOT5_CONFIG: Dict[str, Any] = {
    "bot_id": "NEON_5",
    "bot_slot": "BOT-05",
    "bot_name": "NEON-5 Trend Runner",
    "version": "2.1.0",
    "enabled": True,
    "auto_trade": False,
    "execution_mode": "CONFIRMED_CLOSE_HYBRID",
    "timeframe": "1h",
    "require_closed_candle": True,
    "candlestick_veto_enabled": True,
    "risk_per_trade_pct": "1.50",
    "max_leverage": "3.5",
    "max_concurrent_positions": 2,
    "min_adx_14": "22.0",
    "max_adx_14": "55.0",
    "max_atr_extension": "2.0",
    "sl_atr_multiplier": "1.45",
    "min_noise_floor_sl_pct": "0.85",
    "tp_r_multiple": "2.30",
    "be_lock_r_multiple": "0.85",
    "be_fee_buffer_pct": "0.18",
    "trail_start_r_multiple": "1.30",
    "trail_atr_multiplier": "1.00",
    "max_hold_hours": 10,
    "sl_cooldown_minutes": 45,
    "tp_cooldown_minutes": 15,
    "session_gate_enabled": True,
    "allow_quarantined_symbols": False,
    "maker_fee_rate": "0.0002",
    "taker_fee_rate": "0.0005",
    "max_fee_to_tp_pct": "14.0",
}


def load_bot5_config() -> Dict[str, Any]:
    cfg = dict(DEFAULT_BOT5_CONFIG)
    if os.path.exists(BOT5_CONFIG_PATH):
        try:
            with open(BOT5_CONFIG_PATH, "r", encoding="utf-8") as f:
                saved = json.load(f)
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
    cfg["bot_id"] = "NEON_5"
    cfg["bot_slot"] = "BOT-05"
    return cfg


def evaluate_bot5_universe(
    tickers: Dict[str, Any],
    account_equity: Decimal,
    live_candles_map: Dict[str, List[Dict[str, Any]]],
    config: Optional[Dict[str, Any]] = None,
    active_symbols: Optional[Set[str]] = None,
    now_utc: Optional[datetime.datetime] = None,
) -> Dict[str, Any]:
    """Evaluates BOT-05 NEON-5 Confirmed-Close Trend Runner 6-Gate Scanner in strict Decimal math."""
    cfg = config or load_bot5_config()
    now_dt = now_utc or datetime.datetime.now(datetime.timezone.utc)
    now_ms = int(now_dt.timestamp() * 1000)
    utc_hour = now_dt.hour
    open_syms = set(active_symbols or set())

    session_gate_on = bool(cfg.get("session_gate_enabled", True))
    session_open = (utc_hour in NEON_ALPHA_UTC_HOURS) if session_gate_on else True
    session_window = get_session_label(utc_hour)

    universe = list(NEON_CORE_UNIVERSE)
    if cfg.get("allow_quarantined_symbols"):
        universe.extend(list(NEON_QUARANTINED_SYMBOLS[:3]))

    # Macro breadth across Tier-1 Core
    advances = 0
    for s in NEON_CORE_UNIVERSE:
        tk = tickers.get(s) or {}
        if float(tk.get("priceChangePercent") or tk.get("change24h") or 0.0) >= 0.0:
            advances += 1
    breadth_ratio = advances / len(NEON_CORE_UNIVERSE)
    macro_regime = (
        "BULL_EXPANSION" if breadth_ratio >= 0.60
        else "BEAR_DISTRIBUTION" if breadth_ratio <= 0.40
        else "CHOP_COMPRESSION"
    )

    min_adx = float(cfg.get("min_adx_14", 22.0))
    max_adx = float(cfg.get("max_adx_14", 55.0))
    max_ext = float(cfg.get("max_atr_extension", 2.0))
    max_slots = int(cfg.get("max_concurrent_positions", 2))
    risk_pct_d = dec(cfg.get("risk_per_trade_pct", "1.50")) / HUNDRED
    max_lev_d = dec(cfg.get("max_leverage", "3.5"))
    min_floor_sl_d = dec(cfg.get("min_noise_floor_sl_pct", "0.85")) / HUNDRED
    sl_atr_mult_d = dec(cfg.get("sl_atr_multiplier", "1.45"))
    tp_r_d = dec(cfg.get("tp_r_multiple", "2.30"))
    be_r_d = dec(cfg.get("be_lock_r_multiple", "0.85"))
    be_buf_d = dec(cfg.get("be_fee_buffer_pct", "0.18")) / HUNDRED
    trail_r_d = dec(cfg.get("trail_start_r_multiple", "1.30"))
    max_fee_to_tp_d = dec(cfg.get("max_fee_to_tp_pct", "14.0"))

    evaluations: List[Dict[str, Any]] = []
    core_set = set(NEON_CORE_UNIVERSE)

    for sym in universe:
        raw_bars = live_candles_map.get(sym) or []
        closed_bars, dropped_unclosed = slice_confirmed_closed_candles(
            raw_bars,
            interval=str(cfg.get("timeframe", "1h")),
            require_closed=bool(cfg.get("require_closed_candle", True)),
            now_utc=now_dt,
        )
        if len(closed_bars) < 30:
            continue

        closes = [float(b["close"]) for b in closed_bars]
        e9 = calc_ema(closes, 9)
        e21 = calc_ema(closes, 21)
        e55 = calc_ema(closes, 55)
        atr14 = calc_wilder_atr(closed_bars, 14)
        adx14 = calc_wilder_adx(closed_bars, 14)
        rsi14 = calc_rsi(closes, 14)

        idx = len(closed_bars) - 1
        prev_idx = max(0, idx - 1)
        cbar = closed_bars[idx]
        pbar = closed_bars[prev_idx]

        ref_close = float(cbar["close"])
        mark_px = dec((tickers.get(sym) or {}).get("lastPrice") or ref_close)
        vwap24 = calc_rolling_vwap(closed_bars, idx, 24)
        atr_val = max(ref_close * 0.0025, atr14[idx])
        adx_val = adx14[idx]
        rsi_val = rsi14[idx]
        ext_atr = abs(ref_close - e21[idx]) / atr_val if atr_val > 0 else 0.0

        trend_up = e9[idx] > e21[idx] > e55[idx] and ref_close >= vwap24
        trend_dn = e9[idx] < e21[idx] < e55[idx] and ref_close <= vwap24
        direction = "LONG" if trend_up else ("SHORT" if trend_dn else "FLAT")

        bull_touch = (
            float(cbar["low"]) <= e9[idx] * 1.0035
            or float(cbar["low"]) <= e21[idx] * 1.0035
            or float(pbar["low"]) <= e21[prev_idx] * 1.0035
        )
        bear_touch = (
            float(cbar["high"]) >= e9[idx] * 0.9965
            or float(cbar["high"]) >= e21[idx] * 0.9965
            or float(pbar["high"]) >= e21[prev_idx] * 0.9965
        )
        bull_resume = trend_up and bull_touch and (float(cbar["close"]) > float(cbar["open"])) and (float(cbar["close"]) >= float(pbar["close"])) and (44.0 <= rsi_val <= 68.0)
        bear_resume = trend_dn and bear_touch and (float(cbar["close"]) < float(cbar["open"])) and (float(cbar["close"]) <= float(pbar["close"])) and (32.0 <= rsi_val <= 56.0)

        cd_rem = BOT5_COOLDOWN_LEDGER.remaining_minutes(sym, now_ms)
        veto_long_knife, veto_short_squeeze, knife_pat = detect_closed_bar_knife_veto(cbar, pbar, atr_val)
        knife_conflict = bool(cfg.get("candlestick_veto_enabled", True)) and (
            (direction == "LONG" and veto_long_knife) or (direction == "SHORT" and veto_short_squeeze)
        )

        g1 = (sym in core_set or bool(cfg.get("allow_quarantined_symbols"))) and (cd_rem == 0) and (sym not in open_syms)
        g2 = session_open
        g3 = (direction == "LONG" and macro_regime != "BEAR_DISTRIBUTION") or (direction == "SHORT" and macro_regime != "BULL_EXPANSION")
        g4 = (min_adx <= adx_val <= max_adx) and (ext_atr <= max_ext)
        g5 = (direction == "LONG" and bull_resume) or (direction == "SHORT" and bear_resume)

        atr_d = dec(atr_val)
        ref_close_d = dec(ref_close)
        sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / ref_close_d)
        tp_frac_d = sl_frac_d * tp_r_d

        risk_usd_d = account_equity * risk_pct_d
        raw_notional_d = risk_usd_d / sl_frac_d
        small_acct_cap = max(Decimal("50.00"), account_equity * Decimal("0.45")) if account_equity <= Decimal("2500.00") else Decimal("25000.00")
        notional_d = min(raw_notional_d, account_equity * max_lev_d, small_acct_cap)
        qty_d = (notional_d / mark_px).quantize(Decimal("0.0001"), rounding=ROUND_DOWN)

        # Honest VIP0 all-in friction (9.5 bps roundtrip)
        all_in_friction_d = notional_d * Decimal("0.00095")
        gross_tp_d = notional_d * tp_frac_d
        fee_to_tp_pct_d = (all_in_friction_d / gross_tp_d * HUNDRED) if gross_tp_d > ZERO else HUNDRED

        cap_ok = len(open_syms) < max_slots
        g6 = cap_ok and (fee_to_tp_pct_d <= max_fee_to_tp_d) and (tp_frac_d >= Decimal("0.0150")) and (not knife_conflict)

        gates = [
            {"gate": "G1_CORE_COOLDOWN", "passed": g1, "detail": f"Cooldown {cd_rem}m" if cd_rem > 0 else ("Open" if sym in open_syms else "Tier-1 Ready")},
            {"gate": "G2_PRIME_SESSION", "passed": g2, "detail": session_window},
            {"gate": "G3_REGIME_STACK", "passed": g3 and direction != "FLAT", "detail": f"{direction} vs {macro_regime}"},
            {"gate": "G4_WILDER_ADX", "passed": g4, "detail": f"ADX {adx_val:.1f} · Ext {ext_atr:.2f}x"},
            {"gate": "G5_CLOSED_RESUME", "passed": g5, "detail": f"Closed-bar bounce · RSI {rsi_val:.1f}"},
            {"gate": "G6_KNIFE_FRICTION", "passed": g6, "detail": f"Knife:{knife_pat} · Friction {fee_to_tp_pct_d:.1f}%"},
        ]
        passed_count = sum(1 for g in gates if g["passed"])
        approved = bool(cfg.get("enabled", True)) and (passed_count == 6) and (direction != "FLAT")
        first_fail = next((g for g in gates if not g["passed"]), None)

        is_long = direction == "LONG"
        sl_dist_d = mark_px * sl_frac_d
        tp_dist_d = mark_px * tp_frac_d
        sl_px_d = (mark_px - sl_dist_d) if is_long else (mark_px + sl_dist_d)
        tp_px_d = (mark_px + tp_dist_d) if is_long else (mark_px - tp_dist_d)
        be_trig_d = (mark_px + sl_dist_d * be_r_d) if is_long else (mark_px - sl_dist_d * be_r_d)
        be_sl_d = (mark_px * (ONE + be_buf_d)) if is_long else (mark_px * (ONE - be_buf_d))
        trail_trig_d = (mark_px + sl_dist_d * trail_r_d) if is_long else (mark_px - sl_dist_d * trail_r_d)

        evaluations.append({
            "bot_id": "NEON_5",
            "symbol": sym,
            "direction": direction,
            "side": "BUY" if is_long else ("SELL" if direction == "SHORT" else "FLAT"),
            "approved": approved,
            "conviction_pct": int(round((passed_count / 6.0) * 100)),
            "dropped_unclosed_bar": dropped_unclosed,
            "mark_price": str(mark_px),
            "atr_value": str(atr_d.quantize(Decimal("0.000001"))),
            "adx_14": round(adx_val, 1),
            "rsi_14": round(rsi_val, 1),
            "knife_pattern": knife_pat,
            "cooldown_remaining_min": cd_rem,
            "veto_reason": None if approved else (f"{first_fail['gate']}: {first_fail['detail']}" if first_fail else "Standby"),
            "gates": gates,
            "ticket": {
                "bot_source": "NEON_5",
                "symbol": sym,
                "side": "BUY" if is_long else "SELL",
                "entry_price": str(mark_px),
                "stop_loss": str(sl_px_d),
                "take_profit": str(tp_px_d),
                "be_lock_trigger": str(be_trig_d),
                "be_lock_sl": str(be_sl_d),
                "trail_start_trigger": str(trail_trig_d),
                "notional_usd": str(notional_d.quantize(Decimal("0.01"))),
                "quantity": str(qty_d),
                "risk_usd": str(risk_usd_d.quantize(Decimal("0.01"))),
                "expected_rr": str(tp_r_d),
                "fee_to_tp_ratio_pct": float(fee_to_tp_pct_d.quantize(Decimal("0.1"))),
            } if direction != "FLAT" else None,
        })

    return {
        "bot_id": "NEON_5",
        "evaluated_at_utc": now_dt.isoformat(),
        "session_window": session_window,
        "session_open": session_open,
        "macro_regime": macro_regime,
        "macro_breadth_pct": round(breadth_ratio * 100.0, 1),
        "approved_signals": [e for e in evaluations if e["approved"]],
        "evaluations": evaluations,
    }


def evaluate_bot5_position_ratchet(
    side: str,
    entry_price: Decimal,
    initial_stop_loss: Decimal,
    current_stop_loss: Decimal,
    peak_favorable_price: Decimal,
    atr_price_units: Decimal,
    config: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    cfg = config or load_bot5_config()
    new_sl, should_update, stage = compute_live_ratchet_stop(
        side=side,
        entry_price=entry_price,
        initial_stop_loss=initial_stop_loss,
        current_stop_loss=current_stop_loss,
        peak_favorable_price=peak_favorable_price,
        be_lock_r_multiple=dec(cfg.get("be_lock_r_multiple", "0.85")),
        be_fee_buffer_pct=dec(cfg.get("be_fee_buffer_pct", "0.18")),
        trail_start_r_multiple=dec(cfg.get("trail_start_r_multiple", "1.30")),
        atr_price_units=atr_price_units,
        trail_atr_multiplier=dec(cfg.get("trail_atr_multiplier", "1.00")),
    )
    return {
        "recommended_stop_loss": new_sl,
        "should_update": should_update,
        "stage": stage,
    }
