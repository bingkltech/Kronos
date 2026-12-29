# Kronos Quantitative Systems — Master Documentation Suite

Welcome to the institutional documentation repository for **Kronos**, an autonomous, multi-agent quantitative trading and forecasting system built for crypto perpetual futures and spot universe execution.

---

## 📚 Core Documentation Index

| Document | Primary Focus | Key Topics Covered |
| :--- | :--- | :--- |
| **[1. System Architecture](file:///F:/012D_TRADE/Kronos/docs/ARCHITECTURE.md)** | End-to-End System Design | Foundation Model, KEV.ai 6-Point Veto Gate, Learning Governor, Micro-Trading Budget, Failsafe Brackets, 24/7 Autopilot. |
| **[2. Dynamic Chart & Multi-Pane Workstation](file:///F:/012D_TRADE/Kronos/docs/DYNAMIC_INSTITUTIONAL_CHART_SYSTEM.md)** | Neural Forecaster Workstation | Drag-to-Pan 2D Physics, Golden Monte Carlo Fan (1,000 Futures), EMA 7/21 & VWAP Overlays, Heat Map Depth, CVD Flow, Agent Sim Log, One-Click Order Dispatch. |
| **[3. Realistic Paper Trading & 24/7 Operations](file:///F:/012D_TRADE/Kronos/docs/REALISTIC_PAPER_TRADING_AND_24_7_OPERATIONS.md)** | Realistic Execution & Memory | Maker/Taker Fees (VIP0), Entry & Adverse SL Slippage, 12h Temporal Expiry, 8h Funding Drag, State Persistence Across Restarts. |
| **[4. Gemini Free Tier Quota & Rate Limit Guide](file:///F:/012D_TRADE/Kronos/docs/GEMINI_FREE_TIER_RATE_LIMITS_AND_QUOTA_GUIDE.md)** | Strategic AI Copilot Governance | 1,500 RPD / 15 RPM Free Tier Math, Architectural Separation (Local Execution vs Remote Meta-Strategy), Zero Disruption Fallback. |
| **[5. Unified Terminal Operator Guide](file:///F:/012D_TRADE/Kronos/docs/UNIFIED_TERMINAL_GUIDE.md)** | Web UI Operations (`:7070`) | Single-Page Application (SPA), Dashboard Telemetry, Forecaster Navigation, Bot & Arbiter Cockpit, Multi-Asset Switching. |
| **[6. Binance Futures Bot Engineering Guide](file:///F:/012D_TRADE/Kronos/docs/KRONOS_BINANCE_FUTURES_BOT_GUIDE.md)** | Quantitative Execution Core | Binance USDⓈ-M Futures REST/WS Gateway, Precision Quantization, Atomic State Machine, Stale-Trade Mitigation. |
| **[7. Incident Post-Mortem: Ground Truth & Anti-Lookahead](file:///F:/012D_TRADE/Kronos/docs/INCIDENT_POSTMORTEM_TIME_MACHINE_AND_GROUND_TRUTH.md)** | Quant Flaw Post-Mortem & Lessons | $200 -> $949k Lookahead Analysis, Stale CSV Elimination, Almgren-Chriss Sizing Bounds, Vibe-Trading Swarm Assessment, Active Lesson #11. |
| **[8. Real Live Trading & Mutual Exclusion Guide](file:///F:/012D_TRADE/Kronos/docs/REAL_LIVE_TRADING_AND_MUTUAL_EXCLUSION_GUIDE.md)** | Production Live Execution | Binance USD(S)-M Live Workstation, Strict Mutual Exclusion Loop, Real Telemetry, Shared ONNX Brain, 2.5x Live Bayesian Weighting. |
| **[9. Quant-Grade Deployment Checklist & Operational Audit](file:///F:/012D_TRADE/Kronos/docs/QUANT_GRADE_DEPLOYMENT_CHECKLIST_AND_AUDIT.md)** | Institutional Deployment Standard | 6 Pillars, 18 Deployment Gates, Zero Ruin Risk, Automated CLI Verification Suite (`verify_deployment_readiness.py`). |
| **[10. Standalone 24/7 Deployment & Service Guide](file:///F:/012D_TRADE/Kronos/docs/STANDALONE_24_7_DEPLOYMENT_GUIDE.md)** | Production 24/7 Daemon & Service | Decoupled Background Supervisor, Auto-Restart Watchdog, Scheduled Task Auto-Start, One-Click Controls, Multi-IP Whitelisting. |
| **[11. Agentic Memory Architecture & Evaluation](file:///F:/012D_TRADE/Kronos/docs/AGENTIC_MEMORY_ARCHITECTURE.md)** | 7 Types of Agent Memory | Working, Semantic, Episodic, Procedural, Retrieval, Parametric, Prospective. Active Lean Production Memories vs. Deferred Bloat Analysis. |
| **[12. Unified Trade Forensics Framework](file:///F:/012D_TRADE/Kronos/docs/TRADE_FORENSICS.md)** | Trade Post-Mortems & Telemetry | 46-Item Assessment Framework, MAE/MFE Excursion Tracking, 6 Deterministic Failure Modes, Predictive Alpha vs. Execution Drag. |
| **[13. Incident Post-Mortem: Stale Trade Lock & Alpha Decay](file:///F:/012D_TRADE/Kronos/docs/INCIDENT_POSTMORTEM_STALE_TRADE_LOCK_AND_TEMPORAL_DECAY.md)** | Quant Lessons & Temporal Sweeper | 54h Stale Trade Post-Mortem, 5 Quant Laws, Alpha Half-Life Math, Live Binance Sweeper Implementation, Active Lesson #17. |
| **[14. Volatility-Buffered Ratchet & Universe Governance](file:///F:/012D_TRADE/Kronos/docs/VOLATILITY_BUFFERED_RATCHET_AND_UNIVERSE_GOVERNANCE.md)** | Microstructure & Execution Governance | 72h Real Binance Ledger Audit (139 events), Volatility-Buffered Ratchet (+0.40% expansion), Top 10 vs Top 50 Debate, BTC Micro-Lot Clamping, Active Lesson #18. |
| **[15. Stoikov Micro-Price & Volatility-Scaled Dynamic Expiry](file:///F:/012D_TRADE/Kronos/docs/STOIKOV_MICRO_PRICE_AND_DYNAMIC_EXPIRY.md)** | Order Book Microstructure & Expiry | Stoikov Volume-Weighted Micro-Price, Basis Point Skew Veto Gates, ATR-Scaled Dynamic Temporal Expiry (10m memes to 45m majors), Active Lesson #19. |
| **[16. Previous-UTC-Day Volume Profile Spatial Veto & Dashboard Matrix](file:///F:/012D_TRADE/Kronos/docs/VOLUME_PROFILE_SPATIAL_VETO_AND_DASHBOARD_MATRIX.md)** | Spatial Order Flow & Veto Matrix | Previous-UTC-Day pPOC, pVAH, pVAL spatial veto, HVN/LVN chop defense, 1-Year Rolling Monthly Asset Activity Matrix, Active Lesson #20. |
| **[17. Tsunami Storm Adaptive Protocol](file:///F:/012D_TRADE/Kronos/docs/TSUNAMI_STORM_ADAPTIVE_PROTOCOL.md)** | Rough Seas & Black Swan Defense | 3-Phase Adaptive Protocol, Shock Pause (15m), Focused Caution (1 Macro / 1 Scalp), Exchange-Native Mark-Price SL Protection. |
| **[18. Specialized Advisory Consultant & Tri-Perspective ACR](file:///F:/012D_TRADE/Kronos/docs/ADVISORY_CONSULTANT_AND_TRI_PERSPECTIVE_ACR.md)** | Multi-Perspective Advisory & Fleet Governance | Decoupled Adversarial Conviction Ratio ($ACR$), Post-Trade Alpha Attribution ($\alpha = R_{\text{trade}} - R_{\text{BTC}}$), 3-Position Fleet Cap, 50-Trade Session Quota & Email Alert, Sweetspot Trade Expirations. |
| **[19. Stalking Tiger Macro Reconnaissance Bridge](file:///F:/012D_TRADE/Kronos/docs/TIGER_MACRO_RECONNAISSANCE_BRIDGE.md)** | Cross-Fleet Scout & Feed | Dynamic Scout Cache, Whole-Binance Microstructure Ticker Feed, Sub-Second Orderflow Multiplexing, Mutual Exclusion Isolation. |
| **[20. Concurrency Expansion & Discretionary Owner Override](file:///F:/012D_TRADE/Kronos/docs/PORTFOLIO_CONCURRENCY_EXPANSION_AND_OWNER_OVERRIDE.md)** | 9-Position Fleet & Capital Rotation | Concurrency Upgrade (6 Macro + 3 Scalp), 1-Hour Owner Discretionary Manual Sell Lockout (`OWNER_MANUAL_CAPITAL_ROTATION`), Binance Quantized Depth Snapping, 24/7 Anti-Bloat Engine. |
| **[21. Institutional Microstructure Risk & Champion Selection](file:///F:/012D_TRADE/Kronos/docs/INSTITUTIONAL_MICROSTRUCTURE_RISK_AND_CHAMPION_SELECTION.md)** | Adaptive Scalp Risk & Orderflow Tournaments | Time-Horizon Decoupled Noise Floor (`max(3*Spread, 0.40%)`), Net R:R Geometry Calibration (1.26:1 after friction), Rank #1 Champion Prey Tournament Selection, Counterfactual Ghost Logging. |
| **[22. HVN-DOM-Absorption Engine (`BOT-07 · HVN-ABS`)](file:///F:/012D_TRADE/Kronos/docs/HVN_DOM_ABSORPTION_ENGINE.md)** | Isolated Order Flow & `SMC_ASYMMETRIC_REBEL` v2.0 | 3-Gate HVN + Passive DOM Anti-Spoof, **HVN v2.0 `SMC_ASYMMETRIC_REBEL`** (33d Macro EMA800 + 72h POC/VAH/VAL + Silver `XAGUSDT` Commodity + `-2.5%` Daily / `-6.0%` Max DD Circuit Breakers), Zero-False-Hope Paper Reality Assessment, 7-Bot Swarm Integration (`BOT-07`). |
| **[23. Darwin Natural Selection & 2D Regime Core](file:///F:/012D_TRADE/Kronos/docs/DARWIN_NATURAL_SELECTION.md)** | Multi-Species Asset Selection & Habitat Routing | Two-Tier 50→12 Natural Selection Funnel, Dual-Plane `(x_t, y_t)` Physics (Stoikov + Jump-Diffusion + Almgren-Chriss), Asymmetric Hysteresis, `R_drag <= 0.30` Cell-C Trapdoor, PC-Only MAP-Elites Purged Walk-Forward Evolution, Live NEON Air-Gap. |
| **[24. Autonomous Agent ALPHA & `#alpha-brain`](file:///F:/012D_TRADE/Kronos/docs/ALPHA_AUTONOMOUS_BRAIN.md)** | AlphaZero-Style Learner & Hybrid AI Coach | Single North-Star OOS Net Calmar Judge, Fixed Rules-of-the-Game vs. Zero Hardcoded Strategy Rules, 3-Stage Graduation Curriculum, Pessimistic L2 Paper Broker, Correlated-Loss Replay Buffer, Ollama-First (`qwen3:4b`) + Gemini VIP-Only Limit Manager, Dedicated `#alpha-brain` Dashboard. |
| **[25. Neural Forecaster & Pure Kronos-AI Bot (`BOT-08 KRONOS-AI`)](file:///F:/012D_TRADE/Kronos/docs/PURE_KRONOS_AI_BOT.md)** | Unified Neural Forecaster & `BOT-08` | Unified `#view-forecaster` & Swarms `BOT-08`, Darwin First-Defense & Cycle-Pinned Watchlist, Zero-Redundancy Shared Market Cache, `0.75x` `P(TP)` Haircut & `1.5x ATR` SL, Always-On 15m Forecast Refresh, 50% Partial TP @ `+1R` + Breakeven, 3-Frame Coordinated Resizable UI & 0-REST `1m/15m/1h` WS Chart. |
| **[26. Neural Forecaster (`BOT-08`) — Gaps & Future Patch Roadmap](file:///F:/012D_TRADE/Kronos/docs/NEURAL_BOT_GAPS_AND_PATCHES.md)** | `BOT-08` Patch Backlog & Go-Live Gate | Prioritized patch-by-patch roadmap: `P0` Live Paper Validation Gate (`15–30` trades), `P1` Auto-Graded 13h Forecast Calibration Log, `P1` PC→AWS `#1 QUALIFIED` Live Relay, `P2` Darwin `1h` Hysteresis Board, `P2` Chart Execution Markers, `P3` Cross-Asset Correlation Cap. |
| **[27. `BOT-10 · WHALE-FLOW AI` Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT10_WHALE_FLOW_BLUEPRINT.md)** | Derivatives & Whale Positioning AI (`#view-bot10`) | Replaces legacy `5m` scalper with full-fledged `1H → H+12` Kronos-AI + Binance Futures Smart-Money Veto Layer (`OI_FLOW`, `TOP_TRADERS` top-20% margin L/S, `FUNDING` crowding defense), dedicated `#view-bot10` house, lower positioning sub-chart, tunable parameters, and 6 truth-grounded Swarms workers. |
| **[28. `BOT-01 · LIGHTNING V2` Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT01_LIGHTNING_V2_BLUEPRINT.md)** | 15m Cross-Sectional 4h RS Momentum Breakout (`/bot01`) | 8-Gate RS Momentum (`|RS_4h| >= 3.0%`), 4h Donchian Breakout, Executed Taker Delta, VP Spatial Veto, 8h Runner + `+1.2R` ATR Trail, independent `/bot01` chart & 24/7 PC paper watchdog. |
| **[29. `BOT-02 · STALKING TIGER V3` Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT02_TIGER_V3_BLUEPRINT.md)** | 15m Predatory CVD-Absorption Sweep Reclaim (`/bot02`) | 8-Gate 4h Liquidity Sweep + 1h Executed CVD Absorption Reclaim, Wyckoff wick confirmation, deadlock-immune Net R:R floor, 9h Runner + `+1.1R` Trail, independent `/bot02` chart & 24/7 PC paper watchdog. |
| **[30. `BOT-03 · MACRO V2` Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT03_MACRO_V2_BLUEPRINT.md)** | 1H Volatility-Squeeze 12h Coil & Carry (`/bot03`) | 8-Gate 12h Squeeze Box (`VC <= 0.98`), Forest Breadth, 8h Carry, Quant Consultant `ACR`, ★ Golden Assets → Darwin feed, 16h Runner + `+1.15R (+0.40R Lock)`, independent `/bot03` chart & 24/7 PC paper watchdog. |
| **[31. `BOT-04 · STORM V2` Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT04_STORM_V2_BLUEPRINT.md)** | 4H Trend-Momentum Pullback-Thrust & Tsunami Governor (`/bot04`) | 8-Gate 4H `SuperTrend(10, 2.5)`, `EMA10/20/50` Pullback-Thrust, Dreiss `CHOP(14) <= 52`, Kaufman `ER(10)`, Wilder `ADX(14)/DI`, Botes-Siepman `Vortex`, upgraded `StormProtocolManager` V2, 72h Chandelier Runner, independent `/bot04` chart & 24/7 PC paper watchdog. |
| **[32. `BOT-05 · NEON-5` & `BOT-06 · NEON-6` V2 Blueprint](file:///F:/012D_TRADE/Kronos/docs/BOT05_BOT06_NEON_TWINS_V2_BLUEPRINT.md)** | 1H Confirmed-Close Trend Runner & GTX 2bps Maker Arbiter (`/bot-5`, `/bot-6`) | Lesson #52 `NEON_BLEED_BLOCKLIST`, Dynamic Darwin Arena Non-Chop Feed (`CELL_C_TOXIC_CHOP` hard-veto), Adaptive 293-Live-Trade Memory (`AUTO_QUARANTINED_BLEEDER` + 2-loss 24h lockout), Strategy-Aligned ADX/RSI/Maker-Pocket Sub-Charts, 16-Route Python Flask Blueprint & 24/7 Paper Runner. |

---

## 🏛️ Kronos Architectural Invariants

Every subsystem and component in Kronos is strictly bound by these foundational quant invariants:

1. **Zero Float Financial Math:**
   - IEEE 754 floating-point math (`float` / `number`) is strictly forbidden for financial calculations, order sizes, account balances, fees, or execution PnL.
   - All monetary values utilize `decimal.Decimal` (e.g. `Decimal(str(price))`).
2. **Context Slicing Contract:**
   - Context lookbacks fed to `KronosPredictor` or `KronosTokenizer` are tail-sliced (`df.iloc[-512:].copy()`), guaranteeing recent price action is never dropped.
3. **Base Checkpoint Immutability:**
   - Pre-trained Hugging Face checkpoints (`NeoQuasar/Kronos-mini`, `NeoQuasar/Kronos-small`, `NeoQuasar/Kronos-base`, `NeoQuasar/Kronos-Tokenizer-base`) are strictly read-only.
4. **Autonomous Self-Verification Loop (ASVL) & Rule-of-2:**
   - No speculative assumptions; all logic is validated via empirical CLI test suites (`python -m pytest tests/test_smoke.py -q` and `python -m pytest tests/ -q`).
5. **Zero Credit Burning & Token Hygiene:**
   - Local high-frequency model execution runs on local hardware/ONNX. Remote LLM calls are reserved solely for high-level meta-strategy governance, preserving 98%+ of free tier daily quotas.

---

## 🚀 Quick Start Guide

### Launching the Unified Terminal & 24/7 Autopilot
```bash
# Activate environment
cd F:\012D_TRADE\Kronos

# Start the Web UI and background autopilot daemon
python -X utf8 webui/app.py
```
Open your browser to:
👉 **`http://localhost:7070`**

### Running Empirical Verification & Quant Sanity Audits
```bash
# Fast Smoke Check (<4 seconds)
python -m pytest tests/test_smoke.py -q

# Run Quant Flaw & Sanity Auditor (Vibe-Trading Enhanced)
python scripts/audit_quant_flaws.py

# Full Regression Suite
python -m pytest tests/ -q
```
