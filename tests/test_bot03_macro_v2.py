"""
tests/test_bot03_macro_v2.py — Comprehensive Verification Suite for BOT-03 · MACRO V2.

Covers:
1. Pure Decimal financial math & mandatory [-512:] tail-slicing (AGENTS.md Invariants #1 & #2).
2. All 8 Macro V2 Gates (Darwin CELL_C & SOXSUSDT/meme block, Lesson #38 session shield,
   Forest Breadth & BTC Spine, 12h Volatility-Squeeze Coil & |RS_4h| < 2.90% orthogonality,
   Squeeze Ignition + VWAP24, Executed Taker Flow & 8h Carry, VP Spatial Veto, Quant Consultant ACR).
3. Causal +1.15R (+0.40R locked cushion) + 1.50x ATR runner ratchet.
4. Upgraded Quant Consultant (mom_20_pct * 100, SHORT BTC benchmark alpha, 18h Macro reflection).
5. Bidirectional Golden Assets -> Darwin Arena ingestion (`DarwinLiveArenaDaemon.ingest_golden_assets`).
6. Independent `/api/bot03/*` Flask Blueprint endpoints, realistic paper order lifecycle, and dual Paper/Live tables.
"""

from __future__ import annotations

import datetime
from decimal import Decimal
from typing import Any, Dict, List

from flask import Flask

from src.quant.advisory_consultant import AdvisoryConsultantEngine
from src.quant.darwin.live_arena_daemon import DarwinLiveArenaDaemon
from src.quant.macro_v2_regime import (
    ForestBreadthSnapshot,
    MacroV2Config,
    MacroV2RegimeEvaluator,
)
from webui.bot03_blueprint import Bot03MacroV2Runner, create_bot03_blueprint


def _make_1h_squeeze_bars(
    side: str = "BUY",
    n_bars: int = 80,
    base_price: Decimal = Decimal("100.00"),
) -> List[Dict[str, Any]]:
    """Constructs a realistic deterministic 1h series ending with a compressed 12h Squeeze Box ignition on [-2]."""
    bars: List[Dict[str, Any]] = []
    t0 = 1795003200000  # 12:00 UTC prime session
    px = base_price
    step = Decimal("0.55") if side == "BUY" else Decimal("-0.55")

    for i in range(n_bars):
        ot = t0 + (i * 3_600_000)
        if i < n_bars - 15:
            # Earlier wider ATR baseline so ATR_24 > ATR_6 (compressed VC <= 0.98)
            px = px + step
            hi = px + Decimal("1.90")
            lo = px - Decimal("1.90")
            vol = Decimal("1000")
            tbv = Decimal("530") if side == "BUY" else Decimal("470")
            bars.append({
                "ot": ot, "o": str(px - step / Decimal("2")), "h": str(hi), "l": str(lo), "c": str(px),
                "v": str(vol), "qv": str(vol * px), "tbv": str(tbv),
            })
        elif i < n_bars - 2:
            # 13-bar tight 12h Volatility-Squeeze Box (small ATR_6 vs ATR_24)
            drift = Decimal("0.08") if (i % 2 == 0) else Decimal("-0.06")
            c_i = px + (Decimal("0.30") if side == "BUY" else Decimal("-0.30")) + drift
            hi = c_i + Decimal("0.45")
            lo = c_i - Decimal("0.45")
            vol = Decimal("950")
            tbv = Decimal("490")
            bars.append({
                "ot": ot, "o": str(c_i - drift), "h": str(hi), "l": str(lo), "c": str(c_i),
                "v": str(vol), "qv": str(vol * c_i), "tbv": str(tbv),
            })
        elif i == n_bars - 2:
            # Confirmed closed 1h Squeeze Ignition Bar [-2]!
            if side == "BUY":
                o_i = px + Decimal("0.40")
                c_i = px + Decimal("2.15")  # Breaks 12h box high cleanly, |RS_4h| < 2.9%
                hi = c_i + Decimal("0.15")
                lo = o_i - Decimal("0.10")
                vol = Decimal("1850")       # > 1.25x volume surge
                tbv = Decimal("1150")       # +24.3% executed taker buy delta
            else:
                o_i = px - Decimal("0.40")
                c_i = px - Decimal("2.15")
                hi = o_i + Decimal("0.10")
                lo = c_i - Decimal("0.15")
                vol = Decimal("1850")
                tbv = Decimal("700")        # -24.3% executed taker sell delta
            bars.append({
                "ot": ot, "o": str(o_i), "h": str(hi), "l": str(lo), "c": str(c_i),
                "v": str(vol), "qv": str(vol * abs(c_i)), "tbv": str(tbv),
            })
        else:
            # Still-forming live bar [-1] (must NEVER be used for lookahead signal evaluation!)
            prev_c = Decimal(bars[-1]["c"])
            bars.append({
                "ot": ot, "o": str(prev_c), "h": str(prev_c + Decimal("0.20")),
                "l": str(prev_c - Decimal("0.20")), "c": str(prev_c),
                "v": "300", "qv": str(Decimal("300") * abs(prev_c)), "tbv": "150",
            })
    return bars


def test_macro_v2_8_gate_bull_and_bear_approval_and_decimal_invariants():
    ev = MacroV2RegimeEvaluator()
    bull_bars = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("100.00"))
    btc_bull_bars = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("60000.00"))

    forest_bull = MacroV2RegimeEvaluator.compute_forest_breadth(
        universe_1h={"ETHUSDT": bull_bars, "SOLUSDT": bull_bars},
        btc_bars_1h=btc_bull_bars,
        include_live_bar=True,
    )
    assert forest_bull.macro_regime == "BULL_EXPANSION"
    assert isinstance(forest_bull.breadth_ratio, Decimal)

    prime_dt = datetime.datetime(2026, 12, 20, 10, 0, tzinfo=datetime.timezone.utc)  # 10:00 UTC Europe Prime
    cand_buy = ev.evaluate_candidate(
        symbol="ETHUSDT",
        bars_1h=bull_bars,
        forest=forest_bull,
        include_live_bar=True,
        darwin_cell="CELL_A_TREND",
        funding_rate_8h=Decimal("-0.0001"),  # Favorable carry for longs
        turnover_24h_usd=Decimal("120000000"),
        eval_time_utc=prime_dt,
    )
    assert cand_buy.approved is True, f"Expected BUY GO, got veto: {cand_buy.veto_reason}"
    assert cand_buy.side == "BUY"
    assert cand_buy.setup_type == "SQUEEZE_12H_BULL_IGNITION"
    assert cand_buy.carry_verdict == "FAVORABLE"
    assert cand_buy.is_golden_asset is True
    assert isinstance(cand_buy.entry_ref_price, Decimal)
    assert isinstance(cand_buy.consultant_acr, Decimal)
    assert cand_buy.stop_loss_price < cand_buy.entry_ref_price < cand_buy.take_profit_price

    # Bear squeeze breakdown
    bear_bars = _make_1h_squeeze_bars(side="SELL", n_bars=80, base_price=Decimal("200.00"))
    btc_bear_bars = _make_1h_squeeze_bars(side="SELL", n_bars=80, base_price=Decimal("60000.00"))
    forest_bear = MacroV2RegimeEvaluator.compute_forest_breadth(
        universe_1h={"ETHUSDT": bear_bars, "SOLUSDT": bear_bars},
        btc_bars_1h=btc_bear_bars,
        include_live_bar=True,
    )
    assert forest_bear.macro_regime == "BEAR_DISTRIBUTION"

    cand_sell = ev.evaluate_candidate(
        symbol="ETHUSDT",
        bars_1h=bear_bars,
        forest=forest_bear,
        include_live_bar=True,
        darwin_cell="CELL_A_TREND",
        funding_rate_8h=Decimal("0.0002"),  # Favorable positive carry for shorts
        turnover_24h_usd=Decimal("120000000"),
        eval_time_utc=prime_dt,
    )
    assert cand_sell.approved is True, f"Expected SELL GO, got veto: {cand_sell.veto_reason}"
    assert cand_sell.side == "SELL"
    assert cand_sell.take_profit_price < cand_sell.entry_ref_price < cand_sell.stop_loss_price


def test_macro_v2_blocks_toxic_chop_excluded_etfs_sessions_and_prohibitive_carry():
    ev = MacroV2RegimeEvaluator()
    bull_bars = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("100.00"))
    btc_bull = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("60000.00"))
    forest = MacroV2RegimeEvaluator.compute_forest_breadth({"ETHUSDT": bull_bars}, btc_bull, include_live_bar=True)
    prime_dt = datetime.datetime(2026, 12, 20, 10, 0, tzinfo=datetime.timezone.utc)

    # 1. TradFi ETF SOXSUSDT hard-blocked
    c_etf = ev.evaluate_candidate("SOXSUSDT", bull_bars, forest, eval_time_utc=prime_dt)
    assert c_etf.approved is False
    assert "DARWIN_MACRO_HABITAT" in c_etf.veto_reason

    # 2. Darwin CELL_C_TOXIC_CHOP hard-blocked
    c_chop = ev.evaluate_candidate("ETHUSDT", bull_bars, forest, darwin_cell="CELL_C_TOXIC_CHOP", eval_time_utc=prime_dt)
    assert c_chop.approved is False
    assert "DARWIN_MACRO_HABITAT" in c_chop.veto_reason

    # 3. Lesson #38 US Open 14:00 UTC blocked
    us_open_dt = datetime.datetime(2026, 12, 20, 14, 15, tzinfo=datetime.timezone.utc)
    c_sess = ev.evaluate_candidate("ETHUSDT", bull_bars, forest, eval_time_utc=us_open_dt)
    assert c_sess.approved is False
    assert "SESSION_NEWS_SHIELD" in c_sess.veto_reason

    # 4. Prohibitive 8h funding carry blocked
    c_carry = ev.evaluate_candidate(
        "ETHUSDT", bull_bars, forest, funding_rate_8h=Decimal("0.0008"), eval_time_utc=prime_dt,
    )
    assert c_carry.approved is False
    assert "EXECUTED_FLOW_CARRY" in c_carry.veto_reason


def test_tail_slicing_512_contract_and_profit_lock_ratchet():
    ev = MacroV2RegimeEvaluator(config=MacroV2Config())
    # Feed 642 bars where first 130 bars are corrupted 9999 outliers, followed by 432 steady warmup bars + 80-bar squeeze:
    # [-512:] tail slicing must drop the 130 ancient outliers completely and approve the recent 512-bar tail!
    ancient_noise = [
        {"ot": 1700000000000 + i * 3600000, "o": "9999", "h": "9999", "l": "9999", "c": "9999", "v": "1", "qv": "9999", "tbv": "0"}
        for i in range(130)
    ]
    warmup_432 = [
        {"ot": 1793400000000 + i * 3600000, "o": "99.50", "h": "101.20", "l": "98.20", "c": "100.00", "v": "1000", "qv": "100000", "tbv": "520"}
        for i in range(432)
    ]
    squeeze_80 = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("100.00"))
    clean_tail = warmup_432 + squeeze_80
    assert len(clean_tail) == 512
    long_series = ancient_noise + clean_tail
    forest = MacroV2RegimeEvaluator.compute_forest_breadth({"SOLUSDT": clean_tail}, clean_tail, include_live_bar=True)
    res = ev.evaluate_candidate(
        "SOLUSDT", long_series, forest, eval_time_utc=datetime.datetime(2026, 12, 20, 10, 0, tzinfo=datetime.timezone.utc),
    )
    assert res.approved is True, f"Expected 512-tail approval, got: {res.veto_reason}"

    # Causal +1.15R -> +0.40R profit-lock ratchet check
    ep = Decimal("100.00")
    sl = Decimal("98.00")   # 1R = $2.00
    # Below +1.15R ($102.30): no ratchet
    assert ev.evaluate_ratchet("BUY", ep, sl, Decimal("2.00"), Decimal("102.10"), Decimal("102.00"), Decimal("1.00")) is None
    # At +1.25R ($102.50): locks at least +0.40R ($100.80) or peak - 1.5*ATR ($101.10)
    new_sl = ev.evaluate_ratchet("BUY", ep, sl, Decimal("2.00"), Decimal("102.60"), Decimal("102.50"), Decimal("1.00"))
    assert new_sl is not None and new_sl >= Decimal("100.80")


def test_consultant_short_btc_alpha_and_darwin_golden_asset_bridge(tmp_path):
    consultant = AdvisoryConsultantEngine()
    # SHORT ETH entry 2000 -> exit 1940 (+3.00% gross); BTC dropped 60000 -> 59400 (-1.00%, i.e. short BTC = +1.00%)
    # Side-adjusted SHORT alpha vs BTC must be +3.00% - (+1.00%) = +2.00% (not +4.00% bug!)
    refl = consultant.settle_and_reflect(
        position_id="B03-SHORT-1",
        symbol="ETHUSDT",
        side="SELL",
        entry_price=Decimal("2000.00"),
        exit_price=Decimal("1940.00"),
        holding_seconds=14400,  # 4h (inside 2h-18h Macro V2 sweetspot)
        btc_entry_price=Decimal("60000.00"),
        btc_exit_price=Decimal("59400.00"),
        is_scalp=False,
    )
    assert refl.gross_return_pct == Decimal("3.00")
    assert refl.alpha_return_pct == Decimal("2.00")
    assert refl.sweetspot_compliance is True

    # Darwin Golden Assets ingestion bridge: admits verified ETHUSDT & SOLUSDT, rejects TradFi SOXSUSDT
    daemon = DarwinLiveArenaDaemon(state_path=str(tmp_path / "darwin_state.json"))
    out = daemon.ingest_golden_assets([
        {"symbol": "ETHUSDT", "golden_score": "0.7420", "side": "BUY", "price": "2450.00", "turnover_24h_usd": "450000000"},
        {"symbol": "SOLUSDT", "golden_score": "0.6890", "side": "SELL", "price": "142.50", "turnover_24h_usd": "310000000"},
        {"symbol": "SOXSUSDT", "golden_score": "0.9100", "side": "BUY", "price": "78.00", "turnover_24h_usd": "90000000"},
    ])
    assert "ETHUSDT" in out["admitted"]
    assert "SOLUSDT" in out["admitted"]
    assert any(r["symbol"] == "SOXSUSDT" for r in out["rejected"])
    snap = daemon.get_snapshot()
    assert len(snap["golden_assets"]) == 2
    assert snap["golden_assets"][0]["symbol"] == "ETHUSDT"


def test_bot03_blueprint_endpoints_and_realistic_paper_lifecycle(tmp_path, monkeypatch):
    daemon = DarwinLiveArenaDaemon(state_path=str(tmp_path / "darwin_state.json"))
    bull_bars = _make_1h_squeeze_bars(side="BUY", n_bars=80, base_price=Decimal("100.00"))
    raw_kline_fmt = [
        [b["ot"], b["o"], b["h"], b["l"], b["c"], b["v"], b["ot"] + 3599999, b["qv"], 100, b["tbv"], "0", "0"]
        for b in bull_bars
    ]

    monkeypatch.setattr(Bot03MacroV2Runner, "_fetch_klines", lambda self, symbol, interval="1h", limit=240, ttl_seconds=60: raw_kline_fmt)
    monkeypatch.setattr(Bot03MacroV2Runner, "_fetch_24h_tickers", lambda self: {
        "ETHUSDT": {"symbol": "ETHUSDT", "quoteVolume": "250000000", "priceChangePercent": "3.2"},
        "SOLUSDT": {"symbol": "SOLUSDT", "quoteVolume": "180000000", "priceChangePercent": "4.1"},
    })
    monkeypatch.setattr(Bot03MacroV2Runner, "_fetch_funding_map", lambda self: {"ETHUSDT": Decimal("-0.0001"), "SOLUSDT": Decimal("-0.0001")})

    app = Flask(__name__)
    bp = create_bot03_blueprint(darwin_daemon=daemon, state_path=str(tmp_path / "bot03_state.json"))
    app.register_blueprint(bp)
    runner: Bot03MacroV2Runner = bp.bot03_runner  # type: ignore[attr-defined]
    runner.knobs["enable_session_guard"] = False

    client = app.test_client()

    # 1. Scan + Auto-Paper entry + Golden Assets push into Darwin
    r_scan = client.post("/api/bot03/scan")
    assert r_scan.status_code == 200
    st = r_scan.get_json()["state"]
    assert len(st["watchlist"]) >= 2
    assert st["golden_count"] >= 1
    assert len(daemon.get_snapshot()["golden_assets"]) >= 1
    assert len(st["open_positions"]) >= 1
    assert "live_telemetry" in st

    # 2. Symbol chart payload
    r_sym = client.get("/api/bot03/symbol/ETHUSDT?chart_tf=1h")
    assert r_sym.status_code == 200
    sym_data = r_sym.get_json()
    assert sym_data["success"] is True
    assert len(sym_data["candles"]) == 80
    assert "box_hi" in sym_data["overlays"] and "acr_curve" in sym_data["overlays"]

    # 3. Flatten open positions -> verify settled realistic paper trade appears in paper_trades table
    r_flat = client.post("/api/bot03/control", json={"action": "flatten"})
    assert r_flat.status_code == 200
    st_after = r_flat.get_json()["state"]
    assert len(st_after["open_positions"]) == 0
    assert len(st_after["paper_trades"]) >= 1
    settled = st_after["paper_trades"][0]
    assert Decimal(settled["fees_usd"]) > Decimal("0")
    assert "lesson" in settled
