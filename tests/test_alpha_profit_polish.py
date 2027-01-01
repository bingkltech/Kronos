"""
tests/test_alpha_profit_polish.py — Phase 2/3 Falsification Kill-Tests (FT-1 through FT-6)
for BOT-13 ALPHA-BRAIN Profit Polish:
  FT-1: Matched-Bot Cohort Parity vs. Zero-Friction Cheating & Optimistic Matched Paper
  FT-2: Chronic Bleeder 90%-UCB Hard Veto (0.0000) with Orthogonal Bot Isolation
  FT-3: Unit-Consistent Portfolio-Equity Canary Rollback & Persisted 6h Cooldown
  FT-4: Sleeve 1 Post-Loss Same-Bar Whipsaw Cooldown & Blow-Off Exhaustion Filter
  FT-5: State-Reset Lifetime Drawdown Continuity via Read-Only SQLite WAL
  FT-6: Side-Aligned 23D Meta-Labeler vs. Sign-Inversion Cancellation & Auto-Quarantine
"""

from __future__ import annotations

from decimal import Decimal
import json
import sqlite3
import time

from src.quant.alpha.fleet_meta_labeler import AlphaFleetMetaLabeler
from src.quant.alpha.genome_evolver import AlphaStrategyGenome, DynamicAlphaEvolver
from src.quant.alpha.realistic_paper_broker import RealisticPaperBroker
from src.quant.alpha.schemas import AlphaAction, FleetTradeRecord, STATE_DIM, TradeProvenance
from src.quant.alpha.self_play_gym import RealCandleBar
from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner
from src.quant.darwin.models import RegimeCell


def _rec(
    rid: str,
    bot_id: str,
    provenance: TradeProvenance,
    net_ret: str,
    side: str = "BUY",
    symbol: str = "BTCUSDT",
    archetype: str = "TREND",
    fee: str = "0.0005",
    slip: str = "0.0006",
    ts_ms: int = 1700000000000,
    vec=None,
    has_real: bool = False,
) -> FleetTradeRecord:
    z = tuple(vec) if vec is not None else tuple(0.0 for _ in range(STATE_DIM))
    side_u = "BUY" if side.upper() in ("BUY", "LONG") else "SELL"
    return FleetTradeRecord(
        record_id=rid,
        bot_id=bot_id,
        symbol=symbol,
        basket="BTC_BETA",
        provenance=provenance,
        strategy_archetype=archetype,
        regime_cell=RegimeCell.CELL_A_TREND,
        liquidity_tier="TIER1_MAJOR",
        entry_bar_idx=0,
        exit_bar_idx=1,
        entry_ts_ms=ts_ms,
        exit_ts_ms=ts_ms + 300_000,
        side=side_u,
        action_taken=AlphaAction.ENTER_LONG if side_u == "BUY" else AlphaAction.ENTER_SHORT,
        entry_price=Decimal("100"),
        exit_price=Decimal("101") if Decimal(net_ret) > 0 else Decimal("99"),
        stop_loss=Decimal("98") if side_u == "BUY" else Decimal("102"),
        take_profit=Decimal("103") if side_u == "BUY" else Decimal("97"),
        notional_usd=Decimal("100"),
        expected_slippage_pct=Decimal(slip),
        realized_slippage_pct=Decimal(slip),
        fee_pct=Decimal(fee),
        net_return_pct=Decimal(net_ret),
        state_vector=z,
        has_real_telemetry=has_real,
    )


def test_ft1_stratified_parity_blocks_cheating_without_cohort_confounding():
    # Scenario A: Disjoint realistic paper bot (maker-hybrid 6 bps RT) vs live NEON (15 bps RT) -> NO false 50% collapse!
    b_clean = RealisticPaperBroker()
    for i in range(10):
        b_clean.record_outcome_for_parity(_rec(f"L-{i}", "NEON", TradeProvenance.LIVE, "0.0020", fee="0.0005", slip="0.0010"))
    for i in range(25):
        b_clean.record_outcome_for_parity(
            _rec(f"P-{i}", "one_model_mtf_fvg", TradeProvenance.REALISTIC_PAPER, "-0.0030", archetype="FVG", fee="0.0006", slip="0.0000")
        )
    p_clean = b_clean.compute_parity()
    assert p_clean.parity_pct >= Decimal("95.00")
    assert p_clean.drift_flagged is False

    # Scenario B (Kill Test): Disjoint paper-only bot cheats with 0 fees + 0 slippage -> MUST fail parity!
    b_fake = RealisticPaperBroker()
    for i in range(10):
        b_fake.record_outcome_for_parity(_rec(f"LF-{i}", "NEON", TradeProvenance.LIVE, "0.0010", fee="0.0005", slip="0.0005"))
    for i in range(20):
        b_fake.record_outcome_for_parity(
            _rec(f"PF-{i}", "FAKE_PAPER_BOT", TradeProvenance.REALISTIC_PAPER, "0.0020", fee="0.0000", slip="0.0000")
        )
    p_fake = b_fake.compute_parity()
    assert p_fake.parity_pct < Decimal("85.00")
    assert p_fake.drift_flagged is True

    # Scenario C (Kill Test): Matched bot has optimistic paper fills vs live fills -> MUST fail parity!
    b_opt = RealisticPaperBroker()
    for i in range(5):
        b_opt.record_outcome_for_parity(_rec(f"LO-{i}", "NEON", TradeProvenance.LIVE, "0.0110", fee="0.0005", slip="0.0018"))
        b_opt.record_outcome_for_parity(_rec(f"PO-{i}", "NEON", TradeProvenance.REALISTIC_PAPER, "0.0180", fee="0.0005", slip="0.0005"))
    p_opt = b_opt.compute_parity()
    assert p_opt.parity_pct < Decimal("85.00")
    assert p_opt.drift_flagged is True


def test_ft2_chronic_bleeder_90_ucb_hard_veto_and_isolation():
    sov = AlphaSovereignLearner(memory_path="")
    # 30 trades losing -15 bps +/- 5 bps (diluted shrunk_ev > -25 bps under old rule, but 90%-UCB < 0!)
    bleed_recs = [
        _rec(
            f"CB-{i}",
            "one_model_mtf_fvg",
            TradeProvenance.REALISTIC_PAPER,
            "-0.0020" if i % 2 == 0 else "-0.0010",
            symbol="BTCUSDT",
            archetype="FVG_CHAIN",
            ts_ms=1700000000000 + i * 3600_000,
        )
        for i in range(30)
    ]
    # Orthogonal profitable bot on the exact same symbol
    win_recs = [
        _rec(
            f"GW-{i}",
            "GOOD_BOT",
            TradeProvenance.REALISTIC_PAPER,
            "0.0150",
            symbol="BTCUSDT",
            archetype="DONCHIAN",
            ts_ms=1700000000000 + i * 3600_000,
        )
        for i in range(15)
    ]
    sov.ingest_records(bleed_recs + win_recs)

    bad_alloc = sov.recommend_risk_multiplier("one_model_mtf_fvg", "FVG_CHAIN", "BTCUSDT", "LONG", utc_hour=12)
    good_alloc = sov.recommend_risk_multiplier("GOOD_BOT", "DONCHIAN", "BTCUSDT", "LONG", utc_hour=12)
    assert Decimal(bad_alloc["multiplier"]) == Decimal("0.0000")
    assert bad_alloc["verdict"] == "VETO_PROVEN_BLEEDER"
    assert Decimal(good_alloc["multiplier"]) >= Decimal("1.0000")


def test_ft3_unit_consistent_canary_rollback_and_persisted_cooldown(tmp_path):
    st_path = str(tmp_path / "genome.json")
    ev = DynamicAlphaEvolver(state_path=st_path, data_dir=str(tmp_path), min_evolve_interval_sec=21600.0)
    can = AlphaStrategyGenome(genome_id="ALPHA_GENOME_G99", generation=99, w_donchian=0.7, w_momentum=0.3).normalized()
    ev.canary = can
    ev.canary_weight = Decimal("0.25")
    ev.canary_activated_ts_ms = 1_000

    # Single -5.16% slice loss = -$0.7218 on $200 equity (-0.36% portfolio) MUST NOT kill canary!
    tr1 = ev.update_canary_from_forward_trades(
        [{"trade_id": "SL1-1", "net_pnl_usd": "-0.7218", "net_return_pct": "-0.0516", "exit_time_utc": "2026-12-31T00:00:00+00:00"}],
        account_equity_usd=Decimal("200.00"),
    )
    assert tr1 is None
    assert ev.canary is not None
    assert ev.canary_forward_pnl_pct == Decimal("-0.36")

    # Cumulative -$6.20 (-3.10% of $200 portfolio equity) MUST roll back & quarantine!
    tr2 = ev.update_canary_from_forward_trades(
        [{"trade_id": "SL1-2", "net_pnl_usd": "-5.4800", "net_return_pct": "-0.1200", "exit_time_utc": "2026-12-31T04:00:00+00:00"}],
        account_equity_usd=Decimal("200.00"),
    )
    assert tr2 is not None and "ROLLED_BACK" in tr2
    assert ev.canary is None
    assert can.fingerprint() in ev.quarantined_hashes

    # Persisted 6h cooldown survives daemon reload from disk
    ev.last_evolve_ts_ms = int(time.time() * 1000)
    ev._save_locked()
    ev_reloaded = DynamicAlphaEvolver(state_path=st_path, data_dir=str(tmp_path), min_evolve_interval_sec=21600.0)
    res = ev_reloaded.evolve_step(n_candidates=2, force=False)
    assert res["ran"] is False
    assert res["reason"] == "COOLDOWN"


def test_ft4_sleeve1_post_loss_whipsaw_cooldown_and_blowoff_filter(tmp_path):
    st_path = str(tmp_path / "s1.json")
    db_path = str(tmp_path / "l.db")
    s1 = Sleeve1PaperTrader(state_path=st_path, ledger_db_path=db_path, initial_equity_usd=Decimal("200.00"))
    t0 = 1_798_000_000_000
    # Seed 1000 calm historical bars + open losing SHORT on BTCUSDT
    bars = [
        RealCandleBar(
            timestamp_ms=t0 - (1000 - i) * 3_600_000,
            open=Decimal("48500"),
            high=Decimal("48700"),
            low=Decimal("48300"),
            close=Decimal("48500"),
            volume=Decimal("100"),
        )
        for i in range(1000)
    ]
    s1.last_bar_ts_by_sym["BTCUSDT"] = bars[-2].timestamp_ms
    s1.positions["BTCUSDT"] = {
        "symbol": "BTCUSDT",
        "side": "SHORT",
        "entry_price": "48500.000000",
        "last_price": "48500.000000",
        "quantity": "0.000300",
        "notional_usd": "14.55",
        "stop_loss": "55000.000000",
        "entry_fee_usd": "0.0073",
        "entry_slip_usd": "0.0087",
        "accumulated_funding_usd": "0.000000",
        "alpha_multiplier": "1.0000",
        "opened_ts_ms": bars[-5].timestamp_ms,
        "entry_time_utc": "2026-12-28T13:00:00+00:00",
    }
    # Bar t closes at 51000 -> losing SHORT closes on CHANNEL_SIGNAL_LONG, MUST NOT reverse LONG on same bar!
    bars[-1] = RealCandleBar(
        timestamp_ms=t0,
        open=Decimal("50500"),
        high=Decimal("51100"),
        low=Decimal("50400"),
        close=Decimal("51000"),
        volume=Decimal("100"),
    )
    sig_long = {
        "available": True,
        "direction": "LONG",
        "conviction": 1.0,
        "vol_parity_size_scale": 0.5,
        "daily_vol_pct": 4.0,
        "recommended_stop_pct": 10.0,
    }
    snap1 = s1.step({"BTCUSDT": bars}, signals_by_sym={"BTCUSDT": sig_long})
    assert snap1["closed_this_step"] == 1
    assert snap1["opened_this_step"] == 0
    assert "BTCUSDT" not in s1.positions  # Post-loss whipsaw blocked!

    # Next bar t+1h is a blow-off candle (range 4.5% > 0.85 * 4.0% = 3.4%) -> MUST defer entry!
    bars.append(
        RealCandleBar(
            timestamp_ms=t0 + 3_600_000,
            open=Decimal("51000"),
            high=Decimal("53300"),
            low=Decimal("51000"),
            close=Decimal("51500"),
            volume=Decimal("500"),
        )
    )
    snap2 = s1.step({"BTCUSDT": bars}, signals_by_sym={"BTCUSDT": sig_long})
    assert snap2["opened_this_step"] == 0

    # Bar t+2h is a calm confirmed LONG bar -> enters cleanly!
    bars.append(
        RealCandleBar(
            timestamp_ms=t0 + 7_200_000,
            open=Decimal("51500"),
            high=Decimal("51700"),
            low=Decimal("51400"),
            close=Decimal("51600"),
            volume=Decimal("120"),
        )
    )
    snap3 = s1.step({"BTCUSDT": bars}, signals_by_sym={"BTCUSDT": sig_long})
    assert snap3["opened_this_step"] == 1
    assert s1.positions["BTCUSDT"]["side"] == "LONG"


def test_ft5_state_reset_lifetime_drawdown_continuity(tmp_path):
    db_path = str(tmp_path / "ledger.db")
    st_path = str(tmp_path / "missing_s1.json")
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE unified_trade_ledger (
            trade_id TEXT PRIMARY KEY, timestamp_open TEXT, timestamp_close TEXT,
            bot_id TEXT, net_pnl REAL
        )
        """
    )
    conn.execute("INSERT INTO unified_trade_ledger VALUES ('S1-A', '2026-12-21T14:00Z', '2026-12-25T10:00Z', 'ALPHA_SLEEVE_1', -10.0)")
    conn.execute("INSERT INTO unified_trade_ledger VALUES ('S1-B', '2026-12-21T14:00Z', '2026-12-25T11:00Z', 'ALPHA_SLEEVE_1', -7.0)")
    conn.commit()
    conn.close()

    # Boot fresh Sleeve1PaperTrader with missing/reset JSON state -> lifetime DD must reflect -$17 / $200 = 8.50%!
    s1 = Sleeve1PaperTrader(state_path=st_path, ledger_db_path=db_path, initial_equity_usd=Decimal("200.00"))
    snap = s1.snapshot()
    assert snap["lifetime_closed_trades"] == 2
    assert Decimal(snap["lifetime_max_drawdown_pct"]) >= Decimal("8.50")


def test_ft6_side_aligned_23d_meta_labeler_and_auto_quarantine(tmp_path):
    # Symmetric LONG/SHORT dataset where raw unsigned features cancel out to AUC ~ 0.50!
    recs = []
    for i in range(100):
        side = "BUY" if i % 2 == 0 else "SELL"
        is_win = (i % 4) in (0, 1)  # 50% WR balanced across both LONG and SHORT
        flow_sign = (1.0 if side == "BUY" else -1.0) * (1.0 if is_win else -1.0)
        vec = [flow_sign * 0.85, flow_sign * 0.85] + [0.0] * (STATE_DIM - 2)
        recs.append(
            _rec(
                f"SYM-{i}",
                "orderflow_trap",
                TradeProvenance.REALISTIC_PAPER,
                "0.0200" if is_win else "-0.0200",
                side=side,
                archetype="ORDERFLOW",
                ts_ms=1700000000000 + i * 3600_000,
                vec=vec,
                has_real=True,
            )
        )

    ml = AlphaFleetMetaLabeler(state_path=str(tmp_path / "ml_sym.json"), min_real_samples=60, epochs=100)
    rep = ml.evaluate_and_train(recs)
    assert rep.certified is True
    assert rep.oos_roc_auc >= 0.85
    assert rep.brier_skill_score > 0.15
    assert rep.oos_beats_blind_haircut is True

    # Pure uninformative noise at N=160 >= 150 -> MUST fail closed to QUARANTINED_NO_OOS_EDGE & 1.0000 neutral!
    noise_recs = [
        _rec(
            f"NS-{i}",
            "orderflow_trap",
            TradeProvenance.REALISTIC_PAPER,
            "0.0100" if i % 3 == 0 else "-0.0100",
            side="BUY" if i % 2 == 0 else "SELL",
            archetype="ORDERFLOW",
            ts_ms=1700000000000 + i * 3600_000,
            vec=[0.0] * STATE_DIM,
            has_real=True,
        )
        for i in range(160)
    ]
    ml_q = AlphaFleetMetaLabeler(state_path=str(tmp_path / "ml_noise.json"), min_real_samples=150, epochs=40)
    rep_q = ml_q.evaluate_and_train(noise_recs)
    assert rep_q.certified is False
    assert rep_q.status == "QUARANTINED_NO_OOS_EDGE"
    assert ml_q.recommend_multiplier([0.5] * STATE_DIM, side="BUY")["multiplier"] == "1.0000"
