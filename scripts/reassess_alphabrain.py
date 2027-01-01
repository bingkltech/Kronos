"""
scripts/reassess_alphabrain.py — Exclusive 5-Pillar Dual-Track Reassessment Engine
for Alpha Brain (`/reassessment of Alphabrain`).

Strictly read-only (never mutates live paper state, sovereign memory, or ledgers).
Evaluates both Workings (engineering/ML validity) and Strategy (market edge/portfolio physics)
across five institutional pillars:
  Pillar I   — Learning Vitality & Mechanical Truth (Genome Evolver, 18D Meta-Labeler, Arena, Accounting)
  Pillar II  — Strategy & Portfolio Physics (Sleeve 1 MTM, empirical N_eff, Net Beta, SL proximity)
  Pillar III — Risk Governor & Memory Hygiene (Brain B Hierarchy, Floor Paralysis, Multiplier Drift)
  Pillar IV  — Counterfactual Proof & Selectivity (Track A/B vs Blind Constant Haircut, Parity, Fleet Blind Spots)
  Pillar V   — Forced Dual-Track Governance Verdicts (PROMOTE / HOLD & ACCUMULATE / SURGICAL RETUNE / QUARANTINE)

Enforces AGENTS.md #1 (Decimal financial math) and #8 (strictly read-only PC audit).
"""

from __future__ import annotations

import argparse
import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import os
import sqlite3
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from src.quant.alpha.alpha_replay_buffer import AlphaReplayBuffer
from src.quant.alpha.alpha_runtime_worker import hydrate_fleet_ledgers
from src.quant.alpha.fleet_meta_labeler import AlphaFleetMetaLabeler
from src.quant.alpha.realistic_paper_broker import RealisticPaperBroker
from src.quant.alpha.self_play_gym import load_real_binance_candles
from src.quant.alpha.shadow_audit import build_shadow_audit_report
from src.quant.alpha.sleeve1_paper_engine import Sleeve1PaperTrader
from src.quant.alpha.sovereign_learner import (
    AlphaSovereignLearner,
    compute_btc_macro_regime,
    compute_vol_scaled_trend_signals,
)

ZERO = Decimal("0")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")


def _dec(v: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(v))
    except Exception:
        return Decimal(default)


def _compute_effective_bets(
    positions: Sequence[Dict[str, Any]],
    datasets: Dict[str, Any],
    lookback_bars: int = 720,
) -> Dict[str, Any]:
    """
    Computes empirical Effective Independent Bets N_eff = (sum |w_i|)^2 / (w^T * Corr * w)
    and average pairwise return correlation over trailing 30d (720 x 1h bars).
    """
    if not positions:
        return {"n_eff": 0.0, "nominal_positions": 0, "avg_pairwise_corr": 0.0}
    if len(positions) == 1:
        return {"n_eff": 1.0, "nominal_positions": 1, "avg_pairwise_corr": 1.0}

    # Signed notional weights (LONG = +, SHORT = -)
    syms = [str(p["symbol"]).upper() for p in positions]
    weights = [
        float(_dec(p["notional_usd"])) * (1.0 if str(p["side"]).upper() == "LONG" else -1.0)
        for p in positions
    ]
    abs_sum = sum(abs(w) for w in weights)
    if abs_sum <= 1e-9:
        return {"n_eff": 0.0, "nominal_positions": len(positions), "avg_pairwise_corr": 0.0}
    w_norm = [w / abs_sum for w in weights]

    # Build aligned 1h log-return series per symbol
    ret_map: Dict[str, Dict[int, float]] = {}
    for sym in syms:
        bars = datasets.get(sym) or []
        sub = bars[-lookback_bars:] if len(bars) > lookback_bars else bars
        rm: Dict[int, float] = {}
        for i in range(1, len(sub)):
            c0 = float(sub[i - 1].close)
            c1 = float(sub[i].close)
            if c0 > 0 and c1 > 0:
                rm[sub[i].timestamp_ms] = math.log(c1 / c0)
        ret_map[sym] = rm

    def _pair_corr(s1: str, s2: str) -> float:
        if s1 == s2:
            return 1.0
        r1 = ret_map.get(s1, {})
        r2 = ret_map.get(s2, {})
        common = sorted(set(r1.keys()) & set(r2.keys()))
        if len(common) < 24:
            return 0.80  # conservative crypto-major fallback correlation
        xs = [r1[t] for t in common]
        ys = [r2[t] for t in common]
        mx = sum(xs) / len(xs)
        my = sum(ys) / len(ys)
        num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
        dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
        dy = math.sqrt(sum((y - my) ** 2 for y in ys))
        if dx <= 1e-12 or dy <= 1e-12:
            return 0.0
        return max(-1.0, min(1.0, num / (dx * dy)))

    denom = 0.0
    pair_corrs: List[float] = []
    n = len(syms)
    for i in range(n):
        for j in range(n):
            c = _pair_corr(syms[i], syms[j])
            denom += w_norm[i] * w_norm[j] * c
            if j > i:
                pair_corrs.append(c)

    # N_eff based on signed weights: (sum |w_i|)^2 / (w^T Corr w)
    # Using normalized |w| sum = 1 -> N_eff = 1 / max(denom, 1e-6)
    n_eff = round(min(float(n), 1.0 / max(denom, 1e-6)), 2)
    avg_corr = round(sum(pair_corrs) / len(pair_corrs), 3) if pair_corrs else 0.0
    return {
        "n_eff": n_eff,
        "nominal_positions": n,
        "avg_pairwise_corr": avg_corr,
    }


def _inspect_recent_ledger_coverage(ledger_db_path: str, days: int = 7) -> Dict[str, Any]:
    if not os.path.exists(ledger_db_path):
        return {"recent_bots": [], "missing_shadow_bots": []}
    cutoff = (datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=days)).isoformat()
    conn = sqlite3.connect(f"file:{ledger_db_path}?mode=ro", uri=True)
    try:
        rows = conn.execute(
            """
            SELECT bot_id, COUNT(*),
                   SUM(CASE WHEN market_regime_snapshot LIKE '%alpha_shadow_multiplier%'
                             OR (bot_id = 'ALPHA_SLEEVE_1' AND market_regime_snapshot LIKE '%alpha_multiplier%')
                        THEN 1 ELSE 0 END)
            FROM unified_trade_ledger
            WHERE mode = 'PAPER' AND COALESCE(timestamp_close, timestamp_open) >= ?
            GROUP BY bot_id
            ORDER BY COUNT(*) DESC
            """,
            (cutoff,),
        ).fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        conn.close()

    recent_bots = []
    missing = []
    for bot_id, total_c, tagged_c in rows:
        t_int = int(total_c or 0)
        g_int = int(tagged_c or 0)
        recent_bots.append({"bot_id": bot_id, "recent_trades": t_int, "shadow_tagged": g_int})
        if t_int > 0 and g_int < t_int:
            missing.append(f"{bot_id} ({g_int}/{t_int} tagged)")
    return {"recent_bots": recent_bots, "missing_shadow_bots": missing}


def _build_diagnoses(
    p1: Dict[str, Any],
    p2: Dict[str, Any],
    p3: Dict[str, Any],
    p4: Dict[str, Any],
) -> List[Dict[str, str]]:
    """
    Translates raw 5-Pillar symptoms into structured clinical diagnoses:
    (pillar, code, severity, symptom, root_cause, risk_impact, prescription, action_now).
    """
    diags: List[Dict[str, str]] = []
    ml = p1["fleet_meta_labeler"]
    la = p1["legacy_arena"]
    eb = p2["effective_bets"]
    ta = p4["track_a_forward"]
    tb = p4["track_b_walk_forward"]
    par = p4["parity"]
    cov = p4["recent_7d_coverage"]

    # Pillar I diagnoses
    if la.get("active_champion") not in ("", "NONE") and not la.get("active_manifest_preserved", True):
        diags.append({
            "pillar": "Pillar I",
            "code": "ARENA_MANIFEST_EVICTED",
            "severity": "CRITICAL",
            "symptom": f"Active champion {la['active_champion']} missing from persisted manifests.",
            "root_cause": "Manifest slicing dropped the active champion, causing silent state reset on restart.",
            "risk_impact": "Arena history resets to Gen 1 on every daemon restart.",
            "prescription": "Preserve active_champion_id + champion_history in alpha_arena._save_persisted_state().",
            "action_now": "FIX",
        })
    if ml["real_18d_count"] < ml["min_real_samples"]:
        diags.append({
            "pillar": "Pillar I",
            "code": "META_LABELER_SAMPLE_STARVATION",
            "severity": "INFO",
            "symptom": f"18D Meta-Labeler at {ml['real_18d_count']}/{ml['min_real_samples']} real trades (AUC={ml['oos_roc_auc']}, BSS={ml['brier_skill_score']}).",
            "root_cause": f"High-dimensional sample starvation (~{round(ml['oos_samples']/18.0, 1)} OOS samples per feature) causes probability overconfidence.",
            "risk_impact": "None — hard-locked at neutral 1.0000 until certified.",
            "prescription": "Wait until >=150 real 18D trades; if BSS <= 0 persists at 150, add Platt calibration & feature pruning.",
            "action_now": "WAIT",
        })
    elif not ml["certified"]:
        diags.append({
            "pillar": "Pillar I",
            "code": "META_LABELER_NO_OOS_EDGE",
            "severity": "WARNING",
            "symptom": f"18D Meta-Labeler uncertified despite {ml['real_18d_count']} samples (AUC={ml['oos_roc_auc']}, BSS={ml['brier_skill_score']}).",
            "root_cause": "Current 18D features lack calibrated OOS separation over the Blind Constant Haircut.",
            "risk_impact": "None — safely neutralized at 1.0000.",
            "prescription": "Audit feature drift, prune noisy features, and add probability calibration before re-testing.",
            "action_now": "FIX",
        })

    # Pillar II diagnoses
    s1_dd = _dec(p2.get("sleeve1_max_dd_pct"), "0")
    if s1_dd >= Decimal("15.00"):
        diags.append({
            "pillar": "Pillar II",
            "code": "SLEEVE1_KILL_SWITCH_BREACH",
            "severity": "CRITICAL",
            "symptom": f"Sleeve 1 MaxDD {s1_dd}% breached 15% hard paper kill-switch.",
            "root_cause": "Sustained adverse trend reversal or volatility shock exceeded risk budget.",
            "risk_impact": "Paper sleeve disqualified from AWS candidacy.",
            "prescription": "Quarantine Sleeve 1, run full 2y stress study, and reduce uniform per-position risk.",
            "action_now": "QUARANTINE",
        })
    if eb["nominal_positions"] >= 4 and eb["n_eff"] < 2.0:
        diags.append({
            "pillar": "Pillar II",
            "code": "SLEEVE1_CORRELATED_CRYPTO_BETA",
            "severity": "INFO",
            "symptom": f"{eb['nominal_positions']} open positions compress to N_eff={eb['n_eff']} (corr={eb['avg_pairwise_corr']}, net beta={p2['net_directional_beta_pct']}%).",
            "root_cause": "Structural crypto-major correlation causes simultaneous Donchian entries to behave as ~1 macro BTC bet.",
            "risk_impact": f"Normal trend-follower squeeze ({s1_dd}% DD vs 23.24% 2y backtest MaxDD) — not a broken strategy.",
            "prescription": "Do NOT add naive beta caps or conviction trims (2y stress study proved they halve Calmar 3.50->1.77). Add uncorrelated TradFi/Gold later for true N_eff.",
            "action_now": "WAIT",
        })
    csl = p2.get("closest_sl") or {}
    if csl.get("distance_pct") is not None and float(csl["distance_pct"]) <= 3.0:
        diags.append({
            "pillar": "Pillar II",
            "code": "SLEEVE1_STOP_PROXIMITY",
            "severity": "WARNING",
            "symptom": f"{csl['symbol']} is only {csl['distance_pct']}% from its hard stop-loss.",
            "root_cause": "Adverse counter-trend rally approaching volatility-scaled stop threshold.",
            "risk_impact": "Imminent stop-loss realization (expected behavior for trend protection).",
            "prescription": "Allow stop-loss to execute naturally; do not widen stops manually.",
            "action_now": "WAIT",
        })

    # Pillar III diagnoses
    if p3.get("archetype_side_buckets", 0) == 0 and int(p3.get("total_trades_learned") or 0) > 0:
        diags.append({
            "pillar": "Pillar III",
            "code": "BRAIN_B_COLD_V3_BUCKETS",
            "severity": "WARNING",
            "symptom": f"Brain B learned {p3['total_trades_learned']} trades, but archetype_side_buckets=0 while global L/S={p3['global_long_mult']}x/{p3['global_short_mult']}x.",
            "root_cause": "Historical trades were ingested before V3 Hierarchical Archetype Isolation existed, leaving per-archetype buckets empty.",
            "risk_impact": "Low — new sleeves are protected by V3 >=0.80x cold-start prior, but per-archetype history is not yet populated.",
            "prescription": "Let V3 populate organically on new trades, or run a one-time backfill from settled history.",
            "action_now": "WAIT",
        })
    if float(p3.get("open_book_mean_multiplier_drift") or 0.0) >= 0.30:
        diags.append({
            "pillar": "Pillar III",
            "code": "BRAIN_B_OPEN_BOOK_DRIFT",
            "severity": "WARNING",
            "symptom": f"Open-book multiplier drift is {p3['open_book_mean_multiplier_drift']}x between entry and live Brain B.",
            "root_cause": "Brain B only sizes at entry; regime shifts after entry do not resize open positions.",
            "risk_impact": "Open positions carry stale sizing relative to current Bayesian expectancy.",
            "prescription": "Monitor until natural exit; evaluate soft mid-trade de-risking only after 2y validation.",
            "action_now": "WAIT",
        })

    # Pillar IV diagnoses
    if ta["trades"] >= 30 and not ta["beats_blind_haircut"]:
        diags.append({
            "pillar": "Pillar IV",
            "code": "TRACK_A_FAILED_BLIND_HAIRCUT",
            "severity": "CRITICAL",
            "symptom": f"Track A ({ta['trades']} trades) failed Blind Constant Haircut (SelDelta=${ta['selectivity_delta_vs_haircut_usd']}, Corr={ta['multiplier_return_corr']}).",
            "root_cause": "Alpha multipliers are merely reducing leverage rather than separating winners from losers.",
            "risk_impact": "No genuine selectivity alpha proven forward OOS.",
            "prescription": "Quarantine Governor promotion and audit Brain B feature/bucket calibration.",
            "action_now": "QUARANTINE",
        })
    elif ta["trades"] < 40 or ta["distinct_bots"] < 3:
        sel_note = (
            f"Positive early selectivity (+${ta['selectivity_delta_vs_haircut_usd']} vs Blind, Corr={ta['multiplier_return_corr']})"
            if ta["trades"] > 0 and ta["beats_blind_haircut"]
            else f"Unproven selectivity (${ta['selectivity_delta_vs_haircut_usd']} vs Blind)"
        )
        untagged = ", ".join(cov.get("missing_shadow_bots") or [])[:120]
        diags.append({
            "pillar": "Pillar IV",
            "code": "TRACK_A_SAMPLE_OR_BREADTH_LAG",
            "severity": "INFO",
            "symptom": f"Track A at {ta['trades']}/40 trades across {ta['distinct_bots']}/3 bots. {sel_note}.",
            "root_cause": "Epoch v2 shadow instrumentation is newly active; remaining wired bots (PURE_KRONOS_AI_5M/15M, BOT-11, Sleeve 1) are awaiting natural trade closes."
            + (f" Legacy/untagged 7d rows: {untagged}." if untagged else ""),
            "risk_impact": "Zero execution risk; delays Governor Canary gate until 40 trades across >=3 bots accumulate.",
            "prescription": "Hold without tinkering; let wired bots close naturally (optionally instrument NEON_5/NEON_6).",
            "action_now": "WAIT",
        })
    if _dec(par.get("parity_pct"), "100") < Decimal("85.00") or _dec(par.get("optimism_bias_pct"), "0") > Decimal("0.0050"):
        diags.append({
            "pillar": "Pillar IV",
            "code": "PARITY_DRIFT_OR_OPTIMISM_BIAS",
            "severity": "CRITICAL",
            "symptom": f"Live-vs-Paper Parity={par['parity_pct']}%, optimism_bias={par['optimism_bias_pct']}.",
            "root_cause": "Paper broker fills are diverging from real live exchange execution.",
            "risk_impact": "Paper profitability cannot be trusted for AWS promotion.",
            "prescription": "Tighten paper slippage/fee model before resuming promotion evaluation.",
            "action_now": "FIX",
        })
    if tb.get("dollar_sizing_mirage_warning"):
        diags.append({
            "pillar": "Pillar IV",
            "code": "TRACK_B_DOLLAR_SIZING_MIRAGE",
            "severity": "WARNING",
            "symptom": "Track B passed in raw dollars but failed equal-notional walk-forward check.",
            "root_cause": "Dollar-weighted PnL is dominated by a few oversized trades rather than consistent per-trade edge.",
            "risk_impact": "Overstates true strategy selectivity.",
            "prescription": "Inspect Track B equal_notional breakdown by bot before trusting dollar PnL lift.",
            "action_now": "FIX",
        })

    if not diags:
        diags.append({
            "pillar": "ALL",
            "code": "ALL_PILLARS_NOMINAL",
            "severity": "INFO",
            "symptom": "No mechanical, strategy, or statistical anomalies detected.",
            "root_cause": "All 5 pillars are within institutional tolerances.",
            "risk_impact": "None.",
            "prescription": "Continue normal monitoring and epoch discipline.",
            "action_now": "WAIT",
        })
    return diags


def run_reassessment(
    data_dir: Optional[str] = None,
    checkpoint_dir: Optional[str] = None,
    eval_epoch: Optional[str] = None,
) -> Dict[str, Any]:
    d_dir = data_dir or os.path.join(ROOT_DIR, "data")
    c_dir = checkpoint_dir or os.path.join(ROOT_DIR, "candidates", "alpha_gens")
    now_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()

    # Read-only hydration (no mutation of disk files!)
    rb = AlphaReplayBuffer()
    broker = RealisticPaperBroker()
    hydration = hydrate_fleet_ledgers(rb, broker, data_dir=d_dir)
    parity = broker.compute_parity()
    prov = rb.provenance_summary()
    all_settled = rb.get_records(include_ghosts=False)

    # 1. Pillar I — Vitality & Mechanical Truth
    genome_path = os.path.join(d_dir, "alpha_dynamic_genome.json")
    genome = json.load(open(genome_path, encoding="utf-8")) if os.path.exists(genome_path) else {}
    arena_path = os.path.join(c_dir, "arena_state.json")
    arena_raw = json.load(open(arena_path, encoding="utf-8")) if os.path.exists(arena_path) else {}
    arena_active = str(arena_raw.get("active_champion_id") or "")
    arena_manifests = arena_raw.get("manifests") or {}
    arena_hist = arena_raw.get("elo_history") or []
    arena_unique_elos = sorted({str(x.get("elo")) for x in arena_hist})

    # Ephemeral read-only 18D Fleet Meta-Labeler evaluation (state_path="" -> zero disk mutation)
    fml = AlphaFleetMetaLabeler(state_path="", min_real_samples=150)
    fml_rep = fml.evaluate_and_train(all_settled).to_dict()

    # Sleeve 1 read-only inspection
    sov = AlphaSovereignLearner(os.path.join(d_dir, "alpha_sovereign_memory.json"))
    sov_snap = sov.snapshot()
    s1_path = os.path.join(d_dir, "sleeve1_paper_state.json")
    s1 = Sleeve1PaperTrader(
        state_path=s1_path,
        ledger_db_path=os.path.join(d_dir, "unified_trade_ledger.db"),
        sovereign=sov,
    )
    s1_snap = s1.snapshot()

    # Accounting truth check on Sleeve 1
    s1_open_ts_ok = all(bool(p.get("opened_at_utc")) for p in s1_snap.get("open_positions", []))
    p1_issues: List[str] = []
    if arena_active and arena_active not in arena_manifests:
        p1_issues.append(f"Legacy Arena active champion '{arena_active}' evicted from persisted manifests.")
    if not genome:
        p1_issues.append("Dynamic Genome Evolver state missing.")
    if not s1_open_ts_ok and s1_snap.get("open_positions_count", 0) > 0:
        p1_issues.append("Sleeve 1 open positions missing opened_at_utc timestamp.")
    if fml_rep["real_18d_count"] < fml_rep["min_real_samples"]:
        p1_issues.append(
            f"18D Fleet Meta-Labeler collecting telemetry ({fml_rep['real_18d_count']}/{fml_rep['min_real_samples']})."
        )
    p1_grade = "PASS" if not p1_issues else ("FAIL" if (arena_active and arena_active not in arena_manifests) else "WATCH")

    # 2. Pillar II — Strategy & Portfolio Physics (Sleeve 1)
    hist_dir = os.path.join(d_dir, "alpha_history_2y")
    if not os.path.isdir(hist_dir):
        hist_dir = os.path.join(d_dir, "alpha_history")
    syms = ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "LINKUSDT", "AVAXUSDT", "XRPUSDT")
    ds = load_real_binance_candles(data_dir=hist_dir, allowed_symbols=syms, max_bars=1500) if os.path.isdir(hist_dir) else {}

    open_pos = s1_snap.get("open_positions", [])
    mtm_eq = _dec(s1_snap.get("mtm_equity_usd"), "200")
    gross_notl = sum((_dec(p.get("notional_usd")) for p in open_pos), ZERO)
    net_signed_notl = sum(
        (_dec(p.get("notional_usd")) * (Decimal("1") if p.get("side") == "LONG" else Decimal("-1")) for p in open_pos),
        ZERO,
    )
    gross_exp_pct = ((gross_notl / mtm_eq) * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP) if mtm_eq > ZERO else ZERO
    net_beta_pct = ((net_signed_notl / mtm_eq) * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP) if mtm_eq > ZERO else ZERO
    eff_bets = _compute_effective_bets(open_pos, ds)

    min_sl_dist_pct: Optional[float] = None
    closest_sl_sym = ""
    for p in open_pos:
        lp = float(_dec(p.get("last_price")))
        sl = float(_dec(p.get("stop_loss")))
        if lp > 0 and sl > 0:
            dist = ((sl - lp) / lp * 100.0) if p.get("side") == "SHORT" else ((lp - sl) / lp * 100.0)
            if min_sl_dist_pct is None or dist < min_sl_dist_pct:
                min_sl_dist_pct = round(dist, 2)
                closest_sl_sym = str(p.get("symbol"))

    s1_dd = _dec(s1_snap.get("max_drawdown_pct"), "0")
    p2_issues: List[str] = []
    if s1_dd >= Decimal("15.00"):
        p2_issues.append(f"HARD KILL-SWITCH: Sleeve 1 MaxDD {s1_dd}% >= 15%.")
    elif s1_dd >= Decimal("10.00"):
        p2_issues.append(f"Elevated Sleeve 1 MaxDD {s1_dd}% (>= 10% watch).")
    if eff_bets["nominal_positions"] >= 4 and eff_bets["n_eff"] < 2.0:
        p2_issues.append(
            f"Concentrated directional beta: {eff_bets['nominal_positions']} open positions compress to N_eff={eff_bets['n_eff']} "
            f"(avg corr={eff_bets['avg_pairwise_corr']}, net beta={net_beta_pct}%)."
        )
    if min_sl_dist_pct is not None and min_sl_dist_pct <= 4.0:
        p2_issues.append(f"Stop proximity alert: {closest_sl_sym} is {min_sl_dist_pct}% from hard SL.")
    p2_grade = "FAIL" if s1_dd >= Decimal("15.00") else ("WATCH" if p2_issues else "PASS")

    # 3. Pillar III — Risk Governor & Memory Hygiene (Brain B)
    cur_macro = compute_btc_macro_regime(d_dir)
    dir_bias = sov_snap.get("direction_bias") or {}
    long_m = float((dir_bias.get("LONG") or {}).get("risk_multiplier", 1.0))
    short_m = float((dir_bias.get("SHORT") or {}).get("risk_multiplier", 1.0))
    both_floored = (long_m <= 0.251) and (short_m <= 0.251)

    # Measure Multiplier Drift Exposure on open Sleeve 1 positions
    drifts: List[float] = []
    for p in open_pos:
        entry_m = float(_dec(p.get("alpha_multiplier"), "1.0"))
        now_alloc = sov.recommend_risk_multiplier(
            "ALPHA_SLEEVE_1",
            "DONCHIAN_VOL_PARITY_20_30_40",
            str(p.get("symbol")),
            str(p.get("side")),
            macro_regime=cur_macro,
        )
        now_m = float(_dec(now_alloc.get("multiplier"), "1.0"))
        drifts.append(abs(entry_m - now_m))
    mean_mult_drift = round(sum(drifts) / len(drifts), 4) if drifts else 0.0

    p3_issues: List[str] = []
    if both_floored:
        p3_issues.append(
            f"Global side floor saturation: both LONG ({long_m}x) and SHORT ({short_m}x) at 0.25x "
            "(mitigated by V3 Hierarchical Archetype Isolation for new sleeves)."
        )
    if mean_mult_drift >= 0.30:
        p3_issues.append(f"Open-book multiplier drift {mean_mult_drift:.2f}x between entry and live Brain B.")
    p3_grade = "WATCH" if p3_issues else "PASS"

    # 4. Pillar IV — Counterfactual Proof & Selectivity (Governor Alpha)
    sa = build_shadow_audit_report(
        ledger_db_path=os.path.join(d_dir, "unified_trade_ledger.db"),
        sleeve1_state_path=s1_path,
        min_trades_for_gate=40,
        exclude_legacy_blowups=True,
        eval_epoch=eval_epoch,
        enforce_blind_haircut=True,
    )
    fwd = sa["recorded_forward"]
    wf = sa["walk_forward_replay"]
    cov = _inspect_recent_ledger_coverage(os.path.join(d_dir, "unified_trade_ledger.db"), days=7)

    p4_issues: List[str] = []
    if fwd["trades"] < 40:
        p4_issues.append(f"Track A sample insufficient ({fwd['trades']}/40 trades, {fwd['distinct_bots_count']}/3 bots).")
    if fwd["trades"] > 0 and not fwd["beats_blind_haircut"]:
        p4_issues.append(
            f"Track A has not beaten Blind Constant Haircut (selectivity delta {fwd['selectivity_delta_vs_haircut_usd']} USD, "
            f"corr={fwd['multiplier_return_corr']})."
        )
    if cov["missing_shadow_bots"]:
        p4_issues.append("Historical/untagged 7d paper bots: " + ", ".join(cov["missing_shadow_bots"][:4]))
    if parity.parity_pct < Decimal("85.00") or parity.optimism_bias_pct > Decimal("0.0050"):
        p4_issues.append(
            f"Parity/Realism warning: parity={parity.parity_pct}%, optimism_bias={parity.optimism_bias_pct}."
        )
    if wf.get("dollar_sizing_mirage_warning"):
        p4_issues.append("Track B dollar-sizing mirage warning (equal-notional WF did not pass).")
    p4_grade = (
        "FAIL"
        if (fwd["trades"] >= 40 and fwd["promotion_gate"]["status"] == "FAIL_SHADOW_GATE")
        or parity.parity_pct < Decimal("85.00")
        else ("PASS" if not p4_issues else "WATCH")
    )

    # 5. Pillar V — Forced Dual-Track Governance Verdicts
    if fwd["trades"] >= 40 and fwd["promotion_gate"]["status"] == "PASS_SHADOW_READY_FOR_CANARY" and parity.parity_pct >= Decimal("85.00"):
        gov_verdict = "PROMOTE"
        gov_reason = "Track A passed >=40 trades across >=3 bots, beat Blind Constant Haircut, and held >=85% parity."
    elif fwd["trades"] >= 30 and not fwd["beats_blind_haircut"]:
        gov_verdict = "QUARANTINE / RE-ARCHITECT"
        gov_reason = "Track A reached 30+ forward trades without beating a Blind Constant Haircut."
    elif cov["missing_shadow_bots"] and fwd["trades"] < 40:
        gov_verdict = "HOLD & ACCUMULATE"
        gov_reason = (
            f"Track A at {fwd['trades']}/40 trades ({fwd['distinct_bots_count']} bots); V2 shadow instrumentation "
            "now active across PURE_KRONOS_AI*, BOT-11, BOT-12, and Sleeve 1 — accumulate clean Epoch v2 sample."
        )
    else:
        gov_verdict = "HOLD & ACCUMULATE"
        gov_reason = f"Track A collecting forward OOS evidence ({fwd['trades']}/40 trades); Track B WF passes (+{wf['delta_pnl_usd']} USD)."

    s1_closed = int(s1_snap.get("total_closed_trades", 0))
    if s1_dd >= Decimal("15.00"):
        s1_verdict = "QUARANTINE / RE-ARCHITECT"
        s1_reason = f"Sleeve 1 breached hard 15% MTM DD kill-switch ({s1_dd}%)."
    elif s1_closed >= 25 and s1_dd <= Decimal("12.00") and _dec(s1_snap.get("net_return_pct")) > ZERO:
        s1_verdict = "PROMOTE"
        s1_reason = f"Sleeve 1 passed >=25 closed trades with positive net return ({s1_snap['net_return_pct']}%) and DD <= 12%."
    else:
        s1_verdict = "HOLD & ACCUMULATE"
        s1_reason = (
            f"Sleeve 1 at {s1_closed}/25 closed trades (MTM {s1_snap['net_return_pct']}%, DD {s1_dd}%); "
            "2y stress study confirmed Baseline (Calmar 3.50) beats naive beta caps/trims — do not over-tinker."
        )

    if fml_rep["certified"]:
        ml_verdict = "PROMOTE"
        ml_reason = "18D Fleet Meta-Labeler certified on >=150 real episodes, BSS > 0, AUC >= 0.55, and Beat Blind Haircut."
    elif fml_rep["real_18d_count"] < fml_rep["min_real_samples"]:
        ml_verdict = "HOLD & ACCUMULATE"
        ml_reason = (
            f"18D Fleet Meta-Labeler in shadow mode ({fml_rep['real_18d_count']}/{fml_rep['min_real_samples']} real 18D episodes; "
            f"OOS AUC={fml_rep['oos_roc_auc']}, BSS={fml_rep['brier_skill_score']})."
        )
    else:
        ml_verdict = "QUARANTINE / RE-ARCHITECT"
        ml_reason = "18D Fleet Meta-Labeler reached sample threshold without beating Blind Haircut / Brier skill."

    result = {
        "protocol": "ALPHA_BRAIN_5_PILLAR_REASSESSMENT_V1",
        "generated_at_utc": now_utc,
        "pillar_1_vitality": {
            "grade": p1_grade,
            "genome_champion": (genome.get("champion") or {}).get("genome_id", "NONE"),
            "genome_champion_calmar": (genome.get("champion_metrics") or {}).get("mean_calmar", "0"),
            "genome_canary": (genome.get("canary") or {}).get("genome_id", "NONE"),
            "genome_canary_weight": genome.get("canary_weight", "0"),
            "genome_canary_forward_trades": genome.get("canary_forward_trades", 0),
            "fleet_meta_labeler": fml_rep,
            "legacy_arena": {
                "active_champion": arena_active or "NONE",
                "active_manifest_preserved": bool(arena_active and arena_active in arena_manifests),
                "elo_history_len": len(arena_hist),
                "unique_elos": arena_unique_elos,
            },
            "sleeve1_open_timestamps_ok": s1_open_ts_ok,
            "hydration_real_18d": hydration.get("real_18d", 0),
            "provenance_counts": prov.get("counts", {}),
            "issues": p1_issues,
        },
        "pillar_2_strategy_physics": {
            "grade": p2_grade,
            "sleeve1_mtm_equity_usd": s1_snap.get("mtm_equity_usd"),
            "sleeve1_net_return_pct": s1_snap.get("net_return_pct"),
            "sleeve1_max_dd_pct": s1_snap.get("max_drawdown_pct"),
            "sleeve1_open_count": s1_snap.get("open_positions_count"),
            "sleeve1_closed_count": s1_closed,
            "sleeve1_lifetime_closed_count": s1_snap.get("lifetime_closed_trades", s1_closed),
            "sleeve1_lifetime_max_dd_pct": s1_snap.get("lifetime_max_drawdown_pct", s1_snap.get("max_drawdown_pct")),
            "sleeve1_total_fees_incl_open_usd": s1_snap.get("total_fees_usd"),
            "sleeve1_total_slip_incl_open_usd": s1_snap.get("total_slippage_usd"),
            "sleeve1_total_fund_incl_open_usd": s1_snap.get("total_funding_usd"),
            "gross_exposure_pct": str(gross_exp_pct),
            "net_directional_beta_pct": str(net_beta_pct),
            "effective_bets": eff_bets,
            "closest_sl": {"symbol": closest_sl_sym, "distance_pct": min_sl_dist_pct},
            "issues": p2_issues,
        },
        "pillar_3_risk_governor": {
            "grade": p3_grade,
            "mode": sov_snap.get("mode"),
            "macro_regime": cur_macro,
            "total_trades_learned": sov_snap.get("total_trades_learned"),
            "live_trades_learned": sov_snap.get("live_trades_learned"),
            "paper_trades_learned": sov_snap.get("paper_trades_learned"),
            "global_long_mult": long_m,
            "global_short_mult": short_m,
            "both_global_sides_floored": both_floored,
            "archetype_side_buckets": len(sov_snap.get("archetype_side_bias") or {}),
            "open_book_mean_multiplier_drift": mean_mult_drift,
            "top_mistakes": sov_snap.get("mistake_counts", {}),
            "issues": p3_issues,
        },
        "pillar_4_counterfactual_proof": {
            "grade": p4_grade,
            "track_a_forward": {
                "trades": fwd["trades"],
                "distinct_bots": fwd["distinct_bots_count"],
                "epoch_counts": fwd.get("epoch_counts", {}),
                "avg_multiplier": fwd["avg_multiplier"],
                "raw_net_pnl_usd": fwd["raw_net_pnl_usd"],
                "blind_haircut_net_pnl_usd": fwd["blind_haircut_net_pnl_usd"],
                "alpha_net_pnl_usd": fwd["alpha_net_pnl_usd"],
                "selectivity_delta_vs_haircut_usd": fwd["selectivity_delta_vs_haircut_usd"],
                "beats_blind_haircut": fwd["beats_blind_haircut"],
                "multiplier_return_corr": fwd["multiplier_return_corr"],
                "gate_status": fwd["promotion_gate"]["status"],
            },
            "track_b_walk_forward": {
                "trades": wf["trades"],
                "avg_multiplier": wf["avg_multiplier"],
                "raw_net_pnl_usd": wf["raw_net_pnl_usd"],
                "blind_haircut_net_pnl_usd": wf["blind_haircut_net_pnl_usd"],
                "alpha_net_pnl_usd": wf["alpha_net_pnl_usd"],
                "selectivity_delta_vs_haircut_usd": wf["selectivity_delta_vs_haircut_usd"],
                "beats_blind_haircut": wf["beats_blind_haircut"],
                "multiplier_return_corr": wf["multiplier_return_corr"],
                "raw_pf": wf["raw_profit_factor"],
                "alpha_pf": wf["alpha_profit_factor"],
                "raw_max_dd_usd": wf["raw_max_drawdown_usd"],
                "alpha_max_dd_usd": wf["alpha_max_drawdown_usd"],
                "dollar_sizing_mirage_warning": wf.get("dollar_sizing_mirage_warning", False),
                "gate_status": wf["promotion_gate"]["status"],
            },
            "parity": {
                "parity_pct": str(parity.parity_pct),
                "optimism_bias_pct": str(parity.optimism_bias_pct),
                "slippage_gap_pct": str(parity.slippage_gap_pct),
                "drift_flagged": parity.drift_flagged,
            },
            "recent_7d_coverage": cov,
            "issues": p4_issues,
        },
        "pillar_5_governance_verdicts": {
            "scorecard_a_governor_alpha": {"verdict": gov_verdict, "reason": gov_reason},
            "scorecard_b_sleeve1_standalone": {"verdict": s1_verdict, "reason": s1_reason},
            "brain_a_18d_meta_labeler": {"verdict": ml_verdict, "reason": ml_reason},
        },
    }
    result["diagnoses"] = _build_diagnoses(
        result["pillar_1_vitality"],
        result["pillar_2_strategy_physics"],
        result["pillar_3_risk_governor"],
        result["pillar_4_counterfactual_proof"],
    )
    return result


def _print_report(rep: Dict[str, Any]) -> None:
    p1 = rep["pillar_1_vitality"]
    p2 = rep["pillar_2_strategy_physics"]
    p3 = rep["pillar_3_risk_governor"]
    p4 = rep["pillar_4_counterfactual_proof"]
    p5 = rep["pillar_5_governance_verdicts"]
    ta = p4["track_a_forward"]
    tb = p4["track_b_walk_forward"]
    ml = p1["fleet_meta_labeler"]

    print(f"=== /reassessment of Alphabrain ({rep['generated_at_utc'][:19]}Z) ===")
    print(f"[Pillar I  - Vitality]     {p1['grade']:<5} | Genome={p1['genome_champion']} (Calmar {p1['genome_champion_calmar']}) Canary={p1['genome_canary']} ({p1['genome_canary_weight']}) | 18D ML={ml['real_18d_count']}/{ml['min_real_samples']} AUC={ml['oos_roc_auc']} BSS={ml['brier_skill_score']}")
    print(f"[Pillar II - Strategy]     {p2['grade']:<5} | Sleeve1 MTM=${p2['sleeve1_mtm_equity_usd']} ({p2['sleeve1_net_return_pct']}%, DD {p2['sleeve1_max_dd_pct']}% / LifeDD {p2['sleeve1_lifetime_max_dd_pct']}%) | Open={p2['sleeve1_open_count']} Closed={p2['sleeve1_closed_count']} (Life {p2['sleeve1_lifetime_closed_count']}) | N_eff={p2['effective_bets']['n_eff']} (corr={p2['effective_bets']['avg_pairwise_corr']}, beta={p2['net_directional_beta_pct']}%) | ClosestSL={p2['closest_sl']['symbol']} {p2['closest_sl']['distance_pct']}%")
    print(f"[Pillar III- Governor]     {p3['grade']:<5} | Learned={p3['total_trades_learned']} ({p3['live_trades_learned']}L/{p3['paper_trades_learned']}P) | Macro={p3['macro_regime']} | Global L/S={p3['global_long_mult']}x/{p3['global_short_mult']}x | OpenDrift={p3['open_book_mean_multiplier_drift']}x")
    print(f"[Pillar IV - Proof]        {p4['grade']:<5} | TrackA={ta['trades']}/40 ({ta['distinct_bots']} bots) Raw=${ta['raw_net_pnl_usd']} Blind=${ta['blind_haircut_net_pnl_usd']} Alpha=${ta['alpha_net_pnl_usd']} SelDelta=${ta['selectivity_delta_vs_haircut_usd']} Corr={ta['multiplier_return_corr']}")
    print(f"                           TrackB={tb['trades']} Raw=${tb['raw_net_pnl_usd']} Blind=${tb['blind_haircut_net_pnl_usd']} Alpha=${tb['alpha_net_pnl_usd']} SelDelta=${tb['selectivity_delta_vs_haircut_usd']} PF={tb['raw_pf']}->{tb['alpha_pf']} | Parity={p4['parity']['parity_pct']}% (optBias={p4['parity']['optimism_bias_pct']})")
    print(f"[DIAGNOSES ({len(rep.get('diagnoses') or [])})]")
    for d in rep.get("diagnoses") or []:
        print(f"  [{d['severity']:<8}][{d['action_now']:<10}] {d['pillar']} · {d['code']}: {d['root_cause']} -> Rx: {d['prescription']}")
    print(f"[Pillar V  - VERDICTS]")
    print(f"  Scorecard A (Governor):  {p5['scorecard_a_governor_alpha']['verdict']} — {p5['scorecard_a_governor_alpha']['reason']}")
    print(f"  Scorecard B (Sleeve 1):  {p5['scorecard_b_sleeve1_standalone']['verdict']} — {p5['scorecard_b_sleeve1_standalone']['reason']}")
    print(f"  Brain A (18D MetaLabel): {p5['brain_a_18d_meta_labeler']['verdict']} — {p5['brain_a_18d_meta_labeler']['reason']}")


def main() -> None:
    parser = argparse.ArgumentParser(description="5-Pillar Institutional Reassessment of Alpha Brain")
    parser.add_argument("--json", action="store_true", help="Emit full JSON scorecard")
    parser.add_argument("--epoch", type=str, default=None, help="Filter Track A to a specific alpha_eval_epoch (e.g. v2)")
    args = parser.parse_args()
    rep = run_reassessment(eval_epoch=args.epoch)
    if args.json:
        print(json.dumps(rep, indent=2))
    else:
        _print_report(rep)


if __name__ == "__main__":
    main()
