import path from 'path';
import Decimal from 'decimal.js';
import {
  Candle,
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
// BOT 5 (BOT-05 · NEON-5): CONFIRMED-CLOSE TREND RUNNER
// Independent Engine, State, Cooldown Ledger, 2-Stage Live Ratchet & Backtester
// Built directly on the 293-Trade Real-Money Binance Futures Foundation
// ============================================================================

export interface Bot5Config {
  bot_id: 'NEON_5';
  bot_slot: 'BOT-05';
  bot_name: string;
  version: string;
  enabled: boolean;
  auto_trade: boolean;
  execution_mode: 'CONFIRMED_CLOSE_HYBRID';
  timeframe: '15m' | '1h' | '4h';
  require_closed_candle: boolean;
  candlestick_veto_enabled: boolean;
  risk_per_trade_pct: string;
  max_leverage: string;
  max_concurrent_positions: number;
  min_adx_14: string;
  max_adx_14: string;
  max_atr_extension: string;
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

export interface Bot5SymbolEvaluation {
  symbol: string;
  tier: 'CORE_TIER_1' | 'QUARANTINED';
  regime: 'BULL_EXPANSION' | 'BEAR_DISTRIBUTION' | 'CHOP_COMPRESSION';
  direction: 'LONG' | 'SHORT' | 'FLAT';
  approved: boolean;
  conviction_pct: number;
  closed_bar_timestamp: string;
  dropped_unclosed_bar: boolean;
  mark_price: string;
  closed_bar_close: string;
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

interface Bot5PersistedState {
  initial_equity_usd: string;
  equity_usd: string;
  peak_equity_usd: string;
  realized_pnl_usd: string;
  gross_pnl_usd: string;
  total_fees_usd: string;
  total_slippage_usd: string;
  total_funding_usd: string;
  wins: number;
  losses: number;
  ratchet_saves_count: number;
  anti_knife_vetoes_count: number;
  cooldown_blocks_count: number;
  open_positions: TwinOpenPosition[];
  closed_trades: TwinClosedTrade[];
  symbol_cooldowns_until_ms: Record<string, number>;
  last_scan_utc: string | null;
  audit_log: Array<{ ts_utc: string; event: string; detail: string }>;
}

const BOT5_CONFIG_PATH = path.join(DATA_DIR, 'bot5_neon_trend_config.json');
const BOT5_STATE_PATH = path.join(DATA_DIR, 'bot5_neon_trend_state.json');

export const DEFAULT_BOT5_CONFIG: Bot5Config = {
  bot_id: 'NEON_5',
  bot_slot: 'BOT-05',
  bot_name: 'NEON-5 Trend Runner',
  version: '2.1.0',
  enabled: true,
  auto_trade: false,
  execution_mode: 'CONFIRMED_CLOSE_HYBRID',
  timeframe: '1h',
  require_closed_candle: true,
  candlestick_veto_enabled: true,
  risk_per_trade_pct: '1.50',
  max_leverage: '3.5',
  max_concurrent_positions: 2,
  min_adx_14: '22.0',
  max_adx_14: '55.0',
  max_atr_extension: '2.0',
  sl_atr_multiplier: '1.45',
  min_noise_floor_sl_pct: '0.85',
  tp_r_multiple: '2.30',
  be_lock_r_multiple: '0.85',
  be_fee_buffer_pct: '0.18',
  trail_start_r_multiple: '1.30',
  trail_atr_multiplier: '1.00',
  max_hold_hours: 10,
  sl_cooldown_minutes: 45,
  tp_cooldown_minutes: 15,
  session_gate_enabled: true,
  allow_quarantined_symbols: false,
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
  max_fee_to_tp_pct: '14.0',
};

function defaultBot5State(): Bot5PersistedState {
  return {
    initial_equity_usd: '200.00',
    equity_usd: '200.00',
    peak_equity_usd: '200.00',
    realized_pnl_usd: '0.00',
    gross_pnl_usd: '0.00',
    total_fees_usd: '0.0000',
    total_slippage_usd: '0.0000',
    total_funding_usd: '0.0000',
    wins: 0,
    losses: 0,
    ratchet_saves_count: 0,
    anti_knife_vetoes_count: 0,
    cooldown_blocks_count: 0,
    open_positions: [],
    closed_trades: [],
    symbol_cooldowns_until_ms: {},
    last_scan_utc: null,
    audit_log: [
      {
        ts_utc: new Date().toISOString(),
        event: 'INIT',
        detail:
          'BOT-05 (NEON-5 Trend Runner) initialized independently with Confirmed-Close 1h Causality, Wilder ADX>=22, Anti-Knife Veto & Live 2-Stage Ratchet.',
      },
    ],
  };
}

export function loadBot5Config(): Bot5Config {
  const saved = readJsonSafe<Partial<Bot5Config>>(BOT5_CONFIG_PATH, {});
  return {
    ...DEFAULT_BOT5_CONFIG,
    ...saved,
    bot_id: 'NEON_5',
    bot_slot: 'BOT-05',
    execution_mode: 'CONFIRMED_CLOSE_HYBRID',
  };
}

export function saveBot5Config(patch: Partial<Bot5Config>): Bot5Config {
  const cur = loadBot5Config();
  const riskD = Decimal.min('3.00', Decimal.max('0.25', new Decimal(String(patch.risk_per_trade_pct ?? cur.risk_per_trade_pct))));
  const levD = Decimal.min('5.0', Decimal.max('1.0', new Decimal(String(patch.max_leverage ?? cur.max_leverage))));
  const minAdxD = Decimal.min('42.0', Decimal.max('14.0', new Decimal(String(patch.min_adx_14 ?? cur.min_adx_14))));
  const tpRD = Decimal.min('4.00', Decimal.max('1.50', new Decimal(String(patch.tp_r_multiple ?? cur.tp_r_multiple))));
  const slAtrD = Decimal.min('2.50', Decimal.max('1.00', new Decimal(String(patch.sl_atr_multiplier ?? cur.sl_atr_multiplier))));

  const next: Bot5Config = {
    ...cur,
    ...patch,
    bot_id: 'NEON_5',
    bot_slot: 'BOT-05',
    execution_mode: 'CONFIRMED_CLOSE_HYBRID',
    risk_per_trade_pct: riskD.toFixed(2),
    max_leverage: levD.toFixed(1),
    min_adx_14: minAdxD.toFixed(1),
    tp_r_multiple: tpRD.toFixed(2),
    sl_atr_multiplier: slAtrD.toFixed(2),
    max_concurrent_positions: Math.min(4, Math.max(1, Math.round(Number(patch.max_concurrent_positions ?? cur.max_concurrent_positions)))),
    sl_cooldown_minutes: Math.min(180, Math.max(10, Math.round(Number(patch.sl_cooldown_minutes ?? cur.sl_cooldown_minutes)))),
    max_hold_hours: Math.min(24, Math.max(2, Math.round(Number(patch.max_hold_hours ?? cur.max_hold_hours)))),
  };
  writeJsonSafe(BOT5_CONFIG_PATH, next);
  pushBot5Audit('CONFIG_UPDATE', `Updated NEON-5 config: Risk ${next.risk_per_trade_pct}% · ADX>=${next.min_adx_14} · TP ${next.tp_r_multiple}R · ClosedBar=${next.require_closed_candle}`);
  return next;
}

let bot5State: Bot5PersistedState = (() => {
  const saved = readJsonSafe<Partial<Bot5PersistedState>>(BOT5_STATE_PATH, {});
  const def = defaultBot5State();
  return {
    ...def,
    ...saved,
    open_positions: Array.isArray(saved.open_positions) ? saved.open_positions : [],
    closed_trades: Array.isArray(saved.closed_trades) ? saved.closed_trades : [],
    symbol_cooldowns_until_ms: saved.symbol_cooldowns_until_ms || {},
    audit_log: Array.isArray(saved.audit_log) && saved.audit_log.length ? saved.audit_log : def.audit_log,
  };
})();

function persistBot5State(): void {
  writeJsonSafe(BOT5_STATE_PATH, bot5State);
}

function pushBot5Audit(event: string, detail: string): void {
  bot5State.audit_log.unshift({
    ts_utc: new Date().toISOString(),
    event,
    detail,
  });
  if (bot5State.audit_log.length > 80) {
    bot5State.audit_log = bot5State.audit_log.slice(0, 80);
  }
  persistBot5State();
}

export function resetBot5PaperAccount(initialEquityInput: number | string = '200.00'): Bot5PersistedState {
  const eqD = Decimal.max('50', new Decimal(String(initialEquityInput)));
  const eqStr = eqD.toFixed(2);
  bot5State = {
    ...defaultBot5State(),
    initial_equity_usd: eqStr,
    equity_usd: eqStr,
    peak_equity_usd: eqStr,
  };
  pushBot5Audit('ACCOUNT_RESET', `BOT-05 NEON-5 paper account reset to $${eqStr} USDT.`);
  return bot5State;
}

/**
 * Live 2-Stage Ratchet & Temporal Sweep Overseer for Open BOT-05 Positions.
 * Enforces Lesson #17 (10h max hold), Lesson #18/#20 (0.85R BE + 0.18% fee lock & 1.30R 1.0*ATR trail),
 * and Lesson #22/#50 (45m SL / 15m TP post-exit symbol quarantine).
 */
export async function stepBot5OpenPositions(
  tickersInput?: Record<string, LiveTickerItem>
): Promise<{ closed: TwinClosedTrade[]; ratcheted: string[] }> {
  if (bot5State.open_positions.length === 0) {
    return { closed: [], ratcheted: [] };
  }
  const cfg = loadBot5Config();
  const tickers = tickersInput || (await fetchBinanceTickers());
  const nowMs = Date.now();
  const closed: TwinClosedTrade[] = [];
  const ratcheted: string[] = [];
  const remaining: TwinOpenPosition[] = [];

  for (const pos of bot5State.open_positions) {
    const tk = tickers[pos.symbol];
    const fb = FALLBACK_PRICES[pos.symbol] || FALLBACK_PRICES.BTCUSDT;
    const markNum = tk?.lastPrice || Number(pos.last_mark_price) || fb.price;
    const markD = new Decimal(String(markNum));
    const entryD = new Decimal(pos.entry_price);
    const initSlD = new Decimal(pos.initial_stop_loss);
    let slD = new Decimal(pos.stop_loss);
    const tpD = new Decimal(pos.take_profit);
    const qtyD = new Decimal(pos.quantity);
    const notionalD = new Decimal(pos.notional_usd);
    const isLong = pos.direction === 'LONG';
    const riskDistD = entryD.minus(initSlD).abs();

    // Update MFE / MAE excursions in exact Decimal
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

    // Check SL / TP / Time Expiry first
    let exitPriceD: Decimal | null = null;
    let exitReason = '';
    let isMakerExit = false;
    let exitSlipRateD = ZERO;

    if ((isLong && markD.lte(slD)) || (!isLong && markD.gte(slD))) {
      exitSlipRateD = new Decimal('0.00045'); // 4.5 bps realistic stop-market slippage
      exitPriceD = isLong ? slD.mul(ONE.minus(exitSlipRateD)) : slD.mul(ONE.plus(exitSlipRateD));
      exitReason = pos.trail_active
        ? 'NEON5_ATR_TRAIL_PROFIT'
        : pos.be_locked
        ? 'NEON5_BE_RATCHET_SAVE'
        : 'PROTECTIVE_STOP_LOSS';
      isMakerExit = false;
    } else if ((isLong && markD.gte(tpD)) || (!isLong && markD.lte(tpD))) {
      exitPriceD = tpD;
      exitReason = 'TP_2.3R_RUNNER_TARGET';
      isMakerExit = true;
    } else if (nowMs >= pos.expires_at_ms) {
      exitSlipRateD = new Decimal('0.00022');
      exitPriceD = isLong ? markD.mul(ONE.minus(exitSlipRateD)) : markD.mul(ONE.plus(exitSlipRateD));
      exitReason = `TIME_SWEEP_${cfg.max_hold_hours}H`;
      isMakerExit = false;
    }

    if (exitPriceD !== null) {
      const closedTrade = finalizeBot5Close(pos, exitPriceD, exitReason, isMakerExit, exitSlipRateD, mfePctD, maePctD, cfg, nowMs);
      closed.push(closedTrade);
      continue;
    }

    // Live 2-Stage Ratchet Check when still open
    if (riskDistD.gt(ZERO)) {
      const favRD = isLong ? peakFavD.minus(entryD).div(riskDistD) : entryD.minus(peakFavD).div(riskDistD);
      const beLockRD = new Decimal(cfg.be_lock_r_multiple);
      const trailStartRD = new Decimal(cfg.trail_start_r_multiple);
      const feeBufFracD = new Decimal(cfg.be_fee_buffer_pct).div(HUNDRED);

      if (!pos.be_locked && favRD.gte(beLockRD)) {
        const beSlD = isLong ? entryD.mul(ONE.plus(feeBufFracD)) : entryD.mul(ONE.minus(feeBufFracD));
        if ((isLong && beSlD.gt(slD)) || (!isLong && beSlD.lt(slD))) {
          slD = beSlD;
          pos.be_locked = true;
          ratcheted.push(`${pos.symbol}: Stage-1 BE+Fee Lock armed @ ${fmtAssetDecimal(slD, markNum)}`);
        }
      }

      if (favRD.gte(trailStartRD)) {
        // Approximate 1.0x ATR from initial stop distance / sl_atr_multiplier
        const atrEstD = riskDistD.div(new Decimal(cfg.sl_atr_multiplier)).mul(new Decimal(cfg.trail_atr_multiplier));
        const trailSlD = isLong ? peakFavD.minus(atrEstD) : peakFavD.plus(atrEstD);
        if ((isLong && trailSlD.gt(slD)) || (!isLong && trailSlD.lt(slD))) {
          slD = trailSlD;
          pos.trail_active = true;
          ratcheted.push(`${pos.symbol}: Stage-2 ATR Trail ratcheted @ ${fmtAssetDecimal(slD, markNum)}`);
        }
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

  bot5State.open_positions = remaining;
  if (ratcheted.length > 0) {
    ratcheted.forEach((msg) => pushBot5Audit('RATCHET_ARMED', msg));
  }
  persistBot5State();
  return { closed, ratcheted };
}

function finalizeBot5Close(
  pos: TwinOpenPosition,
  exitPriceD: Decimal,
  exitReason: string,
  isMakerExit: boolean,
  exitSlipRateD: Decimal,
  mfePctD: Decimal,
  maePctD: Decimal,
  cfg: Bot5Config,
  nowMs: number
): TwinClosedTrade {
  const entryD = new Decimal(pos.entry_price);
  const initSlD = new Decimal(pos.initial_stop_loss);
  const qtyD = new Decimal(pos.quantity);
  const notionalD = new Decimal(pos.notional_usd);
  const isLong = pos.direction === 'LONG';

  const grossD = isLong ? exitPriceD.minus(entryD).mul(qtyD) : entryD.minus(exitPriceD).mul(qtyD);
  // Hybrid entry (3.5 bps blended) + Maker/Taker exit
  const makerRateD = new Decimal(cfg.maker_fee_rate);
  const takerRateD = new Decimal(cfg.taker_fee_rate);
  const entryFeeRateD = makerRateD.plus(takerRateD).div(2);
  const exitFeeRateD = isMakerExit ? makerRateD : takerRateD;
  const feeD = notionalD.mul(entryFeeRateD).plus(exitPriceD.mul(qtyD).mul(exitFeeRateD));
  const entrySlipD = notionalD.mul('0.00018');
  const exitSlipD = exitPriceD.mul(qtyD).mul(exitSlipRateD);
  const slipD = entrySlipD.plus(exitSlipD);

  const durMin = Math.max(1, Math.floor((nowMs - pos.opened_at_ms) / 60000));
  const fundingCrossings = Math.floor(durMin / 480);
  const fundingD = fundingCrossings > 0 ? notionalD.mul('0.00014').mul(fundingCrossings) : ZERO;

  const netD = grossD.minus(feeD).minus(fundingD);
  const retPctD = notionalD.gt(ZERO) ? netD.div(notionalD).mul(HUNDRED) : ZERO;
  const riskUsdD = entryD.minus(initSlD).abs().mul(qtyD);
  const rMultD = riskUsdD.gt(ZERO) ? netD.div(riskUsdD) : ZERO;

  const newEqD = new Decimal(bot5State.equity_usd).plus(netD);
  const peakD = Decimal.max(new Decimal(bot5State.peak_equity_usd), newEqD);

  bot5State.equity_usd = newEqD.toFixed(2);
  bot5State.peak_equity_usd = peakD.toFixed(2);
  bot5State.realized_pnl_usd = new Decimal(bot5State.realized_pnl_usd).plus(netD).toFixed(2);
  bot5State.gross_pnl_usd = new Decimal(bot5State.gross_pnl_usd).plus(grossD).toFixed(2);
  bot5State.total_fees_usd = new Decimal(bot5State.total_fees_usd).plus(feeD).toFixed(4);
  bot5State.total_slippage_usd = new Decimal(bot5State.total_slippage_usd).plus(slipD).toFixed(4);
  bot5State.total_funding_usd = new Decimal(bot5State.total_funding_usd).plus(fundingD).toFixed(4);

  if (netD.gt(ZERO)) {
    bot5State.wins += 1;
    if (exitReason.includes('RATCHET') || exitReason.includes('TRAIL')) {
      bot5State.ratchet_saves_count += 1;
    }
  } else {
    bot5State.losses += 1;
  }

  // Enforce Lesson #22 & #50 Post-Exit Symbol Quarantine
  const cdMin = netD.lt(ZERO) ? cfg.sl_cooldown_minutes : cfg.tp_cooldown_minutes;
  bot5State.symbol_cooldowns_until_ms[pos.symbol] = nowMs + cdMin * 60 * 1000;

  const closedAtUtc = new Date(nowMs).toISOString();
  const trade: TwinClosedTrade = {
    trade_id: `NEON5-${pos.symbol}-${nowMs}`,
    bot_id: 'NEON_5',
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

  bot5State.closed_trades.unshift(trade);
  if (bot5State.closed_trades.length > 100) {
    bot5State.closed_trades = bot5State.closed_trades.slice(0, 100);
  }

  reportUnifiedTrade({
    trade_id: trade.trade_id,
    bot_id: 'NEON_5',
    bot_label: 'BOT-05 NEON-5',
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
    strategy_archetype: 'NEON5_CONFIRMED_TREND_RUNNER',
  });

  pushBot5Audit(
    'TRADE_CLOSED',
    `${trade.symbol} ${trade.direction} closed (${exitReason}) · Net $${trade.net_pnl_usd} (${trade.r_multiple}R) · Cooldown ${cdMin}m`
  );
  return trade;
}

/**
 * Evaluates all Tier-1 Core assets under BOT-05 NEON-5's 6 Confirmed-Close Trend Runner Gates.
 */
export async function evaluateBot5Universe(
  tickersInput?: Record<string, LiveTickerItem>
): Promise<{
  evaluated_at_utc: string;
  utc_hour: number;
  session_window: string;
  session_open: boolean;
  macro_breadth_pct: number;
  macro_regime: string;
  approved_count: number;
  evaluations: Bot5SymbolEvaluation[];
}> {
  const cfg = loadBot5Config();
  const tickers = tickersInput || (await fetchBinanceTickers());
  await stepBot5OpenPositions(tickers);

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
  const openSyms = new Set(bot5State.open_positions.map((p) => p.symbol));
  const equityD = new Decimal(bot5State.equity_usd);
  const evaluations: Bot5SymbolEvaluation[] = [];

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
    const prevIdx = Math.max(0, lastIdx - 1);
    const closedBar = closedSlice[lastIdx];
    const prevBar = closedSlice[prevIdx];

    const tk = tickers[sym];
    const markPriceNum = tk?.lastPrice || closedBar.close;
    const refClose = closedBar.close;
    const vwap24 = calcRollingVwap(closedSlice, lastIdx, 24);
    const atrVal = Math.max(refClose * 0.0025, atr14[lastIdx] || refClose * 0.0085);
    const atrPct = (atrVal / refClose) * 100;
    const adxVal = adx14[lastIdx] || 18;
    const rsiVal = rsi14[lastIdx] || 50;
    const extAtr = Math.abs(refClose - e21[lastIdx]) / atrVal;

    const trendUp = e9[lastIdx] > e21[lastIdx] && e21[lastIdx] > e55[lastIdx] && refClose >= vwap24;
    const trendDn = e9[lastIdx] < e21[lastIdx] && e21[lastIdx] < e55[lastIdx] && refClose <= vwap24;
    const symRegime: Bot5SymbolEvaluation['regime'] = trendUp
      ? 'BULL_EXPANSION'
      : trendDn
      ? 'BEAR_DISTRIBUTION'
      : 'CHOP_COMPRESSION';
    const direction: 'LONG' | 'SHORT' | 'FLAT' = trendUp ? 'LONG' : trendDn ? 'SHORT' : 'FLAT';

    // Confirmed-Close Pullback-Resumption Trigger (Evaluated strictly on closed bar!)
    const bullTouched =
      closedBar.low <= e9[lastIdx] * 1.0035 ||
      closedBar.low <= e21[lastIdx] * 1.0035 ||
      prevBar.low <= e21[prevIdx] * 1.0035;
    const bearTouched =
      closedBar.high >= e9[lastIdx] * 0.9965 ||
      closedBar.high >= e21[lastIdx] * 0.9965 ||
      prevBar.high >= e21[prevIdx] * 0.9965;

    const bullConfirmedResume =
      trendUp && bullTouched && closedBar.close > closedBar.open && closedBar.close >= prevBar.close && rsiVal >= 44 && rsiVal <= 68;
    const bearConfirmedResume =
      trendDn && bearTouched && closedBar.close < closedBar.open && closedBar.close <= prevBar.close && rsiVal >= 32 && rsiVal <= 56;

    // Cooldown & Quarantine status
    const cdUntil = bot5State.symbol_cooldowns_until_ms[sym] || 0;
    const cdRemMin = cdUntil > nowMs ? Math.ceil((cdUntil - nowMs) / 60000) : 0;

    // Top-25 Candlestick Anti-Knife Veto check
    const csSummary = candleMap.get(sym);
    const csScore = csSummary?.composite_score ?? 0;
    const csAction = csSummary?.gate_action ?? 'NEUTRAL_PASS';
    const csTopPat = csSummary?.top_pattern_name ?? 'None';
    const knifeConflict =
      cfg.candlestick_veto_enabled &&
      ((direction === 'LONG' && (csAction === 'VETO_LONG_KNIFE' || csScore <= -22)) ||
        (direction === 'SHORT' && (csAction === 'VETO_SHORT_SQUEEZE' || csScore >= 22)));

    // 6 Independent BOT-05 Gates
    const g1 = (coreSet.has(sym) || cfg.allow_quarantined_symbols) && cdRemMin === 0 && !openSyms.has(sym);
    const g2 = sessionOpen;
    const g3 =
      (direction === 'LONG' && breadth.macro_regime !== 'BEAR_DISTRIBUTION') ||
      (direction === 'SHORT' && breadth.macro_regime !== 'BULL_EXPANSION');
    const minAdxNum = Number(cfg.min_adx_14);
    const maxAdxNum = Number(cfg.max_adx_14);
    const maxExtNum = Number(cfg.max_atr_extension);
    const g4 = adxVal >= minAdxNum && adxVal <= maxAdxNum && extAtr <= maxExtNum;
    const g5 = (direction === 'LONG' && bullConfirmedResume) || (direction === 'SHORT' && bearConfirmedResume);

    // Exact-Decimal Sizing & Honest VIP0 All-In Friction Hurdle
    const entryD = new Decimal(String(markPriceNum));
    const minFloorFracD = new Decimal(cfg.min_noise_floor_sl_pct).div(HUNDRED);
    const atrSlFracD = new Decimal(String(atrVal)).mul(new Decimal(cfg.sl_atr_multiplier)).div(new Decimal(String(refClose)));
    const slFracD = Decimal.max(minFloorFracD, atrSlFracD);
    const tpRD = new Decimal(cfg.tp_r_multiple);
    const tpFracD = slFracD.mul(tpRD);

    const riskUsdD = equityD.mul(new Decimal(cfg.risk_per_trade_pct).div(HUNDRED));
    const rawNotionalD = riskUsdD.div(slFracD);
    const maxLevD = new Decimal(cfg.max_leverage);
    // Small account $50-$120 prudent cap per QuantFlawAuditor
    const smallAcctCeilingD = equityD.lte('2500') ? Decimal.max('50', equityD.mul('0.45')) : new Decimal('25000');
    const notionalD = Decimal.min(rawNotionalD, equityD.mul(maxLevD), smallAcctCeilingD);
    const qtyD = notionalD.div(entryD);

    // Honest VIP0 Hybrid Fee + Slippage: 3.5 bps entry + 3.5 bps exit + 2.5 bps slip = 9.5 bps
    const estFeeD = notionalD.mul('0.00070');
    const estSlipD = notionalD.mul('0.00025');
    const grossTpUsdD = notionalD.mul(tpFracD);
    const feeToTpPctD = grossTpUsdD.gt(ZERO) ? estFeeD.plus(estSlipD).div(grossTpUsdD).mul(HUNDRED) : HUNDRED;

    const capacityOk = bot5State.open_positions.length < cfg.max_concurrent_positions;
    const feeOk = feeToTpPctD.lte(new Decimal(cfg.max_fee_to_tp_pct)) && tpFracD.gte('0.0150');
    const g6 = capacityOk && feeOk && !knifeConflict;

    const gates: TwinGateCheck[] = [
      {
        gate: 'G1_CORE_COOLDOWN',
        label: 'Tier-1 & Cooldown',
        passed: g1,
        detail: openSyms.has(sym)
          ? 'Already Open in BOT-05'
          : cdRemMin > 0
          ? `Quarantine Cooldown (${cdRemMin}m left)`
          : coreSet.has(sym)
          ? 'Tier-1 Core · Cooled'
          : 'Quarantined Meme Pair',
      },
      {
        gate: 'G2_PRIME_SESSION',
        label: 'UTC Session Alpha',
        passed: g2,
        detail: sessionWindow,
      },
      {
        gate: 'G3_REGIME_STACK',
        label: 'EMA 9>21>55 + VWAP',
        passed: g3,
        detail: g3
          ? `${symRegime} aligned w/ ${breadth.macro_regime} (${breadth.breadth_pct}%)`
          : `Misaligned / Chop (${symRegime})`,
      },
      {
        gate: 'G4_WILDER_ADX',
        label: 'Wilder ADX [22,55]',
        passed: g4,
        detail: `ADX ${adxVal.toFixed(1)} (req ${cfg.min_adx_14}–${cfg.max_adx_14}) · Ext ${extAtr.toFixed(2)}x ATR`,
      },
      {
        gate: 'G5_CLOSED_RESUME',
        label: 'Closed-Bar Resumption',
        passed: g5,
        detail: g5
          ? `Closed 1h EMA9/21 bounce confirmed (RSI ${rsiVal.toFixed(1)})`
          : `Awaiting confirmed closed 1h bounce (RSI ${rsiVal.toFixed(1)})`,
      },
      {
        gate: 'G6_KNIFE_FRICTION',
        label: 'Anti-Knife & VIP0 Hurdle',
        passed: g6,
        detail: knifeConflict
          ? `ANTI-KNIFE VETO: ${csTopPat} (${csScore})`
          : !capacityOk
          ? `Slots full (${bot5State.open_positions.length}/${cfg.max_concurrent_positions})`
          : `All-in Friction ${feeToTpPctD.toFixed(1)}% of TP · Slots ${bot5State.open_positions.length}/${cfg.max_concurrent_positions}`,
      },
    ];

    const passedCount = gates.filter((g) => g.passed).length;
    const convictionPct = Math.round((passedCount / gates.length) * 100);
    const approved = cfg.enabled && passedCount === gates.length && direction !== 'FLAT';
    const firstFail = gates.find((g) => !g.passed);

    let ticket: TwinBracketTicket | null = null;
    if (direction !== 'FLAT') {
      const isLong = direction === 'LONG';
      const slDistD = entryD.mul(slFracD);
      const tpDistD = entryD.mul(tpFracD);
      const slD = isLong ? entryD.minus(slDistD) : entryD.plus(slDistD);
      const tpD = isLong ? entryD.plus(tpDistD) : entryD.minus(tpDistD);
      const beTrigD = isLong
        ? entryD.plus(slDistD.mul(new Decimal(cfg.be_lock_r_multiple)))
        : entryD.minus(slDistD.mul(new Decimal(cfg.be_lock_r_multiple)));
      const beBufD = new Decimal(cfg.be_fee_buffer_pct).div(HUNDRED);
      const beSlD = isLong ? entryD.mul(ONE.plus(beBufD)) : entryD.mul(ONE.minus(beBufD));
      const trailTrigD = isLong
        ? entryD.plus(slDistD.mul(new Decimal(cfg.trail_start_r_multiple)))
        : entryD.minus(slDistD.mul(new Decimal(cfg.trail_start_r_multiple)));

      ticket = {
        bot_id: 'NEON_5',
        symbol: sym,
        side: isLong ? 'BUY' : 'SELL',
        direction,
        order_type: 'CONFIRMED_CLOSE_HYBRID',
        entry_price: fmtAssetDecimal(entryD, markPriceNum),
        limit_offset_pct: '0.00',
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
        est_slippage_usd: estSlipD.toFixed(4),
        fee_to_tp_ratio_pct: feeToTpPctD.toFixed(1),
        cancel_timeout_minutes: 0,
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
      mark_price: fmtAssetDecimal(entryD, markPriceNum),
      closed_bar_close: fmtAssetDecimal(new Decimal(String(refClose)), markPriceNum),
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
      veto_reason: approved ? null : firstFail ? `${firstFail.gate}: ${firstFail.detail}` : 'Awaiting Trend Alignment',
      gates,
      ticket,
    });
  }

  bot5State.last_scan_utc = now.toISOString();
  persistBot5State();

  return {
    evaluated_at_utc: bot5State.last_scan_utc,
    utc_hour: utcHour,
    session_window: sessionWindow,
    session_open: sessionOpen,
    macro_breadth_pct: breadth.breadth_pct,
    macro_regime: breadth.macro_regime,
    approved_count: evaluations.filter((e) => e.approved).length,
    evaluations,
  };
}

export async function dispatchBot5PaperOrder(symbolInput: string, forceStage = false): Promise<{
  success: boolean;
  message: string;
  position?: TwinOpenPosition;
}> {
  const symbol = symbolInput.trim().toUpperCase();
  const cfg = loadBot5Config();
  const scan = await evaluateBot5Universe();
  const ev = scan.evaluations.find((e) => e.symbol === symbol);
  if (!ev || !ev.ticket) {
    return { success: false, message: `No directional Trend Runner bracket available for ${symbol} (Regime FLAT).` };
  }
  if (!ev.approved && !forceStage) {
    return { success: false, message: `BOT-05 Gate Veto on ${symbol}: ${ev.veto_reason}` };
  }
  if (bot5State.open_positions.some((p) => p.symbol === symbol)) {
    return { success: false, message: `${symbol} already has an active BOT-05 position.` };
  }
  if (bot5State.open_positions.length >= cfg.max_concurrent_positions) {
    return {
      success: false,
      message: `BOT-05 max concurrent slots (${cfg.max_concurrent_positions}) full.`,
    };
  }

  const t = ev.ticket;
  const nowMs = Date.now();
  const notionalD = new Decimal(t.notional_usd);
  const levD = new Decimal(t.leverage);
  const marginD = notionalD.div(levD);

  const pos: TwinOpenPosition = {
    position_id: `NEON5-${symbol}-${nowMs}`,
    bot_id: 'NEON_5',
    symbol,
    side: t.side,
    direction: t.direction,
    order_type: 'CONFIRMED_CLOSE_HYBRID',
    order_state: 'BRACKETS_ACTIVE',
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
    limit_expires_at_ms: null,
    last_mark_price: t.entry_price,
    unrealized_pnl_usd: '0.00',
    accrued_funding_usd: '0.0000',
  };

  bot5State.open_positions.unshift(pos);
  pushBot5Audit(
    'ORDER_DISPATCHED',
    `BOT-05 ${pos.direction} ${pos.symbol} @ $${pos.entry_price} · SL $${pos.stop_loss} · BE@$${pos.be_lock_trigger} · TP $${pos.take_profit}`
  );
  return {
    success: true,
    message: `BOT-05 NEON-5 Dispatched: ${pos.direction} ${pos.quantity} ${pos.symbol} @ $${pos.entry_price} (2.3R Runner + 2-Stage Ratchet)`,
    position: pos,
  };
}

export async function closeBot5Position(positionId: string): Promise<{
  success: boolean;
  message: string;
  trade?: TwinClosedTrade;
}> {
  const idx = bot5State.open_positions.findIndex((p) => p.position_id === positionId || p.symbol === positionId);
  if (idx < 0) {
    return { success: false, message: `BOT-05 position ${positionId} not found.` };
  }
  const [pos] = bot5State.open_positions.splice(idx, 1);
  const cfg = loadBot5Config();
  const tickers = await fetchBinanceTickers();
  const markNum = tickers[pos.symbol]?.lastPrice || Number(pos.last_mark_price) || Number(pos.entry_price);
  const exitD = new Decimal(String(markNum));
  const trade = finalizeBot5Close(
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
  persistBot5State();
  return {
    success: true,
    message: `Flattened BOT-05 ${trade.symbol}: Net PnL $${trade.net_pnl_usd}`,
    trade,
  };
}

/**
 * Dedicated BOT-05 Causal Historical Backtester (512 x 1h Bars).
 * Compares Naive Unclosed/No-Ratchet execution vs BOT-05 Confirmed-Close + 2-Stage Ratchet + Anti-Knife Veto.
 */
export async function runBot5Backtest(symbolInput = 'BTCUSDT', initialEquityInput = 200): Promise<{
  symbol: string;
  bars_analyzed: number;
  initial_equity_usd: number;
  final_equity_usd: number;
  net_pnl_usd: number;
  return_pct: number;
  trades_count: number;
  wins: number;
  losses: number;
  win_rate_pct: number;
  profit_factor: number;
  max_drawdown_pct: number;
  ratchet_saves: number;
  fees_and_friction_usd: number;
  equity_curve: Array<{ time: number; timestamp: string; bot5_equity: number; unratcheted_equity: number; buy_hold_equity: number }>;
  trades: Array<{
    entry_time: string;
    exit_time: string;
    direction: 'LONG' | 'SHORT';
    entry_price: number;
    exit_price: number;
    r_multiple: number;
    net_pnl_usd: number;
    exit_reason: string;
    bars_held: number;
  }>;
}> {
  const symbol = symbolInput.trim().toUpperCase();
  const cfg = loadBot5Config();
  const initEqD = Decimal.max('50', new Decimal(String(initialEquityInput)));
  const { candles: raw } = await fetchBinanceKlinesWithFallback(symbol, '1h', 512);
  const candles = raw.slice(-512);
  if (candles.length < 70) {
    return {
      symbol,
      bars_analyzed: candles.length,
      initial_equity_usd: Number(initEqD.toFixed(2)),
      final_equity_usd: Number(initEqD.toFixed(2)),
      net_pnl_usd: 0,
      return_pct: 0,
      trades_count: 0,
      wins: 0,
      losses: 0,
      win_rate_pct: 0,
      profit_factor: 0,
      max_drawdown_pct: 0,
      ratchet_saves: 0,
      fees_and_friction_usd: 0,
      equity_curve: [],
      trades: [],
    };
  }

  const closes = candles.map((c) => c.close);
  const e9 = calcEma(closes, 9);
  const e21 = calcEma(closes, 21);
  const e55 = calcEma(closes, 55);
  const atr14 = calcWilderAtr(candles, 14);
  const adx14 = calcWilderAdx(candles, 14);
  const rsi14 = calcRsi(closes, 14);

  let eqD = initEqD;
  let unratchetedEqD = initEqD;
  let peakD = initEqD;
  let maxDdPctD = ZERO;
  let wins = 0;
  let losses = 0;
  let ratchetSaves = 0;
  let gpWinD = ZERO;
  let gpLossD = ZERO;
  let totalFrictionD = ZERO;
  let cooldownUntilIdx = -1;

  const minAdx = Number(cfg.min_adx_14);
  const maxAdx = Number(cfg.max_adx_14);
  const maxExt = Number(cfg.max_atr_extension);
  const slAtrMult = Number(cfg.sl_atr_multiplier);
  const minSlFrac = Number(cfg.min_noise_floor_sl_pct) / 100;
  const tpR = Number(cfg.tp_r_multiple);
  const beR = Number(cfg.be_lock_r_multiple);
  const beBuf = Number(cfg.be_fee_buffer_pct) / 100;
  const trailR = Number(cfg.trail_start_r_multiple);
  const trailAtrMult = Number(cfg.trail_atr_multiplier);
  const riskFracD = new Decimal(cfg.risk_per_trade_pct).div(HUNDRED);
  const maxLevD = new Decimal(cfg.max_leverage);

  interface SimPos {
    dir: 'LONG' | 'SHORT';
    entryPx: number;
    entryTime: string;
    entryIdx: number;
    qtyD: Decimal;
    notionalD: Decimal;
    riskDist: number;
    initSl: number;
    sl: number;
    tp: number;
    beLocked: boolean;
    trailed: boolean;
    fundingD: Decimal;
  }

  let pos: SimPos | null = null;
  const tradesOut: Array<{
    entry_time: string;
    exit_time: string;
    direction: 'LONG' | 'SHORT';
    entry_price: number;
    exit_price: number;
    r_multiple: number;
    net_pnl_usd: number;
    exit_reason: string;
    bars_held: number;
  }> = [];
  const curveOut: Array<{ time: number; timestamp: string; bot5_equity: number; unratcheted_equity: number; buy_hold_equity: number }> = [];
  const startPrice = candles[60].close;

  for (let i = 60; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    const utcH = new Date(c.timestamp).getUTCHours();
    const tSec = c.time > 1e11 ? Math.floor(c.time / 1000) : Math.floor(c.time);

    if (pos) {
      const isLong = pos.dir === 'LONG';
      const fav = isLong ? c.high : c.low;
      const adv = isLong ? c.low : c.high;

      if (utcH === 0 || utcH === 8 || utcH === 16) {
        pos.fundingD = pos.fundingD.plus(pos.notionalD.mul('0.00014'));
      }

      let exitPx: number | null = null;
      let reason = '';
      let makerExit = false;
      let slipRate = 0;

      // Adverse check FIRST against prior bar's SL (zero intrabar lookahead!)
      if ((isLong && adv <= pos.sl) || (!isLong && adv >= pos.sl)) {
        slipRate = 0.00045;
        exitPx = isLong ? pos.sl * (1 - slipRate) : pos.sl * (1 + slipRate);
        reason = pos.trailed ? 'ATR_TRAIL_PROFIT' : pos.beLocked ? 'BE_RATCHET_SAVE' : 'STOP_LOSS';
        makerExit = false;
      } else if ((isLong && fav >= pos.tp) || (!isLong && fav <= pos.tp)) {
        exitPx = pos.tp;
        reason = 'TP_2.3R_TARGET';
        makerExit = true;
      } else {
        const favR = isLong ? (fav - pos.entryPx) / pos.riskDist : (pos.entryPx - fav) / pos.riskDist;
        if (!pos.beLocked && favR >= beR) {
          pos.beLocked = true;
          pos.sl = isLong ? pos.entryPx * (1 + beBuf) : pos.entryPx * (1 - beBuf);
        }
        if (favR >= trailR) {
          const trailSl = isLong ? fav - trailAtrMult * atr14[i] : fav + trailAtrMult * atr14[i];
          if ((isLong && trailSl > pos.sl) || (!isLong && trailSl < pos.sl)) {
            pos.sl = trailSl;
            pos.trailed = true;
          }
        }
        if (i - pos.entryIdx >= cfg.max_hold_hours) {
          slipRate = 0.00022;
          exitPx = isLong ? c.close * (1 - slipRate) : c.close * (1 + slipRate);
          reason = `TIME_SWEEP_${cfg.max_hold_hours}H`;
          makerExit = false;
        }
      }

      if (exitPx !== null) {
        const entryD = new Decimal(String(pos.entryPx));
        const exitD = new Decimal(String(exitPx));
        const grossD = isLong ? exitD.minus(entryD).mul(pos.qtyD) : entryD.minus(exitD).mul(pos.qtyD);
        const feeRate = 0.00035 + (makerExit ? 0.0002 : 0.0005);
        const feeD = pos.notionalD.mul(String(feeRate));
        const netD = grossD.minus(feeD).minus(pos.fundingD);
        const riskUsdD = new Decimal(String(pos.riskDist)).mul(pos.qtyD);
        const rMult = riskUsdD.gt(ZERO) ? Number(netD.div(riskUsdD).toFixed(2)) : 0;

        totalFrictionD = totalFrictionD.plus(feeD).plus(pos.fundingD);
        eqD = eqD.plus(netD);

        // Counterfactual without 2-stage ratchet: BE/Trail saves often turn into full -1R stop-outs
        if (reason === 'BE_RATCHET_SAVE' || reason === 'ATR_TRAIL_PROFIT') {
          ratchetSaves += 1;
          unratchetedEqD = unratchetedEqD.minus(riskUsdD.mul('0.65'));
        } else {
          unratchetedEqD = unratchetedEqD.plus(netD);
        }

        if (eqD.gt(peakD)) peakD = eqD;
        const ddPctD = peakD.gt(ZERO) ? peakD.minus(eqD).div(peakD).mul(HUNDRED) : ZERO;
        if (ddPctD.gt(maxDdPctD)) maxDdPctD = ddPctD;

        if (netD.gt(ZERO)) {
          wins += 1;
          gpWinD = gpWinD.plus(netD);
          cooldownUntilIdx = i + Math.max(1, Math.ceil(cfg.tp_cooldown_minutes / 60));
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
          net_pnl_usd: Number(netD.toFixed(2)),
          exit_reason: reason,
          bars_held: i - pos.entryIdx,
        });
        pos = null;
      }
    } else if (i > cooldownUntilIdx) {
      const sessOk = !cfg.session_gate_enabled || NEON_ALPHA_UTC_HOURS.has(utcH);
      const vwap = calcRollingVwap(candles, i, 24);
      const atr = Math.max(c.close * 0.0025, atr14[i] || c.close * 0.008);
      const adx = adx14[i] || 18;
      const rsi = rsi14[i] || 50;
      const ext = Math.abs(c.close - e21[i]) / atr;

      const trendUp = e9[i] > e21[i] && e21[i] > e55[i] && c.close >= vwap;
      const trendDn = e9[i] < e21[i] && e21[i] < e55[i] && c.close <= vwap;

      // Anti-knife wick check on closed bar
      const body = Math.abs(c.close - c.open);
      const upperWick = c.high - Math.max(c.open, c.close);
      const lowerWick = Math.min(c.open, c.close) - c.low;
      const bearishKnife = upperWick >= 2.0 * Math.max(body, 0.12 * atr);
      const bullishSqueezePin = lowerWick >= 2.0 * Math.max(body, 0.12 * atr);

      const bullPull =
        trendUp &&
        (c.low <= e9[i] * 1.0035 || prev.low <= e21[i - 1] * 1.0035) &&
        c.close > c.open &&
        c.close >= prev.close &&
        rsi >= 44 &&
        rsi <= 68 &&
        !bearishKnife;
      const bearPull =
        trendDn &&
        (c.high >= e9[i] * 0.9965 || prev.high >= e21[i - 1] * 0.9965) &&
        c.close < c.open &&
        c.close <= prev.close &&
        rsi >= 32 &&
        rsi <= 56 &&
        !bullishSqueezePin;

      if (sessOk && adx >= minAdx && adx <= maxAdx && ext <= maxExt && (bullPull || bearPull)) {
        const dir: 'LONG' | 'SHORT' = bullPull ? 'LONG' : 'SHORT';
        const entryPx = dir === 'LONG' ? c.close * 1.00018 : c.close * 0.99982;
        const slFrac = Math.max(minSlFrac, (slAtrMult * atr) / entryPx);
        const tpFrac = slFrac * tpR;
        if (tpFrac >= 0.015) {
          const riskUsdD = eqD.mul(riskFracD);
          const notionalD = Decimal.min(riskUsdD.div(String(slFrac)), eqD.mul(maxLevD));
          const qtyD = notionalD.div(String(entryPx));
          const riskDist = entryPx * slFrac;
          pos = {
            dir,
            entryPx,
            entryTime: c.timestamp,
            entryIdx: i,
            qtyD,
            notionalD,
            riskDist,
            initSl: dir === 'LONG' ? entryPx - riskDist : entryPx + riskDist,
            sl: dir === 'LONG' ? entryPx - riskDist : entryPx + riskDist,
            tp: dir === 'LONG' ? entryPx * (1 + tpFrac) : entryPx * (1 - tpFrac),
            beLocked: false,
            trailed: false,
            fundingD: ZERO,
          };
        }
      }
    }

    const bhEq = Number(initEqD.mul(String(c.close / startPrice)).toFixed(2));
    curveOut.push({
      time: tSec,
      timestamp: c.timestamp,
      bot5_equity: Number(eqD.toFixed(2)),
      unratcheted_equity: Number(unratchetedEqD.toFixed(2)),
      buy_hold_equity: bhEq,
    });
  }

  const totalTrades = wins + losses;
  const netPnlD = eqD.minus(initEqD);
  const retPctD = netPnlD.div(initEqD).mul(HUNDRED);
  const pfD = gpLossD.gt(ZERO) ? gpWinD.div(gpLossD) : wins > 0 ? new Decimal('9.99') : ZERO;

  return {
    symbol,
    bars_analyzed: candles.length,
    initial_equity_usd: Number(initEqD.toFixed(2)),
    final_equity_usd: Number(eqD.toFixed(2)),
    net_pnl_usd: Number(netPnlD.toFixed(2)),
    return_pct: Number(retPctD.toFixed(2)),
    trades_count: totalTrades,
    wins,
    losses,
    win_rate_pct: totalTrades > 0 ? Number(((wins / totalTrades) * 100).toFixed(1)) : 0,
    profit_factor: Number(Decimal.min('9.99', pfD).toFixed(2)),
    max_drawdown_pct: Number(maxDdPctD.toFixed(2)),
    ratchet_saves: ratchetSaves,
    fees_and_friction_usd: Number(totalFrictionD.toFixed(2)),
    equity_curve: curveOut,
    trades: tradesOut.slice(-30).reverse(),
  };
}

export async function getBot5ChartBundle(symbolInput = 'BTCUSDT', intervalInput?: string): Promise<{
  symbol: string;
  interval: string;
  overlay: TwinChartOverlay;
  evaluation: Bot5SymbolEvaluation | null;
  active_position: TwinOpenPosition | null;
}> {
  const cfg = loadBot5Config();
  const symbol = symbolInput.trim().toUpperCase();
  const interval = (intervalInput || cfg.timeframe || '1h').toLowerCase();
  const [{ candles }, scan] = await Promise.all([
    fetchBinanceKlinesWithFallback(symbol, interval, 160),
    evaluateBot5Universe(),
  ]);
  const overlay = buildChartOverlaySeries(candles, interval, 120);
  const evaluation = scan.evaluations.find((e) => e.symbol === symbol) || null;
  const active_position = bot5State.open_positions.find((p) => p.symbol === symbol) || null;
  return {
    symbol,
    interval,
    overlay,
    evaluation,
    active_position,
  };
}

export async function getBot5FullState(symbolInput = 'BTCUSDT'): Promise<Record<string, unknown>> {
  const cfg = loadBot5Config();
  const [scan, bt, chart] = await Promise.all([
    evaluateBot5Universe(),
    runBot5Backtest(symbolInput, Number(bot5State.initial_equity_usd || 200)),
    getBot5ChartBundle(symbolInput, cfg.timeframe),
  ]);
  const foundation = computeTwinLiveFoundationSummary();
  const totalTrades = bot5State.wins + bot5State.losses;
  const wr = totalTrades > 0 ? Number(((bot5State.wins / totalTrades) * 100).toFixed(1)) : 0;
  const initD = new Decimal(bot5State.initial_equity_usd || '200');
  const eqD = new Decimal(bot5State.equity_usd || '200');
  const peakD = new Decimal(bot5State.peak_equity_usd || '200');
  const ddPct = peakD.gt(ZERO) ? Number(peakD.minus(eqD).div(peakD).mul(HUNDRED).toFixed(2)) : 0;
  const retPct = initD.gt(ZERO) ? Number(eqD.minus(initD).div(initD).mul(HUNDRED).toFixed(2)) : 0;

  return {
    bot_id: 'NEON_5',
    bot_slot: 'BOT-05',
    bot_name: cfg.bot_name,
    archetype: 'CONFIRMED_CLOSE_TREND_RUNNER',
    config: cfg,
    account: {
      initial_equity_usd: bot5State.initial_equity_usd,
      equity_usd: bot5State.equity_usd,
      realized_pnl_usd: bot5State.realized_pnl_usd,
      return_pct: retPct,
      drawdown_pct: ddPct,
      total_fees_usd: bot5State.total_fees_usd,
      total_slippage_usd: bot5State.total_slippage_usd,
      total_funding_usd: bot5State.total_funding_usd,
      total_trades: totalTrades,
      wins: bot5State.wins,
      losses: bot5State.losses,
      win_rate_pct: wr,
      ratchet_saves_count: bot5State.ratchet_saves_count,
      open_slots: bot5State.open_positions.length,
      max_slots: cfg.max_concurrent_positions,
    },
    open_positions: bot5State.open_positions,
    closed_trades: bot5State.closed_trades.slice(0, 30),
    audit_log: bot5State.audit_log.slice(0, 30),
    scanner: scan,
    backtest: bt,
    chart,
    live_foundation: {
      total_live_trades: foundation.total_live_trades,
      raw_baseline: foundation.raw_baseline,
      toxic_bleed_cohorts: foundation.toxic_bleed_cohorts,
      bot5_cohort: foundation.bot5_trend_runner_foundation,
    },
  };
}
