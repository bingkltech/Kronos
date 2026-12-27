"""
Unit tests for the separated NEON Siamese Twins:
  - BOT-05 · NEON-5 Confirmed-Close 1h Trend Runner
  - BOT-06 · NEON-6 GTX Post-Only 2bps Maker Arbiter
  - Shared Wilder RMA / Tail-Slicing / Anti-Knife / Cooldown / Live Ratchet foundation
"""

import datetime
import json
from decimal import Decimal
from pathlib import Path

from src.quant.bot5_neon_trend import (
    evaluate_bot5_position_ratchet,
    evaluate_bot5_universe,
    load_bot5_config,
)
from src.quant.bot6_neon_maker import (
    evaluate_bot6_universe,
    load_bot6_config,
    should_cancel_unfilled_maker_order,
)
from src.quant.neon_twin_base import (
    PersistentCooldownLedger,
    calc_wilder_adx,
    calc_wilder_atr,
    detect_closed_bar_knife_veto,
    slice_confirmed_closed_candles,
)
from src.quant.unified_trade_reporter import normalize_bot_identity


def _make_trend_candles(
    count: int = 80,
    start_price: float = 100.0,
    step: float = 0.65,
    now_dt: datetime.datetime | None = None,
    pullback_resume_last: bool = True,
) -> list[dict]:
    """Generate deterministic 1h candles in a clean uptrend ending with an unclosed live bar."""
    ref_dt = now_dt or datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    now_ms = int(ref_dt.timestamp() * 1000)
    hour_ms = 3_600_000
    # Align last closed bar to finish 15 minutes before now_ms; add 1 unclosed live bar after it
    last_closed_open = ((now_ms // hour_ms) - 1) * hour_ms
    first_open = last_closed_open - (count - 1) * hour_ms

    candles: list[dict] = []
    price = start_price
    for i in range(count):
        open_ms = first_open + i * hour_ms
        o = price
        c = price + step
        h = max(o, c) + abs(step) * 0.45
        l = min(o, c) - abs(step) * 0.35
        candles.append(
            {
                "open_time": open_ms,
                "open": round(o, 4),
                "high": round(h, 4),
                "low": round(l, 4),
                "close": round(c, 4),
                "volume": 1200.0 + (i % 7) * 50.0,
            }
        )
        price = c

    if pullback_resume_last and len(candles) >= 3:
        prev_c = candles[-2]["close"]
        candles[-2]["open"] = round(prev_c + 0.15, 4)
        candles[-2]["close"] = round(prev_c - 0.35, 4)
        candles[-2]["low"] = round(prev_c - 0.90, 4)
        candles[-2]["high"] = round(prev_c + 0.25, 4)

        candles[-1]["open"] = round(candles[-2]["close"], 4)
        candles[-1]["low"] = round(candles[-2]["close"] - 0.40, 4)
        candles[-1]["close"] = round(prev_c + 0.55, 4)
        candles[-1]["high"] = round(prev_c + 0.75, 4)

    # Append 1 unclosed forming candle (open_time + 1h > now_ms) that MUST be dropped
    live_open = last_closed_open + hour_ms
    candles.append(
        {
            "open_time": live_open,
            "open": candles[-1]["close"],
            "high": candles[-1]["close"] + 12.0,
            "low": candles[-1]["close"] - 12.0,
            "close": candles[-1]["close"] - 8.0,
            "volume": 100.0,
        }
    )
    return candles


def test_confirmed_closed_candles_drops_unclosed_and_enforces_512_tail():
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    raw = _make_trend_candles(count=600, now_dt=now_dt)
    assert len(raw) == 601

    closed, dropped = slice_confirmed_closed_candles(raw, interval="1h", require_closed=True, now_utc=now_dt)
    assert dropped is True
    assert len(closed) == 512
    # Must drop the forming live candle (which had the -8.0 fake crash)
    assert closed[-1]["open_time"] == raw[-2]["open_time"]
    # Must tail-slice (keep most recent 512, not earliest 512)
    assert closed[0]["open_time"] == raw[600 - 512]["open_time"]


def test_wilder_rma_atr_and_adx_are_bounded_and_positive():
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    closed, dropped = slice_confirmed_closed_candles(
        _make_trend_candles(count=80, now_dt=now_dt), interval="1h", require_closed=True, now_utc=now_dt
    )
    assert dropped is True
    atr = calc_wilder_atr(closed, period=14)
    adx = calc_wilder_adx(closed, period=14)

    assert len(atr) == len(closed)
    assert len(adx) == len(closed)
    assert atr[-1] > 0.0
    assert 0.0 <= adx[-1] <= 100.0
    # Smooth directional uptrend should produce strong Wilder ADX >= 22
    assert adx[-1] >= 22.0


def test_anti_knife_veto_blocks_bearish_engulfing_and_shooting_star():
    # Bearish engulfing after a green bar blocks LONG (not SHORT)
    prev_green = {"open": 100.0, "high": 101.2, "low": 99.8, "close": 101.0}
    bear_engulf = {"open": 101.3, "high": 101.5, "low": 99.2, "close": 99.4}
    veto_long, veto_short, pattern = detect_closed_bar_knife_veto(bear_engulf, prev_green, atr_val=1.5)
    assert veto_long is True
    assert veto_short is False
    assert pattern == "BEARISH_ENGULFING"

    # Shooting star blocks LONG (not SHORT)
    shooting_star = {"open": 100.8, "high": 103.5, "low": 100.6, "close": 100.9}
    veto_long_s, veto_short_s, pattern_s = detect_closed_bar_knife_veto(shooting_star, prev_green, atr_val=1.5)
    assert veto_long_s is True
    assert veto_short_s is False
    assert pattern_s == "SHOOTING_STAR"

    # Hammer pin bar blocks SHORT (not LONG)
    prev_red = {"open": 101.0, "high": 101.2, "low": 99.8, "close": 100.0}
    hammer = {"open": 100.1, "high": 100.3, "low": 97.5, "close": 100.2}
    veto_long_h, veto_short_h, pattern_h = detect_closed_bar_knife_veto(hammer, prev_red, atr_val=1.5)
    assert veto_long_h is False
    assert veto_short_h is True
    assert pattern_h == "HAMMER_PIN_BAR"


def test_persistent_cooldown_ledger_roundtrip(tmp_path: Path):
    ledger_file = tmp_path / "bot5_cooldowns.json"
    now_ms = 1_750_000_000_000
    ledger = PersistentCooldownLedger(str(ledger_file))
    ledger.record_exit_cooldown("BTCUSDT", minutes=45, now_ms=now_ms)

    assert ledger.remaining_minutes("BTCUSDT", now_ms=now_ms + 10 * 60_000) == 35
    assert ledger.remaining_minutes("BTCUSDT", now_ms=now_ms + 46 * 60_000) == 0

    # Reload from disk to verify persistence across AWS restarts
    reloaded = PersistentCooldownLedger(str(ledger_file))
    assert reloaded.remaining_minutes("BTCUSDT", now_ms=now_ms + 20 * 60_000) == 25


def test_bot5_live_two_stage_ratchet_is_decimal_and_monotonic():
    cfg = load_bot5_config()
    entry = Decimal("100.00")
    init_sl = Decimal("98.50")  # risk_dist = 1.50 (1.5%)
    atr = Decimal("0.80")

    # Below 0.85R -> no update
    r0 = evaluate_bot5_position_ratchet(
        side="LONG",
        entry_price=entry,
        initial_stop_loss=init_sl,
        current_stop_loss=init_sl,
        peak_favorable_price=Decimal("100.80"),  # +0.53R
        atr_price_units=atr,
        config=cfg,
    )
    assert r0["should_update"] is False
    assert r0["stage"] is None

    # At +0.90R -> Stage-1 BE + 0.18% fee buffer = 100.18
    r1 = evaluate_bot5_position_ratchet(
        side="LONG",
        entry_price=entry,
        initial_stop_loss=init_sl,
        current_stop_loss=init_sl,
        peak_favorable_price=Decimal("101.35"),  # +0.90R
        atr_price_units=atr,
        config=cfg,
    )
    assert r1["should_update"] is True
    assert r1["stage"] == "STAGE_1_BE_FEE_LOCK"
    assert isinstance(r1["recommended_stop_loss"], Decimal)
    assert r1["recommended_stop_loss"] == Decimal("100.18")

    # At +1.80R -> Stage-2 1.0x ATR Trail = 102.70 - 0.80 = 101.90
    r2 = evaluate_bot5_position_ratchet(
        side="LONG",
        entry_price=entry,
        initial_stop_loss=init_sl,
        current_stop_loss=r1["recommended_stop_loss"],
        peak_favorable_price=Decimal("102.70"),  # +1.80R
        atr_price_units=atr,
        config=cfg,
    )
    assert r2["should_update"] is True
    assert r2["stage"] == "STAGE_2_ATR_TRAIL"
    assert r2["recommended_stop_loss"] == Decimal("101.90")
    assert r2["recommended_stop_loss"] > r1["recommended_stop_loss"]


def test_bot5_vs_bot6_structural_independence_and_session_gate(tmp_path: Path):
    # Prime London session UTC 10:15
    prime_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    strong_candles = _make_trend_candles(count=90, start_price=100.0, step=0.75, now_dt=prime_dt)
    mark_price = strong_candles[-2]["close"]

    tickers = {
        sym: {"lastPrice": str(mark_price), "priceChangePercent": "3.2"}
        for sym in ("BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "LINKUSDT")
    }
    candles_map = {sym: strong_candles for sym in tickers}

    cfg5 = load_bot5_config()
    cfg5["cooldown_file"] = str(tmp_path / "bot5_cd.json")
    res5 = evaluate_bot5_universe(
        tickers=tickers,
        account_equity=Decimal("1000"),
        live_candles_map=candles_map,
        config=cfg5,
        now_utc=prime_dt,
    )
    assert res5["bot_id"] == "NEON_5"
    assert res5["session_open"] is True
    assert len(res5["evaluations"]) == 5

    # Off-session Deadzone UTC 23:15 -> Bot 5 MUST block entries
    deadzone_dt = datetime.datetime(2026, 6, 15, 23, 15, tzinfo=datetime.timezone.utc)
    dz_candles = _make_trend_candles(count=90, start_price=100.0, step=0.75, now_dt=deadzone_dt)
    dz_map = {sym: dz_candles for sym in tickers}

    res5_dz = evaluate_bot5_universe(
        tickers=tickers,
        account_equity=Decimal("1000"),
        live_candles_map=dz_map,
        config=cfg5,
        now_utc=deadzone_dt,
    )
    assert res5_dz["session_open"] is False
    assert res5_dz["approved_signals"] == []

    # Bot 6 GTX Post-Only Maker pricing must be strictly passive vs mark & reject runaway ADX > 34
    cfg6 = load_bot6_config()
    cfg6["cooldown_file"] = str(tmp_path / "bot6_cd.json")
    res6 = evaluate_bot6_universe(
        tickers=tickers,
        account_equity=Decimal("1000"),
        live_candles_map=candles_map,
        config=cfg6,
        now_utc=prime_dt,
    )
    assert res6["bot_id"] == "NEON_6"
    for ev in res6["evaluations"]:
        # High-ADX runaway trend must fail Bot 6's bounded ADX [15, 34] gate
        if ev["adx_14"] > 34.0:
            assert ev["approved"] is False
        # Every Bot 6 passive GTX limit price for LONG must sit strictly below mark
        if ev["direction"] == "LONG":
            assert Decimal(ev["passive_limit_price"]) < Decimal(ev["mark_price"])
        elif ev["direction"] == "SHORT":
            assert Decimal(ev["passive_limit_price"]) > Decimal(ev["mark_price"])


def test_bot6_unfilled_maker_45m_watchdog():
    now_ms = 1_750_000_000_000
    assert should_cancel_unfilled_maker_order(now_ms - 44 * 60_000, now_ms=now_ms, timeout_minutes=45) is False
    assert should_cancel_unfilled_maker_order(now_ms - 45 * 60_000, now_ms=now_ms, timeout_minutes=45) is True
    assert should_cancel_unfilled_maker_order(now_ms - 60 * 60_000, now_ms=now_ms, timeout_minutes=45) is True


def test_bot_catalog_and_ledger_identity_separation():
    catalog_path = Path("data/bot_catalog.json")
    catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    by_id = {b["canonicalId"]: b for b in catalog["bots"]}

    assert by_id["NEON_5"]["slot"] == "BOT-05"
    assert by_id["NEON_6"]["slot"] == "BOT-06"
    assert by_id["CAPITAL_RECYCLER"]["slot"] == "SENTINEL"
    assert by_id["ALPHA_BRAIN"]["slot"] == "COMMANDER"

    meta5 = normalize_bot_identity("NEON_5")
    meta6 = normalize_bot_identity("NEON_6")
    assert meta5["bot_id"] == "NEON_5"
    assert "BOT-05" in meta5["bot_label"]
    assert meta6["bot_id"] == "NEON_6"
    assert "BOT-06" in meta6["bot_label"]
