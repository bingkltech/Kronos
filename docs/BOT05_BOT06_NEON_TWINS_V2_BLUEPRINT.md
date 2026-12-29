# BOT-05 (NEON-5 Trend Runner) & BOT-06 (NEON-6 GTX Maker) V2 — Institutional Blueprint

> **Status:** Verified (Phase 4 Adversarial Audit Passed — 22/22 Tests Green)  
> **Canonical IDs:** `NEON_5` (`BOT-05`) · `NEON_6` (`BOT-06`)  
> **Core Engines:** [`src/quant/neon_twin_base.py`](file:///f:/012D_TRADE/Kronos/src/quant/neon_twin_base.py), [`src/quant/bot5_neon_trend.py`](file:///f:/012D_TRADE/Kronos/src/quant/bot5_neon_trend.py), [`src/quant/bot6_neon_maker.py`](file:///f:/012D_TRADE/Kronos/src/quant/bot6_neon_maker.py)  
> **Flask Blueprint & 24/7 Paper Runner:** [`webui/bot5_bot6_blueprint.py`](file:///f:/012D_TRADE/Kronos/webui/bot5_bot6_blueprint.py) (`/bot-5`, `/bot-6`, `/api/bot5/*`, `/api/bot6/*`)  
> **Cockpit UI & Strategy Charts:** [`webui/static/js/bot5_bot6_dash.js`](file:///f:/012D_TRADE/Kronos/webui/static/js/bot5_bot6_dash.js), [`webui/templates/index.html`](file:///f:/012D_TRADE/Kronos/webui/templates/index.html)  
> **Falsification Suite:** [`tests/test_bot5_bot6_v2_reassessment.py`](file:///f:/012D_TRADE/Kronos/tests/test_bot5_bot6_v2_reassessment.py)

---

## 1. Forensic Lessons Enforced from 293 Real Live Trades

1. **Lesson #52 (`NEON_BLEED_BLOCKLIST`):** Hard-blocks empirically proven live bleeders (`ETHUSDT` PF 0.18, `SOLUSDT` PF 0.65, `BNBUSDT` PF 0.88, `DOGEUSDT`, `VETUSDT`, `TQQQUSDT`, `LDOUSDT`, `NVDLUSDT`, `BANKUSDT`, `1000FLOKIUSDT`).
2. **Dynamic Live-Trade Memory (`compute_adaptive_symbol_memory`):** Continuously computes `Decimal` rolling Profit Factor and trailing loss streaks from `data/live_audit_summary.json` + closed live/paper trades:
   - `N >= 4` & `PF < 0.65` & `net_pnl < 0` → **`AUTO_QUARANTINED_BLEEDER`** (`0.00×` hard veto at Gate 1).
   - `>= 2` consecutive losses within 24h → **`STREAK_LOCKOUT_24H`** (`0.00×` hard veto).
   - Adaptive sizing: `1.00×` (`PROVEN_LIVE_WINNER`, `PF >= 1.25`), `0.75×` (`DARWIN_DISCOVERY`), `0.50×` (`PROBATION`).
3. **Empirical Prime UTC Liquidity Windows:** `{1, 2, 3, 4, 9, 10, 11, 12, 13, 16, 19, 20, 21}` — purges historical live bleed hours `{8, 14, 15, 17, 18}`.
4. **Darwin Arena Dynamic Non-Chop Universe (`resolve_darwin_neon_universe`):** Pulls top ranked `EXECUTION_RING` / high-opportunity Darwin perpetuals while **hard-blocking `CELL_C_TOXIC_CHOP`** even when Darwin is in `ADVISORY` mode.

---

## 2. Structural Separation of the NEON Twins

| Dimension | BOT-05 · NEON-5 Trend Runner | BOT-06 · NEON-6 GTX Maker Arbiter |
| :--- | :--- | :--- |
| **Execution Mode** | Confirmed-Close 1h Hybrid (`9.5 bps` RT friction hurdle) | Passive `GTX` Post-Only Limit (`2.0 bps` Maker, `4.0 bps` RT) |
| **ADX Regime Band** | Wilder `ADX(14) ∈ [22.0, 55.0]` · Ext `<= 2.0× ATR` | Bounded `ADX(14) ∈ [15.0, 34.0]` (`>34` runaway train veto) |
| **Entry Mechanics** | Confirmed closed 1h pullback touch (`EMA9/21`) & directional resume | Resting GTX limit `>= 8 bps` passive inside `EMA21 ± 0.25×ATR` pocket (`ROUND_DOWN` BUY / `ROUND_UP` SELL) |
| **Order Watchdog** | 10h max hold ceiling · 45m SL / 15m TP cooldown | 45m unfilled GTX auto-cancel (`$0.00` fee) · 6h max hold |
| **Profit Protection** | 2-Stage Causal Ratchet: `0.85R -> +0.18% BE`, `1.30R -> 1.0× ATR Trail` | `1.55R` Maker TP · `0.65R -> +0.10% BE` fast lock |
| **Strategy Charts** | 1h Candles + EMA 9/21/55 + VWAP + 5 Bracket Lines + **ADX [22–55] & Ext Sub-Chart** | 1h Candles + **EMA21 ± 0.25×ATR Value Pocket** + GTX Limit + **Bounded ADX [15–34] & RSI Sub-Chart** |

---

## 3. Verification & Safety Invariants
- **Zero-Float Accounting (`AGENTS.md` #1):** Strict `decimal.Decimal` across sizing, fees, slippage, funding, and ledger writes.
- **AWS Live Exclusivity (`AGENTS.md` #8):** `webui/bot5_bot6_blueprint.py` runs strictly fail-closed `PAPER` on PC; AWS live execution remains gated inside `scripts/headless_worker.py`.
- **Falsification Suite (`22/22` passed):** `python -m pytest tests/test_bot5_bot6_v2_reassessment.py tests/test_bot5_bot6_twins.py tests/test_paper_fleet.py tests/test_neon_paper_daemon.py tests/test_smoke.py -q --tb=short`.


## 7. V2.1 Operational Upgrades (Top-30 4h Roster, Persistent 512h Cache & Unified UX)
- **4-Hour Pinned Top-30 Darwin Focus Roster (`data/bot56_focus_roster.json`):** Pins the top 30 healthiest non-chop Darwin perpetuals for 4 hours (`FOCUS_ROSTER_TTL_MS = 4h`) to prevent universe thrashing. Any pinned symbol that turns toxic (`CELL_C_TOXIC_CHOP`, `HARD_BLOCK`, `bleeder_quarantined`, `COOLDOWN_BENCH`, or adaptive-blocked) is immediately evicted and backfilled from the next highest-ranked Darwin candidate.
- **Persistent 512h Kline History & Parallel Fetch (`data/bot56_klines_history/`):** Preserves up to 512 hours (~21 days) of 1h klines per symbol in RAM + disk without deleting historical bars. Uses `ThreadPoolExecutor(max_workers=8)` for cold starts and 5-minute 12-bar delta tail merges (`~6 weight/min` = `0.25%` of Binance's `2,400 weight/min` limit; `~2.5 MB` total disk).
- **BOT-01 Blueprint Layout & Auto-Scan:** Darwin Assets table on the **left** (`0.95fr`), BIG drag-resizable `KronosBaseChart` + synced Wilder ADX sub-chart stacked on the **right** (`1.85fr`). Manual Scan buttons removed in favor of automatic load-on-open (`MutationObserver`) + 30-second live refresh.
- **1-Click AWS Live Dispatch & View Persistence:** Right-clicking any Darwin asset row or chart opens `KronosAwsQuickTrade` prefilled with exact bot parameters (`POST /api/aws/dispatch-live-order`). `app_router.js` persists the active view in `localStorage` + URL hash so `Ctrl+Shift+R` / `F5` stays on the current page.
- **Latest Verification (`32/32` passed):** `python -m pytest tests/test_smoke.py tests/test_bot5_bot6_twins.py tests/test_bot5_bot6_v2_reassessment.py tests/test_core_base_falsification.py -q --tb=short`.
