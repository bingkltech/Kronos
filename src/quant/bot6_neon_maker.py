"""
src/quant/bot6_neon_maker.py — BOT-06 (NEON-6): Standalone Post-Only Maker Arbiter Engine.

Dissected from NEON Twin Foundation to eliminate the 77.3% taker-fee realization tax:
  - Strictly places GTX (Post-Only) Limit entries inside the EMA-21 / 0.25x ATR support pocket (2 bps Maker fee).
  - Operates in bounded non-runaway Wilder ADX [15.0, 34.0] pullbacks (never steps in front of ADX > 35 trains).
  - Enforces a 45-minute Unfilled Limit Order Watchdog (cancels stale resting limits with $0 fee bleed).
  - Tighter 1.55R Maker TP harvest + fast 0.65R BE+0.10% cushion lock + 6h max hold sweep.
  - Persistent 30m Post-SL / 15m Post-TP Symbol Quarantine Cooldown.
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
    dec,
    detect_closed_bar_knife_veto,
    get_session_label,
    slice_confirmed_closed_candles,
)

BOT6_CONFIG_PATH = os.path.join(DATA_DIR, "bot6_neon_maker_config.json")
BOT6_COOLDOWN_LEDGER = PersistentCooldownLedger("bot6_cooldowns.json")

DEFAULT_BOT6_CONFIG: Dict[str, Any] = {
    "bot_id": "NEON_6",
    "bot_slot": "BOT-06",
    "bot_name": "NEON-6 Maker Arbiter",
    "version": "2.1.0",
    "enabled": True,
    "auto_trade": False,
    "execution_mode": "POST_ONLY_MAKER_LIMIT",
    "timeframe": "1h",
    "require_closed_candle": True,
    "candlestick_maker_confirm_enabled": True,
    "risk_per_trade_pct": "1.20",
    "max_leverage": "3.0",
    "max_concurrent_positions": 2,
    "min_adx_14": "15.0",
    "max_adx_14": "34.0",
    "max_atr_extension": "1.35",
    "limit_pullback_atr_offset": "0.25",
    "limit_cancel_timeout_minutes": 45,
    "sl_atr_multiplier": "1.20",
    "min_noise_floor_sl_pct": "0.75",
    "tp_r_multiple": "1.55",
    "be_lock_r_multiple": "0.65",
    "be_fee_buffer_pct": "0.10",
    "trail_start_r_multiple": "1.10",
    "trail_atr_multiplier": "0.85",
    "max_hold_hours": 6,
    "sl_cooldown_minutes": 30,
    "tp_cooldown_minutes": 15,
    "session_gate_enabled": True,
    "allow_quarantined_symbols": False,
    "maker_fee_rate": "0.0002",
    "taker_fee_rate": "0.0005",
    "max_fee_to_tp_pct": "10.0",
}


def load_bot6_config() -> Dict[str, Any]:
    cfg = dict(DEFAULT_BOT6_CONFIG)
    if os.path.exists(BOT6_CONFIG_PATH):
        try:
            with open(BOT6_CONFIG_PATH, "r", encoding="utf-8") as f:
                saved = json.load(f)
            if isinstance(saved, dict):
                cfg.update(saved)
        except Exception:
            pass
    cfg["bot_id"] = "NEON_6"
    cfg["bot_slot"] = "BOT-06"
    return cfg


def evaluate_bot6_universe(
    tickers: Dict[str, Any],
    account_equity: Decimal,
    live_candles_map: Dict[str, List[Dict[str, Any]]],
    config: Optional[Dict[str, Any]] = None,
    active_symbols: Optional[Set[str]] = None,
    now_utc: Optional[datetime.datetime] = None,
) -> Dict[str, Any]:
    """Evaluates BOT-06 NEON-6 Post-Only Maker Arbiter 6-Gate Scanner in strict Decimal math."""
    cfg = config or load_bot6_config()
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

    min_adx = float(cfg.get("min_adx_14", 15.0))
    max_adx = float(cfg.get("max_adx_14", 34.0))
    max_ext = float(cfg.get("max_atr_extension", 1.35))
    max_slots = int(cfg.get("max_concurrent_positions", 2))
    offset_atr_d = dec(cfg.get("limit_pullback_atr_offset", "0.25"))
    risk_pct_d = dec(cfg.get("risk_per_trade_pct", "1.20")) / HUNDRED
    max_lev_d = dec(cfg.get("max_leverage", "3.0"))
    min_floor_sl_d = dec(cfg.get("min_noise_floor_sl_pct", "0.75")) / HUNDRED
    sl_atr_mult_d = dec(cfg.get("sl_atr_multiplier", "1.20"))
    tp_r_d = dec(cfg.get("tp_r_multiple", "1.55"))
    be_r_d = dec(cfg.get("be_lock_r_multiple", "0.65"))
    be_buf_d = dec(cfg.get("be_fee_buffer_pct", "0.10")) / HUNDRED
    maker_rate_d = dec(cfg.get("maker_fee_rate", "0.0002"))
    max_fee_to_tp_d = dec(cfg.get("max_fee_to_tp_pct", "10.0"))
    cancel_timeout_min = int(cfg.get("limit_cancel_timeout_minutes", 45))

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
        mark_f = float(mark_px)
        vwap24 = calc_rolling_vwap(closed_bars, idx, 24)
        atr_val = max(mark_f * 0.0025, atr14[idx])
        adx_val = adx14[idx]
        rsi_val = rsi14[idx]
        ext_atr = abs(mark_f - e21[idx]) / atr_val if atr_val > 0 else 0.0

        up_bias = (e21[idx] >= e55[idx] * 0.998) and (mark_f >= e55[idx] * 0.995)
        dn_bias = (e21[idx] <= e55[idx] * 1.002) and (mark_f <= e55[idx] * 1.005)
        direction = "LONG" if up_bias else ("SHORT" if dn_bias else "FLAT")

        atr_d = dec(atr_val)
        ema21_d = dec(e21[idx])
        if direction == "LONG":
            limit_px_d = min(ema21_d, mark_px - atr_d * offset_atr_d, mark_px * Decimal("0.9992"))
        elif direction == "SHORT":
            limit_px_d = max(ema21_d, mark_px + atr_d * offset_atr_d, mark_px * Decimal("1.0008"))
        else:
            limit_px_d = mark_px

        discount_bps_d = (abs(limit_px_d - mark_px) / mark_px * Decimal("10000")) if mark_px > ZERO else ZERO
        rsi_ready = (direction == "LONG" and 34.0 <= rsi_val <= 56.0) or (direction == "SHORT" and 44.0 <= rsi_val <= 66.0)

        cd_rem = BOT6_COOLDOWN_LEDGER.remaining_minutes(sym, now_ms)
        veto_long_knife, veto_short_squeeze, pat_name = detect_closed_bar_knife_veto(cbar, pbar, atr_val)
        severe_knife = bool(cfg.get("candlestick_maker_confirm_enabled", True)) and (
            (direction == "LONG" and veto_long_knife and rsi_val < 38.0)
            or (direction == "SHORT" and veto_short_squeeze and rsi_val > 62.0)
        )

        g1 = (sym in core_set or bool(cfg.get("allow_quarantined_symbols"))) and (cd_rem == 0) and (sym not in open_syms)
        g2 = session_open
        g3 = (direction != "FLAT") and (ext_atr <= max_ext)
        g4 = min_adx <= adx_val <= max_adx
        g5 = rsi_ready and (not severe_knife)

        sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / limit_px_d)
        tp_frac_d = sl_frac_d * tp_r_d

        risk_usd_d = account_equity * risk_pct_d
        raw_notional_d = risk_usd_d / sl_frac_d
        small_acct_cap = max(Decimal("50.00"), account_equity * Decimal("0.42")) if account_equity <= Decimal("2500.00") else Decimal("25000.00")
        notional_d = min(raw_notional_d, account_equity * max_lev_d, small_acct_cap)
        qty_d = (notional_d / limit_px_d).quantize(Decimal("0.0001"), rounding=ROUND_DOWN)

        est_maker_rt_fee_d = notional_d * maker_rate_d * Decimal("2")
        gross_tp_d = notional_d * tp_frac_d
        fee_to_tp_pct_d = (est_maker_rt_fee_d / gross_tp_d * HUNDRED) if gross_tp_d > ZERO else HUNDRED

        cap_ok = len(open_syms) < max_slots
        g6 = cap_ok and (fee_to_tp_pct_d <= max_fee_to_tp_d) and (discount_bps_d <= Decimal("180"))

        gates = [
            {"gate": "M1_BOOK_DEPTH", "passed": g1, "detail": f"Cooldown {cd_rem}m" if cd_rem > 0 else ("Open/Resting" if sym in open_syms else "Tier-1 Book")},
            {"gate": "M2_PRIME_SESSION", "passed": g2, "detail": session_window},
            {"gate": "M3_VALUE_POCKET", "passed": g3, "detail": f"Ext {ext_atr:.2f}x ATR · GTX -{discount_bps_d:.0f} bps"},
            {"gate": "M4_BOUNDED_ADX", "passed": g4, "detail": f"ADX {adx_val:.1f} in [{min_adx:.0f},{max_adx:.0f}]"},
            {"gate": "M5_PIN_ABSORPTION", "passed": g5, "detail": f"RSI {rsi_val:.1f} · Pat:{pat_name}"},
            {"gate": "M6_GTX_2BPS_EDGE", "passed": g6, "detail": f"Maker RT {fee_to_tp_pct_d:.1f}% · {cancel_timeout_min}m Watchdog"},
        ]
        passed_count = sum(1 for g in gates if g["passed"])
        approved = bool(cfg.get("enabled", True)) and (passed_count == 6) and (direction != "FLAT")
        first_fail = next((g for g in gates if not g["passed"]), None)

        is_long = direction == "LONG"
        sl_dist_d = limit_px_d * sl_frac_d
        tp_dist_d = limit_px_d * tp_frac_d
        sl_px_d = (limit_px_d - sl_dist_d) if is_long else (limit_px_d + sl_dist_d)
        tp_px_d = (limit_px_d + tp_dist_d) if is_long else (limit_px_d - tp_dist_d)
        be_trig_d = (limit_px_d + sl_dist_d * be_r_d) if is_long else (limit_px_d - sl_dist_d * be_r_d)
        be_sl_d = (limit_px_d * (ONE + be_buf_d)) if is_long else (limit_px_d * (ONE - be_buf_d))

        evaluations.append({
            "bot_id": "NEON_6",
            "symbol": sym,
            "direction": direction,
            "side": "BUY" if is_long else ("SELL" if direction == "SHORT" else "FLAT"),
            "approved": approved,
            "conviction_pct": int(round((passed_count / 6.0) * 100)),
            "dropped_unclosed_bar": dropped_unclosed,
            "mark_price": str(mark_px),
            "passive_limit_price": str(limit_px_d),
            "limit_discount_bps": float(discount_bps_d.quantize(Decimal("0.1"))),
            "vwap_24h": round(vwap24, 4),
            "ema_9": round(e9[idx], 4),
            "adx_14": round(adx_val, 1),
            "rsi_14": round(rsi_val, 1),
            "cooldown_remaining_min": cd_rem,
            "veto_reason": None if approved else (f"{first_fail['gate']}: {first_fail['detail']}" if first_fail else "Standby"),
            "gates": gates,
            "ticket": {
                "bot_source": "NEON_6",
                "order_type": "GTX_POST_ONLY_LIMIT",
                "time_in_force": "GTX",
                "cancel_timeout_minutes": cancel_timeout_min,
                "symbol": sym,
                "side": "BUY" if is_long else "SELL",
                "entry_price": str(limit_px_d),
                "stop_loss": str(sl_px_d),
                "take_profit": str(tp_px_d),
                "be_lock_trigger": str(be_trig_d),
                "be_lock_sl": str(be_sl_d),
                "notional_usd": str(notional_d.quantize(Decimal("0.01"))),
                "quantity": str(qty_d),
                "risk_usd": str(risk_usd_d.quantize(Decimal("0.01"))),
                "expected_rr": str(tp_r_d),
                "fee_to_tp_ratio_pct": float(fee_to_tp_pct_d.quantize(Decimal("0.1"))),
            } if direction != "FLAT" else None,
        })

    return {
        "bot_id": "NEON_6",
        "evaluated_at_utc": now_dt.isoformat(),
        "session_window": session_window,
        "session_open": session_open,
        "approved_signals": [e for e in evaluations if e["approved"]],
        "evaluations": evaluations,
    }


def should_cancel_unfilled_maker_order(
    order_time_ms: int,
    now_ms: Optional[int] = None,
    timeout_minutes: int = 45,
) -> bool:
    """45-Minute Unfilled GTX Post-Only Limit Watchdog (prevents stale toxic fills)."""
    if order_time_ms <= 0 or timeout_minutes <= 0:
        return False
    curr_ms = now_ms if now_ms is not None else int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
    elapsed_ms = curr_ms - int(order_time_ms)
    return elapsed_ms >= int(timeout_minutes) * 60 * 1000
