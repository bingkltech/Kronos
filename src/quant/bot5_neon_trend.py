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
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Set, Tuple

from src.quant.neon_twin_base import (
    DATA_DIR,
    HUNDRED,
    NEON_ALPHA_UTC_HOURS,
    NEON_BLEED_BLOCKLIST,
    NEON_CORE_UNIVERSE,
    NEON_QUARANTINED_SYMBOLS,
    ONE,
    Q_LEDGER,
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
    compute_live_ratchet_stop,
    dec,
    detect_closed_bar_knife_veto,
    get_session_label,
    get_symbol_memory_entry,
    resolve_darwin_neon_universe,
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
    darwin_snapshot: Optional[Dict[str, Any]] = None,
    adaptive_memory: Optional[Dict[str, Dict[str, Any]]] = None,
) -> Dict[str, Any]:
    """Evaluates BOT-05 NEON-5 Confirmed-Close Trend Runner 6-Gate Scanner in strict Decimal math."""
    cfg = config or load_bot5_config()
    now_dt = now_utc or datetime.datetime.now(datetime.timezone.utc)
    now_ms = int(now_dt.timestamp() * 1000)
    utc_hour = now_dt.hour
    open_syms = set(active_symbols or set())
    cooldown_ledger = (
        PersistentCooldownLedger(str(cfg["cooldown_file"]))
        if cfg.get("cooldown_file")
        else BOT5_COOLDOWN_LEDGER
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

    # Macro breadth across active non-chop symbols with ticker data
    breadth_pool = [s for s in universe if s in tickers] or list(NEON_CORE_UNIVERSE)
    advances = 0
    for s in breadth_pool:
        tk = tickers.get(s) or {}
        if float(tk.get("priceChangePercent") or tk.get("change24h") or 0.0) >= 0.0:
            advances += 1
    breadth_ratio = advances / max(1, len(breadth_pool))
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
        if ref_close <= 0.0 or mark_px <= ZERO:
            continue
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

        cd_rem = cooldown_ledger.remaining_minutes(sym, now_ms)
        d_info = darwin_slots.get(sym) or {
            "cell_micro": "CLEAN_CORE",
            "stage": "CORE",
            "toxicity_verdict": "CLEAN",
            "bleeder_quarantined": False,
            "opportunity_score": 50.0,
        }
        darwin_cell = str(d_info.get("cell_micro") or "CLEAN_CORE").upper()
        darwin_tox = str(d_info.get("toxicity_verdict") or "CLEAN").upper()
        darwin_bleeder = bool(d_info.get("bleeder_quarantined", False))
        darwin_chop = (darwin_cell == "CELL_C_TOXIC_CHOP") or (darwin_tox == "HARD_BLOCK") or darwin_bleeder

        tk_sym = tickers.get(sym) or {}
        qv_24h = float(tk_sym.get("quoteVolume") or tk_sym.get("volume24h") or 0.0)
        chg_24h = abs(float(tk_sym.get("priceChangePercent") or tk_sym.get("change24h") or 0.0))
        adv_ok = (qv_24h <= 0.0) or (qv_24h >= 30_000_000.0)
        blowoff_ok = chg_24h <= 35.0

        mem_entry = get_symbol_memory_entry(mem_map, sym)
        mem_blocked = bool(mem_entry.get("blocked", False))
        mem_status = str(mem_entry.get("status", "DARWIN_DISCOVERY_75PCT"))
        risk_scale_d = dec(mem_entry.get("risk_scale", "0.75"))
        if mem_blocked:
            risk_scale_d = ZERO

        veto_long_knife, veto_short_squeeze, knife_pat = detect_closed_bar_knife_veto(cbar, pbar, atr_val)
        knife_conflict = bool(cfg.get("candlestick_veto_enabled", True)) and (
            (direction == "LONG" and veto_long_knife) or (direction == "SHORT" and veto_short_squeeze)
        )

        g1 = (
            (not darwin_chop)
            and (not mem_blocked)
            and (sym not in NEON_BLEED_BLOCKLIST)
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
            g1_detail = f"VETO: Thin ADV ${qv_24h / 1e6:.1f}M < $30M"
        elif not blowoff_ok:
            g1_detail = f"VETO: 24h Blow-Off {chg_24h:.1f}% > 35%"
        elif sym in NEON_BLEED_BLOCKLIST or mem_blocked:
            g1_detail = f"VETO: {mem_status} (PF {mem_entry.get('profit_factor')})"
        elif cd_rem > 0:
            g1_detail = f"Cooldown {cd_rem}m"
        elif sym in open_syms:
            g1_detail = "Position Open"
        else:
            g1_detail = f"{darwin_cell} · {mem_status} ({risk_scale_d}x)"

        g2 = session_open
        g3 = (direction == "LONG" and macro_regime != "BEAR_DISTRIBUTION") or (direction == "SHORT" and macro_regime != "BULL_EXPANSION")
        g4 = (min_adx <= adx_val <= max_adx) and (ext_atr <= max_ext)
        g5 = (direction == "LONG" and bull_resume) or (direction == "SHORT" and bear_resume)

        atr_d = dec(atr_val)
        ref_close_d = dec(ref_close)
        sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / ref_close_d)
        tp_frac_d = sl_frac_d * tp_r_d

        eff_scale_d = risk_scale_d if risk_scale_d > ZERO else Decimal("0.75")
        risk_usd_d = account_equity * risk_pct_d * eff_scale_d
        raw_notional_d = risk_usd_d / sl_frac_d
        small_acct_cap = max(Decimal("50.00"), account_equity * Decimal("0.45")) if account_equity <= Decimal("2500.00") else Decimal("25000.00")
        notional_d = min(raw_notional_d, account_equity * max_lev_d, small_acct_cap)
        qty_d = (notional_d / mark_px).quantize(Q_QTY, rounding=ROUND_DOWN)

        # Honest VIP0 all-in friction (9.5 bps roundtrip)
        all_in_friction_d = notional_d * Decimal("0.00095")
        gross_tp_d = notional_d * tp_frac_d
        fee_to_tp_pct_d = (all_in_friction_d / gross_tp_d * HUNDRED) if gross_tp_d > ZERO else HUNDRED

        cap_ok = len(open_syms) < max_slots
        g6 = cap_ok and (fee_to_tp_pct_d <= max_fee_to_tp_d) and (tp_frac_d >= Decimal("0.0150")) and (not knife_conflict)

        gates = [
            {"gate": "G1_DARWIN_MEMORY", "label": "Darwin Non-Chop & Live Memory", "passed": g1, "detail": g1_detail},
            {"gate": "G2_PRIME_SESSION", "label": "Empirical 293-Trade UTC Session", "passed": g2, "detail": session_window},
            {"gate": "G3_REGIME_STACK", "label": "EMA 9/21/55 & 24h VWAP Stack", "passed": g3 and direction != "FLAT", "detail": f"{direction} vs {macro_regime}"},
            {"gate": "G4_WILDER_ADX", "label": "Wilder ADX [22, 55] & Extension", "passed": g4, "detail": f"ADX {adx_val:.1f} · Ext {ext_atr:.2f}x"},
            {"gate": "G5_CLOSED_RESUME", "label": "Confirmed Pullback Resumption", "passed": g5, "detail": f"Closed-bar bounce · RSI {rsi_val:.1f}"},
            {"gate": "G6_KNIFE_FRICTION", "label": "Anti-Knife & 9.5bps Friction", "passed": g6, "detail": f"Knife:{knife_pat} · Friction {fee_to_tp_pct_d:.1f}%"},
        ]
        passed_count = sum(1 for g in gates if g["passed"])
        approved = bool(cfg.get("enabled", True)) and (passed_count == 6) and (direction != "FLAT")
        first_fail = next((g for g in gates if not g["passed"]), None)

        is_long = direction == "LONG"
        sl_dist_d = mark_px * sl_frac_d
        tp_dist_d = mark_px * tp_frac_d
        sl_px_d = ((mark_px - sl_dist_d) if is_long else (mark_px + sl_dist_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        tp_px_d = ((mark_px + tp_dist_d) if is_long else (mark_px - tp_dist_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        be_trig_d = ((mark_px + sl_dist_d * be_r_d) if is_long else (mark_px - sl_dist_d * be_r_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        be_sl_d = ((mark_px * (ONE + be_buf_d)) if is_long else (mark_px * (ONE - be_buf_d))).quantize(Q_PRICE, rounding=ROUND_HALF_UP)
        trail_trig_d = ((mark_px + sl_dist_d * trail_r_d) if is_long else (mark_px - sl_dist_d * trail_r_d)).quantize(Q_PRICE, rounding=ROUND_HALF_UP)

        candle_gate_action = "VETO" if knife_conflict else ("BOOST" if knife_pat != "CLEAR" else "CLEAR")
        candle_score = -40 if knife_conflict else (15 if knife_pat != "CLEAR" else 0)

        evaluations.append({
            "bot_id": "NEON_5",
            "symbol": sym,
            "direction": direction,
            "side": "BUY" if is_long else ("SELL" if direction == "SHORT" else "FLAT"),
            "approved": approved,
            "conviction_pct": int(round((passed_count / 6.0) * 100)),
            "dropped_unclosed_bar": dropped_unclosed,
            "mark_price": str(mark_px),
            "atr_value": str(atr_d.quantize(Q_LEDGER)),
            "adx_14": round(adx_val, 1),
            "extension_atr": round(ext_atr, 2),
            "rsi_14": round(rsi_val, 1),
            "knife_pattern": knife_pat,
            "candle_gate_action": candle_gate_action,
            "candle_composite_score": candle_score,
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
                "bot_source": "NEON_5",
                "symbol": sym,
                "side": "BUY" if is_long else "SELL",
                "entry_price": str(mark_px),
                "stop_loss": str(sl_px_d),
                "take_profit": str(tp_px_d),
                "be_lock_trigger": str(be_trig_d),
                "be_lock_sl": str(be_sl_d),
                "trail_start_trigger": str(trail_trig_d),
                "notional_usd": str(notional_d.quantize(Q_USD)),
                "quantity": str(qty_d),
                "risk_usd": str(risk_usd_d.quantize(Q_USD)),
                "adaptive_risk_scale": str(risk_scale_d),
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
        "darwin_meta": darwin_meta,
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


def save_bot5_config(patch: Dict[str, Any]) -> Dict[str, Any]:
    cfg = load_bot5_config()
    if isinstance(patch, dict):
        for k, v in patch.items():
            if k in DEFAULT_BOT5_CONFIG:
                cfg[k] = v
    cfg["bot_id"] = "NEON_5"
    cfg["bot_slot"] = "BOT-05"
    os.makedirs(os.path.dirname(BOT5_CONFIG_PATH), exist_ok=True)
    tmp = f"{BOT5_CONFIG_PATH}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=2)
    os.replace(tmp, BOT5_CONFIG_PATH)
    return cfg


def step_bot5_position_bar(
    pos: Dict[str, Any],
    bar: Dict[str, Any],
    atr_price_units: Decimal,
    config: Optional[Dict[str, Any]] = None,
) -> Tuple[Optional[Dict[str, Any]], bool]:
    """
    Causal single-bar simulator for an open BOT-05 position.
    Invariant: Checks existing SL/TP against bar [low, high] STRICTLY BEFORE
    updating peak / 2-stage ratchet. If both SL & TP hit in same bar, SL wins.
    Returns (closed_trade_dict_or_None, ratchet_saved_flag).
    """
    cfg = config or load_bot5_config()
    is_long = str(pos["direction"]).upper() == "LONG"
    entry_d = dec(pos["entry_price"])
    sl_d = dec(pos["stop_loss"])
    init_sl_d = dec(pos.get("initial_stop_loss", pos["stop_loss"]))
    tp_d = dec(pos["take_profit"])
    qty_d = dec(pos["quantity"])
    notional_d = dec(pos["notional_usd"])
    bar_low = dec(bar["low"])
    bar_high = dec(bar["high"])
    bar_close = dec(bar["close"])

    hit_sl = (bar_low <= sl_d) if is_long else (bar_high >= sl_d)
    hit_tp = (bar_high >= tp_d) if is_long else (bar_low <= tp_d)
    bars_held = int(pos.get("bars_held", 0)) + 1
    pos["bars_held"] = bars_held
    max_hold = int(cfg.get("max_hold_hours", 10))

    exit_px: Optional[Decimal] = None
    exit_reason: Optional[str] = None
    exit_is_maker = False

    if hit_sl:
        exit_px = sl_d
        exit_reason = "RATCHET_TRAIL_STOP" if pos.get("trail_active") else ("BE_FEE_LOCK_STOP" if pos.get("be_locked") else "STOP_LOSS")
    elif hit_tp:
        exit_px = tp_d
        exit_reason = "TAKE_PROFIT"
        exit_is_maker = True
    elif bars_held >= max_hold:
        exit_px = bar_close
        exit_reason = "TIME_SWEEP"

    if exit_px is not None and exit_reason is not None:
        raw_pnl = ((exit_px - entry_d) * qty_d) if is_long else ((entry_d - exit_px) * qty_d)
        gross_d = raw_pnl.quantize(Q_LEDGER, rounding=ROUND_HALF_UP)
        taker_rate = dec(cfg.get("taker_fee_rate", "0.0005"))
        maker_rate = dec(cfg.get("maker_fee_rate", "0.0002"))
        exit_notional = qty_d * exit_px
        fee_d = (notional_d * taker_rate + exit_notional * (maker_rate if exit_is_maker else taker_rate)).quantize(Q_LEDGER, rounding=ROUND_HALF_UP)
        slip_d = (notional_d * Decimal("0.0002") + (ZERO if exit_is_maker else exit_notional * Decimal("0.0002"))).quantize(Q_LEDGER, rounding=ROUND_HALF_UP)
        funding_d = (notional_d * Decimal("0.0001") * Decimal(bars_held // 8)).quantize(Q_LEDGER, rounding=ROUND_HALF_UP)
        net_d = (gross_d - fee_d - slip_d - funding_d).quantize(Q_LEDGER, rounding=ROUND_HALF_UP)
        ratchet_saved = bool(pos.get("be_locked") or pos.get("trail_active")) and exit_reason in ("RATCHET_TRAIL_STOP", "BE_FEE_LOCK_STOP")
        return {
            "exit_price": str(exit_px.quantize(Q_PRICE, rounding=ROUND_HALF_UP)),
            "exit_reason": exit_reason,
            "gross_pnl_usd": str(gross_d),
            "fee_usd": str(fee_d),
            "slippage_usd": str(slip_d),
            "funding_usd": str(funding_d),
            "net_pnl_usd": str(net_d),
            "bars_held": bars_held,
        }, ratchet_saved

    # Position survived bar: now causally update peak & evaluate 2-stage ratchet for NEXT bar
    peak_d = dec(pos.get("peak_favorable_price", entry_d))
    new_peak = max(peak_d, bar_high) if is_long else min(peak_d, bar_low)
    pos["peak_favorable_price"] = str(new_peak)
    ratchet = evaluate_bot5_position_ratchet(
        side="BUY" if is_long else "SELL",
        entry_price=entry_d,
        initial_stop_loss=init_sl_d,
        current_stop_loss=sl_d,
        peak_favorable_price=new_peak,
        atr_price_units=atr_price_units,
        config=cfg,
    )
    if ratchet["should_update"]:
        pos["stop_loss"] = str(ratchet["recommended_stop_loss"].quantize(Q_PRICE, rounding=ROUND_HALF_UP))
        if ratchet["stage"] == "STAGE_1_BE_FEE_LOCK":
            pos["be_locked"] = True
        elif ratchet["stage"] == "STAGE_2_ATR_TRAIL":
            pos["be_locked"] = True
            pos["trail_active"] = True
    return None, False


def run_bot5_causal_backtest(
    symbol: str,
    raw_candles: List[Dict[str, Any]],
    config: Optional[Dict[str, Any]] = None,
    initial_equity: Decimal = Decimal("200.00"),
) -> Dict[str, Any]:
    """Walk-forward zero-lookahead 1h causal backtest for BOT-05 (with vs without 2-stage ratchet)."""
    cfg = config or load_bot5_config()
    bars = list(raw_candles[-512:])
    if len(bars) < 60:
        return {
            "symbol": symbol,
            "trades": 0,
            "win_rate_pct": 0.0,
            "profit_factor": 0.0,
            "net_pnl_usd": 0.0,
            "ratchet_saves": 0,
            "equity_curve": [],
        }

    closes = [float(b["close"]) for b in bars]
    e9 = calc_ema(closes, 9)
    e21 = calc_ema(closes, 21)
    e55 = calc_ema(closes, 55)
    atr14 = calc_wilder_atr(bars, 14)
    adx14 = calc_wilder_adx(bars, 14)
    rsi14 = calc_rsi(closes, 14)

    eq = initial_equity
    eq_unratcheted = initial_equity
    first_close = dec(bars[55]["close"])
    pos: Optional[Dict[str, Any]] = None
    pos_unr: Optional[Dict[str, Any]] = None
    trades_out: List[Dict[str, Any]] = []
    ratchet_saves = 0
    curve: List[Dict[str, Any]] = []

    min_adx = float(cfg.get("min_adx_14", 22.0))
    max_adx = float(cfg.get("max_adx_14", 55.0))
    max_ext = float(cfg.get("max_atr_extension", 2.0))
    risk_pct_d = dec(cfg.get("risk_per_trade_pct", "1.50")) / HUNDRED
    max_lev_d = dec(cfg.get("max_leverage", "3.5"))
    min_floor_sl_d = dec(cfg.get("min_noise_floor_sl_pct", "0.85")) / HUNDRED
    sl_atr_mult_d = dec(cfg.get("sl_atr_multiplier", "1.45"))
    tp_r_d = dec(cfg.get("tp_r_multiple", "2.30"))

    for i in range(55, len(bars)):
        bar = bars[i]
        pbar = bars[i - 1]
        atr_d = dec(max(float(bar["close"]) * 0.0025, atr14[i]))

        if pos is not None:
            closed, saved = step_bot5_position_bar(pos, bar, atr_d, cfg)
            if closed is not None:
                eq = (eq + dec(closed["net_pnl_usd"])).quantize(Q_LEDGER)
                if saved:
                    ratchet_saves += 1
                trades_out.append(closed)
                pos = None

        if pos_unr is not None:
            unr_cfg = {**cfg, "be_lock_r_multiple": "999", "trail_start_r_multiple": "999"}
            closed_u, _ = step_bot5_position_bar(pos_unr, bar, atr_d, unr_cfg)
            if closed_u is not None:
                eq_unratcheted = (eq_unratcheted + dec(closed_u["net_pnl_usd"])).quantize(Q_LEDGER)
                pos_unr = None

        if pos is None and i < len(bars) - 1:
            c = float(bar["close"])
            vwap24 = calc_rolling_vwap(bars, i, 24)
            atr_v = max(c * 0.0025, atr14[i])
            ext = abs(c - e21[i]) / atr_v
            t_up = e9[i] > e21[i] > e55[i] and c >= vwap24
            t_dn = e9[i] < e21[i] < e55[i] and c <= vwap24
            vl, vs, _ = detect_closed_bar_knife_veto(bar, pbar, atr_v)
            b_touch = float(bar["low"]) <= e9[i] * 1.0035 or float(bar["low"]) <= e21[i] * 1.0035
            s_touch = float(bar["high"]) >= e9[i] * 0.9965 or float(bar["high"]) >= e21[i] * 0.9965

            direction: Optional[str] = None
            if min_adx <= adx14[i] <= max_adx and ext <= max_ext:
                if t_up and b_touch and c > float(bar["open"]) and 44.0 <= rsi14[i] <= 68.0 and not vl:
                    direction = "LONG"
                elif t_dn and s_touch and c < float(bar["open"]) and 32.0 <= rsi14[i] <= 56.0 and not vs:
                    direction = "SHORT"

            if direction is not None:
                # Next-bar open fill (zero lookahead!)
                entry_d = dec(bars[i + 1]["open"])
                sl_frac_d = max(min_floor_sl_d, (atr_d * sl_atr_mult_d) / entry_d)
                tp_frac_d = sl_frac_d * tp_r_d
                risk_usd_d = eq * risk_pct_d
                notional_d = min(risk_usd_d / sl_frac_d, eq * max_lev_d)
                qty_d = (notional_d / entry_d).quantize(Q_QTY, rounding=ROUND_DOWN)
                if qty_d > ZERO:
                    is_l = direction == "LONG"
                    sl_p = (entry_d * (ONE - sl_frac_d) if is_l else entry_d * (ONE + sl_frac_d)).quantize(Q_PRICE)
                    tp_p = (entry_d * (ONE + tp_frac_d) if is_l else entry_d * (ONE - tp_frac_d)).quantize(Q_PRICE)
                    base_pos = {
                        "direction": direction,
                        "entry_price": str(entry_d),
                        "initial_stop_loss": str(sl_p),
                        "stop_loss": str(sl_p),
                        "take_profit": str(tp_p),
                        "quantity": str(qty_d),
                        "notional_usd": str((qty_d * entry_d).quantize(Q_LEDGER)),
                        "peak_favorable_price": str(entry_d),
                        "bars_held": 0,
                        "be_locked": False,
                        "trail_active": False,
                    }
                    pos = dict(base_pos)
                    if pos_unr is None:
                        pos_unr = dict(base_pos)

        bh_eq = (initial_equity * (dec(bar["close"]) / first_close)).quantize(Q_USD) if first_close > ZERO else initial_equity
        curve.append({
            "bot5_equity": float(eq.quantize(Q_USD)),
            "unratcheted_equity": float(eq_unratcheted.quantize(Q_USD)),
            "buy_hold_equity": float(bh_eq),
        })

    wins = [t for t in trades_out if dec(t["net_pnl_usd"]) > ZERO]
    losses = [t for t in trades_out if dec(t["net_pnl_usd"]) <= ZERO]
    gw = sum((dec(t["net_pnl_usd"]) for t in wins), ZERO)
    gl = sum((abs(dec(t["net_pnl_usd"])) for t in losses), ZERO)
    pf = float((gw / gl).quantize(Decimal("0.01"))) if gl > ZERO else (9.99 if gw > ZERO else 0.0)
    wr = round((len(wins) / len(trades_out)) * 100.0, 1) if trades_out else 0.0

    return {
        "symbol": symbol,
        "trades": len(trades_out),
        "wins": len(wins),
        "losses": len(losses),
        "win_rate_pct": wr,
        "profit_factor": pf,
        "net_pnl_usd": float((eq - initial_equity).quantize(Q_USD)),
        "ratchet_saves": ratchet_saves,
        "equity_curve": curve[-180:],
    }
