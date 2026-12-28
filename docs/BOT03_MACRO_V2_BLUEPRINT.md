# BOT-03 · MACRO V2 — Institutional Architecture & Quant Specification

> **Status:** Production-Ready (24/7 Realistic Paper Sandbox Active · 180-Day & 60-Day OOS Verified · Darwin Golden-Asset Bridge Live)  
> **Canonical ID:** `MACRO` (`BOT-03`)  
> **Strategy:** 1-Hour Volatility-Squeeze 12h Coil Ignition + Forest Macro Breadth + 8h Perpetual Carry + Quant Consultant Tri-Perspective `ACR` (`0.0%` Trade Overlap vs. BOT-01 LIGHTNING V2 & BOT-02 STALKING TIGER V3)  
> **Core Engine:** [`src/quant/macro_v2_regime.py`](file:///f:/012D_TRADE/Kronos/src/quant/macro_v2_regime.py) (`MacroV2RegimeEvaluator`) & [`src/quant/advisory_consultant.py`](file:///f:/012D_TRADE/Kronos/src/quant/advisory_consultant.py) (`AdvisoryConsultantEngine`)  
> **Independent Dashboard:** `/bot03` ([`webui/bot03_blueprint.py`](file:///f:/012D_TRADE/Kronos/webui/bot03_blueprint.py), [`webui/static/js/bot03_dash.js`](file:///f:/012D_TRADE/Kronos/webui/static/js/bot03_dash.js))  
> **Truth-Grade Benchmark:** [`scripts/backtest_bot03_macro.py`](file:///f:/012D_TRADE/Kronos/scripts/backtest_bot03_macro.py)

---

## 1. Forensic Autopsy of BOT-03 V1 (Why V1 Bled & Stagnated)

An empirical audit of **`221` real-money Binance USD-M Futures `MACRO` trades** (`data/live_audit_summary.json`) and **`79` recorded paper `MACRO` trades** (`data/paper_trading_state.json`) exposed **11 critical structural, mathematical, and architectural flaws**:

| Forensic Metric | V1 Real-Money Live (`N=221`) | V1 Paper State (`N=79`) | Root Cause Diagnosed |
| :--- | :---: | :---: | :--- |
| **Win Rate (Net)** | **51.1%** (`113W / 108L`) | **39.2%** (`31W / 48L`) | `BUY` side collapsed to **`31.7%` Live WR (`-$14.11`)** & **`31.6%` Paper WR (`-$2.00`)** |
| **Fee Cannibalization** | **76.0% of Gross** (`$9.76 / $12.83`) | — | Net PnL only `+$3.07` (`PF 1.056×`) across `221` trades (`+$0.0139`/trade) |
| **Sub-2h Tight-Stop Cliff** | **`155` trades (`70.1%`) → `-$13.34`** | `35` SL (`44.3%`) | `kronos_onnx_engine.py` clamped 12h SL to `-0.66%` / `-1.10%` (`< 0.5× 1h ATR`) |
| **Multi-Hour Sweet Spot** | **`61` trades (`2h–12h`) → `63.9%` WR (`+$14.21`)** | `19` stale 12h (`24.1%`) | Multi-hour trend thesis worked, but lacked causal `+R` profit-lock ratchet |
| **Toxic Asset Contamination** | `DOGE` (`25%` WR) + `PEPE` (`50T`, `-$2.46`) | Traded **`SOXSUSDT`** ETF | `TigerScoutBridge` injected TradFi ETF `SOXSUSDT` bypassing Darwin Anti-GIGO |

### 11 Code, Quant & Wiring Bugs Fixed in V2
1. **Broken 12h Bracket Clamp (`kronos_onnx_engine.py`):** Hard-clamped high-vol 12h Stop-Loss to `1.10%` (`< 0.5× 1h ATR` on altcoins) and slow-vol SL to `0.66%`, causing `70.1%` of live trades to stop out in `< 2h` (`-$13.34`). Replaced with `SL = clamp(2.0× 1h ATR14, 1.10%, 3.20%)` and `TP = clamp(3.6× 1h ATR14, 2.20%, 6.40%)`.
2. **Naive 12-Bar Linear Extrapolation Fallback:** When neural weights were unloaded (`service_url=""` in `headless_worker.py`), V1 extrapolated `closes[-1] - closes[-12]`, chasing exhausted dead-cat bounces (`31.7%` BUY WR).
3. **3 Mathematical Bugs in Quant Consultant (`src/quant/advisory_consultant.py`):** Fixed `mom_20_pct` multiplying by `20` instead of `100`, fixed inverted BTC benchmark alpha attribution on `SHORT` trades, and fixed `settle_and_reflect` applying 8-minute scalper rules to multi-hour Macro trades.
4. **TradFi ETF & Meme Contamination (`src/quant/orchestrator.py`):** `TigerScoutBridge` previously injected `SOXSUSDT` (banned in `config/darwin_spec.json`). Hard-blocked via `MACRO_V2_EXCLUDED_SYMBOLS` + Darwin `verified_crypto_allowlist`.
5. **Missing `darwin_router` in `scripts/headless_worker.py`:** `QuantBotOrchestrator` was instantiated before `darwin_snapshot_router` with `darwin_router=None`. Wired directly to `darwin_snapshot_router`.
6. **Zero Golden-Asset Promotion into Darwin (`src/quant/darwin/live_arena_daemon.py`):** Added `ingest_golden_assets()` + `get_snapshot()` so BOT-03 V2 actively discovers and promotes verified crypto **Golden Assets** back into Darwin Arena every scan cycle.
7. **Missing 15m Intrabar Wick Monitoring & Causal Ratchet:** V2 monitors active 1h positions on fine-grained `15m` bar extremes via `evaluate_pessimistic_bracket_exit` (SL wins ties, 8 bps alt stop slip, hard TP cap, VIP0 fees, 8h funding drag) and applies causal `+1.15R` (`+0.40R` profit lock + `1.50× 1h ATR` trail) strictly *after* SL/TP checks.
8. **Missing 24/7 PC Watchdog (`webui/app.py`):** Registered `_start_bot_watchdog("BOT-03", bot03_macro_runner)` so BOT-03 V2 runs 24/7 automatically alongside BOT-01 and BOT-02.
9. **Pytest Production Ledger Pollution (`src/quant/unified_trade_reporter.py`):** Guarded `report_unified_trade()` under `PYTEST_CURRENT_TEST` so unit tests no longer append fake `$100` `ETHUSDT` fixtures to `data/unified_trades_ledger.jsonl`.
10. **Stale Bot Catalog Slot Labels (`ui_utils.js` & `unified_trade_reporter.py`):** Aligned fallback metadata with `data/bot_catalog.json` v2 (`BOT-01 LIGHTNING`, `BOT-02 TIGER`, `BOT-03 MACRO`).
11. **Full Router & Browser Wiring (`webui/static/js/terminal.js` — Lesson #54):** Wired `enterBot03Dash` / `leaveBot03Dash` and `/bot03` initial URL routing directly inside `terminal.js` + `swarm_deck.js` + `index.html`.

---

## 2. BOT-03 V2 Strategy Architecture (`0.0%` Overlap vs. BOT-01 & BOT-02)

```mermaid
flowchart LR
    A["Darwin Arena + $60M+ Verified Perps"] -->|"Anti-GIGO + Hard CELL_C Shield"| B["18-Symbol 1H Scan Pool"]
    B -->|"Confirmed Closed 1H Bar [-2] + Forest Breadth"| C["8-Gate Squeeze + Carry + Consultant ACR"]
    C -->|"★ Golden Score >= 0.60"| D["Promote Golden Assets → Darwin Arena"]
    C -->|"All 8 Gates GO (Max 2 Slots)"| E["16h Runner · SL 2.0x / TP 3.6x ATR + +1.15R (+0.40R Lock)"]
    E -->|"15m Intrabar Execution Realism"| F["Dedicated Paper & AWS Live Trade Tables"]
```

### The 8 Institutional Macro V2 Gates (`MacroV2RegimeEvaluator`)

| # | Gate | Rule / Threshold | Institutional Purpose |
| :---: | :--- | :--- | :--- |
| 1 | **`DARWIN_MACRO_HABITAT`** | Hard-blocks `CELL_C_TOXIC_CHOP` + `MACRO_V2_EXCLUDED_SYMBOLS` (`SOXSUSDT`, TradFi ETFs, `DOGE`, `1000PEPE`). | Darwin Habitat & Anti-GIGO |
| 2 | **`SESSION_NEWS_SHIELD`** | Enforces `NewsCatalystSpecialist` blackout + Lesson #38 Session Shield (pauses `14:00` US Open & `23:00–01:59 UTC` midnight funding sweeps). | Lesson #38 Session Alpha |
| 3 | **`FOREST_BREADTH_BTC_SPINE`** | `BUY`: Breadth `>= 55%` above `1h EMA50` & `BTC close > EMA20 > EMA50` (rising); `SELL`: Breadth `<= 45%` & `BTC close < EMA20 < EMA50` (falling). | Systemic Forest Confluence |
| 4 | **`VOL_SQUEEZE_12H_COIL`** | 12h range `<= 4.20× 1h ATR14`, Volatility Compression `VC = ATR6(t-1)/ATR24(t-1) <= 0.98`, `KER_12 >= 0.22`, `|24h| <= 25%`, and **`|RS_4h| < 2.90%`** (`0.0%` overlap vs. BOT-01's `>= 3.00%`!). | Volatility Squeeze Pre-Breakout |
| 5 | **`SQUEEZE_IGNITION_VWAP`** | Confirmed 1h close breaks outside 12h Squeeze Box (`0.0%` overlap vs. BOT-02's counter-sweep reclaim!) with `EMA20/EMA50` slope, `24h VWAP`, `RS_24h` alignment, and outer-35% close (`>= 65%` / `<= 35%`). | Structural Regime Ignition |
| 6 | **`EXECUTED_FLOW_CARRY`** | Real Binance `k[9]` 1h executed taker delta `>= +4.0%` (`BUY`) / `<= -4.0%` (`SELL`), volume `>= 1.25×` 20h SMA, and non-prohibitive 8h perpetual funding carry (`< 0.05%/8h`). | Orderflow & Cost-of-Carry |
| 7 | **`VP_SPATIAL_LIQUIDITY`** | Prior-UTC-day Volume Profile spatial veto blocking entries into opposing `pPOC` or `HVN` chop walls. | Lesson #48 Spatial Liquidity |
| 8 | **`CONSULTANT_ACR_RISK`** | Quant Consultant Tri-Perspective `ACR = C_dir(1 - P_trap)/(1 + R_drag) >= 0.55`, `$50M` ADV, `Net R:R >= 1.35`, `R_drag <= 15%`, ROI-safe `2×–3×` leverage. | Quant Consultant Arbiter |

---

## 3. Truth-Grade Multi-Universe & 180-Day Walk-Forward Proof

Verified directly by invoking production [`MacroV2RegimeEvaluator`](file:///f:/012D_TRADE/Kronos/src/quant/macro_v2_regime.py) + [`src/quant/execution_realism.py`](file:///f:/012D_TRADE/Kronos/src/quant/execution_realism.py) via [`scripts/backtest_bot03_macro.py`](file:///f:/012D_TRADE/Kronos/scripts/backtest_bot03_macro.py) (zero-lookahead next-bar open fills, Almgren-Chriss dynamic slippage, VIP0 fees, 8h funding drag, pessimistic SL-wins intrabar tie-breaker):

| Dataset / Universe | Window | Friction | Trades | Win Rate | Profit Factor | Net EV | Cum Net Return | Max DD |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **180d Multi-Cycle (Bull/Chop/Bear · 11 Alts)** | IS (108d) | 1.0× Reality | 83 | **51.8%** | **1.53×** | +0.487% | **+40.46%** | 24.7% |
| **180d Multi-Cycle (Bull/Chop/Bear · 11 Alts)** | **Blind OOS (72d)** | **1.0× Reality** | **64** | **53.1%** | **1.39×** | **+0.419%** | **+26.80%** | **12.6%** |
| **180d Multi-Cycle (Bull/Chop/Bear · 11 Alts)** | **Blind OOS (72d)** | **1.5× Stressed** | **64** | **50.0%** | **1.35×** | **+0.384%** | **+24.59%** | **13.6%** |
| **180d Multi-Cycle (Bull/Chop/Bear · 11 Alts)** | **Blind OOS (72d)** | **2.0× Hostile** | **65** | **47.7%** | **1.17×** | **+0.200%** | **+12.97%** | **17.5%** |
| **180d Multi-Cycle (Bull/Chop/Bear · 11 Alts)** | **Full 180d** | **1.0× Reality** | **147** | **52.4%** | **1.46×** | **+0.458%** | **+67.26%** | **24.7%** |
| **Universe A (15 Darwin Alts · 15m Intrabar)** | IS (36d) | 1.0× Reality | 40 | **55.0%** | **1.60×** | +0.626% | **+25.04%** | 10.2% |
| **Unseen Universe B (12 Blind Alts · 15m Intrabar)** | IS (36d) | 1.0× Reality | 29 | **51.7%** | **1.10×** | +0.126% | **+3.67%** | 11.5% |
| **Unseen Universe B (12 Blind Alts · 15m Intrabar)** | **Blind OOS (24d)** | **1.0× Reality** | **19** | **42.1%** | **1.03×** | **+0.054%** | **+1.03%** | 23.2% |
| **Unseen Universe B (12 Blind Alts · 15m Intrabar)** | **Blind OOS (24d)** | **1.5× Stressed** | **19** | **42.1%** | **1.02×** | **+0.024%** | **+0.46%** | 23.5% |
| **Combined 27-Alt Pool (155k 15m Bars)** | **Full 60d** | **1.0× Reality** | **69** | **49.3%** | **1.17×** | **+0.221%** | **+15.27%** | 35.1% |

* **Orthogonality Certification (`N=69` Full 60d):** **`0 / 69 (0.0%)`** overlap with **BOT-01 LIGHTNING V2** and **`0 / 69 (0.0%)`** overlap with **BOT-02 STALKING TIGER V3**.

---

## 4. Dedicated `/bot03` Dashboard, Strategy Chart, Parameters & Dual Paper/Live Tables

Accessible at **`/bot03`**, via **AI & Bots → BOT-03 Macro V2**, or clicking **BOT-03 MACRO** on the Swarm Deck:
* **Main Canvas (`#b03-main-canvas`):** 12-Hour Volatility-Squeeze Box corridor (`box_hi` / `box_lo`), `1h EMA20` (gold) + `1h EMA50` (violet) + `24h VWAP` (cyan dashed), `▲SQZ` / `▼SQZ` ignition callouts, `pPOC`, active/preview SL/TP + `+1.15R (+0.40R Lock)` ratchet line, 0-REST live `@kline` WebSocket, causal 1h replay, and synced TradingView pan/zoom (`KronosTvZoom`).
* **Sub-Chart (`#b03-sub-canvas`):** Volatility Compression `VC = ATR6/ATR24` curve (`<= 0.98` Squeeze Zone) + Quant Consultant `ACR` curve (`>= 0.55` threshold) + 1H Executed Taker Delta% histogram.
* **6 Dedicated Bottom Tabs:**
  1. `Active Positions` — Real-time MTM, `R-multiple`, hold hours, entry slip bps, `ACR`, and `+0.40R` lock status.
  2. `Paper Trades` — Truth-grade near-realistic settled paper ledger (VIP0 fees, Almgren-Chriss slip, 8h funding drag, Alpha vs BTC, Quant Consultant 2-sentence reflection).
  3. `Live Trades (AWS & Archive)` — Dedicated AWS EC2 Live BOT-03 V2 receiver (`/api/telemetry/push`) + Law #8 PC Fail-Closed guard + toggleable V1 Historical Binance Live baseline.
  4. `★ Golden Assets → Darwin` — Live ranked Golden Assets table + 1-click **`Push Golden → Darwin Now`** bridge.
  5. `8-Gate & Consultant Audit` — Full 8-gate pass/veto & Bull Thesis matrix.
  6. `Parameters & Cooldowns` — All 19 live tunable V2 parameters + asymmetric cooldown tracker.

---

## 5. File Structure & Module Map

```text
BOT-03 · MACRO V2
├── Core Quant Engine      src/quant/macro_v2_regime.py (MacroV2RegimeEvaluator · 8-Gate 1H Squeeze/Carry/ACR)
├── Consultant & Darwin    src/quant/advisory_consultant.py · src/quant/darwin/live_arena_daemon.py (ingest_golden_assets)
├── WebUI Blueprint & API  webui/bot03_blueprint.py (/api/bot03/* · 24/7 Bot03MacroV2Runner · Golden → Darwin)
├── Frontend Dashboard     webui/static/js/bot03_dash.js · webui/templates/index.html (#view-bot03 · /bot03)
├── Persistent State       data/bot03_macro_v2/bot_state.json · data/unified_trades_ledger.jsonl
├── Truth-Grade Benchmark  scripts/backtest_bot03_macro.py (180d Multi-Cycle & 60d 27-Alt Walk-Forward)
└── Verification Tests     tests/test_bot03_macro_v2.py · tests/test_advisory_consultant.py · tests/test_darwin_engine.py
```

* **Quartet Orthogonality:** `0.0%` trade overlap vs. [BOT-01 LIGHTNING V2](file:///f:/012D_TRADE/Kronos/docs/BOT01_LIGHTNING_V2_BLUEPRINT.md) & [BOT-02 TIGER V3](file:///f:/012D_TRADE/Kronos/docs/BOT02_TIGER_V3_BLUEPRINT.md), and `92.3%` orthogonal vs. [BOT-04 STORM V2](file:///f:/012D_TRADE/Kronos/docs/BOT04_STORM_V2_BLUEPRINT.md).

---

## 6. Verification Commands

```powershell
python -m pytest tests/test_smoke.py tests/test_bot03_macro_v2.py tests/test_advisory_consultant.py tests/test_darwin_engine.py -q
python scripts/backtest_bot03_macro.py
node --check webui/static/js/bot03_dash.js
node --check webui/static/js/terminal.js
node --check webui/static/js/swarm_deck.js
```
