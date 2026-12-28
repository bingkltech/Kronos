# BOT-01 · LIGHTNING V2 — Institutional Architecture & Quant Specification

> **Status:** Production-Ready (Paper Sandbox Verified)  
> **Canonical ID:** `LIGHTNING` (`BOT-01`)  
> **Strategy:** Cross-Sectional 4h Relative Strength Momentum Breakout (15m · Darwin Non-Chop Arena)  
> **Core Engine:** [`src/quant/apex_scalper.py`](file:///f:/012D_TRADE/Kronos/src/quant/apex_scalper.py) (`ApexScalperEngine.evaluate_rs_momentum_candidate`)  
> **Independent Dashboard:** `/bot01` ([`webui/bot01_blueprint.py`](file:///f:/012D_TRADE/Kronos/webui/bot01_blueprint.py), [`webui/static/js/bot01_dash.js`](file:///f:/012D_TRADE/Kronos/webui/static/js/bot01_dash.js))  
> **Truth-Grade Benchmark:** [`scripts/backtest_bot01_lightning.py`](file:///f:/012D_TRADE/Kronos/scripts/backtest_bot01_lightning.py)

---

## 1. Forensic Autopsy of V1 (Why V1 Failed)

An empirical audit of **82 recorded V1 `APEX_SCALPER` trades** (`data/alpha_experiences.jsonl`) and source code inspection revealed fatal structural and mathematical flaws in V1:

| Metric | V1 Empirical Reality (`N=82`) | V1 Simulated OOS (`N=450`) | Root Cause |
| :--- | :---: | :---: | :--- |
| **Win Rate (Net)** | **15.9%** (`13W / 69L`) | **15.1%** | 81.7% died to 8m stagnation cutoff paying `0.16%` RT fees |
| **Profit Factor** | **0.164×** | **0.19×** | Gross EV `-0.028%` + `0.160%` fee drag = `-0.188%` Net EV |
| **TP Hit Rate** | **1.2%** (`1 / 82`) | **1.6%** | Impossible geometry: `+1.12%` TP inside 10–15m on `0.25%` 5m ATR |
| **Forbidden Regimes** | **93.9%** (`81.7%` Chop + `12.2%` Range) | — | Darwin `ADVISORY` mode bypassed `CELL_C_TOXIC_CHOP` |

### Critical Code & Math Bugs Plugged in V2
1. **Silent Active-Monitor Crash (`headless_worker.py`):** Called `evaluate_ratchet(curr_price=...)` instead of `current_price=...`, raising `TypeError` swallowed at `DEBUG` level and freezing the active slot permanently.
2. **Paper/Live Split-Brain (`headless_worker.py`):** Opened scalps in PAPER mode while firing live Binance `DELETE /fapi/v1/algoOpenOrders` and `MARKET` reduceOnly orders on exit (violating `AGENTS.md` Law #8).
3. **Live Ratchet TP Wipe (`webui/app.py`):** `DELETE /fapi/v1/algoOpenOrders` deleted both SL and TP when ratcheting and only re-placed `STOP_MARKET`. V2 re-places both `STOP_MARKET` and `TAKE_PROFIT_MARKET` (strictly gated to `KRONOS_INSTANCE_TAG == "AWS"`).
4. **Collinear Dead Stoikov Filter:** `micro_skew_bps = (spread_bps / 2) * OBI` always shared the exact sign of `OBI`, making opposing-sign vetoes algebraically impossible while rewarding wide-spread illiquid coins.
5. **1h Bar Close Monitor:** Active monitoring previously fetched default 1h bars and checked only `close`. V2 monitors `15m` intrabar `high`/`low` strictly **before** ratcheting (zero retroactive self-saving).

---

## 2. BOT-01 V2 Strategy Architecture

BOT-01 V2 is purpose-built for **Darwin's multi-asset Arena**. Instead of chasing noisy 5m L2 OBI snapshots on choppy majors, it ranks non-chop Darwin perpetuals on **15-minute bars** by **4-hour Cross-Sectional Relative Strength vs. BTC**, capturing institutional capital rotation and directional breakouts.

```mermaid
flowchart LR
    A["Darwin Arena (160+ Perps)"] -->|"Hard Non-Chop Filter + Dynamic exchangeInfo"| B["Top 16 Eligible Alts"]
    B -->|"15m Klines + taker_buy_vol + BTC Anchor"| C["8-Gate V2 Evaluator"]
    C -->|"Rank by RS4h + Vol + ER16"| D["#1 Apex Candidate"]
    D -->|"2x-3x Isolated · SL 2.0x ATR · TP 4.5x ATR"| E["8h Runner + 1.2R ATR Trail"]
    E -->|"Asymmetric Cooldown (15m TP / 30m SL)"| F["Pure-Decimal Ledger & Forensics"]
```

### The 8 Institutional Entry & Risk Gates

Every candidate is evaluated strictly on the **confirmed closed 15m bar `[-2]`** (zero lookahead bias):

| # | Gate | Rule / Threshold | Institutional Lesson |
| :---: | :--- | :--- | :--- |
| 1 | **`DARWIN_CELL`** | Hard-blocks `CELL_C_TOXIC_CHOP` on actual `cell_micro` **even when Darwin is in `ADVISORY` mode**. | Darwin 2D Habitat |
| 2 | **`RS_4H_BTC`** | 4-hour Relative Strength vs. BTC: `RS_4h >= +3.0%` (Long) or `<= -3.0%` (Short). | Cross-Sectional Momentum |
| 3 | **`EMA50_TREND`** | 15m `EMA50` confluence on **both** the altcoin and `BTCUSDT` (`close > ema50` for Long; `<` for Short). | Lesson #28 / #29 |
| 4 | **`DONCHIAN_4H`** | Confirmed close breaks prior 16-bar (4h) Donchian channel (`close > max(high[-17:-1])` or `< min(low[-17:-1])`). | Structural Breakout |
| 5 | **`VOL_SURGE`** | Confirmed volume `>= 1.30×` 12-bar SMA. | Liquidity Confirmation |
| 6 | **`TAKER_DELTA`** | Un-spoofable executed taker imbalance from Binance `k[9]` (`taker_buy_volume`): `>= +0.05` (Long) or `<= -0.05` (Short). | Lesson #32 / #35 |
| 7 | **`VP_SPATIAL`** | Previous-UTC-day Volume Profile veto blocking entries directly into opposing `pPOC` or `HVN` chop. | Lesson #48 |
| 8 | **`RISK_RDRAG`** | `$50M` 24h ADV, `<= 2.5 bps` spread, `|24h| <= 35%`, `24h > -10%` on Longs, `DOGEUSDT` excluded, `RR >= 1.75`, `R_drag <= 15%` using full realistic taker RT friction. | Lessons #10, #28, #40, #43, #45, #47, #49 |

### Bracket Geometry, Leverage & Exits
* **Stop-Loss:** `clamp(2.0 × ATR14_15m, 0.80%, 2.50%)` — clears the Lesson #39 sub-30m noise floor.
* **Take-Profit:** `clamp(4.5 × ATR14_15m, 1.80%, 6.50%)` — guarantees `RR >= 1.80:1` and `R_drag <= 15%`.
* **ROI-Safe Leverage (Lesson #25):** `2×` isolated if `SL > 2.0%`, `3×` otherwise (caps worst-case SL ROI at `<= -6.0%`).
* **Causal ATR Runner Ratchet:** Once favorable close reaches `>= 1.20 × initial_stop_dist`, moves SL to `max(Entry × 1.0020, Peak - 1.80 × ATR14)` (Long) or symmetric Short.
* **Hold Ceiling:** **8 hours** (`28,800s` = 32 × 15m bars, squarely inside Lesson #39's profitable `30m–12h` sweet spot). Destructive 8-minute stagnation choke is disabled for V2.
* **Asymmetric Cooldown (Lesson #50):** `15m` (`900s`) after a win/TP; `30m` (`1,800s`) after a loss/SL.

---

## 3. Production-Faithful 60-Day Walk-Forward Proof

Verified by running the **actual production `ApexScalperEngine.evaluate_rs_momentum_candidate()` and `evaluate_ratchet()`** via [`scripts/backtest_bot01_lightning.py`](file:///f:/012D_TRADE/Kronos/scripts/backtest_bot01_lightning.py) with [`src/quant/execution_realism.py`](file:///f:/012D_TRADE/Kronos/src/quant/execution_realism.py) (zero-lookahead next-bar open fills, VIP0 taker `0.05%` / maker TP `0.02%`, dynamic Almgren-Chriss slippage, funding drag, and pessimistic SL-wins intrabar tie-breaker) across **16 Darwin symbols (92,160 real 15m candles)**:

* **In-Sample (36 days):** `2026-10-29 → 2026-12-02`
* **Blind Out-Of-Sample (24 days):** `2026-12-02 → 2026-12-26`

| Window | Slots | Friction | Trades | Win Rate | Profit Factor | Gross EV | Net EV | Cum Net Return | Max DD |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **In-Sample (36d)** | `N=1` | 1.0× Reality | 41 | **43.9%** | **1.36×** | +0.447% | **+0.354%** | **+14.5%** | 12.2% |
| **In-Sample (36d)** | `N=1` | 1.5× Stressed | 41 | **43.9%** | **1.32×** | +0.411% | **+0.317%** | **+13.0%** | 12.9% |
| **Blind OOS (24d)** | `N=1` | 1.0× Reality | 46 | **50.0%** | **1.27×** | +0.408% | **+0.315%** | **+14.5%** | 17.4% |
| **Blind OOS (24d)** | `N=1` | 1.5× Stressed | 46 | **45.7%** | **1.06×** | +0.172% | **+0.078%** | **+3.6%** | 18.7% |
| **Blind OOS (24d)** | `N=1` | 2.0× Hostile | 46 | **45.7%** | **1.03×** | +0.134% | **+0.040%** | **+1.9%** | 20.0% |
| **Blind OOS (24d)** | `N=3` | 1.0× Reality | 52 | **50.0%** | **1.38×** | +0.540% | **+0.447%** | **+23.3%** | 19.0% |
| **Blind OOS (24d)** | `N=3` | 1.5× Stressed | 52 | **46.2%** | **1.19×** | +0.328% | **+0.235%** | **+12.2%** | 20.4% |
| **Blind OOS (24d)** | `N=3` | 2.0× Hostile | 52 | **46.2%** | **1.16×** | +0.291% | **+0.198%** | **+10.3%** | 21.8% |

---

## 4. Independent Dashboard & API Reference

BOT-01 V2 runs as a standalone dashboard at **`/bot01`** (also accessible via **AI & Bots → BOT-01 Lightning V2** or clicking **BOT-01 LIGHTNING** on the Swarm Deck).

### Interactive Chart & Controls
* **Main Canvas (`#b01-main-canvas`):** Real Binance Futures candlesticks (`5m` / `15m` / `1h`) + 0-REST-weight live `@kline` WebSocket stream, **15m EMA50** (cyan), **4h Donchian Channel** (gold), **Prev-Day POC/VAH/VAL**, and **Entry / SL / TP / `+1.2R` Ratchet** shaded bracket zones.
* **Sub-Chart (`#b01-rs-canvas`):** Synced **4h Relative Strength vs. BTC (%)** gold line with `±3.0%` thresholds + **Executed Taker Delta Imbalance** histogram bars.
* **TradingView Pan & Zoom (`KronosTvZoom`):** Drag plot to pan X/Y, mouse wheel to zoom horizontally, drag/scroll right price axis (or `Shift+Wheel`) to zoom vertically, drag bottom time axis to zoom horizontally, double-click or `1.0× Fit` to reset.
* **Causal Replay:** Enter any ISO UTC timestamp to replay BOT-01 V2 strictly causally with 32 real future bars plotted right of the anchor split.

### REST Endpoints (`webui/bot01_blueprint.py`)
| Method | Endpoint | Purpose |
| :---: | :--- | :--- |
| `GET` | `/bot01` | Renders standalone BOT-01 V2 dashboard view |
| `GET` | `/api/bot01/state` | Independent paper equity, WR/PF, BTC 15m Tide, Darwin counts, 16-symbol RS watchlist, positions, closed trades, cooldowns, knobs |
| `GET` | `/api/bot01/symbol/<symbol>?chart_tf=15m` | Live candles + EMA50, 4h Donchian, 4h RS, Taker Δ overlays, Volume Profile, bracket preview, and 8-gate pass/veto pills |
| `POST` | `/api/bot01/scan` | Runs immediate Darwin universe V2 scan + causal MTM/ratchet/TP/SL position management |
| `POST` | `/api/bot01/control` | `auto_trade`, `flatten`, `reset_paper`, `reset_cooldowns`, `knobs` |
| `POST` | `/api/bot01/paper-order` | Manual signal-gated PAPER order on selected symbol (never touches live Binance API) |
| `POST` | `/api/bot01/replay` | Causal point-in-time 15m historical replay |

---

## 5. File Structure & Module Map

```text
BOT-01 · LIGHTNING V2
├── Core Quant Engine      src/quant/apex_scalper.py (ApexScalperEngine V2 · 8-Gate RS Breakout)
├── Market & Realism       src/quant/execution_realism.py · src/quant/volume_profile.py · src/quant/crypto_index_engine.py
├── WebUI Blueprint & API  webui/bot01_blueprint.py (/api/bot01/* · 24/7 Bot01LightningV2Runner)
├── Frontend Dashboard     webui/static/js/bot01_dash.js · webui/templates/index.html (#view-bot01 · /bot01)
├── Persistent State       data/bot01_lightning_v2/bot_state.json · data/unified_trades_ledger.jsonl
├── Truth-Grade Benchmark  scripts/backtest_bot01_lightning.py (60d 15m Walk-Forward)
└── Verification Tests     tests/test_apex_scalper.py · tests/test_scalp_fetch_invariants.py
```

* **Quartet Orthogonality:** `0.0%` trade overlap vs. [BOT-02 TIGER V3](file:///f:/012D_TRADE/Kronos/docs/BOT02_TIGER_V3_BLUEPRINT.md), [BOT-03 MACRO V2](file:///f:/012D_TRADE/Kronos/docs/BOT03_MACRO_V2_BLUEPRINT.md), and [BOT-04 STORM V2](file:///f:/012D_TRADE/Kronos/docs/BOT04_STORM_V2_BLUEPRINT.md).

---

## 6. Operational Runbook & Verification Commands

```powershell
# 1. Run BOT-01 V2 unit & smoke tests
python -m pytest tests/test_smoke.py tests/test_apex_scalper.py tests/test_scalp_fetch_invariants.py -q

# 2. Run the 60-day production-faithful walk-forward benchmark
python scripts/backtest_bot01_lightning.py --days 60

# 3. Verify JS syntax
node --check webui/static/js/bot01_dash.js
```

> **Governance Reminder (`AGENTS.md` Invariant #8):** Local PC (`KRONOS_INSTANCE_TAG=PC`) operates strictly in **PAPER SANDBOX** mode. Live real-capital execution is exclusively locked to AWS EC2 (`KRONOS_INSTANCE_TAG=AWS`).
