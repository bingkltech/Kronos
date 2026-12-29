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
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP, ROUND_UP
from typing import Any, Dict, List, Optional, Set

from src.quant.neon_twin_base import (
    DATA_DIR,
    HUNDRED,
    NEON_ALPHA_UTC_HOURS,
    NEON_BLEED_BLOCKLIST,
    NEON_CORE_UNIVERSE,
    NEON_QUARANTINED_SYMBOLS,
    ONE,
    Q_PRICE,
    Q_QTY,
    Q_USD,
    PersistentCooldownLedger,
    ZERO,
    calc_ema,
    calc_rolling_vwap,
    calc_rsi,
    calc_wilder_adx,
    calc_wilder_atr,
    compute_adaptive_symbol_memory,
    dec,
    detect_closed_bar_knife_veto,
    get_session_label,
    get_symbol_memory_entry,
    resolve_darwin_neon_universe,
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
    darwin_snapshot: Optional[Dict[str, Any]] = None,
    adaptive_memory: Optional[Dict[str, Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Evaluates BOT-06 NEON-6 Post-Only Maker Arbiter 6-Gate Scanner in strict Decimal math."""
    cfg = config or load_bot6_config()
    now_dt = now_utc or datetime.datetime.now(datetime.timezone.utc)
    now_ms = int(now_dt.timestamp() * 1000)
    utc_hour = now_dt.hour
    open_syms = set(active_symbols or set())
    cooldown_ledger = (
        PersistentCooldownLedger(str(cfg["cooldown_file"]))
        if cfg.get("cooldown_file")
        else BOT6_COOLDOWN_LEDGER
    )

    session_gate_on = bool(cfg.get("session_gate_enabled", True))
    session_open = (utc_hour in NEON_ALPHA_UTC_HOURS) if session_gate_on else True
    session_window = get_session_label(utc_hour)

    mem_map = adaptive_memory if adaptive_memory is not None else compute_adaptive_symbol_memory(now_ms=now_ms)
    darwin_syms, darwin_slots, darwin_meta = resolve_darwin_neon_universe(
        darwin_snapshot=darwin_snapshot,
        active_symbols=open_syms,
        adaptive_memory=mem_map,
        max_symbols=30,
        allow_quarantined=bool(cfg.get("allow_quarantined_symbols", False)),
    )

    universe: List[str] = list(darwin_syms)
    for sym in live_candles_map.keys():
        su = str(sym).strip().upper()
        if su and su not in universe:
            universe.append(su)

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

        # Causality Fix: signal bias & extension strictly on confirmed closed 1h bar
        ref_close = float(cbar["close"])
        ref_close_d = dec(ref_close)
        mark_px = dec((tickers.get(sym) or {}).get("lastPrice") or ref_close)
        if ref_close <= 0.0 or ref_close_d <= ZERO or mark_px <= ZERO:
            continue
        vwap24 = calc_rolling_vwap(closed_bars, idx, 24)
        atr_val = max(ref_close * 0.0025, atr14[idx])
        adx_val = adx14[idx]
        rsi_val = rsi14[idx]
        ext_atr = abs(ref_close - e21[idx]) / atr_val if atr_val > 0 else 0.0

        up_bias = (e21[idx] >= e55[idx] * 0.998) and (ref_close >= e55[idx] * 0.995)
        dn_bias = (e21[idx] <= e55[idx] * 1.002) and (ref_close <= e55[idx] * 1.005)
        direction = "LONG" if up_bias else ("SHORT" if dn_bias else "FLAT")

        atr_d = dec(atr_val)
        ema21_d = dec(e21[idx])
        if direction == "LONG":
            anchor_d = min(ref_close_d, mark_px)
            limit_px_d = min(
                ema21_d,
                ref_close_d - atr_d * offset_atr_d,
                anchor_d * Decimal("0.9992"),
            ).quantize(Q_PRICE, rounding=ROUND_DOWN)
        elif direction == "SHORT":
            anchor_d = max(ref_close_d, mark_px)
            limit_px_d = max(
                ema21_d,
                ref_close_d + atr_d * offset_atr_d,
                anchor_d * Decimal("1.0008"),
            ).quantize(Q_PRICE, rounding=ROUND_UP)
        else:
            limit_px_d = mark_px

        discount_bps_d = (abs(limit_px_d - mark_px) / mark_px * Decimal("10000")) if mark_px > ZERO else ZERO
        rsi_ready = (direction == "LONG" and 34.0 <= rsi_val <= 56.0) or (direction == "SHORT" and 44.0 <= rsi_val <= 66.0)

        cd_rem = cooldown_ledger.remaining_minutes(sym, now_ms)
        d_info = darwin_slots.get(sym) or {
            "cell_micro": "CLEAN_CORE",
            "stage": "CORE",
            "toxicity_verdict": "CLEAN",
            "bleeder_quarantined": False,
            "opportunity_score": 50.0,
            "spread_bps": 0.0,
        }
        darwin_cell = str(d_info.get("cell_micro") or "CLEAN_CORE").upper()
        darwin_tox = str(d_info.get("toxicity_verdict") or "CLEAN").upper()
        darwin_bleeder = bool(d_info.get("bleeder_quarantined", False))
        darwin_chop = (darwin_cell == "CELL_C_TOXIC_CHOP") or (darwin_tox == "HARD_BLOCK") or darwin_bleeder
        spread_bps = float(d_info.get("spread_bps") or 0.0)
        spread_ok = spread_bps <= 3.0

        tk_sym = tickers.get(sym) or {}
        qv_24h = float(tk_sym.get("quoteVolume") or tk_sym.get("volume24h") or 0.0)
        chg_24h = abs(float(tk_sym.get("priceChangePercent") or tk_sym.get("change24h") or 0.0))
        adv_ok = (qv_24h <= 0.0) or (qv_24h >= 50_000_000.0)
        blowoff_ok = chg_24h <= 30.0

        mem_entry = get_symbol_memory_entry(mem_map, sym)
        mem_blocked = bool(mem_entry.get("blocked", False))
        mem_status = str(mem_entry.get("status", "DARWIN_DISCOVERY_75PCT"))
        risk_scale_d = dec(mem_entry.get("risk_scale", "0.75"))
        if mem_blocked:
            risk_scale_d = ZERO

        veto_long_knife, veto_short_squeeze, pat_name = detect_closed_bar_knife_veto(cbar, pbar, atr_val)
        severe_knife = bool(cfg.get("candlestick_maker_confirm_enabled", True)) and (
            (direction == "LONG" and veto_long_knife and rsi_val < 38.0)
            or (direction == "SHORT" and veto_short_squeeze and rsi_val > 62.0)
        )

        g1 = (
            (not darwin_chop)
            and (not mem_blocked)
            and (sym not in NEON_BLEED_BLOCKLIST)
            and spread_ok
            and adv_ok
            and blowoff_ok
            and (cd_rem == 0)
            and (sym not in open_syms)
        )
        if darwin_tox == "HARD_BLOCK" or darwin_bleeder:
            g1_detail = f"VETO: Darwin {darwin_tox}/BLEEDER"
        elif darwin_chop:
            g1_detail = "VETO: Darwin CELL_C_TOXIC_CHOP"
        elif not adv_ok:
            g1_detail = f"VETO: Thin ADV ${qv_24h / 1e6:.1f}M < $50M"
        elif not blowoff_ok:
            g1_detail = f"VETO: 24h Blow-Off {chg_24h:.1f}% > 30%"
        elif sym in NEON_BLEED_BLOCKLIST or mem_blocked:
            g1_detail = f"VETO: {mem_status} (PF {mem_entry.get('profit_factor')})"
        elif not spread_ok:
            g1_detail = f"VETO: Spread {spread_bps:.1f}bps > 3.0bps"
        elif cd_rem > 0:
            g1_detail = f"Cooldown {cd_rem}m"
        elif sym in open_syms:
            g1_detail = "Open/Resting"
        else:
            g1_detail = f"{darwin_cell} · {mem_status} ({risk_scale_d}x)"

        g2 = session_open
        g3 = (direction != "FLAT") and (ext_atr <= max_ext) and (Decimal("8") <= discount_bps_d <= Decimal("180"))
        g4 = min_adx <= adx_val <= max_adx
        g5 = rsi_ready and (not severe_knife)

        sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / limit_px_d)
        tp_frac_d = sl_frac_d * tp_r_d

        eff_scale_d = risk_scale_d if risk_scale_d > ZERO else Decimal("0.75")
        risk_usd_d = account_equity * risk_pct_d * eff_scale_d
        raw_notional_d = risk_usd_d / sl_frac_d
        small_acct_cap = max(Decimal("50.00"), account_equity * Decimal("0.42")) if account_equity <= Decimal("2500.00") else Decimal("25000.00")
        notional_d = min(raw_notional_d, account_equity * max_lev_d, small_acct_cap)
        qty_d = (notional_d / limit_px_d).quantize(Q_QTY, rounding=ROUND_DOWN)

        est_maker_rt_fee_d = notional_d * maker_rate_d * Decimal("2")
        gross_tp_d = notional_d * tp_frac_d
        fee_to_tp_pct_d = (est_maker_rt_fee_d / gross_tp_d * HUNDRED) if gross_tp_d > ZERO else HUNDRED

        cap_ok = len(open_syms) < max_slots
        g6 = cap_ok and (fee_to_tp_pct_d <= max_fee_to_tp_d) and (discount_bps_d <= Decimal("180"))

        gates = [
            {"gate": "M1_DARWIN_DEPTH", "label": "Darwin Non-Chop, Spread & Memory", "passed": g1, "detail": g1_detail},
            {"gate": "M2_PRIME_SESSION", "label": "Empirical 293-Trade UTC Session", "passed": g2, "detail": session_window},
            {"gate": "M3_VALUE_POCKET", "label": "EMA-21 / 0.25x ATR Value Pocket", "passed": g3, "detail": f"Ext {ext_atr:.2f}x ATR · GTX -{discount_bps_d:.0f} bps"},
            {"gate": "M4_BOUNDED_ADX", "label": "Bounded Non-Runaway ADX [15, 34]", "passed": g4, "detail": f"ADX {adx_val:.1f} in [{min_adx:.0f},{max_adx:.0f}]"},
            {"gate": "M5_PIN_ABSORPTION", "label": "RSI Pullback & Anti-Knife Guard", "passed": g5, "detail": f"RSI {rsi_val:.1f} · Pat:{pat_name}"},
            {"gate": "M6_GTX_2BPS_EDGE", "label": "2bps Maker Edge & 45m Watchdog", "passed": g6, "detail": f"Maker RT {fee_to_tp_pct_d:.1f}% · {cancel_timeout_min}m Watchdog"},
        ]
        passed_count = sum(1 for g in gates if g["passed"])
        approved = bool(cfg.get("enabled", True)) and (passed_count == 6) and (direction != "FLAT")
        first_fail = next((g for g in gates if not g["passed"]), None)

        is_long = direction == "LONG"
        sl_dist_d = limit_px_d * sl_frac_d
        tp_dist_d = limit_px_d * tp_frac_d
        sl_px_d = ((limit_px_d - sl_dist_d) if is_long else (limit_px_d + sl_dist_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        tp_px_d = ((limit_px_d + tp_dist_d) if is_long else (limit_px_d - tp_dist_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        be_trig_d = ((limit_px_d + sl_dist_d * be_r_d) if is_long else (limit_px_d - sl_dist_d * be_r_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        be_sl_d = ((limit_px_d * (ONE + be_buf_d)) if is_long else (limit_px_d * (ONE - be_buf_d))).quantize(Q_PRICE, rounding=ROUND_HALF_UP)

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
            "extension_atr": round(ext_atr, 2),
            "rsi_14": round(rsi_val, 1),
            "darwin_cell": darwin_cell,
            "darwin_stage": str(d_info.get("stage", "CORE")),
            "darwin_score": float(d_info.get("opportunity_score", 0.0)),
            "adaptive_status": mem_status,
            "adaptive_risk_scale": str(risk_scale_d),
            "historical_pf": str(mem_entry.get("profit_factor", "1.00")),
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
                "notional_usd": str(notional_d.quantize(Q_USD)),
                "quantity": str(qty_d),
                "risk_usd": str(risk_usd_d.quantize(Q_USD)),
                "adaptive_risk_scale": str(risk_scale_d),
                "expected_rr": str(tp_r_d),
                "fee_to_tp_ratio_pct": float(fee_to_tp_pct_d.quantize(Decimal("0.1"))),
            } if direction != "FLAT" else None,
        })

    return {
        "bot_id": "NEON_6",
        "evaluated_at_utc": now_dt.isoformat(),
        "session_window": session_window,
        "session_open": session_open,
        "darwin_meta": darwin_meta,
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


def save_bot6_config(patch: Dict[str, Any]) -> Dict[str, Any]:
    cfg = load_bot6_config()
    if isinstance(patch, dict):
        for k, v in patch.items():
            if k in DEFAULT_BOT6_CONFIG:
                cfg[k] = v
    cfg["bot_id"] = "NEON_6"
    cfg["bot_slot"] = "BOT-06"
    os.makedirs(os.path.dirname(BOT6_CONFIG_PATH), exist_ok=True)
    tmp = f"{BOT6_CONFIG_PATH}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp, BOT6_CONFIG_PATH)
    return cfg


def step_bot6_resting_order(
    pos: Dict[str, Any],
    bar_low: Decimal,
    bar_high: Decimal,
    now_ms: int,
    timeout_minutes: int = 45,
) -> str:
    """
    Causal resting GTX post-only order evaluator.
    - If now_ms >= opened_at_ms + timeout_minutes*60_000 -> 'EXPIRED_UNFILLED_GTX' ($0 fee).
    - Else if price reaches limit_px -> transitions to 'BRACKETS_ACTIVE' ('FILLED_MAKER').
    - Else remains 'RESTING_POST_ONLY'.
    """
    if pos.get("order_state") != "RESTING_POST_ONLY":
        return "ALREADY_ACTIVE"
    opened_ms = int(pos.get("opened_at_ms") or 0)
    if should_cancel_unfilled_maker_order(opened_ms, now_ms=now_ms, timeout_minutes=timeout_minutes):
        pos["order_state"] = "EXPIRED_UNFILLED_GTX"
        return "EXPIRED_UNFILLED_GTX"
    limit_px = dec(pos["entry_price"])
    is_long = str(pos["direction"]).upper() == "LONG"
    touched = (bar_low <= limit_px) if is_long else (bar_high >= limit_px)
    if touched:
        pos["order_state"] = "BRACKETS_ACTIVE"
        return "FILLED_MAKER"
    return "RESTING_POST_ONLY"


def run_bot6_causal_backtest(
    symbol: str,
    raw_candles: List[Dict[str, Any]],
    config: Optional[Dict[str, Any]] = None,
    initial_equity: Decimal = Decimal("200.00"),
) -> Dict[str, Any]:
    """Walk-forward zero-lookahead 1h causal backtest for BOT-06 (GTX 2bps Maker vs Market Taker Chase)."""
    cfg = config or load_bot6_config()
    bars = list(raw_candles[-512:])
    if len(bars) < 60:
        return {
            "symbol": symbol,
            "trades": 0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
            "net_pnl_usd": 0.0,
            "maker_fill_rate_pct": 0.0,
            "maker_fee_savings_usd": 0.0,
            "unfilled_expired_limits": 0,
            "equity_curve": [],
        }

    closes = [float(b["close"]) for b in bars]
    e21 = calc_ema(closes, 21)
    e55 = calc_ema(closes, 55)
    atr14 = calc_wilder_atr(bars, 14)
    adx14 = calc_wilder_adx(bars, 14)
    rsi14 = calc_rsi(closes, 14)

    eq_maker = initial_equity
    eq_taker = initial_equity
    first_close = dec(bars[55]["close"])

    min_adx = float(cfg.get("min_adx_14", 15.0))
    max_adx = float(cfg.get("max_adx_14", 34.0))
    max_ext = float(cfg.get("max_atr_extension", 1.35))
    offset_atr_d = dec(cfg.get("limit_pullback_atr_offset", "0.25"))
    risk_pct_d = dec(cfg.get("risk_per_trade_pct", "1.20")) / HUNDRED
    max_lev_d = dec(cfg.get("max_leverage", "3.0"))
    min_floor_sl_d = dec(cfg.get("min_noise_floor_sl_pct", "0.75")) / HUNDRED
    sl_atr_mult_d = dec(cfg.get("sl_atr_multiplier", "1.20"))
    tp_r_d = dec(cfg.get("tp_r_multiple", "1.55"))
    maker_rate_d = dec(cfg.get("maker_fee_rate", "0.0002"))
    taker_rate_d = dec(cfg.get("taker_fee_rate", "0.0005"))
    max_hold = int(cfg.get("max_hold_hours", 6))

    pos: Optional[Dict[str, Any]] = None
    trades_out: List[Dict[str, Any]] = []
    limits_posted = 0
    limits_filled = 0
    expired_limits = 0
    total_maker_savings = ZERO
    curve: List[Dict[str, Any]] = []

    for i in range(55, len(bars)):
        bar = bars[i]
        bar_low = dec(bar["low"])
        bar_high = dec(bar["high"])
        bar_close = dec(bar["close"])

        if pos is not None:
            is_l = pos["direction"] == "LONG"
            entry_d = dec(pos["entry_price"])
            sl_d = dec(pos["stop_loss"])
            tp_d = dec(pos["take_profit"])
            qty_d = dec(pos["quantity"])
            notional_d = qty_d * entry_d
            pos["bars_held"] += 1

            hit_sl = (bar_low <= sl_d) if is_l else (bar_high >= sl_d)
            hit_tp = (bar_high >= tp_d) if is_l else (bar_low <= tp_d)

            exit_px: Optional[Decimal] = None
            exit_is_maker = False
            if hit_sl:
                exit_px = sl_d
            elif hit_tp:
                exit_px = tp_d
                exit_is_maker = True
            elif pos["bars_held"] >= max_hold:
                exit_px = bar_close

            if exit_px is not None:
                gross_d = (((exit_px - entry_d) * qty_d) if is_l else ((entry_d - exit_px) * qty_d)).quantize(Decimal("0.000001"))
                exit_notional = qty_d * exit_px
                maker_fee_d = (notional_d * maker_rate_d + exit_notional * (maker_rate_d if exit_is_maker else taker_rate_d)).quantize(Decimal("0.000001"))
                taker_fee_d = (notional_d * taker_rate_d + exit_notional * taker_rate_d + notional_d * Decimal("0.00025")).quantize(Decimal("0.000001"))
                net_maker_d = gross_d - maker_fee_d
                net_taker_d = gross_d - taker_fee_d
                eq_maker = (eq_maker + net_maker_d).quantize(Decimal("0.000001"))
                eq_taker = (eq_taker + net_taker_d).quantize(Decimal("0.000001"))
                total_maker_savings += max(ZERO, taker_fee_d - maker_fee_d)
                trades_out.append({"net_pnl_usd": str(net_maker_d), "fee_usd": str(maker_fee_d)})
                pos = None

        if pos is None and i < len(bars) - 1:
            c = float(bar["close"])
            atr_v = max(c * 0.0025, atr14[i])
            ext = abs(c - e21[i]) / atr_v
            up_b = (e21[i] >= e55[i] * 0.998) and (c >= e55[i] * 0.995)
            dn_b = (e21[i] <= e55[i] * 1.002) and (c <= e55[i] * 1.005)
            direction: Optional[str] = None
            if min_adx <= adx14[i] <= max_adx and ext <= max_ext:
                if up_b and 34.0 <= rsi14[i] <= 56.0:
                    direction = "LONG"
                elif dn_b and 44.0 <= rsi14[i] <= 66.0:
                    direction = "SHORT"

            if direction is not None:
                limits_posted += 1
                ref_c_d = dec(c)
                atr_d = dec(atr_v)
                ema21_d = dec(e21[i])
                is_l = direction == "LONG"
                limit_px_d = (
                    min(ema21_d, ref_c_d - atr_d * offset_atr_d, ref_c_d * Decimal("0.9992")).quantize(Q_PRICE, rounding=ROUND_DOWN)
                    if is_l
                    else max(ema21_d, ref_c_d + atr_d * offset_atr_d, ref_c_d * Decimal("1.0008")).quantize(Q_PRICE, rounding=ROUND_UP)
                )
                nxt = bars[i + 1]
                filled = (dec(nxt["low"]) <= limit_px_d) if is_l else (dec(nxt["high"]) >= limit_px_d)
                if filled:
                    limits_filled += 1
                    sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / limit_px_d)
                    tp_frac_d = sl_frac_d * tp_r_d
                    notional_d = min((eq_maker * risk_pct_d) / sl_frac_d, eq_maker * max_lev_d)
                    qty_d = (notional_d / limit_px_d).quantize(Q_QTY, rounding=ROUND_DOWN)
                    if qty_d > ZERO:
                        pos = {
                            "direction": direction,
                            "entry_price": str(limit_px_d),
                            "stop_loss": str((limit_px_d * (ONE - sl_frac_d) if is_l else limit_px_d * (ONE + sl_frac_d)).quantize(Q_PRICE)),
                            "take_profit": str((limit_px_d * (ONE + tp_frac_d) if is_l else limit_px_d * (ONE - tp_frac_d)).quantize(Q_PRICE)),
                            "quantity": str(qty_d),
                            "bars_held": 0,
                        }
                else:
                    expired_limits += 1

        bh_eq = (initial_equity * (bar_close / first_close)).quantize(Q_USD) if first_close > ZERO else initial_equity
        curve.append({
            "bot6_maker_equity": float(eq_maker.quantize(Q_USD)),
            "taker_chase_equity": float(eq_taker.quantize(Q_USD)),
            "buy_hold_equity": float(bh_eq),
        })

    wins = [t for t in trades_out if dec(t["net_pnl_usd"]) > ZERO]
    losses = [t for t in trades_out if dec(t["net_pnl_usd"]) <= ZERO]
    gw = sum((dec(t["net_pnl_usd"]) for t in wins), ZERO)
    gl = sum((abs(dec(t["net_pnl_usd"])) for t in losses), ZERO)
    pf = float((gw / gl).quantize(Decimal("0.01"))) if gl > ZERO else (9.99 if gw > ZERO else 0.0)
    wr = round((len(wins) / len(trades_out)) * 100.0, 1) if trades_out else 0.0
    fill_rate = round((limits_filled / limits_posted) * 100.0, 1) if limits_posted > 0 else 0.0

    return {
        "symbol": symbol,
        "trades": len(trades_out),
        "wins": len(wins),
        "losses": len(losses),
        "win_rate_pct": wr,
        "profit_factor": pf,
        "net_pnl_usd": float((eq_maker - initial_equity).quantize(Q_USD)),
        "maker_fill_rate_pct": fill_rate,
        "maker_fee_savings_usd": float(total_maker_savings.quantize(Q_USD)),
        "unfilled_expired_limits": expired_limits,
        "equity_curve": curve[-180:],
    }
