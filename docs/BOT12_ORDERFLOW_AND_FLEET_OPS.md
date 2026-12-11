# BOT-12 (Orderflow Trap) & Headless 24/7 Fleet Operations

## 1. BOT-12 (`ORDERFLOW` — Double Failed Buyer & HVN Absorption)
BOT-12 is a standalone, bidirectional 5m orderflow absorption bot completely separate from BOT-11 (`ONE-MODEL` MTF FVG Chain).

### Core Modules
- `bots/orderflow_trap/agg_bubble_detector.py`: Strict `Decimal` 5m bar structure, ATR, 5m swing-low / HVN profile detection, volume bubble extraction, and `detect_double_failure()` (`>= 2` trapped aggressor prints).
- `bots/orderflow_trap/orderflow_fsm.py`: Mirror-half state machine (`FAILED_BUYER_SHORT` & `HVN_ABSORPTION_LONG`), single-setup-per-symbol lock, static `3.0R` TP, and conservative same-bar SL protection.
- `bots/orderflow_trap/orderflow_worker.py`: Darwin `EXECUTION_RING` routing (`BotSpecies.STALKING_TIGER`), `AphaPolicyGate`, fail-closed AWS-only `LIVE` guard (`KRONOS_INSTANCE_TAG=AWS`), $O(1)$ incremental stepping (`step_incremental_df()`), and dual ledger emission (`data/unified_trade_ledger.db` + `data/unified_trades_ledger.jsonl`).
- `scripts/orderflow_trap_daemon.py` & `deploy/kronos-orderflow-trap.service`: 24/7 headless paper/live daemon writing heartbeats to `logs/bot12_orderflow_status.json`.

### Binance Read-Only Futures API Rate-Limit Budget
- **Read-only public endpoints only** on PC (`shared_market_cache.get_shared_klines` + `data-api.binance.vision` fallback).
- **Daemon polling:** `--poll-sec 60`, `CACHE_TTL_SECONDS = 180`, capped to `MAX_DARWIN_SYMBOLS = 3` (excluding BOT-07 basket symbols), with automatic 120s backoff on HTTP `429` / `418`.
- **Total weight:** ≤ 1 weight/min (**< 0.04%** of Binance Futures 2,400 weight/min ceiling).

### Fast Orderflow Terminal (`/orderflow-terminal`)
- **Template:** `webui/templates/orderflow_terminal.html` — zero external blocking CDNs, `ResizeObserver` + event-driven canvas rendering (no continuous 60 FPS spin), 15s sync interval.
- **API:** `GET /api/bot12/chart?symbol=<SYM>` in `webui/app.py` — 120s in-memory TTL cache returning 30 real 5m OHLCV candles with real taker `buy_vol`, `sell_vol`, and `delta` (from Binance kline index `[9]`, zero extra API calls), plus `swing_low`, `hvn_level`, `trap_count`, `setup_status`, `open_position`, `darwin_symbols`, and `account_equity`.

---

## 2. Headless 24/7 Fleet Single-Instance Standard
All trading bots run **headless 24/7** as primary workers; the WebUI (`webui/app.py`) is a secondary read-only telemetry layer consuming cached JSON heartbeats and ledger files.

### Verified Single-Instance Local PC Fleet (PAPER Only · AWS Untouched)
| Process | Role | Mode | Approx RAM |
|---|---|---|---:|
| `scripts/run_kronos_ai_challengers.py` | Kronos AI Challengers | PAPER | ~2.7 GB (PyTorch) |
| `scripts/tiger_worker.py --paper --config data/tiger_config.json` | Tiger HVN / Orderflow | PAPER | ~188 MB |
| `scripts/one_model_worker_daemon.py --preset VIDEO_DEFAULT --poll-sec 60` | **BOT-11** One-Model MTF FVG | PAPER | ~114 MB |
| `scripts/orderflow_trap_daemon.py --poll-sec 60` | **BOT-12** Orderflow Trap | PAPER | ~104 MB |
| `webui/app.py` | Secondary Frontend Telemetry (`:7070`) | READ-ONLY | ~1.7 GB |

### Operational Invariants
1. **Single-Instance Rule:** Never run duplicate instances of `run_kronos_ai_challengers.py` or `tiger_worker.py`. Duplicates cause state/ledger write races (`bot_state.json`, `unified_trades_ledger.jsonl`) and double Binance API polling.
2. **AWS-Only Live Execution:** Local PC (`KRONOS_INSTANCE_TAG=PC`) is strictly fail-closed for live orders; all local daemons run in `PAPER` mode and emit to both `data/unified_trade_ledger.db` (APHA) and `data/unified_trades_ledger.jsonl` (Paper Trade Table).
3. **Verification:**
   ```bash
   python -m pytest tests/test_bot12_orderflow.py tests/test_one_model_fvg.py tests/test_smoke.py -q
   ```
