import path from 'path';
import Decimal from 'decimal.js';
import {
  DATA_DIR,
  FALLBACK_PRICES,
  LiveTickerItem,
  fetchBinanceKlinesWithFallback,
  fetchBinanceTickers,
  readJsonSafe,
  writeJsonSafe,
} from './dataStore.js';
import { reportUnifiedTrade } from './unifiedTradeLedger.js';
import { scanNeonCandlestickUniverse } from './neonCandlestickEngine.js';
import {
  HUNDRED,
  NEON_ALPHA_UTC_HOURS,
  NEON_CORE_UNIVERSE,
  NEON_QUARANTINED_SYMBOLS,
  ONE,
  TwinBracketTicket,
  TwinChartOverlay,
  TwinClosedTrade,
  TwinGateCheck,
  TwinOpenPosition,
  ZERO,
  buildChartOverlaySeries,
  calcEma,
  calcRollingVwap,
  calcRsi,
  calcWilderAdx,
  calcWilderAtr,
  computeMacroBreadthSnapshot,
  computeTwinLiveFoundationSummary,
  fmtAssetDecimal,
  getSessionLabel,
  sliceConfirmedClosedCandles,
} from './neonTwinFoundation.js';

// ============================================================================
// BOT 6 (BOT-06 · NEON-6): POST-ONLY MAKER ARBITER
// Independent Engine, Resting GTX Limit Queue, 45m Unfilled Watchdog & Backtester
// Built directly on the 293-Trade Real-Money Binance Futures Foundation (77.3% Fee Fix)
// ============================================================================

export interface Bot6Config {
  bot_id: 'NEON_6';
  bot_slot: 'BOT-06';
  bot_name: string;
  version: string;
  enabled: boolean;
  auto_trade: boolean;
  execution_mode: 'POST_ONLY_MAKER_LIMIT';
  timeframe: '15m' | '1h' | '4h';
  require_closed_candle: boolean;
  candlestick_maker_confirm_enabled: boolean;
  risk_per_trade_pct: string;
  max_leverage: string;
  max_concurrent_positions: number;
  min_adx_14: string;
  max_adx_14: string;
  max_atr_extension: string;
  limit_pullback_atr_offset: string;
  limit_cancel_timeout_minutes: number;
  sl_atr_multiplier: string;
  min_noise_floor_sl_pct: string;
  tp_r_multiple: string;
  be_lock_r_multiple: string;
  be_fee_buffer_pct: string;
  trail_start_r_multiple: string;
  trail_atr_multiplier: string;
  max_hold_hours: number;
  sl_cooldown_minutes: number;
  tp_cooldown_minutes: number;
  session_gate_enabled: boolean;
  allow_quarantined_symbols: boolean;
  maker_fee_rate: string;
  taker_fee_rate: string;
  max_fee_to_tp_pct: string;
}

export interface Bot6SymbolEvaluation {
  symbol: string;
  tier: 'CORE_TIER_1' | 'QUARANTINED';
  regime: 'VALUE_UPTREND_DIP' | 'VALUE_DOWNTREND_RALLY' | 'RUNAWAY_OR_CHOP';
  direction: 'LONG' | 'SHORT' | 'FLAT';
  approved: boolean;
  conviction_pct: number;
  closed_bar_timestamp: string;
  dropped_unclosed_bar: boolean;
  mark_price: string;
  passive_limit_price: string;
  limit_discount_bps: string;
  vwap_24h: string;
  ema_9: string;
  ema_21: string;
  ema_55: string;
  adx_14: string;
  rsi_14: string;
  atr_14_pct: string;
  extension_atr: string;
  candle_composite_score: number;
  candle_gate_action: string;
  candle_top_pattern: string;
  cooldown_remaining_min: number;
  veto_reason: string | null;
  gates: TwinGateCheck[];
  ticket: TwinBracketTicket | null;
}

interface Bot6PersistedState {
  initial_equity_usd: string;
  equity_usd: string;
  peak_equity_usd: string;
  realized_pnl_usd: string;
  gross_pnl_usd: string;
  total_fees_usd: string;
  maker_fee_savings_usd: string;
  total_slippage_usd: string;
  total_funding_usd: string;
  wins: number;
  losses: number;
  expired_unfilled_limits_count: number;
  maker_fills_count: number;
  open_positions: TwinOpenPosition[];
  closed_trades: TwinClosedTrade[];
  symbol_cooldowns_until_ms: Record<string, number>;
  last_scan_utc: string | null;
  audit_log: Array<{ ts_utc: string; event: string; detail: string }>;
}

const BOT6_CONFIG_PATH = path.join(DATA_DIR, 'bot6_neon_maker_config.json');
const BOT6_STATE_PATH = path.join(DATA_DIR, 'bot6_neon_maker_state.json');

export const DEFAULT_BOT6_CONFIG: Bot6Config = {
  bot_id: 'NEON_6',
  bot_slot: 'BOT-06',
  bot_name: 'NEON-6 Maker Arbiter',
  version: '2.1.0',
  enabled: true,
  auto_trade: false,
  execution_mode: 'POST_ONLY_MAKER_LIMIT',
  timeframe: '1h',
  require_closed_candle: true,
  candlestick_maker_confirm_enabled: true,
  risk_per_trade_pct: '1.20',
  max_leverage: '3.0',
  max_concurrent_positions: 2,
  min_adx_14: '15.0',
  max_adx_14: '34.0',
  max_atr_extension: '1.35',
  limit_pullback_atr_offset: '0.25',
  limit_cancel_timeout_minutes: 45,
  sl_atr_multiplier: '1.20',
  min_noise_floor_sl_pct: '0.75',
  tp_r_multiple: '1.55',
  be_lock_r_multiple: '0.65',
  be_fee_buffer_pct: '0.10',
  trail_start_r_multiple: '1.10',
  trail_atr_multiplier: '0.85',
  max_hold_hours: 6,
  sl_cooldown_minutes: 30,
  tp_cooldown_minutes: 15,
  session_gate_enabled: true,
  allow_quarantined_symbols: false,
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
  max_fee_to_tp_pct: '10.0',
};

function defaultBot6State(): Bot6PersistedState {
  return {
    initial_equity_usd: '200.00',
    equity_usd: '200.00',
    peak_equity_usd: '200.00',
    realized_pnl_usd: '0.00',
    gross_pnl_usd: '0.00',
    total_fees_usd: '0.0000',
    maker_fee_savings_usd: '0.0000',
    total_slippage_usd: '0.0000',
    total_funding_usd: '0.0000',
    wins: 0,
    losses: 0,
    expired_unfilled_limits_count: 0,
    maker_fills_count: 0,
    open_positions: [],
    closed_trades: [],
    symbol_cooldowns_until_ms: {},
    last_scan_utc: null,
    audit_log: [
      {
        ts_utc: new Date().toISOString(),
        event: 'INIT',
        detail:
          'BOT-06 (NEON-6 Maker Arbiter) initialized independently with GTX Post-Only 2bps Limit Queue, 45m Unfilled Watchdog & ADX [15,34] Value Pullback Engine.',
      },
    ],
  };
}

export function loadBot6Config(): Bot6Config {
  const saved = readJsonSafe<Partial<Bot6Config>>(BOT6_CONFIG_PATH, {});
  return {
    ...DEFAULT_BOT6_CONFIG,
    ...saved,
    bot_id: 'NEON_6',
    bot_slot: 'BOT-06',
    execution_mode: 'POST_ONLY_MAKER_LIMIT',
  };
}

export function saveBot6Config(patch: Partial<Bot6Config>): Bot6Config {
  const cur = loadBot6Config();
  const riskD = Decimal.min('2.50', Decimal.max('0.25', new Decimal(String(patch.risk_per_trade_pct ?? cur.risk_per_trade_pct))));
  const levD = Decimal.min('5.0', Decimal.max('1.0', new Decimal(String(patch.max_leverage ?? cur.max_leverage))));
  const minAdxD = Decimal.min('28.0', Decimal.max('10.0', new Decimal(String(patch.min_adx_14 ?? cur.min_adx_14))));
  const maxAdxD = Decimal.min('48.0', Decimal.max('22.0', new Decimal(String(patch.max_adx_14 ?? cur.max_adx_14))));
  const offsetD = Decimal.min('0.80', Decimal.max('0.05', new Decimal(String(patch.limit_pullback_atr_offset ?? cur.limit_pullback_atr_offset))));
  const tpRD = Decimal.min('3.00', Decimal.max('1.20', new Decimal(String(patch.tp_r_multiple ?? cur.tp_r_multiple))));

  const next: Bot6Config = {
    ...cur,
    ...patch,
    bot_id: 'NEON_6',
    bot_slot: 'BOT-06',
    execution_mode: 'POST_ONLY_MAKER_LIMIT',
    risk_per_trade_pct: riskD.toFixed(2),
    max_leverage: levD.toFixed(1),
    min_adx_14: minAdxD.toFixed(1),
    max_adx_14: maxAdxD.toFixed(1),
    limit_pullback_atr_offset: offsetD.toFixed(2),
    tp_r_multiple: tpRD.toFixed(2),
    limit_cancel_timeout_minutes: Math.min(180, Math.max(10, Math.round(Number(patch.limit_cancel_timeout_minutes ?? cur.limit_cancel_timeout_minutes)))),
    max_concurrent_positions: Math.min(4, Math.max(1, Math.round(Number(patch.max_concurrent_positions ?? cur.max_concurrent_positions)))),
    sl_cooldown_minutes: Math.min(180, Math.max(10, Math.round(Number(patch.sl_cooldown_minutes ?? cur.sl_cooldown_minutes)))),
    max_hold_hours: Math.min(16, Math.max(1, Math.round(Number(patch.max_hold_hours ?? cur.max_hold_hours)))),
  };
  writeJsonSafe(BOT6_CONFIG_PATH, next);
  pushBot6Audit(
    'CONFIG_UPDATE',
    `Updated NEON-6 config: GTX Offset ${next.limit_pullback_atr_offset}x ATR · Watchdog ${next.limit_cancel_timeout_minutes}m · ADX [${next.min_adx_14},${next.max_adx_14}] · TP ${next.tp_r_multiple}R`
  );
  return next;
}

let bot6State: Bot6PersistedState = (() => {
  const saved = readJsonSafe<Partial<Bot6PersistedState>>(BOT6_STATE_PATH, {});
  const def = defaultBot6State();
  return {
    ...def,
    ...saved,
    open_positions: Array.isArray(saved.open_positions) ? saved.open_positions : [],
    closed_trades: Array.isArray(saved.closed_trades) ? saved.closed_trades : [],
    symbol_cooldowns_until_ms: saved.symbol_cooldowns_until_ms || {},
    audit_log: Array.isArray(saved.audit_log) && saved.audit_log.length ? saved.audit_log : def.audit_log,
  };
})();

function persistBot6State(): void {
  writeJsonSafe(BOT6_STATE_PATH, bot6State);
}

function pushBot6Audit(event: string, detail: string): void {
  bot6State.audit_log.unshift({
    ts_utc: new Date().toISOString(),
    event,
    detail,
  });
  if (bot6State.audit_log.length > 80) {
    bot6State.audit_log = bot6State.audit_log.slice(0, 80);
  }
  persistBot6State();
}

export function resetBot6PaperAccount(initialEquityInput: number | string = '200.00'): Bot6PersistedState {
  const eqD = Decimal.max('50', new Decimal(String(initialEquityInput)));
  const eqStr = eqD.toFixed(2);
  bot6State = {
    ...defaultBot6State(),
    initial_equity_usd: eqStr,
    equity_usd: eqStr,
    peak_equity_usd: eqStr,
  };
  pushBot6Audit('ACCOUNT_RESET', `BOT-06 NEON-6 Maker account reset to $${eqStr} USDT.`);
  return bot6State;
}

/**
 * Post-Only Limit Queue Watchdog & Active Maker Position Overseer for BOT-06.
 * 1. If order_state == 'RESTING_POST_ONLY':
 *    - Fills at exact passive limit price (2 bps Maker fee, ZERO spread slippage) ONLY if mark trades to/through limit.
 *    - Auto-cancels without fee bleed if limit_expires_at_ms (45m watchdog) elapses!
 * 2. If order_state == 'BRACKETS_ACTIVE':
 *    - Manages fast 0.65R BE+0.10% Maker fee lock, 1.55R Maker TP, and 6h temporal sweep.
 */
export async function stepBot6OpenPositions(
  tickersInput?: Record<string, LiveTickerItem>
): Promise<{ closed: TwinClosedTrade[]; canceledLimits: string[]; filledLimits: string[] }> {
  if (bot6State.open_positions.length === 0) {
    return { closed: [], canceledLimits: [], filledLimits: [] };
  }
  const cfg = loadBot6Config();
  const tickers = tickersInput || (await fetchBinanceTickers());
  const nowMs = Date.now();
  const closed: TwinClosedTrade[] = [];
  const canceledLimits: string[] = [];
  const filledLimits: string[] = [];
  const remaining: TwinOpenPosition[] = [];

  for (const pos of bot6State.open_positions) {
    const tk = tickers[pos.symbol];
    const fb = FALLBACK_PRICES[pos.symbol] || FALLBACK_PRICES.BTCUSDT;
    const markNum = tk?.lastPrice || Number(pos.last_mark_price) || fb.price;
    const markD = new Decimal(String(markNum));
    const entryD = new Decimal(pos.entry_price);
    const isLong = pos.direction === 'LONG';

    // Stage A: Resting GTX Post-Only Limit Queue Management
    if (pos.order_state === 'RESTING_POST_ONLY') {
      const limitTouched = (isLong && markD.lte(entryD)) || (!isLong && markD.gte(entryD));
      if (limitTouched) {
        pos.order_state = 'BRACKETS_ACTIVE';
        pos.limit_expires_at_ms = null;
        bot6State.maker_fills_count += 1;
        filledLimits.push(`${pos.symbol} GTX Maker Limit filled @ $${pos.entry_price} (2.0 bps Maker fee)`);
      } else if (pos.limit_expires_at_ms && nowMs >= pos.limit_expires_at_ms) {
        bot6State.expired_unfilled_limits_count += 1;
        canceledLimits.push(`${pos.symbol} resting GTX limit @ $${pos.entry_price} canceled after ${cfg.limit_cancel_timeout_minutes}m watchdog ($0 fee)`);
        continue;
      } else {
        remaining.push({
          ...pos,
          last_mark_price: fmtAssetDecimal(markD, markNum),
        });
        continue;
      }
    }

    // Stage B: Filled Active Maker Bracket Management
    const initSlD = new Decimal(pos.initial_stop_loss);
    let slD = new Decimal(pos.stop_loss);
    const tpD = new Decimal(pos.take_profit);
    const qtyD = new Decimal(pos.quantity);
    const riskDistD = entryD.minus(initSlD).abs();

    let peakFavD = new Decimal(pos.peak_favorable_price || pos.entry_price);
    let worstAdvD = new Decimal(pos.worst_adverse_price || pos.entry_price);
    if (isLong) {
      if (markD.gt(peakFavD)) peakFavD = markD;
      if (markD.lt(worstAdvD)) worstAdvD = markD;
    } else {
      if (markD.lt(peakFavD)) peakFavD = markD;
      if (markD.gt(worstAdvD)) worstAdvD = markD;
    }

    const mfePctD = isLong
      ? peakFavD.minus(entryD).div(entryD).mul(HUNDRED)
      : entryD.minus(peakFavD).div(entryD).mul(HUNDRED);
    const maePctD = isLong
      ? entryD.minus(worstAdvD).div(entryD).mul(HUNDRED)
      : worstAdvD.minus(entryD).div(entryD).mul(HUNDRED);
    const unrealD = isLong ? markD.minus(entryD).mul(qtyD) : entryD.minus(markD).mul(qtyD);

    let exitPriceD: Decimal | null = null;
    let exitReason = '';
    let isMakerExit = false;
    let exitSlipRateD = ZERO;

    if ((isLong && markD.lte(slD)) || (!isLong && markD.gte(slD))) {
      exitSlipRateD = new Decimal('0.00040');
      exitPriceD = isLong ? slD.mul(ONE.minus(exitSlipRateD)) : slD.mul(ONE.plus(exitSlipRateD));
      exitReason = pos.be_locked ? 'NEON6_MAKER_BE_SAVE' : 'PROTECTIVE_STOP_LOSS';
      isMakerExit = false;
    } else if ((isLong && markD.gte(tpD)) || (!isLong && markD.lte(tpD))) {
      exitPriceD = tpD;
      exitReason = 'MAKER_TP_1.55R_HARVEST';
      isMakerExit = true;
    } else if (nowMs >= pos.expires_at_ms) {
      exitSlipRateD = new Decimal('0.00020');
      exitPriceD = isLong ? markD.mul(ONE.minus(exitSlipRateD)) : markD.mul(ONE.plus(exitSlipRateD));
      exitReason = `MAKER_TIME_SWEEP_${cfg.max_hold_hours}H`;
      isMakerExit = false;
    }

    if (exitPriceD !== null) {
      const closedTrade = finalizeBot6Close(pos, exitPriceD, exitReason, isMakerExit, exitSlipRateD, mfePctD, maePctD, cfg, nowMs);
      closed.push(closedTrade);
      continue;
    }

    // Fast 0.65R Maker Breakeven + 0.10% Cushion Lock
    if (riskDistD.gt(ZERO) && !pos.be_locked) {
      const favRD = isLong ? peakFavD.minus(entryD).div(riskDistD) : entryD.minus(peakFavD).div(riskDistD);
      if (favRD.gte(new Decimal(cfg.be_lock_r_multiple))) {
        const bufD = new Decimal(cfg.be_fee_buffer_pct).div(HUNDRED);
        slD = isLong ? entryD.mul(ONE.plus(bufD)) : entryD.mul(ONE.minus(bufD));
        pos.be_locked = true;
      }
    }

    remaining.push({
      ...pos,
      stop_loss: fmtAssetDecimal(slD, markNum),
      peak_favorable_price: fmtAssetDecimal(peakFavD, markNum),
      worst_adverse_price: fmtAssetDecimal(worstAdvD, markNum),
      mfe_pct: Decimal.max(ZERO, mfePctD).toFixed(2),
      mae_pct: Decimal.max(ZERO, maePctD).toFixed(2),
      last_mark_price: fmtAssetDecimal(markD, markNum),
      unrealized_pnl_usd: unrealD.toFixed(2),
    });
  }

  bot6State.open_positions = remaining;
  filledLimits.forEach((m) => pushBot6Audit('MAKER_LIMIT_FILLED', m));
  canceledLimits.forEach((m) => pushBot6Audit('WATCHDOG_LIMIT_CANCEL', m));
  persistBot6State();
  return { closed, canceledLimits, filledLimits };
}

function finalizeBot6Close(
  pos: TwinOpenPosition,
  exitPriceD: Decimal,
  exitReason: string,
  isMakerExit: boolean,
  exitSlipRateD: Decimal,
  mfePctD: Decimal,
  maePctD: Decimal,
  cfg: Bot6Config,
  nowMs: number
): TwinClosedTrade {
  const entryD = new Decimal(pos.entry_price);
  const initSlD = new Decimal(pos.initial_stop_loss);
  const qtyD = new Decimal(pos.quantity);
  const notionalD = new Decimal(pos.notional_usd);
  const isLong = pos.direction === 'LONG';

  const grossD = isLong ? exitPriceD.minus(entryD).mul(qtyD) : entryD.minus(exitPriceD).mul(qtyD);
  const makerRateD = new Decimal(cfg.maker_fee_rate); // 2.0 bps GTX Maker entry!
  const takerRateD = new Decimal(cfg.taker_fee_rate); // 5.0 bps Taker
  const exitFeeRateD = isMakerExit ? makerRateD : takerRateD;
  const feeD = notionalD.mul(makerRateD).plus(exitPriceD.mul(qtyD).mul(exitFeeRateD));
  const doubleTakerAltD = notionalD.mul(takerRateD).plus(exitPriceD.mul(qtyD).mul(takerRateD));
  const feeSavedD = Decimal.max(ZERO, doubleTakerAltD.minus(feeD));
  const slipD = exitPriceD.mul(qtyD).mul(exitSlipRateD); // Zero entry slippage on passive GTX limit

  const durMin = Math.max(1, Math.floor((nowMs - pos.opened_at_ms) / 60000));
  const fundingCrossings = Math.floor(durMin / 480);
  const fundingD = fundingCrossings > 0 ? notionalD.mul('0.00012').mul(fundingCrossings) : ZERO;

  const netD = grossD.minus(feeD).minus(fundingD);
  const retPctD = notionalD.gt(ZERO) ? netD.div(notionalD).mul(HUNDRED) : ZERO;
  const riskUsdD = entryD.minus(initSlD).abs().mul(qtyD);
  const rMultD = riskUsdD.gt(ZERO) ? netD.div(riskUsdD) : ZERO;

  const newEqD = new Decimal(bot6State.equity_usd).plus(netD);
  const peakD = Decimal.max(new Decimal(bot6State.peak_equity_usd), newEqD);

  bot6State.equity_usd = newEqD.toFixed(2);
  bot6State.peak_equity_usd = peakD.toFixed(2);
  bot6State.realized_pnl_usd = new Decimal(bot6State.realized_pnl_usd).plus(netD).toFixed(2);
  bot6State.gross_pnl_usd = new Decimal(bot6State.gross_pnl_usd).plus(grossD).toFixed(2);
  bot6State.total_fees_usd = new Decimal(bot6State.total_fees_usd).plus(feeD).toFixed(4);
  bot6State.maker_fee_savings_usd = new Decimal(bot6State.maker_fee_savings_usd).plus(feeSavedD).toFixed(4);
  bot6State.total_slippage_usd = new Decimal(bot6State.total_slippage_usd).plus(slipD).toFixed(4);
  bot6State.total_funding_usd = new Decimal(bot6State.total_funding_usd).plus(fundingD).toFixed(4);

  if (netD.gt(ZERO)) bot6State.wins += 1;
  else bot6State.losses += 1;

  const cdMin = netD.lt(ZERO) ? cfg.sl_cooldown_minutes : cfg.tp_cooldown_minutes;
  bot6State.symbol_cooldowns_until_ms[pos.symbol] = nowMs + cdMin * 60 * 1000;

  const closedAtUtc = new Date(nowMs).toISOString();
  const trade: TwinClosedTrade = {
    trade_id: `NEON6-${pos.symbol}-${nowMs}`,
    bot_id: 'NEON_6',
    symbol: pos.symbol,
    side: pos.side,
    direction: pos.direction,
    order_type: pos.order_type,
    entry_price: pos.entry_price,
    exit_price: fmtAssetDecimal(exitPriceD, Number(pos.entry_price)),
    quantity: pos.quantity,
    notional_usd: pos.notional_usd,
    gross_pnl_usd: grossD.toFixed(2),
    fee_usd: feeD.toFixed(4),
    slippage_usd: slipD.toFixed(4),
    funding_usd: fundingD.toFixed(4),
    net_pnl_usd: netD.toFixed(2),
    return_pct: retPctD.toFixed(2),
    r_multiple: rMultD.toFixed(2),
    mfe_pct: Decimal.max(ZERO, mfePctD).toFixed(2),
    mae_pct: Decimal.max(ZERO, maePctD).toFixed(2),
    exit_reason: exitReason,
    opened_at_utc: pos.opened_at_utc,
    closed_at_utc: closedAtUtc,
    closed_at_ms: nowMs,
    duration_minutes: durMin,
    equity_after_usd: newEqD.toFixed(2),
  };

  bot6State.closed_trades.unshift(trade);
  if (bot6State.closed_trades.length > 100) {
    bot6State.closed_trades = bot6State.closed_trades.slice(0, 100);
  }

  reportUnifiedTrade({
    trade_id: trade.trade_id,
    bot_id: 'NEON_6',
    bot_label: 'BOT-06 NEON-6',
    execution_mode: 'PAPER',
    provenance: 'REALISTIC_PAPER',
    symbol: trade.symbol,
    side: trade.side,
    direction: trade.direction,
    entry_price: trade.entry_price,
    exit_price: trade.exit_price,
    quantity: trade.quantity,
    notional_usd: trade.notional_usd,
    fee_usd: trade.fee_usd,
    slippage_usd: trade.slippage_usd,
    gross_pnl_usd: trade.gross_pnl_usd,
    realized_pnl_usd: trade.net_pnl_usd,
    return_pct: trade.return_pct,
    exit_reason: trade.exit_reason,
    entry_time: trade.opened_at_utc,
    close_time: trade.closed_at_utc,
    strategy_archetype: 'NEON6_POST_ONLY_MAKER_ARBITER',
  });

  pushBot6Audit(
    'TRADE_CLOSED',
    `${trade.symbol} ${trade.direction} Maker closed (${exitReason}) · Net $${trade.net_pnl_usd} · Fee Saved $${feeSavedD.toFixed(3)}`
  );
  return trade;
}

/**
 * Evaluates all Tier-1 Core assets under BOT-06 NEON-6's 6 Post-Only Maker Arbiter Gates.
 * Distinct from Bot 5:
 *   - Operates in controlled non-runaway ADX [15, 34] value pullback zones (avoids getting run over by ADX > 35 freight trains).
 *   - Computes a Resting GTX Post-Only Maker Limit Price inside the EMA-21 / 0.25x ATR support pocket (strictly below mark for BUY, above mark for SELL).
 *   - Uses Pin-Bar / Compression Candlestick Maker Gate + 4 bps round-trip Maker fee math.
 */
export async function evaluateBot6Universe(
  tickersInput?: Record<string, LiveTickerItem>
): Promise<{
  evaluated_at_utc: string;
  utc_hour: number;
  session_window: string;
  session_open: boolean;
  macro_breadth_pct: number;
  macro_regime: string;
  approved_count: number;
  evaluations: Bot6SymbolEvaluation[];
}> {
  const cfg = loadBot6Config();
  const tickers = tickersInput || (await fetchBinanceTickers());
  await stepBot6OpenPositions(tickers);

  const now = new Date();
  const nowMs = now.getTime();
  const utcHour = now.getUTCHours();
  const sessionWindow = getSessionLabel(utcHour);
  const sessionOpen = !cfg.session_gate_enabled || NEON_ALPHA_UTC_HOURS.has(utcHour);
  const breadth = computeMacroBreadthSnapshot(tickers);

  const candleScan = await scanNeonCandlestickUniverse({
    symbol: 'BTCUSDT',
    interval: cfg.timeframe,
    active_mode: 'VETO_CONFIRM',
  });
  const candleMap = new Map(candleScan.fleet_summaries.map((s) => [s.symbol, s]));

  const universe: string[] = cfg.allow_quarantined_symbols
    ? [...NEON_CORE_UNIVERSE, ...NEON_QUARANTINED_SYMBOLS.slice(0, 3)]
    : [...NEON_CORE_UNIVERSE];

  const coreSet = new Set<string>(NEON_CORE_UNIVERSE);
  const openSyms = new Set(bot6State.open_positions.map((p) => p.symbol));
  const equityD = new Decimal(bot6State.equity_usd);
  const evaluations: Bot6SymbolEvaluation[] = [];

  for (const sym of universe) {
    const { candles: rawCandles } = await fetchBinanceKlinesWithFallback(sym, cfg.timeframe, 513);
    const { closedSlice, droppedUnclosedBar } = sliceConfirmedClosedCandles(
      rawCandles,
      cfg.timeframe,
      cfg.require_closed_candle,
      nowMs
    );
    if (closedSlice.length < 30) continue;

    const closes = closedSlice.map((c) => c.close);
    const e9 = calcEma(closes, 9);
    const e21 = calcEma(closes, 21);
    const e55 = calcEma(closes, 55);
    const atr14 = calcWilderAtr(closedSlice, 14);
    const adx14 = calcWilderAdx(closedSlice, 14);
    const rsi14 = calcRsi(closes, 14);

    const lastIdx = closedSlice.length - 1;
    const closedBar = closedSlice[lastIdx];

    const tk = tickers[sym];
    const markPriceNum = tk?.lastPrice || closedBar.close;
    const vwap24 = calcRollingVwap(closedSlice, lastIdx, 24);
    const atrVal = Math.max(markPriceNum * 0.0025, atr14[lastIdx] || markPriceNum * 0.008);
    const atrPct = (atrVal / markPriceNum) * 100;
    const adxVal = adx14[lastIdx] || 18;
    const rsiVal = rsi14[lastIdx] || 50;
    const extAtr = Math.abs(markPriceNum - e21[lastIdx]) / atrVal;

    // Bot 6 Value Zone Bias: Macro structure intact (EMA21 >= EMA55 or Price near VWAP/EMA21 pocket)
    const upBias = e21[lastIdx] >= e55[lastIdx] * 0.998 && markPriceNum >= e55[lastIdx] * 0.995;
    const dnBias = e21[lastIdx] <= e55[lastIdx] * 1.002 && markPriceNum <= e55[lastIdx] * 1.005;
    const direction: 'LONG' | 'SHORT' | 'FLAT' = upBias ? 'LONG' : dnBias ? 'SHORT' : 'FLAT';

    const minAdx = Number(cfg.min_adx_14);
    const maxAdx = Number(cfg.max_adx_14);
    const maxExt = Number(cfg.max_atr_extension);
    const boundedAdx = adxVal >= minAdx && adxVal <= maxAdx;
    const nearValuePocket = extAtr <= maxExt;

    const symRegime: Bot6SymbolEvaluation['regime'] =
      direction === 'LONG' && boundedAdx
        ? 'VALUE_UPTREND_DIP'
        : direction === 'SHORT' && boundedAdx
        ? 'VALUE_DOWNTREND_RALLY'
        : 'RUNAWAY_OR_CHOP';

    // Compute GTX Post-Only Passive Limit Price (guaranteed passive on book!)
    const markD = new Decimal(String(markPriceNum));
    const atrD = new Decimal(String(atrVal));
    const ema21D = new Decimal(String(e21[lastIdx]));
    const offsetAtrD = new Decimal(cfg.limit_pullback_atr_offset);

    let limitPriceD = markD;
    if (direction === 'LONG') {
      const targetPocketD = Decimal.min(ema21D, markD.minus(atrD.mul(offsetAtrD)));
      const maxPassiveBuyD = markD.mul('0.9992'); // at least 8 bps below mark so GTX never crosses ask
      limitPriceD = Decimal.min(targetPocketD, maxPassiveBuyD);
    } else if (direction === 'SHORT') {
      const targetPocketD = Decimal.max(ema21D, markD.plus(atrD.mul(offsetAtrD)));
      const minPassiveSellD = markD.mul('1.0008'); // at least 8 bps above mark so GTX never crosses bid
      limitPriceD = Decimal.max(targetPocketD, minPassiveSellD);
    }
    const discountBpsD = markD.gt(ZERO) ? limitPriceD.minus(markD).abs().div(markD).mul('10000') : ZERO;

    // RSI & Pullback Absorption Readiness
    const rsiPullbackReady =
      (direction === 'LONG' && rsiVal >= 34 && rsiVal <= 56) ||
      (direction === 'SHORT' && rsiVal >= 44 && rsiVal <= 66);

    const cdUntil = bot6State.symbol_cooldowns_until_ms[sym] || 0;
    const cdRemMin = cdUntil > nowMs ? Math.ceil((cdUntil - nowMs) / 60000) : 0;

    const csSummary = candleMap.get(sym);
    const csScore = csSummary?.composite_score ?? 0;
    const csAction = csSummary?.gate_action ?? 'NEUTRAL_PASS';
    const csTopPat = csSummary?.top_pattern_name ?? 'None';
    const severeAdverseImpulse =
      cfg.candlestick_maker_confirm_enabled &&
      ((direction === 'LONG' && csScore <= -34) || (direction === 'SHORT' && csScore >= 34));

    // 6 Independent BOT-06 Maker Arbiter Gates
    const g1 = (coreSet.has(sym) || cfg.allow_quarantined_symbols) && cdRemMin === 0 && !openSyms.has(sym);
    const g2 = sessionOpen;
    const g3 = direction !== 'FLAT' && nearValuePocket;
    const g4 = boundedAdx;
    const g5 = rsiPullbackReady && !severeAdverseImpulse;

    // Exact-Decimal Maker Sizing & 4 bps Round-Trip Maker Fee Advantage
    const minFloorFracD = new Decimal(cfg.min_noise_floor_sl_pct).div(HUNDRED);
    const atrSlFracD = atrD.mul(new Decimal(cfg.sl_atr_multiplier)).div(limitPriceD);
    const slFracD = Decimal.max(minFloorFracD, atrSlFracD);
    const tpRD = new Decimal(cfg.tp_r_multiple);
    const tpFracD = slFracD.mul(tpRD);

    const riskUsdD = equityD.mul(new Decimal(cfg.risk_per_trade_pct).div(HUNDRED));
    const rawNotionalD = riskUsdD.div(slFracD);
    const maxLevD = new Decimal(cfg.max_leverage);
    const smallAcctCeilingD = equityD.lte('2500') ? Decimal.max('50', equityD.mul('0.42')) : new Decimal('25000');
    const notionalD = Decimal.min(rawNotionalD, equityD.mul(maxLevD), smallAcctCeilingD);
    const qtyD = notionalD.div(limitPriceD);

    const makerRateD = new Decimal(cfg.maker_fee_rate); // 2 bps entry + 2 bps Maker TP = 4 bps!
    const estFeeD = notionalD.mul(makerRateD.mul(2));
    const grossTpUsdD = notionalD.mul(tpFracD);
    const feeToTpPctD = grossTpUsdD.gt(ZERO) ? estFeeD.div(grossTpUsdD).mul(HUNDRED) : HUNDRED;

    const capacityOk = bot6State.open_positions.length < cfg.max_concurrent_positions;
    const feeOk = feeToTpPctD.lte(new Decimal(cfg.max_fee_to_tp_pct)) && discountBpsD.lte('180');
    const g6 = capacityOk && feeOk;

    const gates: TwinGateCheck[] = [
      {
        gate: 'M1_BOOK_DEPTH',
        label: 'Tier-1 Book & Cooldown',
        passed: g1,
        detail: openSyms.has(sym)
          ? 'Active/Resting in BOT-06'
          : cdRemMin > 0
          ? `Cooldown (${cdRemMin}m left)`
          : 'Tier-1 Tight Spread Book',
      },
      {
        gate: 'M2_PRIME_SESSION',
        label: 'UTC Liquidity Belt',
        passed: g2,
        detail: sessionWindow,
      },
      {
        gate: 'M3_VALUE_POCKET',
        label: 'EMA-21 / VWAP Pocket',
        passed: g3,
        detail: g3
          ? `Dist ${extAtr.toFixed(2)}x ATR (<= ${cfg.max_atr_extension}x) · GTX -${discountBpsD.toFixed(0)} bps`
          : `Overextended ${extAtr.toFixed(2)}x ATR from EMA-21`,
      },
      {
        gate: 'M4_BOUNDED_ADX',
        label: 'Non-Runaway ADX [15,34]',
        passed: g4,
        detail: `ADX ${adxVal.toFixed(1)} (bounded ${cfg.min_adx_14}–${cfg.max_adx_14} anti-steamroll)`,
      },
      {
        gate: 'M5_PIN_ABSORPTION',
        label: 'RSI & Pin-Bar Maker Gate',
        passed: g5,
        detail: severeAdverseImpulse
          ? `Blocked: Heavy Impulse Knife (${csScore})`
          : `RSI ${rsiVal.toFixed(1)} · ${csAction} (${csTopPat})`,
      },
      {
        gate: 'M6_GTX_2BPS_EDGE',
        label: 'GTX 2bps Fee & Watchdog',
        passed: g6,
        detail: `Maker RT Fee ${feeToTpPctD.toFixed(1)}% of TP (4 bps) · ${cfg.limit_cancel_timeout_minutes}m Watchdog`,
      },
    ];

    const passedCount = gates.filter((g) => g.passed).length;
    const convictionPct = Math.round((passedCount / gates.length) * 100);
    const approved = cfg.enabled && passedCount === gates.length && direction !== 'FLAT';
    const firstFail = gates.find((g) => !g.passed);

    let ticket: TwinBracketTicket | null = null;
    if (direction !== 'FLAT') {
      const isLong = direction === 'LONG';
      const slDistD = limitPriceD.mul(slFracD);
      const tpDistD = limitPriceD.mul(tpFracD);
      const slD = isLong ? limitPriceD.minus(slDistD) : limitPriceD.plus(slDistD);
      const tpD = isLong ? limitPriceD.plus(tpDistD) : limitPriceD.minus(tpDistD);
      const beTrigD = isLong
        ? limitPriceD.plus(slDistD.mul(new Decimal(cfg.be_lock_r_multiple)))
        : limitPriceD.minus(slDistD.mul(new Decimal(cfg.be_lock_r_multiple)));
      const beBufD = new Decimal(cfg.be_fee_buffer_pct).div(HUNDRED);
      const beSlD = isLong ? limitPriceD.mul(ONE.plus(beBufD)) : limitPriceD.mul(ONE.minus(beBufD));
      const trailTrigD = isLong
        ? limitPriceD.plus(slDistD.mul(new Decimal(cfg.trail_start_r_multiple)))
        : limitPriceD.minus(slDistD.mul(new Decimal(cfg.trail_start_r_multiple)));

      ticket = {
        bot_id: 'NEON_6',
        symbol: sym,
        side: isLong ? 'BUY' : 'SELL',
        direction,
        order_type: 'POST_ONLY_MAKER_LIMIT',
        entry_price: fmtAssetDecimal(limitPriceD, markPriceNum),
        limit_offset_pct: discountBpsD.div(HUNDRED).toFixed(2),
        stop_loss: fmtAssetDecimal(slD, markPriceNum),
        take_profit: fmtAssetDecimal(tpD, markPriceNum),
        be_lock_trigger: fmtAssetDecimal(beTrigD, markPriceNum),
        be_lock_sl: fmtAssetDecimal(beSlD, markPriceNum),
        trail_start_trigger: fmtAssetDecimal(trailTrigD, markPriceNum),
        risk_pct: cfg.risk_per_trade_pct,
        risk_usd: riskUsdD.toFixed(2),
        notional_usd: notionalD.toFixed(2),
        quantity: qtyD.toDecimalPlaces(4, Decimal.ROUND_DOWN).toString(),
        leverage: cfg.max_leverage,
        sl_distance_pct: slFracD.mul(HUNDRED).toFixed(2),
        tp_distance_pct: tpFracD.mul(HUNDRED).toFixed(2),
        expected_rr: cfg.tp_r_multiple,
        est_roundtrip_fee_usd: estFeeD.toFixed(4),
        est_slippage_usd: '0.0000',
        fee_to_tp_ratio_pct: feeToTpPctD.toFixed(1),
        cancel_timeout_minutes: cfg.limit_cancel_timeout_minutes,
      };
    }

    evaluations.push({
      symbol: sym,
      tier: coreSet.has(sym) ? 'CORE_TIER_1' : 'QUARANTINED',
      regime: symRegime,
      direction,
      approved,
      conviction_pct: convictionPct,
      closed_bar_timestamp: closedBar.timestamp,
      dropped_unclosed_bar: droppedUnclosedBar,
      mark_price: fmtAssetDecimal(markD, markPriceNum),
      passive_limit_price: fmtAssetDecimal(limitPriceD, markPriceNum),
      limit_discount_bps: discountBpsD.toFixed(1),
      vwap_24h: fmtAssetDecimal(new Decimal(String(vwap24)), markPriceNum),
      ema_9: fmtAssetDecimal(new Decimal(String(e9[lastIdx])), markPriceNum),
      ema_21: fmtAssetDecimal(new Decimal(String(e21[lastIdx])), markPriceNum),
      ema_55: fmtAssetDecimal(new Decimal(String(e55[lastIdx])), markPriceNum),
      adx_14: adxVal.toFixed(1),
      rsi_14: rsiVal.toFixed(1),
      atr_14_pct: atrPct.toFixed(2),
      extension_atr: extAtr.toFixed(2),
      candle_composite_score: csScore,
      candle_gate_action: csAction,
      candle_top_pattern: csTopPat,
      cooldown_remaining_min: cdRemMin,
      veto_reason: approved ? null : firstFail ? `${firstFail.gate}: ${firstFail.detail}` : 'Awaiting Value Dip',
      gates,
      ticket,
    });
  }

  bot6State.last_scan_utc = now.toISOString();
  persistBot6State();

  return {
    evaluated_at_utc: bot6State.last_scan_utc,
    utc_hour: utcHour,
    session_window: sessionWindow,
    session_open: sessionOpen,
    macro_breadth_pct: breadth.breadth_pct,
    macro_regime: breadth.macro_regime,
    approved_count: evaluations.filter((e) => e.approved).length,
    evaluations,
  };
}

export async function dispatchBot6MakerOrder(
  symbolInput: string,
  forceStage = false,
  simulateImmediateFill = false
): Promise<{
  success: boolean;
  message: string;
  position?: TwinOpenPosition;
}> {
  const symbol = symbolInput.trim().toUpperCase();
  const cfg = loadBot6Config();
  const scan = await evaluateBot6Universe();
  const ev = scan.evaluations.find((e) => e.symbol === symbol);
  if (!ev || !ev.ticket) {
    return { success: false, message: `No Post-Only Maker limit bracket available for ${symbol}.` };
  }
  if (!ev.approved && !forceStage) {
    return { success: false, message: `BOT-06 Maker Veto on ${symbol}: ${ev.veto_reason}` };
  }
  if (bot6State.open_positions.some((p) => p.symbol === symbol)) {
    return { success: false, message: `${symbol} already has an active or resting BOT-06 order.` };
  }
  if (bot6State.open_positions.length >= cfg.max_concurrent_positions) {
    return {
      success: false,
      message: `BOT-06 max concurrent slots (${cfg.max_concurrent_positions}) full.`,
    };
  }

  const t = ev.ticket;
  const nowMs = Date.now();
  const notionalD = new Decimal(t.notional_usd);
  const levD = new Decimal(t.leverage);
  const marginD = notionalD.div(levD);

  const pos: TwinOpenPosition = {
    position_id: `NEON6-${symbol}-${nowMs}`,
    bot_id: 'NEON_6',
    symbol,
    side: t.side,
    direction: t.direction,
    order_type: 'POST_ONLY_MAKER_LIMIT',
    order_state: simulateImmediateFill ? 'BRACKETS_ACTIVE' : 'RESTING_POST_ONLY',
    entry_price: t.entry_price,
    initial_stop_loss: t.stop_loss,
    stop_loss: t.stop_loss,
    take_profit: t.take_profit,
    be_lock_trigger: t.be_lock_trigger,
    be_lock_sl: t.be_lock_sl,
    trail_start_trigger: t.trail_start_trigger,
    quantity: t.quantity,
    notional_usd: t.notional_usd,
    margin_usd: marginD.toFixed(2),
    leverage: t.leverage,
    be_locked: false,
    trail_active: false,
    peak_favorable_price: t.entry_price,
    worst_adverse_price: t.entry_price,
    mfe_pct: '0.00',
    mae_pct: '0.00',
    opened_at_ms: nowMs,
    opened_at_utc: new Date(nowMs).toISOString(),
    expires_at_ms: nowMs + cfg.max_hold_hours * 3600 * 1000,
    limit_expires_at_ms: simulateImmediateFill ? null : nowMs + cfg.limit_cancel_timeout_minutes * 60 * 1000,
    last_mark_price: ev.mark_price,
    unrealized_pnl_usd: '0.00',
    accrued_funding_usd: '0.0000',
  };

  bot6State.open_positions.unshift(pos);
  pushBot6Audit(
    'GTX_LIMIT_POSTED',
    `BOT-06 GTX Post-Only ${pos.side} ${pos.symbol} Limit @ $${pos.entry_price} (-${ev.limit_discount_bps} bps) · ${cfg.limit_cancel_timeout_minutes}m Watchdog`
  );
  return {
    success: true,
    message: `BOT-06 NEON-6 Posted GTX Maker Limit: ${pos.side} ${pos.quantity} ${pos.symbol} @ $${pos.entry_price} (2bps Maker · ${cfg.limit_cancel_timeout_minutes}m Watchdog)`,
    position: pos,
  };
}

export async function closeOrCancelBot6Position(positionId: string): Promise<{
  success: boolean;
  message: string;
  trade?: TwinClosedTrade;
}> {
  const idx = bot6State.open_positions.findIndex((p) => p.position_id === positionId || p.symbol === positionId);
  if (idx < 0) {
    return { success: false, message: `BOT-06 order/position ${positionId} not found.` };
  }
  const [pos] = bot6State.open_positions.splice(idx, 1);
  if (pos.order_state === 'RESTING_POST_ONLY') {
    pushBot6Audit('LIMIT_CANCELED', `Canceled resting GTX Post-Only limit on ${pos.symbol} @ $${pos.entry_price} ($0 fee).`);
    return {
      success: true,
      message: `Canceled resting BOT-06 GTX Post-Only limit on ${pos.symbol} ($0 fee).`,
    };
  }

  const cfg = loadBot6Config();
  const tickers = await fetchBinanceTickers();
  const markNum = tickers[pos.symbol]?.lastPrice || Number(pos.last_mark_price) || Number(pos.entry_price);
  const exitD = new Decimal(String(markNum));
  const trade = finalizeBot6Close(
    pos,
    exitD,
    'MANUAL_OWNER_FLATTEN',
    false,
    new Decimal('0.0002'),
    new Decimal(pos.mfe_pct || '0'),
    new Decimal(pos.mae_pct || '0'),
    cfg,
    Date.now()
  );
  persistBot6State();
  return {
    success: true,
    message: `Flattened BOT-06 ${trade.symbol}: Net PnL $${trade.net_pnl_usd}`,
    trade,
  };
}

/**
 * Dedicated BOT-06 Causal Historical Backtester (512 x 1h Bars).
 * Models true Resting GTX Post-Only Limit Queue fills (only fills if subsequent bar trades into limit within timeout!),
 * 2 bps Maker entry + 2 bps Maker TP, and compares directly against Taker Market Chasing (10 bps + spread).
 */
export async function runBot6Backtest(symbolInput = 'LINKUSDT', initialEquityInput = 200): Promise<{
  symbol: string;
  bars_analyzed: number;
  initial_equity_usd: number;
  final_equity_usd: number;
  taker_counterfactual_equity_usd: number;
  net_pnl_usd: number;
  return_pct: number;
  maker_fee_savings_usd: number;
  trades_count: number;
  unfilled_expired_limits: number;
  maker_fill_rate_pct: number;
  wins: number;
  losses: number;
  win_rate_pct: number;
  profit_factor: number;
  max_drawdown_pct: number;
  total_fees_usd: number;
  equity_curve: Array<{ time: number; timestamp: string; bot6_maker_equity: number; taker_chase_equity: number; buy_hold_equity: number }>;
  trades: Array<{
    entry_time: string;
    exit_time: string;
    direction: 'LONG' | 'SHORT';
    entry_price: number;
    exit_price: number;
    r_multiple: number;
    fee_saved_usd: number;
    net_pnl_usd: number;
    exit_reason: string;
    bars_held: number;
  }>;
}> {
  const symbol = symbolInput.trim().toUpperCase();
  const cfg = loadBot6Config();
  const initEqD = Decimal.max('50', new Decimal(String(initialEquityInput)));
  const { candles: raw } = await fetchBinanceKlinesWithFallback(symbol, '1h', 512);
  const candles = raw.slice(-512);
  if (candles.length < 70) {
    return {
      symbol,
      bars_analyzed: candles.length,
      initial_equity_usd: Number(initEqD.toFixed(2)),
      final_equity_usd: Number(initEqD.toFixed(2)),
      taker_counterfactual_equity_usd: Number(initEqD.toFixed(2)),
      net_pnl_usd: 0,
      return_pct: 0,
      maker_fee_savings_usd: 0,
      trades_count: 0,
      unfilled_expired_limits: 0,
      maker_fill_rate_pct: 0,
      wins: 0,
      losses: 0,
      win_rate_pct: 0,
      profit_factor: 0,
      max_drawdown_pct: 0,
      total_fees_usd: 0,
      equity_curve: [],
      trades: [],
    };
  }

  const closes = candles.map((c) => c.close);
  const e21 = calcEma(closes, 21);
  const e55 = calcEma(closes, 55);
  const atr14 = calcWilderAtr(candles, 14);
  const adx14 = calcWilderAdx(candles, 14);
  const rsi14 = calcRsi(closes, 14);

  let eqD = initEqD;
  let takerAltEqD = initEqD;
  let peakD = initEqD;
  let maxDdPctD = ZERO;
  let wins = 0;
  let losses = 0;
  let expiredLimits = 0;
  let gpWinD = ZERO;
  let gpLossD = ZERO;
  let totalFeesD = ZERO;
  let totalFeeSavingsD = ZERO;
  let cooldownUntilIdx = -1;

  const minAdx = Number(cfg.min_adx_14);
  const maxAdx = Number(cfg.max_adx_14);
  const maxExt = Number(cfg.max_atr_extension);
  const offsetAtr = Number(cfg.limit_pullback_atr_offset);
  const slAtrMult = Number(cfg.sl_atr_multiplier);
  const minSlFrac = Number(cfg.min_noise_floor_sl_pct) / 100;
  const tpR = Number(cfg.tp_r_multiple);
  const beR = Number(cfg.be_lock_r_multiple);
  const beBuf = Number(cfg.be_fee_buffer_pct) / 100;
  const riskFracD = new Decimal(cfg.risk_per_trade_pct).div(HUNDRED);
  const maxLevD = new Decimal(cfg.max_leverage);
  const makerRate = Number(cfg.maker_fee_rate);
  const takerRate = Number(cfg.taker_fee_rate);

  interface RestingLimit {
    dir: 'LONG' | 'SHORT';
    limitPx: number;
    signalClosePx: number;
    postedIdx: number;
    expiresIdx: number;
    atrAtSignal: number;
  }

  interface ActiveMakerPos {
    dir: 'LONG' | 'SHORT';
    entryPx: number;
    signalClosePx: number;
    entryTime: string;
    entryIdx: number;
    qtyD: Decimal;
    notionalD: Decimal;
    riskDist: number;
    sl: number;
    tp: number;
    beLocked: boolean;
    fundingD: Decimal;
  }

  let resting: RestingLimit | null = null;
  let pos: ActiveMakerPos | null = null;
  const tradesOut: Array<{
    entry_time: string;
    exit_time: string;
    direction: 'LONG' | 'SHORT';
    entry_price: number;
    exit_price: number;
    r_multiple: number;
    fee_saved_usd: number;
    net_pnl_usd: number;
    exit_reason: string;
    bars_held: number;
  }> = [];
  const curveOut: Array<{ time: number; timestamp: string; bot6_maker_equity: number; taker_chase_equity: number; buy_hold_equity: number }> = [];
  const startPrice = candles[60].close;

  for (let i = 60; i < candles.length; i++) {
    const c = candles[i];
    const utcH = new Date(c.timestamp).getUTCHours();
    const tSec = c.time > 1e11 ? Math.floor(c.time / 1000) : Math.floor(c.time);

    // 1. Manage active filled Maker position
    if (pos) {
      const isLong = pos.dir === 'LONG';
      const fav = isLong ? c.high : c.low;
      const adv = isLong ? c.low : c.high;

      if (utcH === 0 || utcH === 8 || utcH === 16) {
        pos.fundingD = pos.fundingD.plus(pos.notionalD.mul('0.00012'));
      }

      let exitPx: number | null = null;
      let reason = '';
      let makerExit = false;

      if ((isLong && adv <= pos.sl) || (!isLong && adv >= pos.sl)) {
        exitPx = isLong ? pos.sl * (1 - 0.0004) : pos.sl * (1 + 0.0004);
        reason = pos.beLocked ? 'MAKER_BE_LOCK_SAVE' : 'STOP_LOSS';
        makerExit = false;
      } else if ((isLong && fav >= pos.tp) || (!isLong && fav <= pos.tp)) {
        exitPx = pos.tp;
        reason = 'MAKER_TP_1.55R';
        makerExit = true;
      } else {
        const favR = isLong ? (fav - pos.entryPx) / pos.riskDist : (pos.entryPx - fav) / pos.riskDist;
        if (!pos.beLocked && favR >= beR) {
          pos.beLocked = true;
          pos.sl = isLong ? pos.entryPx * (1 + beBuf) : pos.entryPx * (1 - beBuf);
        }
        if (i - pos.entryIdx >= cfg.max_hold_hours) {
          exitPx = isLong ? c.close * (1 - 0.0002) : c.close * (1 + 0.0002);
          reason = `TIME_SWEEP_${cfg.max_hold_hours}H`;
          makerExit = false;
        }
      }

      if (exitPx !== null) {
        const entryD = new Decimal(String(pos.entryPx));
        const exitD = new Decimal(String(exitPx));
        const grossD = isLong ? exitD.minus(entryD).mul(pos.qtyD) : entryD.minus(exitD).mul(pos.qtyD);
        const exitRate = makerExit ? makerRate : takerRate;
        const feeD = pos.notionalD.mul(String(makerRate + exitRate));
        const takerChaseFeeD = pos.notionalD.mul(String(takerRate * 2 + 0.0004)); // 10 bps fee + 4 bps market chase spread
        const feeSavedD = Decimal.max(ZERO, takerChaseFeeD.minus(feeD));
        const netD = grossD.minus(feeD).minus(pos.fundingD);

        // Counterfactual if entered immediately at signal close via Market Taker order
        const sigEntryD = new Decimal(String(pos.signalClosePx));
        const takerGrossD = isLong ? exitD.minus(sigEntryD).mul(pos.qtyD) : sigEntryD.minus(exitD).mul(pos.qtyD);
        const takerNetD = takerGrossD.minus(takerChaseFeeD).minus(pos.fundingD);

        const riskUsdD = new Decimal(String(pos.riskDist)).mul(pos.qtyD);
        const rMult = riskUsdD.gt(ZERO) ? Number(netD.div(riskUsdD).toFixed(2)) : 0;

        totalFeesD = totalFeesD.plus(feeD);
        totalFeeSavingsD = totalFeeSavingsD.plus(feeSavedD);
        eqD = eqD.plus(netD);
        takerAltEqD = takerAltEqD.plus(takerNetD);

        if (eqD.gt(peakD)) peakD = eqD;
        const ddPctD = peakD.gt(ZERO) ? peakD.minus(eqD).div(peakD).mul(HUNDRED) : ZERO;
        if (ddPctD.gt(maxDdPctD)) maxDdPctD = ddPctD;

        if (netD.gt(ZERO)) {
          wins += 1;
          gpWinD = gpWinD.plus(netD);
          cooldownUntilIdx = i + 1;
        } else {
          losses += 1;
          gpLossD = gpLossD.plus(netD.abs());
          cooldownUntilIdx = i + Math.max(1, Math.ceil(cfg.sl_cooldown_minutes / 60));
        }

        tradesOut.push({
          entry_time: pos.entryTime,
          exit_time: c.timestamp,
          direction: pos.dir,
          entry_price: Number(entryD.toPrecision(6)),
          exit_price: Number(exitD.toPrecision(6)),
          r_multiple: rMult,
          fee_saved_usd: Number(feeSavedD.toFixed(3)),
          net_pnl_usd: Number(netD.toFixed(2)),
          exit_reason: reason,
          bars_held: i - pos.entryIdx,
        });
        pos = null;
      }
    } else if (resting) {
      // 2. Check strict fill-through on resting GTX Post-Only limit order
      const isLong = resting.dir === 'LONG';
      const filled = (isLong && c.low <= resting.limitPx) || (!isLong && c.high >= resting.limitPx);
      if (filled) {
        const slFrac = Math.max(minSlFrac, (slAtrMult * resting.atrAtSignal) / resting.limitPx);
        const tpFrac = slFrac * tpR;
        const riskUsdD = eqD.mul(riskFracD);
        const notionalD = Decimal.min(riskUsdD.div(String(slFrac)), eqD.mul(maxLevD));
        const qtyD = notionalD.div(String(resting.limitPx));
        const riskDist = resting.limitPx * slFrac;
        pos = {
          dir: resting.dir,
          entryPx: resting.limitPx,
          signalClosePx: resting.signalClosePx,
          entryTime: c.timestamp,
          entryIdx: i,
          qtyD,
          notionalD,
          riskDist,
          sl: isLong ? resting.limitPx - riskDist : resting.limitPx + riskDist,
          tp: isLong ? resting.limitPx * (1 + tpFrac) : resting.limitPx * (1 - tpFrac),
          beLocked: false,
          fundingD: ZERO,
        };
        resting = null;
      } else if (i >= resting.expiresIdx) {
        expiredLimits += 1;
        resting = null;
      }
    } else if (i > cooldownUntilIdx) {
      // 3. Evaluate fresh GTX Post-Only Limit placement on closed bar
      const sessOk = !cfg.session_gate_enabled || NEON_ALPHA_UTC_HOURS.has(utcH);
      const atr = Math.max(c.close * 0.0025, atr14[i] || c.close * 0.008);
      const adx = adx14[i] || 18;
      const rsi = rsi14[i] || 50;
      const ext = Math.abs(c.close - e21[i]) / atr;

      const upBias = e21[i] >= e55[i] * 0.998 && c.close >= e55[i];
      const dnBias = e21[i] <= e55[i] * 1.002 && c.close <= e55[i];

      const bullDip = upBias && rsi >= 35 && rsi <= 55;
      const bearRally = dnBias && rsi >= 45 && rsi <= 65;

      if (sessOk && adx >= minAdx && adx <= maxAdx && ext <= maxExt && (bullDip || bearRally)) {
        const dir: 'LONG' | 'SHORT' = bullDip ? 'LONG' : 'SHORT';
        const limitPx =
          dir === 'LONG'
            ? Math.min(e21[i], c.close - offsetAtr * atr, c.close * 0.9992)
            : Math.max(e21[i], c.close + offsetAtr * atr, c.close * 1.0008);
        const timeoutBars = Math.max(1, Math.ceil(cfg.limit_cancel_timeout_minutes / 60));
        resting = {
          dir,
          limitPx,
          signalClosePx: c.close,
          postedIdx: i,
          expiresIdx: i + timeoutBars,
          atrAtSignal: atr,
        };
      }
    }

    const bhEq = Number(initEqD.mul(String(c.close / startPrice)).toFixed(2));
    curveOut.push({
      time: tSec,
      timestamp: c.timestamp,
      bot6_maker_equity: Number(eqD.toFixed(2)),
      taker_chase_equity: Number(takerAltEqD.toFixed(2)),
      buy_hold_equity: bhEq,
    });
  }

  const totalTrades = wins + losses;
  const totalIntents = totalTrades + expiredLimits;
  const fillRate = totalIntents > 0 ? Number(((totalTrades / totalIntents) * 100).toFixed(1)) : 0;
  const netPnlD = eqD.minus(initEqD);
  const retPctD = netPnlD.div(initEqD).mul(HUNDRED);
  const pfD = gpLossD.gt(ZERO) ? gpWinD.div(gpLossD) : wins > 0 ? new Decimal('9.99') : ZERO;

  return {
    symbol,
    bars_analyzed: candles.length,
    initial_equity_usd: Number(initEqD.toFixed(2)),
    final_equity_usd: Number(eqD.toFixed(2)),
    taker_counterfactual_equity_usd: Number(takerAltEqD.toFixed(2)),
    net_pnl_usd: Number(netPnlD.toFixed(2)),
    return_pct: Number(retPctD.toFixed(2)),
    maker_fee_savings_usd: Number(totalFeeSavingsD.toFixed(2)),
    trades_count: totalTrades,
    unfilled_expired_limits: expiredLimits,
    maker_fill_rate_pct: fillRate,
    wins,
    losses,
    win_rate_pct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
    profit_factor: Number(Decimal.min('9.99', pfD).toFixed(2)),
    max_drawdown_pct: Number(maxDdPctD.toFixed(2)),
    total_fees_usd: Number(totalFeesD.toFixed(2)),
    equity_curve: curveOut,
    trades: tradesOut.slice(-30).reverse(),
  };
}

export async function getBot6ChartBundle(symbolInput = 'LINKUSDT', intervalInput?: string): Promise<{
  symbol: string;
  interval: string;
  overlay: TwinChartOverlay;
  evaluation: Bot6SymbolEvaluation | null;
  active_position: TwinOpenPosition | null;
}> {
  const cfg = loadBot6Config();
  const symbol = symbolInput.trim().toUpperCase();
  const interval = (intervalInput || cfg.timeframe || '1h').toLowerCase();
  const [{ candles }, scan] = await Promise.all([
    fetchBinanceKlinesWithFallback(symbol, interval, 160),
    evaluateBot6Universe(),
  ]);
  const overlay = buildChartOverlaySeries(candles, interval, 120);
  const evaluation = scan.evaluations.find((e) => e.symbol === symbol) || null;
  const active_position = bot6State.open_positions.find((p) => p.symbol === symbol) || null;
  return {
    symbol,
    interval,
    overlay,
    evaluation,
    active_position,
  };
}

export async function getBot6FullState(symbolInput = 'LINKUSDT'): Promise<Record<string, unknown>> {
  const cfg = loadBot6Config();
  const [scan, bt, chart] = await Promise.all([
    evaluateBot6Universe(),
    runBot6Backtest(symbolInput, Number(bot6State.initial_equity_usd || 200)),
    getBot6ChartBundle(symbolInput, cfg.timeframe),
  ]);
  const foundation = computeTwinLiveFoundationSummary();
  const totalTrades = bot6State.wins + bot6State.losses;
  const wr = totalTrades > 0 ? Number(((bot6State.wins / totalTrades) * 100).toFixed(1)) : 0;
  const initD = new Decimal(bot6State.initial_equity_usd || '200');
  const eqD = new Decimal(bot6State.equity_usd || '200');
  const peakD = new Decimal(bot6State.peak_equity_usd || '200');
  const ddPct = peakD.gt(ZERO) ? Number(peakD.minus(eqD).div(peakD).mul(HUNDRED).toFixed(2)) : 0;
  const retPct = initD.gt(ZERO) ? Number(eqD.minus(initD).div(initD).mul(HUNDRED).toFixed(2)) : 0;

  return {
    bot_id: 'NEON_6',
    bot_slot: 'BOT-06',
    bot_name: cfg.bot_name,
    archetype: 'POST_ONLY_MAKER_ARBITER',
    config: cfg,
    account: {
      initial_equity_usd: bot6State.initial_equity_usd,
      equity_usd: bot6State.equity_usd,
      realized_pnl_usd: bot6State.realized_pnl_usd,
      return_pct: retPct,
      drawdown_pct: ddPct,
      total_fees_usd: bot6State.total_fees_usd,
      maker_fee_savings_usd: bot6State.maker_fee_savings_usd,
      total_slippage_usd: bot6State.total_slippage_usd,
      total_funding_usd: bot6State.total_funding_usd,
      total_trades: totalTrades,
      wins: bot6State.wins,
      losses: bot6State.losses,
      win_rate_pct: wr,
      expired_unfilled_limits_count: bot6State.expired_unfilled_limits_count,
      maker_fills_count: bot6State.maker_fills_count,
      open_slots: bot6State.open_positions.length,
      max_slots: cfg.max_concurrent_positions,
    },
    open_positions: bot6State.open_positions,
    closed_trades: bot6State.closed_trades.slice(0, 30),
    audit_log: bot6State.audit_log.slice(0, 30),
    scanner: scan,
    backtest: bt,
    chart,
    live_foundation: {
      total_live_trades: foundation.total_live_trades,
      raw_baseline: foundation.raw_baseline,
      toxic_bleed_cohorts: foundation.toxic_bleed_cohorts,
      bot6_cohort: foundation.bot6_maker_arbiter_foundation,
    },
  };
}
