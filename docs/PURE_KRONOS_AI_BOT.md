# Neural Forecaster & Pure Kronos-AI Bot (`BOT-08 KRONOS-AI`)

> **Canonical Identity:** In the Kronos fleet, **Neural Forecaster** (`#view-forecaster`) and **`BOT-08 KRONOS-AI`** (Swarms Deck) are **unified as a single autonomous bot** backed by `PureKronosBotRunner` (`src/quant/kronos_ai_bot/`) and persisted in `data/kronos_ai_bot/bot_state.json`.

---

## 1. Overview & Architectural Invariants

The **Pure Kronos-AI Bot (`BOT-08 KRONOS-AI`)** is an autonomous Binance USDⓈ-M Perpetual Futures trading engine and interactive forecasting workstation powered exclusively by real multi-path candlestick rollouts of the **Kronos Foundation Model** (`model/kronos.py`).

### Core Invariants
- **Zero Synthetic Fallback (Fail-Closed):** If real Kronos weights are unloaded, errored, or stale past TTL (`signal_ttl_sec=1800s` / 30 min), the bot outputs `FLAT / NO_TRADE`. It never falls back to momentum heuristics or synthetic candles.
- **Zero Float Financial Math (`AGENTS.md` #1):** All prices, brackets, ATR stops, fees, funding drag, probabilities, and PnL are computed strictly in `decimal.Decimal` (cast via string: `Decimal(str(x))`).
- **Mandatory Tail-Slicing (`AGENTS.md` #2):** Lookback contexts fed to `KronosPredictor` / `KronosTokenizer` are strictly tail-sliced (`iloc[-512:]`) so recent candles are never dropped.
- **Base Checkpoint Immutability (`AGENTS.md` #3):** Pre-trained Hugging Face checkpoints (`NeoQuasar/Kronos-mini`, `NeoQuasar/Kronos-small`, `NeoQuasar/Kronos-Tokenizer-base`) are strictly read-only.
- **AWS Exclusive Live Execution (`AGENTS.md` #8):** Local PC (`KRONOS_INSTANCE_TAG=PC`) runs model inference, paper simulation, and the dashboard only. Live order ingestion (`POST /api/kronos-bot/aws-ingest`) hard-fails closed (`HTTP 403`) unless `KRONOS_INSTANCE_TAG=AWS`.
- **Swarm Unification:** Clicking **`BOT-08 KRONOS-AI`** in the Swarms Deck and selecting **"Open Neural Forecaster"** routes directly to `#view-forecaster` and auto-selects `BOT-08`'s active or top-ranked symbol.

---

## 2. System Architecture

```mermaid
flowchart LR
    D["Darwin Natural Selection\n(0-weight !bookTicker WS +\n2D Regime Board)"] -->|Cycle-Pinned Watchlist\nCELL_A_TREND / CELL_D_VOL_IMPULSE| R["PureKronosBotRunner\n(BOT-08 KRONOS-AI)"]
    C["Shared Market Cache\n(shared_market_cache.py)\nSuperset Reuse + Single-Flight"] -->|0-Redundancy 1h/15m/1m Klines\n& Mark Prices| R
    R -->|Stage A: Kronos-mini\nStage B: Kronos-small| E["Distribution Engine\n(p10-p90 Cone, 0.75x Haircut,\n1.5x ATR SL, 6 Entry Gates)"]
    E -->|Active Paper Lifecycle\n50% Partial TP @ +1R + BE| S["bot_state.json &\naudit_log.jsonl"]
    R -->|Flask Blueprint\n/api/kronos-bot/*| UI["Neural Forecaster UI\n(#view-forecaster)\n3-Frame Resizable + 0-REST WS"]
    S -->|Unified Sync| SW["Swarms Deck\n(BOT-08 KRONOS-AI)"]
```

### Module Map
| File | Responsibility |
| :--- | :--- |
| `src/quant/shared_market_cache.py` | Zero-redundancy cross-bot cache with per-key single-flight locks, superset kline reuse (`LIMIT >= requested`), and shared `bookTicker` / `premiumIndex` snapshots. |
| `src/quant/kronos_ai_bot/models.py` | `KronosBotConfig`, `ActivePaperPosition` (with `partial_tp_taken`, `partial_tp_realized_usd`), `ClosedPaperTrade`, `NeuralSignal`, `EntryGateResult`. |
| `src/quant/kronos_ai_bot/market_data.py` | `IsolatedBinanceFuturesFeed`: deduplicated closed-candle fetcher, live chart feed (`1m`/`15m`/`1h`), and Darwin-first mark price / hygiene snapshots. |
| `src/quant/kronos_ai_bot/distribution_engine.py` | Multi-path `p10–p90` cone extraction, `0.75x` `P(TP)` calibration haircut, `1.5× ATR_14` SL floor, first-passage bar-by-bar replay, and 6-gate evaluator. |
| `src/quant/kronos_ai_bot/bot_runner.py` | `PureKronosBotRunner`: Darwin First-Defense watchlist pinning, always-on 15m forecast loop, 15s live mark-price exit monitor, single-symbol fast forecast, and state persistence. |
| `webui/kronos_bot_blueprint.py` | Flask API blueprint mounted at `/api/kronos-bot/*`, wired to `darwin_daemon` in `webui/app.py`. |
| `webui/static/js/kronos_bot_dash.js` | 5-zone Neural Forecaster UI, 3-frame coordinated drag-resizer, 0-REST Binance `@kline_<tf>` WebSocket chart, and timestamp-aligned elapsed/forward Kronos cone overlay. |
| `webui/static/css/kronos_bot_dash.css` | Layout, Darwin regime pills, 3-frame resize handles, and terminal styling. |
| `webui/static/js/swarm_deck.js` | `BOT-08 KRONOS-AI` Swarms Deck card sync (realized + unrealized PnL, regime/calibration readout, unified click-through to `#view-forecaster`). |

---

## 3. Darwin First-Defense & Cycle-Pinned Watchlist

Neural Forecaster uses **Darwin Natural Selection** as its **First Defense** against toxic chop and counter-trend whipsaws:

- **Allowed Habitats:** `darwin_allowed_cells = ("CELL_A_TREND", "CELL_D_VOL_IMPULSE")`, capped at `darwin_max_watchlist = 9` symbols.
- **Toxic Chop Shield (`darwin_block_toxic_chop = True`):** Any symbol in `CELL_C_TOXIC_CHOP` or `COOLDOWN_BENCH` is blocked from entry with gate reason `DARWIN_FIRST_DEFENSE_BLOCK`.
- **Trend-Follower Direction Lock (`darwin_enforce_trend_direction = True`):** In `CELL_A_TREND`, entries must align with Darwin's macro trend polarity; counter-trend signals are rejected with `DARWIN_TREND_DIRECTION_MISMATCH`.
- **Cycle-Pinned Watchlist (`self.pinned_watchlist`):** Because Darwin's WebSocket board updates every second while Kronos AI forecasts operate on a 15-minute horizon, `PureKronosBotRunner` pins the Darwin-selected watchlist at the start of each forecast cycle. This prevents 5-second UI polls from churning symbols mid-thought.

---

## 4. Zero-Redundancy Shared Market Data Layer

To eliminate duplicate Binance REST API weight across the fleet (Macro, Tiger, Scalper, HVN, Darwin, and `BOT-08`):

1. **Superset Kline Reuse (`_find_fresh_superset_klines`):** If another bot has already fetched a fresh `data/shared_klines_cache/<SYM>_<IV>_<LIMIT>.json` with `LIMIT >= requested` (e.g., `BTCUSDT_1h_951.json`), Neural Forecaster slices the tail locally with **0 extra Binance REST calls** (`data_source = SHARED_SUPERSET_HIT`).
2. **Per-Key Single-Flight Locking:** Concurrent requests for the same `(symbol, interval)` share one in-flight REST call.
3. **Darwin 0-Weight WS Snapshots:** `fetch_hygiene_snapshot()` and `get_live_mark_price()` read Darwin's in-memory `!bookTicker` WebSocket feed first before falling back to shared `premiumIndex` / `bookTicker` caches.
4. **0-REST Browser Live Chart:** The `1m Live`, `15m`, and `1h Cone` chart modes stream real-time forming candlesticks directly from Binance Futures WebSocket (`wss://fstream.binance.com/ws/<sym>@kline_<tf>`) with zero backend REST polling.

---

## 5. Trend-Follower & Calibrated Strategy Pipeline

Motivated by the pre-upgrade walk-forward benchmark (`18.18%` win rate, `0.53` PF, and `34.1%` predicted vs. `18.2%` realized `P(TP)`), the execution pipeline enforces strict calibration and risk discipline:

1. **Two-Stage Multi-Path Rollouts (`model/kronos.py`):**
   - **Stage A (`Kronos-mini`, 4.1M):** Screens the pinned watchlist using `predict_samples` / `predict_batch_samples` (`return_samples=True`).
   - **Stage B (`Kronos-small`, 24.7M):** Confirms the top candidate with deeper stochastic trajectories.
2. **Calibration & Volatility Geometry (`distribution_engine.py`):**
   - **`0.75x` `P(TP)` Calibration Haircut (`tp_prob_calibration_haircut = 0.75`):** Discounts raw model `P(TP)` during first-passage evaluation to prevent overconfident entries.
   - **ATR-Floored Stop-Loss (`atr_sl_multiplier = 1.50`, `max_sl_pct = 0.0250`):** Prevents tight stops from being wicked out by normal `1h` noise.
   - **BTC Macro Cross-Check (`enable_btc_crosscheck = True`):** Guards altcoin entries against adverse BTC directional regimes.
3. **6 Mandatory Entry Gates (All Required):**
   - `NEURAL_PROVENANCE` — Real Kronos weights loaded and within `signal_ttl_sec` (`1800s`).
   - `DIRECTIONAL_CONSENSUS` — Multi-path directional agreement $\ge 0.65$.
   - `FIRST_PASSAGE_NET_EV` — Fee-, slippage-, and funding-adjusted $EV_{\text{net}} \ge +0.40\%$ (after `0.75x` haircut).
   - `RISK_REWARD_FLOOR` — Reward-to-risk ratio $\ge 1.50:1$.
   - `CONE_CLARITY_ACTIVITY` — Non-degenerate cone width and activity bounds.
   - `EXOGENOUS_SHIELD` — FOMC/CPI/NFP blackout, 8h funding ceiling, and Darwin First-Defense / Trend-Direction shield.
4. **Always-On 15m Refresh & Active Position Lifecycle (`bot_runner.py`):**
   - **Always-On 15m Forecast Loop (`forecast_refresh_sec = 900`):** Refreshes Kronos AI forecasts every 15 minutes whenever models are loaded—even when `auto_trade` is paused—so the UI always displays fresh projections (`allow_auto_entry = self.auto_trade`).
   - **15-Second Live Mark-Price Monitor:** Tracks open positions against live Binance Mark Prices for `SL`, `TP`, `12h` horizon time-stop, and **Model-Flip** early exit.
   - **50% Partial TP at `+1.0R` + True Fee-Adjusted Breakeven (`partial_tp_r_multiple = 1.00`, `breakeven_trigger_r = 1.00`):** Locks in 50% realized profit at `+1.0R` (`partial_tp_taken = True`, `partial_tp_realized_usd`) and immediately ratchets the remaining stop-loss to true fee-adjusted breakeven.
   - **Risk Caps:** 1-slot concurrency cap, `1.5%` equity risk per trade, `-3.0%` daily drawdown halt.

---

## 6. REST API Reference (`webui/kronos_bot_blueprint.py`)

| Method & Endpoint | Description |
| :--- | :--- |
| `GET /api/kronos-bot/state` | Full bot snapshot: `bot_state`, loaded models, `next_forecast_refresh_sec`, `forecast_refresh_sec`, `darwin_defense`, ranked watchlist, equity, open positions, and calibration stats. |
| `GET /api/kronos-bot/symbol/<sym>?chart_tf=1m\|15m\|1h` | Closed candles + forming candle for the requested `chart_tf`, `data_source` cache tag, `p10–p90` Kronos cone, sample paths, bracket, and 6-gate breakdown. |
| `POST /api/kronos-bot/forecast/<sym>` | Fast (~8–15s) single-symbol on-demand Kronos AI forecast refresh (wired to the UI's `⚡ Forecast` button). |
| `POST /api/kronos-bot/load-model` | Loads real `Kronos-mini` and `Kronos-small` checkpoints into memory. |
| `POST /api/kronos-bot/cycle` | Triggers an immediate full watchlist forecast cycle. |
| `POST /api/kronos-bot/control` | Toggles `auto_trade`, pauses/resumes, or resets paper state. |
| `POST /api/kronos-bot/paper-order` | Dispatches a manual paper order for the inspected symbol. |
| `POST /api/kronos-bot/replay` | Runs read-only causal historical replay (never mutates live paper equity). |
| `POST /api/kronos-bot/aws-ingest` | AWS-exclusive live execution telemetry ingest (hard-fails `HTTP 403` on PC). |
| `GET /api/kronos-bot/challengers` | Returns challenger / sibling model comparison telemetry. |

---

## 7. Web UI / UX Guide (`#view-forecaster`)

- **3-Frame Coordinated Drag-Resizing:**
  - **Left ↔ Right Splitter (`#kb-col-resize-handle`):** Resizes the watchlist sidebar (`220px–560px`) while dynamically reserving $\ge 440\text{px}$ for the chart frame.
  - **Chart Bottom Handle (`#kb-chart-resize-handle`):** Resizes the main chart vertically (`260px–1200px`).
  - **Bottom Drawer Top Handle (`#kb-drawer-resize-handle`):** Resizes the bottom positions/audit/replay table vertically (`160px–960px`).
  - All dimensions persist in `localStorage`; **double-click** any handle to reset to defaults.
- **Live Chart Timeframes (`1m Live | 15m | 1h Cone`):**
  - Default is `1h Cone`. Switching to `1m Live` or `15m` streams live forming candles over 0-REST Binance WebSocket and overlays the **timestamp-aligned elapsed Kronos `p10–p90` / `p50` corridor** behind printed candles plus a forward interpolated projection (`+30m` on `1m`, `+3h` on `15m`).
- **On-Demand & Scheduled Refresh:**
  - Command bar displays `Next AI refresh: MM:SS` countdown.
  - Click **`⚡ Forecast`** to refresh the currently viewed symbol on demand without waiting for the 15-minute cycle.
- **Darwin Regime Badges:** Watchlist displays the Darwin First-Defense status banner and per-symbol `TREND` / `RANGE` / `IMPULSE` / `TOXIC` pills.

---

## 8. Verification & Benchmarking

Run the empirical ASVL test suite (fast smoke + Pure Kronos-AI contract tests):

```bash
python -m pytest tests/test_smoke.py tests/test_pure_kronos_ai_bot.py -q
```

Run the read-only causal walk-forward benchmark (outputs to `data/kronos_ai_bot/walkforward_benchmark.json`):

```bash
python scripts/benchmark_pure_kronos_bot.py
```

### Go-Live Readiness Criteria (Before AWS Promotion)
Before promoting `BOT-08 KRONOS-AI` from `ACTIVE_PAPER` to AWS live capital, validate over a sustained paper window:
1. Positive net expectancy ($EV_{\text{net}} > 0$) after VIP0 fees, slippage, and 8h funding drag.
2. Realized `P(TP)` aligned within $\pm 5\%$ of the `0.75x`-calibrated model `P(TP)`.
3. Profit Factor $\ge 1.25$ and maximum drawdown strictly inside the `-3.0%` daily / fleet circuit breakers.
4. Zero `NEURAL_PROVENANCE` or `DARWIN_FIRST_DEFENSE_BLOCK` violations in `data/kronos_ai_bot/audit_log.jsonl`.
