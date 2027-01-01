# Kronos Autonomous Agent "ALPHA" (`BOT-13 ALPHA-BRAIN`) — Sovereign Meta-Allocator, Sleeve 1 Paper Engine & `#alpha-brain` Dashboard

> **One True Goal:** Become a **real, net-of-friction, profitable winning trader** (maximizing Out-of-Sample Net Compounded Profit per unit of Max Drawdown — **OOS Net Calmar**).  
> **Live NEON Air-Gap & PC-Only Compute (Lesson #23 & AGENTS.md #8):** Live **NEON** execution on AWS EC2 remains 100% air-gapped and untouched. All ALPHA learning, R&D, and paper trading execute strictly on PC (`KRONOS_INSTANCE_TAG=PC`).

---

## 1. Current Architecture (2026-12-22 Pivot)

ALPHA pivoted from a deadlocked 5-action 1h MLP self-play loop (which collapsed to 100% `HOLD` against `0.22%` roundtrip friction) into a **Regime-Conditioned Meta-Allocator + Low-Turnover Trend Paper Engine**:

| Layer | Module (`src/quant/alpha/`) | Role |
|---|---|---|
| **Primary Brain (Meta-Allocator)** | `sovereign_learner.py` (`AlphaSovereignLearner`, `BAYESIAN_HIERARCHICAL_META_ALLOCATOR_V3`) | Online Empirical-Bayes shrunk risk multipliers `[0.00, 1.35]` across `(bot\|strategy, bot\|symbol, symbol, archetype\|regime\|side, utc_hour)` with **Hierarchical Archetype Isolation** (`TREND`, `MEAN_REVERSION`, `ORDERFLOW`, `AI_FORECAST`) and causal BTC 20d SMA macro regime (`BULL` / `BEAR` / `NEUTRAL`) so scalper/mean-reversion chop losses never poison macro trend priors. Persists atomically to `data/alpha_sovereign_memory.json`. |
| **Dynamic Self-Rewriting Genome** | `genome_evolver.py` (`DynamicAlphaEvolver`, `AlphaStrategyGenome`) | Composable 4-primitive strategy genome (`Donchian`, `TSMom`, `Pullback`, `VolSqueeze`) + regime policy + ATR stop/ratchet genes. Evolves via 2-fold Purged Walk-Forward OOS at `1.25x` stressed friction (`27.5 bps` RT + funding) on `data/alpha_history_2y/`, graduating winning Challengers gradually (`25% -> 50% -> 100%` Canary blend) with instant `-3.0%` rollback + SHA-256 quarantine. Persists to `data/alpha_dynamic_genome.json`. |
| **24/7 Realistic Paper Trader** | `sleeve1_paper_engine.py` (`Sleeve1PaperTrader`) | Executes live blended signals from `DynamicAlphaEvolver` (`(1 - α) * Champion + α * Canary`), scaled by `AlphaSovereignLearner`. Enforces `v3_sleeve1_l2_funding` realism: VIP0 `5 bps` taker fee/side (deducted in MTM equity), dynamic Almgren-Chriss + volatility slippage (`>= 6 bps` entry / `>= 9 bps` stop flush), worst-case intrabar stop gap-through, **real bidirectional 8h Binance funding** (`data/shared_binance_funding.json`), and live open-cost visibility. Dual-writes closed trades (`alpha_eval_epoch: "v2"`) to `data/unified_trade_ledger.db` & `data/unified_trades_ledger.jsonl`. |
| **Dual-Track Shadow Auditor** | `shadow_audit.py` + `scripts/alpha_shadow_audit.py` | **Track A (`RECORDED_FORWARD`):** Promotion gate (`N >= 40`, `>= 3` distinct bots, clean `eval_epoch` isolation) over all instrumented paper bots (`PURE_KRONOS_AI*`, `BOT-11`, `BOT-12`, `Sleeve 1`). **Blind Constant Haircut Benchmark** (`selectivity_delta_vs_haircut_usd`, `multiplier_return_corr`) proves true selectivity beyond uniform size reduction. **Track B / B-EQ (`WALK_FORWARD_REPLAY`):** Causal zero-lookahead replay with `$100/trade` equal-notional scoring and `dollar_sizing_mirage_warning`. |
| **18D Fleet Calibrated Meta-Labeler** | `fleet_meta_labeler.py` (`AlphaFleetMetaLabeler`) | Purged Walk-Forward L2-regularized logistic Meta-Labeler trained strictly on genuine 18D entry-time telemetry (`has_real_telemetry=True`). Hard-gated on `>= 150` real 18D episodes, `OOS Brier Skill Score > 0`, `OOS ROC-AUC >= 0.55`, and beating the Blind Constant Haircut; emits neutral `1.0000` until certified. |
| **Meta-Labeler R&D (2y Donchian)** | `meta_labeler.py` (`MetaLabelNet`) | Purged chronological Donchian `20d -> 7d` secondary classifier/regressor on 2-year Binance 1h history (`data/alpha_history_2y/`, 7-day purge gap, pure `Decimal` OOS scoring). |
| **5-Pillar Institutional Reassessment** | `scripts/reassess_alphabrain.py` + `.agents/skills/reassess-alphabrain/SKILL.md` | Exclusive `/reassess-alphabrain` protocol auditing Workings + Strategy across 5 Pillars (Vitality, empirical $N_{\text{eff}}$ / Net Beta Physics, Brain B Hygiene, Blind-Haircut Proof, and Automated Clinical Diagnoses) with forced Dual-Track Governance Verdicts. |
| **Rules of the Game (Immutable)** | `realistic_paper_broker.py`, `safety_wrapper.py`, `src/quant/execution_realism.py` | Fixed drawdown kill-switch, L2/funding realism, small-account caps, and AWS live guard. |
| **Legacy Neural Arena (Paused)** | `policy_value_net.py`, `alpha_arena.py`, `self_play_gym.py` | Gated off by default (`ALPHA_ENABLE_NEURAL_ARENA_LOOP=0`); manual R&D trigger still available via `POST /api/alpha/control/train` with `{"force_neural_arena": true}`. |
| **Hybrid AI Coach (Off-Path)** | `alpha_ai_router.py` | Ollama (`qwen3:4b`) default + Gemini VIP-only (`5 RPM / 50 RPD`, 429 backoff). |

---

## 2. Codebase Structure (`src/quant/alpha/`)

```text
src/quant/alpha/
├── __init__.py                # Public package exports
├── sovereign_learner.py       # Primary Bayesian meta-allocator + causal BTC 20d SMA regime sensor
├── genome_evolver.py          # Dynamic self-rewriting 4-primitive genome evolver (2-fold OOS + Canary 25->50->100%)
├── sleeve1_paper_engine.py    # 24/7 realistic Vol-Parity paper trader (v3 L2 + 8h bidirectional funding)
├── shadow_audit.py            # Track A (Forward Gate + Blind Haircut + Epoch v2) + Track B/B-EQ
├── fleet_meta_labeler.py      # Purged WF 18D Fleet Calibrated Meta-Labeler (BSS/AUC/Blind-Haircut gated)
├── meta_labeler.py            # Purged 2y Donchian 20d->7d Meta-Labeler R&D engine
├── alpha_runtime_worker.py    # Ledger hydrator, north-star scoreboard, 5m PC autonomous loop
├── alpha_replay_buffer.py     # Provenance-weighted replay (LIVE 10x/12.5x, REALISTIC_PAPER 1x, LEGACY 0x)
├── experience_recorder.py     # Real entry-time 18D telemetry recorder (data/alpha_experiences.jsonl)
├── realistic_paper_broker.py  # Pessimistic L2 depth-walk paper broker & Live-vs-Paper parity monitor
├── safety_wrapper.py          # Immutable survival envelope & NEON air-gap guard
├── policy_value_net.py        # Legacy 6K-param MLP Policy+Value net (R&D / manual trigger)
├── alpha_arena.py             # Purged Walk-Forward ELO arena & checkpoint rollback
├── self_play_gym.py           # 1h historical self-play gym (prefers data/alpha_history_2y/)
├── alpha_ai_router.py         # Ollama-first + Gemini VIP-only coach router
├── fleet_knowledge_loader.py  # Read-only fleet & lessons.db digest loader
└── schemas.py                 # Strict Decimal dataclasses & enums
```

---

## 3. Private Dashboard (`/alpha-brain`) & Swarm Deck (`BOT-13`)

- **Private Dashboard (`http://localhost:7070/alpha-brain`, `webui/alpha_blueprint.py`, `webui/templates/alpha_brain.html`, `webui/static/js/alpha_brain.js`):**
  - Quadrants 1–7: North-Star Scoreboard (honest `alpha_edge_delta_pct` + `alpha_loss_avoidance_pct`), ELO Arena, Neural Mastery, Direct Messenger, Controls (`POST /api/alpha/control/evolve` for on-demand genome sweeps), Sovereign Learner, Sleeve 1 Portfolio + **Dynamic Genome & Canary Blend strip** (Quadrant 6), and Counterfactual Shadow Audit.
  - **Quadrant 8 (`#q8-alpha-paper-trades`):** Dedicated **ALPHA Own Paper Trade Ledger** displaying strictly Alpha's own `sleeve_1_paper` open positions + up to 50 recent closed trades.
- **Swarm Command Deck (`BOT-13 ALPHA-BRAIN` in `data/bot_catalog.json` & `webui/static/js/swarm_deck.js`):**
  - Integrated into the **13-Bot / 78-Worker** Swarm constellation with its **6 actual orbiting workers** (`20DSMA`, `BAYES`, `SLV-1`, `META`, `L2+FND`, `AUDIT`), live-synced every 15s from `/api/alpha/state`.
- **Standalone Auto-Updating Windows App (`scripts/standalone_daemon.py`, `start_kronos_standalone.bat`, `stop_kronos_standalone.bat`, `install_kronos_autorun.bat`):**
  - Runs detached from Antigravity, auto-starts on PC logon via Windows Startup folder, and auto-reloads `webui/app.py` (with 5s debounce + `py_compile` syntax guard) whenever code is patched.

---

## 4. Recent Alpha Patches & Upgrades (2026-12-22 → 2026-12-25)

| Date | Upgrade / Patch | Key Files |
|---|---|---|
| **2026-12-22** | **Alpha Brain Pivot:** Paused deadlocked 1h MLP loop (`ALPHA_ENABLE_NEURAL_ARENA_LOOP=0`), upgraded `AlphaSovereignLearner` to regime-conditioned `BAYESIAN_REGIME_META_ALLOCATOR_V2` (`by_regime_side`), fixed `north_star` Edge Δ and `_policy_fold_eval` fallback, added Track B-EQ (`$100/trade`) equal-notional shadow audit & `meta_labeler.py` 2y R&D. | `sovereign_learner.py`, `shadow_audit.py`, `alpha_runtime_worker.py`, `meta_labeler.py` |
| **2026-12-22** | **Alpha-Only Trade Table & Fleet Realism:** Added Quadrant 8 Alpha-Only Paper Trade Ledger on `/alpha-brain`, upgraded `Sleeve1PaperTrader` to `v3_sleeve1_l2_funding` (bidirectional 8h Binance funding + dynamic Almgren-Chriss slippage + worst-case stop gap-through), added 8h funding to `BOT-11` & `BOT-12`, and integrated `BOT-13 ALPHA-BRAIN` (6 workers) into the 13-bot Swarm Deck. | `sleeve1_paper_engine.py`, `execution_realism.py`, `alpha_brain.html`, `swarm_deck.js`, `bot_catalog.json` |
| **2026-12-22** | **Standalone Auto-Run & Auto-Update:** Upgraded `standalone_daemon.py` with code-patch watcher + `py_compile` guard and installed Windows Startup autorun launcher. | `standalone_daemon.py`, `start_kronos_standalone.bat`, `install_kronos_autorun.bat` |
| **2026-12-23** | **Dynamic Self-Rewriting Genome Engine:** Formulated and shipped `DynamicAlphaEvolver` (4-primitive composable genome, 2-fold Purged OOS at `1.25x` stressed friction, gradual `25% -> 50% -> 100%` Canary promotion, `-3.0%` rollback + SHA-256 quarantine) wired into `Sleeve1PaperTrader`, `/api/alpha/control/evolve`, and Quadrant 6 UI. | `genome_evolver.py`, `alpha_runtime_worker.py`, `alpha_blueprint.py`, `test_alpha_shadow_audit.py` |
| **2026-12-24** | **5-Pillar `/reassess-alphabrain`, Brain B V3, Blind-Haircut & 18D Meta-Labeler:** Upgraded Brain B to `V3` Hierarchical Archetype × Regime Isolation (`by_archetype_side`, `by_archetype_regime_side`), added Blind Constant Haircut & `Epoch v2` filtering to Shadow Audit, instrumented `PURE_KRONOS_AI*` / `BOT-11` / `BOT-12` / `Sleeve 1` for `Epoch v2`, fixed Sleeve 1 MTM entry-fee / open-cost / `opened_at_utc` accounting & Arena manifest eviction, ran 2y Sleeve 1 stress study (`BASELINE +81.40%, Calmar 3.50` confirmed over naive beta caps/trims), and shipped `AlphaFleetMetaLabeler` + `/reassess-alphabrain` skill. | `sovereign_learner.py`, `shadow_audit.py`, `fleet_meta_labeler.py`, `sleeve1_paper_engine.py`, `alpha_arena.py`, `bot_runner.py`, `reassess_alphabrain.py`, `stress_test_sleeve1_risk.py`, `SKILL.md` |
| **2026-12-25** | **Automated Clinical Diagnoses & V3 Memory Backfill:** Added `_build_diagnoses(...)` (`Symptom → Root Cause → Risk Impact → Prescription`) to `/reassess-alphabrain` and backfilled `data/alpha_sovereign_memory.json` V3 archetype buckets from the 404 settled trades (`TREND|SHORT 0.9243x`, `MEAN_REVERSION|SHORT 0.2717x`). | `reassess_alphabrain.py`, `SKILL.md`, `test_alpha_reassessment_upgrade.py` |
| **2027-01-01** | **4-Phase BOT-13 Profit Polish (`M1`–`M5`):** Stratified Matched-Bot Parity + Intrinsic Friction Floor (`50.17% → 98.40%`, unlocking Governor `PROMOTE`), Brain B 90%-UCB & Chronic-Bleeder Hard Veto (`0.0000`), Genome Evolver persisted 6h cooldown + deflated Calmar hurdle + portfolio-equity Canary accounting, Sleeve 1 post-loss whipsaw cooldown + blow-off guard + WAL lifetime DD continuity, and Side-Aligned 23D Meta-Labeler with fail-closed `QUARANTINED_NO_OOS_EDGE`. | `realistic_paper_broker.py`, `sovereign_learner.py`, `genome_evolver.py`, `sleeve1_paper_engine.py`, `fleet_meta_labeler.py`, `reassess_alphabrain.py`, `test_alpha_profit_polish.py` |

---

## 5. Institutional Reassessment Protocol (`/reassess-alphabrain`)

ALPHA is audited strictly on **two decoupled scorecards** so fast-converging Governor Alpha is never blocked by slow multi-week trend sleeves (and vice versa):

- **Scorecard A — Governor Alpha (Capital Priority #1):** Brain B (`V3`) + Track A Forward Shadow Audit (`Epoch v2`) + Live-vs-Paper Parity.
  - **Canary Gate:** `>= 40` forward OOS trades across `>= 3` distinct bots (clean epoch), **beats Blind Constant Haircut** (`selectivity_delta_vs_haircut_usd > 0`), Parity `>= 85%` with `optimism_bias <= 0%`.
- **Scorecard B — Standalone Sleeves & Brain A:** Sleeve 1 (`BOT-13`) + Dynamic Genome Evolver + 18D Fleet Meta-Labeler.
  - **Sleeve 1 Gate:** `>= 25` closed trades across `>= 2` regimes, Paper MaxDD `<= 12%`, net positive after full friction/funding. **Hard Kill-Switch:** `15%` MTM DD.
  - **18D Meta-Labeler Gate:** `>= 150` real 18D episodes, `OOS BSS > 0`, `OOS ROC-AUC >= 0.55`, and beats Blind Constant Haircut.
- **Anti-Knee-Jerk Rule:** Never modify Sleeve 1 exits reactively during a normal drawdown without running `scripts/stress_test_sleeve1_risk.py` across the full 2-year 1h dataset first.

---

## 6. Verification Commands

```bash
python -m pytest tests/test_smoke.py tests/test_alpha_profit_polish.py tests/test_alpha_reassessment_upgrade.py tests/test_alpha_shadow_audit.py tests/test_alpha_agent.py -q
python scripts/reassess_alphabrain.py --epoch v2
python scripts/alpha_shadow_audit.py
python scripts/stress_test_sleeve1_risk.py
```
