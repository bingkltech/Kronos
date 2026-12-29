"""
tests/test_bot5_bot6_v2_reassessment.py — Phase 2/3 Falsification & Kill-Criteria Test Suite
for BOT-05 (NEON-5 Trend Runner) and BOT-06 (NEON-6 GTX Maker Arbiter) V2.

Covers all 5 mandatory failure modes from .agent/HANDOFF.md:
  FM-1: test_kill_bleed_blocklist_and_darwin_toxic_chop
  FM-2: test_kill_adaptive_live_memory_quarantine_and_streak_lockout
  FM-3: test_kill_unclosed_bar_lookahead_and_retroactive_ratchet
  FM-4: test_kill_gtx_crossing_and_45m_stale_limit_fill
  FM-5: test_kill_fee_omission_float_drift_and_flask_routes
"""

from __future__ import annotations

import datetime
from decimal import Decimal
from pathlib import Path

from flask import Flask

from src.quant.bot5_neon_trend import (
    evaluate_bot5_universe,
    load_bot5_config,
    step_bot5_position_bar,
)
from src.quant.bot6_neon_maker import (
    evaluate_bot6_universe,
    load_bot6_config,
    step_bot6_resting_order,
)
from src.quant.neon_twin_base import (
    NEON_BLEED_BLOCKLIST,
    compute_adaptive_symbol_memory,
    dec,
)
from webui.bot5_bot6_blueprint import NeonTwinPaperController, create_bot5_bot6_blueprint


def _make_1h_bars(
    count: int = 90,
    start: float = 100.0,
    step: float = 0.55,
    now_dt: datetime.datetime | None = None,
    include_unclosed: bool = True,
    tip_crash_delta: float = -10.0,
) -> list[dict]:
    ref_dt = now_dt or datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    now_ms = int(ref_dt.timestamp() * 1000)
    hour_ms = 3_600_000
    last_closed_open = ((now_ms // hour_ms) - 1) * hour_ms
    first_open = last_closed_open - (count - 1) * hour_ms

    bars = []
    px = start
    for i in range(count):
        o = px
        c = px + step
        h = max(o, c) + abs(step) * 0.45
        l = min(o, c) - abs(step) * 0.35
        bars.append({
            "open_time": first_open + i * hour_ms,
            "open": round(o, 4),
            "high": round(h, 4),
            "low": round(l, 4),
            "close": round(c, 4),
            "volume": 1500.0,
        })
        px = c

    # Add pullback-resume on last 2 closed bars
    prev_c = bars[-2]["close"]
    bars[-2]["open"] = round(prev_c + 0.1, 4)
    bars[-2]["close"] = round(prev_c - 0.3, 4)
    bars[-2]["low"] = round(prev_c - 0.85, 4)
    bars[-1]["open"] = bars[-2]["close"]
    bars[-1]["low"] = round(bars[-2]["close"] - 0.35, 4)
    bars[-1]["close"] = round(prev_c + 0.5, 4)
    bars[-1]["high"] = round(prev_c + 0.7, 4)

    if include_unclosed:
        bars.append({
            "open_time": last_closed_open + hour_ms,
            "open": bars[-1]["close"],
            "high": bars[-1]["close"] + abs(tip_crash_delta),
            "low": bars[-1]["close"] - abs(tip_crash_delta),
            "close": bars[-1]["close"] + tip_crash_delta,
            "volume": 200.0,
        })
    return bars


def test_kill_bleed_blocklist_and_darwin_toxic_chop(tmp_path: Path):
    """FM-1: ETH/SOL/BNB/DOGE bleeders & Darwin CELL_C_TOXIC_CHOP must be 100% hard-vetoed at Gate 1."""
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    bars = _make_1h_bars(count=90, now_dt=now_dt)
    close_px = str(bars[-2]["close"])

    darwin_snap = {
        "mode": "ADVISORY",
        "slots": [
            {"symbol": "AVAXUSDT", "cell_micro": "CELL_C_TOXIC_CHOP", "stage": "EXECUTION_RING", "opportunity_score": 99.0},
            {"symbol": "LINKUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 91.0},
            {"symbol": "ETHUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 95.0},
            {"symbol": "SOLUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 94.0},
        ],
    }
    syms = ["ETHUSDT", "SOLUSDT", "BNBUSDT", "AVAXUSDT", "LINKUSDT"]
    tickers = {s: {"lastPrice": close_px, "priceChangePercent": "4.0"} for s in syms}
    candles_map = {s: bars for s in syms}

    cfg5 = load_bot5_config()
    cfg5["cooldown_file"] = str(tmp_path / "b5_cd.json")
    res5 = evaluate_bot5_universe(
        tickers=tickers,
        account_equity=Decimal("1000"),
        live_candles_map=candles_map,
        config=cfg5,
        now_utc=now_dt,
        darwin_snapshot=darwin_snap,
        adaptive_memory={},
    )
    by_sym5 = {e["symbol"]: e for e in res5["evaluations"]}
    for blocked_sym in ("ETHUSDT", "SOLUSDT", "BNBUSDT", "AVAXUSDT"):
        assert blocked_sym in by_sym5
        assert by_sym5[blocked_sym]["approved"] is False
        assert by_sym5[blocked_sym]["gates"][0]["passed"] is False

    cfg6 = load_bot6_config()
    cfg6["cooldown_file"] = str(tmp_path / "b6_cd.json")
    res6 = evaluate_bot6_universe(
        tickers=tickers,
        account_equity=Decimal("1000"),
        live_candles_map=candles_map,
        config=cfg6,
        now_utc=now_dt,
        darwin_snapshot=darwin_snap,
        adaptive_memory={},
    )
    by_sym6 = {e["symbol"]: e for e in res6["evaluations"]}
    for blocked_sym in ("ETHUSDT", "SOLUSDT", "BNBUSDT", "AVAXUSDT"):
        assert by_sym6[blocked_sym]["approved"] is False
        assert by_sym6[blocked_sym]["gates"][0]["passed"] is False


def test_kill_adaptive_live_memory_quarantine_and_streak_lockout():
    """FM-2: Auto-quarantine N>=4 PF<0.65, 2-loss 24h streak lockout, and 0.75x/1.00x adaptive risk scaling."""
    now_ms = 1_750_000_000_000
    hour_ms = 3_600_000
    trades = [
        # AVAXUSDT: 4 losses, 1 tiny win -> PF < 0.65, net < 0 -> AUTO_QUARANTINED_BLEEDER
        {"symbol": "AVAXUSDT", "net_pnl_usd": "-3.00", "closed_at_ms": now_ms - 60 * hour_ms},
        {"symbol": "AVAXUSDT", "net_pnl_usd": "-2.50", "closed_at_ms": now_ms - 55 * hour_ms},
        {"symbol": "AVAXUSDT", "net_pnl_usd": "1.00", "closed_at_ms": now_ms - 50 * hour_ms},
        {"symbol": "AVAXUSDT", "net_pnl_usd": "-4.00", "closed_at_ms": now_ms - 40 * hour_ms},
        # LTCUSDT: 2 consecutive losses 3h ago -> STREAK_LOCKOUT_24H
        {"symbol": "LTCUSDT", "net_pnl_usd": "5.00", "closed_at_ms": now_ms - 30 * hour_ms},
        {"symbol": "LTCUSDT", "net_pnl_usd": "-1.50", "closed_at_ms": now_ms - 5 * hour_ms},
        {"symbol": "LTCUSDT", "net_pnl_usd": "-1.20", "closed_at_ms": now_ms - 3 * hour_ms},
        # LINKUSDT: 4 trades, strong PF >= 1.25 -> PROVEN_LIVE_WINNER (1.00x)
        {"symbol": "LINKUSDT", "net_pnl_usd": "4.00", "closed_at_ms": now_ms - 40 * hour_ms},
        {"symbol": "LINKUSDT", "net_pnl_usd": "-1.00", "closed_at_ms": now_ms - 35 * hour_ms},
        {"symbol": "LINKUSDT", "net_pnl_usd": "3.50", "closed_at_ms": now_ms - 30 * hour_ms},
        {"symbol": "LINKUSDT", "net_pnl_usd": "2.50", "closed_at_ms": now_ms - 25 * hour_ms},
        # NEARUSDT: 2 trades (< 4) -> DARWIN_DISCOVERY_75PCT (0.75x)
        {"symbol": "NEARUSDT", "net_pnl_usd": "1.20", "closed_at_ms": now_ms - 20 * hour_ms},
        {"symbol": "NEARUSDT", "net_pnl_usd": "0.80", "closed_at_ms": now_ms - 10 * hour_ms},
    ]

    mem = compute_adaptive_symbol_memory(extra_trades=trades, now_ms=now_ms, include_disk_history=False)

    assert mem["AVAXUSDT"]["status"] == "AUTO_QUARANTINED_BLEEDER"
    assert mem["AVAXUSDT"]["blocked"] is True
    assert Decimal(mem["AVAXUSDT"]["risk_scale"]) == Decimal("0")

    assert mem["LTCUSDT"]["status"] == "STREAK_LOCKOUT_24H"
    assert mem["LTCUSDT"]["blocked"] is True
    assert Decimal(mem["LTCUSDT"]["risk_scale"]) == Decimal("0")

    assert mem["LINKUSDT"]["status"] == "PROVEN_LIVE_WINNER"
    assert mem["LINKUSDT"]["blocked"] is False
    assert Decimal(mem["LINKUSDT"]["risk_scale"]) == Decimal("1.00")

    assert mem["NEARUSDT"]["status"] == "DARWIN_DISCOVERY_75PCT"
    assert mem["NEARUSDT"]["blocked"] is False
    assert Decimal(mem["NEARUSDT"]["risk_scale"]) == Decimal("0.75")

    for bleeder in ("ETHUSDT", "SOLUSDT", "BNBUSDT"):
        assert bleeder in NEON_BLEED_BLOCKLIST
        assert mem[bleeder]["blocked"] is True


def test_kill_unclosed_bar_lookahead_and_retroactive_ratchet(tmp_path: Path):
    """FM-3: Mutating unclosed tip bar has zero signal effect; whipsaw bar hitting SL & +1.5R exits at initial SL."""
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    bars_no_tip = _make_1h_bars(count=90, now_dt=now_dt, include_unclosed=False)
    bars_spike_tip = _make_1h_bars(count=90, now_dt=now_dt, include_unclosed=True, tip_crash_delta=-45.0)
    ref_close = str(bars_no_tip[-1]["close"])

    tickers = {"LINKUSDT": {"lastPrice": ref_close, "priceChangePercent": "2.5"}}
    darwin_snap = {"slots": [{"symbol": "LINKUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 88.0}]}

    cfg5 = load_bot5_config()
    cfg5["cooldown_file"] = str(tmp_path / "b5_lk.json")
    r5_a = evaluate_bot5_universe(tickers, Decimal("1000"), {"LINKUSDT": bars_no_tip}, config=cfg5, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    r5_b = evaluate_bot5_universe(tickers, Decimal("1000"), {"LINKUSDT": bars_spike_tip}, config=cfg5, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    ev5_a = r5_a["evaluations"][0]
    ev5_b = r5_b["evaluations"][0]
    assert ev5_a["direction"] == ev5_b["direction"]
    assert ev5_a["adx_14"] == ev5_b["adx_14"]
    assert ev5_a["ticket"] == ev5_b["ticket"]

    cfg6 = load_bot6_config()
    cfg6["cooldown_file"] = str(tmp_path / "b6_lk.json")
    r6_a = evaluate_bot6_universe(tickers, Decimal("1000"), {"LINKUSDT": bars_no_tip}, config=cfg6, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    r6_b = evaluate_bot6_universe(tickers, Decimal("1000"), {"LINKUSDT": bars_spike_tip}, config=cfg6, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    ev6_a = r6_a["evaluations"][0]
    ev6_b = r6_b["evaluations"][0]
    assert ev6_a["direction"] == ev6_b["direction"]
    assert ev6_a["passive_limit_price"] == ev6_b["passive_limit_price"]

    # Pessimistic SL-first tie-breaker: bar touches BOTH initial SL (98.50) AND +1.5R (102.25)
    pos = {
        "direction": "LONG",
        "entry_price": "100.00",
        "initial_stop_loss": "98.50",
        "stop_loss": "98.50",
        "take_profit": "103.45",
        "quantity": "1.0000",
        "notional_usd": "100.00",
        "peak_favorable_price": "100.00",
        "bars_held": 0,
        "be_locked": False,
        "trail_active": False,
    }
    whipsaw_bar = {"open": 100.0, "high": 102.50, "low": 98.20, "close": 101.80}
    closed, ratchet_saved = step_bot5_position_bar(pos, whipsaw_bar, atr_price_units=Decimal("0.80"), config=cfg5)
    assert closed is not None
    assert closed["exit_reason"] == "STOP_LOSS"
    assert Decimal(closed["exit_price"]) == Decimal("98.50")
    assert ratchet_saved is False


def test_kill_gtx_crossing_and_45m_stale_limit_fill(tmp_path: Path):
    """FM-4: BOT-06 GTX limit must never cross mark/close (>=8bps passive); unfilled limit expires at 45m with $0 fee."""
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    bars = _make_1h_bars(count=90, step=0.25, now_dt=now_dt)
    ref_close = Decimal(str(bars[-2]["close"]))

    for shock in (Decimal("0.98"), Decimal("1.00"), Decimal("1.02")):
        mark_px = (ref_close * shock).quantize(Decimal("0.0001"))
        cfg6 = load_bot6_config()
        cfg6["cooldown_file"] = str(tmp_path / "b6_gtx.json")
        res6 = evaluate_bot6_universe(
            tickers={"LINKUSDT": {"lastPrice": str(mark_px), "priceChangePercent": "1.5"}},
            account_equity=Decimal("1000"),
            live_candles_map={"LINKUSDT": bars},
            config=cfg6,
            now_utc=now_dt,
            darwin_snapshot={"slots": [{"symbol": "LINKUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 85.0}]},
            adaptive_memory={},
        )
        ev = res6["evaluations"][0]
        if ev["direction"] == "LONG":
            assert Decimal(ev["passive_limit_price"]) < min(ref_close, mark_px)
            assert Decimal(str(ev["limit_discount_bps"])) >= Decimal("8.0")

    # Resting order at t + 46m must expire with EXPIRED_UNFILLED_GTX even if bar touches limit
    opened_ms = 1_750_000_000_000
    resting_pos = {
        "order_state": "RESTING_POST_ONLY",
        "direction": "LONG",
        "entry_price": "100.00",
        "opened_at_ms": opened_ms,
    }
    status = step_bot6_resting_order(
        resting_pos,
        bar_low=Decimal("99.50"),
        bar_high=Decimal("101.00"),
        now_ms=opened_ms + 46 * 60_000,
        timeout_minutes=45,
    )
    assert status == "EXPIRED_UNFILLED_GTX"
    assert resting_pos["order_state"] == "EXPIRED_UNFILLED_GTX"


def test_kill_fee_omission_float_drift_and_flask_routes(tmp_path: Path):
    """FM-5: Exact Decimal net=gross-fee-slip-funding identity & all 16 Flask /api/bot5/* and /api/bot6/* routes HTTP 200."""
    # 1. Exact Decimal identity check
    pos = {
        "direction": "LONG",
        "entry_price": "100.00",
        "initial_stop_loss": "98.50",
        "stop_loss": "98.50",
        "take_profit": "103.45",
        "quantity": "1.0000",
        "notional_usd": "100.00",
        "peak_favorable_price": "100.00",
        "bars_held": 7,  # becomes 8 -> 1 funding interval
        "be_locked": False,
        "trail_active": False,
    }
    closed, _ = step_bot5_position_bar(pos, {"open": 101.0, "high": 104.0, "low": 100.5, "close": 103.8}, Decimal("0.80"))
    assert closed is not None
    gross = dec(closed["gross_pnl_usd"])
    fee = dec(closed["fee_usd"])
    slip = dec(closed["slippage_usd"])
    fund = dec(closed["funding_usd"])
    net = dec(closed["net_pnl_usd"])
    assert fee > Decimal("0")
    assert net == gross - fee - slip - fund

    # 2. All 16 Flask endpoints test
    now_dt = datetime.datetime.now(datetime.timezone.utc)
    fake_bars = _make_1h_bars(count=120, now_dt=now_dt, include_unclosed=False)
    fake_darwin = {"slots": [{"symbol": "LINKUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 90.0}]}

    class _FakeDarwin:
        def get_snapshot(self):
            return fake_darwin

    ctrl = NeonTwinPaperController(
        darwin_daemon=_FakeDarwin(),
        kline_fetcher=lambda sym, limit=160: fake_bars,
        ticker_fetcher=lambda syms: {s: {"lastPrice": str(fake_bars[-2]["close"]), "priceChangePercent": "2.4"} for s in syms},
        bot5_state_path=str(tmp_path / "bot5_state.json"),
        bot6_state_path=str(tmp_path / "bot6_state.json"),
        start_watchdog=False,
    )
    app = Flask(__name__)
    app.register_blueprint(create_bot5_bot6_blueprint(controller=ctrl, start_watchdog=False))
    client = app.test_client()

    for prefix in ("/api/bot5", "/api/bot6"):
        r_state = client.get(f"{prefix}/state?symbol=LINKUSDT")
        assert r_state.status_code == 200
        st = r_state.get_json()["state"]
        assert "adx_14_series" in st["chart"]["overlay"]
        assert "maker_pocket_low" in st["chart"]["overlay"]
        assert st["scanner"]["evaluations"][0]["gates"][0]["label"]

        assert client.get(f"{prefix}/scan").status_code == 200
        assert client.get(f"{prefix}/chart/LINKUSDT").status_code == 200
        assert client.post(f"{prefix}/config", json={"enabled": True}).status_code == 200

        r_ord = client.post(f"{prefix}/order", json={"symbol": "LINKUSDT", "force": True})
        assert r_ord.status_code == 200
        pos_id = r_ord.get_json()["position"]["position_id"]

        assert client.post(f"{prefix}/close", json={"position_id": pos_id}).status_code == 200
        assert client.post(f"{prefix}/reset", json={"initial_equity_usd": "200.00"}).status_code == 200
        assert client.post(f"{prefix}/backtest", json={"symbol": "LINKUSDT"}).status_code == 200


def test_adversarial_nan_zero_div_corrupt_darwin_and_concurrency(tmp_path: Path):
    """Phase 4 Adversarial Probe: NaN/Inf/zero prices, corrupt Darwin JSON, slot caps, and concurrent threads."""
    import threading
    from src.quant.neon_twin_base import load_darwin_arena_snapshot, resolve_darwin_neon_universe

    # 1. Corrupt / non-JSON Darwin file -> fail-safe clean fallback, zero bleeders
    corrupt_path = tmp_path / "corrupt_darwin.json"
    corrupt_path.write_text("{corrupt json!!!", encoding="utf-8")
    assert load_darwin_arena_snapshot(state_path=str(corrupt_path)) is None
    syms, _, meta = resolve_darwin_neon_universe(darwin_snapshot=None, adaptive_memory={})
    assert all(s not in NEON_BLEED_BLOCKLIST for s in syms)

    # 2. NaN / Inf / None / zero price inputs must never raise ZeroDivisionError or InvalidOperation
    now_dt = datetime.datetime(2026, 6, 15, 10, 15, tzinfo=datetime.timezone.utc)
    bad_bars = _make_1h_bars(count=60, now_dt=now_dt, include_unclosed=False)
    bad_bars[-1]["close"] = 0.0  # zero close price
    bad_tickers = {"LINKUSDT": {"lastPrice": "NaN", "priceChangePercent": "0"}}
    mem = compute_adaptive_symbol_memory(
        extra_trades=[
            {"symbol": "LINKUSDT", "net_pnl_usd": "NaN", "fee_usd": "Infinity"},
            {"symbol": "LINKUSDT", "net_pnl_usd": None, "fee_usd": ""},
        ],
        include_disk_history=False,
    )
    assert dec(mem["LINKUSDT"]["net_pnl_usd"]) == Decimal("0.00")

    r5 = evaluate_bot5_universe(bad_tickers, Decimal("0"), {"LINKUSDT": bad_bars}, now_utc=now_dt, darwin_snapshot={}, adaptive_memory=mem)
    r6 = evaluate_bot6_universe(bad_tickers, Decimal("0"), {"LINKUSDT": bad_bars}, now_utc=now_dt, darwin_snapshot={}, adaptive_memory=mem)
    assert r5["approved_signals"] == []
    assert r6["approved_signals"] == []

    # 3. Multi-threaded controller concurrency & slot-cap stress test
    good_bars = _make_1h_bars(count=120, now_dt=datetime.datetime.now(datetime.timezone.utc), include_unclosed=False)
    ctrl = NeonTwinPaperController(
        kline_fetcher=lambda sym, limit=160: good_bars,
        ticker_fetcher=lambda syms: {s: {"lastPrice": str(good_bars[-1]["close"]), "priceChangePercent": "2.0"} for s in syms},
        bot5_state_path=str(tmp_path / "b5_conc.json"),
        bot6_state_path=str(tmp_path / "b6_conc.json"),
        start_watchdog=False,
    )
    # Open 2 slots -> 3rd must be rejected by max_concurrent_positions=2
    assert ctrl.open_paper_order("NEON_5", "LINKUSDT", force=True)["success"] is True
    assert ctrl.open_paper_order("NEON_5", "LINKUSDT", force=True)["success"] is False  # duplicate rejected
    assert ctrl.open_paper_order("NEON_5", "LTCUSDT", force=True)["success"] is True
    assert ctrl.open_paper_order("NEON_5", "AVAXUSDT", force=True)["success"] is False  # slot cap enforced

    errors: list[Exception] = []

    def _worker():
        try:
            for _ in range(5):
                st = ctrl.get_state("NEON_5", symbol="LINKUSDT")
                assert st["account"]["open_slots"] <= 2
        except Exception as exc:
            errors.append(exc)

    threads = [threading.Thread(target=_worker) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=10)
    assert errors == []


def test_core_base_darwin_toxicity_adv_blowoff_and_symbol_endpoint(tmp_path: Path):
    """Phase 3 Core Base Verification: HARD_BLOCK, bleeder_quarantined, thin ADV, blow-off, & /symbol/<sym>."""
    now_dt = datetime.datetime.now(datetime.timezone.utc)
    bars = _make_1h_bars(count=90, now_dt=now_dt, include_unclosed=False)
    close_px = str(bars[-1]["close"])

    darwin_snap = {
        "slots": [
            {"symbol": "DYMUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "toxicity_verdict": "HARD_BLOCK", "opportunity_score": 95.0},
            {"symbol": "KAITOUSDT", "cell_micro": "CELL_A_TREND", "stage": "COOLDOWN_BENCH", "bleeder_quarantined": True, "opportunity_score": 92.0},
            {"symbol": "THINUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 88.0},
            {"symbol": "BLOWUSDT", "cell_micro": "CELL_A_TREND", "stage": "EXECUTION_RING", "opportunity_score": 87.0},
        ]
    }
    tickers = {
        "DYMUSDT": {"lastPrice": close_px, "priceChangePercent": "2.0", "quoteVolume": "100000000"},
        "KAITOUSDT": {"lastPrice": close_px, "priceChangePercent": "2.0", "quoteVolume": "100000000"},
        "THINUSDT": {"lastPrice": close_px, "priceChangePercent": "2.0", "quoteVolume": "8000000"},
        "BLOWUSDT": {"lastPrice": close_px, "priceChangePercent": "42.5", "quoteVolume": "120000000"},
    }
    cmap = {s: bars for s in tickers}

    r5 = evaluate_bot5_universe(tickers, Decimal("1000"), cmap, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    r6 = evaluate_bot6_universe(tickers, Decimal("1000"), cmap, now_utc=now_dt, darwin_snapshot=darwin_snap, adaptive_memory={})
    for res in (r5, r6):
        by_s = {e["symbol"]: e for e in res["evaluations"]}
        for bad in ("DYMUSDT", "KAITOUSDT", "THINUSDT", "BLOWUSDT"):
            assert by_s[bad]["approved"] is False
            assert by_s[bad]["gates"][0]["passed"] is False

    # Flask /api/bot5/symbol/SOLUSDT and /api/bot6/symbol/SOLUSDT smoke check
    ctrl = NeonTwinPaperController(
        kline_fetcher=lambda sym, limit=160: bars,
        ticker_fetcher=lambda syms: {s: {"lastPrice": close_px, "priceChangePercent": "2.0"} for s in syms},
        bot5_state_path=str(tmp_path / "b5_sym.json"),
        bot6_state_path=str(tmp_path / "b6_sym.json"),
        start_watchdog=False,
    )
    app = Flask(__name__)
    app.register_blueprint(create_bot5_bot6_blueprint(controller=ctrl, start_watchdog=False))
    client = app.test_client()
    for prefix in ("/api/bot5", "/api/bot6"):
        r_st = client.get(f"{prefix}/state")
        assert r_st.status_code == 200
        r_sym = client.get(f"{prefix}/symbol/SOLUSDT")
        assert r_sym.status_code == 200
        body = r_sym.get_json()
        assert body["success"] is True
        assert body["symbol"] == "SOLUSDT"
        assert len(body["candles"]) > 0
        assert "adx_14_series" in body["overlays"]
