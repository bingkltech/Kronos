# Neural Forecaster (`BOT-08 KRONOS-AI`) — Gaps & Future Patch Roadmap

> **Purpose:** Structured engineering & quantitative backlog for `BOT-08 KRONOS-AI` (`#view-forecaster`), designed to be executed **one patch at a time** with empirical verification (`pytest` + live paper telemetry) before advancing.
>
> **Companion Doc:** [PURE_KRONOS_AI_BOT.md](PURE_KRONOS_AI_BOT.md)

---

## 1. Current Baseline (Verified & Complete)

- **Unified Architecture:** `BOT-08` in Swarms Deck and `#view-forecaster` share one backend (`src/quant/kronos_ai_bot/bot_runner.py`), one state store (`data/kronos_ai_bot/bot_state.json`), and one dashboard (`webui/static/js/kronos_bot_dash.js`).
- **Completed Features:**
  - Darwin First-Defense Shield (`TREND` / `RANGE` selection; hard blocks `TOXIC_CHOP` and `COOLDOWN_BENCH`).
  - Zero-Redundancy Shared Market Cache + live `@kline_1m` WebSocket chart.
  - Auto-Adaptive Visual-Only POC (`1h → 24H`, `15m → 12H`, `1m → 4H`; zero gate contamination).
  - 13-Hour `#QUALIFIED` Watchlist Pinning + thick bright-white actual-price vs. frozen `H+12` prediction overlay.
  - Always-Visible Win/Loss Scoreboard Bar + 100-trade Paper Ledger (`All / Wins / Losses`) + reconciled Partial-TP (`+1R`) Decimal accounting.
- **Verification Status:** `17/17` tests passing (`tests/test_smoke.py` + `tests/test_pure_kronos_ai_bot.py`).

### Immediate Operational Prerequisite (Before Patch 1)
1. Restart the standalone `pythonw` Web UI daemon on `:7070` so the latest 13h `#QUALIFIED` pinning and auto-adaptive POC code is active.
2. Enable `Auto-Trade` (Paper Mode) to begin accumulating live paper trades under the upgraded Trend-Follower engine.

---

## 2. Prioritized Patch Backlog (Execute One at a Time)

### Patch 0 (`P0` · Empirical Gate): Live Paper Validation Milestone
- **Status:** `PENDING` (`0` closed paper trades while `auto_trade=False`)
- **Gap:** No live out-of-sample paper record yet under the upgraded `0.75x P(TP)` haircut, `1.5x ATR` SL, and `+1R` Partial-TP rules.
- **Completion Gate (Go-Live Prerequisite):**
  - Minimum **15–30 closed live paper trades**
  - **Win Rate ≥ 45–55%**
  - **Profit Factor ≥ 1.25**
  - Positive net expectancy after simulated Binance fees + slippage
- **Rule:** Do **not** wire or enable real-capital AWS execution until Patch 0 passes.

---

### Patch 1 (`P1` · Telemetry): Auto-Graded 13-Hour Forecast Calibration Log
- **Status:** `PLANNED`
- **Gap:** The 13-hour `#QUALIFIED` pin visually compares the thick white actual-price line against the frozen `H+12` `p50` line, but expired pins are currently pruned without scoring or saving the outcome.
- **Scope:**
  - On pin expiry (or `H+12` completion), automatically compute and persist:
    - **Directional Hit** (`actual_close` vs. `frozen_spot` matched `LONG`/`SHORT`)
    - **Cone Containment %** (% of actual `1h` closes inside `[p10, p90]`)
    - **H+12 Price Error %** (`|actual_h12 - p50_h12| / spot`)
  - Store in `data/kronos_ai_bot/forecast_calibration_log.json` and expose summary metrics in the Scoreboard / Audit tab.
- **Files:** `src/quant/kronos_ai_bot/bot_runner.py`, `webui/static/js/kronos_bot_dash.js`, `tests/test_pure_kronos_ai_bot.py`.

---

### Patch 2 (`P1` · Execution): PC Brain → AWS `#1 QUALIFIED` Live Execution Relay
- **Status:** `BLOCKED ON PATCH 0`
- **Gap:** Local PC generates `latest_packet` (`#1 QUALIFIED`), but AWS `/api/kronos-bot/aws-ingest` does not yet auto-dispatch live orders.
- **Scope:**
  - Add an explicit opt-in PC relay toggle posting `latest_packet` to `http://127.0.0.1:7072/api/kronos-bot/aws-ingest` via the encrypted tunnel.
  - On AWS (`KRONOS_INSTANCE_TAG=AWS` fail-closed invariant):
    - Enforce `packet_id` idempotency/deduplication.
    - Enforce max open slots, daily drawdown cap, and position sizing in strict `Decimal`.
    - Dispatch via `submit_live_bracket_order` (never from PC).
- **Files:** `src/quant/kronos_ai_bot/bot_runner.py`, `webui/app.py`, `tests/test_pure_kronos_ai_bot.py`.

---

### Patch 3 (`P2` · Regime): Darwin `1h` Macro-Hysteresis / Swing Board for `BOT-08`
- **Status:** `PLANNED`
- **Gap:** Darwin's fast intraday regime updates can flip a `1h` swing asset to `TOXIC_CHOP` or `COOLDOWN_BENCH` on 5m/15m micro-noise, prematurely blocking valid `H+12` setups.
- **Scope:**
  - Add a `1h`-aligned hysteresis buffer (or dedicated Long-Term Darwin Board slice) specifically for `BOT-08` so brief intraday chop does not override a clean `1h` trend unless confirmed across consecutive bars.
- **Files:** `src/quant/kronos_ai_bot/bot_runner.py`, Darwin regime bridge, `tests/test_pure_kronos_ai_bot.py`.

---

### Patch 4 (`P2` · Chart UX): Paper Trade Execution Markers on Canvas
- **Status:** `PLANNED`
- **Gap:** Paper trade entries, `+1R` partial-TP fills, breakeven SL shifts, and final exits appear in the Paper Trade Ledger table but are not plotted on the chart.
- **Scope:**
  - Overlay crisp entry (`LONG`/`SHORT`), `+1R` partial-TP, and exit markers on the Neural Forecaster canvas for 1-click visual trade review.
- **Files:** `webui/static/js/kronos_bot_dash.js`.

---

### Patch 5 (`P3` · Risk): Cross-Asset Portfolio Correlation Cap
- **Status:** `PLANNED`
- **Gap:** Correlated majors (`BTCUSDT`, `ETHUSDT`, `SOLUSDT`) can qualify simultaneously in the same direction, multiplying effective risk on a single BTC wick.
- **Scope:**
  - Add a same-direction correlated exposure cap (e.g., max `2` concurrent same-direction high-beta majors) inside the paper/live entry gate.
- **Files:** `src/quant/kronos_ai_bot/bot_runner.py`, `tests/test_pure_kronos_ai_bot.py`.

---

## 3. Patch Execution Protocol (Per Patch)
1. Confirm target patch number with the user.
2. Enforce `AGENTS.md` invariants: strict `Decimal` math, `iloc[-512:]` tail-slicing, zero base checkpoint mutation, AWS-only live execution.
3. Add unit/contract tests in `tests/test_pure_kronos_ai_bot.py`.
4. Verify with `node --check` (if JS touched) and `python -m pytest tests/test_smoke.py tests/test_pure_kronos_ai_bot.py -q`.
5. Update this document's status (`PLANNED` → `DONE`) after each completed patch.
