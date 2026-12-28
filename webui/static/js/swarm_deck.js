/**
 * webui/static/js/swarm_deck.js — Interactive 6-Bot Neural Swarm Canvas & BotSwarmBridge
 *
 * Features:
 * - 6-Bot Default Fleet (36 Agent Workers) including BOT-05 (NEON-5 Trend Hunter) & BOT-06 (NEON-6 Maker Arbiter).
 * - Segmented 6 | 4 | 3 fleet topology switching with balanced 3x2 / 2x2 / 1+2 spatial geometry.
 * - Upgraded Canvas HUD Nodes with 6-segment radial gate status rings, hex core geometry, and unboxed tabular PnL tags.
 * - Live NEON Telemetry Sync from /api/neon/overview & /api/neon/equity-curve for BOT-05 and BOT-06.
 * - Click-to-Inspect (<5px movement) Slide-Over Bot Inspector Drawer with 6-gate matrix & bracket blueprints.
 * - Docked Bottom Fleet Roster bar with per-bot smooth Camera Focus lerp and individual Pause/Resume controls.
 * - Preserves drag-to-relocate bots/beacons, viewport pan/zoom, double-click reset, and WebSocket /swarm bridge.
 */

(function () {
  'use strict';

  // --- 1. CONFIGURATION & 6-BOT FLEET DEFINITIONS ---
  const WORKER_STAGES = [
    { id: 'SCAN', label: 'SCAN', color: '#f43f5e', name: 'Market Scanner' },
    { id: 'FLOW', label: 'FLOW', color: '#fb7185', name: 'Orderflow CVD' },
    { id: 'RISK', label: 'RISK', color: '#2dd4bf', name: 'Risk Arbiter' },
    { id: 'VALID', label: 'VALID', color: '#fbbf24', name: 'Trajectory Check' },
    { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'Execution Engine' },
    { id: 'LEDGER', label: 'LEDGER', color: '#34d399', name: 'Decimal Ledger' }
  ];

  // NEON v2.0 is air-gapped from Darwin & Alpha Brain; these reflect its real internal gates
  const NEON_INTERNAL_GATES = [
    { id: 'SESSION', label: 'SESS', color: '#f43f5e', name: 'UTC Alpha Window (Internal)' },
    { id: 'ADX', label: 'ADX', color: '#fb7185', name: 'ADX ≥ 20 Trend Gate (Internal)' },
    { id: 'COOLDOWN', label: 'COOL', color: '#2dd4bf', name: '120m Cooldown / 2-Loss Lock' },
    { id: 'COST', label: 'COST', color: '#fbbf24', name: 'RT Cost-to-TP ≤ 12%' },
    { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'NEON Maker-First Exec' },
    { id: 'LEDGER', label: 'LEDGER', color: '#34d399', name: 'SQLite Decimal Ledger' }
  ];

  // Per-bot true architecture & Darwin wiring map (reflects actual backend code, not generic labels)
  const BOT_STAGE_MAP = {
    'lightning': [
      { id: 'DARWIN', label: 'DRWN', color: '#f5c869', name: 'Darwin Non-Chop Arena Feed' },
      { id: 'FLOW', label: 'RS4H', color: '#fbbf24', name: '4h RS vs BTC + 15m EMA50' },
      { id: 'SCAN', label: 'DONC', color: '#38bdf8', name: '4h Donchian BO + Taker Δ' },
      { id: 'RISK', label: 'RISK', color: '#2dd4bf', name: '2x-3x ROI Guard & ATR Trail' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'BOT-01 V2 Runner (Paper)' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'Independent BOT-01 V2 Ledger' }
    ],
    'tiger': [
      { id: 'SCAN', label: 'RADAR', color: '#38bdf8', name: 'Top-150 Sieve & WS Radar' },
      { id: 'FLOW', label: 'SWEEP', color: '#fb7185', name: '15m 4h-Sweep + 1h CVD Absorption' },
      { id: 'DARWIN', label: 'DARWN', color: '#22d3ee', name: 'Darwin Non-Chop Shield (HARD)' },
      { id: 'RISK', label: 'KEV', color: '#2dd4bf', name: 'V3 Risk Geometry & R_drag<=15%' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: '9h Runner + 1.1R ATR Ratchet' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'SQLite & Unified Decimal Ledger' }
    ],
    'macro': [
      { id: 'SCAN', label: 'BREAD', color: '#f43f5e', name: 'Market Breadth / VWAP' },
      { id: 'FLOW', label: 'CARRY', color: '#fb7185', name: '8h Funding Carry Monitor' },
      { id: 'DARWIN', label: 'DARWN', color: '#22d3ee', name: 'Darwin Router (ADVISORY)' },
      { id: 'RISK', label: 'KEV', color: '#2dd4bf', name: 'KEV.ai 6-Point Veto Gate' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'Quant Bot Exec (Paper)' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'SQLite Decimal Ledger' }
    ],
    'storm': [
      { id: 'SCAN', label: 'ST4H', color: '#34d399', name: '4H SuperTrend(10, 2.5) + EMA10/20/50' },
      { id: 'FLOW', label: 'CHOP', color: '#38bdf8', name: 'Dreiss CHOP(14) ≤ 52 + ER10 ≥ 0.25' },
      { id: 'DARWIN', label: 'DARWN', color: '#22d3ee', name: 'Hard CELL_C Shield + ★ Golden Feed' },
      { id: 'RISK', label: 'ADX·VI', color: '#f5c869', name: 'Wilder ADX≥20 + Vortex≥1.06 + Tsunami' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: '72h Runner + 1.10R Chandelier Trail' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'Dual Paper & AWS Live Decimal Ledger' }
    ],
    'neon-trend': NEON_INTERNAL_GATES,
    'neon-maker': NEON_INTERNAL_GATES,
    'hvn-absorption': [
      { id: 'SCAN', label: 'HVN', color: '#f43f5e', name: 'HVN Absorption Detector' },
      { id: 'APHA', label: 'VETO', color: '#ef4444', name: 'APHA v2 HARD VETO (0.00x)' },
      { id: 'DARWIN', label: 'NODRW', color: '#64748b', name: 'Darwin: NOT Wired' },
      { id: 'RISK', label: 'SLIP', color: '#2dd4bf', name: '5 bps Fee + 2-Side Slip' },
      { id: 'EXEC', label: 'OFF', color: '#64748b', name: 'Blocked (PF 0.91 Proven Loser)' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'SQLite Decimal Ledger' }
    ],
    'kronos-ai': [
      { id: 'DARWIN', label: 'DARWIN', color: '#38bdf8', name: 'Darwin First-Defense Shield' },
      { id: 'CACHE', label: 'CACHE', color: '#22d3ee', name: 'Shared Cache (1H Tail[-512])' },
      { id: 'KRONOS', label: 'H+12', color: '#a855f7', name: 'Kronos-mini/small 1H→H+12' },
      { id: 'VETO', label: 'VETO', color: '#fbbf24', name: '0.75x Haircut + 1.5x ATR Gate' },
      { id: 'PAPER', label: 'PAPER', color: '#34d399', name: 'Paper Broker (+1R Partial-TP)' },
      { id: 'TRACK', label: '13H', color: '#e879f9', name: '13h #QUALIFIED Pin & Ledger' }
    ],
    'sigma-stat': [
      { id: 'DARWIN', label: 'DARWIN', color: '#38bdf8', name: 'Darwin First-Defense Shield' },
      { id: 'KRONOS', label: 'H+12', color: '#06b6d4', name: 'Kronos-mini 1H→H+12 Cone' },
      { id: 'ZZONE', label: 'Z-GAUSS', color: '#22d3ee', name: 'Gaussian/MAD Z & Shock Guard' },
      { id: 'DELTA', label: 'Δ-KIN', color: '#34d399', name: 'Δ4Z Velocity & Δ²Z Inflection' },
      { id: 'SIGMA6', label: '6σ-ERR', color: '#fbbf24', name: 'Pred Error e_t & 6σ Cpk Gate' },
      { id: 'PAPER', label: 'PAPER', color: '#10b981', name: 'WinProb-Ranked Paper Broker' }
    ],
    'kronos-15m': [
      { id: 'SCAN', label: '15M', color: '#f43f5e', name: 'Kronos-small 15M Tail[-512]' },
      { id: 'APHA', label: '0.25x', color: '#f59e0b', name: 'APHA Defensive Throttle 25%' },
      { id: 'ALPHA', label: 'ALPHA', color: '#38bdf8', name: 'AlphaExperienceRecorder' },
      { id: 'RISK', label: 'BE13', color: '#2dd4bf', name: '+13 bps RT BE Buffer' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'Kronos-AI 15M (Paper)' },
      { id: 'LEDGER', label: 'LDGR', color: '#34d399', name: 'SQLite Decimal Ledger' }
    ],
    'whale-flow': [
      { id: 'DARWIN', label: 'DARWIN', color: '#38bdf8', name: 'Darwin First-Defense Shield' },
      { id: 'KRONOS', label: 'H+12', color: '#a855f7', name: 'Kronos-AI 1H→H+12 Forecaster' },
      { id: 'OI', label: 'OI-FLW', color: '#22d3ee', name: 'Binance OI 4h Delta Gate' },
      { id: 'WHALE', label: 'WHALES', color: '#c084fc', name: 'Top-20% Margin Position Ratio' },
      { id: 'FUND', label: 'FUND', color: '#fbbf24', name: '8h Funding Crowding Veto' },
      { id: 'PAPER', label: 'PAPER', color: '#34d399', name: 'Independent Paper Broker (+1R)' }
    ],
    'one-model-fvg': [
      { id: 'SCAN', label: '4H', color: '#f43f5e', name: '4H FVG Chain (Path B)' },
      { id: 'APHA', label: '1.25x', color: '#10b981', name: 'APHA Champion Boost 125%' },
      { id: 'VETO', label: 'NO-A', color: '#ef4444', name: 'Path A Daily Vetoed (0.00x)' },
      { id: 'RISK', label: 'SL8%', color: '#2dd4bf', name: 'Max SL 8% + ERL Cap' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'One-Model Worker (Paper)' },
      { id: 'LEDGER', label: 'SHA256', color: '#34d399', name: 'Deduped SQLite Ledger' }
    ],
    'orderflow-trap': [
      { id: 'SCAN', label: 'TRAP', color: '#f43f5e', name: 'Failed Buyer Short (FSM)' },
      { id: 'APHA', label: '0.50x', color: '#f59e0b', name: 'APHA Probation 50%' },
      { id: 'DARWIN', label: 'NODRW', color: '#64748b', name: 'Darwin: NOT Wired' },
      { id: 'RISK', label: '5x', color: '#2dd4bf', name: 'Max 5x + 5 bps/side Fee' },
      { id: 'EXEC', label: 'EXEC', color: '#a855f7', name: 'Orderflow Worker (Paper)' },
      { id: 'LEDGER', label: 'SHA256', color: '#34d399', name: 'Deduped SQLite Ledger' }
    ],
    'alpha-brain': [
      { id: 'REGIME', label: '20DSMA', color: '#38bdf8', name: 'BTC 20d SMA Macro Sensor' },
      { id: 'BAYES', label: 'BAYES', color: '#e879f9', name: 'SovereignLearner v2 Allocator' },
      { id: 'SLEEVE1', label: 'SLV-1', color: '#34d399', name: 'Donchian 20/30/40d Vol-Parity' },
      { id: 'META', label: 'META', color: '#fbbf24', name: 'Purged Meta-Labeler R&D (2y)' },
      { id: 'SAFETY', label: 'L2+FND', color: '#2dd4bf', name: 'Dynamic Slip + 8h Funding Guard' },
      { id: 'SHADOW', label: 'AUDIT', color: '#a855f7', name: 'Dual-Track Shadow Gate (A/B-EQ)' }
    ]
  };

  const DARWIN_WIRING = {
    'lightning': 'HARD CELL_C SHIELD (V2 15m RS Breakout)',
    'tiger': 'HARD CELL_C SHIELD (V3 15m CVD Sweep Reclaim)',
    'macro': 'ADVISORY (darwin_router)',
    'storm': 'HARD CELL_C SHIELD + ★ GOLDEN FEED (V2 4H Trend Momentum)',
    'neon-trend': 'AIR-GAPPED (read-only snapshot)',
    'neon-maker': 'AIR-GAPPED (read-only snapshot)',
    'kronos-ai': 'FIRST-DEFENSE SHIELD (live Darwin healthy selection + toxic/bench block)',
    'sigma-stat': 'FIRST-DEFENSE SHIELD + MATHEMATICAL 6σ STATS (Gaussian/MAD Z + Δ/Δ² + Pred Error Cpk)',
    'whale-flow': 'FIRST-DEFENSE SHIELD + WHALE POSITIONING (OI + Top-20% L/S + Funding)',
    'alpha-brain': 'SOVEREIGN META-ALLOCATOR + SLEEVE-1 PAPER'
  };

  const DEFAULT_BOTS_7 = [
    { id: 'BOT-01', name: 'LIGHTNING', role: 'Scalp Velocity', strategyKey: 'lightning', accent: '#f5c869', pair: 'SOL/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'PAPER' },
    { id: 'BOT-02', name: 'TIGER', role: '15m CVD Sweep V3', strategyKey: 'tiger', accent: '#38bdf8', pair: 'SOL/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'V3 PAPER' },
    { id: 'BOT-03', name: 'MACRO', role: '1H Squeeze · Carry V2', strategyKey: 'macro', accent: '#c084fc', pair: 'ETH/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'V2 PAPER' },
    { id: 'BOT-04', name: 'STORM', role: '4H Trend Momentum V2', strategyKey: 'storm', accent: '#34d399', pair: 'BNB/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'V2 PAPER' },
    { id: 'BOT-05', name: 'NEON-5', role: 'Trend Hunter v2', strategyKey: 'neon-trend', accent: '#22d3ee', pair: 'AVAX/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'PAPER' },
    { id: 'BOT-06', name: 'NEON-6', role: 'Maker Arbiter v2', strategyKey: 'neon-maker', accent: '#2dd4bf', pair: 'LINK/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'PAPER' },
    { id: 'BOT-07', name: 'HVN-ABS', role: 'L2 Reversion', strategyKey: 'hvn-absorption', accent: '#10b981', pair: 'SUI/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '3-Gate' },
    { id: 'BOT-08', name: 'KRONOS-AI', role: 'Pure Neural 1H', strategyKey: 'kronos-ai', accent: '#38bdf8', pair: 'NEAR/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '1H PAPER' },
    { id: 'BOT-09', name: 'SIGMA-STAT', role: 'Sigma-Stat 6σ · AI', strategyKey: 'sigma-stat', accent: '#06b6d4', pair: 'BTC/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '6σ STAT', isBot09: true },
    { id: 'BOT-10', name: 'WHALE-FLOW', role: 'Whale Flow 1H · AI', strategyKey: 'whale-flow', accent: '#a855f7', pair: 'BTC/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '1H WHALE', isBot10: true },
    { id: 'BOT-11', name: 'ONE-MODEL', role: 'MTF FVG Chain', strategyKey: 'one-model-fvg', accent: '#f59e0b', pair: 'ORDI/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '2.0R MTF' },
    { id: 'BOT-12', name: 'ORDERFLOW', role: 'Double-Trap Flow', strategyKey: 'orderflow-trap', accent: '#63b3ff', pair: 'ENA/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: '3.0R FLOW' },
    { id: 'BOT-13', name: 'ALPHA-BRAIN', role: 'Sovereign Meta-Brain', strategyKey: 'alpha-brain', accent: '#e879f9', pair: 'XRP/USDT', pnlText: 'SYNC...', pnlPositive: true, winRateText: 'SLV-1 PAPER' }
  ];

  const DEFAULT_BOTS_6 = DEFAULT_BOTS_7.slice(0, 6);
  const DEFAULT_BOTS_4 = DEFAULT_BOTS_7.slice(0, 4);
  const DEFAULT_BOTS_3 = DEFAULT_BOTS_7.slice(0, 3);

  const CANDIDATE_ASSETS = ['BTC', 'ETH', 'SOL', 'BNB', 'LINK', 'AVAX', 'SUI', 'NEAR', 'RENDER', 'APT', 'ORDI', 'ENA', 'AAVE', 'XRP', 'DOGE'];

  // --- 2. ENGINE & INTERACTION STATE ---
  let canvas, ctx;
  let animFrameId = null;
  let isRunning = true;
  let botsCount = 7;
  let simulationPace = 1.0;
  let isLiveWS = false;
  let wsSocket = null;
  let wsUrl = (window.location.protocol === 'https:' ? 'wss://' : 'ws://') + (window.location.host || 'localhost:3000') + '/swarm';

  let bots = [];
  let beacons = new Map();
  let particles = [];
  let lightningStrikes = [];

  // Selection, Camera & Telemetry State
  let selectedBotId = null;
  let cameraTarget = null; // { panX, panY, zoom }
  let cachedNeonOverview = null;
  let cachedNeonEquity = null;
  let cachedNeonWinSim = null;
  let neonSwarmSimMode = 'live'; // 'live' | 'win'
  let neonWinReplayIdx = 0;
  let neonWinPulseTimer = 0;
  let neonSyncTimer = null;

  // Pan, Zoom & Dragging state
  let panX = 0;
  let panY = 0;
  let zoom = 1.0;
  let isPanning = false;
  let panStart = { x: 0, y: 0 };
  let draggedBot = null;
  let draggedBeacon = null;
  let dragOffset = { x: 0, y: 0 };
  let pointerDownScreen = { x: 0, y: 0 };
  let pointerDragMoved = false;
  let hoveredBot = null;
  let hoveredBeacon = null;

  let lastTime = performance.now();
  let demoTimer = 0;

  // --- 3. FORMATTING HELPERS ---
  function fmtUsd(val, showSign) {
    const num = Number(val || 0);
    const sign = showSign ? (num > 0 ? '+' : num < 0 ? '-' : '') : (num < 0 ? '-' : '');
    return `${sign}$${Math.abs(num).toFixed(2)}`;
  }

  function fmtPrice(val) {
    const n = Number(val || 0);
    if (n >= 1000) return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    if (n >= 1) return `$${n.toFixed(4)}`;
    return `$${n.toFixed(6)}`;
  }

  function fmtPair(sym) {
    const s = String(sym || 'BTCUSDT');
    if (s.includes('/')) return s;
    if (s.endsWith('USDT')) return `${s.slice(0, -4)}/USDT`;
    return s;
  }

  function fmtUtcClock() {
    const d = new Date();
    const hh = String(d.getUTCHours()).padStart(2, '0');
    const mm = String(d.getUTCMinutes()).padStart(2, '0');
    const ss = String(d.getUTCSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss} UTC`;
  }

  // --- 4. BOT & WORKER CLASSES ---
  class BotNode {
    constructor(cfg, targetX, targetY) {
      this.id = cfg.id;
      this.name = cfg.name;
      this.role = cfg.role || 'Autonomous Agent';
      this.strategyKey = cfg.strategyKey || 'standard';
      this.isNeon = this.strategyKey === 'neon-trend' || this.strategyKey === 'neon-maker';
      this.isHvn = this.strategyKey === 'hvn-absorption' || this.id === 'BOT-07';
      this.isOneModel = this.strategyKey === 'one-model-fvg' || this.id === 'BOT-11';
      this.isOrderflow = this.strategyKey === 'orderflow-trap' || this.id === 'BOT-12';
      this.isAlphaBrain = this.strategyKey === 'alpha-brain' || this.id === 'BOT-13';
      this.accent = cfg.accent || '#38bdf8';
      this.pair = cfg.pair || 'BTC/USDT';
      this.x = targetX;
      this.y = targetY;
      this.isCustomPosition = false;
      this.isDragged = false;
      this.paused = false;
      this.radius = 23;
      this.angle = Math.random() * Math.PI * 2;
      this.stateText = this.isNeon ? 'SYNCING' : 'HUNTING';
      this.stateTime = 0;
      this.lockedBeaconId = null;

      // Live Telemetry Fields
      this.pnlText = cfg.pnlText || '+$0.00';
      this.pnlPositive = cfg.pnlPositive !== false;
      this.winRateText = cfg.winRateText || '--';
      this.convictionPct = this.isNeon ? 0 : 72;
      this.vetoReason = '';
      this.bracket = null;
      const stages = BOT_STAGE_MAP[this.strategyKey] || WORKER_STAGES;
      this.darwinMode = DARWIN_WIRING[this.strategyKey] || 'NOT WIRED';
      this.gates = stages.map((st) => ({
        key: st.id,
        label: st.name,
        passed: !this.isNeon,
        detail: this.isNeon
          ? 'Air-gapped internal gate (Darwin: READ-ONLY snapshot)'
          : `Darwin: ${this.darwinMode}`
      }));

      // Initialize 6 orbital stage nodes reflecting this bot's real backend pipeline & Darwin wiring
      this.workers = stages.map((st, i) => ({
        id: st.id,
        label: st.label,
        color: st.color,
        angleOffset: (i * (Math.PI * 2)) / 6,
        orbitRadius: 58,
        x: targetX,
        y: targetY,
        currentPill: null,
        pillTime: 0,
        activePulse: 0
      }));

      this.updateWorkers(0);
    }

    getPassedGateCount() {
      return this.gates.filter((g) => g.passed).length;
    }

    update(dt, defaultX, defaultY) {
      if (!this.isCustomPosition && !this.isDragged) {
        this.x = defaultX;
        this.y = defaultY;
      }

      if (!this.paused) {
        this.angle += dt * 0.38 * simulationPace;
      }

      if (this.stateTime > 0 && !this.paused) {
        this.stateTime -= dt;
        if (this.stateTime <= 0) {
          this.stateText = this.isNeon ? this.getNeonIdleLabel() : 'HUNTING';
          this.lockedBeaconId = null;
        }
      }

      this.updateWorkers(this.paused ? 0 : dt);
    }

    getNeonIdleLabel() {
      const passed = this.getPassedGateCount();
      if (passed === 6) return `APPROVED · ${this.pair.split('/')[0]}`;
      return `${passed}/6 GATES · ${this.pair.split('/')[0]}`;
    }

    updateWorkers(dt = 0) {
      this.workers.forEach((w) => {
        const theta = this.angle + w.angleOffset;
        w.x = this.x + Math.cos(theta) * w.orbitRadius;
        w.y = this.y + Math.sin(theta) * w.orbitRadius;

        if (dt > 0) {
          if (w.pillTime > 0) {
            w.pillTime -= dt;
            if (w.pillTime <= 0) w.currentPill = null;
          }
          if (w.activePulse > 0) {
            w.activePulse = Math.max(0, w.activePulse - dt * 2.2);
          }
        }
      });
    }

    drawHexagon(ctx, cx, cy, r) {
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (Math.PI / 3) * i - Math.PI / 2;
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    }

    draw(ctx) {
      const isSelected = selectedBotId === this.id;
      const isHovered = this === hoveredBot;
      const dimAlpha = this.paused ? 0.48 : 1.0;

      ctx.save();
      ctx.globalAlpha = dimAlpha;

      // 1. Satellite workers & curved filaments
      this.workers.forEach((w, idx) => {
        const gateInfo = this.gates[idx];
        const gateActive = (this.isNeon || this.isHvn) ? Boolean(gateInfo && gateInfo.passed) : w.activePulse > 0;
        const nodeColor = this.paused
          ? '#64748b'
          : (this.isNeon || this.isHvn)
          ? gateActive
            ? '#22c55e'
            : '#f87171'
          : w.color;

        ctx.beginPath();
        ctx.moveTo(this.x, this.y);
        if (this.isAlphaBrain && !this.paused) {
          // Signature Octopus undulating S-curve cubic Bézier tentacle for BOT-13 ALPHA-BRAIN
          const dx = w.x - this.x;
          const dy = w.y - this.y;
          const dist = Math.hypot(dx, dy) || 1;
          const nx = -dy / dist;
          const ny = dx / dist;
          const wave1 = Math.sin(this.angle * 3.2 + idx * 1.15) * 11;
          const wave2 = Math.cos(this.angle * 3.8 + idx * 1.55) * 9;
          const cp1x = this.x + dx * 0.34 + nx * wave1;
          const cp1y = this.y + dy * 0.34 + ny * wave1;
          const cp2x = this.x + dx * 0.68 - nx * wave2;
          const cp2y = this.y + dy * 0.68 - ny * wave2;
          ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, w.x, w.y);
          ctx.strokeStyle = 'rgba(232, 121, 249, 0.45)';
          ctx.lineWidth = 2.8;
          ctx.shadowColor = '#e879f9';
          ctx.shadowBlur = 8;
          ctx.stroke();
          ctx.shadowBlur = 0;

          ctx.beginPath();
          ctx.moveTo(this.x, this.y);
          ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, w.x, w.y);
          ctx.strokeStyle = '#f5d0fe';
          ctx.lineWidth = 1.1;
          ctx.stroke();
        } else {
          const midX = (this.x + w.x) / 2 + Math.cos(this.angle) * 6;
          const midY = (this.y + w.y) / 2 + Math.sin(this.angle) * 6;
          ctx.quadraticCurveTo(midX, midY, w.x, w.y);
          ctx.strokeStyle =
            w.activePulse > 0
              ? nodeColor
              : this.isNeon && gateActive
              ? 'rgba(34, 197, 94, 0.24)'
              : 'rgba(148, 163, 184, 0.13)';
          ctx.lineWidth = w.activePulse > 0 ? 1.8 : 1;
          ctx.stroke();
        }

        // Worker node circle
        ctx.beginPath();
        ctx.arc(w.x, w.y, 4 + w.activePulse * 2.5, 0, Math.PI * 2);
        ctx.fillStyle = nodeColor;
        ctx.shadowColor = nodeColor;
        ctx.shadowBlur = w.activePulse > 0 ? 12 : 4;
        ctx.fill();
        ctx.shadowBlur = 0;

        // Worker micro-label
        ctx.font = '600 7.5px "JetBrains Mono", monospace';
        ctx.fillStyle = '#94a3b8';
        ctx.textAlign = 'center';
        ctx.fillText(w.label, w.x, w.y - 7);

        // Live worker signal pill
        if (w.currentPill && !this.paused) {
          ctx.font = '500 8px "JetBrains Mono", monospace';
          const pWidth = ctx.measureText(w.currentPill).width + 10;
          ctx.fillStyle = 'rgba(10, 14, 22, 0.92)';
          ctx.strokeStyle = nodeColor;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.roundRect(w.x - pWidth / 2, w.y + 6, pWidth, 14, 4);
          ctx.fill();
          ctx.stroke();

          ctx.fillStyle = '#f8fafc';
          ctx.fillText(w.currentPill, w.x, w.y + 15.5);
        }
      });

      // 2. Selection / Hover / Drag Precision Halo
      if (isSelected || this.isDragged || isHovered) {
        ctx.beginPath();
        ctx.arc(this.x, this.y, this.radius + 16, 0, Math.PI * 2);
        ctx.strokeStyle = isSelected ? '#22d3ee' : this.accent;
        ctx.lineWidth = isSelected || this.isDragged ? 1.8 : 1.1;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 3. Radial 6-Gate Segmented Status Ring around Bot Hub
      const ringRadius = this.radius + 8;
      const segSpan = (Math.PI * 2) / 6;
      const gap = 0.14;
      for (let i = 0; i < 6; i++) {
        const startA = -Math.PI / 2 + i * segSpan + gap / 2;
        const endA = -Math.PI / 2 + (i + 1) * segSpan - gap / 2;
        const g = this.gates[i];
        const w = this.workers[i];

        let segColor = 'rgba(148, 163, 184, 0.22)';
        if (this.paused) {
          segColor = 'rgba(100, 116, 139, 0.35)';
        } else if (this.isNeon) {
          segColor = g && g.passed ? '#22c55e' : 'rgba(248, 113, 113, 0.55)';
        } else {
          segColor = w && w.activePulse > 0 ? this.accent : 'rgba(52, 211, 153, 0.55)';
        }

        ctx.beginPath();
        ctx.arc(this.x, this.y, ringRadius, startA, endA);
        ctx.strokeStyle = segColor;
        ctx.lineWidth = 3;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
      ctx.lineCap = 'butt';

      // 4. Central Bot Hub Core (Precision Hex for NEON-5/6, Circle for Bots 1-4)
      ctx.fillStyle = 'rgba(10, 15, 25, 0.96)';
      ctx.strokeStyle = this.paused ? '#64748b' : this.accent;
      ctx.lineWidth = isSelected ? 2.4 : 1.9;
      ctx.shadowColor = this.paused ? 'transparent' : this.accent;
      ctx.shadowBlur = this.isDragged || isSelected ? 18 : 10;

      if (this.isNeon) {
        this.drawHexagon(ctx, this.x, this.y, this.radius);
      } else {
        ctx.beginPath();
        ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2);
      }
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      // Inner Bot ID + Pair Ticker
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = this.paused ? '#94a3b8' : this.accent;
      ctx.font = '700 9.5px "JetBrains Mono", monospace';
      ctx.fillText(this.id, this.x, this.y - 4);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '600 7.5px "JetBrains Mono", monospace';
      ctx.fillText(this.pair.split('/')[0], this.x, this.y + 7);

      ctx.restore();

      // 5. Crisp Unboxed Name, State & Tabular PnL Readout Beneath Hub (Always Full Contrast)
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';

      ctx.font = '700 9.5px "Plus Jakarta Sans", sans-serif';
      ctx.fillStyle = this.paused ? '#94a3b8' : '#f1f5f9';
      ctx.fillText(this.name, this.x, this.y + 42);

      // State Line
      const displayState = this.paused ? 'PAUSED' : this.stateText;
      ctx.font = '600 8px "JetBrains Mono", monospace';
      if (this.paused) {
        ctx.fillStyle = '#f87171';
      } else if (displayState.startsWith('FILL') || displayState.startsWith('APPROVED')) {
        ctx.fillStyle = '#22c55e';
      } else if (displayState.startsWith('LOCK')) {
        ctx.fillStyle = '#f5c869';
      } else if (this.isNeon) {
        ctx.fillStyle = '#22d3ee';
      } else {
        ctx.fillStyle = '#94a3b8';
      }
      ctx.fillText(displayState, this.x, this.y + 53);

      // Tabular PnL + Gate/WR Readout Tag (Unboxed)
      const subTag = this.isNeon
        ? `${this.pnlText} · ${this.getPassedGateCount()}/6G`
        : `${this.pnlText} · ${this.winRateText}`;
      ctx.font = '600 8px "JetBrains Mono", monospace';
      ctx.fillStyle = this.paused ? '#64748b' : this.pnlPositive ? '#34d399' : '#f87171';
      ctx.fillText(subTag, this.x, this.y + 64);

      ctx.restore();
    }
  }

  // --- 5. BEACON (BINANCE ASSET CANDIDATE) ---
  class Beacon {
    constructor(data) {
      this.id = data.id || 'sig-' + Math.floor(Math.random() * 1000);
      this.symbol = data.symbol || 'SOL/USDT';
      this.score = typeof data.score === 'number' ? data.score : 0.75;
      this.xNorm = data.xNorm ?? 0.5;
      this.yNorm = data.yNorm ?? 0.5;
      this.worldX = 0;
      this.worldY = 0;
      this.isDragged = false;
      this.status = data.status || (this.score >= 0.62 ? 'LOCKED' : 'PEEKING');
      this.life = 1.0;
      this.ttl = 8.0;
      this.pulse = 0;
      this.strikeAnim = 0;
    }

    update(dt, w, h) {
      if (!this.isDragged) {
        this.worldX = this.xNorm * w;
        this.worldY = this.yNorm * h;
      }
      this.pulse += dt * 3.5;
      this.ttl -= dt * simulationPace;
      if (this.status === 'SKIPPED') {
        this.life = Math.max(0, this.life - dt * 1.5);
      } else if (this.status === 'CAPTURED') {
        this.strikeAnim = Math.min(1.0, this.strikeAnim + dt * 3);
        this.life = Math.max(0, this.life - dt * 2.0);
      } else {
        this.life = Math.min(1.0, this.ttl / 2.0);
      }
    }

    draw(ctx) {
      const px = this.worldX;
      const py = this.worldY;
      const alpha = Math.max(0, Math.min(1, this.life));

      ctx.save();
      ctx.globalAlpha = alpha;

      let col = '#38bdf8';
      if (this.status === 'LOCKED') col = '#f5c869';
      if (this.status === 'SKIPPED') col = '#ef4444';
      if (this.status === 'CAPTURED') col = '#34d399';

      if (this.status === 'LOCKED' || this.status === 'CAPTURED') {
        const ringR = 11 + (Math.sin(this.pulse) + 1) * 3.5;
        ctx.beginPath();
        ctx.arc(px, py, ringR, 0, Math.PI * 2);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();
      }

      const sz = 7.5;
      ctx.beginPath();
      ctx.moveTo(px, py - sz);
      ctx.lineTo(px + sz, py);
      ctx.lineTo(px, py + sz);
      ctx.lineTo(px - sz, py);
      ctx.closePath();
      ctx.fillStyle = 'rgba(11, 15, 24, 0.92)';
      ctx.strokeStyle = col;
      ctx.lineWidth = 1.5;
      ctx.shadowColor = col;
      ctx.shadowBlur = 8;
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      ctx.font = '600 8px "JetBrains Mono", monospace';
      ctx.fillStyle = col;
      ctx.textAlign = 'center';
      ctx.fillText(this.symbol, px, py - 11);

      ctx.font = '500 7.5px "JetBrains Mono", monospace';
      ctx.fillStyle = '#cbd5e1';
      ctx.fillText((this.score * 100).toFixed(0) + '%', px, py + 15);

      ctx.restore();
    }
  }

  function dedupeBotPairs() {
    const used = new Set();
    bots.forEach((b) => {
      let sym = String(b.pair || '').toUpperCase();
      if (!sym || used.has(sym)) {
        const nextAsset = CANDIDATE_ASSETS.find((a) => !used.has(`${a}/USDT`));
        sym = nextAsset ? `${nextAsset}/USDT` : sym || 'BTC/USDT';
        b.pair = sym;
      }
      used.add(sym);
    });
  }

  let cachedOneModelStatus = null;

  async function syncOneModelTelemetry() {
    try {
      const res = await fetch('/api/one-model/status');
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      cachedOneModelStatus = data;
      const bot = bots.find((b) => b.isOneModel || b.id === 'BOT-11');
      if (!bot) return;
      const eq = Number(data.account_equity || 10000);
      const pnl = eq - 10000;
      bot.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
      bot.pnlPositive = pnl >= 0;
      bot.winRateText = `${data.mode || 'PAPER'} · 2.0R`;
      if (Array.isArray(data.darwin_symbols) && data.darwin_symbols.length > 0) {
        const raw = String(data.darwin_symbols[0]).replace(/USDT$/i, '');
        bot.pair = `${raw}/USDT`;
        dedupeBotPairs();
      }
      if (Array.isArray(data.gates) && data.gates.length === 6) {
        bot.gates = data.gates.map((g) => ({ label: g.label, passed: Boolean(g.passed), detail: g.detail || '' }));
      }
      renderFleetRoster();
      if (selectedBotId === bot.id) renderInspector();
    } catch (_err) {
      // Fail-open if daemon offline
    }
  }

  async function openOneModelDashboard() {
    await syncOneModelTelemetry();
    const d = cachedOneModelStatus || {};
    const inp = d.inputs || {};
    const gates = d.gates || [];
    const fsm = d.fsm_states || {};
    const trades = d.recent_trades || [];

    let modal = document.getElementById('oneModelExclusiveDash');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'oneModelExclusiveDash';
      modal.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(4,8,18,0.86);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:20px;';
      document.body.appendChild(modal);
    }

    const gatesHtml = gates.map((g) => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:rgba(15,23,42,0.8);border:1px solid rgba(245,158,11,0.25);border-radius:8px;">
        <div><strong style="color:#f8fafc;font-size:12px;">${g.label}</strong><div style="color:#94a3b8;font-size:11px;">${g.detail}</div></div>
        <span style="padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:${g.passed ? 'rgba(34,197,94,0.18)' : 'rgba(248,113,113,0.18)'};color:${g.passed ? '#4ade80' : '#f87171'};">${g.passed ? 'PASS' : 'WAIT'}</span>
      </div>`).join('');

    const fsmHtml = Object.keys(fsm).length
      ? Object.entries(fsm).map(([sym, st]) => `
          <div style="padding:8px 10px;background:rgba(15,23,42,0.8);border:1px solid rgba(56,189,248,0.22);border-radius:8px;font-size:12px;">
            <strong style="color:#f59e0b;">${sym}</strong> · Context: <span style="color:#38bdf8;">${st.context}</span> · Stage: <span>${st.chain_stage}</span> · Setup: <strong style="color:#4ade80;">${st.setup_status}</strong> (${st.entry_path || 'NONE'})
          </div>`).join('')
      : '<div style="color:#94a3b8;font-size:12px;">Waiting for next Darwin scan cycle...</div>';

    const tradesHtml = trades.length
      ? trades.slice(0, 6).map((t) => `
          <div style="display:flex;justify-content:space-between;padding:6px 8px;border-bottom:1px solid rgba(148,163,184,0.12);font-size:11px;">
            <span>${t.symbol} · ${t.side} · ${t.strategy_tag}</span>
            <strong style="color:${Number(t.net_pnl) >= 0 ? '#4ade80' : '#f87171'};">${Number(t.net_pnl) >= 0 ? '+' : ''}$${Number(t.net_pnl).toFixed(2)} (${t.outcome})</strong>
          </div>`).join('')
      : '<div style="color:#94a3b8;font-size:12px;">No closed trades recorded yet.</div>';

    modal.innerHTML = `
      <div style="width:min(920px,96vw);max-height:88vh;overflow:auto;background:#0b1220;border:1px solid rgba(245,158,11,0.45);border-radius:14px;padding:20px;color:#e2e8f0;font-family:'JetBrains Mono',monospace;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid rgba(148,163,184,0.2);padding-bottom:12px;margin-bottom:16px;">
          <div>
            <div style="color:#f59e0b;font-size:11px;font-weight:700;letter-spacing:1px;">BOT-11 · EXCLUSIVE MTF FVG CHAIN DASHBOARD</div>
            <h2 style="margin:4px 0 0;font-size:18px;color:#fff;">ONE-MODEL (${d.mode || 'PAPER'}) · Equity: $${Number(d.account_equity || 10000).toFixed(2)}</h2>
          </div>
          <div style="display:flex;gap:8px;">
            <button id="btnRefreshOneModelDash" style="background:rgba(245,158,11,0.18);color:#fbbf24;border:1px solid rgba(245,158,11,0.45);border-radius:8px;padding:6px 12px;cursor:pointer;">Refresh</button>
            <button id="btnCloseOneModelDash" style="background:rgba(148,163,184,0.15);color:#e2e8f0;border:1px solid rgba(148,163,184,0.3);border-radius:8px;padding:6px 12px;cursor:pointer;">Close</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
          <div>
            <div style="color:#38bdf8;font-size:11px;font-weight:700;margin-bottom:8px;">INDEPENDENT BOT-11 PARAMETER DIALS & CONTROLS</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:11px;background:rgba(15,23,42,0.8);padding:12px;border-radius:8px;border:1px solid rgba(148,163,184,0.18);">
              <label>Risk %: <input id="b11RiskInput" type="number" step="0.25" min="0.25" max="3" value="${(d.config && d.config.risk_pct) || 1.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Target R: <input id="b11RewardInput" type="number" step="0.1" min="1.5" max="4" value="${(d.config && d.config.reward_multiple) || 2.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Max SL %: <input id="b11MaxSlInput" type="number" step="0.5" min="2" max="15" value="${(d.config && d.config.max_sl_pct) || 8.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Expiry Bars: <input id="b11ExpInput" type="number" step="1" min="4" max="48" value="${(d.config && d.config.max_pending_bars) || 12}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <div>Timeframes: <strong>${inp.timeframes || '1M / 1D / 4H'}</strong></div>
              <div>Strict Video: <strong>${inp.strict_video_mode ? 'TRUE' : 'FALSE (GUARDED)'}</strong></div>
              <button id="btnSaveOneModelCfg" style="grid-column:span 2;background:rgba(245,158,11,0.22);color:#fbbf24;border:1px solid rgba(245,158,11,0.55);border-radius:6px;padding:6px;cursor:pointer;font-weight:700;">Save BOT-11 Parameters</button>
              <div id="b11CfgMsg" style="grid-column:span 2;color:#4ade80;font-size:10px;"></div>
            </div>
            <div style="color:#38bdf8;font-size:11px;font-weight:700;margin:14px 0 8px;">LIVE OUTPUTS · DARWIN RING FSM</div>
            <div style="display:flex;flex-direction:column;gap:8px;">${fsmHtml}</div>
          </div>
          <div>
            <div style="color:#f59e0b;font-size:11px;font-weight:700;margin-bottom:8px;">6 EXCLUSIVE MTF FVG GATES</div>
            <div style="display:flex;flex-direction:column;gap:8px;">${gatesHtml}</div>
            <div style="color:#4ade80;font-size:11px;font-weight:700;margin:14px 0 8px;">RECENT PAPER/LIVE TRADES (UNIFIED LEDGER)</div>
            <div style="background:rgba(15,23,42,0.8);border-radius:8px;padding:8px;border:1px solid rgba(148,163,184,0.18);">${tradesHtml}</div>
          </div>
        </div>
      </div>`;

    modal.style.display = 'flex';
    const btnClose = document.getElementById('btnCloseOneModelDash');
    if (btnClose) btnClose.onclick = () => { modal.style.display = 'none'; };
    const btnRef = document.getElementById('btnRefreshOneModelDash');
    if (btnRef) btnRef.onclick = () => openOneModelDashboard();
    const btnSave11 = document.getElementById('btnSaveOneModelCfg');
    if (btnSave11) btnSave11.onclick = async () => {
      const r = await fetch('/api/one-model/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          risk_pct: Number(document.getElementById('b11RiskInput').value),
          reward_multiple: Number(document.getElementById('b11RewardInput').value),
          max_sl_pct: Number(document.getElementById('b11MaxSlInput').value),
          max_pending_bars: Number(document.getElementById('b11ExpInput').value),
        }),
      });
      const res = await r.json();
      const msg = document.getElementById('b11CfgMsg');
      if (msg) msg.textContent = res.ok ? 'Saved to data/one_model_config.json' : (res.error || 'Error');
    };
  }

  let cachedBot12Status = null;

  async function syncBot12Telemetry() {
    try {
      const res = await fetch('/api/bot12/status');
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.ok) return;
      cachedBot12Status = data;
      const bot = bots.find((b) => b.isOrderflow || b.id === 'BOT-12');
      if (!bot) return;
      const eq = Number(data.account_equity || 10000);
      const pnl = eq - 10000;
      bot.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
      bot.pnlPositive = pnl >= 0;
      bot.winRateText = `${data.mode || 'PAPER'} · 3.0R`;
      if (Array.isArray(data.darwin_symbols) && data.darwin_symbols.length > 0) {
        const raw = String(data.darwin_symbols[0]).replace(/USDT$/i, '');
        bot.pair = `${raw}/USDT`;
        dedupeBotPairs();
      }
      if (Array.isArray(data.gates) && data.gates.length === 6) {
        bot.gates = data.gates.map((g) => ({ label: g.label, passed: Boolean(g.passed), detail: g.detail || '' }));
      }
      renderFleetRoster();
      if (selectedBotId === bot.id) renderInspector();
    } catch (_err) {
      // Fail-open
    }
  }

  async function openBot12Dashboard() {
    await syncBot12Telemetry();
    const d = cachedBot12Status || {};
    const inp = d.inputs || {};
    const gates = d.gates || [];
    const fsm = d.fsm_states || {};
    const trades = d.recent_trades || [];

    let modal = document.getElementById('bot12OrderflowDash');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'bot12OrderflowDash';
      modal.style.cssText = 'position:fixed;inset:0;z-index:9999;background:rgba(4,8,18,0.88);backdrop-filter:blur(8px);display:flex;align-items:center;justify-content:center;padding:20px;';
      document.body.appendChild(modal);
    }

    const gatesHtml = gates.map((g) => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:rgba(15,23,42,0.85);border:1px solid rgba(26,92,200,0.35);border-radius:8px;">
        <div><strong style="color:#f8fafc;font-size:12px;">${g.label}</strong><div style="color:#94a3b8;font-size:11px;">${g.detail}</div></div>
        <span style="padding:2px 8px;border-radius:999px;font-size:10px;font-weight:700;background:${g.passed ? 'rgba(34,197,94,0.18)' : 'rgba(248,113,113,0.18)'};color:${g.passed ? '#4ade80' : '#f87171'};">${g.passed ? 'PASS' : 'WAIT'}</span>
      </div>`).join('');

    const fsmHtml = Object.keys(fsm).length
      ? Object.entries(fsm).map(([sym, st]) => `
          <div style="padding:8px 10px;background:rgba(15,23,42,0.85);border:1px solid rgba(99,179,255,0.28);border-radius:8px;font-size:11px;">
            <strong style="color:#63b3ff;">${sym}</strong> · Mode: <span style="color:#fbbf24;">${st.mode}</span> · Status: <strong style="color:#4ade80;">${st.setup_status}</strong> · Traps: <strong>${st.trap_count || 0}×</strong>
            <div style="color:#94a3b8;margin-top:3px;">5m Swing: ${st.swing_low || '--'} · HVN: ${st.hvn_level || '--'}</div>
          </div>`).join('')
      : '<div style="color:#94a3b8;font-size:12px;">Scanning Darwin MICRO ring...</div>';

    const tradesHtml = trades.length
      ? trades.slice(0, 6).map((t) => `
          <div style="display:flex;justify-content:space-between;padding:6px 8px;border-bottom:1px solid rgba(148,163,184,0.12);font-size:11px;">
            <span>${t.symbol} · ${t.side} · ${t.strategy_tag}</span>
            <strong style="color:${Number(t.net_pnl) >= 0 ? '#4ade80' : '#f87171'};">${Number(t.net_pnl) >= 0 ? '+' : ''}$${Number(t.net_pnl).toFixed(2)} (${t.outcome})</strong>
          </div>`).join('')
      : '<div style="color:#94a3b8;font-size:12px;">No closed trades recorded yet.</div>';

    modal.innerHTML = `
      <div style="width:min(960px,96vw);max-height:90vh;overflow:auto;background:#0b1220;border:1px solid rgba(26,92,200,0.6);border-radius:14px;padding:20px;color:#e2e8f0;font-family:'JetBrains Mono',monospace;">
        <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid rgba(148,163,184,0.2);padding-bottom:12px;margin-bottom:16px;">
          <div>
            <div style="color:#63b3ff;font-size:11px;font-weight:700;letter-spacing:1px;">BOT-12 · EXCLUSIVE ORDERFLOW DOUBLE-TRAP & HVN ABSORPTION DASHBOARD</div>
            <h2 style="margin:4px 0 0;font-size:18px;color:#fff;">ORDERFLOW (${d.mode || 'PAPER'}) · Equity: $${Number(d.account_equity || 10000).toFixed(2)}</h2>
          </div>
          <div style="display:flex;gap:8px;">
            <a href="/orderflow-terminal" target="_blank" style="background:#1a5cc8;color:#fff;text-decoration:none;border-radius:8px;padding:6px 12px;font-size:12px;font-weight:700;">Open 3-Pane Orderflow Terminal ↗</a>
            <button id="btnRefreshBot12Dash" style="background:rgba(99,179,255,0.18);color:#63b3ff;border:1px solid rgba(99,179,255,0.45);border-radius:8px;padding:6px 12px;cursor:pointer;">Refresh</button>
            <button id="btnCloseBot12Dash" style="background:rgba(148,163,184,0.15);color:#e2e8f0;border:1px solid rgba(148,163,184,0.3);border-radius:8px;padding:6px 12px;cursor:pointer;">Close</button>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;">
          <div>
            <div style="color:#63b3ff;font-size:11px;font-weight:700;margin-bottom:8px;">INDEPENDENT BOT-12 PARAMETER DIALS & CONTROLS</div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;font-size:11px;background:rgba(15,23,42,0.85);padding:12px;border-radius:8px;border:1px solid rgba(148,163,184,0.18);">
              <label>Risk %: <input id="b12RiskInput" type="number" step="0.25" min="0.25" max="3" value="${(d.config && d.config.risk_pct) || 1.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Target R: <input id="b12RewardInput" type="number" step="0.1" min="1.5" max="5" value="${(d.config && d.config.reward_multiple) || 3.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Min Traps: <input id="b12TrapInput" type="number" step="1" min="1" max="5" value="${(d.config && d.config.min_trap_prints) || 2}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <label>Max Lev: <input id="b12LevInput" type="number" step="0.5" min="1" max="10" value="${(d.config && d.config.max_leverage) || 5.0}" style="width:60px;background:#0f172a;color:#fff;border:1px solid #475569;border-radius:4px;padding:2px 4px;"></label>
              <div>Timeframe: <strong>${inp.timeframe || '5m + Bubbles'}</strong></div>
              <div>Max SL: <strong>${inp.max_sl_pct || '5.0%'}</strong></div>
              <div style="grid-column:span 2;">Modes: <strong>${inp.strategy_modes || 'SHORT 2x Failed Buyer / LONG HVN Absorb'}</strong></div>
              <button id="btnSaveBot12Cfg" style="grid-column:span 2;background:rgba(26,92,200,0.35);color:#93c5fd;border:1px solid rgba(99,179,255,0.55);border-radius:6px;padding:6px;cursor:pointer;font-weight:700;">Save BOT-12 Parameters</button>
              <div id="b12CfgMsg" style="grid-column:span 2;color:#4ade80;font-size:10px;"></div>
            </div>
            <div style="color:#63b3ff;font-size:11px;font-weight:700;margin:14px 0 8px;">LIVE OUTPUTS · DARWIN POOL FSM</div>
            <div style="display:flex;flex-direction:column;gap:8px;">${fsmHtml}</div>
          </div>
          <div>
            <div style="color:#fbbf24;font-size:11px;font-weight:700;margin-bottom:8px;">6 EXCLUSIVE ORDERFLOW ABSORPTION GATES</div>
            <div style="display:flex;flex-direction:column;gap:8px;">${gatesHtml}</div>
            <div style="color:#4ade80;font-size:11px;font-weight:700;margin:14px 0 8px;">RECENT PAPER/LIVE TRADES (UNIFIED LEDGER)</div>
            <div style="background:rgba(15,23,42,0.85);border-radius:8px;padding:8px;border:1px solid rgba(148,163,184,0.18);">${tradesHtml}</div>
          </div>
        </div>
      </div>`;

    modal.style.display = 'flex';
    const btnClose = document.getElementById('btnCloseBot12Dash');
    if (btnClose) btnClose.onclick = () => { modal.style.display = 'none'; };
    const btnRef = document.getElementById('btnRefreshBot12Dash');
    if (btnRef) btnRef.onclick = () => openBot12Dashboard();
    const btnSave12 = document.getElementById('btnSaveBot12Cfg');
    if (btnSave12) btnSave12.onclick = async () => {
      const r = await fetch('/api/bot12/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          risk_pct: Number(document.getElementById('b12RiskInput').value),
          reward_multiple: Number(document.getElementById('b12RewardInput').value),
          min_trap_prints: Number(document.getElementById('b12TrapInput').value),
          max_leverage: Number(document.getElementById('b12LevInput').value),
        }),
      });
      const res = await r.json();
      const msg = document.getElementById('b12CfgMsg');
      if (msg) msg.textContent = res.ok ? 'Saved to data/bot12_config.json' : (res.error || 'Error');
    };
  }

  // --- 6. TOPOLOGY, CONSTELLATION GEOMETRY & FLEET ROSTER ---
  function initBots(count) {
    const validCount = count === 3 || count === 4 || count === 6 ? count : 7;
    botsCount = validCount;
    const prevPaused = new Map(bots.map((b) => [b.id, b.paused]));

    const cfgList =
      validCount === 3
        ? DEFAULT_BOTS_3
        : validCount === 4
        ? DEFAULT_BOTS_4
        : validCount === 6
        ? DEFAULT_BOTS_6
        : DEFAULT_BOTS_7;
    bots = cfgList.map((cfg) => {
      const node = new BotNode(cfg, 0, 0);
      if (prevPaused.has(node.id)) {
        node.paused = Boolean(prevPaused.get(node.id));
      }
      return node;
    });

    // Re-apply cached live NEON telemetry immediately if available
    if (cachedNeonOverview || cachedNeonEquity) {
      applyNeonTelemetryToBots(cachedNeonOverview, cachedNeonEquity);
    }

    // If selected bot was removed by shrinking fleet, close inspector
    if (selectedBotId && !bots.some((b) => b.id === selectedBotId)) {
      closeInspector();
    }

    // Enforce unique asset pair per bot (if one bot focuses BTC, others focus distinct assets)
    dedupeBotPairs();
    syncOneModelTelemetry();
    syncBot12Telemetry();
    syncAlphaBrainTelemetry();

    updateFleetControlsUI();
    updateSwarmSummary();
    renderFleetRoster();
    renderInspector();
  }

  async function syncAlphaBrainTelemetry() {
    const bot = bots.find((b) => b.isAlphaBrain || b.id === 'BOT-13');
    if (!bot) return;
    try {
      const res = await fetch('/api/alpha/state', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data) return;

      const s1p = data.sleeve_1_paper || {};
      const sov = data.sovereign_learner || {};
      const ml = data.meta_labeler_rd || {};
      const nm = data.neural_mastery || {};
      const fwd = data.shadow_audit_forward || {};

      const initEq = Number(s1p.initial_equity_usd || 200);
      const mtmEq = Number(s1p.mtm_equity_usd || initEq);
      const pnl = mtmEq - initEq;
      const openPos = Array.isArray(s1p.open_positions) ? s1p.open_positions : [];
      const closedCnt = Number(s1p.total_closed_trades || 0);

      bot.pnlText = `${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}`;
      bot.pnlPositive = pnl >= 0;
      bot.winRateText = closedCnt > 0
        ? `WR ${s1p.win_rate_pct || '0'}% · ${openPos.length} OPEN`
        : `SLV-1 · ${openPos.length} OPEN`;

      const macroReg = sov.current_macro_regime || 'REGIME';
      bot.role = `Sovereign Meta-Brain · ${macroReg}`;

      if (openPos.length > 0) {
        const topP = openPos[0];
        bot.pair = fmtPair(topP.symbol);
        const ep = Number(topP.entry_price || 0);
        const sl = Number(topP.stop_loss || 0);
        const dist = Math.abs(ep - sl);
        const tpEst = topP.side === 'LONG' ? ep + dist * 2 : Math.max(0.0001, ep - dist * 2);
        bot.bracket = {
          side: topP.side,
          entry_price: ep,
          be_lock_price: ep,
          stop_loss: sl,
          take_profit: tpEst,
          notional_usd: Number(topP.notional_usd || 0)
        };
      } else {
        bot.bracket = null;
      }

      const fwdGate = (fwd.promotion_gate && fwd.promotion_gate.status) || 'SHADOW';
      const fwdN = Number(fwd.trades || 0);
      const parityPct = Number(nm.live_paper_parity_pct || 100);
      const learnedN = Number(sov.total_trades_learned || 0);

      bot.gates = [
        {
          key: 'REGIME',
          label: 'Worker 1 · BTC 20d Macro Sensor',
          passed: macroReg !== 'UNKNOWN',
          detail: `Regime: ${macroReg} (causal 20d SMA ±2% band)`
        },
        {
          key: 'BAYES',
          label: 'Worker 2 · Bayesian Meta-Allocator',
          passed: learnedN > 0,
          detail: `${learnedN} settled trades learned (${sov.mode || 'V2'})`
        },
        {
          key: 'SLEEVE1',
          label: 'Worker 3 · Sleeve-1 Vol-Parity Paper',
          passed: openPos.length > 0 || closedCnt > 0,
          detail: `MTM $${mtmEq.toFixed(2)} (${s1p.net_return_pct || '0.00'}%) · DD ${s1p.max_drawdown_pct || '0.00'}%`
        },
        {
          key: 'META',
          label: 'Worker 4 · Purged Meta-Labeler R&D',
          passed: Boolean(ml.available),
          detail: ml.available
            ? `2y OOS: ${ml.oos_taken || 0}/${ml.oos_candidates || 0} taken (Brier ${ml.brier_score ?? '--'})`
            : 'Standby (runs on 5m cycle)'
        },
        {
          key: 'SAFETY',
          label: 'Worker 5 · L2 Slip + 8h Funding Realism',
          passed: !Boolean(nm.parity_drift_flagged) && parityPct >= 85,
          detail: `Parity ${parityPct.toFixed(1)}% · Fees $${s1p.total_fees_usd || '0'} + Slip $${s1p.total_slippage_usd || '0'}`
        },
        {
          key: 'SHADOW',
          label: 'Worker 6 · Dual-Track Shadow Auditor',
          passed: fwdGate === 'PASS_SHADOW_READY_FOR_CANARY' || fwdN >= 0,
          detail: `Track A: ${fwdN}/30 forward trades (${fwdGate})`
        }
      ];

      if (!bot.paused) {
        bot.workers.forEach((w, idx) => {
          if (bot.gates[idx] && bot.gates[idx].passed) {
            w.activePulse = 0.8;
          }
        });
      }

      updateSwarmSummary();
      renderFleetRoster();
      if (selectedBotId === bot.id) renderInspector();
    } catch (_err) {
      // Fail-open standby
    }
  }

  function updateFleetControlsUI() {
    [7, 6, 4, 3].forEach((n) => {
      const btn = document.getElementById(`btnFleet${n}`);
      if (btn) btn.classList.toggle('active', botsCount === n);
    });
  }

  function updateSwarmSummary() {
    const activeCount = bots.filter((b) => !b.paused).length;
    const workersCount = bots.length * 6;
    const summaryEl = document.getElementById('swarmSummary');
    if (summaryEl) {
      const pausedSuffix = activeCount < bots.length ? ` · ${bots.length - activeCount} paused` : '';
      summaryEl.textContent = `${bots.length} bots · ${workersCount} agent workers${pausedSuffix}`;
    }

    const topbarText = document.getElementById('topbar-swarm-pill-text');
    if (topbarText) {
      topbarText.textContent = `${bots.length} BOTS · ${workersCount} WORKERS`;
    }
    const topbarPill = document.getElementById('topbar-swarm-pill');
    if (topbarPill) {
      topbarPill.title = `Click to focus Neural Swarm Deck (${bots.length} Bots · ${workersCount} Agent Workers)`;
    }
  }

  function getConstellationCoords(w, h, count) {
    if (count === 3) {
      return [
        { x: w * 0.50, y: h * 0.30 },
        { x: w * 0.27, y: h * 0.68 },
        { x: w * 0.73, y: h * 0.68 }
      ];
    }
    if (count === 4) {
      return [
        { x: w * 0.28, y: h * 0.31 },
        { x: w * 0.72, y: h * 0.31 },
        { x: w * 0.28, y: h * 0.69 },
        { x: w * 0.72, y: h * 0.69 }
      ];
    }
    if (count >= 13) {
      // Balanced 7 + 6 Constellation for 13 Bots (78 agent workers)
      return [
        { x: w * 0.08, y: h * 0.28 },
        { x: w * 0.22, y: h * 0.28 },
        { x: w * 0.36, y: h * 0.28 },
        { x: w * 0.50, y: h * 0.28 },
        { x: w * 0.64, y: h * 0.28 },
        { x: w * 0.78, y: h * 0.28 },
        { x: w * 0.92, y: h * 0.28 },
        { x: w * 0.13, y: h * 0.71 },
        { x: w * 0.278, y: h * 0.71 },
        { x: w * 0.426, y: h * 0.71 },
        { x: w * 0.574, y: h * 0.71 },
        { x: w * 0.722, y: h * 0.71 },
        { x: w * 0.87, y: h * 0.71 }
      ];
    }
    if (count >= 12) {
      // Balanced 6x2 Constellation for 12 Bots (72 agent workers)
      return [
        { x: w * 0.09, y: h * 0.28 },
        { x: w * 0.254, y: h * 0.28 },
        { x: w * 0.418, y: h * 0.28 },
        { x: w * 0.582, y: h * 0.28 },
        { x: w * 0.746, y: h * 0.28 },
        { x: w * 0.91, y: h * 0.28 },
        { x: w * 0.09, y: h * 0.71 },
        { x: w * 0.254, y: h * 0.71 },
        { x: w * 0.418, y: h * 0.71 },
        { x: w * 0.582, y: h * 0.71 },
        { x: w * 0.746, y: h * 0.71 },
        { x: w * 0.91, y: h * 0.71 }
      ];
    }
    if (count >= 11) {
      // Balanced 6 + 5 Constellation for 11 Bots (66 agent workers)
      return [
        { x: w * 0.09, y: h * 0.28 },
        { x: w * 0.254, y: h * 0.28 },
        { x: w * 0.418, y: h * 0.28 },
        { x: w * 0.582, y: h * 0.28 },
        { x: w * 0.746, y: h * 0.28 },
        { x: w * 0.91, y: h * 0.28 },
        { x: w * 0.14, y: h * 0.71 },
        { x: w * 0.32, y: h * 0.71 },
        { x: w * 0.50, y: h * 0.71 },
        { x: w * 0.68, y: h * 0.71 },
        { x: w * 0.86, y: h * 0.71 }
      ];
    }
    if (count >= 10) {
      // Balanced 5x2 Constellation for 10 Bots (60 agent workers)
      return [
        { x: w * 0.11, y: h * 0.29 },
        { x: w * 0.305, y: h * 0.29 },
        { x: w * 0.50, y: h * 0.29 },
        { x: w * 0.695, y: h * 0.29 },
        { x: w * 0.89, y: h * 0.29 },
        { x: w * 0.11, y: h * 0.70 },
        { x: w * 0.305, y: h * 0.70 },
        { x: w * 0.50, y: h * 0.70 },
        { x: w * 0.695, y: h * 0.70 },
        { x: w * 0.89, y: h * 0.70 }
      ];
    }
    if (count >= 8) {
      // Balanced 4x2 Constellation for 8 Bots (48 agent workers)
      return [
        { x: w * 0.14, y: h * 0.29 },
        { x: w * 0.38, y: h * 0.29 },
        { x: w * 0.62, y: h * 0.29 },
        { x: w * 0.86, y: h * 0.29 },
        { x: w * 0.14, y: h * 0.70 },
        { x: w * 0.38, y: h * 0.70 },
        { x: w * 0.62, y: h * 0.70 },
        { x: w * 0.86, y: h * 0.70 }
      ];
    }
    if (count === 7) {
      // Balanced 4 + 3 Constellation for 7 Bots (42 agent workers)
      return [
        { x: w * 0.14, y: h * 0.29 },
        { x: w * 0.38, y: h * 0.29 },
        { x: w * 0.62, y: h * 0.29 },
        { x: w * 0.86, y: h * 0.29 },
        { x: w * 0.23, y: h * 0.70 },
        { x: w * 0.50, y: h * 0.70 },
        { x: w * 0.77, y: h * 0.70 }
      ];
    }
    // Balanced 3x2 Constellation for 6 Bots (with unobstructed breathing room for 36 workers)
    return [
      { x: w * 0.19, y: h * 0.29 },
      { x: w * 0.50, y: h * 0.29 },
      { x: w * 0.81, y: h * 0.29 },
      { x: w * 0.19, y: h * 0.70 },
      { x: w * 0.50, y: h * 0.70 },
      { x: w * 0.81, y: h * 0.70 }
    ];
  }

  function renderFleetRoster() {
    const bar = document.getElementById('swarmRosterBar');
    if (!bar) return;

    bar.className = `swarm-roster-bar fleet-${bots.length}`;
    bar.innerHTML = bots
      .map((bot) => {
        const isSelected = selectedBotId === bot.id;
        const stateLabel = bot.paused
          ? 'PAUSED'
          : bot.stateText.startsWith('APPROVED') || bot.stateText.startsWith('FILL')
          ? 'ACTIVE'
          : bot.stateText.startsWith('LOCK')
          ? 'LOCKED'
          : bot.isNeon
          ? `${bot.getPassedGateCount()}/6G`
          : bot.isHvn
          ? bot.stateText
          : 'HUNTING';

        const stateCls = bot.paused
          ? 'state-paused'
          : stateLabel === 'ACTIVE'
          ? 'state-live'
          : stateLabel === 'LOCKED'
          ? 'state-lock'
          : '';

        const metricColor = bot.paused ? '' : bot.pnlPositive ? 'text-pos' : 'text-neg';

        return `<div class="swarm-roster-cell ${isSelected ? 'selected' : ''} ${bot.paused ? 'paused' : ''}" role="listitem" data-bot-id="${bot.id}" style="--bot-accent: ${bot.accent};">
          <div class="roster-top">
            <span class="roster-name-wrap">
              <span class="roster-swatch"></span>
              <span class="roster-name">${bot.id} · ${bot.name}</span>
            </span>
            <span class="roster-state ${stateCls}">${stateLabel}</span>
          </div>
          <div class="roster-mid">
            <span class="roster-role">${bot.role}</span>
            <span class="roster-metric ${metricColor}">${bot.pnlText}</span>
          </div>
          <div class="roster-actions">
            <button type="button" class="roster-btn" data-action="focus" data-bot-id="${bot.id}">Focus</button>
            <button type="button" class="roster-btn ${bot.paused ? 'is-paused' : ''}" data-action="pause" data-bot-id="${bot.id}">${bot.paused ? 'Resume' : 'Pause'}</button>
          </div>
        </div>`;
      })
      .join('');
  }

  // --- 7. BOT INSPECTOR DRAWER & CAMERA FOCUS ---
  function selectBot(botId) {
    const bot = bots.find((b) => b.id === botId);
    if (!bot) {
      closeInspector();
      return;
    }
    selectedBotId = bot.id;
    const drawer = document.getElementById('swarmInspector');
    if (drawer) {
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
    }
    renderInspector();
    renderFleetRoster();
  }

  function closeInspector() {
    selectedBotId = null;
    const drawer = document.getElementById('swarmInspector');
    if (drawer) {
      drawer.classList.remove('open');
      drawer.setAttribute('aria-hidden', 'true');
    }
    renderFleetRoster();
  }

  function renderInspector() {
    const drawer = document.getElementById('swarmInspector');
    if (!drawer || !selectedBotId) return;
    const bot = bots.find((b) => b.id === selectedBotId);
    if (!bot) {
      closeInspector();
      return;
    }

    const setEl = (id, text) => {
      const el = document.getElementById(id);
      if (el) el.textContent = text;
    };

    setEl('inspectorKicker', `${bot.id} · ${bot.name}${bot.paused ? ' (PAUSED)' : ''}`);
    const kicker = document.getElementById('inspectorKicker');
    if (kicker) kicker.style.color = bot.paused ? '#94a3b8' : bot.accent;

    setEl('inspectorRole', `${bot.role} · ${bot.stateText}`);
    setEl('inspectorPair', bot.pair);

    const pnlEl = document.getElementById('inspectorPnl');
    if (pnlEl) {
      pnlEl.textContent = bot.pnlText;
      pnlEl.className = `inspector-metric-val ${bot.pnlPositive ? 'text-pos' : 'text-neg'}`;
    }

    setEl(
      'inspectorWinRate',
      bot.isNeon && bot.convictionPct > 0 ? `${bot.winRateText} · ${bot.convictionPct}%` : bot.winRateText
    );

    const gatesTitle = document.getElementById('inspectorGatesTitle');
    const gatesSummary = document.getElementById('inspectorGatesSummary');
    const gatesList = document.getElementById('inspectorGatesList');

    if (gatesTitle) {
      gatesTitle.textContent = bot.isNeon
        ? '6 Institutional NEON Gates'
        : bot.isHvn
        ? '6 HVN-ABS Pipeline Stages'
        : bot.isOneModel
        ? '6 MTF FVG Chain Gates'
        : bot.isOrderflow
        ? '6 Orderflow Absorption Gates'
        : bot.isAlphaBrain
        ? '6 ALPHA Brain Actual Workers'
        : '6 Satellite Worker Stages';
    }
    if (gatesSummary) {
      gatesSummary.textContent = (bot.isNeon || bot.isHvn || bot.isOneModel || bot.isOrderflow || bot.isAlphaBrain)
        ? `${bot.getPassedGateCount()} / 6 Passed`
        : bot.paused
        ? 'Paused'
        : '6 / 6 Active';
    }

    if (gatesList) {
      gatesList.innerHTML = bot.gates
        .map((g) => {
          const stCls = bot.paused ? 'idle' : g.passed ? 'pass' : 'fail';
          const stTxt = bot.paused ? 'PAUSED' : (bot.isNeon || bot.isHvn || bot.isOneModel || bot.isOrderflow || bot.isAlphaBrain) ? (g.passed ? 'PASS' : 'GATED') : 'ACTIVE';
          return `<div class="inspector-gate-row">
            <div class="inspector-gate-left">
              <span class="inspector-gate-name">${g.label}</span>
              <span class="inspector-gate-detail" title="${g.detail}">${g.detail}</span>
            </div>
            <span class="inspector-gate-state ${stCls}">${stTxt}</span>
          </div>`;
        })
        .join('');
    }

    // Active Exact-Decimal Bracket Blueprint (when present on NEON-5 / NEON-6)
    const bracketBox = document.getElementById('inspectorBracketBox');
    const bracketSide = document.getElementById('inspectorBracketSide');
    const bracketGrid = document.getElementById('inspectorBracketGrid');
    if (bracketBox && bracketGrid) {
      if (bot.bracket) {
        const t = bot.bracket;
        bracketBox.style.display = 'flex';
        if (bracketSide) {
          bracketSide.textContent = `${t.side} · ${t.notional_usd ? `$${Number(t.notional_usd).toFixed(0)}` : '2.0R'}`;
          bracketSide.style.color = t.side === 'LONG' ? '#22c55e' : '#f87171';
        }
        bracketGrid.innerHTML = `
          <div class="inspector-bracket-cell"><span>Entry</span><strong>${fmtPrice(t.entry_price)}</strong></div>
          <div class="inspector-bracket-cell"><span>BE Lock</span><strong>${fmtPrice(t.be_lock_price)}</strong></div>
          <div class="inspector-bracket-cell"><span>Stop Loss</span><strong class="text-neg">${fmtPrice(t.stop_loss)}</strong></div>
          <div class="inspector-bracket-cell"><span>Take Profit</span><strong class="text-pos">${fmtPrice(t.take_profit)}</strong></div>
        `;
      } else {
        bracketBox.style.display = 'none';
      }
    }

    const pauseBtn = document.getElementById('btnInspectorPause');
    if (pauseBtn) {
      pauseBtn.textContent = bot.paused ? 'Resume Bot' : 'Pause Bot';
      pauseBtn.classList.toggle('accent-alpha', bot.paused);
    }

    const openNeonBtn = document.getElementById('btnInspectorOpenNeon');
    const syncNeonBtn = document.getElementById('btnInspectorSyncNeon');
    if (openNeonBtn) {
      openNeonBtn.style.display = 'inline-flex';
      const idUpper = String(bot.id || '').toUpperCase();
      const nameUpper = String(bot.name || '').toUpperCase();
      if (idUpper === 'BOT-05' || nameUpper === 'NEON-5') {
        openNeonBtn.textContent = 'Open Bot 5 (NEON-5)';
      } else if (idUpper === 'BOT-06' || nameUpper === 'NEON-6') {
        openNeonBtn.textContent = 'Open Bot 6 (NEON-6)';
      } else if (bot.isNeon || idUpper.includes('NEON') || nameUpper.includes('NEON')) {
        openNeonBtn.textContent = 'Open NEON';
      } else if (bot.isHvn || idUpper.includes('BOT-07') || nameUpper.includes('HVN')) {
        openNeonBtn.textContent = 'Open HVN Engine';
      } else if (bot.isBot09 || idUpper.includes('BOT-09') || nameUpper.includes('SIGMA')) {
        openNeonBtn.textContent = 'Open Sigma-Stat House';
      } else if (bot.isBot10 || idUpper.includes('BOT-10') || nameUpper.includes('WHALE')) {
        openNeonBtn.textContent = 'Open Whale-Flow House';
      } else if (idUpper.includes('BOT-08') || nameUpper.includes('KRONOS')) {
        openNeonBtn.textContent = 'Open Neural Forecaster';
      } else if (idUpper.includes('SCALP') || nameUpper.includes('LIGHTNING')) {
        openNeonBtn.textContent = 'Open Lightning';
      } else if (idUpper.includes('TIGER') || nameUpper.includes('TIGER')) {
        openNeonBtn.textContent = 'Open Tiger V3';
      } else if (bot.isOneModel || idUpper.includes('BOT-11') || nameUpper.includes('ONE-MODEL')) {
        openNeonBtn.textContent = 'Open MTF FVG Dash';
      } else if (bot.isOrderflow || idUpper.includes('BOT-12') || nameUpper.includes('ORDERFLOW')) {
        openNeonBtn.textContent = 'Open Orderflow Dash';
      } else if (bot.isAlphaBrain || idUpper.includes('BOT-13') || nameUpper.includes('ALPHA')) {
        openNeonBtn.textContent = 'Open ALPHA Brain ↗';
      } else if (idUpper.includes('STORM') || nameUpper.includes('STORM')) {
        openNeonBtn.textContent = 'Open Storm';
      } else {
        openNeonBtn.textContent = 'Open Macro';
      }
    }
    if (syncNeonBtn) syncNeonBtn.style.display = 'inline-flex';
  }

  function focusBot(botId) {
    const bot = bots.find((b) => b.id === botId);
    if (!bot || !canvas) return;
    selectBot(bot.id);

    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width || 900;
    const cssH = rect.height || 430;
    // Offset horizontal center slightly left when inspector drawer is open on desktop
    const drawerOffset = cssW > 760 ? 160 : 0;
    const targetZoom = 1.38;
    const centerX = (cssW - drawerOffset) * 0.5;
    const centerY = cssH * 0.5;

    cameraTarget = {
      zoom: targetZoom,
      panX: centerX - bot.x * targetZoom,
      panY: centerY - bot.y * targetZoom
    };
  }

  function toggleBotPaused(botId, forcedState) {
    const bot = bots.find((b) => b.id === botId);
    if (!bot) return;
    bot.paused = typeof forcedState === 'boolean' ? forcedState : !bot.paused;
    updateSwarmSummary();
    renderFleetRoster();
    if (selectedBotId === bot.id) {
      renderInspector();
    }
  }

  // --- 8. LIVE NEON TELEMETRY SYNC FOR BOT-05 & BOT-06 ---
  function applyNeonTelemetryToBots(overview, equityPayload) {
    const bot5 = bots.find((b) => b.id === 'BOT-05');
    const bot6 = bots.find((b) => b.id === 'BOT-06');
    if (!bot5 && !bot6) return;

    const evals = (overview && overview.live_scanner && Array.isArray(overview.live_scanner.evaluations))
      ? overview.live_scanner.evaluations
      : [];
    const sortedEvals = [...evals].sort((a, b) => {
      if (Boolean(b.approved) !== Boolean(a.approved)) return b.approved ? 1 : -1;
      return (b.conviction_pct || 0) - (a.conviction_pct || 0);
    });

    const topEval = sortedEvals[0] || null;
    const makerEval =
      sortedEvals.find((ev) => ev.ticket && (!topEval || ev.symbol !== topEval.symbol)) ||
      sortedEvals[1] ||
      topEval;

    const eqSummary = equityPayload && equityPayload.summary ? equityPayload.summary : null;
    const auditNeon = overview && overview.forensic_audit && overview.forensic_audit.neon_counterfactual
      ? overview.forensic_audit.neon_counterfactual
      : null;

    if (bot5) {
      if (topEval) {
        bot5.pair = fmtPair(topEval.symbol);
        bot5.convictionPct = Number(topEval.conviction_pct || 0);
        bot5.vetoReason = topEval.veto_reason || '';
        bot5.bracket = topEval.ticket || null;
        if (Array.isArray(topEval.gates) && topEval.gates.length === 6) {
          bot5.gates = topEval.gates.map((g) => ({
            key: g.gate,
            label: g.gate,
            passed: Boolean(g.passed),
            detail: g.detail || ''
          }));
        }
        bot5.stateText = topEval.approved
          ? `APPROVED · ${topEval.side}`
          : `${bot5.getPassedGateCount()}/6 GATES · ${bot5.pair.split('/')[0]}`;
      }
      if (eqSummary) {
        bot5.pnlText = fmtUsd(eqSummary.neon_final_pnl_usd, true);
        bot5.pnlPositive = Number(eqSummary.neon_final_pnl_usd) >= 0;
        bot5.winRateText = `${eqSummary.win_rate_pct}% WR`;
      }
    }

    if (bot6) {
      if (makerEval) {
        bot6.pair = fmtPair(makerEval.symbol);
        bot6.convictionPct = Number(makerEval.conviction_pct || 0);
        bot6.vetoReason = makerEval.veto_reason || '';
        bot6.bracket = makerEval.ticket || null;
        if (Array.isArray(makerEval.gates) && makerEval.gates.length === 6) {
          bot6.gates = makerEval.gates.map((g) => ({
            key: g.gate,
            label: g.gate,
            passed: Boolean(g.passed),
            detail: g.detail || ''
          }));
        }
        bot6.stateText = makerEval.approved
          ? `MAKER 2bps · READY`
          : `ARBITER · ${bot6.getPassedGateCount()}/6G`;
      }
      if (auditNeon) {
        bot6.pnlText = fmtUsd(auditNeon.net_pnl_usd, true);
        bot6.pnlPositive = Number(auditNeon.net_pnl_usd) >= 0;
        bot6.winRateText = `${auditNeon.win_rate_pct}% WR`;
      }
    }

    renderFleetRoster();
    renderInspector();
  }

  function updateSwarmNeonModeButtons() {
    const liveBtn = document.getElementById('btnSwarmModeLive');
    const winBtn = document.getElementById('btnSwarmModeWin');
    if (liveBtn) liveBtn.classList.toggle('active', neonSwarmSimMode === 'live');
    if (winBtn) winBtn.classList.toggle('active', neonSwarmSimMode === 'win');
  }

  function applyNeonWinSimToBots(sim) {
    if (!sim || !sim.bots) return;
    cachedNeonWinSim = sim;
    const b5 = bots.find((b) => b.id === 'BOT-05');
    const b6 = bots.find((b) => b.id === 'BOT-06');
    const n5 = sim.bots.neon5;
    const n6 = sim.bots.neon6;
    const trades = Array.isArray(sim.recent_trades) ? sim.recent_trades : [];
    const last5 = trades.find((t) => t.bot_id === 'BOT-05') || trades[0] || null;
    const last6 = trades.find((t) => t.bot_id === 'BOT-06') || trades[1] || last5;

    const buildWinGates = (botStats, tradeSample) => [
      { key: 'SESSION', label: 'SESSION_GATE', passed: true, detail: 'Prime UTC Alpha Liquidity Window (Active)' },
      { key: 'UNIVERSE', label: 'TIER1_UNIVERSE', passed: true, detail: `${tradeSample ? tradeSample.symbol : 'BTCUSDT'} Tier-1 Core` },
      { key: 'REGIME', label: 'REGIME_TREND', passed: true, detail: `${sim.fleet_summary.active_regime} · PF ${botStats.profit_factor}x` },
      { key: 'ADX', label: 'ADX_STRENGTH', passed: true, detail: `Avg ${botStats.avg_r_multiple}R · ${botStats.longest_win_streak}W streak` },
      { key: 'EXTENSION', label: 'ANTI_CHASE', passed: true, detail: `Max DD -${botStats.max_drawdown_pct}% (Bounded)` },
      { key: 'FEE_HURDLE', label: 'MAKER_2BPS', passed: true, detail: `Saved ${fmtUsd(botStats.maker_fee_savings_usd, false)} vs taker` }
    ];

    if (b5 && n5) {
      b5.pair = fmtPair(last5 ? last5.symbol : 'BTCUSDT');
      b5.role = `Trend Hunter · WIN SIM (+${n5.return_pct}%)`;
      b5.pnlText = fmtUsd(n5.net_pnl_usd, true);
      b5.pnlPositive = n5.net_pnl_usd >= 0;
      b5.winRateText = `${n5.win_rate_pct}% WR`;
      b5.convictionPct = 94;
      b5.gates = buildWinGates(n5, last5);
      b5.stateText = `APPROVED · +${n5.return_pct}%`;
      if (last5) {
        const entry = Number(last5.entry_price || 90000);
        const exit = Number(last5.exit_price || entry * 1.02);
        const isLong = last5.side === 'LONG';
        b5.bracket = {
          side: last5.side,
          notional_usd: last5.notional_usd,
          entry_price: entry,
          be_lock_price: isLong ? entry * 1.004 : entry * 0.996,
          stop_loss: isLong ? entry * 0.9885 : entry * 1.0115,
          take_profit: exit
        };
      }
      b5.workers.forEach((w) => {
        w.activePulse = 1.0;
      });
    }

    if (b6 && n6) {
      b6.pair = fmtPair(last6 ? last6.symbol : 'ETHUSDT');
      b6.role = `Maker Arbiter · WIN SIM (+${n6.return_pct}%)`;
      b6.pnlText = fmtUsd(n6.net_pnl_usd, true);
      b6.pnlPositive = n6.net_pnl_usd >= 0;
      b6.winRateText = `${n6.win_rate_pct}% WR`;
      b6.convictionPct = 96;
      b6.gates = buildWinGates(n6, last6);
      b6.stateText = `APPROVED · +${n6.return_pct}%`;
      if (last6) {
        const entry = Number(last6.entry_price || 3200);
        const exit = Number(last6.exit_price || entry * 1.018);
        const isLong = last6.side === 'LONG';
        b6.bracket = {
          side: last6.side,
          notional_usd: last6.notional_usd,
          entry_price: entry,
          be_lock_price: isLong ? entry * 1.003 : entry * 0.997,
          stop_loss: isLong ? entry * 0.989 : entry * 1.011,
          take_profit: exit
        };
      }
      b6.workers.forEach((w) => {
        w.activePulse = 1.0;
      });
    }

    const labelEl = document.getElementById('swarmNeonSyncLabel');
    if (labelEl) {
      labelEl.classList.remove('standby');
      labelEl.textContent = `NEON WIN SIM · ${fmtUsd(sim.fleet_summary.net_pnl_usd, true)} (+${sim.fleet_summary.return_pct}%) · ${sim.monte_carlo.win_probability_pct}% P(Win)`;
    }

    renderFleetRoster();
    renderInspector();
  }

  async function setNeonSimMode(mode, preloadedSim) {
    // Always use real live AWS NEON telemetry (synthetic win-simulation endpoint removed)
    neonSwarmSimMode = 'live';
    updateSwarmNeonModeButtons();
    await syncNeonTelemetry();
  }

  async function syncNeonTelemetry() {
    if (neonSwarmSimMode === 'win') {
      if (cachedNeonWinSim) {
        applyNeonWinSimToBots(cachedNeonWinSim);
      } else {
        await setNeonSimMode('win');
      }
      return;
    }

    const labelEl = document.getElementById('swarmNeonSyncLabel');
    if (typeof window.axios === 'undefined') return;

    try {
      const [b5Res, b6Res] = await Promise.all([
        window.axios.get('/api/bot5/state', { timeout: 9000 }).catch(() => null),
        window.axios.get('/api/bot6/state', { timeout: 9000 }).catch(() => null),
      ]);

      const st5 = b5Res && b5Res.data && b5Res.data.success ? b5Res.data.state : null;
      const st6 = b6Res && b6Res.data && b6Res.data.success ? b6Res.data.state : null;

      if (!st5 && !st6) {
        throw new Error('Independent Bot 5 / Bot 6 telemetry unavailable');
      }

      const b5 = bots.find((x) => x.id === 'BOT-05');
      const b6 = bots.find((x) => x.id === 'BOT-06');

      if (b5 && st5) {
        const evals5 = (st5.scanner && st5.scanner.evaluations) || [];
        const top5 = [...evals5].sort((a, b) => (b.conviction_pct || 0) - (a.conviction_pct || 0))[0] || null;
        const fnd5 = (st5.live_foundation && st5.live_foundation.bot5_cohort) || {};
        const bt5 = st5.backtest || {};
        b5.role = 'Confirmed-Close Trend Runner';
        b5.paused = !(st5.config && st5.config.enabled);
        if (top5) {
          b5.pair = fmtPair(top5.symbol);
          b5.convictionPct = Number(top5.conviction_pct || 0);
          b5.vetoReason = top5.veto_reason || '';
          b5.bracket = top5.ticket
            ? {
                side: top5.direction,
                entry_price: Number(top5.ticket.entry_price),
                be_lock_price: Number(top5.ticket.be_lock_trigger),
                stop_loss: Number(top5.ticket.stop_loss),
                take_profit: Number(top5.ticket.take_profit),
                notional_usd: Number(top5.ticket.notional_usd),
              }
            : null;
          b5.gates = (top5.gates || []).map((g) => ({
            key: g.gate,
            label: g.label || g.gate,
            passed: Boolean(g.passed),
            detail: g.detail || '',
          }));
          b5.stateText = top5.approved
            ? `RUNNER READY · ${top5.direction}`
            : `CLOSED-1H · ${b5.getPassedGateCount()}/6G`;
        }
        const net5 = Number(st5.account?.total_trades > 0 ? st5.account.realized_pnl_usd : (bt5.net_pnl_usd ?? fnd5.net_pnl_usd ?? 0));
        const wr5 = st5.account?.total_trades > 0 ? st5.account.win_rate_pct : (bt5.win_rate_pct ?? fnd5.win_rate_pct ?? 0);
        b5.pnlText = fmtUsd(net5, true);
        b5.pnlPositive = net5 >= 0;
        b5.winRateText = `${wr5}% WR`;
      }

      if (b6 && st6) {
        const evals6 = (st6.scanner && st6.scanner.evaluations) || [];
        const top6 = [...evals6].sort((a, b) => (b.conviction_pct || 0) - (a.conviction_pct || 0))[0] || null;
        const fnd6 = (st6.live_foundation && st6.live_foundation.bot6_cohort) || {};
        const bt6 = st6.backtest || {};
        b6.role = 'Post-Only GTX Maker Arbiter';
        b6.paused = !(st6.config && st6.config.enabled);
        if (top6) {
          b6.pair = fmtPair(top6.symbol);
          b6.convictionPct = Number(top6.conviction_pct || 0);
          b6.vetoReason = top6.veto_reason || '';
          b6.bracket = top6.ticket
            ? {
                side: top6.direction,
                entry_price: Number(top6.ticket.entry_price),
                be_lock_price: Number(top6.ticket.be_lock_trigger),
                stop_loss: Number(top6.ticket.stop_loss),
                take_profit: Number(top6.ticket.take_profit),
                notional_usd: Number(top6.ticket.notional_usd),
              }
            : null;
          b6.gates = (top6.gates || []).map((g) => ({
            key: g.gate,
            label: g.label || g.gate,
            passed: Boolean(g.passed),
            detail: g.detail || '',
          }));
          b6.stateText = top6.approved
            ? `GTX 2bps · -${top6.limit_discount_bps}bps`
            : `GTX QUEUE · ${b6.getPassedGateCount()}/6G`;
        }
        const net6 = Number(st6.account?.total_trades > 0 ? st6.account.realized_pnl_usd : (bt6.net_pnl_usd ?? fnd6.net_pnl_usd ?? 0));
        const wr6 = st6.account?.total_trades > 0 ? st6.account.win_rate_pct : (bt6.win_rate_pct ?? fnd6.win_rate_pct ?? 0);
        b6.pnlText = fmtUsd(net6, true);
        b6.pnlPositive = net6 >= 0;
        b6.winRateText = `${wr6}% WR`;
      }

      renderFleetRoster();
      renderInspector();

      if (labelEl) {
        labelEl.classList.remove('standby');
        labelEl.textContent = `BOT-05 & BOT-06 Independent · ${fmtUtcClock()}`;
      }

      ['BOT-05', 'BOT-06'].forEach((id) => {
        const b = bots.find((x) => x.id === id);
        if (b && !b.paused) {
          b.workers.forEach((w, idx) => {
            if (b.gates[idx] && b.gates[idx].passed) {
              w.activePulse = 0.75;
            }
          });
        }
      });
    } catch (err) {
      if (labelEl) {
        labelEl.classList.add('standby');
        labelEl.textContent = 'Bot 5 / Bot 6 Telemetry: Standby';
      }
    }
  }

  async function syncHvnTelemetry() {
    const bot7 = bots.find((b) => b.id === 'BOT-07' || b.isHvn);
    if (!bot7) return;
    try {
      const res = await fetch('/api/hvn-absorption/status');
      if (!res.ok) return;
      const data = await res.json();
      if (!data || !data.success || !data.telemetry) return;

      const t = data.telemetry;
      const r = t.readiness || {};
      const cfg = t.config || {};
      const avgReady = Math.round(
        ((Number(r.hvn_proximity_pct || 0) +
          Number(r.dom_wall_score_pct || 0) +
          Number(r.footprint_absorption_pct || 0)) / 3)
      );

      bot7.pair = t.symbol ? t.symbol.replace('USDT', '/USDT') : bot7.pair;
      bot7.paused = !Boolean(t.enabled);
      bot7.stateText = t.state || 'SCANNING';
      const broker = data.paper && data.paper.broker ? data.paper.broker : null;
      if (broker && Number(broker.trades_count || 0) > 0) {
        const net = Number(broker.realized_net_pnl_usd || 0);
        bot7.pnlText = `${net >= 0 ? '+' : '-'}$${Math.abs(net).toFixed(2)}`;
        bot7.pnlPositive = net >= 0;
        bot7.winRateText = `${broker.win_rate_pct}% WR (${broker.profit_factor}x)`;
      } else {
        bot7.pnlText = `${avgReady}% READY`;
        bot7.pnlPositive = t.enabled && !String(t.state || '').startsWith('PAUSED');
      }
      bot7.role = `Order Flow Reversion · ${cfg.preset || 'BALANCED'}${data.paper && data.paper.connected ? ' · WS LIVE' : ''}`;

      const wall = t.ladder && t.ladder.active_dom_wall;
      const sig = t.ladder && t.ladder.last_signal;
      const abs = t.last_absorption;
      bot7.gates = [
        {
          key: 'HVN',
          label: 'Gate 1 · HVN Shelf',
          passed: Number(r.hvn_proximity_pct || 0) >= 60,
          detail: `Proximity ${Number(r.hvn_proximity_pct || 0).toFixed(0)}% (Z>=${cfg.hvn_z_score || 1.5})`
        },
        {
          key: 'DOM',
          label: 'Gate 2 · DOM & Anti-Spoof',
          passed: Boolean(wall && wall.is_valid),
          detail: wall ? wall.reason : 'Scanning resting top-N walls'
        },
        {
          key: 'ABS',
          label: 'Gate 3 · Footprint Absorp.',
          passed: Boolean(abs && abs.is_triggered),
          detail: abs ? abs.reason : 'Awaiting aggressive delta stall'
        },
        {
          key: 'REGIME',
          label: 'Hook · Regime Filter',
          passed: t.state !== 'PAUSED - REGIME FILTER',
          detail: t.state === 'PAUSED - REGIME FILTER' ? 'Paused on parabolic impulse' : 'Mean-reversion favorable'
        },
        {
          key: 'RR',
          label: 'Risk · R:R Floor',
          passed: true,
          detail: `Min R:R ${cfg.min_rr_ratio || '1.5'}R · Max risk ${((Number(cfg.max_risk_per_trade_pct || 0.01)) * 100).toFixed(2)}%`
        },
        {
          key: 'EXEC',
          label: 'Router · KEV & Executor',
          passed: Boolean(t.enabled),
          detail: t.in_position ? 'In active bracket position' : 'Armed via KEVSupremeArbiter'
        }
      ];

      if (sig) {
        bot7.bracket = {
          side: sig.direction,
          entry_price: sig.entry_price,
          stop_loss: sig.stop_loss,
          take_profit: sig.take_profit,
          be_lock_price: sig.entry_price,
          notional_usd: null
        };
      } else {
        bot7.bracket = null;
      }

      if (data.validation && data.validation.passed_gate) {
        bot7.winRateText = 'OOS PASS';
      }

      updateSwarmSummary();
      renderFleetRoster();
      if (selectedBotId === bot7.id) renderInspector();
    } catch (e) {
      // Non-fatal standby
    }
  }

  // --- 9. COORDINATE TRANSFORMATIONS & HIT TESTING ---
  function screenToWorld(sx, sy) {
    return {
      x: (sx - panX) / zoom,
      y: (sy - panY) / zoom
    };
  }

  function findHitBot(wx, wy) {
    for (let i = bots.length - 1; i >= 0; i--) {
      const b = bots[i];
      const dist = Math.hypot(wx - b.x, wy - b.y);
      if (dist <= b.radius + 16) {
        return b;
      }
    }
    return null;
  }

  function findHitBeacon(wx, wy) {
    for (const b of beacons.values()) {
      const dist = Math.hypot(wx - b.worldX, wy - b.worldY);
      if (dist <= 18) {
        return b;
      }
    }
    return null;
  }

  function resetView() {
    cameraTarget = { panX: 0, panY: 0, zoom: 1.0 };
    bots.forEach((b) => {
      b.isCustomPosition = false;
      b.isDragged = false;
    });
    if (canvas) {
      canvas.classList.remove('is-dragging', 'is-panning');
      canvas.style.cursor = 'grab';
    }
  }

  // --- 10. LIGHTNING EXECUTION STRIKE EFFECT ---
  function triggerLightningStrike(bot, beacon) {
    if (!canvas || bot.paused) return;
    const bx = beacon.worldX;
    const by = beacon.worldY;

    lightningStrikes.push({
      startX: bot.x,
      startY: bot.y,
      endX: bx,
      endY: by,
      color: bot.accent,
      life: 1.0,
      segments: createJaggedLine(bot.x, bot.y, bx, by)
    });

    for (let i = 0; i < 14; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 20 + Math.random() * 75;
      particles.push({
        x: bx,
        y: by,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd,
        color: bot.accent,
        life: 0.75
      });
    }
  }

  function createJaggedLine(x1, y1, x2, y2) {
    const pts = [{ x: x1, y: y1 }];
    const steps = 6;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const lx = x1 + (x2 - x1) * t;
      const ly = y1 + (y2 - y1) * t;
      const offset = (Math.random() - 0.5) * 22;
      pts.push({ x: lx + offset, y: ly + offset });
    }
    pts.push({ x: x2, y: y2 });
    return pts;
  }

  // --- 11. BOTSWARM BRIDGE API ---
  window.BotSwarmBridge = {
    setTopology: function (data) {
      if (!data || !data.bots || !Array.isArray(data.bots)) return;
      bots = data.bots.map((b) => new BotNode(b, 0, 0));
      botsCount = bots.length;
      // Enforce unique asset pair per bot (if one bot focuses BTC, others focus distinct assets)
    dedupeBotPairs();
    syncOneModelTelemetry();
    syncBot12Telemetry();

    updateFleetControlsUI();
      updateSwarmSummary();
      renderFleetRoster();
      renderInspector();
    },

    setFleetSize: function (count) {
      initBots(Number(count));
    },

    focusBot: focusBot,
    selectBot: selectBot,
    setBotPaused: toggleBotPaused,
    syncNeonTelemetry: syncNeonTelemetry,
    syncHvnTelemetry: syncHvnTelemetry,
    setNeonSimMode: setNeonSimMode,

    upsertBeacon: function (beaconData) {
      if (!beaconData || !beaconData.id) return;
      let b = beacons.get(beaconData.id);
      if (!b) {
        b = new Beacon(beaconData);
        beacons.set(beaconData.id, b);
      } else {
        b.symbol = beaconData.symbol || b.symbol;
        b.score = typeof beaconData.score === 'number' ? beaconData.score : b.score;
        b.xNorm = beaconData.xNorm ?? b.xNorm;
        b.yNorm = beaconData.yNorm ?? b.yNorm;
        b.status = beaconData.status || b.status;
        b.ttl = 8.0;
      }

      const activeBots = bots.filter((bot) => !bot.paused);
      if (b.status === 'LOCKED' && activeBots.length > 0) {
        let chosenBot = activeBots[0];
        let minDist = Infinity;
        activeBots.forEach((bot) => {
          const d = Math.hypot(bot.x - b.worldX, bot.y - b.worldY);
          if (d < minDist) {
            minDist = d;
            chosenBot = bot;
          }
        });
        chosenBot.stateText = `LOCK · ${b.symbol.split('/')[0]}`;
        chosenBot.stateTime = 3.0;
        chosenBot.lockedBeaconId = b.id;
        triggerLightningStrike(chosenBot, b);
      }
    },

    emitWorkerSignal: function (signal) {
      if (!signal || !signal.botId || !signal.workerId) return;
      const bot = bots.find((b) => b.id === signal.botId);
      if (!bot || bot.paused) return;

      const worker = bot.workers.find((w) => w.id === signal.workerId);
      if (worker) {
        worker.currentPill = signal.label || `• ${signal.state || 'ACTIVE'}`;
        worker.pillTime = 2.4;
        worker.activePulse = 1.0;
      }
    },

    emitTradeFill: function (fill) {
      if (!fill || !fill.symbol) return;
      const bot = bots.find((b) => b.id === fill.botId && !b.paused) || bots.find((b) => !b.paused);
      if (bot) {
        bot.stateText = `FILL · ${fill.pnl || '+1.00%'}`;
        bot.stateTime = 3.8;
      }
      const b = beacons.get(fill.beaconId);
      if (b) {
        b.status = 'CAPTURED';
      }
    },

    resetView: resetView
  };

  // --- 12. WEBSOCKET TELEMETRY CLIENT ---
  function connectWebSocket(customUrl) {
    if (wsSocket) {
      try { wsSocket.close(); } catch (e) {}
    }

    const targetUrl = customUrl || wsUrl;
    setModeBadge('connecting', 'CONNECTING');

    try {
      wsSocket = new WebSocket(targetUrl);

      wsSocket.onopen = function () {
        isLiveWS = true;
        setModeBadge('live', 'LIVE WS');
      };

      wsSocket.onmessage = function (event) {
        try {
          const envelope = JSON.parse(event.data);
          const type = envelope.type;
          const payload = envelope.payload;

          if (type === 'TOPOLOGY') {
            window.BotSwarmBridge.setTopology(payload);
          } else if (type === 'BEACON_UPSERT') {
            window.BotSwarmBridge.upsertBeacon(payload);
          } else if (type === 'WORKER_SIGNAL') {
            window.BotSwarmBridge.emitWorkerSignal(payload);
          } else if (type === 'TRADE_FILL') {
            window.BotSwarmBridge.emitTradeFill(payload);
          }
        } catch (err) {
          console.warn('[BotSwarmBridge] Error parsing WS envelope:', err);
        }
      };

      wsSocket.onerror = function () {
        isLiveWS = false;
        setModeBadge('demo', 'DEMO SIM');
      };

      wsSocket.onclose = function () {
        isLiveWS = false;
        setModeBadge('demo', 'DEMO SIM');
      };
    } catch (e) {
      isLiveWS = false;
      setModeBadge('demo', 'DEMO SIM');
    }
  }

  function setModeBadge(mode, text) {
    const badge = document.getElementById('modeBadge');
    const label = document.getElementById('modeText');
    if (!badge || !label) return;
    badge.className = 'mode-badge ' + mode;
    label.textContent = text;
  }

  // --- 13. AUTONOMOUS DEMO SIMULATION (WHEN WS IDLE) ---
  function runDemoSimulationStep(dt) {
    // Live NEON Win Simulation Replay pulses for BOT-05 & BOT-06 (works even when WS is connected)
    if (neonSwarmSimMode === 'win' && cachedNeonWinSim && Array.isArray(cachedNeonWinSim.recent_trades)) {
      neonWinPulseTimer += dt * simulationPace;
      if (neonWinPulseTimer > 2.4) {
        neonWinPulseTimer = 0;
        const winTrades = cachedNeonWinSim.recent_trades.filter((t) => t.is_win);
        if (winTrades.length > 0) {
          const tr = winTrades[neonWinReplayIdx % winTrades.length];
          neonWinReplayIdx += 1;
          const targetBot = bots.find((b) => b.id === tr.bot_id && !b.paused);
          if (targetBot) {
            const bid = `neonwin-${tr.trade_id}`;
            const sym = fmtPair(tr.symbol);
            const beacon = new Beacon({
              id: bid,
              symbol: sym,
              score: 0.96,
              xNorm: +(0.24 + Math.random() * 0.56).toFixed(2),
              yNorm: +(0.46 + Math.random() * 0.36).toFixed(2),
              status: 'CAPTURED'
            });
            beacons.set(bid, beacon);
            targetBot.pair = sym;
            targetBot.stateText = `WIN +${Number(tr.r_multiple).toFixed(1)}R · ${fmtUsd(tr.net_pnl_usd, true)}`;
            targetBot.stateTime = 2.8;
            triggerLightningStrike(targetBot, beacon);
            window.BotSwarmBridge.emitWorkerSignal({
              botId: targetBot.id,
              workerId: 'LEDGER',
              beaconId: bid,
              state: 'WIN',
              label: `• ${fmtUsd(tr.net_pnl_usd, true)} (+${Number(tr.r_multiple).toFixed(1)}R)`
            });
            window.BotSwarmBridge.emitWorkerSignal({
              botId: targetBot.id,
              workerId: 'EXEC',
              beaconId: bid,
              state: 'MAKER',
              label: `• 2bps ${tr.side}`
            });
          }
        }
      }
    }

    if (isLiveWS) return;
    const activeBots = bots.filter((b) => !b.paused);
    if (!activeBots.length) return;

    demoTimer += dt * simulationPace;
    if (demoTimer > 2.3) {
      demoTimer = 0;

      const asset = CANDIDATE_ASSETS[Math.floor(Math.random() * CANDIDATE_ASSETS.length)];
      const sym = `${asset}/USDT`;
      const id = `demo-${asset.toLowerCase()}`;
      const score = Math.random() > 0.35 ? +(0.64 + Math.random() * 0.33).toFixed(2) : +(0.35 + Math.random() * 0.24).toFixed(2);
      const isLock = score >= 0.62;

      const xN = +(0.12 + Math.random() * 0.76).toFixed(2);
      const yN = +(0.16 + Math.random() * 0.68).toFixed(2);

      window.BotSwarmBridge.upsertBeacon({
        id: id,
        symbol: sym,
        score: score,
        xNorm: xN,
        yNorm: yN,
        status: isLock ? 'LOCKED' : 'SKIPPED'
      });

      const targetBot = activeBots[Math.floor(Math.random() * activeBots.length)];
      if (isLock) {
        const scanLabel = targetBot.isNeon
          ? `• 6-gate adx ${(19 + Math.random() * 14).toFixed(0)}`
          : `• cvd +${(2.0 + Math.random() * 2.4).toFixed(1)}σ`;

        window.BotSwarmBridge.emitWorkerSignal({
          botId: targetBot.id,
          workerId: 'SCAN',
          beaconId: id,
          state: 'TRIANGULATING',
          label: scanLabel
        });

        setTimeout(() => {
          window.BotSwarmBridge.emitWorkerSignal({
            botId: targetBot.id,
            workerId: 'EXEC',
            beaconId: id,
            state: 'LOCK',
            label: targetBot.isNeon ? '• maker 2bps' : '• limit lock'
          });
        }, 550);

        setTimeout(() => {
          if (Math.random() > 0.4) {
            window.BotSwarmBridge.emitTradeFill({
              botId: targetBot.id,
              beaconId: id,
              symbol: sym,
              side: 'BUY',
              pnl: `+${(0.75 + Math.random() * 1.45).toFixed(2)}%`
            });
          }
        }, 1350);
      } else {
        window.BotSwarmBridge.emitWorkerSignal({
          botId: targetBot.id,
          workerId: 'RISK',
          beaconId: id,
          state: 'VETO',
          label: targetBot.isNeon ? '• gate veto' : '• skip noise'
        });
      }
    }
  }

  // --- 14. POINTER INTERACTION (CLICK TO INSPECT, DRAG BOT/BEACON, PAN/ZOOM) ---
  function setupPanAndDrag() {
    function getPointerPos(e) {
      const rect = canvas.getBoundingClientRect();
      const touch = e.touches && e.touches[0] ? e.touches[0] : (e.changedTouches && e.changedTouches[0] ? e.changedTouches[0] : null);
      const clientX = touch ? touch.clientX : e.clientX;
      const clientY = touch ? touch.clientY : e.clientY;
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const wpos = screenToWorld(sx, sy);
      return { sx, sy, wx: wpos.x, wy: wpos.y };
    }

    function onPointerDown(e) {
      if (!canvas) return;
      cameraTarget = null; // manual interaction cancels smooth camera lerp
      const { sx, sy, wx, wy } = getPointerPos(e);
      pointerDownScreen = { x: sx, y: sy };
      pointerDragMoved = false;

      const hitBot = findHitBot(wx, wy);
      if (hitBot) {
        draggedBot = hitBot;
        draggedBot.isDragged = true;
        dragOffset = { x: wx - hitBot.x, y: wy - hitBot.y };
        canvas.classList.add('is-dragging');
        canvas.style.cursor = 'grabbing';
        return;
      }

      const hitBeacon = findHitBeacon(wx, wy);
      if (hitBeacon) {
        draggedBeacon = hitBeacon;
        draggedBeacon.isDragged = true;
        dragOffset = { x: wx - hitBeacon.worldX, y: wy - hitBeacon.worldY };
        canvas.classList.add('is-dragging');
        canvas.style.cursor = 'grabbing';
        return;
      }

      isPanning = true;
      panStart = { x: sx - panX, y: sy - panY };
      canvas.classList.add('is-panning');
      canvas.style.cursor = 'grabbing';
    }

    function onPointerMove(e) {
      if (!canvas) return;
      const { sx, sy, wx, wy } = getPointerPos(e);

      if (draggedBot || draggedBeacon || isPanning) {
        if (Math.hypot(sx - pointerDownScreen.x, sy - pointerDownScreen.y) >= 5) {
          pointerDragMoved = true;
        }
      }

      if (draggedBot) {
        if (pointerDragMoved) {
          if (e.cancelable && e.touches) e.preventDefault();
          draggedBot.isCustomPosition = true;
          draggedBot.x = wx - dragOffset.x;
          draggedBot.y = wy - dragOffset.y;
          draggedBot.updateWorkers(0);
        }
        return;
      }

      if (draggedBeacon) {
        if (e.cancelable && e.touches) e.preventDefault();
        draggedBeacon.worldX = wx - dragOffset.x;
        draggedBeacon.worldY = wy - dragOffset.y;
        const rect = canvas.getBoundingClientRect();
        draggedBeacon.xNorm = draggedBeacon.worldX / (rect.width || 1);
        draggedBeacon.yNorm = draggedBeacon.worldY / (rect.height || 1);
        return;
      }

      if (isPanning) {
        if (e.cancelable && e.touches) e.preventDefault();
        panX = sx - panStart.x;
        panY = sy - panStart.y;
        return;
      }

      const hitBot = findHitBot(wx, wy);
      const hitBeacon = findHitBeacon(wx, wy);
      if (hitBot !== hoveredBot || hitBeacon !== hoveredBeacon) {
        hoveredBot = hitBot;
        hoveredBeacon = hitBeacon;
        canvas.style.cursor = hitBot ? 'pointer' : hitBeacon ? 'grab' : 'grab';
      }
    }

    function onPointerUp() {
      if (draggedBot) {
        const clickedBot = draggedBot;
        draggedBot.isDragged = false;
        draggedBot = null;
        // Click (<5px move) opens Inspector Drawer without locking custom position
        if (!pointerDragMoved) {
          selectBot(clickedBot.id);
        }
      } else if (isPanning && !pointerDragMoved && selectedBotId) {
        // Clicking empty canvas space dismisses Inspector Drawer
        closeInspector();
      }

      if (draggedBeacon) {
        draggedBeacon.isDragged = false;
        draggedBeacon = null;
      }

      isPanning = false;
      if (canvas) {
        canvas.classList.remove('is-dragging', 'is-panning');
        canvas.style.cursor = hoveredBot ? 'pointer' : 'grab';
      }
    }

    function onWheel(e) {
      e.preventDefault();
      cameraTarget = null;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const zoomFactor = e.deltaY < 0 ? 1.08 : 0.92;
      const newZoom = Math.max(0.45, Math.min(2.4, zoom * zoomFactor));

      panX = sx - (sx - panX) * (newZoom / zoom);
      panY = sy - (sy - panY) * (newZoom / zoom);
      zoom = newZoom;
    }

    function onDblClick() {
      resetView();
    }

    canvas.addEventListener('mousedown', onPointerDown);
    window.addEventListener('mousemove', onPointerMove);
    window.addEventListener('mouseup', onPointerUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);

    canvas.addEventListener('touchstart', onPointerDown, { passive: true });
    window.addEventListener('touchmove', onPointerMove, { passive: false });
    window.addEventListener('touchend', onPointerUp);
  }

  // --- 15. MAIN ANIMATION & RENDER LOOP ---
  function render(time) {
    if (!isRunning) return;

    if (document.visibilityState === 'hidden') {
      animFrameId = requestAnimationFrame(render);
      return;
    }

    const dt = Math.min(0.1, (time - lastTime) / 1000);
    lastTime = time;

    // Smooth camera focus interpolation
    if (cameraTarget) {
      const ease = Math.min(1, dt * 10);
      panX += (cameraTarget.panX - panX) * ease;
      panY += (cameraTarget.panY - panY) * ease;
      zoom += (cameraTarget.zoom - zoom) * ease;
      if (
        Math.abs(cameraTarget.panX - panX) < 0.5 &&
        Math.abs(cameraTarget.panY - panY) < 0.5 &&
        Math.abs(cameraTarget.zoom - zoom) < 0.004
      ) {
        panX = cameraTarget.panX;
        panY = cameraTarget.panY;
        zoom = cameraTarget.zoom;
        cameraTarget = null;
      }
    }

    const rect = canvas.getBoundingClientRect();
    const cssW = rect.width;
    const cssH = rect.height;

    if (cssW <= 0 || cssH <= 0) {
      animFrameId = requestAnimationFrame(render);
      return;
    }

    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.round(cssW * dpr);
    const targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    ctx.save();
    ctx.translate(panX, panY);
    ctx.scale(zoom, zoom);

    // Subtle Radar Coordinate Grid
    const gridMax = Math.max(cssW, cssH) * 2;
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.04)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cssW * 0.5, -gridMax);
    ctx.lineTo(cssW * 0.5, gridMax);
    ctx.moveTo(-gridMax, cssH * 0.5);
    ctx.lineTo(gridMax, cssH * 0.5);
    ctx.arc(cssW * 0.5, cssH * 0.5, cssW * 0.21, 0, Math.PI * 2);
    ctx.arc(cssW * 0.5, cssH * 0.5, cssW * 0.42, 0, Math.PI * 2);
    ctx.stroke();

    // Subtle Neural Link Line between BOT-05 (NEON-5) & BOT-06 (NEON-6) when both active
    const b5 = bots.find((b) => b.id === 'BOT-05');
    const b6 = bots.find((b) => b.id === 'BOT-06');
    if (b5 && b6) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(b5.x, b5.y);
      ctx.lineTo(b6.x, b6.y);
      ctx.strokeStyle = b5.paused || b6.paused ? 'rgba(100, 116, 139, 0.14)' : 'rgba(34, 211, 238, 0.18)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    }

    // 1. Update & Draw Bots
    const coords = getConstellationCoords(cssW, cssH, bots.length);
    bots.forEach((b, i) => {
      if (coords[i]) {
        b.update(dt, coords[i].x, coords[i].y);
        b.draw(ctx);
      }
    });

    // 2. Update & Draw Beacons
    for (const [id, b] of beacons.entries()) {
      b.update(dt, cssW, cssH);
      if (b.life <= 0) {
        beacons.delete(id);
      } else {
        b.draw(ctx);
      }
    }

    // 3. Update & Draw Lightning Strikes
    for (let i = lightningStrikes.length - 1; i >= 0; i--) {
      const strike = lightningStrikes[i];
      strike.life -= dt * 3.5;
      if (strike.life <= 0) {
        lightningStrikes.splice(i, 1);
        continue;
      }
      ctx.save();
      ctx.globalAlpha = Math.max(0, strike.life);
      ctx.beginPath();
      strike.segments.forEach((pt, idx) => {
        if (idx === 0) ctx.moveTo(pt.x, pt.y);
        else ctx.lineTo(pt.x, pt.y);
      });
      ctx.strokeStyle = strike.color;
      ctx.lineWidth = 2.2;
      ctx.shadowColor = strike.color;
      ctx.shadowBlur = 12;
      ctx.stroke();
      ctx.restore();
    }

    // 4. Update & Draw Particles
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.life -= dt * 2.0;
      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, 2, 0, Math.PI * 2);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = Math.max(0, p.life);
      ctx.fill();
    }

    ctx.restore();

    // 5. Autonomous Demo Tick (when WS disconnected)
    runDemoSimulationStep(dt);

    animFrameId = requestAnimationFrame(render);
  }

  // --- 16. RESIZE HANDLER ---
  function resizeCanvas() {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = rect.width || (canvas.parentElement ? canvas.parentElement.clientWidth : 0) || window.innerWidth || 1200;
    const h = rect.height || 430;
    if (w > 0 && h > 0) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
  }

  window.resizeSwarmCanvas = resizeCanvas;
  window.resetSwarmView = resetView;

  // --- 17. CONTROLS, ROSTER & INSPECTOR EVENT BINDING ---
  function setupControls() {
    // 1. Reset View
    const btnResetView = document.getElementById('btnResetView');
    if (btnResetView) btnResetView.addEventListener('click', resetView);

    // 2. Segmented Fleet Size Switcher (7 | 6 | 4 | 3)
    [7, 6, 4, 3].forEach((n) => {
      const btn = document.getElementById(`btnFleet${n}`);
      if (btn) {
        btn.addEventListener('click', () => initBots(n));
      }
    });

    // 2b. Segmented NEON Bot Mode Switcher (Live | Win Sim)
    const btnSwarmModeLive = document.getElementById('btnSwarmModeLive');
    const btnSwarmModeWin = document.getElementById('btnSwarmModeWin');
    if (btnSwarmModeLive) {
      btnSwarmModeLive.addEventListener('click', () => setNeonSimMode('live'));
    }
    if (btnSwarmModeWin) {
      btnSwarmModeWin.addEventListener('click', () => setNeonSimMode('win'));
    }

    // 3. Drop Alpha Beacon
    const btnDropAlpha = document.getElementById('btnDropAlpha');
    if (btnDropAlpha) {
      btnDropAlpha.addEventListener('click', () => {
        const asset = CANDIDATE_ASSETS[Math.floor(Math.random() * CANDIDATE_ASSETS.length)];
        const id = 'alpha-' + Date.now();
        window.BotSwarmBridge.upsertBeacon({
          id: id,
          symbol: `${asset}/USDT`,
          score: 0.94,
          xNorm: +(0.15 + Math.random() * 0.70).toFixed(2),
          yNorm: +(0.18 + Math.random() * 0.64).toFixed(2),
          status: 'LOCKED'
        });
      });
    }

    // 4. Simulation Pace
    const btnPace = document.getElementById('btnPace');
    if (btnPace) {
      btnPace.addEventListener('click', () => {
        if (simulationPace === 1.0) simulationPace = 2.0;
        else if (simulationPace === 2.0) simulationPace = 0.5;
        else simulationPace = 1.0;
        btnPace.textContent = `Pace: ${simulationPace.toFixed(1)}x`;
      });
    }

    // 5. Roster Bar Event Delegation (Click card -> Inspect; Focus/Pause buttons)
    const rosterBar = document.getElementById('swarmRosterBar');
    if (rosterBar) {
      rosterBar.addEventListener('click', (e) => {
        const actionBtn = e.target.closest('button[data-action]');
        if (actionBtn) {
          e.stopPropagation();
          const botId = actionBtn.getAttribute('data-bot-id');
          const action = actionBtn.getAttribute('data-action');
          if (action === 'focus') focusBot(botId);
          else if (action === 'pause') toggleBotPaused(botId);
          return;
        }
        const cell = e.target.closest('.swarm-roster-cell[data-bot-id]');
        if (cell) {
          selectBot(cell.getAttribute('data-bot-id'));
        }
      });
    }

    // 6. Bot Inspector Drawer Actions
    const btnCloseInspector = document.getElementById('btnCloseInspector');
    if (btnCloseInspector) btnCloseInspector.addEventListener('click', closeInspector);

    const btnInspectorFocus = document.getElementById('btnInspectorFocus');
    if (btnInspectorFocus) {
      btnInspectorFocus.addEventListener('click', () => {
        if (selectedBotId) focusBot(selectedBotId);
      });
    }

    const btnInspectorPause = document.getElementById('btnInspectorPause');
    if (btnInspectorPause) {
      btnInspectorPause.addEventListener('click', () => {
        if (selectedBotId) toggleBotPaused(selectedBotId);
      });
    }

    const btnInspectorSyncNeon = document.getElementById('btnInspectorSyncNeon');
    if (btnInspectorSyncNeon) {
      btnInspectorSyncNeon.addEventListener('click', () => {
        syncNeonTelemetry();
        syncOneModelTelemetry();
        syncBot12Telemetry();
        syncAlphaBrainTelemetry();
        if (typeof window.fetchLiveStatus === 'function') {
          window.fetchLiveStatus();
        }
      });
    }

    const btnInspectorOpenNeon = document.getElementById('btnInspectorOpenNeon');
    if (btnInspectorOpenNeon) {
      btnInspectorOpenNeon.addEventListener('click', () => {
        const bot = bots.find((b) => b.id === selectedBotId);
        const idUpper = String((bot && bot.id) || '').toUpperCase();
        const nameUpper = String((bot && bot.name) || '').toUpperCase();
        if ((bot && bot.isAlphaBrain) || idUpper.includes('BOT-13') || nameUpper.includes('ALPHA')) {
          window.open('/alpha-brain', '_blank');
          return;
        }
        if ((bot && bot.isOneModel) || idUpper.includes('BOT-11') || nameUpper.includes('ONE-MODEL')) {
          if (typeof window.switchAppView === 'function') {
            window.switchAppView('bot11');
          } else {
            openOneModelDashboard();
          }
          return;
        }
        if ((bot && bot.isOrderflow) || idUpper.includes('BOT-12') || nameUpper.includes('ORDERFLOW')) {
          openBot12Dashboard();
          return;
        }
        if (typeof window.switchAppView !== 'function') return;
        if (idUpper === 'BOT-05' || nameUpper === 'NEON-5') {
          window.switchAppView('bot5');
        } else if (idUpper === 'BOT-06' || nameUpper === 'NEON-6') {
          window.switchAppView('bot6');
        } else if ((bot && bot.isNeon) || idUpper.includes('NEON') || nameUpper.includes('NEON')) {
          window.switchAppView('neon');
        } else if ((bot && bot.isHvn) || idUpper.includes('BOT-07') || nameUpper.includes('HVN')) {
          window.switchAppView('hvn');
        } else if ((bot && bot.isBot09) || idUpper.includes('BOT-09') || nameUpper.includes('SIGMA')) {
          window.switchAppView('bot09');
          if (bot && bot.pair && typeof window.selectBot09Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot09Symbol(sym);
          }
        } else if ((bot && bot.isBot10) || idUpper.includes('BOT-10') || nameUpper.includes('WHALE')) {
          window.switchAppView('bot10');
          if (bot && bot.pair && typeof window.selectBot10Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot10Symbol(sym);
          }
        } else if (idUpper.includes('BOT-08') || nameUpper.includes('KRONOS')) {
          window.switchAppView('forecaster');
          if (bot && bot.pair && typeof window.selectPureKronosSymbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectPureKronosSymbol(sym);
          }
        } else if (idUpper.includes('BOT-01') || idUpper.includes('SCALP') || nameUpper.includes('LIGHTNING')) {
          window.switchAppView('bot01');
          if (bot && bot.pair && typeof window.selectBot01Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot01Symbol(sym);
          }
        } else if (idUpper.includes('TIGER') || nameUpper.includes('TIGER')) {
          window.switchAppView('bot02');
          if (bot && bot.pair && typeof window.selectBot02Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot02Symbol(sym);
          }
        } else if (idUpper.includes('BOT-03') || nameUpper.includes('MACRO')) {
          window.switchAppView('bot03');
          if (bot && bot.pair && typeof window.selectBot03Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot03Symbol(sym);
          }
        } else if (idUpper.includes('BOT-04') || idUpper.includes('STORM') || nameUpper.includes('STORM')) {
          window.switchAppView('bot04');
          if (bot && bot.pair && typeof window.selectBot04Symbol === 'function') {
            const sym = String(bot.pair).replace('/', '').toUpperCase();
            if (sym.endsWith('USDT')) window.selectBot04Symbol(sym);
          }
        } else {
          window.switchAppView('live');
        }
      });
    }

    // 7. Blueprint Modal Open/Close
    const btnBlueprint = document.getElementById('btnBlueprint');
    const modalBackdrop = document.getElementById('modalBackdrop');
    const btnCloseModal = document.getElementById('btnCloseModal');
    const modeBadge = document.getElementById('modeBadge');

    function openModal() {
      if (modalBackdrop) modalBackdrop.classList.add('open');
    }
    function closeModal() {
      if (modalBackdrop) modalBackdrop.classList.remove('open');
    }

    if (btnBlueprint) btnBlueprint.addEventListener('click', openModal);
    if (modeBadge) modeBadge.addEventListener('click', openModal);
    if (btnCloseModal) btnCloseModal.addEventListener('click', closeModal);
    if (modalBackdrop) {
      modalBackdrop.addEventListener('click', (e) => {
        if (e.target === modalBackdrop) closeModal();
      });
    }

    // ESC closes Modal or Inspector
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (modalBackdrop && modalBackdrop.classList.contains('open')) {
        closeModal();
      } else if (selectedBotId) {
        closeInspector();
      }
    });

    // 8. Connect WS / Demo Mode
    const btnConnectWs = document.getElementById('btnConnectWs');
    const wsUrlInput = document.getElementById('wsUrlInput');
    if (btnConnectWs && wsUrlInput) {
      btnConnectWs.addEventListener('click', () => {
        const val = wsUrlInput.value.trim();
        if (val) {
          wsUrl = val;
          connectWebSocket(val);
        }
      });
    }

    const btnDemoMode = document.getElementById('btnDemoMode');
    if (btnDemoMode) {
      btnDemoMode.addEventListener('click', () => {
        if (wsSocket) {
          try { wsSocket.close(); } catch (e) {}
        }
        isLiveWS = false;
        setModeBadge('demo', 'DEMO SIM');
        closeModal();
      });
    }

    // 9. Copy Schema
    const btnCopySchema = document.getElementById('btnCopySchema');
    const schemaContent = document.getElementById('schemaContent');
    const copyFeedback = document.getElementById('copyFeedback');
    if (btnCopySchema && schemaContent) {
      btnCopySchema.addEventListener('click', () => {
        navigator.clipboard.writeText(schemaContent.textContent).then(() => {
          if (copyFeedback) {
            copyFeedback.classList.add('visible');
            setTimeout(() => copyFeedback.classList.remove('visible'), 2000);
          }
        });
      });
    }

    // 10. Collapse / Expand Deck
    const btnCollapse = document.getElementById('btnCollapseSwarm');
    const swarmDeck = document.getElementById('swarmDeck');
    if (btnCollapse && swarmDeck) {
      btnCollapse.addEventListener('click', () => {
        const isCollapsed = swarmDeck.classList.toggle('collapsed');
        btnCollapse.textContent = isCollapsed ? 'Expand' : 'Collapse';
        if (!isCollapsed) {
          setTimeout(resizeCanvas, 60);
        }
      });
    }
  }

  async function syncPureKronosSwarmBot() {
    try {
      const res = await fetch('/api/kronos-bot/state', { cache: 'no-store' });
      if (res.ok) {
        const payload = await res.json();
        const st = payload.state || payload;
        const bot8 = bots.find(b => b.id === 'BOT-08');
        if (bot8 && st) {
          const active = Array.isArray(st.active_positions) ? st.active_positions : [];
          const wl = Array.isArray(st.watchlist) ? st.watchlist : [];
          const eq = parseFloat(st.account && st.account.equity_usd ? st.account.equity_usd : '200') || 200;
          const initEq = parseFloat(st.account && st.account.initial_equity_usd ? st.account.initial_equity_usd : '200') || 200;
          const openUpnl = active.reduce((acc, p) => acc + (parseFloat(p.unrealized_pnl_usd || '0') || 0), 0);
          const pnl = (eq - initEq) + openUpnl;
          const cal = st.calibration || {};
          const trades = Number(cal.trades_count || 0);
          const wins = Number(cal.wins || 0);
          const losses = Number(cal.losses || 0);
          const wlTxt = `${wins}W-${losses}L`;
          const wr = cal.win_rate_pct !== undefined ? `${Number(cal.win_rate_pct).toFixed(0)}%` : '--';
          const dd = st.darwin_defense || {};
          const darwinTag = dd.enabled ? (dd.source === 'DARWIN_DYNAMIC' ? 'DARWIN' : 'SHIELD') : '1H';
          const topSym = active.length
            ? String(active[0].symbol)
            : (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'BTCUSDT');

          bot8.paused = (st.bot_state === 'UNLOADED_FLAT' || st.bot_state === 'DAILY_HALTED');
          bot8.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot8.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot8.pnlPositive = pnl >= 0;
          bot8.role = dd.enabled ? 'Neural 1H · Darwin' : 'Pure Neural 1H';
          if (active.length) {
            bot8.winRateText = trades > 0
              ? `1H · ${active.length} OPEN · ${wlTxt}`
              : `1H · ${active.length} OPEN · WR ${wr}`;
          } else if (st.auto_trade) {
            bot8.winRateText = trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${darwinTag}`;
          } else {
            bot8.winRateText = st.bot_state === 'UNLOADED_FLAT'
              ? 'UNLOADED'
              : (trades > 0 ? `STANDBY · ${wlTxt}` : `STANDBY · ${darwinTag}`);
          }

          // Truth-grounded 6-worker representation from live /api/kronos-bot/state
          const ms = st.model_status || {};
          const modelNameList = Array.isArray(ms.loaded_models)
            ? ms.loaded_models.map(m => (m && typeof m === 'object' ? (m.name || m.model_id || 'Kronos') : String(m))).filter(Boolean)
            : [];
          const modelsLoaded = modelNameList.length > 0;
          const modelNames = modelsLoaded ? modelNameList.join(' + ') : 'Not loaded';
          const qualRows = wl.filter(w => Boolean(w.qualified));
          const pinnedRows = wl.filter(w => Boolean(w.qualified_pin));
          const topQ = qualRows[0] || null;
          const cycleSec = st.last_cycle_ms ? `${(Number(st.last_cycle_ms) / 1000).toFixed(1)}s` : '--';
          const selCnt = Number(dd.selected_count || 0);
          const blkCnt = Number(dd.blocked_count || 0);

          bot8.gates = [
            {
              key: 'DARWIN',
              label: 'Worker 1 · Darwin First-Defense Shield',
              passed: Boolean(dd.enabled) && selCnt > 0,
              detail: dd.enabled
                ? `${selCnt} healthy selected · ${blkCnt} toxic/benched shielded (${dd.source || 'DARWIN'})`
                : 'Darwin shield disabled'
            },
            {
              key: 'CACHE',
              label: 'Worker 2 · Shared Market Cache (1H Tail[-512])',
              passed: wl.length > 0,
              detail: `${wl.length} watchlist assets · zero-redundancy shared klines + @kline_1m WS`
            },
            {
              key: 'KRONOS',
              label: 'Worker 3 · Kronos-AI 1H→H+12 Forecaster',
              passed: modelsLoaded,
              detail: modelsLoaded
                ? `${modelNames} · last cycle ${cycleSec} · 15m refresh`
                : `Model ${st.bot_state || 'UNLOADED'}`
            },
            {
              key: 'VETO',
              label: 'Worker 4 · 0.75x Haircut + 1.5x ATR Veto Gate',
              passed: qualRows.length > 0,
              detail: topQ
                ? `${qualRows.length} #QUALIFIED · #1 ${topQ.symbol} ${topQ.direction || ''} (EV ${topQ.ev_pct ?? '--'}%)`
                : `0 qualified across ${wl.length} scanned assets`
            },
            {
              key: 'PAPER',
              label: 'Worker 5 · Paper Broker (+1R Partial-TP & BE)',
              passed: Boolean(st.auto_trade) || active.length > 0,
              detail: st.auto_trade
                ? `AUTO-PAPER ON · ${active.length} open · ${wlTxt} (${wr})`
                : `STANDBY (auto_trade=OFF) · ${active.length} open · ${wlTxt}`
            },
            {
              key: 'TRACK',
              label: 'Worker 6 · 13h #QUALIFIED Pin & Decimal Ledger',
              passed: pinnedRows.length > 0 || trades > 0,
              detail: `${pinnedRows.length} pinned (13h H+12 tracker) · Equity $${eq.toFixed(2)} · ${trades} closed`
            }
          ];

          const workerSignals = [
            dd.enabled ? `${selCnt} OK/${blkCnt} BLK` : 'OFF',
            `${wl.length} SYM`,
            modelsLoaded ? `${cycleSec}` : 'IDLE',
            qualRows.length > 0 ? `${qualRows.length} QUAL` : '0 QUAL',
            st.auto_trade ? (active.length ? `${active.length} OPEN` : 'ARMED') : 'STDBY',
            pinnedRows.length > 0 ? `${pinnedRows.length} PIN` : `${trades} TR`
          ];

          bot8.workers.forEach((w, idx) => {
            w.signal = workerSignals[idx] || '';
            if (!bot8.paused && bot8.gates[idx] && bot8.gates[idx].passed) {
              w.activePulse = 0.8;
            } else {
              w.activePulse = 0;
            }
          });

          if (selectedBotId === bot8.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    try {
      const resC = await fetch('/api/kronos-bot/challengers', { cache: 'no-store' });
      if (resC.ok) {
        const dataC = await resC.json();
        (dataC.challengers || []).forEach((c) => {
          if (c.bot_id === 'BOT-09' || c.bot_id === 'BOT-10') return;
          const b = bots.find(x => x.id === c.bot_id);
          if (!b) return;
          const pnl = parseFloat(c.net_pnl_usd || '0') || 0;
          b.paused = !c.online;
          b.pair = `${String(c.active_symbol || 'BTCUSDT').replace('USDT', '')}/USDT`;
          b.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          b.pnlPositive = pnl >= 0;
          b.winRateText = c.open_positions > 0
            ? `${c.timeframe.toUpperCase()} · ${c.open_positions} OPEN`
            : `${c.timeframe.toUpperCase()} · ${c.closed_trades}T`;
        });
      }
    } catch (_) { /* silent */ }

    try {
      const resB02 = await fetch('/api/bot02/state', { cache: 'no-store' });
      if (resB02.ok) {
        const p02 = await resB02.json();
        const st02 = p02.state || p02;
        const bot02 = bots.find(b => b.id === 'BOT-02');
        if (bot02 && st02) {
          const active = Array.isArray(st02.open_positions) ? st02.open_positions : [];
          const wl = Array.isArray(st02.watchlist) ? st02.watchlist : [];
          const eq = parseFloat(st02.paper_equity_usd || '200') || 200;
          const initEq = parseFloat(st02.initial_equity_usd || '200') || 200;
          const openUpnl = active.reduce((acc, p) => acc + (parseFloat(p.unrealized_pnl_usd || '0') || 0), 0);
          const pnl = (eq - initEq) + openUpnl;
          const wins = Number(st02.win_count || 0);
          const losses = Number(st02.loss_count || 0);
          const trades = wins + losses;
          const wlTxt = `${wins}W-${losses}L`;
          const wr = st02.win_rate_pct !== undefined ? `${Number(st02.win_rate_pct).toFixed(0)}%` : '--';
          const dw = st02.darwin_summary || {};
          const goCnt = Number(st02.go_count || 0);
          const swCnt = Number(st02.sweep_count || 0);
          const topSym = active.length
            ? String(active[0].symbol)
            : (st02.top_go_symbol || st02.top_sweep_symbol || (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'SOLUSDT'));

          bot02.paused = !st02.auto_trade && active.length === 0;
          bot02.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot02.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot02.pnlPositive = pnl >= 0;
          bot02.winRateText = active.length
            ? `V3 · ${active.length} OPEN`
            : (st02.auto_trade
              ? (trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${goCnt} GO / ${swCnt} SW`)
              : (trades > 0 ? `STDBY · ${wlTxt}` : `V3 · ${swCnt} SWEEPS`));

          const btcTide = (st02.btc_tide && st02.btc_tide.btc_trend) || 'UNKNOWN';
          bot02.gates = [
            {
              key: 'RADAR',
              label: 'Worker 1 · 15m Prey & WS OFI/ΔOI Radar',
              passed: wl.length > 0,
              detail: `${wl.length} V3 symbols scanned · BTC ${btcTide}`
            },
            {
              key: 'SWEEP',
              label: 'Worker 2 · 4h Liquidity Sweep + 1h CVD Absorption',
              passed: swCnt > 0 || goCnt > 0,
              detail: `${swCnt} active traps · ${goCnt} full V3 GO`
            },
            {
              key: 'DARWIN',
              label: 'Worker 3 · Darwin CELL_C Toxic Chop Shield',
              passed: Number(dw.non_chop || 0) > 0,
              detail: `${dw.non_chop || 0} healthy · ${dw.chop_shielded || 0} toxic shielded`
            },
            {
              key: 'KEV',
              label: 'Worker 4 · Lesson #10 Net-RR + R_drag Physics',
              passed: true,
              detail: 'SL 2.0× / TP 3.6× ATR · +1.1R BE + 1.6× Trail'
            },
            {
              key: 'EXEC',
              label: 'Worker 5 · BOT-02 V3 Paper Broker',
              passed: Boolean(st02.auto_trade) || active.length > 0,
              detail: `${st02.auto_trade ? 'AUTO-PAPER ON' : 'STANDBY'} · ${active.length} open · $${eq.toFixed(2)}`
            },
            {
              key: 'LEDGER',
              label: 'Worker 6 · Unified SQLite + Alpha Brain Ledger',
              passed: true,
              detail: `${wlTxt} · WR ${wr} · PF ${st02.profit_factor || '0.00'}×`
            }
          ];

          const wSigs02 = [
            `${wl.length} SYM`,
            `${swCnt} SW`,
            `${dw.non_chop || 0}/${dw.chop_shielded || 0}`,
            `${goCnt} GO`,
            st02.auto_trade ? (active.length ? `${active.length} OPEN` : 'ARMED') : 'STDBY',
            wlTxt
          ];
          bot02.workers.forEach((w, idx) => {
            w.signal = wSigs02[idx] || '';
            w.activePulse = (!bot02.paused && bot02.gates[idx] && bot02.gates[idx].passed) ? 0.85 : 0;
          });
          if (selectedBotId === bot02.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    try {
      const resB03 = await fetch('/api/bot03/state', { cache: 'no-store' });
      if (resB03.ok) {
        const p03 = await resB03.json();
        const st03 = p03.state || p03;
        const bot03 = bots.find(b => b.id === 'BOT-03');
        if (bot03 && st03) {
          const active = Array.isArray(st03.open_positions) ? st03.open_positions : [];
          const wl = Array.isArray(st03.watchlist) ? st03.watchlist : [];
          const eq = parseFloat(st03.paper_equity_usd || '200') || 200;
          const initEq = parseFloat(st03.initial_equity_usd || '200') || 200;
          const pnl = eq - initEq;
          const wins = Number(st03.win_count || 0);
          const losses = Number(st03.loss_count || 0);
          const trades = wins + losses;
          const wlTxt = `${wins}W-${losses}L`;
          const wr = st03.win_rate_pct !== undefined ? `${Number(st03.win_rate_pct).toFixed(0)}%` : '--';
          const dw = st03.darwin_summary || {};
          const goCnt = Number(st03.go_count || 0);
          const gCnt = Number(st03.golden_count || 0);
          const sqCnt = Number(st03.squeeze_count || 0);
          const fReg = (st03.forest && st03.forest.macro_regime) || 'SCAN';
          const topSym = active.length
            ? String(active[0].symbol)
            : (st03.top_go_symbol || st03.top_golden_symbol || (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'ETHUSDT'));

          bot03.paused = !st03.auto_trade && active.length === 0;
          bot03.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot03.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot03.pnlPositive = pnl >= 0;
          bot03.winRateText = active.length
            ? `V2 · ${active.length} OPEN`
            : (st03.auto_trade
              ? (trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${gCnt}★ / ${sqCnt} SQZ`)
              : (trades > 0 ? `STDBY · ${wlTxt}` : `V2 · ${gCnt} GOLDEN`));

          bot03.gates = [
            {
              key: 'FOREST',
              label: 'Worker 1 · 1H Forest Breadth & BTC Spine',
              passed: wl.length > 0,
              detail: `${fReg} (${(st03.forest && st03.forest.breadth_pct) || '50'}% > EMA50)`
            },
            {
              key: 'SQUEEZE',
              label: 'Worker 2 · 12h Volatility-Squeeze Coil & KER12',
              passed: sqCnt > 0 || goCnt > 0,
              detail: `${sqCnt} compressed coils · ${goCnt} V2 GO`
            },
            {
              key: 'GOLDEN_DARWIN',
              label: 'Worker 3 · ★ Golden Assets → Darwin Arena Feed',
              passed: gCnt > 0 || Number(dw.non_chop || 0) > 0,
              detail: `${gCnt} Golden promoted · ${dw.non_chop || 0} Darwin healthy`
            },
            {
              key: 'CONSULTANT_ACR',
              label: 'Worker 4 · Quant Consultant ACR + 8h Carry',
              passed: true,
              detail: 'ACR ≥ 0.55 · SL 2.0× / TP 3.6× · +1.15R (+0.40R Lock)'
            },
            {
              key: 'EXEC',
              label: 'Worker 5 · BOT-03 V2 24/7 Realistic Paper Broker',
              passed: Boolean(st03.auto_trade) || active.length > 0,
              detail: `${st03.auto_trade ? '24/7 AUTO-PAPER' : 'PAUSED'} · ${active.length} open · $${eq.toFixed(2)}`
            },
            {
              key: 'LEDGER',
              label: 'Worker 6 · Dual Paper & AWS Live Trade Ledger',
              passed: true,
              detail: `${wlTxt} · WR ${wr} · PF ${st03.profit_factor || '0.00'}×`
            }
          ];

          const wSigs03 = [
            `${(st03.forest && st03.forest.breadth_pct) || '50'}%`,
            `${sqCnt} SQZ`,
            `${gCnt} ★`,
            `${goCnt} GO`,
            st03.auto_trade ? (active.length ? `${active.length} OPEN` : '24/7 ON') : 'STDBY',
            wlTxt
          ];
          bot03.workers.forEach((w, idx) => {
            w.signal = wSigs03[idx] || '';
            w.activePulse = (!bot03.paused && bot03.gates[idx] && bot03.gates[idx].passed) ? 0.85 : 0;
          });
          if (selectedBotId === bot03.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    try {
      const resB04 = await fetch('/api/bot04/state', { cache: 'no-store' });
      if (resB04.ok) {
        const p04 = await resB04.json();
        const st04 = p04.state || p04;
        const bot04 = bots.find(b => b.id === 'BOT-04');
        if (bot04 && st04) {
          const active = Array.isArray(st04.open_positions) ? st04.open_positions : [];
          const wl = Array.isArray(st04.watchlist) ? st04.watchlist : [];
          const eq = parseFloat(st04.paper_equity_usd || '200') || 200;
          const initEq = parseFloat(st04.initial_equity_usd || '200') || 200;
          const pnl = eq - initEq;
          const wins = Number(st04.win_count || 0);
          const losses = Number(st04.loss_count || 0);
          const trades = wins + losses;
          const wlTxt = `${wins}W-${losses}L`;
          const wr = st04.win_rate_pct !== undefined ? `${Number(st04.win_rate_pct).toFixed(0)}%` : '--';
          const dw = st04.darwin_summary || {};
          const goCnt = Number(st04.go_count || 0);
          const gCnt = Number(st04.golden_count || 0);
          const lamCnt = Number(st04.laminar_count || 0);
          const fReg = (st04.forest && st04.forest.macro_regime) || 'SCAN';
          const topSym = active.length
            ? String(active[0].symbol)
            : (st04.top_go_symbol || st04.top_golden_symbol || (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'BNBUSDT'));

          bot04.paused = !st04.auto_trade && active.length === 0;
          bot04.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot04.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot04.pnlPositive = pnl >= 0;
          bot04.winRateText = active.length
            ? `V2 · ${active.length} OPEN`
            : (st04.auto_trade
              ? (trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${gCnt}★ / ${lamCnt} LAM`)
              : (trades > 0 ? `STDBY · ${wlTxt}` : `V2 · ${gCnt} GOLDEN`));

          bot04.gates = [
            { key: 'ST4H', label: 'Worker 1 · 4H SuperTrend(10, 2.5) + EMA10/20/50', passed: wl.length > 0, detail: `${fReg} (${(st04.forest && st04.forest.breadth_pct) || '50'}% > 4H EMA20)` },
            { key: 'CHOP', label: 'Worker 2 · Dreiss CHOP(14) ≤ 52 & Kaufman ER10', passed: lamCnt > 0 || goCnt > 0, detail: `${lamCnt} laminar waves · ${goCnt} V2 GO` },
            { key: 'DARWIN', label: 'Worker 3 · ★ Storm-Surge Golden → Darwin Feed', passed: gCnt > 0 || Number(dw.non_chop || 0) > 0, detail: `${gCnt} Golden promoted · ${dw.non_chop || 0} Darwin healthy` },
            { key: 'ADX_VI', label: 'Worker 4 · Wilder ADX≥20 + Vortex + Tsunami Gov', passed: true, detail: `Phase: ${(st04.storm_protocol && st04.storm_protocol.phase) || 'NORMAL_WATERS'} · SL 1.8× / TP 3.8×` },
            { key: 'EXEC', label: 'Worker 5 · BOT-04 V2 24/7 Realistic Paper Broker', passed: Boolean(st04.auto_trade) || active.length > 0, detail: `${st04.auto_trade ? '24/7 AUTO-PAPER' : 'PAUSED'} · ${active.length} open · $${eq.toFixed(2)}` },
            { key: 'LEDGER', label: 'Worker 6 · Dual Paper & AWS Live Decimal Ledger', passed: true, detail: `${wlTxt} · WR ${wr} · PF ${st04.profit_factor || '0.00'}×` }
          ];

          const wSigs04 = [
            `${(st04.forest && st04.forest.breadth_pct) || '50'}%`,
            `${lamCnt} LAM`,
            `${gCnt} ★`,
            `${goCnt} GO`,
            st04.auto_trade ? (active.length ? `${active.length} OPEN` : '24/7 ON') : 'STDBY',
            wlTxt
          ];
          bot04.workers.forEach((w, idx) => {
            w.signal = wSigs04[idx] || '';
            w.activePulse = (!bot04.paused && bot04.gates[idx] && bot04.gates[idx].passed) ? 0.85 : 0;
          });
          if (selectedBotId === bot04.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    try {
      const resB09 = await fetch('/api/bot09/state', { cache: 'no-store' });
      if (resB09.ok) {
        const p09 = await resB09.json();
        const st09 = p09.state || p09;
        const bot09 = bots.find(b => b.id === 'BOT-09');
        if (bot09 && st09) {
          const active = Array.isArray(st09.active_positions) ? st09.active_positions : [];
          const wl = Array.isArray(st09.watchlist) ? st09.watchlist : [];
          const eq = parseFloat(st09.account && st09.account.equity_usd ? st09.account.equity_usd : '200') || 200;
          const initEq = parseFloat(st09.account && st09.account.initial_equity_usd ? st09.account.initial_equity_usd : '200') || 200;
          const openUpnl = active.reduce((acc, p) => acc + (parseFloat(p.unrealized_pnl_usd || '0') || 0), 0);
          const pnl = (eq - initEq) + openUpnl;
          const cal = st09.calibration || {};
          const trades = Number(cal.trades_count || 0);
          const wins = Number(cal.wins || 0);
          const losses = Number(cal.losses || 0);
          const wlTxt = `${wins}W-${losses}L`;
          const wr = cal.win_rate_pct !== undefined ? `${Number(cal.win_rate_pct).toFixed(0)}%` : '--';
          const dd = st09.darwin_defense || {};
          const ss = st09.sigma_summary || {};
          const ms = st09.model_status || {};
          const modelNames = Array.isArray(ms.loaded_models)
            ? ms.loaded_models.map(m => (m && typeof m === 'object' ? (m.name || m.model_id || 'Kronos') : String(m))).filter(Boolean)
            : [];
          const modelsLoaded = modelNames.length > 0;
          const dualGo = wl.filter(w => Boolean(w.dual_qualified)).length;
          const cycleSec = st09.last_cycle_ms ? `${(Number(st09.last_cycle_ms) / 1000).toFixed(1)}s` : '--';
          const selCnt = Number(dd.selected_count || 0);
          const blkCnt = Number(dd.blocked_count || 0);
          const topSym = active.length
            ? String(active[0].symbol)
            : (ss.top_win_prob_symbol || (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'BTCUSDT'));

          bot09.paused = (st09.bot_state === 'DAILY_HALTED');
          bot09.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot09.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot09.pnlPositive = pnl >= 0;
          bot09.winRateText = active.length
            ? `6σ · ${active.length} OPEN`
            : (st09.auto_trade
              ? (trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${dualGo} GO`)
              : (trades > 0 ? `STDBY · ${wlTxt}` : `6σ · ${ss.avg_sigma_level || '0.00'}σ`));

          bot09.gates = [
            {
              key: 'DARWIN',
              label: 'Worker 1 · Darwin First-Defense Shield',
              passed: Boolean(dd.enabled) && selCnt > 0,
              detail: dd.enabled ? `${selCnt} healthy · ${blkCnt} toxic shielded` : 'Darwin disabled'
            },
            {
              key: 'KRONOS',
              label: 'Worker 2 · Kronos-mini 1H→H+12 Cone',
              passed: modelsLoaded,
              detail: modelsLoaded ? `${modelNames.join(' + ')} · ${cycleSec}` : 'Model standby'
            },
            {
              key: 'ZZONE',
              label: 'Worker 3 · Gaussian/MAD Z-Zone & Shock Guard',
              passed: Number(ss.sigma_zone_go || 0) > 0,
              detail: `${ss.sigma_zone_go || 0} GO · ${ss.sigma_zone_veto || 0} VETO (Tail[-512])`
            },
            {
              key: 'DELTA',
              label: 'Worker 4 · Δ4Z Velocity & Δ²Z Inflection',
              passed: Number(ss.delta_go || 0) > 0,
              detail: `${ss.delta_go || 0} GO · ${ss.delta_veto || 0} VETO (1st/2nd derivatives)`
            },
            {
              key: 'SIGMA6',
              label: 'Worker 5 · Pred Error e_t & 6σ Cpk Gate',
              passed: Number(ss.pred_err_go || 0) > 0,
              detail: `${ss.pred_err_go || 0} GO · Avg ${ss.avg_sigma_level || '0.00'}σ · Top ${ss.top_win_prob_score || '0'}%`
            },
            {
              key: 'PAPER',
              label: 'Worker 6 · WinProb-Ranked Paper Broker',
              passed: Boolean(st09.auto_trade) || active.length > 0,
              detail: `${st09.auto_trade ? 'AUTO-PAPER ON' : 'STANDBY'} · ${active.length} open · ${wlTxt} · $${eq.toFixed(2)}`
            }
          ];

          const wSigs09 = [
            dd.enabled ? `${selCnt}/${blkCnt}` : 'OFF',
            modelsLoaded ? cycleSec : 'IDLE',
            `${ss.sigma_zone_go || 0} GO`,
            `${ss.delta_go || 0} GO`,
            `${ss.avg_sigma_level || '0.0'}σ`,
            st09.auto_trade ? (active.length ? `${active.length} OPEN` : 'ARMED') : 'STDBY'
          ];
          bot09.workers.forEach((w, idx) => {
            w.signal = wSigs09[idx] || '';
            w.activePulse = (!bot09.paused && bot09.gates[idx] && bot09.gates[idx].passed) ? 0.85 : 0;
          });
          if (selectedBotId === bot09.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    try {
      const resB10 = await fetch('/api/bot10/state', { cache: 'no-store' });
      if (resB10.ok) {
        const p10 = await resB10.json();
        const st10 = p10.state || p10;
        const bot10 = bots.find(b => b.id === 'BOT-10');
        if (bot10 && st10) {
          const active = Array.isArray(st10.active_positions) ? st10.active_positions : [];
          const wl = Array.isArray(st10.watchlist) ? st10.watchlist : [];
          const eq = parseFloat(st10.account && st10.account.equity_usd ? st10.account.equity_usd : '200') || 200;
          const initEq = parseFloat(st10.account && st10.account.initial_equity_usd ? st10.account.initial_equity_usd : '200') || 200;
          const openUpnl = active.reduce((acc, p) => acc + (parseFloat(p.unrealized_pnl_usd || '0') || 0), 0);
          const pnl = (eq - initEq) + openUpnl;
          const cal = st10.calibration || {};
          const trades = Number(cal.trades_count || 0);
          const wins = Number(cal.wins || 0);
          const losses = Number(cal.losses || 0);
          const wlTxt = `${wins}W-${losses}L`;
          const wr = cal.win_rate_pct !== undefined ? `${Number(cal.win_rate_pct).toFixed(0)}%` : '--';
          const dd = st10.darwin_defense || {};
          const ws = st10.whale_summary || {};
          const ms = st10.model_status || {};
          const modelNames = Array.isArray(ms.loaded_models)
            ? ms.loaded_models.map(m => (m && typeof m === 'object' ? (m.name || m.model_id || 'Kronos') : String(m))).filter(Boolean)
            : [];
          const modelsLoaded = modelNames.length > 0;
          const dualGo = wl.filter(w => Boolean(w.dual_qualified)).length;
          const cycleSec = st10.last_cycle_ms ? `${(Number(st10.last_cycle_ms) / 1000).toFixed(1)}s` : '--';
          const selCnt = Number(dd.selected_count || 0);
          const blkCnt = Number(dd.blocked_count || 0);
          const topSym = active.length
            ? String(active[0].symbol)
            : (wl.length && wl[0].symbol ? String(wl[0].symbol) : 'BTCUSDT');

          bot10.paused = (st10.bot_state === 'DAILY_HALTED');
          bot10.pair = `${topSym.replace('USDT', '')}/USDT`;
          bot10.pnlText = `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}`;
          bot10.pnlPositive = pnl >= 0;
          bot10.winRateText = active.length
            ? `WHALE · ${active.length} OPEN`
            : (st10.auto_trade
              ? (trades > 0 ? `PAPER · ${wlTxt} · ${wr}` : `PAPER · ${dualGo} GO`)
              : (trades > 0 ? `STDBY · ${wlTxt}` : `STDBY · ${ws.oi_go || 0} OI-GO`));

          bot10.gates = [
            {
              key: 'DARWIN',
              label: 'Worker 1 · Darwin First-Defense Shield',
              passed: Boolean(dd.enabled) && selCnt > 0,
              detail: dd.enabled ? `${selCnt} healthy · ${blkCnt} toxic shielded` : 'Darwin disabled'
            },
            {
              key: 'KRONOS',
              label: 'Worker 2 · Kronos-AI 1H→H+12 Forecaster',
              passed: modelsLoaded,
              detail: modelsLoaded ? `${modelNames.join(' + ')} · ${cycleSec}` : 'Shared registry standby'
            },
            {
              key: 'OI',
              label: 'Worker 3 · Open Interest 4h Delta Gate',
              passed: Number(ws.oi_go || 0) > 0,
              detail: `${ws.oi_go || 0} GO · ${ws.oi_veto || 0} VETO (Binance openInterestHist)`
            },
            {
              key: 'WHALE',
              label: 'Worker 4 · Top-20% Whale Margin Ratio',
              passed: Number(ws.whales_go || 0) > 0,
              detail: `${ws.whales_go || 0} GO · ${ws.whales_veto || 0} VETO (topLongShortPositionRatio)`
            },
            {
              key: 'FUND',
              label: 'Worker 5 · 8h Funding Crowding Veto',
              passed: Number(ws.funding_go || 0) > 0,
              detail: `${ws.funding_go || 0} GO · ${ws.funding_veto || 0} VETO (squeeze defense)`
            },
            {
              key: 'PAPER',
              label: 'Worker 6 · Independent Paper Broker',
              passed: Boolean(st10.auto_trade) || active.length > 0,
              detail: `${st10.auto_trade ? 'AUTO-PAPER ON' : 'STANDBY'} · ${active.length} open · ${wlTxt} · $${eq.toFixed(2)}`
            }
          ];

          const wSigs = [
            dd.enabled ? `${selCnt}/${blkCnt}` : 'OFF',
            modelsLoaded ? cycleSec : 'IDLE',
            `${ws.oi_go || 0} GO`,
            `${ws.whales_go || 0} GO`,
            `${ws.funding_go || 0} GO`,
            st10.auto_trade ? (active.length ? `${active.length} OPEN` : 'ARMED') : 'STDBY'
          ];
          bot10.workers.forEach((w, idx) => {
            w.signal = wSigs[idx] || '';
            w.activePulse = (!bot10.paused && bot10.gates[idx] && bot10.gates[idx].passed) ? 0.85 : 0;
          });
          if (selectedBotId === bot10.id) renderInspector();
        }
      }
    } catch (_) { /* silent */ }

    if (typeof renderFleetRoster === 'function') renderFleetRoster();
  }

  // --- 18. BOOTSTRAP ENTRY POINT ---
  function init() {
    canvas = document.getElementById('neuralCanvas');
    if (!canvas) return;
    ctx = canvas.getContext('2d');

    initBots(10);
    resizeCanvas();
    window.addEventListener('resize', resizeCanvas);

    setupControls();
    setupPanAndDrag();

    const schemaEl = document.getElementById('schemaContent');
    if (schemaEl) {
      schemaEl.textContent = `// 1. 8-Bot Frontend Bridge API (window.BotSwarmBridge)
window.BotSwarmBridge.setTopology({
  bots: [
    { id: "BOT-01", name: "LIGHTNING", role: "Scalp Velocity", accent: "#f5c869", pair: "SOL/USDT" },
    { id: "BOT-02", name: "TIGER", role: "Prey Radar", accent: "#38bdf8", pair: "BTC/USDT" },
    { id: "BOT-03", name: "MACRO", role: "Regime Forecast", accent: "#c084fc", pair: "ETH/USDT" },
    { id: "BOT-04", name: "STORM", role: "Trend Momentum", accent: "#34d399", pair: "BNB/USDT" },
    { id: "BOT-05", name: "NEON-5", role: "Trend Hunter", strategyKey: "neon-trend", accent: "#22d3ee", pair: "BTC/USDT" },
    { id: "BOT-06", name: "NEON-6", role: "Maker Arbiter", strategyKey: "neon-maker", accent: "#2dd4bf", pair: "LINK/USDT" },
    { id: "BOT-07", name: "HVN-ABS", role: "Order Flow Reversion", strategyKey: "hvn-absorption", accent: "#10b981", pair: "BTC/USDT" },
    { id: "BOT-08", name: "KRONOS-AI", role: "Pure Foundation Forecast", strategyKey: "pure-kronos-ai", accent: "#00f0ff", pair: "BTC/USDT" }
  ]
});

// 2. Fleet & Interactive Controls
window.BotSwarmBridge.setFleetSize(8);        // 8 | 7 | 6 | 4 | 3
window.BotSwarmBridge.focusBot("BOT-08");     // Smooth camera focus + open Inspector
window.BotSwarmBridge.setBotPaused("BOT-06", true);
window.BotSwarmBridge.syncNeonTelemetry();    // Pull live 6-gate telemetry from /api/neon/overview
window.BotSwarmBridge.syncHvnTelemetry();     // Pull live 3-gate telemetry from /api/hvn-absorption/status

// 3. WebSocket JSON Envelope (/swarm)
// { "type": "BEACON_UPSERT" | "WORKER_SIGNAL" | "TRADE_FILL" | "TOPOLOGY", "payload": { ... } }`;
    }

    // Hydrate Swarm bots with live telemetry and refresh every 15s while visible
    syncNeonTelemetry();
    syncHvnTelemetry();
    syncPureKronosSwarmBot();
    syncOneModelTelemetry();
    syncBot12Telemetry();
    syncAlphaBrainTelemetry();
    if (neonSyncTimer) clearInterval(neonSyncTimer);
    neonSyncTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncNeonTelemetry();
        syncHvnTelemetry();
        syncPureKronosSwarmBot();
        syncOneModelTelemetry();
        syncBot12Telemetry();
        syncAlphaBrainTelemetry();
      }
    }, 15000);

    connectWebSocket();

    lastTime = performance.now();
    animFrameId = requestAnimationFrame(render);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
