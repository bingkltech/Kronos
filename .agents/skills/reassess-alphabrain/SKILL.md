---
name: reassess-alphabrain
description: Exclusive 5-Pillar Dual-Track Institutional Reassessment Protocol for Kronos Alpha Brain (`/reassessment of Alphabrain`). Audits both Workings (learning vitality, feature purity, accounting truth) and Strategy (N_eff, directional beta, Blind-Haircut selectivity, Brain B hierarchy) and issues forced Governance Verdicts.
---

# `/reassessment of Alphabrain` — 5-Pillar Dual-Track Reassessment Protocol

Use this skill whenever the user invokes `/reassessment of Alphabrain` or asks to reassess Alpha Brain's workings, paper trading, strategy, or readiness for capital.

## Core Philosophy (Zero Sycophancy, Dual-Track Separation)
Never judge Alpha Brain by a single vanity number (ELO or MTM equity). Alpha Brain is a multi-layer system graded on **two decoupled scorecards**:
- **Scorecard A — Governor Alpha (Capital Priority #1):** Brain B (`AlphaSovereignLearner`) + Track A Recorded Forward Shadow Audit + Live-vs-Paper Parity.
- **Scorecard B — Standalone Sleeves & Neural Specialists:** Sleeve 1 (`BOT-13` Donchian Vol-Parity Trend) + Dynamic Genome Evolver + Brain A (`AlphaFleetMetaLabeler` 18D Calibrated Meta-Labeler).

## Mandatory Execution Procedure

1. Run the authoritative read-only 5-Pillar reassessment engine:
   ```powershell
   python scripts/reassess_alphabrain.py
   ```
   (Use `--epoch v2` to isolate post-retune Epoch `v2` forward trades, or `--json` for full structured metrics.)

2. Audit and report every single pillar concisely with exact empirical numbers:
   - **Pillar I — Learning Vitality & Mechanical Truth:** Dynamic Genome champion/canary status, 18D Fleet Meta-Labeler sample count (`N/150`), OOS Brier Skill Score & ROC-AUC, Legacy Arena manifest preservation, and Sleeve 1 accounting/timestamp reconciliation.
   - **Pillar II — Strategy & Portfolio Physics (Sleeve 1):** MTM equity, net return, MaxDD, open accrued fees/slippage/funding, **Effective Independent Bets ($N_{\text{eff}}$)** from trailing 30d pairwise correlations, net directional beta %, and closest distance to hard stop-loss.
   - **Pillar III — Risk Governor & Memory Hygiene (Brain B):** Learned count (Live vs Paper), macro regime, global vs. **Hierarchical Archetype × Regime × Side** isolation (`TREND`, `MEAN_REVERSION`, `ORDERFLOW`, `AI_FORECAST`), floor-paralysis check (`0.25x`), and open-book multiplier drift.
   - **Pillar IV — Counterfactual Proof & Selectivity (Track A & B):** Compare Raw (`1.0x`) vs. **Blind Constant Haircut** (`avg_mult` applied blindly) vs. Alpha-weighted PnL, **Selectivity Delta vs. Blind Haircut**, Multiplier-Return Correlation, fleet coverage blind spots (7d paper bots vs. Track A tagged bots), and Live-vs-Paper Parity (`>= 85%`, `optimism_bias <= 0%`).
   - **Clinical Diagnoses (Mandatory Section):** Report every structured diagnosis emitted by `diagnoses` in `Symptom → Root Cause → Risk Impact → Prescription (WAIT / FIX / QUARANTINE)` format so every `WATCH` or `FAIL` grade has a clear causal explanation and action boundary.
   - **Pillar V — Forced Governance Verdicts:** Explicitly issue ONE of four institutional verdicts per component:
     - `PROMOTE`
     - `HOLD & ACCUMULATE` (strict no-tinkering rule while collecting sample)
     - `SURGICAL RETUNE` (must be backed by full-history evidence, never knee-jerk reaction to a 3-day drawdown; always opens a fresh `alpha_eval_epoch`)
     - `QUARANTINE / RE-ARCHITECT`

## Immutable Quant Discipline Rules
- **Blind-Haircut Null Hypothesis:** Shrinking losses during a losing streak is NOT proof of alpha unless Alpha strictly beats a blind constant haircut (`selectivity_delta_vs_haircut_usd > 0`) and preserves/improves Profit Factor.
- **Anti-Knee-Jerk Law:** Never alter Sleeve 1's multi-week trend exits reactively during a normal drawdown without running `python scripts/stress_test_sleeve1_risk.py` across the full 2-year 1h dataset first.
- **Hard Kill-Switches:**
  - Any paper sleeve breaching `15%` MTM DD → `QUARANTINE / RE-ARCHITECT`.
  - Track A `>= 30` forward trades failing to beat Blind Constant Haircut → `QUARANTINE / RE-ARCHITECT`.
- **Graduation Gates:**
  - **Governor Alpha Canary:** `>= 40` forward OOS trades across `>= 3` distinct bots (clean epoch), beats Blind Haircut, Parity `>= 85%` with `optimism_bias <= 0%`.
  - **Sleeve 1 AWS Candidate:** `>= 25` closed round-trip trades across `>= 2` regimes, MaxDD `<= 12%`, positive net return after fees/slippage/funding.
  - **Brain A 18D Meta-Labeler:** `>= 150` real 18D episodes, OOS Brier Skill Score `> 0`, OOS ROC-AUC `>= 0.55`, and beats Blind Haircut.
