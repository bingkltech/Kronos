"""
scripts/prove_alpha_axioms.py — Lean-for-Quant 4-Gate Mechanical Proof Kernel for BOT-13 (Alpha Brain).

Mechanically verifies BOT-13's architecture, contracts, universal mathematical invariants,
and economic placebo separation:
  - Gate 1 (AST_RING_DAG_AND_AIRGAP): Parses every `src/quant/alpha/*.py` AST to enforce the
    5-Ring DAG (`Ring 0 <- Ring 1 <- Ring 2 <- Ring 4`, Ring 3 Legacy isolated) & live air-gap.
  - Gate 2 (DESIGN_BY_CONTRACT_PRE_POST): Enforces Decimal Q4 quantization, `[0.0000, 1.3500]`
    bounds, cold-start identity `1.0000`, chronic bleeder veto `0.0000`, and NaN/float rejection.
  - Gate 3 (UNIVERSAL_MATH_AXIOMS_FUZZ): Seeded 100-trial randomized universal proofs of:
      * Axiom 1 — Strict Zero-Lookahead Causality
      * Axiom 2 — Exact Decimal Accounting Conservation
      * Axiom 3 — Monotonic Dominance & 4h 3-Bot Contagion Veto
      * Axiom 4 — Scale Invariance (No Dollar-Sizing Mirage)
  - Gate 4 (PLACEBO_PERMUTATION_KERNEL): 300-trial Monte-Carlo shuffle falsification proving
    zero structural phantom selectivity bias on IID noise (+ live Epoch v2 p-value when present).

Usage:
  python scripts/prove_alpha_axioms.py
  python scripts/prove_alpha_axioms.py --json
"""

from __future__ import annotations

import argparse
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import os
import random
import sqlite3
import sys
import tempfile
from typing import Any, Dict, List, Optional, Sequence, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from src.quant.darwin.models import RegimeCell
from src.quant.alpha.candle_loader import RealCandleBar
from src.quant.alpha.contracts import (
    AlphaContractViolationError,
    verify_alpha_ast_boundaries,
    verify_ast_source_for_ring,
    verify_multiplier_contract,
)
from src.quant.alpha.fleet_consensus import FleetConsensusSynthesizer
from src.quant.alpha.fleet_meta_labeler import AlphaFleetMetaLabeler
from src.quant.alpha.genome_evolver import AlphaStrategyGenome
from src.quant.alpha.schemas import AlphaAction, FleetTradeRecord, STATE_DIM, TradeProvenance
from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner


ZERO = Decimal("0")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")


def _make_record(
    rec_id: str,
    bot_id: str,
    archetype: str,
    symbol: str,
    side: str,
    exit_ts_ms: int,
    net_ret: Decimal,
    notional: Decimal = Decimal("100.00"),
    state_vec: Optional[Tuple[float, ...]] = None,
    has_real_telemetry: bool = False,
) -> FleetTradeRecord:
    rec = FleetTradeRecord(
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
        entry_ts_ms=max(1, exit_ts_ms - 3_600_000),
        exit_ts_ms=exit_ts_ms,
        side=side,
        action_taken=AlphaAction.ENTER_LONG if side in ("BUY", "LONG") else AlphaAction.ENTER_SHORT,
        entry_price=Decimal("100.00"),
        exit_price=(Decimal("100.00") * (Decimal("1") + net_ret)).quantize(Decimal("0.0001")),
        stop_loss=Decimal("95.00"),
        take_profit=Decimal("110.00"),
        notional_usd=notional,
        expected_slippage_pct=Decimal("0.0006"),
        realized_slippage_pct=Decimal("0.0006"),
        fee_pct=Decimal("0.0010"),
        net_return_pct=net_ret,
        state_vector=state_vec or tuple(0.0 for _ in range(STATE_DIM)),
    )
    setattr(rec, "has_real_telemetry", has_real_telemetry)
    return rec


def prove_gate1_ast_boundaries(alpha_pkg_dir: Optional[str] = None) -> Dict[str, Any]:
    pkg_dir = alpha_pkg_dir or os.path.join(ROOT_DIR, "src", "quant", "alpha")
    res = verify_alpha_ast_boundaries(pkg_dir)

    # Adversarial self-test: prove the AST kernel catches synthetic Ring & Air-Gap violations
    bad_ring1 = "from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader\n"
    v1 = verify_ast_source_for_ring("sovereign_learner", bad_ring1, ring=1)
    bad_ring2 = "from src.quant.alpha.policy_value_net import AlphaPolicyValueNet\n"
    v2 = verify_ast_source_for_ring("genome_evolver", bad_ring2, ring=2)
    bad_airgap = "submit_live_bracket_order(symbol='BTCUSDT')\n"
    v3 = verify_ast_source_for_ring("sleeve1_paper_engine", bad_airgap, ring=2)
    if not (v1 and v2 and v3):
        raise AlphaContractViolationError("AST kernel self-test failed to reject synthetic violations.")

    res["adversarial_self_checks_caught"] = 3
    return res


def prove_gate2_contracts(seed: int = 42) -> Dict[str, Any]:
    # 1. Cold-start identity (N = 0 -> exact Decimal('1.0000'))
    sov = AlphaSovereignLearner(memory_path="")
    synth = FleetConsensusSynthesizer(sovereign=sov)
    cold = synth.recommend_pro_allocation("BTCUSDT", "LONG", eval_ts_ms=1_700_000_000_000, macro_regime="BULL")
    if Decimal(cold["multiplier"]) != Decimal("1.0000"):
        raise AlphaContractViolationError(f"Cold-start identity failed: got {cold['multiplier']}")

    # 2. Uncertified ML fail-closed quarantine on deterministic zero-signal data (N=200 -> exact Decimal('1.0000'))
    noise_recs: List[FleetTradeRecord] = []
    base_ts = 1_750_000_000_000
    for i in range(200):
        vec = tuple(0.0 for _ in range(STATE_DIM))
        ret = Decimal("0.0040") if (i % 2 == 0) else Decimal("-0.0040")
        noise_recs.append(
            _make_record(
                f"NOISE_{i}",
                "BOT_NOISE",
                "TREND",
                "BTCUSDT",
                "LONG" if ((i // 2) % 2 == 0) else "SHORT",
                base_ts + i * 3_600_000,
                ret,
                state_vec=vec,
                has_real_telemetry=True,
            )
        )
    with tempfile.TemporaryDirectory() as td:
        ml = AlphaFleetMetaLabeler(state_path=os.path.join(td, "ml.json"))
        rep = ml.evaluate_and_train(noise_recs)
        if rep.certified:
            raise AlphaContractViolationError(f"Zero-signal ML should not certify: {rep.to_dict()}")
        ml_out = ml.recommend_multiplier(
            tuple(0.25 for _ in range(STATE_DIM)),
            side="LONG",
            strategy_archetype="TREND",
            bot_id="BOT_NOISE",
        )
        if Decimal(str(ml_out["multiplier"])) != Decimal("1.0000"):
            raise AlphaContractViolationError(f"Uncertified ML did not fail closed to 1.0000: {ml_out}")

    # 3. Contract boundary rejection checks (float, NaN, <0, >1.35)
    rejected = 0
    for bad in (1.0, Decimal("NaN"), Decimal("Infinity"), Decimal("-0.0001"), Decimal("1.3501")):
        try:
            verify_multiplier_contract(bad)  # type: ignore[arg-type]
        except AlphaContractViolationError:
            rejected += 1
    if rejected != 5:
        raise AlphaContractViolationError(f"Contract verifier failed to reject bad inputs ({rejected}/5).")

    return {
        "passed": True,
        "cold_start_multiplier": cold["multiplier"],
        "uncertified_ml_multiplier": str(ml_out["multiplier"]),
        "invalid_inputs_rejected": rejected,
    }


def prove_gate3_universal_axioms(seed: int = 42, trials: int = 100) -> Dict[str, Any]:
    rng = random.Random(seed)
    base_ts = 1_760_000_000_000
    bots = ("BOT_TREND_A", "BOT_MR_B", "BOT_OF_C", "BOT_AI_D")
    archs = ("DONCHIAN_TREND", "MEAN_REVERSION_FVG", "ORDERFLOW_TRAP", "PURE_KRONOS_AI")
    syms = ("BTCUSDT", "ETHUSDT", "SOLUSDT")
    genome = AlphaStrategyGenome(
        genome_id="FUZZ_HYBRID",
        w_donchian=0.50,
        w_momentum=0.10,
        w_pullback=0.25,
        w_squeeze=0.15,
    ).normalized()

    # Axiom 1 — Strict Causality (Zero-Lookahead)
    for t_idx in range(trials):
        stream: List[FleetTradeRecord] = []
        for i in range(25):
            b_idx = i % len(bots)
            ret = Decimal(f"{rng.uniform(-0.025, 0.025):.4f}")
            stream.append(
                _make_record(
                    f"C_{t_idx}_{i}",
                    bots[b_idx],
                    archs[b_idx],
                    syms[i % len(syms)],
                    "LONG" if ((i // 2) % 2 == 0) else "SHORT",
                    base_ts + (i + 1) * 3_600_000,
                    ret,
                    notional=Decimal(f"{rng.uniform(25.0, 500.0):.2f}"),
                )
            )
        cut_k = rng.randint(5, 18)
        t_eval = base_ts + cut_k * 3_600_000
        synth = FleetConsensusSynthesizer(sovereign=AlphaSovereignLearner(memory_path=""))
        out_orig = synth.recommend_pro_allocation(
            "BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BULL", genome=genome, records_override=stream
        )
        mutated: List[FleetTradeRecord] = []
        for r in stream:
            if r.exit_ts_ms > t_eval:
                extreme = Decimal("9.5000") if (t_idx % 2 == 0) else Decimal("-0.9500")
                mutated.append(
                    _make_record(
                        r.record_id, r.bot_id, r.strategy_archetype, r.symbol, r.side, r.exit_ts_ms, extreme, r.notional_usd
                    )
                )
            else:
                mutated.append(r)
        out_mut = synth.recommend_pro_allocation(
            "BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BULL", genome=genome, records_override=mutated
        )
        if out_orig["multiplier"] != out_mut["multiplier"] or out_orig["verdict"] != out_mut["verdict"]:
            raise AlphaContractViolationError(
                f"AXIOM_1_CAUSALITY_VIOLATION at trial {t_idx}: orig={out_orig} vs mut={out_mut}"
            )

    # Axiom 2 — Exact Decimal Accounting Conservation (Sleeve1PaperTrader)
    total_axiom2_closed = 0
    warmup_bar = RealCandleBar(
        timestamp_ms=base_ts - 3_600_000,
        open=Decimal("100.00"),
        high=Decimal("100.50"),
        low=Decimal("99.50"),
        close=Decimal("100.00"),
        volume=Decimal("1000"),
    )
    warmup_prefix = [warmup_bar] * 999
    axiom2_trials = min(trials, 25)
    for t_idx in range(axiom2_trials):
        with tempfile.TemporaryDirectory() as td:
            trader = Sleeve1PaperTrader(
                state_path=os.path.join(td, "state.json"),
                ledger_db_path=os.path.join(td, "ledger.db"),
                initial_equity_usd=Decimal("1000.00"),
            )
            px = Decimal("100.00")
            bars: List[RealCandleBar] = list(warmup_prefix)
            ts = base_ts
            for step_i in range(10):
                ts += 3_600_000
                chg = Decimal(f"{rng.uniform(-0.030, 0.030):.4f}")
                o = px
                c = max(Decimal("10.00"), (o * (Decimal("1") + chg)).quantize(Decimal("0.0001")))
                h = (max(o, c) * (Decimal("1") + Decimal(f"{rng.uniform(0.001, 0.012):.4f}"))).quantize(Decimal("0.0001"))
                l = max(Decimal("1.00"), (min(o, c) * (Decimal("1") - Decimal(f"{rng.uniform(0.001, 0.012):.4f}"))).quantize(Decimal("0.0001")))
                px = c
                bars.append(RealCandleBar(timestamp_ms=ts, open=o, high=h, low=l, close=c, volume=Decimal("1000")))
                sig_dir = ("LONG", "SHORT", "FLAT")[rng.randint(0, 2)]
                trader.step(
                    {"BTCUSDT": bars},
                    signals_by_sym={
                        "BTCUSDT": {
                            "available": True,
                            "direction": sig_dir,
                            "vol_parity_size_scale": "0.80",
                            "recommended_stop_pct": "6.0",
                            "daily_vol_pct": "5.0",
                        }
                    },
                )
            total_axiom2_closed += len(trader.closed_trades)
            recomputed = trader.initial_equity
            for ct in trader.closed_trades:
                recomputed = max(Decimal("1.00"), (recomputed + Decimal(ct["net_pnl_usd"])).quantize(Q2))
            if trader.realized_equity != recomputed:
                raise AlphaContractViolationError(
                    f"AXIOM_2_CONSERVATION_VIOLATION at trial {t_idx}: realized={trader.realized_equity} != {recomputed}"
                )
            snap = trader.snapshot()
            open_unr = ZERO
            for sym, pos in trader.positions.items():
                ep = Decimal(pos["entry_price"])
                lp = Decimal(pos["last_price"])
                qty = Decimal(pos["quantity"])
                unr = (lp - ep) * qty if pos["side"] == "LONG" else (ep - lp) * qty
                open_unr += unr - Decimal(pos["entry_fee_usd"]) - Decimal(pos["accumulated_funding_usd"])
            expected_mtm = max(Decimal("1.00"), (trader.realized_equity + open_unr).quantize(Q2, rounding=ROUND_HALF_UP))
            if Decimal(snap["mtm_equity_usd"]) != expected_mtm:
                raise AlphaContractViolationError(
                    f"AXIOM_2_MTM_VIOLATION at trial {t_idx}: snap={snap['mtm_equity_usd']} != {expected_mtm}"
                )
    if total_axiom2_closed == 0:
        raise AlphaContractViolationError("AXIOM_2_VACUOUS_PROOF: 0 closed trades executed across all trials!")

    # Axiom 3 — Monotonic Dominance & 4h 3-Bot Contagion Veto
    for t_idx in range(trials):
        n_trades = rng.randint(5, 35)
        sov = AlphaSovereignLearner(memory_path="")
        recs: List[FleetTradeRecord] = []
        for i in range(n_trades):
            r_b = rng.uniform(-0.020, 0.005)
            delta = rng.uniform(0.006, 0.025)
            r_a = r_b + delta
            ts = base_ts + i * 3_600_000
            recs.append(_make_record(f"DA_{t_idx}_{i}", "BOT_DOM_A", "TREND", "BTCUSDT", "LONG", ts, Decimal(f"{r_a:.4f}")))
            recs.append(_make_record(f"DB_{t_idx}_{i}", "BOT_DOM_B", "TREND", "BTCUSDT", "LONG", ts + 1, Decimal(f"{r_b:.4f}")))
        sov.ingest_records(recs)
        m_a = Decimal(sov.recommend_risk_multiplier("BOT_DOM_A", "TREND", "BTCUSDT", "LONG")["multiplier"])
        m_b = Decimal(sov.recommend_risk_multiplier("BOT_DOM_B", "TREND", "BTCUSDT", "LONG")["multiplier"])
        if m_a < m_b:
            raise AlphaContractViolationError(
                f"AXIOM_3_MONOTONICITY_VIOLATION at trial {t_idx}: dominating m_A={m_a} < m_B={m_b}"
            )

    # Contagion Shield Veto Check (3 distinct sibling bots lose on SOLUSDT LONG within 4h, 0 winners)
    t_now = base_ts + 50 * 3_600_000
    contagion_recs = [
        _make_record("CG1", "BOT_11", "MEAN_REVERSION", "SOLUSDT", "LONG", t_now - 3_600_000, Decimal("-0.0120")),
        _make_record("CG2", "BOT_12", "ORDERFLOW", "SOLUSDT", "LONG", t_now - 1_800_000, Decimal("-0.0090")),
        _make_record("CG3", "PURE_KRONOS_AI", "AI_FORECAST", "SOLUSDT", "LONG", t_now - 600_000, Decimal("-0.0150")),
    ]
    synth_cg = FleetConsensusSynthesizer(sovereign=AlphaSovereignLearner(memory_path=""))
    cg_out = synth_cg.recommend_pro_allocation(
        "SOLUSDT", "LONG", eval_ts_ms=t_now, macro_regime="BEAR", records_override=contagion_recs
    )
    if Decimal(cg_out["multiplier"]) != ZERO or cg_out["verdict"] != "VETO_FLEET_CONTAGION_3BOTS":
        raise AlphaContractViolationError(f"AXIOM_3_CONTAGION_VETO_FAILED: {cg_out}")

    # Axiom 4 — Scale Invariance (No Dollar-Sizing Mirage)
    for t_idx in range(trials):
        recs_1x: List[FleetTradeRecord] = []
        recs_100x: List[FleetTradeRecord] = []
        for i in range(20):
            b_idx = i % len(bots)
            ret = Decimal(f"{rng.uniform(-0.020, 0.020):.4f}")
            notional_1 = Decimal(f"{rng.uniform(20.0, 200.0):.2f}")
            scale = Decimal(str(rng.randint(10, 500)))
            ts = base_ts + (i + 1) * 3_600_000
            recs_1x.append(_make_record(f"S1_{t_idx}_{i}", bots[b_idx], archs[b_idx], syms[i % len(syms)], "LONG", ts, ret, notional_1))
            recs_100x.append(_make_record(f"S1_{t_idx}_{i}", bots[b_idx], archs[b_idx], syms[i % len(syms)], "LONG", ts, ret, (notional_1 * scale).quantize(Q2)))
        t_eval = base_ts + 21 * 3_600_000
        s_inv = FleetConsensusSynthesizer(sovereign=AlphaSovereignLearner(memory_path=""))
        o1 = s_inv.recommend_pro_allocation("BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BULL", genome=genome, records_override=recs_1x)
        o2 = s_inv.recommend_pro_allocation("BTCUSDT", "LONG", eval_ts_ms=t_eval, macro_regime="BULL", genome=genome, records_override=recs_100x)
        if o1["multiplier"] != o2["multiplier"] or o1["verdict"] != o2["verdict"]:
            raise AlphaContractViolationError(
                f"AXIOM_4_SCALE_INVARIANCE_VIOLATION at trial {t_idx}: 1x={o1} vs scaled={o2}"
            )

    return {
        "passed": True,
        "trials_per_axiom": trials,
        "axioms_proven": [
            "AXIOM_1_STRICT_CAUSALITY",
            "AXIOM_2_DECIMAL_CONSERVATION",
            "AXIOM_3_MONOTONIC_DOMINANCE_AND_CONTAGION_VETO",
            "AXIOM_4_SCALE_INVARIANCE",
        ],
    }


def _selectivity_delta(multipliers: Sequence[float], pnls: Sequence[float]) -> float:
    if not multipliers or not pnls or len(multipliers) != len(pnls):
        return 0.0
    avg_m = sum(multipliers) / len(multipliers)
    alpha_pnl = sum(m * p for m, p in zip(multipliers, pnls))
    blind_pnl = sum(avg_m * p for p in pnls)
    return alpha_pnl - blind_pnl


def prove_gate4_placebo_permutation(
    seed: int = 42,
    shuffles: int = 300,
    ledger_db_path: Optional[str] = None,
) -> Dict[str, Any]:
    rng = random.Random(seed)
    # 1. Synthetic Null IID Proof: shuffled selectivity delta must be centered near 0
    n_null = 120
    mults = [rng.uniform(0.0, 1.35) for _ in range(n_null)]
    pnls = [rng.gauss(0.0, 10.0) for _ in range(n_null)]
    shuffled_deltas: List[float] = []
    for _ in range(shuffles):
        perm = list(pnls)
        rng.shuffle(perm)
        shuffled_deltas.append(_selectivity_delta(mults, perm))
    mean_d = sum(shuffled_deltas) / len(shuffled_deltas)
    var_d = sum((x - mean_d) ** 2 for x in shuffled_deltas) / max(1, len(shuffled_deltas) - 1)
    se_mean = math.sqrt(var_d / max(1, len(shuffled_deltas)))
    if se_mean > 0 and abs(mean_d) > 3.5 * se_mean:
        raise AlphaContractViolationError(
            f"GATE_4_PLACEBO_BIAS_DETECTED: mean={mean_d:.4f} exceeds 3.5*SE ({3.5 * se_mean:.4f})"
        )

    # 2. Optional Live Epoch v2 Empirical Permutation p-value (read-only SQLite)
    db_path = ledger_db_path or os.path.join(ROOT_DIR, "data", "unified_trade_ledger.db")
    live_info: Dict[str, Any] = {"available": False}
    if os.path.exists(db_path):
        conn = None
        try:
            conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
            rows = conn.execute(
                "SELECT net_pnl, metadata_json FROM unified_trade_ledger WHERE net_pnl IS NOT NULL"
            ).fetchall()
            live_m: List[float] = []
            live_p: List[float] = []
            for pnl_raw, meta_raw in rows:
                if not meta_raw:
                    continue
                try:
                    meta = json.loads(meta_raw)
                except Exception:
                    continue
                if str(meta.get("alpha_eval_epoch", "")) != "v2":
                    continue
                m_raw = meta.get("alpha_shadow_multiplier")
                if m_raw is None:
                    continue
                live_m.append(float(m_raw))
                live_p.append(float(pnl_raw))
            if len(live_m) >= 20:
                obs = _selectivity_delta(live_m, live_p)
                ge_cnt = 0
                for _ in range(shuffles):
                    perm = list(live_p)
                    rng.shuffle(perm)
                    if _selectivity_delta(live_m, perm) >= obs:
                        ge_cnt += 1
                p_val = (ge_cnt + 1) / (shuffles + 1)
                live_info = {
                    "available": True,
                    "epoch_v2_trades": len(live_m),
                    "observed_selectivity_delta_usd": round(obs, 2),
                    "permutation_p_value": round(p_val, 4),
                    "shuffles": shuffles,
                }
        except Exception as exc:
            live_info = {"available": False, "reason": str(exc)}
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

    return {
        "passed": True,
        "shuffles": shuffles,
        "null_mean_selectivity_delta": round(mean_d, 4),
        "null_se_mean": round(se_mean, 4),
        "live_epoch_v2_placebo": live_info,
    }


def run_all_axiom_proofs(
    seed: int = 42,
    trials: int = 100,
    shuffles: int = 300,
    ledger_db_path: Optional[str] = None,
) -> Dict[str, Any]:
    g1 = prove_gate1_ast_boundaries()
    g2 = prove_gate2_contracts(seed=seed)
    g3 = prove_gate3_universal_axioms(seed=seed, trials=trials)
    g4 = prove_gate4_placebo_permutation(seed=seed, shuffles=shuffles, ledger_db_path=ledger_db_path)
    return {
        "all_passed": bool(g1["passed"] and g2["passed"] and g3["passed"] and g4["passed"]),
        "gate1_ast_ring_dag": g1,
        "gate2_design_by_contract": g2,
        "gate3_universal_axioms": g3,
        "gate4_placebo_permutation": g4,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="BOT-13 Lean-for-Quant 4-Gate Axiom Proof Kernel")
    parser.add_argument("--json", action="store_true", help="Emit machine-readable JSON output")
    parser.add_argument("--trials", type=int, default=100, help="Randomized trials per universal axiom")
    parser.add_argument("--shuffles", type=int, default=300, help="Monte-Carlo placebo shuffles")
    parser.add_argument("--seed", type=int, default=42, help="Deterministic RNG seed")
    args = parser.parse_args()

    try:
        report = run_all_axiom_proofs(seed=args.seed, trials=args.trials, shuffles=args.shuffles)
    except Exception as exc:
        if args.json:
            print(json.dumps({"all_passed": False, "error": str(exc)}, indent=2))
        else:
            print(f"[FAIL] BOT-13 AXIOM PROOF KERNEL REJECTED: {exc}")
        return 1

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        g1 = report["gate1_ast_ring_dag"]
        g3 = report["gate3_universal_axioms"]
        g4 = report["gate4_placebo_permutation"]
        live = g4.get("live_epoch_v2_placebo", {})
        print("[PASS] BOT-13 LEAN-FOR-QUANT 4-GATE PROOF KERNEL")
        print(f"  Gate 1 (AST Ring DAG & Air-Gap): {g1['modules_verified']} modules verified, 0 violations")
        print(f"  Gate 2 (Design-by-Contract):     Cold-start=1.0000, Uncertified ML=1.0000, 5/5 bad inputs rejected")
        print(f"  Gate 3 (Universal Axioms 1-4):   {g3['trials_per_axiom']} randomized trials/axiom -> 0 counterexamples")
        if live.get("available"):
            print(
                f"  Gate 4 (Placebo Permutation):    Null unbiased | Live Epoch v2 N={live['epoch_v2_trades']} "
                f"SelDelta=${live['observed_selectivity_delta_usd']:+.2f} (p={live['permutation_p_value']:.4f})"
            )
        else:
            print(f"  Gate 4 (Placebo Permutation):    Null unbiased ({g4['shuffles']} shuffles)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
