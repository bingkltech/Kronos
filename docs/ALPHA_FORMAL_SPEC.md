# BOT-13 (`ALPHA-BRAIN`) — 1-Page Formal Specification Card (Option B)

> **Mission:** Dual-Engine **Universal Eye + All-Bots-Combined Pro Trader**. Absorbs every win and loss across all Kronos bots (`BOT-01..12`), sizes the fleet, and trades its own capital by synthesizing multi-archetype fleet posteriors + 4h cross-bot contagion defense under strict PC-only paper execution (`KRONOS_INSTANCE_TAG=PC`).

---

## 1. 5-Ring AST-Enforced Architecture (`src/quant/alpha/contracts.py`)

| Ring | Role | Modules (`src/quant/alpha/`) | Allowed Alpha Imports |
|---|---|---|---|
| **Ring 0** | `CORE_PHYSICS` | `schemas`, `contracts`, `candle_loader`, `safety_wrapper`, `realistic_paper_broker`, `alpha_replay_buffer` | `{0}` |
| **Ring 1** | `GOVERNOR` (Universal Eye) | `sovereign_learner`, `fleet_meta_labeler`, `experience_recorder`, `shadow_audit`, `fleet_knowledge_loader` | `{0, 1}` |
| **Ring 2** | `PRO_TRADER` (All-Bots-Combined) | `fleet_consensus`, `genome_evolver`, `sleeve1_paper_engine` | `{0, 1, 2}` *(0 Legacy!)* |
| **Ring 3** | `LEGACY_ARCHIVE` (Quarantined) | `policy_value_net`, `self_play_gym`, `alpha_arena`, `meta_labeler`, `alpha_ai_router` | `{0, 1, 3}` |
| **Ring 4** | `ORCHESTRATOR` | `alpha_runtime_worker`, `__init__` | `{0, 1, 2, 3, 4}` |

- **Live Air-Gap Law:** Zero live exchange order-submission imports/calls anywhere in `src/quant/alpha/`.

---

## 2. All-Bots-Combined Allocation Equation (`fleet_consensus.py`)

For candidate `(symbol, side, eval_ts_ms, macro_regime)` and active genome weights $(w_{\text{TREND}}, w_{\text{MR}}, w_{\text{OF}})$:

$$m_{\text{final}} = \operatorname{clamp}_{[0.0000,\, 1.3500]}\!\Bigl(\operatorname{quantize}_{0.0001}\bigl(m_{\text{style}} \times M_{\text{synergy}} \times M_{\text{contagion}}\bigr)\Bigr)$$

1. **Multi-Archetype Style Fusion ($m_{\text{style}}$):** Weighted average of `AlphaSovereignLearner` posteriors for `TREND` (`Donchian+TSMom`), `MEAN_REVERSION` (`Pullback`), and `ORDERFLOW` (`VolSqueeze`). Equals exact `TREND` baseline when pure Donchian (zero double-counting).
2. **Cross-Pod Synergy ($M_{\text{synergy}} \in \{0.85, 1.00, 1.05, 1.10\}$):** Evaluates orthogonal agreement across all 4 fleet families (`TREND`, `MEAN_REVERSION`, `ORDERFLOW`, `AI_FORECAST`).
3. **Causal 4h Contagion Shield ($M_{\text{contagion}} \in \{0.00, 0.50, 1.00, 1.08\}$):** Scans external sibling bots (`0 < exit_ts_ms <= eval_ts_ms`, trailing 4h, exact `Decimal` `net_return_pct`):
   - $\ge 3$ distinct losing bots & $0$ winners $\implies$ **`0.0000` (`VETO_FLEET_CONTAGION_3BOTS`)**
   - $2$ distinct losing bots & $0$ winners $\implies$ **`0.5000` (`THROTTLE_FLEET_CONTAGION_2BOTS`)**
   - $\ge 2$ distinct winning bots & $0$ losers $\implies$ **`1.0800` (`BOOST_FLEET_CONFLUENCE_2BOTS`)**

---

## 3. The 4-Gate "Lean-for-Quant" Proof Kernel

Every change to `src/quant/alpha/` must pass **all 4 mechanical gates**:

1. **Gate 1 — AST Ring DAG & Air-Gap:** Every module registered; zero forbidden cross-ring imports; zero live-order calls.
2. **Gate 2 — Design-by-Contract:** Exact `Decimal` Q4 in `[0.0000, 1.3500]`; cold-start `N=0 -> 1.0000`; uncertified ML `-> 1.0000`.
3. **Gate 3 — Universal Quantifier ($\forall$) Fuzz Proofs (100 trials each):**
   - **Axiom 1 (Causality):** Mutating future trades (`exit_ts_ms > eval_ts_ms`) to `+/-1000%` changes output by `0.0000`.
   - **Axiom 2 (Conservation):** `realized_equity - initial_equity == sum(closed.net_pnl_usd)` & MTM matches open net PnL to `Decimal("0.00")`.
   - **Axiom 3 (Dominance & Contagion):** Dominating return stream satisfies $m_A \ge m_B$; 3-bot 4h contagion forces `0.0000`.
   - **Axiom 4 (Scale Invariance):** Scaling `notional_usd` by `10x..500x` with same `net_return_pct` changes output by `0.0000`.
4. **Gate 4 — Placebo Permutation Kernel (300 shuffles):** Unbiased null selectivity + live Epoch `v2` permutation $p$-value.

```bash
python scripts/prove_alpha_axioms.py
python -m pytest tests/test_smoke.py tests/test_alpha_formal_axioms.py tests/test_alpha_profit_polish.py tests/test_alpha_reassessment_upgrade.py -q
```
