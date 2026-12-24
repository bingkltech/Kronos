"""
tests/test_pure_kronos_ai_bot.py — Phase 1 Verification Suite for Pure Kronos-AI Bot Core.

Verifies:
1. Fail-closed behavior when model is unloaded (zero synthetic momentum fallback).
2. Strict Decimal financial math across cone, brackets, probabilities, and Net EV.
3. Conservative first-passage replay (same-bar SL & TP touch counts as SL-first).
4. 6-gate qualification & rejection (consensus, fee hurdle, R:R, dispersion, news/funding).
5. Signed KronosSignalPacket HMAC integrity & TTL expiry checks.
6. Real cached NeoQuasar/Kronos-mini raw multi-path rollout (shape & non-collapsed trajectories).
"""

from decimal import Decimal
import time

import numpy as np
import pandas as pd
import pytest

from src.quant.kronos_ai_bot.distribution_engine import (
    KronosModelRegistry,
    PureKronosEngine,
    evaluate_paths_to_signal,
    simulate_first_passage,
)
from src.quant.kronos_ai_bot.models import (
    HygieneStatus,
    KronosBotConfig,
    KronosSignalPacket,
    ZERO,
)


def _make_closed_df(n: int = 120, base: float = 90000.0) -> pd.DataFrame:
    ts = pd.date_range("2026-01-01 00:00:00", periods=n, freq="1h")
    rng = np.random.default_rng(42)
    rets = rng.normal(0.0002, 0.004, size=n)
    closes = base * np.cumprod(1.0 + rets)
    opens = np.concatenate([[base], closes[:-1]])
    highs = np.maximum(opens, closes) * (1.0 + rng.uniform(0.001, 0.004, size=n))
    lows = np.minimum(opens, closes) * (1.0 - rng.uniform(0.001, 0.004, size=n))
    vols = rng.uniform(500.0, 2000.0, size=n)
    amts = vols * closes
    return pd.DataFrame({
        "timestamps": ts,
        "open": opens,
        "high": highs,
        "low": lows,
        "close": closes,
        "volume": vols,
        "amount": amts,
    })


def _make_directional_paths(
    n_paths: int = 32,
    horizon: int = 12,
    spot: float = 100.0,
    drift_per_bar: float = 0.0025,
    noise_scale: float = 0.002,
    seed: int = 7,
) -> np.ndarray:
    rng = np.random.default_rng(seed)
    paths = np.zeros((n_paths, horizon, 6), dtype=np.float64)
    for s in range(n_paths):
        p = spot
        for t in range(horizon):
            r = drift_per_bar + rng.normal(0.0, noise_scale)
            o = p
            c = p * (1.0 + r)
            h = max(o, c) * (1.0 + abs(rng.normal(0.0, noise_scale * 0.5)))
            l = min(o, c) * (1.0 - abs(rng.normal(0.0, noise_scale * 0.5)))
            paths[s, t, 0] = o
            paths[s, t, 1] = h
            paths[s, t, 2] = l
            paths[s, t, 3] = c
            paths[s, t, 4] = 1000.0
            paths[s, t, 5] = 1000.0 * c
            p = c
    return paths


def test_fail_closed_when_model_unloaded():
    registry = KronosModelRegistry(device="cpu")
    engine = PureKronosEngine(registry=registry, config=KronosBotConfig(model_mode="mini"))
    df = _make_closed_df(100)
    results = engine.evaluate_watchlist({"BTCUSDT": df})
    assert len(results) == 1
    ev = results[0]
    assert ev.provenance == "UNLOADED"
    assert ev.direction == "FLAT"
    assert ev.qualified is False
    assert ev.veto_reason == "MODEL_UNLOADED"
    assert isinstance(ev.spot_price, Decimal)


def test_first_passage_same_bar_tie_is_conservative_sl():
    # Single path whose bar 0 touches BOTH SL (98) and TP (104) around entry 100
    paths = np.zeros((1, 4, 6), dtype=np.float64)
    paths[0, 0] = [100.0, 105.0, 97.0, 103.0, 100.0, 10000.0]
    paths[0, 1:] = [103.0, 104.0, 102.0, 103.5, 100.0, 10000.0]

    fp = simulate_first_passage(
        sample_paths=paths,
        direction="LONG",
        entry_price=Decimal("100.00"),
        stop_loss=Decimal("98.00"),
        take_profit=Decimal("104.00"),
        cfg=KronosBotConfig(),
    )
    assert fp.p_sl == Decimal("1.0000")
    assert fp.p_tp == Decimal("0.0000")
    assert fp.ev_net_pct < ZERO


def test_strong_bullish_cone_qualifies_and_signs_packet():
    cfg = KronosBotConfig()
    paths = _make_directional_paths(n_paths=32, horizon=12, spot=100.0, drift_per_bar=0.0028, noise_scale=0.0022)
    f_ts = pd.date_range("2026-01-10 01:00:00", periods=12, freq="1h")

    ev = evaluate_paths_to_signal(
        symbol="SOLUSDT",
        spot_price=Decimal("100.00"),
        sample_paths=paths,
        future_timestamps=f_ts,
        cfg=cfg,
        model_ids=("kronos-mini", "kronos-small"),
        funding_rate_8h=Decimal("0.0001"),
    )
    assert ev.qualified is True
    assert ev.direction == "LONG"
    assert ev.p_dir >= cfg.min_consensus
    assert ev.rr_ratio >= cfg.min_rr_ratio
    assert ev.first_passage is not None
    assert ev.first_passage.ev_net_pct >= cfg.min_net_ev_pct
    assert isinstance(ev.entry_price, Decimal)
    assert isinstance(ev.stop_loss, Decimal)
    assert isinstance(ev.take_profit, Decimal)
    assert len(ev.cone) == 12
    assert all(isinstance(pt.p50, Decimal) for pt in ev.cone)

    # Signed packet verification
    pkt = KronosSignalPacket.from_evaluation(ev, horizon_hours=12, secret="test-key")
    ok, reason = pkt.verify(secret="test-key")
    assert ok is True and reason == "OK"

    # Tampered signature fails closed
    bad_pkt = KronosSignalPacket(**{**pkt.__dict__, "take_profit": pkt.take_profit + Decimal("1.00")})
    ok_bad, reason_bad = bad_pkt.verify(secret="test-key")
    assert ok_bad is False and reason_bad == "INVALID_SIGNATURE"

    # Expired TTL fails closed
    ok_exp, reason_exp = pkt.verify(secret="test-key", now_ms=pkt.generated_at_ms + (cfg.signal_ttl_sec + 10) * 1000)
    assert ok_exp is False and reason_exp == "PACKET_EXPIRED"


def test_split_cone_and_exogenous_shields_veto():
    cfg = KronosBotConfig()
    f_ts = pd.date_range("2026-01-10 01:00:00", periods=12, freq="1h")

    # 1. Split 50/50 ambiguous cone -> vetoed by DIRECTIONAL_CONSENSUS
    flat_paths = _make_directional_paths(n_paths=32, horizon=12, spot=100.0, drift_per_bar=0.0, noise_scale=0.005)
    ev_flat = evaluate_paths_to_signal(
        symbol="ETHUSDT",
        spot_price=Decimal("100.00"),
        sample_paths=flat_paths,
        future_timestamps=f_ts,
        cfg=cfg,
        model_ids=("kronos-mini",),
    )
    assert ev_flat.qualified is False
    assert ev_flat.veto_reason == "DIRECTIONAL_CONSENSUS"

    # 2. Strong cone during FOMC blackout -> vetoed by EXOGENOUS_SHIELD
    bull_paths = _make_directional_paths(n_paths=32, horizon=12, spot=100.0, drift_per_bar=0.0028, noise_scale=0.0022)
    ev_news = evaluate_paths_to_signal(
        symbol="ETHUSDT",
        spot_price=Decimal("100.00"),
        sample_paths=bull_paths,
        future_timestamps=f_ts,
        cfg=cfg,
        model_ids=("kronos-mini",),
        is_news_blackout=True,
        news_reason="FOMC blackout active",
    )
    assert ev_news.qualified is False
    assert ev_news.veto_reason == "EXOGENOUS_SHIELD"

    # 3. Prohibitive funding rate against LONG -> vetoed by EXOGENOUS_SHIELD
    ev_fund = evaluate_paths_to_signal(
        symbol="ETHUSDT",
        spot_price=Decimal("100.00"),
        sample_paths=bull_paths,
        future_timestamps=f_ts,
        cfg=cfg,
        model_ids=("kronos-mini",),
        funding_rate_8h=Decimal("0.0012"),
    )
    assert ev_fund.qualified is False
    assert ev_fund.veto_reason == "EXOGENOUS_SHIELD"


def test_real_cached_kronos_mini_raw_multipath_rollout():
    """Empirical check against real cached NeoQuasar/Kronos-mini checkpoint (read-only)."""
    registry = KronosModelRegistry(device="cpu")
    predictor = registry.load_model("kronos-mini", local_files_only=True)

    df = _make_closed_df(n=128, base=90000.0)
    x_ts = pd.to_datetime(df["timestamps"])
    y_ts = pd.Series(pd.date_range(start=x_ts.iloc[-1] + pd.Timedelta(hours=1), periods=4, freq="1h"))

    samples = predictor.predict_samples(
        df=df,
        x_timestamp=x_ts,
        y_timestamp=y_ts,
        pred_len=4,
        T=0.9,
        top_p=0.9,
        sample_count=4,
        verbose=False,
    )
    assert samples.shape == (4, 4, 6)
    assert np.isfinite(samples).all()
    # Stochastic sampling must preserve distinct paths (not collapsed to identical copies)
    assert float(np.std(samples[:, -1, 3])) > 0.0


def test_blueprint_api_fail_closed_and_aws_ingest_guard(tmp_path, monkeypatch):
    from flask import Flask
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner
    from webui.kronos_bot_blueprint import create_kronos_bot_blueprint

    app = Flask(__name__)
    runner = PureKronosBotRunner(data_dir=str(tmp_path))
    app.register_blueprint(create_kronos_bot_blueprint(runner=runner))
    client = app.test_client()

    # 1. State starts UNLOADED_FLAT (fail-closed)
    r = client.get("/api/kronos-bot/state")
    assert r.status_code == 200
    st = r.get_json()["state"]
    assert st["bot_state"] == "UNLOADED_FLAT"
    assert st["execution_mode"] == "PC_PAPER"
    assert 0 <= st["next_candle_close_sec"] <= 3600

    # 2. Paper order strictly rejected without qualified live NEURAL signal
    r_ord = client.post("/api/kronos-bot/paper-order", json={"symbol": "BTCUSDT"})
    assert r_ord.status_code == 400
    assert r_ord.get_json()["success"] is False

    # 3. Knobs update persists cleanly
    r_knob = client.post("/api/kronos-bot/control", json={"action": "knobs", "knobs": {"horizon_bars": 16, "min_rr_ratio": "1.75"}})
    assert r_knob.status_code == 200
    assert r_knob.get_json()["state"]["config"]["horizon_bars"] == 16
    assert r_knob.get_json()["state"]["config"]["min_rr_ratio"] == "1.75"

    # 4. AWS live signal ingest hard-blocked on PC (AGENTS.md Invariant #8)
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "PC")
    r_pc = client.post("/api/kronos-bot/aws-ingest", json={})
    assert r_pc.status_code == 403
    assert "AWS_EXCLUSIVE_LOCK" in r_pc.get_json()["error"]

    # 5. AWS ingest accepts valid signed NEURAL packet on AWS and rejects tampered one
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "AWS")
    monkeypatch.setenv("KRONOS_SIGNAL_SECRET", "unit-test-secret")
    paths = _make_directional_paths(n_paths=32, horizon=12, spot=100.0, drift_per_bar=0.0028, noise_scale=0.0022)
    f_ts = pd.date_range("2026-01-10 01:00:00", periods=12, freq="1h")
    ev = evaluate_paths_to_signal(
        symbol="SOLUSDT",
        spot_price=Decimal("100.00"),
        sample_paths=paths,
        future_timestamps=f_ts,
        cfg=KronosBotConfig(),
        model_ids=("kronos-mini", "kronos-small"),
    )
    pkt = KronosSignalPacket.from_evaluation(ev, horizon_hours=12, secret="unit-test-secret")
    r_ok = client.post("/api/kronos-bot/aws-ingest", json=pkt.to_dict())
    assert r_ok.status_code == 200
    assert r_ok.get_json()["accepted"] is True

    tampered = pkt.to_dict()
    tampered["side"] = "SELL"
    r_bad = client.post("/api/kronos-bot/aws-ingest", json=tampered)
    assert r_bad.status_code == 400
    assert "INVALID_SIGNATURE" in r_bad.get_json()["error"]


def test_rebuilt_neural_forecaster_template_has_zero_demo_artifacts():
    with open("webui/templates/index.html", "r", encoding="utf-8") as f:
        html = f.read()
    # New 5-zone Pure Kronos Dashboard elements present
    for expected_id in [
        'id="kb-state-pill"',
        'id="kb-watchlist-body"',
        'id="kb-hero-verdict"',
        'id="kb-canvas-static"',
        'id="kb-btn-paper-ticket"',
        'kronos_bot_dash.js',
        'kronos_bot_dash.css',
    ]:
        assert expected_id in html, f"Missing rebuilt dashboard element: {expected_id}"

    # Legacy fake/demo/HVN pollution removed from Neural Forecaster
    for banned in [
        "INDEX 83,280.2",
        "WALK-FORWARD 2/5",
        "replay 60.0",
        "opus 5.5 · SIM log",
        "ws-hvn-stream-btn",
        "agent-sim-log-stream",
    ]:
        assert banned not in html, f"Legacy demo/HVN artifact still present: {banned}"


def test_darwin_first_defense_selection_and_toxic_chop_shield(tmp_path):
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner

    class _FakeDarwinDaemon:
        def build_dashboard_payload(self):
            return {
                "slots": [
                    {
                        "symbol": "AVAXUSDT",
                        "stage": "EXECUTION_RING",
                        "cell_micro": "CELL_A_TREND",
                        "cell_macro": "CELL_A_TREND",
                        "warmup_macro": 5,
                        "opportunity_score": "0.92",
                        "x_t": "0.61",
                        "y_t": "0.22",
                    },
                    {
                        "symbol": "SOLUSDT",
                        "stage": "ACTIVE_ARENA",
                        "cell_micro": "CELL_D_VOL_IMPULSE",
                        "cell_macro": "CELL_D_VOL_IMPULSE",
                        "warmup_macro": 3,
                        "opportunity_score": "0.81",
                        "x_t": "0.55",
                        "y_t": "0.68",
                    },
                    {
                        "symbol": "XRPUSDT",
                        "stage": "EXECUTION_RING",
                        "cell_micro": "CELL_C_TOXIC_CHOP",
                        "cell_macro": "CELL_C_TOXIC_CHOP",
                        "warmup_macro": 4,
                        "opportunity_score": "0.75",
                        "x_t": "0.05",
                        "y_t": "0.88",
                    },
                    {
                        "symbol": "ADAUSDT",
                        "stage": "COOLDOWN_BENCH",
                        "cell_micro": "CELL_B_RANGE",
                        "cell_macro": "CELL_B_RANGE",
                        "warmup_macro": 2,
                        "opportunity_score": "0.40",
                        "x_t": "0.10",
                        "y_t": "0.15",
                    },
                ]
            }

    runner = PureKronosBotRunner(data_dir=str(tmp_path), darwin_daemon=_FakeDarwinDaemon())
    res = runner.resolve_darwin_watchlist()
    assert res["source"] == "DARWIN_DYNAMIC"
    assert res["selected_symbols"] == ["AVAXUSDT", "SOLUSDT"]
    blocked_syms = {b["symbol"]: b["reason"] for b in res["blocked_symbols"]}
    assert blocked_syms["XRPUSDT"] == "DARWIN_TOXIC_CHOP"
    assert blocked_syms["ADAUSDT"] == "DARWIN_COOLDOWN_BENCH"

    # State snapshot exposes Darwin first-defense telemetry and per-symbol condition badges
    st = runner.get_state_snapshot()
    assert st["darwin_defense"]["source"] == "DARWIN_DYNAMIC"
    assert st["darwin_defense"]["selected_symbols"] == ["AVAXUSDT", "SOLUSDT"]
    assert st["darwin_defense"]["blocked_count"] == 2
    wl_by_sym = {r["symbol"]: r for r in st["watchlist"]}
    assert wl_by_sym["AVAXUSDT"]["darwin_regime"]["condition"] == "TREND"
    assert wl_by_sym["SOLUSDT"]["darwin_regime"]["condition"] == "IMPULSE"

    # Entry shield blocks opening a paper trade on a TOXIC_CHOP asset even if cone qualified
    paths = _make_directional_paths(n_paths=32, horizon=12, spot=1.0, drift_per_bar=0.003, noise_scale=0.002)
    f_ts = pd.date_range("2026-01-10 01:00:00", periods=12, freq="1h")
    ev_xrp = evaluate_paths_to_signal(
        symbol="XRPUSDT",
        spot_price=Decimal("1.00"),
        sample_paths=paths,
        future_timestamps=f_ts,
        cfg=KronosBotConfig(),
        model_ids=("kronos-mini",),
    )
    assert ev_xrp.qualified is True
    ok, msg, pos = runner._open_paper_position(ev_xrp, source="AUTO")
    assert ok is False
    assert pos is None
    assert "DARWIN_FIRST_DEFENSE_BLOCK:DARWIN_TOXIC_CHOP" in msg


def test_shared_market_cache_zero_redundant_fetch_for_live_chart(tmp_path, monkeypatch):
    import json
    from src.quant import shared_market_cache as smc
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner

    # Isolate shared cache directory in tmp_path
    klines_dir = tmp_path / "shared_klines_cache"
    klines_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(smc, "SHARED_KLINES_DIR", str(klines_dir))
    monkeypatch.setattr(smc, "SHARED_FUNDING_PATH", str(tmp_path / "funding.json"))

    # Simulate another bot (e.g., HVN or Macro) having ALREADY fetched AVAXUSDT 1h (500 bars)
    now_ms = int(time.time() * 1000)
    hour_ms = 3600 * 1000
    base_open = ((now_ms // hour_ms) - 499) * hour_ms
    raw_klines = []
    for i in range(500):
        o_ms = base_open + i * hour_ms
        c_ms = o_ms + hour_ms - 1 if i < 499 else now_ms + 600_000  # last bar is currently forming!
        p = 25.0 + i * 0.01
        raw_klines.append([
            o_ms,
            f"{p:.4f}",
            f"{p + 0.15:.4f}",
            f"{p - 0.10:.4f}",
            f"{p + 0.05:.4f}",
            "12000.0",
            c_ms,
            "300000.0",
        ])
    (klines_dir / "AVAXUSDT_1h_500.json").write_text(json.dumps(raw_klines), encoding="utf-8")
    (tmp_path / "funding.json").write_text(
        json.dumps([{"symbol": "AVAXUSDT", "markPrice": "30.0400", "lastFundingRate": "0.0001"}]),
        encoding="utf-8",
    )

    # Hard-fail if any live network REST call is attempted — proves ZERO redundant Binance fetches!
    def _forbid_http(*args, **kwargs):
        raise AssertionError("Redundant Binance REST call detected despite fresh shared cache!")

    monkeypatch.setattr(smc, "_fetch_json", _forbid_http)

    runner = PureKronosBotRunner(data_dir=str(tmp_path / "bot"))
    detail = runner.get_symbol_detail("AVAXUSDT")
    assert detail["success"] is True
    assert detail["data_source"] == "SHARED_SUPERSET_HIT"
    assert len(detail["candles"]) == 140
    assert detail["forming_candle"] is not None
    assert detail["forming_candle"]["is_forming"] is True
    assert detail["live_mark_price"] == "30.0400"


def test_always_on_15m_forecast_refresh_and_fast_endpoint(tmp_path):
    from flask import Flask
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner
    from webui.kronos_bot_blueprint import create_kronos_bot_blueprint

    app = Flask(__name__)
    runner = PureKronosBotRunner(data_dir=str(tmp_path))
    app.register_blueprint(create_kronos_bot_blueprint(runner=runner))
    client = app.test_client()

    # 15m auto-refresh cadence + 30m TTL prevents false STALE between cycles
    st = client.get("/api/kronos-bot/state").get_json()["state"]
    assert st["forecast_refresh_sec"] == 900
    assert 0 <= st["next_forecast_refresh_sec"] <= 900
    assert st["config"]["signal_ttl_sec"] == 1800

    # Fast single-symbol forecast endpoint fails closed when no model is loaded
    r_fc = client.post("/api/kronos-bot/forecast/BTCUSDT")
    assert r_fc.status_code == 409
    assert r_fc.get_json()["success"] is False


def test_scoreboard_win_loss_and_partial_tp_accounting(tmp_path):
    from src.quant.kronos_ai_bot.bot_runner import ActivePaperPosition, PureKronosBotRunner

    runner = PureKronosBotRunner(data_dir=str(tmp_path))
    now_ms = int(time.time() * 1000)

    def _mk_pos(pid: str, sym: str, entry: str, sl: str, tp: str, notional: str = "100.00") -> ActivePaperPosition:
        return ActivePaperPosition(
            position_id=pid,
            packet_id=f"PKT-{pid}",
            symbol=sym,
            direction="LONG",
            side="BUY",
            entry_price=entry,
            stop_loss=sl,
            take_profit=tp,
            quantity="1.0",
            notional_usd=notional,
            margin_used_usd="20.00",
            leverage=5,
            horizon_hours=12,
            opened_at_ms=now_ms - 3600_000,
            expires_at_ms=now_ms + 3600_000,
            p_dir="0.7200",
            p_tp_predicted="0.4500",
            ev_net_predicted_pct="0.006000",
            model_ids=["kronos-mini"],
            funding_rate_8h="0.0001",
            last_mark_price=entry,
        )

    # 1. SL loss
    runner.active_positions["BTCUSDT"] = _mk_pos("POS-L1", "BTCUSDT", "100.00", "98.00", "104.00")
    runner._close_paper_position("BTCUSDT", Decimal("98.00"), "SL")

    # 2. TP win
    runner.active_positions["ETHUSDT"] = _mk_pos("POS-W1", "ETHUSDT", "100.00", "98.00", "104.00")
    runner._close_paper_position("ETHUSDT", Decimal("104.00"), "TP")

    # 3. Partial-TP (+1R) trade: equity already credited $1.50 when half closed, remaining half closes at BE
    p_ptp = _mk_pos("POS-W2", "SOLUSDT", "100.00", "100.00", "104.00", notional="50.00")
    p_ptp.partial_tp_taken = True
    p_ptp.breakeven_armed = True
    p_ptp.partial_tp_realized_usd = "1.50"
    runner.equity_usd = (runner.equity_usd + Decimal("1.50")).quantize(Decimal("0.01"))
    runner.active_positions["SOLUSDT"] = p_ptp
    runner._close_paper_position("SOLUSDT", Decimal("100.00"), "BREAKEVEN_SL")

    st = runner.get_state_snapshot()
    sb = st["scoreboard"]
    assert sb == st["calibration"]
    assert sb["wins"] == 2
    assert sb["losses"] == 1
    assert sb["breakevens"] == 0
    assert sb["trades_count"] == 3
    assert sb["current_streak"] == "W2"
    assert Decimal(sb["win_rate_pct"]) == Decimal("66.67")
    assert Decimal(sb["profit_factor"]) > ZERO
    assert Decimal(sb["avg_win_usd"]) > ZERO
    assert Decimal(sb["avg_loss_usd"]) < ZERO

    # Equity delta MUST equal sum of closed_trades net_pnl_usd (zero double-counting!)
    sum_closed_pnl = sum((Decimal(t["net_pnl_usd"]) for t in st["closed_trades"]), ZERO)
    equity_delta = Decimal(st["account"]["equity_usd"]) - Decimal(st["account"]["initial_equity_usd"])
    assert equity_delta == sum_closed_pnl
    assert Decimal(sb["total_pnl_usd"]) == equity_delta

    # Template includes new always-visible scoreboard bar & tab id
    with open("webui/templates/index.html", "r", encoding="utf-8") as f:
        html = f.read()
    for expected_id in [
        'id="kb-scoreboard-bar"',
        'id="kb-sb-wins"',
        'id="kb-sb-losses"',
        'id="kb-sb-loop-status"',
        'id="kb-tab-positions-btn"',
    ]:
        assert expected_id in html, f"Missing scoreboard element: {expected_id}"


def test_independent_visual_poc_on_symbol_detail_and_zero_gate_contamination(tmp_path, monkeypatch):
    import json
    from src.quant import shared_market_cache as smc
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner

    # Build 80 hourly candles with heavy 10x volume concentrated tightly around $100.00
    ts = pd.date_range("2026-01-01 00:00:00", periods=80, freq="1h")
    rows = []
    for i, t in enumerate(ts):
        if 60 <= i < 72:
            o, h, l, c, v = 99.90, 100.15, 99.85, 100.05, 50000.0
        elif i < 60:
            o, h, l, c, v = 96.0 + (i % 15) * 0.15, 96.4 + (i % 15) * 0.15, 95.8 + (i % 15) * 0.15, 96.2 + (i % 15) * 0.15, 4000.0
        else:
            p = 98.0 + (i - 72) * 0.02
            o, h, l, c, v = p, p + 0.3, p - 0.3, p + 0.05, 4000.0
        rows.append({"timestamps": t, "open": o, "high": h, "low": l, "close": c, "volume": v, "amount": v * c})
    df = pd.DataFrame(rows)

    paths = _make_directional_paths(n_paths=32, horizon=12, spot=98.50, drift_per_bar=0.0028, noise_scale=0.0018)
    f_ts = pd.date_range("2026-01-04 08:00:00", periods=12, freq="1h")
    ev_bull = evaluate_paths_to_signal(
        symbol="AVAXUSDT",
        spot_price=Decimal("98.50"),
        sample_paths=paths,
        future_timestamps=f_ts,
        cfg=KronosBotConfig(),
        model_ids=("kronos-mini",),
    )

    runner = PureKronosBotRunner(data_dir=str(tmp_path / "bot"))
    poc = runner._compute_independent_poc("AVAXUSDT", df, spot_price=Decimal("98.50"), ev=ev_bull)
    assert poc is not None
    assert poc["visual_only"] is True
    assert abs(Decimal(poc["poc"]) - Decimal("100.00")) <= Decimal("0.50")
    assert Decimal(poc["spot_vs_poc_pct"]) < ZERO
    assert poc["relation"] in ("TOWARD POC (MAGNET)", "CROSSING ABOVE POC")
    assert Decimal(poc["vah"]) >= Decimal(poc["poc"]) >= Decimal(poc["val"])

    # Verify get_symbol_detail returns independent_poc with zero redundant HTTP calls via shared cache
    klines_dir = tmp_path / "shared_klines_cache"
    klines_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(smc, "SHARED_KLINES_DIR", str(klines_dir))
    monkeypatch.setattr(smc, "SHARED_FUNDING_PATH", str(tmp_path / "funding.json"))

    now_ms = int(time.time() * 1000)

    def _seed_tf(tf_name: str, step_ms: int, cluster_start: int, cluster_end: int):
        base_open = ((now_ms // step_ms) - 299) * step_ms
        rows = []
        for i in range(300):
            o_ms = base_open + i * step_ms
            c_ms = o_ms + step_ms - 1 if i < 299 else now_ms + 600_000
            if cluster_start <= i < cluster_end:
                p, vol = 100.00, "50000.0"
            else:
                p, vol = 96.0 + (i % 10) * 0.25, "4000.0"
            rows.append([o_ms, f"{p:.4f}", f"{p + 0.20:.4f}", f"{p - 0.20:.4f}", f"{p:.4f}", vol, c_ms, "100000.0"])
        (klines_dir / f"AVAXUSDT_{tf_name}_300.json").write_text(json.dumps(rows), encoding="utf-8")

    _seed_tf("1h", 3600 * 1000, 280, 292)
    _seed_tf("15m", 900 * 1000, 260, 280)
    _seed_tf("1m", 60 * 1000, 100, 140)
    (tmp_path / "funding.json").write_text(
        json.dumps([{"symbol": "AVAXUSDT", "markPrice": "98.5000", "lastFundingRate": "0.0001"}]),
        encoding="utf-8",
    )

    def _forbid_http(*args, **kwargs):
        raise AssertionError("Unexpected REST call while computing independent POC!")

    monkeypatch.setattr(smc, "_fetch_json", _forbid_http)

    for tf_name, exp_label, exp_bars in [
        ("1h", "24H (1H)", 24),
        ("15m", "12H (15M)", 48),
        ("1m", "4H (1M)", 240),
    ]:
        detail = runner.get_symbol_detail("AVAXUSDT", chart_tf=tf_name)
        assert detail["success"] is True
        assert detail["independent_poc"] is not None
        assert detail["independent_poc"]["visual_only"] is True
        assert detail["independent_poc"]["window_label"] == exp_label
        assert detail["independent_poc"]["bars_used"] == exp_bars
        assert abs(Decimal(detail["independent_poc"]["poc"]) - Decimal("100.00")) <= Decimal("0.50")

    # Verify UI template contains POC hero box & toggle button
    with open("webui/templates/index.html", "r", encoding="utf-8") as f:
        html = f.read()
    for expected_id in ['id="kb-lbl-poc"', 'id="kb-val-poc"', 'id="kb-val-poc-rel"', 'id="kb-tog-poc"']:
        assert expected_id in html, f"Missing POC UI element: {expected_id}"


def test_qualified_13h_pin_persists_on_watchlist_and_expires(tmp_path):
    from src.quant.kronos_ai_bot.bot_runner import PureKronosBotRunner

    runner = PureKronosBotRunner(data_dir=str(tmp_path))
    paths = _make_directional_paths(n_paths=32, horizon=12, spot=15.00, drift_per_bar=0.003, noise_scale=0.002)
    f_ts = pd.date_range("2026-01-10 01:00:00", periods=12, freq="1h")
    ev = evaluate_paths_to_signal(
        symbol="LINKUSDT",
        spot_price=Decimal("15.00"),
        sample_paths=paths,
        future_timestamps=f_ts,
        cfg=KronosBotConfig(),
        model_ids=("kronos-mini",),
    )
    assert ev.qualified is True

    runner._pin_qualified_evaluation(ev)
    runner._save_state()

    # Survives restart via bot_state.json and stays pinned for 13h
    reloaded = PureKronosBotRunner(data_dir=str(tmp_path))
    assert "LINKUSDT" in reloaded.qualified_pins
    pin = reloaded.qualified_pins["LINKUSDT"]
    assert len(pin["cone"]) == 12
    assert pin["expires_at_ms"] - pin["pinned_at_ms"] == 13 * 3600 * 1000

    # Stays on watchlist in state snapshot with remaining_sec > 12h
    st = reloaded.get_state_snapshot()
    wl_by_sym = {r["symbol"]: r for r in st["watchlist"]}
    assert "LINKUSDT" in wl_by_sym
    assert wl_by_sym["LINKUSDT"]["qualified_pin"] is not None
    assert wl_by_sym["LINKUSDT"]["qualified_pin"]["remaining_sec"] > 12 * 3600

    # Automatically pruned after 13 hours
    future_ms = pin["expires_at_ms"] + 1000
    assert reloaded._prune_qualified_pins(now_ms=future_ms) == {}

    # Template includes Actual Line toggle button
    with open("webui/templates/index.html", "r", encoding="utf-8") as f:
        html = f.read()
    assert 'id="kb-tog-actual"' in html
