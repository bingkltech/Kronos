/**
 * ============================================================================
 * KRONOS UNIVERSAL BOT SETTINGS BASE
 * Unifies all bot config sources (bot_settings.json, bot_catalog.json,
 * scalper_config.json, tiger_config.json, neon_config.json,
 * bot5_neon_trend_config.json, bot6_neon_maker_config.json, and runtime states)
 * into a single schema-driven Fleet Settings Matrix & Live Parameter Editor.
 * Preserves exact string representations for Decimal-backed config values.
 * ============================================================================
 */
(function (global) {
  'use strict';

  const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));
  const notify = (msg, type) => {
    if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
      global.KronosUI.notifyUser(msg, type || 'info');
    } else if (typeof global.showStatus === 'function') {
      global.showStatus(type || 'info', msg);
    }
  };

  const state = {
    loading: false,
    bots: [],
    selectedBotId: 'NEON_5',
    compareLeftId: 'NEON_5',
    compareRightId: 'NEON_6',
    catalogMeta: {},
    categoryFilter: 'ALL',
    dirtyPatch: {},
    lastBacktestResult: null,
    liveQuota: null,
    recycler: null,
  };

  function getFieldValue(obj, path) {
    if (!obj || !path) return undefined;
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length; i++) {
      if (cur == null || typeof cur !== 'object') return undefined;
      cur = cur[parts[i]];
    }
    return cur;
  }

  function buildBotSchemas(res) {
    const paper = res.paper || {};
    const live = res.live || {};
    const lightning = (res.lightning && res.lightning.config) || {};
    const tiger = res.tiger || {};
    const tigerCfg = tiger.config || {};
    const neonStrat = (res.neon && res.neon.strategy) || {};
    const neonCfg = neonStrat.config || {};
    const bot5State = (res.bot5 && res.bot5.state) || {};
    const bot5Cfg = bot5State.config || {};
    const bot6State = (res.bot6 && res.bot6.state) || {};
    const bot6Cfg = bot6State.config || {};
    const hvnTel = (res.hvn && res.hvn.telemetry) || {};
    const kronosSt = (res.kronos && res.kronos.state) || {};
    const recyclerSt = res.recycler || {};

    return [
      {
        canonicalId: 'MACRO',
        slot: 'BOT-01',
        name: 'MACRO & LIVE ENGINE',
        category: 'META',
        viewTab: 'bot',
        configSource: 'data/bot_settings.json',
        enabled: Boolean((paper.autopilot && paper.autopilot.enabled) || (live.autopilot && live.autopilot.enabled)),
        execMode: live.autopilot && live.autopilot.enabled ? 'LIVE_FUTURES' : (paper.execution_mode || 'DRY_RUN'),
        riskPct: String(paper.base_risk_budget_pct || '1.5%').replace('%', ''),
        maxLev: String(paper.max_leverage ?? '5'),
        maxConc: String((live.trade_quota && live.trade_quota.allocation && live.trade_quota.allocation.macro) ?? '6'),
        tpTarget: '2.00R',
        feeGuard: '0.50% Net Hurdle',
        rawConfig: {
          paper_autopilot: paper.autopilot || {},
          live_autopilot: live.autopilot || {},
          trade_quota: live.trade_quota || {},
          base_risk_budget_pct: paper.base_risk_budget_pct,
          max_leverage: paper.max_leverage,
        },
        saveEndpoint: '/api/bot/autopilot/toggle',
        sections: [
          {
            title: 'Paper & Live Autopilot Runtime',
            fields: [
              { key: 'enabled', path: 'paper_autopilot.enabled', label: 'Paper Autopilot Enabled', type: 'boolean' },
              { key: 'interval_seconds', path: 'paper_autopilot.interval_seconds', label: 'Paper Scan Interval (sec)', type: 'int', min: 10, max: 3600 },
            ],
          },
        ],
        buildSavePayload: (patch) => ({
          ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
          ...(patch.interval_seconds !== undefined ? { interval_seconds: parseInt(String(patch.interval_seconds), 10) } : {}),
        }),
      },
      {
        canonicalId: 'LIGHTNING',
        slot: 'BOT-02',
        name: 'LIGHTNING SCALPER',
        category: 'HIGH_FREQ',
        viewTab: 'scalper',
        configSource: 'data/scalper_config.json',
        enabled: Boolean(lightning.enabled),
        execMode: String(lightning.execution_mode || 'SHADOW_PAPER'),
        riskPct: String((lightning.guardrails && lightning.guardrails.ringfenced_margin_usd) ?? '20.0') + ' USD',
        maxLev: String((lightning.guardrails && lightning.guardrails.isolated_leverage) ?? '4'),
        maxConc: String((lightning.guardrails && lightning.guardrails.max_concurrent_scalps) ?? '3'),
        tpTarget: `${(lightning.execution_targets && lightning.execution_targets.take_profit_net_pct) ?? '1.25'}%`,
        feeGuard: `Spread <= ${(lightning.guardrails && lightning.guardrails.max_spread_bps) ?? '2.5'}bps`,
        rawConfig: lightning,
        saveEndpoint: '/api/lightning/config',
        sections: [
          {
            title: 'Execution & Qualification',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'Engine Enabled', type: 'boolean' },
              { key: 'execution_mode', path: 'execution_mode', label: 'Execution Mode', type: 'select', options: ['SHADOW_PAPER', 'LIVE_ISOLATED'] },
              { key: 'min_win_probability_pct', path: 'min_win_probability_pct', label: 'Min Win Prob (%)', type: 'decimal_num' },
            ],
          },
          {
            title: 'Execution Targets & Ratchet',
            fields: [
              { key: 'execution_targets.take_profit_net_pct', path: 'execution_targets.take_profit_net_pct', label: 'Take Profit Net (%)', type: 'decimal_num' },
              { key: 'execution_targets.fast_profit_ratchet_pct', path: 'execution_targets.fast_profit_ratchet_pct', label: 'Fast Profit Ratchet (%)', type: 'decimal_num' },
              { key: 'execution_targets.stop_loss_pct', path: 'execution_targets.stop_loss_pct', label: 'Stop Loss (%)', type: 'decimal_num' },
              { key: 'execution_targets.max_duration_seconds', path: 'execution_targets.max_duration_seconds', label: 'Max Hold (sec)', type: 'int' },
              { key: 'execution_targets.stagnation_timeout_seconds', path: 'execution_targets.stagnation_timeout_seconds', label: 'Stagnation Cutoff (sec)', type: 'int' },
              { key: 'execution_targets.min_stagnation_mfe_pct', path: 'execution_targets.min_stagnation_mfe_pct', label: 'Min Stagnation MFE (%)', type: 'decimal_num' },
              { key: 'execution_targets.plateau_ratchet_seconds', path: 'execution_targets.plateau_ratchet_seconds', label: 'Plateau Ratchet (sec)', type: 'int' },
              { key: 'execution_targets.maker_first_pricing', path: 'execution_targets.maker_first_pricing', label: 'Maker-First Pricing', type: 'boolean' },
            ],
          },
          {
            title: 'Guardrails & Quarantine',
            fields: [
              { key: 'guardrails.ringfenced_margin_usd', path: 'guardrails.ringfenced_margin_usd', label: 'Ringfenced Margin ($)', type: 'decimal_num' },
              { key: 'guardrails.isolated_leverage', path: 'guardrails.isolated_leverage', label: 'Isolated Leverage (x)', type: 'int' },
              { key: 'guardrails.max_concurrent_scalps', path: 'guardrails.max_concurrent_scalps', label: 'Max Concurrent Scalps', type: 'int' },
              { key: 'guardrails.daily_loss_circuit_breaker_usd', path: 'guardrails.daily_loss_circuit_breaker_usd', label: 'Daily Loss Breaker ($)', type: 'decimal_num' },
              { key: 'guardrails.max_spread_bps', path: 'guardrails.max_spread_bps', label: 'Max Spread (bps)', type: 'decimal_num' },
              { key: 'guardrails.atr_stop_multiplier', path: 'guardrails.atr_stop_multiplier', label: 'ATR Stop Multiplier', type: 'decimal_num' },
              { key: 'guardrails.consecutive_loss_quarantine_count', path: 'guardrails.consecutive_loss_quarantine_count', label: 'Loss Quarantine Count', type: 'int' },
              { key: 'guardrails.min_symbol_24h_volume_usd', path: 'guardrails.min_symbol_24h_volume_usd', label: 'Min 24h Volume ($)', type: 'decimal_num' },
              { key: 'guardrails.post_exit_cooldown_seconds', path: 'guardrails.post_exit_cooldown_seconds', label: 'Post-Exit Cooldown (s)', type: 'int' },
            ],
          },
        ],
        buildSavePayload: (patch) => {
          const out = { execution_targets: {}, guardrails: {} };
          Object.keys(patch).forEach((k) => {
            if (k.startsWith('execution_targets.')) out.execution_targets[k.slice(18)] = patch[k];
            else if (k.startsWith('guardrails.')) out.guardrails[k.slice(11)] = patch[k];
            else out[k] = patch[k];
          });
          if (!Object.keys(out.execution_targets).length) delete out.execution_targets;
          if (!Object.keys(out.guardrails).length) delete out.guardrails;
          return out;
        },
      },
      {
        canonicalId: 'STALKING_TIGER',
        slot: 'BOT-03',
        name: 'STALKING TIGER',
        category: 'HIGH_FREQ',
        viewTab: 'tiger',
        configSource: 'data/tiger_config.json',
        enabled: true,
        execMode: 'ORDERFLOW_SNIPER',
        riskPct: `$${(tigerCfg.brackets && tigerCfg.brackets.risk_budget_per_trade_usd) || '0.60'}`,
        maxLev: String((tigerCfg.brackets && tigerCfg.brackets.leverage) ?? '5'),
        maxConc: String((tigerCfg.brackets && tigerCfg.brackets.max_concurrent_positions) ?? '5'),
        tpTarget: `${(tigerCfg.brackets && tigerCfg.brackets.calibrated_tp_price_pct) || '0.0120'}`,
        feeGuard: `Spread <= ${(tigerCfg.orderflow && tigerCfg.orderflow.max_spread_pct) || '0.0005'}`,
        rawConfig: tigerCfg,
        saveEndpoint: '/api/tiger/config',
        sections: [
          {
            title: 'Brackets & Volatility Parity Sizing',
            fields: [
              { key: 'risk_budget_per_trade_usd', path: 'brackets.risk_budget_per_trade_usd', label: 'Risk Budget / Trade ($)', type: 'decimal_str' },
              { key: 'volatility_parity_enabled', path: 'brackets.volatility_parity_enabled', label: 'Volatility Parity Sizing', type: 'boolean' },
              { key: 'min_notional_usd', path: 'brackets.min_notional_usd', label: 'Min Notional ($)', type: 'decimal_str' },
              { key: 'max_notional_usd', path: 'brackets.max_notional_usd', label: 'Max Notional ($)', type: 'decimal_str' },
              { key: 'calibrated_tp_price_pct', path: 'brackets.calibrated_tp_price_pct', label: 'Calibrated TP (%)', type: 'decimal_str' },
              { key: 'slow_vol_tp_price_pct', path: 'brackets.slow_vol_tp_price_pct', label: 'Slow Vol TP (%)', type: 'decimal_str' },
              { key: 'slow_vol_sl_price_pct', path: 'brackets.slow_vol_sl_price_pct', label: 'Slow Vol SL (%)', type: 'decimal_str' },
              { key: 'fast_vol_sl_price_pct', path: 'brackets.fast_vol_sl_price_pct', label: 'Fast Vol SL (%)', type: 'decimal_str' },
            ],
          },
          {
            title: 'Orderflow & BTC Tide Gates',
            fields: [
              { key: 'btc_tide_gate_enabled', path: 'orderflow.btc_tide_gate_enabled', label: 'BTC Tide Gate', type: 'boolean' },
              { key: 'btc_1m_dump_threshold_pct', path: 'orderflow.btc_1m_dump_threshold_pct', label: 'BTC 1m Dump Threshold', type: 'decimal_str' },
              { key: 'btc_cvd_dump_sigma', path: 'orderflow.btc_cvd_dump_sigma', label: 'BTC CVD Dump Sigma', type: 'decimal_str' },
              { key: 'macro_trend_filter_enabled', path: 'orderflow.macro_trend_filter_enabled', label: 'Macro Trend Filter', type: 'boolean' },
              { key: 'max_24h_outlier_move_pct', path: 'orderflow.max_24h_outlier_move_pct', label: 'Max 24h Outlier Cap', type: 'decimal_str' },
              { key: 'absorption_wick_min_ratio', path: 'orderflow.absorption_wick_min_ratio', label: 'Min Absorption Wick', type: 'decimal_str' },
              { key: 'max_candle_close_loc_pct', path: 'orderflow.max_candle_close_loc_pct', label: 'Max Candle Close Loc', type: 'decimal_str' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'NEON',
        slot: 'BOT-04',
        name: 'NEON-LEGACY FOUNDATION',
        category: 'NEON_SUITE',
        viewTab: 'neon',
        configSource: 'data/neon_config.json',
        enabled: Boolean(neonCfg.enabled),
        execMode: String(neonCfg.execution_mode || 'MAKER_FIRST_LIMIT'),
        riskPct: String(neonCfg.risk_per_trade_pct ?? '1.5'),
        maxLev: String(neonCfg.max_leverage ?? '3.5'),
        maxConc: String(neonCfg.max_concurrent_positions ?? '4'),
        tpTarget: `${neonCfg.tp_r_multiple ?? '2.0'}R`,
        feeGuard: `Maker ${neonCfg.maker_fee_rate ?? '0.0002'}`,
        rawConfig: neonCfg,
        saveEndpoint: '/api/neon/config',
        sections: [
          {
            title: 'Execution & Position Sizing',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'Strategy Enabled', type: 'boolean' },
              { key: 'execution_mode', path: 'execution_mode', label: 'Execution Mode', type: 'select', options: ['MAKER_FIRST_LIMIT', 'POST_ONLY_MAKER_LIMIT', 'TAKER_MARKET'] },
              { key: 'risk_per_trade_pct', path: 'risk_per_trade_pct', label: 'Risk / Trade (%)', type: 'decimal_num' },
              { key: 'max_leverage', path: 'max_leverage', label: 'Max Leverage (x)', type: 'decimal_num' },
              { key: 'max_concurrent_positions', path: 'max_concurrent_positions', label: 'Max Concurrent Positions', type: 'int' },
            ],
          },
          {
            title: 'Regime Gates & 2-Stage Ratchet',
            fields: [
              { key: 'min_adx_14', path: 'min_adx_14', label: 'Min ADX (14)', type: 'decimal_num' },
              { key: 'max_atr_extension', path: 'max_atr_extension', label: 'Max ATR Extension', type: 'decimal_num' },
              { key: 'sl_atr_multiplier', path: 'sl_atr_multiplier', label: 'SL ATR Multiplier', type: 'decimal_num' },
              { key: 'min_noise_floor_sl_pct', path: 'min_noise_floor_sl_pct', label: 'Min Noise Floor SL (%)', type: 'decimal_num' },
              { key: 'tp_r_multiple', path: 'tp_r_multiple', label: 'TP R-Multiple', type: 'decimal_num' },
              { key: 'be_lock_r_multiple', path: 'be_lock_r_multiple', label: 'BE Lock R-Multiple', type: 'decimal_num' },
              { key: 'trail_start_r_multiple', path: 'trail_start_r_multiple', label: 'Trail Start R-Multiple', type: 'decimal_num' },
              { key: 'max_hold_hours', path: 'max_hold_hours', label: 'Max Hold (hours)', type: 'int' },
              { key: 'sl_cooldown_minutes', path: 'sl_cooldown_minutes', label: 'SL Cooldown (min)', type: 'int' },
              { key: 'session_gate_enabled', path: 'session_gate_enabled', label: 'Session Gate Enabled', type: 'boolean' },
              { key: 'allow_quarantined_symbols', path: 'allow_quarantined_symbols', label: 'Allow Quarantined', type: 'boolean' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'NEON_5',
        slot: 'BOT-05',
        name: 'NEON-5 TREND RUNNER',
        category: 'NEON_SUITE',
        viewTab: 'bot5',
        configSource: 'data/bot5_neon_trend_config.json',
        enabled: Boolean(bot5Cfg.enabled),
        execMode: String(bot5Cfg.execution_mode || 'CONFIRMED_CLOSE_HYBRID'),
        riskPct: String(bot5Cfg.risk_per_trade_pct ?? '1.50'),
        maxLev: String(bot5Cfg.max_leverage ?? '3.5'),
        maxConc: String(bot5Cfg.max_concurrent_positions ?? '2'),
        tpTarget: `${bot5Cfg.tp_r_multiple ?? '2.30'}R`,
        feeGuard: `Max Fee/TP ${bot5Cfg.max_fee_to_tp_pct ?? '14.0'}%`,
        rawConfig: bot5Cfg,
        saveEndpoint: '/api/bot5/config',
        backtestEndpoint: '/api/bot5/backtest',
        defaultSymbol: 'BTCUSDT',
        sections: [
          {
            title: 'Execution & Confirmed-Close Guard',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'BOT-05 Enabled', type: 'boolean' },
              { key: 'auto_trade', path: 'auto_trade', label: 'Auto-Trade Dispatch', type: 'boolean' },
              { key: 'require_closed_candle', path: 'require_closed_candle', label: 'Require Closed 1h Candle', type: 'boolean' },
              { key: 'candlestick_veto_enabled', path: 'candlestick_veto_enabled', label: 'Candlestick Veto Gate', type: 'boolean' },
              { key: 'session_gate_enabled', path: 'session_gate_enabled', label: 'UTC Session Gate', type: 'boolean' },
              { key: 'allow_quarantined_symbols', path: 'allow_quarantined_symbols', label: 'Allow Quarantined', type: 'boolean' },
            ],
          },
          {
            title: 'Risk, Brackets & 2-Stage Ratchet (Decimal Exact)',
            fields: [
              { key: 'risk_per_trade_pct', path: 'risk_per_trade_pct', label: 'Risk / Trade (%)', type: 'decimal_str' },
              { key: 'max_leverage', path: 'max_leverage', label: 'Max Leverage (x)', type: 'decimal_str' },
              { key: 'max_concurrent_positions', path: 'max_concurrent_positions', label: 'Max Concurrent Slots', type: 'int' },
              { key: 'min_adx_14', path: 'min_adx_14', label: 'Min Wilder ADX (14)', type: 'decimal_str' },
              { key: 'max_adx_14', path: 'max_adx_14', label: 'Max Wilder ADX (14)', type: 'decimal_str' },
              { key: 'max_atr_extension', path: 'max_atr_extension', label: 'Max ATR Extension', type: 'decimal_str' },
              { key: 'sl_atr_multiplier', path: 'sl_atr_multiplier', label: 'SL ATR Multiplier', type: 'decimal_str' },
              { key: 'min_noise_floor_sl_pct', path: 'min_noise_floor_sl_pct', label: 'Min Noise Floor SL (%)', type: 'decimal_str' },
              { key: 'tp_r_multiple', path: 'tp_r_multiple', label: 'Runner TP (R)', type: 'decimal_str' },
              { key: 'be_lock_r_multiple', path: 'be_lock_r_multiple', label: 'BE Lock Trigger (R)', type: 'decimal_str' },
              { key: 'be_fee_buffer_pct', path: 'be_fee_buffer_pct', label: 'BE Fee Buffer (%)', type: 'decimal_str' },
              { key: 'trail_start_r_multiple', path: 'trail_start_r_multiple', label: 'ATR Trail Start (R)', type: 'decimal_str' },
              { key: 'trail_atr_multiplier', path: 'trail_atr_multiplier', label: 'Trail ATR Multiplier', type: 'decimal_str' },
              { key: 'max_hold_hours', path: 'max_hold_hours', label: 'Max Hold (hours)', type: 'int' },
              { key: 'sl_cooldown_minutes', path: 'sl_cooldown_minutes', label: 'SL Cooldown (min)', type: 'int' },
              { key: 'max_fee_to_tp_pct', path: 'max_fee_to_tp_pct', label: 'Max Fee-to-TP (%)', type: 'decimal_str' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'NEON_6',
        slot: 'BOT-06',
        name: 'NEON-6 MAKER ARBITER',
        category: 'NEON_SUITE',
        viewTab: 'bot6',
        configSource: 'data/bot6_neon_maker_config.json',
        enabled: Boolean(bot6Cfg.enabled),
        execMode: String(bot6Cfg.execution_mode || 'POST_ONLY_MAKER_LIMIT'),
        riskPct: String(bot6Cfg.risk_per_trade_pct ?? '1.20'),
        maxLev: String(bot6Cfg.max_leverage ?? '3.0'),
        maxConc: String(bot6Cfg.max_concurrent_positions ?? '2'),
        tpTarget: `${bot6Cfg.tp_r_multiple ?? '1.55'}R`,
        feeGuard: `Max Fee/TP ${bot6Cfg.max_fee_to_tp_pct ?? '10.0'}%`,
        rawConfig: bot6Cfg,
        saveEndpoint: '/api/bot6/config',
        backtestEndpoint: '/api/bot6/backtest',
        defaultSymbol: 'LINKUSDT',
        sections: [
          {
            title: 'Post-Only GTX Execution & Watchdog',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'BOT-06 Enabled', type: 'boolean' },
              { key: 'auto_trade', path: 'auto_trade', label: 'Auto-Trade Dispatch', type: 'boolean' },
              { key: 'require_closed_candle', path: 'require_closed_candle', label: 'Require Closed 1h Candle', type: 'boolean' },
              { key: 'candlestick_maker_confirm_enabled', path: 'candlestick_maker_confirm_enabled', label: 'Maker Confirm Gate', type: 'boolean' },
              { key: 'limit_pullback_atr_offset', path: 'limit_pullback_atr_offset', label: 'GTX Pullback Offset (ATR)', type: 'decimal_str' },
              { key: 'limit_cancel_timeout_minutes', path: 'limit_cancel_timeout_minutes', label: 'Unfilled Watchdog (min)', type: 'int' },
            ],
          },
          {
            title: 'Risk, Bounded ADX & Maker Brackets (Decimal Exact)',
            fields: [
              { key: 'risk_per_trade_pct', path: 'risk_per_trade_pct', label: 'Risk / Trade (%)', type: 'decimal_str' },
              { key: 'max_leverage', path: 'max_leverage', label: 'Max Leverage (x)', type: 'decimal_str' },
              { key: 'max_concurrent_positions', path: 'max_concurrent_positions', label: 'Max Concurrent Slots', type: 'int' },
              { key: 'min_adx_14', path: 'min_adx_14', label: 'Min ADX Floor', type: 'decimal_str' },
              { key: 'max_adx_14', path: 'max_adx_14', label: 'Max ADX Ceiling', type: 'decimal_str' },
              { key: 'max_atr_extension', path: 'max_atr_extension', label: 'Max ATR Extension', type: 'decimal_str' },
              { key: 'sl_atr_multiplier', path: 'sl_atr_multiplier', label: 'SL ATR Multiplier', type: 'decimal_str' },
              { key: 'min_noise_floor_sl_pct', path: 'min_noise_floor_sl_pct', label: 'Min Noise Floor SL (%)', type: 'decimal_str' },
              { key: 'tp_r_multiple', path: 'tp_r_multiple', label: 'Maker TP (R)', type: 'decimal_str' },
              { key: 'be_lock_r_multiple', path: 'be_lock_r_multiple', label: 'Fast BE Lock (R)', type: 'decimal_str' },
              { key: 'be_fee_buffer_pct', path: 'be_fee_buffer_pct', label: 'BE Fee Buffer (%)', type: 'decimal_str' },
              { key: 'max_hold_hours', path: 'max_hold_hours', label: 'Max Hold (hours)', type: 'int' },
              { key: 'max_fee_to_tp_pct', path: 'max_fee_to_tp_pct', label: 'Max Fee-to-TP (%)', type: 'decimal_str' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'HVN_ABSORPTION',
        slot: 'BOT-07',
        name: 'HVN-ABS ORDERFLOW',
        category: 'HIGH_FREQ',
        viewTab: 'fleet-matrix',
        configSource: 'data/hvn_absorption_config.json',
        enabled: Boolean(hvnTel.enabled),
        execMode: String((hvnTel.config && hvnTel.config.mode) || hvnTel.state || 'AUTO_ADAPTIVE'),
        riskPct: String((hvnTel.config && hvnTel.config.max_risk_per_trade_pct) ?? '0.0075'),
        maxLev: '3',
        maxConc: String((hvnTel.config && hvnTel.config.max_concurrent_positions) ?? '2'),
        tpTarget: `${(hvnTel.config && hvnTel.config.target_rr_ratio) ?? '2.0'}R`,
        feeGuard: `HVN Z >= ${(hvnTel.config && hvnTel.config.hvn_z_score) ?? '1.65'}`,
        rawConfig: hvnTel.config || hvnTel,
        saveEndpoint: '/api/hvn-absorption/config',
        sections: [
          {
            title: 'Orderflow & Preset Mode',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'Engine Enabled', type: 'boolean' },
              { key: 'mode', path: 'mode', label: 'Execution Mode', type: 'select', options: ['AUTO_ADAPTIVE', 'CONSERVATIVE', 'AGGRESSIVE'] },
              { key: 'preset', path: 'preset', label: 'Profile Preset', type: 'text' },
              { key: 'contra_mode', path: 'contra_mode', label: 'Contra Mode', type: 'boolean' },
              { key: 'enable_anti_spoofing', path: 'enable_anti_spoofing', label: 'Anti-Spoofing Guard', type: 'boolean' },
              { key: 'enable_regime_filter', path: 'enable_regime_filter', label: 'Regime Filter', type: 'boolean' },
            ],
          },
          {
            title: 'DOM & HVN Absorption Brackets',
            fields: [
              { key: 'hvn_z_score', path: 'hvn_z_score', label: 'HVN Z-Score', type: 'decimal_num' },
              { key: 'min_dom_score', path: 'min_dom_score', label: 'Min DOM Score', type: 'decimal_num' },
              { key: 'min_rr_ratio', path: 'min_rr_ratio', label: 'Min R:R Ratio', type: 'decimal_str' },
              { key: 'target_rr_ratio', path: 'target_rr_ratio', label: 'Target R:R Ratio', type: 'decimal_str' },
              { key: 'max_risk_per_trade_pct', path: 'max_risk_per_trade_pct', label: 'Max Risk / Trade', type: 'decimal_str' },
              { key: 'max_concurrent_positions', path: 'max_concurrent_positions', label: 'Max Positions', type: 'int' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'KRONOS_AI',
        slot: 'BOT-08',
        name: 'PURE KRONOS-AI CONE',
        category: 'META',
        viewTab: 'forecaster',
        configSource: '/api/kronos-bot/state + /control',
        enabled: Boolean(kronosSt.auto_trade ?? kronosSt.auto_entry_enabled ?? true),
        execMode: String((kronosSt.config && kronosSt.config.model_mode) || kronosSt.model_mode || 'two_stage'),
        riskPct: String(kronosSt.risk_per_trade_pct ?? '1.5'),
        maxLev: String(kronosSt.max_leverage ?? '3'),
        maxConc: String((kronosSt.config && kronosSt.config.max_concurrent_positions) ?? kronosSt.max_concurrent_positions ?? '2'),
        tpTarget: `R:R ${(kronosSt.config && kronosSt.config.min_rr_ratio) ?? '1.60'}`,
        feeGuard: `EV >= ${(kronosSt.config && kronosSt.config.min_net_ev_pct) ?? '0.0050'}`,
        rawConfig: { ...kronosSt, ...(kronosSt.config || {}), auto_trade: Boolean(kronosSt.auto_trade) },
        saveEndpoint: '/api/kronos-bot/control',
        sections: [
          {
            title: 'Autonomous Neural Engine',
            fields: [
              { key: 'auto_trade', path: 'auto_trade', label: 'Hourly Auto-Trade Armed', type: 'boolean' },
              { key: 'model_mode', path: 'model_mode', label: 'Model Mode', type: 'select', options: ['two_stage', 'mini', 'small'] },
            ],
          },
          {
            title: 'Trajectory Cone & Qualification Gates',
            fields: [
              { key: 'horizon_bars', path: 'horizon_bars', label: 'Horizon Bars (4-48)', type: 'int' },
              { key: 'stage_a_samples', path: 'stage_a_samples', label: 'Stage-A Samples (8-64)', type: 'int' },
              { key: 'stage_b_samples', path: 'stage_b_samples', label: 'Stage-B Samples (8-64)', type: 'int' },
              { key: 'temperature', path: 'temperature', label: 'Sampling Temperature', type: 'decimal_num' },
              { key: 'min_consensus', path: 'min_consensus', label: 'Min Consensus', type: 'decimal_str' },
              { key: 'min_net_ev_pct', path: 'min_net_ev_pct', label: 'Min Net EV (%)', type: 'decimal_str' },
              { key: 'min_rr_ratio', path: 'min_rr_ratio', label: 'Min R:R Ratio', type: 'decimal_str' },
            ],
          },
        ],
        customSave: async (patch) => {
          if (patch.auto_trade !== undefined) {
            await axios.post('/api/kronos-bot/control', { action: 'auto_trade', enabled: Boolean(patch.auto_trade) });
          }
          const knobKeys = ['model_mode', 'horizon_bars', 'stage_a_samples', 'stage_b_samples', 'temperature', 'min_consensus', 'min_net_ev_pct', 'min_rr_ratio'];
          const knobs = {};
          knobKeys.forEach((k) => { if (patch[k] !== undefined) knobs[k] = patch[k]; });
          if (Object.keys(knobs).length > 0) {
            await axios.post('/api/kronos-bot/control', { action: 'knobs', knobs });
          }
          return 'BOT-08 Pure Kronos-AI controls & knobs updated.';
        },
      },
      {
        canonicalId: 'CAPITAL_RECYCLER',
        slot: 'SENTINEL',
        name: 'OVERSEER RECYCLER',
        category: 'META',
        viewTab: 'tiger',
        configSource: '/api/recycler/status',
        enabled: true,
        execMode: 'AUTOPSY_GUARD',
        riskPct: '--',
        maxLev: '--',
        maxConc: `${recyclerSt.quarantined_count ?? 0} Quarantined`,
        tpTarget: `${recyclerSt.total_autopsies_logged ?? 0} Autopsies`,
        feeGuard: 'Zero-MFE Watchdog',
        rawConfig: recyclerSt,
        saveEndpoint: null,
        sections: [],
      },
      {
        canonicalId: 'ALPHA_BRAIN',
        slot: 'GOVERNOR',
        name: 'DARWIN & ALPHA',
        category: 'META',
        viewTab: 'intelligence',
        configSource: '/api/darwin/control/* + /api/alpha/control/*',
        enabled: !(res.alpha && res.alpha.training_paused),
        execMode: String((res.darwin && res.darwin.enforcement_mode) || 'ADVISORY'),
        riskPct: `ELO ${(res.alpha && res.alpha.active_champion && res.alpha.active_champion.elo_rating) ?? '1200'}`,
        maxLev: `Ring ${(res.darwin && res.darwin.funnel && res.darwin.funnel.execution_ring_count) ?? 12}/12`,
        maxConc: `${(res.darwin && res.darwin.funnel && res.darwin.funnel.total_candidates) ?? 50} Pool`,
        tpTarget: `PF ${(res.alpha && res.alpha.north_star && res.alpha.north_star.alpha_profit_factor) ?? '0.00'}x`,
        feeGuard: `Parity ${(res.alpha && res.alpha.neural_mastery && res.alpha.neural_mastery.live_paper_parity_pct) ?? '100'}%`,
        rawConfig: {
          enforcement_mode: String((res.darwin && res.darwin.enforcement_mode) || 'ADVISORY'),
          training_paused: Boolean(res.alpha && res.alpha.training_paused),
          darwin: res.darwin || {},
          alpha: res.alpha || {},
        },
        saveEndpoint: '/api/darwin/control/mode',
        sections: [
          {
            title: 'Darwin Habitat Governor & ALPHA Self-Play',
            fields: [
              { key: 'enforcement_mode', path: 'enforcement_mode', label: 'Darwin Enforcement Mode', type: 'select', options: ['ADVISORY', 'ENFORCE'] },
              { key: 'training_paused', path: 'training_paused', label: 'Pause ALPHA Self-Play Training', type: 'boolean' },
            ],
          },
        ],
        customSave: async (patch) => {
          if (patch.enforcement_mode !== undefined) {
            await axios.post('/api/darwin/control/mode', { mode: String(patch.enforcement_mode) });
          }
          if (patch.training_paused !== undefined) {
            await axios.post('/api/alpha/control/pause', { paused: Boolean(patch.training_paused) });
          }
          return 'Darwin enforcement & ALPHA training state updated.';
        },
      },
      {
        canonicalId: 'GLOBAL_SAFETY',
        slot: 'FLEET',
        name: 'GLOBAL FLEET OVERRIDES',
        category: 'META',
        viewTab: 'signal-desk',
        configSource: '/api/contra/* + /api/storm/*',
        enabled: Boolean((res.contra && res.contra.contra_mode) || (res.storm && res.storm.status && res.storm.status.is_storm_active)),
        execMode: (res.storm && res.storm.status && res.storm.status.is_storm_active) ? 'STORM_CLAMP' : 'CALM_WATERS',
        riskPct: (res.contra && res.contra.contra_mode) ? 'CONTRA ON' : 'NORMAL',
        maxLev: '5x Cap',
        maxConc: (res.storm && res.storm.status && res.storm.status.is_storm_active) ? '1M / 1S' : '6M / 3S',
        tpTarget: 'Mirrored on Contra',
        feeGuard: 'Anti-Bloat Guard',
        rawConfig: {
          contra_mode: Boolean(res.contra && res.contra.contra_mode),
          storm_active: Boolean(res.storm && res.storm.status && res.storm.status.is_storm_active),
          storm_duration_minutes: 60,
          contra: res.contra || {},
          storm: res.storm || {},
        },
        saveEndpoint: '/api/contra/toggle',
        sections: [
          {
            title: 'Terminal-Wide Execution Overrides',
            fields: [
              { key: 'contra_mode', path: 'contra_mode', label: 'Contra Mode (Invert All Signals)', type: 'boolean' },
              { key: 'storm_active', path: 'storm_active', label: 'Tsunami Storm Clamp (1M / 1S)', type: 'boolean' },
              { key: 'storm_duration_minutes', path: 'storm_duration_minutes', label: 'Storm Duration (minutes)', type: 'int' },
            ],
          },
        ],
        customSave: async (patch) => {
          if (patch.contra_mode !== undefined) {
            await axios.post('/api/contra/toggle', { contra_mode: Boolean(patch.contra_mode) });
          }
          if (patch.storm_active !== undefined) {
            await axios.post('/api/storm/toggle', {
              action: patch.storm_active ? 'activate' : 'cancel',
              duration_minutes: Number(patch.storm_duration_minutes || 60),
            });
          }
          if (typeof global.loadMacroOverview === 'function') global.loadMacroOverview();
          if (typeof global.updateStormProtocolUI === 'function') global.updateStormProtocolUI();
          return 'Global Fleet Contra & Storm overrides synchronized.';
        },
      },
      {
        canonicalId: 'ONE_MODEL',
        slot: 'BOT-11',
        name: 'ONE-MODEL V2 (MTF FVG)',
        category: 'TREND',
        viewTab: 'bot-settings',
        configSource: '/api/one-model/config',
        enabled: Boolean(res.oneModel && res.oneModel.config ? res.oneModel.config.enabled : true),
        execMode: 'MTF_FVG_CHAIN',
        riskPct: String((res.oneModel && res.oneModel.config && res.oneModel.config.risk_pct) ?? '1.0'),
        maxLev: '3',
        maxConc: '2',
        tpTarget: `${(res.oneModel && res.oneModel.config && res.oneModel.config.reward_multiple) ?? '2.0'}R`,
        feeGuard: `Max SL ${(res.oneModel && res.oneModel.config && res.oneModel.config.max_sl_pct) ?? '8.0'}%`,
        rawConfig: (res.oneModel && res.oneModel.config) || {},
        saveEndpoint: '/api/one-model/config',
        sections: [
          {
            title: 'BOT-11 One-Model V2 Controls',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'Engine Enabled', type: 'boolean' },
              { key: 'risk_pct', path: 'risk_pct', label: 'Risk / Trade (%)', type: 'decimal_num' },
              { key: 'reward_multiple', path: 'reward_multiple', label: 'Reward Multiple (R)', type: 'decimal_num' },
              { key: 'max_sl_pct', path: 'max_sl_pct', label: 'Max Stop Loss (%)', type: 'decimal_num' },
              { key: 'max_pending_bars', path: 'max_pending_bars', label: 'Max Pending Bars', type: 'int' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
      {
        canonicalId: 'ORDERFLOW_TRAP',
        slot: 'BOT-12',
        name: 'ORDERFLOW TRAP',
        category: 'HIGH_FREQ',
        viewTab: 'bot-settings',
        configSource: '/api/bot12/config',
        enabled: Boolean(res.bot12 && res.bot12.config ? res.bot12.config.enabled : true),
        execMode: 'AGGTRADE_ORDERFLOW',
        riskPct: String((res.bot12 && res.bot12.config && res.bot12.config.risk_pct) ?? '1.0'),
        maxLev: String((res.bot12 && res.bot12.config && res.bot12.config.max_leverage) ?? '5.0'),
        maxConc: '2',
        tpTarget: `${(res.bot12 && res.bot12.config && res.bot12.config.reward_multiple) ?? '3.0'}R`,
        feeGuard: `Min Trap ${(res.bot12 && res.bot12.config && res.bot12.config.min_trap_prints) ?? '2'}`,
        rawConfig: (res.bot12 && res.bot12.config) || {},
        saveEndpoint: '/api/bot12/config',
        sections: [
          {
            title: 'BOT-12 Orderflow Trap Parameters',
            fields: [
              { key: 'enabled', path: 'enabled', label: 'Engine Enabled', type: 'boolean' },
              { key: 'risk_pct', path: 'risk_pct', label: 'Risk / Trade (%)', type: 'decimal_num' },
              { key: 'reward_multiple', path: 'reward_multiple', label: 'Reward Multiple (R)', type: 'decimal_num' },
              { key: 'min_trap_prints', path: 'min_trap_prints', label: 'Min Trap Prints', type: 'int' },
              { key: 'vol_trap_mult', path: 'vol_trap_mult', label: 'Volume Trap Multiplier', type: 'decimal_num' },
              { key: 'max_sl_pct', path: 'max_sl_pct', label: 'Max Stop Loss (%)', type: 'decimal_num' },
              { key: 'max_leverage', path: 'max_leverage', label: 'Max Leverage (x)', type: 'decimal_num' },
            ],
          },
        ],
        buildSavePayload: (patch) => ({ ...patch }),
      },
    ];
  }

  async function fetchAllBotConfigs() {
    state.loading = true;
    renderHeaderStatus('Syncing bot configs...');
    const endpoints = [
      ['catalog', '/api/bots/catalog'],
      ['paper', '/api/bot/status'],
      ['live', '/api/live/status'],
      ['lightning', '/api/lightning/config'],
      ['tiger', '/api/tiger/status'],
      ['neon', '/api/neon/overview'],
      ['bot5', '/api/bot5/state'],
      ['bot6', '/api/bot6/state'],
      ['hvn', '/api/hvn-absorption/status'],
      ['kronos', '/api/kronos-bot/state'],
      ['recycler', '/api/recycler/status'],
      ['darwin', '/api/darwin/state'],
      ['alpha', '/api/alpha/state'],
      ['contra', '/api/contra/status'],
      ['storm', '/api/storm/status'],
      ['oneModel', '/api/one-model/config'],
      ['bot12', '/api/bot12/config'],
    ];

    const results = {};
    await Promise.all(
      endpoints.map(async ([key, url]) => {
        try {
          const resp = await axios.get(url, { timeout: 8000 });
          results[key] = resp.data || {};
        } catch (_) {
          results[key] = {};
        }
      })
    );

    const catMap = {};
    const catList = (results.catalog && Array.isArray(results.catalog.bots)) ? results.catalog.bots : [];
    catList.forEach((entry) => {
      if (entry && entry.canonicalId) {
        catMap[String(entry.canonicalId).toUpperCase()] = entry;
      }
    });
    state.catalogMeta = catMap;
    state.liveQuota = (results.live && results.live.trade_quota) || null;
    state.recycler = results.recycler || null;
    state.ownership = [];

    const addOwner = (botId, list) => {
      if (!Array.isArray(list)) return;
      list.forEach((p) => {
        const sym = p && (p.symbol || p.sym);
        if (sym) {
          state.ownership.push({
            botId,
            symbol: String(sym).toUpperCase(),
            side: String(p.side || p.direction || 'ACTIVE').toUpperCase(),
          });
        }
      });
    };
    addOwner('MACRO', results.paper && results.paper.active_positions);
    addOwner('MACRO', results.live && results.live.live_account && results.live.live_account.positions);
    addOwner('STALKING_TIGER', results.tiger && results.tiger.state && results.tiger.state.active_positions);
    addOwner('NEON_5', results.bot5 && results.bot5.state && results.bot5.state.active_positions);
    addOwner('NEON_6', results.bot6 && results.bot6.state && results.bot6.state.active_positions);
    if (results.kronos && results.kronos.state && results.kronos.state.active_position) {
      addOwner('KRONOS_AI', [results.kronos.state.active_position]);
    }
    if (results.hvn && results.hvn.telemetry && results.hvn.telemetry.in_position && results.hvn.telemetry.symbol) {
      addOwner('HVN_ABSORPTION', [{ symbol: results.hvn.telemetry.symbol, side: 'ACTIVE' }]);
    }

    state.bots = buildBotSchemas(results);
    state.loading = false;
    state.dirtyPatch = {};
    renderAll();
    renderHeaderStatus(`Synced ${state.bots.length} bots · Live telemetry`);
  }

  function renderHeaderStatus(text) {
    const el = document.getElementById('ubs-sync-status');
    if (el) el.textContent = text;
  }

  function renderKpis() {
    const total = state.bots.length;
    const activeCount = state.bots.filter((b) => b.enabled).length;
    const quota = state.liveQuota || {};
    const qUsed = quota.session_trades ?? 0;
    const qCap = quota.trade_cap ?? 8;
    const qRem = quota.trades_remaining ?? Math.max(0, qCap - qUsed);
    const quarCount = (state.recycler && state.recycler.quarantined_count) ?? 0;
    const autopsies = (state.recycler && state.recycler.total_autopsies_logged) ?? 0;

    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };
    set('ubs-kpi-total', `${total} Bots`);
    set('ubs-kpi-active', `${activeCount} / ${total}`);
    set('ubs-kpi-quota', `${qUsed} / ${qCap}`);
    set('ubs-kpi-quota-sub', `${qRem} slots remaining in session`);
    set('ubs-kpi-quarantine', `${quarCount} Pairs`);
    set('ubs-kpi-autopsies', `${autopsies} Autopsies`);

    const capInput = document.getElementById('ubs-quota-cap-input');
    if (capInput && !capInput.dataset.userEdited) {
      capInput.value = String(qCap);
    }

    const ownHost = document.getElementById('ubs-ownership-pills');
    if (ownHost) {
      if (!state.ownership || state.ownership.length === 0) {
        ownHost.innerHTML = '<span style="font-size:11px;color:var(--text-muted);font-family:var(--font-mono);">0 active held contracts across fleet (Zero contention)</span>';
      } else {
        ownHost.innerHTML = state.ownership
          .map((o) => {
            const cat = state.catalogMeta[o.botId] || {};
            const col = cat.color || '#38bdf8';
            return `<button type="button" class="ubs-chip" style="border-color:${esc(col)};color:${esc(col)};" onclick="window.loadUniversalBotSettings('${esc(o.botId)}')" title="Click to inspect ${esc(o.botId)} schema">${esc(o.symbol)} · ${esc(o.side)} → ${esc(cat.slot || o.botId)}</button>`;
          })
          .join('');
      }
    }
  }

  function renderMatrixTable() {
    const tbody = document.getElementById('ubs-matrix-tbody');
    if (!tbody) return;

    const filtered = state.bots.filter((b) => {
      if (state.categoryFilter === 'ALL') return true;
      if (state.categoryFilter === 'ACTIVE') return b.enabled;
      return b.category === state.categoryFilter;
    });

    tbody.innerHTML = '';
    if (!filtered.length) {
      tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No bots match this filter.</td></tr>';
      return;
    }

    filtered.forEach((bot) => {
      const tr = document.createElement('tr');
      const isSelected = bot.canonicalId === state.selectedBotId;
      if (isSelected) tr.style.background = 'rgba(56, 189, 248, 0.11)';

      const statusPill = bot.enabled
        ? '<span class="badge-regime regime-bull" style="font-size:10px;">ENABLED</span>'
        : '<span class="badge-regime regime-chop" style="font-size:10px;">PAUSED</span>';

      const badgeHtml =
        global.KronosUI && typeof global.KronosUI.renderBotTagBadge === 'function'
          ? global.KronosUI.renderBotTagBadge({ bot_id: bot.canonicalId }, '')
          : esc(bot.slot);

      tr.innerHTML = `
        <td>${badgeHtml}</td>
        <td><strong style="color:var(--text-primary);">${esc(bot.name)}</strong><div style="font-size:10px;color:var(--text-muted);font-family:var(--font-mono);">${esc(bot.configSource)}</div></td>
        <td>${statusPill}</td>
        <td style="font-family:var(--font-mono);font-size:11px;color:var(--accent-cyan);">${esc(bot.execMode)}</td>
        <td style="font-family:var(--font-mono);">${esc(bot.riskPct)}</td>
        <td style="font-family:var(--font-mono);">${esc(bot.maxLev)}x</td>
        <td style="font-family:var(--font-mono);">${esc(bot.maxConc)}</td>
        <td style="font-family:var(--font-mono);">${esc(bot.tpTarget)}</td>
        <td>
          <div class="btn-row">
            <button type="button" class="btn-primary btn-sm" data-ubs-select="${esc(bot.canonicalId)}">Configure</button>
            <button type="button" class="btn-secondary btn-sm" data-ubs-jump="${esc(bot.viewTab)}">Cockpit</button>
          </div>
        </td>
      `;

      tr.querySelector('[data-ubs-select]').addEventListener('click', (e) => {
        e.stopPropagation();
        selectBot(bot.canonicalId);
      });
      tr.querySelector('[data-ubs-jump]').addEventListener('click', (e) => {
        e.stopPropagation();
        if (typeof global.switchAppView === 'function') global.switchAppView(bot.viewTab);
      });
      tr.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        selectBot(bot.canonicalId);
      });

      tbody.appendChild(tr);
    });
  }

  function selectBot(canonicalId) {
    state.selectedBotId = canonicalId;
    state.dirtyPatch = {};
    state.lastBacktestResult = null;
    renderMatrixTable();
    renderInspector();
  }

  function renderInspector() {
    const host = document.getElementById('ubs-editor-host');
    if (!host) return;

    const bot = state.bots.find((b) => b.canonicalId === state.selectedBotId) || state.bots[0];
    if (!bot) {
      host.innerHTML = '<div class="empty-cell">Select a bot from the Fleet Matrix to inspect or edit its schema.</div>';
      return;
    }

    const dirtyCount = Object.keys(state.dirtyPatch).length;
    const canSave = Boolean(bot.saveEndpoint && bot.sections && bot.sections.length);

    let sectionsHtml = '';
    if (bot.sections && bot.sections.length) {
      sectionsHtml = bot.sections
        .map((sec) => {
          const fieldsHtml = sec.fields
            .map((f) => {
              const currentVal = f.key in state.dirtyPatch ? state.dirtyPatch[f.key] : getFieldValue(bot.rawConfig, f.path);
              const isDirty = f.key in state.dirtyPatch;
              let inputHtml = '';
              if (f.type === 'boolean') {
                const checked = Boolean(currentVal);
                inputHtml = `
                  <label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-size:12px;color:var(--text-primary);">
                    <input type="checkbox" data-ubs-field="${esc(f.key)}" data-ubs-type="boolean" ${checked ? 'checked' : ''}>
                    <span>${checked ? 'ACTIVE (true)' : 'DISABLED (false)'}</span>
                  </label>`;
              } else if (f.type === 'select') {
                const opts = (f.options || [])
                  .map((o) => `<option value="${esc(o)}" ${String(currentVal) === o ? 'selected' : ''}>${esc(o)}</option>`)
                  .join('');
                inputHtml = `<select class="field-select field-select-sm" data-ubs-field="${esc(f.key)}" data-ubs-type="select">${opts}</select>`;
              } else {
                const valStr = currentVal === undefined || currentVal === null ? '' : String(currentVal);
                const inputMode = f.type === 'int' ? 'numeric' : 'decimal';
                inputHtml = `<input type="text" inputmode="${inputMode}" class="field-input" data-ubs-field="${esc(f.key)}" data-ubs-type="${esc(f.type)}" value="${esc(valStr)}" style="font-family:var(--font-mono);font-size:12px;padding:5px 8px;">`;
              }

              return `
                <div class="ubs-field-card ${isDirty ? 'is-dirty' : ''}" data-ubs-card="${esc(f.key)}">
                  <div class="ubs-field-meta">
                    <span class="ubs-field-label">${esc(f.label)}</span>
                    <span class="ubs-field-key">${esc(f.key)}</span>
                  </div>
                  ${inputHtml}
                </div>`;
            })
            .join('');

          return `
            <div class="ubs-schema-section">
              <div class="ubs-schema-title">${esc(sec.title)}</div>
              <div class="ubs-fields-grid">${fieldsHtml}</div>
            </div>`;
        })
        .join('');
    } else {
      sectionsHtml = `
        <div class="ubs-schema-section">
          <div class="ubs-schema-title">Read-Only Runtime Telemetry Snapshot</div>
          <div style="font-size:12px;color:var(--text-secondary);">
            This module exposes runtime telemetry via <code>${esc(bot.configSource)}</code>. Inspect its live parameters below or open its dedicated cockpit.
          </div>
        </div>`;
    }

    const backtestBlock = bot.backtestEndpoint
      ? `
        <div class="ubs-ops-box">
          <div class="ubs-schema-title">${esc(bot.slot)} 512h Causal OOS Backtest Runner (${esc(bot.backtestEndpoint)})</div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <select id="ubs-bt-symbol" class="field-select field-select-sm">
              <option value="BTCUSDT" ${bot.defaultSymbol === 'BTCUSDT' ? 'selected' : ''}>BTCUSDT</option>
              <option value="ETHUSDT">ETHUSDT</option>
              <option value="SOLUSDT">SOLUSDT</option>
              <option value="BNBUSDT">BNBUSDT</option>
              <option value="LINKUSDT" ${bot.defaultSymbol === 'LINKUSDT' ? 'selected' : ''}>LINKUSDT</option>
            </select>
            <input type="text" inputmode="decimal" id="ubs-bt-equity" class="field-input" value="200" style="width:90px;font-family:var(--font-mono);padding:5px 8px;" aria-label="Initial Equity USD">
            <button type="button" class="btn-primary btn-sm" id="ubs-run-bt-btn">Run 512h Backtest</button>
          </div>
          <div id="ubs-bt-output" class="ubs-bt-result">${state.lastBacktestResult ? esc(JSON.stringify(state.lastBacktestResult, null, 2)) : 'Ready to execute causal OOS backtest.'}</div>
        </div>`
      : '';

    const tigerOpsBlock =
      bot.canonicalId === 'STALKING_TIGER'
        ? `
        <div class="ubs-ops-box">
          <div class="ubs-schema-title">Tiger Quarantine Operations</div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;">
            <span style="font-size:11.5px;color:var(--text-secondary);">Clear symbol cooldowns &amp; reset quarantined pairs via <code>POST /api/tiger/reset-quarantine</code></span>
            <button type="button" class="btn-danger btn-sm" id="ubs-tiger-reset-btn">Reset Quarantine</button>
          </div>
        </div>`
        : '';

    const catMeta = state.catalogMeta[String(bot.canonicalId).toUpperCase()] || {};
    const aliasesHtml = Array.isArray(catMeta.aliases) && catMeta.aliases.length
      ? `<div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;">${catMeta.aliases.map((a) => `<span class="ubs-alias-chip">${esc(a)}</span>`).join('')}</div>`
      : '';

    const diffHostHtml = `<div id="ubs-diff-host"></div>`;

    host.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--border-subtle);">
        <div>
          <div style="font-family:var(--font-mono);font-size:10.5px;color:${esc(catMeta.color || 'var(--accent-cyan)')};font-weight:800;">${esc(bot.slot)} · ${esc(bot.configSource)}${catMeta.role ? ` · ${esc(catMeta.role)}` : ''}</div>
          <div style="font-size:16px;font-weight:800;color:var(--text-primary);">${catMeta.icon ? `${catMeta.icon} ` : ''}${esc(bot.name)}</div>
          ${aliasesHtml}
        </div>
        <div class="btn-row">
          <button type="button" class="btn-secondary btn-sm" onclick="switchAppView('${esc(bot.viewTab)}')">Open Cockpit</button>
          ${canSave ? `<button type="button" class="btn-secondary btn-sm" id="ubs-discard-btn" style="display:${dirtyCount ? 'inline-flex' : 'none'};">Discard</button>` : ''}
          ${canSave ? `<button type="button" class="btn-success btn-sm" id="ubs-save-btn" ${dirtyCount === 0 ? 'disabled' : ''}>Save Changes${dirtyCount ? ` (${dirtyCount})` : ''}</button>` : ''}
        </div>
      </div>
      ${diffHostHtml}
      ${sectionsHtml}
      ${backtestBlock}
      ${tigerOpsBlock}
      <details class="ubs-schema-section">
        <summary class="ubs-schema-title" style="cursor:pointer;">Raw Config JSON Snapshot (Exact Backend Precision)</summary>
        <pre class="drawer-json-pre" style="margin-top:8px;">${esc(JSON.stringify(bot.rawConfig, null, 2))}</pre>
      </details>
    `;

    function renderDiffBox() {
      const diffHost = document.getElementById('ubs-diff-host');
      const discardBtn = document.getElementById('ubs-discard-btn');
      const keys = Object.keys(state.dirtyPatch);
      if (discardBtn) discardBtn.style.display = keys.length ? 'inline-flex' : 'none';
      if (!diffHost) return;
      if (!keys.length) {
        diffHost.innerHTML = '';
        return;
      }
      const rows = keys
        .map((k) => {
          const fieldDef = (bot.sections || []).flatMap((s) => s.fields || []).find((f) => f.key === k);
          const beforeVal = fieldDef ? getFieldValue(bot.rawConfig, fieldDef.path) : undefined;
          const afterVal = state.dirtyPatch[k];
          return `<div class="ubs-diff-row">
            <span style="color:var(--text-secondary);">${esc(k)}</span>
            <span class="text-neg" style="text-decoration:line-through;">${esc(beforeVal === undefined ? '--' : String(beforeVal))}</span>
            <span style="color:var(--text-muted);">→</span>
            <span class="text-pos" style="font-weight:700;">${esc(String(afterVal))}</span>
          </div>`;
        })
        .join('');
      diffHost.innerHTML = `
        <div class="ubs-diff-box">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-family:var(--font-mono);font-size:10.5px;font-weight:800;color:#fbbf24;">PENDING CONFIG DIFF (${keys.length} STAGED)</span>
            <span style="font-size:10.5px;color:var(--text-muted);">Exact string precision preserved</span>
          </div>
          ${rows}
        </div>`;
    }

    renderDiffBox();

    // Bind field change listeners (preserve exact string values for decimal_str!)
    host.querySelectorAll('[data-ubs-field]').forEach((el) => {
      const key = el.getAttribute('data-ubs-field');
      const fType = el.getAttribute('data-ubs-type');
      const handler = () => {
        let val;
        if (fType === 'boolean') {
          val = Boolean(el.checked);
          const lbl = el.nextElementSibling;
          if (lbl) lbl.textContent = val ? 'ACTIVE (true)' : 'DISABLED (false)';
        } else if (fType === 'int') {
          const parsed = parseInt(el.value, 10);
          val = Number.isFinite(parsed) ? parsed : el.value;
        } else if (fType === 'decimal_num') {
          const trimmed = el.value.trim();
          val = trimmed !== '' && !Number.isNaN(Number(trimmed)) ? Number(trimmed) : trimmed;
        } else {
          // decimal_str and select keep exact string!
          val = el.value;
        }
        state.dirtyPatch[key] = val;
        const card = host.querySelector(`[data-ubs-card="${CSS.escape(key)}"]`);
        if (card) card.classList.add('is-dirty');
        const saveBtn = document.getElementById('ubs-save-btn');
        if (saveBtn) {
          const cnt = Object.keys(state.dirtyPatch).length;
          saveBtn.disabled = cnt === 0;
          saveBtn.textContent = cnt ? `Save Changes (${cnt})` : 'Save Changes';
        }
        renderDiffBox();
      };
      el.addEventListener(fType === 'boolean' || fType === 'select' ? 'change' : 'input', handler);
    });

    const discardBtn = document.getElementById('ubs-discard-btn');
    if (discardBtn) {
      discardBtn.addEventListener('click', () => {
        state.dirtyPatch = {};
        renderInspector();
        notify(`Discarded unsaved edits for ${bot.slot}.`, 'info');
      });
    }

    const saveBtn = document.getElementById('ubs-save-btn');
    if (saveBtn && (bot.saveEndpoint || bot.customSave)) {
      saveBtn.addEventListener('click', async () => {
        if (!Object.keys(state.dirtyPatch).length) return;
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
        try {
          if (typeof bot.customSave === 'function') {
            const customMsg = await bot.customSave(state.dirtyPatch);
            notify(customMsg || `${bot.slot} configuration saved.`, 'success');
          } else {
            const payload = bot.buildSavePayload ? bot.buildSavePayload(state.dirtyPatch) : state.dirtyPatch;
            const resp = await axios.post(bot.saveEndpoint, payload);
            notify((resp.data && resp.data.message) || `${bot.slot} configuration saved.`, 'success');
          }
          await fetchAllBotConfigs();
          global.dispatchEvent(new CustomEvent('kronos:config-updated', { detail: { botId: bot.canonicalId } }));
        } catch (err) {
          notify((err.response && err.response.data && err.response.data.error) || `Failed to save ${bot.slot} config`, 'error');
          saveBtn.disabled = false;
        }
      });
    }

    const btBtn = document.getElementById('ubs-run-bt-btn');
    if (btBtn && bot.backtestEndpoint) {
      btBtn.addEventListener('click', async () => {
        const sym = document.getElementById('ubs-bt-symbol')?.value || bot.defaultSymbol || 'BTCUSDT';
        const eq = Number(document.getElementById('ubs-bt-equity')?.value || 200);
        btBtn.disabled = true;
        btBtn.textContent = 'Running 512h OOS...';
        try {
          const resp = await axios.post(bot.backtestEndpoint, { symbol: sym, initial_equity: eq });
          const bt = (resp.data && resp.data.backtest) || resp.data;
          state.lastBacktestResult = {
            symbol: bt.symbol || sym,
            trades_count: bt.trades_count,
            win_rate_pct: bt.win_rate_pct,
            profit_factor: bt.profit_factor,
            net_return_pct: bt.net_return_pct,
            final_equity_usd: bt.final_equity_usd,
            max_drawdown_pct: bt.max_drawdown_pct,
          };
          const out = document.getElementById('ubs-bt-output');
          if (out) out.textContent = JSON.stringify(state.lastBacktestResult, null, 2);
          notify(`${bot.slot} ${sym} backtest complete (${bt.trades_count ?? 0} trades)`, 'success');
        } catch (err) {
          notify(`Backtest failed: ${err.message}`, 'error');
        } finally {
          btBtn.disabled = false;
          btBtn.textContent = 'Run 512h Backtest';
        }
      });
    }

    const tigerResetBtn = document.getElementById('ubs-tiger-reset-btn');
    if (tigerResetBtn) {
      tigerResetBtn.addEventListener('click', async () => {
        try {
          const resp = await axios.post('/api/tiger/reset-quarantine');
          notify((resp.data && resp.data.message) || 'Tiger quarantine reset.', 'success');
          fetchAllBotConfigs();
        } catch (err) {
          notify('Failed to reset Tiger quarantine', 'error');
        }
      });
    }
  }

  function renderComparePanel() {
    const tbody = document.getElementById('ubs-compare-tbody');
    const selL = document.getElementById('ubs-cmp-left');
    const selR = document.getElementById('ubs-cmp-right');
    if (!tbody || !selL || !selR || !state.bots.length) return;

    const opts = state.bots.map((b) => `<option value="${esc(b.canonicalId)}">${esc(b.slot)} · ${esc(b.name)}</option>`).join('');
    if (selL.innerHTML !== opts) selL.innerHTML = opts;
    if (selR.innerHTML !== opts) selR.innerHTML = opts;
    selL.value = state.compareLeftId;
    selR.value = state.compareRightId;

    const left = state.bots.find((b) => b.canonicalId === state.compareLeftId) || state.bots[0];
    const right = state.bots.find((b) => b.canonicalId === state.compareRightId) || state.bots[1] || state.bots[0];

    const rows = [
      ['Slot & Engine', `${left.slot} · ${left.name}`, `${right.slot} · ${right.name}`],
      ['Config Source', left.configSource, right.configSource],
      ['Operational State', left.enabled ? 'ENABLED' : 'PAUSED', right.enabled ? 'ENABLED' : 'PAUSED'],
      ['Execution Mode', left.execMode, right.execMode],
      ['Risk / Trade Size', left.riskPct, right.riskPct],
      ['Max Leverage', `${left.maxLev}x`, `${right.maxLev}x`],
      ['Concurrency Cap', left.maxConc, right.maxConc],
      ['Target / Horizon', left.tpTarget, right.tpTarget],
      ['Fee / Safety Guard', left.feeGuard, right.feeGuard],
    ];

    tbody.innerHTML = rows
      .map(([dim, v1, v2]) => {
        const diff = String(v1) !== String(v2);
        return `<tr>
          <td><strong>${esc(dim)}</strong></td>
          <td style="font-family:var(--font-mono);color:${diff ? '#22d3ee' : 'var(--text-primary)'};">${esc(v1)}</td>
          <td style="font-family:var(--font-mono);color:${diff ? '#2dd4bf' : 'var(--text-primary)'};">${esc(v2)}</td>
          <td>${diff ? '<span class="badge-regime badge-amber" style="font-size:10px;">DIFF</span>' : '<span class="badge-regime badge-info" style="font-size:10px;">MATCH</span>'}</td>
        </tr>`;
      })
      .join('');
  }

  global.exportUniversalBotConfigBundle = function () {
    const bundle = {
      exported_at_utc: new Date().toISOString(),
      bots: state.bots.map((b) => ({
        canonicalId: b.canonicalId,
        slot: b.slot,
        name: b.name,
        configSource: b.configSource,
        enabled: b.enabled,
        execMode: b.execMode,
        rawConfig: b.rawConfig,
      })),
    };
    const json = JSON.stringify(bundle, null, 2);
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(json).then(() => notify('Fleet config bundle JSON copied to clipboard.', 'success'));
    }
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `kronos-fleet-config-bundle-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  function renderAll() {
    renderKpis();
    renderMatrixTable();
    renderInspector();
    renderComparePanel();
  }

  async function resetLiveQuotaFromUI() {
    const capEl = document.getElementById('ubs-quota-cap-input');
    const newCap = Math.max(1, parseInt(String((capEl && capEl.value) || '50'), 10));
    const ok = await (global.showAppConfirm
      ? global.showAppConfirm({
          title: 'Reset Live Session Trade Quota',
          message: `Reset session trade counter to 0/${newCap} and re-arm Live Quota?`,
          confirmText: `Reset to 0/${newCap}`,
          danger: false,
        })
      : Promise.resolve(true));
    if (!ok) return;

    try {
      const resp = await axios.post('/api/live/reset-quota', { trade_cap: newCap });
      notify((resp.data && resp.data.message) || `Quota reset to 0/${newCap}`, 'success');
      if (capEl) delete capEl.dataset.userEdited;
      await fetchAllBotConfigs();
      if (typeof global.loadLiveDashboard === 'function') global.loadLiveDashboard();
    } catch (err) {
      notify('Failed to reset live quota: ' + err.message, 'error');
    }
  }

  function initBindings() {
    const chips = document.querySelectorAll('[data-ubs-cat]');
    chips.forEach((chip) => {
      chip.addEventListener('click', () => {
        state.categoryFilter = chip.getAttribute('data-ubs-cat') || 'ALL';
        chips.forEach((c) => c.classList.toggle('is-active', c === chip));
        renderMatrixTable();
      });
    });

    const quotaBtn = document.getElementById('ubs-reset-quota-btn');
    if (quotaBtn) quotaBtn.addEventListener('click', resetLiveQuotaFromUI);

    const capInput = document.getElementById('ubs-quota-cap-input');
    if (capInput) {
      capInput.addEventListener('input', () => {
        capInput.dataset.userEdited = 'true';
      });
    }

    const refreshBtn = document.getElementById('ubs-refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', fetchAllBotConfigs);

    const cmpLeft = document.getElementById('ubs-cmp-left');
    const cmpRight = document.getElementById('ubs-cmp-right');
    if (cmpLeft) {
      cmpLeft.addEventListener('change', () => {
        state.compareLeftId = cmpLeft.value;
        renderComparePanel();
      });
    }
    if (cmpRight) {
      cmpRight.addEventListener('change', () => {
        state.compareRightId = cmpRight.value;
        renderComparePanel();
      });
    }
    const expBtn = document.getElementById('ubs-export-bundle-btn');
    if (expBtn) expBtn.addEventListener('click', global.exportUniversalBotConfigBundle);
  }

  global.loadUniversalBotSettings = function (focusBotId) {
    if (focusBotId) state.selectedBotId = focusBotId;
    fetchAllBotConfigs();
  };

  global.openBotInUniversalSettings = function (focusBotId) {
    if (focusBotId) state.selectedBotId = focusBotId;
    if (typeof global.switchAppView === 'function') {
      global.switchAppView('bot-settings');
    } else {
      fetchAllBotConfigs();
    }
  };

  global.addEventListener('kronos:config-updated', () => {
    const viewEl = document.getElementById('view-bot-settings');
    if (viewEl && viewEl.style.display !== 'none') {
      fetchAllBotConfigs();
    }
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBindings);
  } else {
    initBindings();
  }
})(window);
