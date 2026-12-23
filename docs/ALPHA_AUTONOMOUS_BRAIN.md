# Kronos Autonomous Agent "ALPHA" (`BOT-13 ALPHA-BRAIN`) — Sovereign Meta-Allocator, Sleeve 1 Paper Engine & `#alpha-brain` Dashboard

> **One True Goal:** Become a **real, net-of-friction, profitable winning trader** (maximizing Out-of-Sample Net Compounded Profit per unit of Max Drawdown — **OOS Net Calmar**).  
> **Live NEON Air-Gap & PC-Only Compute (Lesson #23 & AGENTS.md #8):** Live **NEON** execution on AWS EC2 remains 100% air-gapped and untouched. All ALPHA learning, R&D, and paper trading execute strictly on PC (`KRONOS_INSTANCE_TAG=PC`).

---

## 1. Current Architecture (2026-12-22 Pivot)

ALPHA pivoted from a deadlocked 5-action 1h MLP self-play loop (which collapsed to 100% `HOLD` against `0.22%` roundtrip friction) into a **Regime-Conditioned Meta-Allocator + Low-Turnover Trend Paper Engine**:

| Layer | Module (`src/quant/alpha/`) | Role |
|---|---|---|
| **Primary Brain (Meta-Allocator)** | `sovereign_learner.py` (`AlphaSovereignLearner`, `BAYESIAN_REGIME_META_ALLOCATOR_V2`) | Online Empirical-Bayes shrunk risk multipliers `[0.00, 1.35]` across `(bot\|strategy, bot\|symbol, symbol, regime\|side, utc_hour)` with causal BTC 20d SMA macro regime (`BULL` / `BEAR` / `NEUTRAL` via `compute_btc_macro_regime` & `build_btc_regime_lookup`). Persists atomically to `data/alpha_sovereign_memory.json`. |
| **Dynamic Self-Rewriting Genome** | `genome_evolver.py` (`DynamicAlphaEvolver`, `AlphaStrategyGenome`) | Composable 4-primitive strategy genome (`Donchian`, `TSMom`, `Pullback`, `VolSqueeze`) + regime policy + ATR stop/ratchet genes. Evolves via 2-fold Purged Walk-Forward OOS at `1.25x` stressed friction (`27.5 bps` RT + funding) on `data/alpha_history_2y/`, graduating winning Challengers gradually (`25% -> 50% -> 100%` Canary blend) with instant `-3.0%` rollback + SHA-256 quarantine. Persists to `data/alpha_dynamic_genome.json`. |
| **24/7 Realistic Paper Trader** | `sleeve1_paper_engine.py` (`Sleeve1PaperTrader`) | Executes live blended signals from `DynamicAlphaEvolver` (`(1 - α) * Champion + α * Canary`), scaled by `AlphaSovereignLearner`. Enforces `v3_sleeve1_l2_funding` realism: VIP0 `5 bps` taker fee/side, dynamic Almgren-Chriss + volatility slippage (`>= 6 bps` entry / `>= 9 bps` stop flush), worst-case intrabar stop gap-through, and **real bidirectional 8h Binance funding** (`data/shared_binance_funding.json`). Dual-writes closed trades to `data/unified_trade_ledger.db` & `data/unified_trades_ledger.jsonl`. |
| **Dual-Track Shadow Auditor** | `shadow_audit.py` + `scripts/alpha_shadow_audit.py` | **Track A (`RECORDED_FORWARD`):** Promotion gate (`N >= 30`) over bots logging pre-trade `alpha_shadow_multiplier` (`BOT-11`, `BOT-12`, `Sleeve 1`). **Track B / B-EQ (`WALK_FORWARD_REPLAY`):** Causal zero-lookahead replay with fixed `$100/trade` equal-notional return scoring and `dollar_sizing_mirage_warning`. |
| **Meta-Labeler R&D** | `meta_labeler.py` (`MetaLabelNet`) | Purged chronological Donchian `20d -> 7d` secondary classifier/regressor on 2-year Binance 1h history (`data/alpha_history_2y/`, 7-day purge gap, pure `Decimal` OOS scoring). |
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
├── shadow_audit.py            # Track A (Forward Gate) + Track B/B-EQ ($100 equal-notional replay)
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

## 4. Recent Alpha Patches & Upgrades (2026-12-22 → 2026-12-23)

| Date | Upgrade / Patch | Key Files |
|---|---|---|
| **2026-12-22** | **Alpha Brain Pivot:** Paused deadlocked 1h MLP loop (`ALPHA_ENABLE_NEURAL_ARENA_LOOP=0`), upgraded `AlphaSovereignLearner` to regime-conditioned `BAYESIAN_REGIME_META_ALLOCATOR_V2` (`by_regime_side`), fixed `north_star` Edge Δ and `_policy_fold_eval` fallback, added Track B-EQ (`$100/trade`) equal-notional shadow audit & `meta_labeler.py` 2y R&D. | `sovereign_learner.py`, `shadow_audit.py`, `alpha_runtime_worker.py`, `meta_labeler.py` |
| **2026-12-22** | **Alpha-Only Trade Table & Fleet Realism:** Added Quadrant 8 Alpha-Only Paper Trade Ledger on `/alpha-brain`, upgraded `Sleeve1PaperTrader` to `v3_sleeve1_l2_funding` (bidirectional 8h Binance funding + dynamic Almgren-Chriss slippage + worst-case stop gap-through), added 8h funding to `BOT-11` & `BOT-12`, and integrated `BOT-13 ALPHA-BRAIN` (6 workers) into the 13-bot Swarm Deck. | `sleeve1_paper_engine.py`, `execution_realism.py`, `alpha_brain.html`, `swarm_deck.js`, `bot_catalog.json` |
| **2026-12-22** | **Standalone Auto-Run & Auto-Update:** Upgraded `standalone_daemon.py` with code-patch watcher + `py_compile` guard and installed Windows Startup autorun launcher. | `standalone_daemon.py`, `start_kronos_standalone.bat`, `install_kronos_autorun.bat` |
| **2026-12-23** | **Dynamic Self-Rewriting Genome Engine:** Formulated and shipped `DynamicAlphaEvolver` (4-primitive composable genome, 2-fold Purged OOS at `1.25x` stressed friction, gradual `25% -> 50% -> 100%` Canary promotion, `-3.0%` rollback + SHA-256 quarantine) wired into `Sleeve1PaperTrader`, `/api/alpha/control/evolve`, and Quadrant 6 UI. | `genome_evolver.py`, `alpha_runtime_worker.py`, `alpha_blueprint.py`, `test_alpha_shadow_audit.py` |

---

## 5. Verification Commands

```bash
python -m pytest tests/test_smoke.py tests/test_alpha_shadow_audit.py tests/test_alpha_agent.py -q
python scripts/alpha_shadow_audit.py
```
