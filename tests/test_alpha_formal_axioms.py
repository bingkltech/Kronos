"""
tests/test_alpha_formal_axioms.py — Formal Falsification & Universal Axiom Proof Suite (FT-AX1 .. FT-AX6).
"""

from __future__ import annotations

from decimal import Decimal
import os
import tempfile

import pytest

from src.quant.alpha.contracts import (
    AlphaContractViolationError,
    verify_alpha_ast_boundaries,
    verify_ast_source_for_ring,
    verify_multiplier_contract,
)
from src.quant.alpha.fleet_consensus import FleetConsensusSynthesizer
from src.quant.alpha.genome_evolver import AlphaStrategyGenome
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner
from scripts.prove_alpha_axioms import (
    _make_record,
    prove_gate1_ast_boundaries,
    prove_gate2_contracts,
    prove_gate3_universal_axioms,
    prove_gate4_placebo_permutation,
)


def test_ft_ax1_ast_ring_dag_and_airgap_proof() -> None:
    """FT-AX1: Every module in src/quant/alpha obeys the 5-Ring DAG & live air-gap; violations fail hard."""
    res = prove_gate1_ast_boundaries()
    assert res["passed"] is True
    assert res["modules_verified"] >= 18
    assert res["violations"] == []

    # Synthetic violation: Ring 1 Governor importing Ring 2 Pro Trader must be caught
    v_gov = verify_ast_source_for_ring(
        "sovereign_learner",
        "from src.quant.alpha.fleet_consensus import FleetConsensusSynthesizer\n",
        ring=1,
    )
    assert any("RING_VIOLATION" in msg for msg in v_gov)

    # Synthetic violation: Ring 2 Pro Trader importing Ring 3 Legacy Neural Arena must be caught
    v_pro = verify_ast_source_for_ring(
        "sleeve1_paper_engine",
        "from src.quant.alpha.self_play_gym import AlphaZeroSelfPlayGym\n",
        ring=2,
    )
    assert any("RING_VIOLATION" in msg for msg in v_pro)

    # Synthetic violation: Live order submission inside src/quant/alpha must be caught
    v_live = verify_ast_source_for_ring(
        "fleet_consensus",
        "from execution.live_router import submit_live_bracket_order\n",
        ring=2,
    )
    assert any("AIRGAP_VIOLATION" in msg for msg in v_live)

    # Synthetic unregistered module in temp directory must raise AlphaContractViolationError
    with tempfile.TemporaryDirectory() as td:
        with open(os.path.join(td, "rogue_unregistered.py"), "w", encoding="utf-8") as f:
            f.write("x = 1\n")
        with pytest.raises(AlphaContractViolationError):
            verify_alpha_ast_boundaries(td)


def test_ft_ax2_design_by_contract_and_cold_start_identity() -> None:
    """FT-AX2: Cold-start N=0 and uncertified ML emit exact Decimal('1.0000'); bad values raise."""
    res = prove_gate2_contracts(seed=42)
    assert res["passed"] is True
    assert res["cold_start_multiplier"] == "1.0000"
    assert res["uncertified_ml_multiplier"] == "1.0000"
    assert res["invalid_inputs_rejected"] == 5

    assert verify_multiplier_contract(Decimal("0.0000")) == Decimal("0.0000")
    assert verify_multiplier_contract(Decimal("1.3500")) == Decimal("1.3500")
    with pytest.raises(AlphaContractViolationError):
        verify_multiplier_contract(1.0)  # type: ignore[arg-type]


def test_ft_ax3_ax4_ax5_universal_math_axioms_fuzz() -> None:
    """FT-AX3/4/5: 100-trial randomized universal proofs for Causality, Decimal Conservation, Dominance & Scale Invariance."""
    res = prove_gate3_universal_axioms(seed=101, trials=100)
    assert res["passed"] is True
    assert res["trials_per_axiom"] == 100
    assert len(res["axioms_proven"]) == 4


def test_ft_ax5_multi_archetype_style_fusion_zero_double_counting() -> None:
    """Style fusion equals exact TREND baseline on pure Donchian and blends MR/ORDERFLOW when hybrid."""
    sov = AlphaSovereignLearner(memory_path="")
    base_ts = 1_760_000_000_000
    recs = []
    # Make MEAN_REVERSION|BEAR|LONG a chronic bleeder (vetoed to 0.0000) while TREND|BEAR|LONG is healthy
    for i in range(25):
        recs.append(
            _make_record(
                f"MR_{i}", "BOT_11", "MEAN_REVERSION_FVG", "BTCUSDT", "LONG",
                base_ts + i * 3_600_000, Decimal("-0.0120"),
            )
        )
        recs.append(
            _make_record(
                f"TR_{i}", "BOT_TREND", "DONCHIAN_TREND", "BTCUSDT", "LONG",
                base_ts + i * 3_600_000 + 1, Decimal("0.0100"),
            )
        )
    sov.ingest_records(recs, macro_regime_lookup=lambda _ts: "BEAR")

    synth = FleetConsensusSynthesizer(sovereign=sov)
    pure_donchian = AlphaStrategyGenome(genome_id="PURE", w_donchian=1.0).normalized()
    hybrid = AlphaStrategyGenome(genome_id="HYBRID", w_donchian=0.50, w_pullback=0.50).normalized()

    t_eval = base_ts + 40 * 3_600_000  # Outside 4h contagion window
    out_pure = synth.recommend_pro_allocation("BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BEAR", genome=pure_donchian)
    out_hybrid = synth.recommend_pro_allocation("BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BEAR", genome=hybrid)

    # Pure Donchian style_multiplier must equal direct sovereign TREND multiplier (zero double counting)
    direct_trend = sov.recommend_risk_multiplier(
        "ALPHA_SLEEVE_1", "DONCHIAN_VOL_PARITY_20_30_40", "BTCUSDT", "LONG",
        utc_hour=0, macro_regime="BEAR",
    )
    # Use same UTC hour as eval_ts_ms
    import datetime
    hr = datetime.datetime.fromtimestamp(t_eval / 1000.0, tz=datetime.timezone.utc).hour
    direct_trend_hr = sov.recommend_risk_multiplier(
        "ALPHA_SLEEVE_1", "DONCHIAN_VOL_PARITY_20_30_40", "BTCUSDT", "LONG",
        utc_hour=hr, macro_regime="BEAR",
    )
    assert out_pure["components"]["style_multiplier"] == direct_trend_hr["multiplier"]
    # Hybrid (50% TREND + 50% bleeding MEAN_REVERSION) must have strictly lower style_multiplier than pure TREND
    assert Decimal(out_hybrid["components"]["style_multiplier"]) < Decimal(out_pure["components"]["style_multiplier"])


def test_ft_ax6_placebo_permutation_kernel() -> None:
    """FT-AX6: 300-trial Monte-Carlo shuffle falsification proves unbiased null selectivity."""
    res = prove_gate4_placebo_permutation(seed=42, shuffles=300, ledger_db_path="__nonexistent_ledger__.db")
    assert res["passed"] is True
    assert res["shuffles"] == 300
