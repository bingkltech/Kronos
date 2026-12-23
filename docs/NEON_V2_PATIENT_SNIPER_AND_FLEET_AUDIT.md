# NEON v2.0 ("Patient Sniper, Zero Revenge") & Fleet Realism Audit

> **Status:** Production Paper Mode (Local PC `KRONOS_INSTANCE_TAG=PC` · AWS EC2 `kronos-headless.service` **STOPPED & DISABLED**)  
> **Date:** 2026-12-19  
> **Accounting Standard:** Strict Zero-Float (`decimal.Decimal`) · Zero Lookahead · Real Slippage & Fees  
> **Verification:** `test_neon_strategy.py`, `test_one_model_fvg.py`, `test_one_model_fvg_fixes.py`, `test_bot12_orderflow.py`, `test_pure_kronos_ai_bot.py`, `test_alpha_agent.py`, `test_kronos_apha_loop.py`, `test_quant_flaw_auditor.py`, `test_smoke.py` — **all passing**

---

## 1. Fleet-Wide Empirical Audit (Deduplicated, Uncompounded, Cost-Adjusted)

Prior to this audit, `data/unified_trade_ledger.db` contained **40,977 rows** (including **39,248 exact duplicates** and **246 unique / 20,786 raw compounding-explosion rows** exceeding `$1M` from historical re-replay). Backups were archived to `data/archive/`, and the ledger was cleansed to **1,729 clean unique rows**.

| Bot / Strategy | Unique `N` | Win Rate | Avg Net EV / Trade | Profit Factor | APHA v2 Policy |
|---|---:|---:|---:|---:|---|
| **`BOT-11` `ENTRY_PATH_B_4H_CHAIN`** | `99` | `38.4%` | **`+86.7 bps`** (`+10.69%` W / `-5.09%` L) | **`1.27`** | **`CHAMPION_BOOST_125PCT` (`1.25×`)** |
| **`BOT-12` `FAILED_BUYER_SHORT`** | `87` | `29.9%` | `+3.5 bps` (after 14 bps RT) | `1.06` | **`PROBATION_50PCT` (`0.50×`)** |
| **`BOT-10` `KRONOS-AI 5m`** | `41` (`86` state) | `41.5%` (`29.1%`) | `-0.5 bps` (`-$6.83` state) | `0.97` (`0.41`) | **`THROTTLE_DEFENSIVE_25PCT` (`0.25×`)** |
| **`BOT-09` `KRONOS-AI 15m`** | `17` (`28` state) | `23.5%` (`28.6%`) | `-24.4 bps` (fees = 137.9% of gross) | `0.37` (`0.91`) | **`THROTTLE_DEFENSIVE_25PCT` (`0.25×`)** |
| **`BOT-12` `HVN_ABSORPTION_LONG`** | `962` | `28.1%` | `-5.0 bps` | `0.91` | **`HARD_VETO_PROVEN_LOSER` (`0.00×`)** |
| **`BOT-11` `ENTRY_PATH_A_DAILY`** | `336` | `38.4%` | `-57.6 bps` | `0.83` | **`HARD_VETO_PROVEN_LOSER` (`0.00×`)** |

---

## 2. Realism & Wiring Fixes Deployed

1. **Ledger Integrity & Zero Fake History (`BOT-11` & `BOT-12`):**
   - Added deterministic SHA-256 `trade_id`s in `bots/one_model/one_model_worker.py` and `bots/orderflow_trap/orderflow_worker.py`.
   - Stripped currently forming unclosed candles (`iloc[:-1]`) and added persistent closed-bar watermarks (`logs/one_model_last_seen.json`, `logs/bot12_last_seen.json`) so restarts/Darwin rotations never replay months of history as live paper PnL.
   - Enabled **BOT-11 production guardrails** by default (`strict_video_mode=False`, `max_sl_pct=0.08`, `enable_erl_cap=True`, `enable_pending_expiry=True`, `max_pending_bars=12`, `fee_adjusted_rr=True`).
2. **Real Fees, Slippage & Leverage Caps:**
   - `bots/one_model/risk_sizer.py`: deducted real exit/stop slippage from `net_pnl`.
   - `bots/orderflow_trap/orderflow_fsm.py`: enforced `max_leverage=5.0` / `max_notional_usd=50000`, Binance taker fees (`5 bps/side`) + 2-sided slippage on market brackets, and per-mode APHA gating.
3. **Pure Kronos-AI (`src/quant/kronos_ai_bot/bot_runner.py`):**
   - Fixed guaranteed-loss `BREAKEVEN_SL` (`+6 bps` → full RT cost buffer `+13 bps`) with dynamic tick precision for sub-cent pairs.
   - Fixed silent `TypeError` kwargs mismatch on `AlphaExperienceRecorder.capture_entry_state()` and `seal_closed_trade()`.
4. **Darwin Telemetry Initialization (`src/quant/darwin/live_arena_daemon.py`):**
   - Fixed misplaced `def set_alpha_attached` inside `__init__()` that had prevented `_ema_l1_notional`, `_price_history`, and WS metrics from initializing.
5. **Alpha Brain & APHA Feedback Loop:**
   - Added read-only deduplicated `unified_trade_ledger.db` hydration in `src/quant/alpha/alpha_runtime_worker.py` (**1,551 trades** hydrated live on startup, `errors: 0`).
   - Added `scripts/bootstrap_apha_and_cleanse.py` (`--apha-only` for daily re-synthesis) writing `data/apha_knowledge_state.json` atomically (`EARN_YOUR_CAPITAL_APHA_V2`).

---

## 3. NEON v2.0 — "Patient Sniper, Zero Revenge"

Forensic audit of **221 exchange-settled real-money NEON Macro trades** (`data/live_audit_summary.json`) identified the exact behavioral & exit-geometry leaks:

| Dimension | Bleed Pattern (v1.0 / Sabotaged Config) | Winning DNA (v2.0 Fix) |
|---|---|---|
| **Holding Time** | `< 1h` holds (`N=113`): **`-$15.44`** (`avgW = +$0.31`, choked by `+0.85R` BE) | `3h–6h` holds (`N=25`): **`76.0% WR`, `+$11.29`** → `be_lock_r_multiple: 1.25`, `trail_start_r_multiple: 1.65`, `trail_atr_multiplier: 1.5`, `tp_r_multiple: 2.5`, `max_hold_hours: 18` |
| **Revenge Re-Entry** | `< 90m` after loss (`N=61`): **`-$8.56`** | `≥ 90m` cooled (`N=160`): **`+$11.63`** → `sl_cooldown_minutes: 120` + **2 consecutive losses = 24h lockout** |
| **UTC Session Hours** | Old filter included bleed hours `{8, 17, 18}` (`-$6.45`) and excluded `{1, 2, 13}` (`+$8.18`) | Empirical `NEON_ALPHA_UTC_HOURS = {1, 2, 3, 4, 9, 10, 11, 12, 13, 16, 19, 20, 21}` (blocks `14:00 UTC` NY open: `-$4.40`) |
| **Live Config Drift** | `data/neon_config.json` had `session_gate_enabled: false`, `allow_quarantined_symbols: true`, `min_adx_14: 14.0`, `risk: 2.5%` | Restored v2.0 defaults (`session_gate: true`, `quarantine: false`, `min_adx_14: 20.0`, `risk: 1.5%`, `max_concurrent: 3`) |
| **Conviction Gate** | No escalating streak lockout or real RT cost ratio check | Added `evaluate_neon_v2_conviction()` (strict `Decimal`): escalating cooldown, `≤ 12%` RT cost-to-TP gate, and counter-trend `0.35×` scout sizing (`ADX ≥ 24`) |
| **Backtest Realism** | Same-bar ratchet lookahead & zero exit slippage | Evaluates existing SL/TP **before** arming bar `i+1` trail; deducts `2 bps` exit slippage on non-maker/stop exits |

### Historical Forensic Filter Progression (`compute_live_forensic_audit`)
- `baseline`: `N=293`, `50.9% WR`, `+$3.80`, `PF=1.06`
- `step_core`: `N=52`, `61.5% WR`, `+$4.82`, `PF=1.43`
- `neon_gated`: `N=29`, **`65.5% WR`**, **`+$7.06`**, **`PF=2.70`**
- `neon_anti_noise`: `N=21`, **`76.2% WR`**, **`+$8.86`**, **`PF=7.95`**

### Promotion Gate to Live AWS
No strategy may re-enable AWS EC2 live execution until it achieves **`N ≥ 50` post-fix `v2` realistic paper trades**, **`PF ≥ 1.25`**, and **`MaxDD < 10%`**.

### Operational Commands
```bash
# Refresh APHA empirical policy weights without modifying backups
python scripts/bootstrap_apha_and_cleanse.py --apha-only

# Run NEON v2.0 & core sanity verification
python -m pytest tests/test_neon_strategy.py tests/test_one_model_fvg.py tests/test_smoke.py -q
```
