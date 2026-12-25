"""
tests/test_alpha_reassessment_upgrade.py — Verification suite for the 5-Pillar Alpha Brain
Reassessment Upgrades:
  1. Arena manifest persistence (active champion never evicted past 50 challengers)
  2. Brain B Hierarchical Archetype x Macro-Regime Isolation (anti-prior-poisoning)
  3. Shadow Audit Blind-Haircut benchmark, selectivity correlation & eval_epoch filtering
  4. Sleeve 1 MTM entry-fee deduction, live open costs & opened_at_utc fix
  5. Brain A 18D Fleet Calibrated Meta-Labeler (purged WF, BSS, AUC, Blind-Haircut gate, PC-only)
  6. `/reassessment of Alphabrain` 5-Pillar audit engine end-to-end
"""

from __future__ import annotations

from decimal import Decimal
import json
import sqlite3

import pytest

from src.quant.alpha.alpha_arena import AlphaSelfPlayArena
from src.quant.alpha.fleet_meta_labeler import AlphaFleetMetaLabeler, probability_to_risk_multiplier
from src.quant.alpha.schemas import (
    AlphaAction,
    AlphaGenerationManifest,
    FleetTradeRecord,
    GenerationStatus,
    STATE_DIM,
    TradeProvenance,
)
from src.quant.alpha.shadow_audit import audit_recorded_forward, evaluate_counterfactual_series
from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner, normalize_archetype_family
from src.quant.darwin.models import RegimeCell


def _make_record(
    rec_id: str,
    bot_id: str,
    archetype: str,
    symbol: str,
    side: str,
    net_ret: str,
    ts_ms: int,
    vec=None,
    has_real: bool = False,
) -> FleetTradeRecord:
    z = tuple(vec) if vec is not None else tuple(0.0 for _ in range(STATE_DIM))
    side_u = "BUY" if side.upper() in ("BUY", "LONG") else "SELL"
    return FleetTradeRecord(
        record_id=rec_id,
        bot_id=bot_id,
        symbol=symbol,
        basket="BTC_BETA",
        provenance=TradeProvenance.REALISTIC_PAPER,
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
        expected_slippage_pct=Decimal("0.0005"),
        realized_slippage_pct=Decimal("0.0005"),
        fee_pct=Decimal("0.0005"),
        net_return_pct=Decimal(net_ret),
        state_vector=z,
        has_real_telemetry=has_real,
    )


def test_arena_manifest_persistence_never_evicts_active_champion(tmp_path):
    ckpt_dir = str(tmp_path / "alpha_gens")
    arena = AlphaSelfPlayArena(checkpoint_dir=ckpt_dir, persist_state=True)
    # Simulate 65 failed challengers while ALPHA_Gen_1 remains active champion
    for i in range(2, 67):
        gid = f"ALPHA_Gen_{i}"
        arena.manifests[gid] = AlphaGenerationManifest(
            generation_id=gid,
            parent_id="ALPHA_Gen_1",
            created_at_utc="2026-12-24T00:00:00+00:00",
            checkpoint_path=f"{ckpt_dir}/{gid}.pt",
            status=GenerationStatus.CHALLENGER,
            elo_rating=Decimal("1184.00"),
            matches_played=1,
            oos_expectancy_pct=Decimal("0"),
            oos_sortino=Decimal("0"),
            oos_max_drawdown=Decimal("0.15"),
            oos_trade_count=20,
            stress_1_5x_expectancy_pct=Decimal("0"),
            judge_score=Decimal("-333.0000"),
            policy_entropy=Decimal("0.98"),
            value_calibration_rmse=Decimal("0.02"),
            live_paper_parity_pct=Decimal("95.00"),
            auditor_certified=False,
        )
    arena.generation_counter = 66
    arena._save_persisted_state()

    # Reload into fresh instance -> must NOT wipe back to Gen 1!
    reloaded = AlphaSelfPlayArena(checkpoint_dir=ckpt_dir, persist_state=True)
    assert reloaded.active_champion_id == "ALPHA_Gen_1"
    assert "ALPHA_Gen_1" in reloaded.manifests
    assert reloaded.generation_counter == 66


def test_sovereign_hierarchical_archetype_isolation():
    assert normalize_archetype_family("ALPHA_SLEEVE_1", "DONCHIAN_VOL_PARITY_20_30_40") == "TREND"
    assert normalize_archetype_family("HVN_ABSORPTION", "MEAN_REVERSION") == "MEAN_REVERSION"
    assert normalize_archetype_family("PURE_KRONOS_AI_5M", "KRONOS_PURE_5M") == "AI_FORECAST"
    assert normalize_archetype_family("orderflow_trap", "SHORT_FAILED_BUYER") == "ORDERFLOW"

    sov = AlphaSovereignLearner(memory_path="")
    # Flood MEAN_REVERSION with 30 losing SHORT trades -> global SHORT hits 0.25x floor
    recs = [
        _make_record(f"MR-{i}", "HVN_ABSORPTION", "MEAN_REVERSION", "SOLUSDT", "SHORT", "-0.03", 1700000000000 + i * 600_000)
        for i in range(30)
    ]
    sov.ingest_records(recs)
    snap = sov.snapshot()
    assert snap["direction_bias"]["SHORT"]["risk_multiplier"] == 0.25

    # MEAN_REVERSION SHORT is throttled/vetoed, while orthogonal TREND SHORT is protected by hierarchical cold-start prior
    mr_alloc = sov.recommend_risk_multiplier("HVN_ABSORPTION", "MEAN_REVERSION", "ETHUSDT", "SHORT", utc_hour=12)
    tr_alloc = sov.recommend_risk_multiplier("ALPHA_SLEEVE_1", "DONCHIAN_VOL_PARITY_20_30_40", "ETHUSDT", "SHORT", utc_hour=12)
    assert float(mr_alloc["components"]["side"]) == 0.25
    assert float(tr_alloc["components"]["side"]) >= 0.80
    assert Decimal(tr_alloc["multiplier"]) >= Decimal("0.85")


def test_shadow_audit_blind_haircut_and_epoch_filter(tmp_path):
    # Case 1: Uniform losing trades with constant 0.5x shrinkage -> saves vs raw, but FAILS Blind Haircut!
    uniform_losers = [(Decimal("-10.00"), Decimal("-5.00"), Decimal("0.5000"))] * 35
    res_blind = evaluate_counterfactual_series(
        uniform_losers,
        min_trades_for_gate=30,
        distinct_bots_count=3,
        enforce_blind_haircut=True,
    )
    assert res_blind["blind_haircut_net_pnl_usd"] == "-175.0000"
    assert res_blind["selectivity_delta_vs_haircut_usd"] == "0.0000"
    assert res_blind["beats_blind_haircut"] is False
    assert res_blind["promotion_gate"]["status"] == "FAIL_SHADOW_GATE"

    # Case 2: Selective Alpha (shrinks losers 0.2x, boosts winners 1.2x) -> BEATS Blind Haircut!
    selective = []
    for _ in range(20):
        selective.append((Decimal("-10.00"), Decimal("-2.00"), Decimal("0.2000")))
        selective.append((Decimal("12.00"), Decimal("14.40"), Decimal("1.2000")))
    res_sel = evaluate_counterfactual_series(
        selective,
        min_trades_for_gate=30,
        distinct_bots_count=3,
        enforce_blind_haircut=True,
    )
    assert res_sel["beats_blind_haircut"] is True
    assert Decimal(res_sel["selectivity_delta_vs_haircut_usd"]) > Decimal("0")
    assert res_sel["multiplier_return_corr"] > 0.9
    assert res_sel["promotion_gate"]["status"] == "PASS_SHADOW_READY_FOR_CANARY"

    # Case 3: Epoch isolation in audit_recorded_forward
    db_path = str(tmp_path / "ep.db")
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE unified_trade_ledger (
            trade_id TEXT PRIMARY KEY, timestamp_open TEXT, timestamp_close TEXT,
            bot_id TEXT, mode TEXT, strategy_tag TEXT, symbol TEXT, side TEXT,
            entry_price REAL, exit_price REAL, position_size REAL, fees_paid REAL,
            slippage_bps REAL, net_pnl REAL, net_pnl_pct REAL, outcome TEXT,
            market_regime_snapshot TEXT
        )
        """
    )
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("E1", "2026-12-23T00:00:00Z", "2026-12-23T01:00:00Z", "orderflow_trap", "PAPER", "TRAP",
         "BTCUSDT", "SHORT", 50000.0, 50500.0, 0.1, 0.5, 2.0, -50.0, -0.01, "LOSS",
         json.dumps({"alpha_shadow_multiplier": "0.8000"})),
    )
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ("E2", "2026-12-24T16:00:00Z", "2026-12-24T17:00:00Z", "PURE_KRONOS_AI", "PAPER", "KRONOS_PURE_1H",
         "ETHUSDT", "LONG", 1500.0, 1550.0, 1.0, 0.5, 2.0, 49.5, 0.03, "WIN",
         json.dumps({"alpha_shadow_multiplier": "1.1000", "alpha_eval_epoch": "v2"})),
    )
    conn.commit()
    conn.close()

    all_fwd = audit_recorded_forward(ledger_db_path=db_path, sleeve1_state_path=None, min_trades_for_gate=1)
    v2_fwd = audit_recorded_forward(ledger_db_path=db_path, sleeve1_state_path=None, min_trades_for_gate=1, eval_epoch="v2")
    assert all_fwd["trades"] == 2
    assert all_fwd["distinct_bots_count"] == 2
    assert v2_fwd["trades"] == 1
    assert v2_fwd["eval_epoch_filter"] == "v2"
    assert set(v2_fwd["by_bot"].keys()) == {"PURE_KRONOS_AI"}


def test_sleeve1_accounting_mtm_open_costs_and_opened_at_utc(tmp_path):
    st_path = str(tmp_path / "s1.json")
    db_path = str(tmp_path / "l.db")
    s1 = Sleeve1PaperTrader(state_path=st_path, ledger_db_path=db_path, initial_equity_usd=Decimal("200.00"))
    s1.positions["BTCUSDT"] = {
        "symbol": "BTCUSDT",
        "side": "SHORT",
        "entry_price": "50000.000000",
        "last_price": "50000.000000",
        "quantity": "0.001000",
        "notional_usd": "50.00",
        "stop_loss": "55000.000000",
        "entry_fee_usd": "0.250000",
        "entry_slip_usd": "0.300000",
        "accumulated_funding_usd": "-0.050000",
        "alpha_multiplier": "0.9500",
        "entry_time_utc": "2026-12-21T14:00:00+00:00",
    }
    snap = s1.snapshot()
    # MTM = 200.00 + 0 (price) - 0.25 (entry fee) - (-0.05 funding credit) = 199.80
    assert snap["mtm_equity_usd"] == "199.80"
    assert snap["total_fees_usd"] == "0.2500"
    assert snap["total_slippage_usd"] == "0.3000"
    assert snap["total_funding_usd"] == "-0.0500"
    assert snap["open_positions"][0]["opened_at_utc"] == "2026-12-21T14:00:00+00:00"
    assert snap["open_positions"][0]["unrealized_pnl_usd"] == "-0.20"


def test_fleet_meta_labeler_purged_wf_certification_and_aws_guard(tmp_path, monkeypatch):
    # Separable synthetic 18D dataset: feature[0] > 0 -> +2% win, feature[0] < 0 -> -2% loss
    recs = []
    for i in range(80):
        is_win = (i % 2 == 0)
        sig = 0.85 if is_win else -0.85
        vec = [sig] + [0.0] * (STATE_DIM - 1)
        recs.append(
            _make_record(
                f"ML-{i}", "PURE_KRONOS_AI", "KRONOS_PURE_1H", "BTCUSDT", "LONG",
                "0.0200" if is_win else "-0.0200",
                1700000000000 + i * 3600_000,
                vec=vec,
                has_real=True,
            )
        )

    ml = AlphaFleetMetaLabeler(state_path=str(tmp_path / "fml.json"), min_real_samples=60, epochs=80)
    rep = ml.evaluate_and_train(recs)
    assert rep.certified is True
    assert rep.oos_roc_auc >= 0.85
    assert rep.brier_skill_score > 0.2
    assert rep.oos_beats_blind_haircut is True
    assert Decimal(ml.recommend_multiplier([0.85] + [0.0] * (STATE_DIM - 1))["multiplier"]) > Decimal("1.0000")
    assert Decimal(ml.recommend_multiplier([-0.85] + [0.0] * (STATE_DIM - 1))["multiplier"]) == Decimal("0.0000")

    # Under-sample model must remain uncertified and emit neutral 1.0000
    ml_small = AlphaFleetMetaLabeler(state_path="", min_real_samples=150)
    rep_small = ml_small.evaluate_and_train(recs[:20])
    assert rep_small.certified is False
    assert ml_small.recommend_multiplier([0.85] + [0.0] * (STATE_DIM - 1))["multiplier"] == "1.0000"

    # Lesson #23 AWS guard
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "AWS")
    with pytest.raises(RuntimeError, match="PC_ONLY_ENFORCEMENT"):
        ml_small.evaluate_and_train(recs)


def test_reassess_alphabrain_engine_runs_cleanly():
    from scripts.reassess_alphabrain import run_reassessment

    rep = run_reassessment()
    assert rep["protocol"] == "ALPHA_BRAIN_5_PILLAR_REASSESSMENT_V1"
    for key in (
        "pillar_1_vitality",
        "pillar_2_strategy_physics",
        "pillar_3_risk_governor",
        "pillar_4_counterfactual_proof",
        "pillar_5_governance_verdicts",
    ):
        assert key in rep
    verdicts = rep["pillar_5_governance_verdicts"]
    valid_v = {"PROMOTE", "HOLD & ACCUMULATE", "SURGICAL RETUNE", "QUARANTINE / RE-ARCHITECT"}
    assert verdicts["scorecard_a_governor_alpha"]["verdict"] in valid_v
    assert verdicts["scorecard_b_sleeve1_standalone"]["verdict"] in valid_v
    assert verdicts["brain_a_18d_meta_labeler"]["verdict"] in valid_v
    diags = rep.get("diagnoses") or []
    assert len(diags) >= 1
    for d in diags:
        assert d["severity"] in {"CRITICAL", "WARNING", "INFO"}
        assert d["action_now"] in {"WAIT", "FIX", "QUARANTINE"}
        assert d["root_cause"] and d["prescription"]
