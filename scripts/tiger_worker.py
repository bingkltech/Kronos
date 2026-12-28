"""
scripts/tiger_worker.py — Standalone Real-Time Forward Paper Trading Daemon for Strategy #3 (Stalking Tiger).

Continuously executes:
1. Zero-Ban Bulk REST 24hr Ticker Sieve (Top 150 scanned -> Top 5 Hot Prey isolated every 30s).
2. Dynamic Rate Limit Watchdog (inspects x-mbx-used-weight-1m on every call).
3. Live Microstructure Orderflow Tracking & Trapped Liquidity Climax Trigger.
4. Signal TTL (90s cancel) & The 8-12-15 Minute Temporal Expiry Decay Ladder.
5. Autonomous Real-Time Learning & TCA Distillation (persisting to data/tiger_trades.db and data/tiger_distilled_rules.json).
6. Strict AGENTS.md Invariant 1 (Zero Float Financial Math with Decimal).
"""

import argparse
import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
import logging
import os
import sys
import time
from typing import Any, Dict, List, Optional, Tuple
import urllib.request
import urllib.error

# Add repository root to path
PROJECT_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, PROJECT_ROOT)

from src.quant.tiger_config import TigerMasterConfig, DEFAULT_TIGER_CONFIG
from src.quant.tiger_scanner import (
    BinanceRateLimitWatchdog,
    TigerUniverseScanner,
    PreyCandidate,
)
from src.quant.tiger_orderflow import (
    SymbolOrderflowTracker,
    AggTradeEvent,
    DepthSnapshot,
    AbsorptionSignal,
)
from src.quant.tiger_v3_sweep import TigerV3SweepEvaluator, TigerV3Candidate
from src.quant.tiger_scalper import (
    TigerExecutionEngine,
    PendingTigerSignal,
    ActiveTigerPosition,
)
from src.quant.volume_profile import DailyVolumeProfileCache
from src.quant.tiger_learning import (
    TigerLearningEngine,
    TigerTradeForensics,
    classify_trade_autopsy
)
from src.quant.tiger_ws import TigerWebSocketManager
from src.quant.capital_recycler import (
    CapitalRecycler,
    RecyclerDecision,
    TradeHealthEvaluation
)
from src.quant.execution_realism import (
    DEFAULT_FRICTION_CONFIG,
    TickQuote,
    compute_dynamic_slippage_pct,
    evaluate_causal_breakout_entry,
    evaluate_pessimistic_bracket_exit,
    evaluate_market_flatten_exit,
    calculate_exact_trade_pnl,
)

# Configure structured console logging
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [TIGER-DAEMON] %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S"
)
logger = logging.getLogger("tiger_worker")

NOTIONAL_PER_TRADE = Decimal("100.00")  # $20 margin x 5x leverage
FEE_FRICTION_PCT = Decimal("0.0022")    # 0.22% roundtrip (0.08% VIP0 taker + 0.14% realistic micro-cap slippage)


def fetch_live_binance_tickers() -> Tuple[List[Dict[str, Any]], Dict[str, str]]:
    """Fetches bulk 24hr ticker data from Binance USD(S)-M Futures public REST API (40 weight)."""
    url = "https://fapi.binance.com/fapi/v1/ticker/24hr"
    req = urllib.request.Request(url, headers={"User-Agent": "Kronos-TigerScalper/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=10) as response:
            headers = dict(response.info())
            raw_data = response.read().decode("utf-8")
            return json.loads(raw_data), headers
    except Exception as e:
        logger.error(f"[NETWORK ERROR] Failed to fetch bulk tickers: {e}")
        raise


_KLINE_CACHE: Dict[str, Tuple[float, List[List[Any]]]] = {}
_KLINE_15M_CACHE: Dict[str, Tuple[float, List[List[Any]]]] = {}


def fetch_symbol_15m_klines(symbol: str, limit: int = 220, max_age_seconds: float = 90.0) -> List[List[Any]]:
    """Fetches confirmed 15m klines (with taker_buy_volume k[9]) via shared fleet cache."""
    now = time.time()
    if symbol in _KLINE_15M_CACHE:
        cached_ts, cached_data = _KLINE_15M_CACHE[symbol]
        if (now - cached_ts) < max_age_seconds and len(cached_data) >= limit:
            return cached_data
    try:
        from src.quant.shared_market_cache import get_shared_klines
        data = get_shared_klines(symbol, interval="15m", limit=limit, ttl_seconds=int(max_age_seconds), timeout=8)
        if data:
            _KLINE_15M_CACHE[symbol] = (now, data)
            return data
        return _KLINE_15M_CACHE[symbol][1] if symbol in _KLINE_15M_CACHE else []
    except Exception as e:
        logger.warning(f"[15M KLINES ERROR] Failed to fetch 15m klines for {symbol}: {e}")
        return _KLINE_15M_CACHE[symbol][1] if symbol in _KLINE_15M_CACHE else []


def _record_unified_ledger_trade(
    trade_id: str,
    symbol: str,
    side: str,
    entry_price: Decimal,
    exit_price: Decimal,
    notional_usd: Decimal,
    net_pnl_usd: Decimal,
    net_pnl_pct: Decimal,
    is_win: bool,
    exit_reason: str,
    created_at_utc: str,
    closed_at_utc: str,
    is_paper: bool,
) -> None:
    """Emit closed BOT-02 TIGER V3 trades to unified_trades_ledger.jsonl for Swarm Deck & APHA visibility."""
    try:
        jsonl_path = os.path.join(PROJECT_ROOT, "data", "unified_trades_ledger.jsonl")
        rec = {
            "trade_id": trade_id,
            "bot_id": "STALKING_TIGER",
            "strategy": "BOT-02 TIGER V3",
            "symbol": symbol,
            "side": side,
            "mode": "PAPER" if is_paper else "LIVE",
            "entry_price": str(entry_price),
            "exit_price": str(exit_price),
            "notional_usd": str(notional_usd),
            "net_pnl_usd": str(net_pnl_usd.quantize(Decimal("0.01"))),
            "net_pnl_pct": str((net_pnl_pct * Decimal("100")).quantize(Decimal("0.01"))),
            "is_win": bool(is_win),
            "exit_reason": exit_reason,
            "opened_at_utc": created_at_utc,
            "closed_at_utc": closed_at_utc,
        }
        with open(jsonl_path, "a", encoding="utf-8") as uf:
            uf.write(json.dumps(rec) + "\n")
    except Exception as e:
        logger.debug(f"[UNIFIED LEDGER NOTICE] {e}")


def fetch_symbol_recent_klines(symbol: str, limit: int = 30, max_age_seconds: float = 25.0) -> List[List[Any]]:
    """Fetches the last N 1m klines with proactive caching to conserve Binance weight."""
    now = time.time()
    if symbol in _KLINE_CACHE:
        cached_ts, cached_data = _KLINE_CACHE[symbol]
        if (now - cached_ts) < max_age_seconds and len(cached_data) >= limit:
            return cached_data

    try:
        from src.quant.shared_market_cache import get_shared_klines
        data = get_shared_klines(symbol, interval="1m", limit=limit, ttl_seconds=int(max_age_seconds), timeout=5)
        if data:
            _KLINE_CACHE[symbol] = (now, data)
            return data
        return _KLINE_CACHE[symbol][1] if symbol in _KLINE_CACHE else []
    except Exception as e:
        logger.warning(f"[KLINES ERROR] Failed to fetch 1m klines for {symbol}: {e}")
        if symbol in _KLINE_CACHE:
            return _KLINE_CACHE[symbol][1]
        return []


def fetch_symbol_open_interest(symbol: str) -> Optional[Tuple[Decimal, int, Dict[str, str]]]:
    """Fetches Open Interest from Binance USD(S)-M Futures REST API (1 weight)."""
    url = f"https://fapi.binance.com/fapi/v1/openInterest?symbol={symbol}"
    req = urllib.request.Request(url, headers={"User-Agent": "Kronos-TigerScalper/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=3) as response:
            headers = dict(response.info())
            raw_data = response.read().decode("utf-8")
            data = json.loads(raw_data)
            oi_val = Decimal(str(data["openInterest"]))
            ts_ms = int(data.get("time", int(time.time() * 1000)))
            return oi_val, ts_ms, headers
    except Exception as e:
        logger.warning(f"[OI ERROR] Failed to fetch open interest for {symbol}: {e}")
        return None


def run_aws_hygiene_check():
    """Flushes memory buffers, calls Python gc, runs Anti-Bloat detector, and truncates bloated log files."""
    try:
        import gc
        gc.collect()

        # Tick 24/7 Anti-Bloat Engine
        try:
            from src.quant.anti_bloat import get_anti_bloat_engine
            get_anti_bloat_engine().tick()
        except Exception:
            pass

        # Check tiger_live.log size and truncate if > 4MB
        log_path = os.path.join(PROJECT_ROOT, "logs", "tiger_live.log")
        if os.path.exists(log_path):
            size_mb = os.path.getsize(log_path) / (1024 * 1024)
            if size_mb > 4.0:
                with open(log_path, "r", encoding="utf-8", errors="ignore") as f:
                    lines = f.readlines()
                trimmed = lines[-2500:]
                with open(log_path, "w", encoding="utf-8") as f:
                    f.writelines(trimmed)
                logger.info(f"[AWS HYGIENE] Truncated bloated log ({size_mb:.1f} MB -> {len(trimmed)} lines kept).")
    except Exception as e:
        logger.debug(f"[AWS HYGIENE NOTICE] {e}")


def run_scan_once(cfg: TigerMasterConfig) -> None:
    """Execute a single live scan of Binance USD(S)-M Top 150 and print Hot Prey candidates."""
    logger.info("Initializing Live Tiger Sieve against Binance USD(S)-M public endpoint...")
    from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter
    from src.quant.alpha.experience_recorder import AlphaExperienceRecorder
    darwin_snapshot_router = DarwinFileSnapshotRouter("data/darwin_arena_state.json")
    alpha_recorder = AlphaExperienceRecorder(
        ledger_path=os.path.join(PROJECT_ROOT, "data", "alpha_experiences.jsonl"),
        darwin_daemon=darwin_snapshot_router,
    )
    scanner = TigerUniverseScanner(
        master_config=cfg,
        fetcher_func=fetch_live_binance_tickers,
        darwin_router=darwin_snapshot_router,
    )
    
    start_t = time.time()
    try:
        universe_150, top_5_prey = scanner.run_sieve()
    except Exception as e:
        logger.error(f"Live scan failed: {e}")
        return

    duration = time.time() - start_t
    used_weight = scanner.watchdog.last_used_weight_1m

    print("\n" + "=" * 90)
    print(f"  STALKING TIGER (STRATEGY #3) — LIVE BINANCE USD(S)-M UNIVERSE SCAN")
    print(f"  Scan Latency: {duration:.2f}s | Binance 1m Used Weight: {used_weight}/2400 ({(used_weight/2400)*100:.1f}%)")
    print(f"  Top 150 Qualified Universe: {len(universe_150)} symbols (Turnover >= ${cfg.sieve.min_24h_turnover_usd/1000000:.0f}M)")
    print("=" * 90)
    print(f" {'RANK':<5} | {'SYMBOL':<12} | {'LAST PRICE':<12} | {'24H CHG':<8} | {'24H TURNOVER':<16} | {'VOL SCORE':<10}")
    print("-" * 90)

    for cand in top_5_prey:
        chg_sign = "+" if cand.price_change_pct > Decimal("0") else ""
        turnover_str = f"${cand.turnover_24h_usd:,.0f}"
        print(f" #{cand.rank:<4} | {cand.symbol:<12} | {cand.last_price:<12} | {chg_sign}{cand.price_change_pct}% | {turnover_str:<16} | {cand.volatility_score:.4f}")

    print("=" * 90)
    print(f"[RADAR STATUS] Top {len(top_5_prey)} 'Hot Prey' isolated for Zero-Weight WebSocket sniper streams.")
    print(f"[RATE LIMIT STATUS] Safe headroom remaining: {2400 - used_weight} weight/min (Zero Ban Risk)\n")


def run_realtime_paper_trading(cfg: TigerMasterConfig, is_paper: bool = True, quota: Optional[int] = None) -> None:
    """
    Continuous real-time forward trading loop.
    Supports both FORWARD PAPER TRADING and REAL CAPITAL LIVE TRADING (Binance USD(S)-M Futures).
    Runs until interrupted or quota is reached, learning from live market flow and logging forensics.
    """
    mode_str = "PAPER TRADING" if is_paper else "REAL CAPITAL LIVE TRADING"
    print("\n" + "=" * 92)
    print(f"  STALKING TIGER (STRATEGY #3) — REAL-TIME LIVE {mode_str} ENGINE")
    print(f"  Environment: AWS / Local | Exchange: Binance USD(S)-M Futures")
    print(f"  Rate Budget: 2,400 weight/min | Sieve Scan Cadence: 30s | Sniper Slots: 5 Hot Prey")
    print(f"  Capital/Trade: $20 Margin x 5x Leverage ($100 Max Notional) | Friction: 0.22% Roundtrip (Fees+Slippage)")
    print(f"  Temporal Discipline: 90s Signal TTL | 30s Zero-MFE Abort | 8-12-15m Temporal Decay Ladder")
    if quota is not None:
        print(f"  Execution Target: {quota} Consecutive Trades Quota Cap")
    print(f"  Forensics Database: data/tiger_trades.db | Learning Rules: data/tiger_distilled_rules.json")
    print("=" * 92 + "\n")

    from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter
    from src.quant.alpha.experience_recorder import AlphaExperienceRecorder
    darwin_snapshot_router = DarwinFileSnapshotRouter("data/darwin_arena_state.json")
    alpha_recorder = AlphaExperienceRecorder(
        ledger_path=os.path.join(PROJECT_ROOT, "data", "alpha_experiences.jsonl"),
        darwin_daemon=darwin_snapshot_router,
    )
    scanner = TigerUniverseScanner(
        master_config=cfg,
        fetcher_func=fetch_live_binance_tickers,
        darwin_router=darwin_snapshot_router,
    )
    engine = TigerExecutionEngine(config=cfg)
    v3_evaluator = TigerV3SweepEvaluator(config=cfg.v3_sweep)
    learning = TigerLearningEngine()
    capital_recycler = CapitalRecycler()
    vp_cache = DailyVolumeProfileCache()
    ws_manager = TigerWebSocketManager(config=cfg)
    ws_manager.start()

    executor = None
    completed_live_trades = 0
    if not is_paper:
        from src.quant.binance_execution import BinanceAtomicExecutor
        executor = BinanceAtomicExecutor()
        acct = executor.get_live_account_summary(force_refresh=True)
        wallet = Decimal(str(acct.get("total_wallet_balance_usd", acct.get("total_wallet_balance", "0"))))
        avail = Decimal(str(acct.get("available_balance_usd", acct.get("available_balance", "0"))))
        print(f"  Binance Futures Live Account : CONNECTED (Wallet: ${wallet:.2f} USDT, Avail: ${avail:.2f} USDT)")
        if wallet <= Decimal("0"):
            logger.error("[TIGER LIVE ERROR] Total wallet balance is $0.00. Cannot execute live real money trades.")
            ws_manager.stop()
            return
        tiger_equity_usd = wallet
        tiger_peak_equity_usd = wallet
        tiger_intraday_start_usd = wallet
    else:
        tiger_equity_usd = Decimal("200.00")
        tiger_peak_equity_usd = tiger_equity_usd
        tiger_intraday_start_usd = tiger_equity_usd

    # Wire Real-Money Integrity Standard (v3) Sovereign Risk Engine sharing data/risk_ledger.db & data/risk_state.txt
    from dataclasses import replace as _dc_replace
    from risk_engine import (
        DEFAULT_CONFIG_PATH,
        DecisionStatus,
        OrderSide,
        OrderType,
        PortfolioState,
        PositionSnapshot,
        ProposedOrder,
        RiskConfig,
        RiskEngine,
        audit_lesson_alignment,
        build_market_snapshot_from_orderbook,
    )
    _t_rcfg = RiskConfig.from_file(DEFAULT_CONFIG_PATH)
    _t_updates: Dict[str, Any] = {}
    for _fn in ("control_file_path", "ledger_db_path", "audit_log_dir"):
        _val = getattr(_t_rcfg, _fn)
        if _val and not os.path.isabs(_val):
            _t_updates[_fn] = os.path.join(PROJECT_ROOT, _val)
    max_conc = int(os.getenv("KRONOS_MAX_CONCURRENT_POSITIONS", "9"))
    _t_updates["max_concurrent_positions"] = max_conc
    _t_updates["tier1_max_concurrent_positions"] = max(1, max_conc // 3)
    tiger_risk_cfg = _dc_replace(_t_rcfg, **_t_updates) if _t_updates else _t_rcfg
    _t_align = audit_lesson_alignment(tiger_risk_cfg, lessons_db_path=os.path.join(PROJECT_ROOT, "data", "lessons.db"))
    logger.info(
        f"[RISK-ENGINE] Tiger v3 Gatekeeper armed | Aligned={_t_align.is_aligned} "
        f"({_t_align.mapped_count}/{_t_align.total_lessons_in_db} lessons)"
    )
    tiger_risk_engine = RiskEngine(config=tiger_risk_cfg)
    # Preserve real live wallet equity loaded above (fixing V2 overwrite-to-$200 bug!)
    tiger_equity_day = datetime.datetime.now(datetime.timezone.utc).date()

    iteration = 0
    top_5_prey: List[PreyCandidate] = []
    last_hygiene_ts = time.time()
    last_oi_poll_ts = 0.0
    pos_last_tick_ts_ms: Dict[str, int] = {}
    pos_last_ratchet_bar_ms: Dict[str, int] = {}
    v3_last_evaluated_bar_ms: Dict[str, int] = {}
    symbol_adv_map: Dict[str, Decimal] = {}

    try:
        while True:
            iteration += 1
            loop_start = time.time()
            now_utc = datetime.datetime.now(datetime.timezone.utc)

            # 0. Autonomous System Hygiene Sweep (Every 6 Hours)
            if time.time() - last_hygiene_ts >= 21600:
                try:
                    from scripts.system_hygiene import run_system_hygiene_cycle
                    h_res = run_system_hygiene_cycle(quiet=True)
                    last_hygiene_ts = time.time()
                    logger.info(f"[AUTONOMOUS HYGIENE] Auto-cleanse complete: Reclaimed {h_res['reclaimed_mb']} MB across {h_res['total_files_cleaned']} artifacts.")
                except Exception as he:
                    logger.warning(f"[AUTONOMOUS HYGIENE FAILED] {he}")

            # 1. Dynamic Adaptation & Exclusion Registry (with Lesson #10 Deadlock Floor!)
            active_rules = learning.load_distilled_rules()
            quarantined_symbols = (set(active_rules.quarantined_symbols) if active_rules else set()) | capital_recycler.get_active_quarantined_symbols(now_utc)
            active_min_wick = active_rules.calibrated_min_wick_ratio if active_rules else cfg.orderflow.absorption_wick_min_ratio
            active_min_cvd_z = active_rules.calibrated_min_cvd_zscore if active_rules else cfg.orderflow.cvd_divergence_sigma
            raw_slow_tp = active_rules.calibrated_slow_tp_pct if active_rules else cfg.brackets.slow_vol_tp_price_pct
            raw_slow_sl = active_rules.calibrated_slow_sl_pct if active_rules else cfg.brackets.slow_vol_sl_price_pct
            # Algebraic Lesson #10 floor: never let stale distilled rules shrink brackets into OMS_NET_RR_BELOW_MIN_L10 deadlock!
            active_slow_sl = max(raw_slow_sl, cfg.v3_sweep.min_sl_pct)
            active_slow_tp = max(raw_slow_tp, active_slow_sl * Decimal("1.80"))

            # Exclude symbols that already have active positions, pending orders, cooldowns, or are quarantined
            engine.cleanup_expired_cooldowns(now_utc)
            active_pos_symbols = {p.symbol for p in engine.active_positions.values()}
            pending_sig_symbols = {s.symbol for s in engine.pending_signals.values()}
            cooldown_symbols = {sym for sym, cd in list(engine.symbol_cooldowns.items()) if now_utc < cd}
            excluded_from_hunting = active_pos_symbols | pending_sig_symbols | cooldown_symbols | quarantined_symbols

            # 1.1 Check Rate Limit & Execute Top 150 Sieve (every 30s or throttled)
            poll_interval = scanner.watchdog.get_poll_interval_seconds()
            if iteration == 1 or (loop_start - scanner.last_scan_ts >= poll_interval):
                try:
                    universe_150, top_5_prey = scanner.run_sieve(
                        excluded_symbols=excluded_from_hunting,
                        ws_manager=ws_manager
                    )
                    for uc in universe_150:
                        symbol_adv_map[uc.symbol] = uc.turnover_24h_usd
                    # Feed isolated prey symbols PLUS active position AND pending signal symbols into live WebSocket manager
                    all_monitored = list(set(c.symbol for c in top_5_prey) | active_pos_symbols | pending_sig_symbols)
                    ws_manager.update_symbols(all_monitored)
                except Exception as e:
                    logger.error(f"[SCAN FAILED] Error during bulk ticker scan: {e}")

            used_weight = scanner.watchdog.last_used_weight_1m

            # 1.2 Poll Open Interest for Top 5 Hot Prey (Adaptive 30-45s cadence)
            oi_interval = 45.0 if scanner.watchdog.is_throttled else 30.0
            if (loop_start - last_oi_poll_ts >= oi_interval) and top_5_prey and scanner.watchdog.can_request(len(top_5_prey)):
                for cand in top_5_prey:
                    try:
                        oi_res = fetch_symbol_open_interest(cand.symbol)
                        if oi_res:
                            oi_val, oi_ts, oi_headers = oi_res
                            scanner.watchdog.update_from_headers(oi_headers)
                            tracker = ws_manager.get_tracker(cand.symbol)
                            if tracker:
                                tracker.process_open_interest(oi_val, oi_ts)
                    except Exception as oie:
                        logger.warning(f"[OI REFRESH FAILED] {cand.symbol}: {oie}")
                last_oi_poll_ts = loop_start

            # 2. Check Expiration of Pending Signals (90s TTL)
            expired_signals = engine.check_signal_expiration(now_utc)
            for exp_id in expired_signals:
                logger.info(f"[SIGNAL EXPIRED] 90s TTL reached for signal {exp_id}. Cancelled order.")

            # 3. Monitor & Manage Open Active Positions (Truth-Grade Execution + Capital Recycler)
            recycler_evaluations = []
            btc_1m_ret, btc_cvd_z = ws_manager.get_btc_macro_pulse()

            for pos_id, pos in list(engine.active_positions.items()):
                # Bypass 25s scan cache for active positions (fresh 5s max age)
                klines = fetch_symbol_recent_klines(pos.symbol, limit=2, max_age_seconds=5.0)
                if not klines:
                    continue
                bar_open_ts_ms = int(klines[-1][0])
                bar_high = Decimal(str(klines[-1][2]))
                bar_low = Decimal(str(klines[-1][3]))
                current_price = Decimal(str(klines[-1][4]))

                # Gather live causal WS ticks & top-of-book depth
                tracker = ws_manager.get_tracker(pos.symbol)
                entry_ts_ms = int(pos.entry_time_utc.timestamp() * 1000)
                since_ms = max(entry_ts_ms, pos_last_tick_ts_ms.get(pos_id, entry_ts_ms))
                causal_ticks: List[TickQuote] = []
                live_spread_pct = None
                best_bid = None
                best_ask = None
                if tracker:
                    if tracker.last_depth:
                        best_bid = tracker.last_depth.best_bid
                        best_ask = tracker.last_depth.best_ask
                        live_spread_pct = tracker.last_depth.spread_pct
                    for tr in list(tracker.trades):
                        if tr.timestamp_ms > since_ms:
                            causal_ticks.append(TickQuote(price=tr.price, timestamp_ms=tr.timestamp_ms))
                    if causal_ticks:
                        pos_last_tick_ts_ms[pos_id] = max(t.timestamp_ms for t in causal_ticks)
                        current_price = causal_ticks[-1].price

                # Update MFE/MAE trajectory extremes using real ticks (and post-entry bar extremes)
                extreme_prices = [current_price] + [t.price for t in causal_ticks]
                if bar_open_ts_ms >= entry_ts_ms:
                    extreme_prices.extend([bar_high, bar_low])
                interval_high = max(extreme_prices)
                interval_low = min(extreme_prices)
                if pos.side == "BUY":
                    pos.highest_favorable_price = max(pos.highest_favorable_price or pos.entry_price, interval_high)
                    pos.lowest_adverse_price = min(pos.lowest_adverse_price or pos.entry_price, interval_low)
                else:
                    pos.highest_favorable_price = min(pos.highest_favorable_price or pos.entry_price, interval_low)
                    pos.lowest_adverse_price = max(pos.lowest_adverse_price or pos.entry_price, interval_high)

                adv_usd = symbol_adv_map.get(pos.symbol, Decimal("50000000"))

                # 3.1 Truth-Grade Bracket Check FIRST (Hard TP cap + WS/wick SL + pessimistic tie-breaker)
                bracket_res = evaluate_pessimistic_bracket_exit(
                    side=pos.side,
                    take_profit=pos.take_profit,
                    stop_loss=pos.stop_loss,
                    symbol=pos.symbol,
                    ordered_ticks=causal_ticks,
                    interval_high=interval_high if bar_open_ts_ms >= entry_ts_ms else None,
                    interval_low=interval_low if bar_open_ts_ms >= entry_ts_ms else None,
                    current_price=current_price,
                    live_spread_pct=live_spread_pct,
                    notional_usd=pos.notional_usd,
                    adv_24h_usd=adv_usd,
                    require_tp_penetration=True,
                    cfg=DEFAULT_FRICTION_CONFIG,
                )

                # 3.2 Capital Recycler Multi-Factor Position Audit
                cand_cvd_z = tracker.compute_cvd_metrics()[1] if tracker else None
                eval_res = capital_recycler.evaluate(
                    pos,
                    current_price=current_price,
                    current_time_utc=now_utc,
                    btc_price_change_pct=btc_1m_ret,
                    cvd_zscore=cand_cvd_z,
                    scanner_candidates=top_5_prey
                )
                recycler_evaluations.append({
                    "symbol": eval_res.symbol,
                    "position_id": eval_res.position_id,
                    "decision": eval_res.decision.value,
                    "health_score": str(eval_res.health_score),
                    "current_pnl_pct": str(eval_res.current_pnl_pct),
                    "mfe_pct": str(eval_res.mfe_pct),
                    "elapsed_minutes": str(eval_res.elapsed_minutes),
                    "should_exit": eval_res.should_exit,
                    "action_reason": eval_res.action_reason
                })

                # 3.3 Dynamic Breakeven Ratchet Reflex (only if bracket wasn't already hit)
                is_v3_pos = (getattr(pos, "strategy_mode", "V2_LEGACY") == "V3_CVD_SWEEP")
                if is_v3_pos:
                    # V3 Causal End-of-15m-Bar +1.1R Profit Cushion & 1.6x ATR Runner Ratchet
                    if not bracket_res.triggered:
                        k15_pos = fetch_symbol_15m_klines(pos.symbol, limit=30, max_age_seconds=45.0)
                        if len(k15_pos) >= 16:
                            closed_15m = k15_pos[-2]
                            closed_ot = int(closed_15m[0])
                            if closed_ot > pos_last_ratchet_bar_ms.get(pos_id, 0):
                                pos_last_ratchet_bar_ms[pos_id] = closed_ot
                                c15 = Decimal(str(closed_15m[4]))
                                # Compute 15m ATR14 on closed bars [-16:-1]
                                trs15 = []
                                for j in range(len(k15_pos) - 15, len(k15_pos) - 1):
                                    hi_j = Decimal(str(k15_pos[j][2]))
                                    lo_j = Decimal(str(k15_pos[j][3]))
                                    pc_j = Decimal(str(k15_pos[j - 1][4]))
                                    trs15.append(max(hi_j - lo_j, abs(hi_j - pc_j), abs(lo_j - pc_j)))
                                atr15 = (sum(trs15, Decimal("0")) / Decimal("14")) if len(trs15) == 14 else Decimal("0")
                                init_dist = pos.initial_stop_dist if pos.initial_stop_dist > Decimal("0") else abs(pos.entry_price - pos.stop_loss)
                                peak_fav = pos.highest_favorable_price or c15
                                new_v3_sl = v3_evaluator.evaluate_ratchet(
                                    side=pos.side,
                                    entry_price=pos.entry_price,
                                    current_sl=pos.stop_loss,
                                    initial_stop_dist=init_dist,
                                    peak_favorable=peak_fav,
                                    closed_price=c15,
                                    atr_14=atr15,
                                )
                                if new_v3_sl is not None:
                                    engine.ratchet_to_breakeven(pos_id, new_sl=new_v3_sl)
                                    logger.info(
                                        f"[TIGER V3 RATCHET] {pos.symbol} SL ratcheted -> {new_v3_sl:.6f} "
                                        f"(+1.1R BE + 1.6x ATR15m trail)"
                                    )
                elif not bracket_res.triggered and eval_res.should_ratchet and not pos.is_breakeven_ratcheted:
                    capital_recycler.execute_ratchet(pos, eval_res)
                    engine.ratchet_to_breakeven(pos_id, new_sl=eval_res.recommended_new_sl)
                    logger.info(
                        f"[CAPITAL RECYCLER RATCHET] {pos.symbol} locked at Breakeven + buffer "
                        f"({eval_res.recommended_new_sl}) | {eval_res.action_reason}"
                    )

                # 3.4 Determine Final Exit Action & Truth-Grade Fill Price/Fees
                action = "HOLD"
                reason = None
                actual_exit_price = current_price
                exit_fee_pct = DEFAULT_FRICTION_CONFIG.taker_fee_pct
                recycler_forces_exit = (
                    (eval_res.decision == RecyclerDecision.EMERGENCY_KILL)
                    if is_v3_pos
                    else eval_res.should_exit
                )

                if bracket_res.triggered:
                    action = bracket_res.action
                    actual_exit_price = bracket_res.exit_price
                    exit_fee_pct = bracket_res.exit_fee_pct
                    reason = bracket_res.reason
                else:
                    action, reason = engine.evaluate_temporal_lifecycle(
                        position_id=pos_id,
                        current_price=current_price,
                        current_time_utc=now_utc,
                        fee_friction_pct=FEE_FRICTION_PCT
                    )
                    if recycler_forces_exit:
                        action = eval_res.decision.value
                        reason = f"CAPITAL_RECYCLER: {eval_res.action_reason}"

                    if action in ("TAKE_PROFIT", "STOP_LOSS"):
                        # Enforce hard TP cap / SL slippage even if lifecycle triggered
                        if action == "TAKE_PROFIT":
                            actual_exit_price = pos.take_profit
                            exit_fee_pct = DEFAULT_FRICTION_CONFIG.maker_fee_pct
                        else:
                            sl_res = evaluate_pessimistic_bracket_exit(
                                side=pos.side,
                                take_profit=pos.take_profit,
                                stop_loss=pos.stop_loss,
                                symbol=pos.symbol,
                                current_price=current_price,
                                live_spread_pct=live_spread_pct,
                                notional_usd=pos.notional_usd,
                                adv_24h_usd=adv_usd,
                                cfg=DEFAULT_FRICTION_CONFIG,
                            )
                            actual_exit_price = sl_res.exit_price if sl_res.triggered else current_price
                            exit_fee_pct = DEFAULT_FRICTION_CONFIG.taker_fee_pct
                    elif action in ("STALL_SCRATCH", "HARD_KILL", "ZERO_MFE_ABORT") or recycler_forces_exit:
                        flat_res = evaluate_market_flatten_exit(
                            side=pos.side,
                            current_price=current_price,
                            symbol=pos.symbol,
                            best_bid=best_bid,
                            best_ask=best_ask,
                            live_spread_pct=live_spread_pct,
                            notional_usd=pos.notional_usd,
                            adv_24h_usd=adv_usd,
                            action_label=action,
                            reason_prefix=reason or action,
                            cfg=DEFAULT_FRICTION_CONFIG,
                        )
                        actual_exit_price = flat_res.exit_price
                        exit_fee_pct = flat_res.exit_fee_pct
                        reason = flat_res.reason

                # Fixed V2 dead-code bug: include ZERO_MFE_ABORT in actual position closure!
                if action in ("TAKE_PROFIT", "STOP_LOSS", "STALL_SCRATCH", "HARD_KILL", "ZERO_MFE_ABORT") or recycler_forces_exit:
                    # Execute Move-On via Capital Recycler (Zero-Orphan Contract + Quarantine + Autopsy)
                    capital_recycler.execute_move_on(
                        pos,
                        eval_res,
                        current_price=actual_exit_price,
                        current_time_utc=now_utc,
                        on_slot_liberated=lambda pid, sym: logger.info(
                            f"[SLOT LIBERATED] Capital Recycler freed slot from {sym} for fresh prey."
                        )
                    )

                    # Exact VIP0 maker/taker fee accounting (entry is breakout taker 0.05% + exit maker/taker)
                    entry_fee_pct = DEFAULT_FRICTION_CONFIG.taker_fee_pct
                    total_fee_pct = entry_fee_pct + exit_fee_pct
                    pnl_bd = calculate_exact_trade_pnl(
                        side=pos.side,
                        entry_price=pos.entry_price,
                        exit_price=actual_exit_price,
                        notional_usd=pos.notional_usd,
                        entry_fee_pct=entry_fee_pct,
                        exit_fee_pct=exit_fee_pct,
                    )

                    # Close position in engine (evaluating true net-of-friction win/loss)
                    close_info = engine.close_position(
                        position_id=pos_id,
                        exit_price=actual_exit_price,
                        exit_time_utc=now_utc,
                        reason=reason or action,
                        fee_friction_pct=total_fee_pct
                    )
                    pos_last_tick_ts_ms.pop(pos_id, None)
                    pos_last_ratchet_bar_ms.pop(pos_id, None)

                    # Real Capital Execution: Flatten position on Binance Futures
                    if not is_paper and executor:
                        try:
                            executor.flatten_live_symbol(pos.symbol)
                            logger.info(f"[TIGER LIVE FLATTENED] Symbol {pos.symbol} flattened on Binance Futures: {close_info['reason']}")
                        except Exception as fe:
                            logger.error(f"[TIGER LIVE FLATTEN ERROR] Failed to flatten {pos.symbol} on Binance: {fe}")
                    net_ret = pnl_bd.net_return_pct
                    notional_traded = pos.notional_usd
                    net_usd = pnl_bd.net_pnl_usd
                    net_is_win = pnl_bd.is_net_win
                    duration_s = int((now_utc - pos.entry_time_utc).total_seconds())
                    try:
                        from src.quant.alpha.schemas import TradeProvenance
                        alpha_recorder.seal_closed_trade(
                            trade_key=pos_id,
                            bot_id="STALKING_TIGER",
                            symbol=pos.symbol,
                            side=pos.side,
                            provenance=TradeProvenance.REALISTIC_PAPER if is_paper else TradeProvenance.LIVE,
                            strategy_archetype="IMPULSE",
                            entry_price=pos.entry_price,
                            exit_price=actual_exit_price,
                            stop_loss=pos.stop_loss,
                            take_profit=pos.take_profit,
                            notional_usd=notional_traded,
                            expected_slippage_pct=Decimal("0.0008"),
                            realized_slippage_pct=Decimal("0.0008"),
                            fee_pct=total_fee_pct,
                            net_return_pct=net_ret,
                            entry_ts_ms=int(pos.entry_time_utc.timestamp() * 1000),
                            exit_ts_ms=int(now_utc.timestamp() * 1000),
                        )
                    except Exception:
                        pass

                    mfe_pct = Decimal("0")
                    mae_pct = Decimal("0")
                    if pos.side == "BUY":
                        if pos.highest_favorable_price:
                            mfe_pct = (pos.highest_favorable_price - pos.entry_price) / pos.entry_price
                        if pos.lowest_adverse_price:
                            mae_pct = (pos.entry_price - pos.lowest_adverse_price) / pos.entry_price
                    else:
                        if pos.highest_favorable_price:
                            mfe_pct = (pos.entry_price - pos.highest_favorable_price) / pos.entry_price
                        if pos.lowest_adverse_price:
                            mae_pct = (pos.lowest_adverse_price - pos.entry_price) / pos.entry_price

                    # Classify trade autopsy outcome (strictly net of fees & slippage)
                    auto_code = classify_trade_autopsy(
                        is_win=net_is_win,
                        mfe_pct=mfe_pct,
                        mae_pct=mae_pct,
                        net_pnl_usd=net_usd,
                        exit_reason=close_info["reason"]
                    )
                    exec_mode = "PAPER" if is_paper else "LIVE"

                    # Record full REAL forensic telemetry (fixing V2 hardcoded 0.45 / 2.2 bug!)
                    real_wick = pos.entry_wick_ratio if getattr(pos, "entry_wick_ratio", Decimal("0")) > Decimal("0") else Decimal("0")
                    real_cvd = getattr(pos, "entry_cvd_zscore", Decimal("0"))
                    forensics = TigerTradeForensics(
                        trade_id=pos_id,
                        symbol=pos.symbol,
                        side=pos.side,
                        entry_price=pos.entry_price,
                        exit_price=actual_exit_price,
                        notional_usd=notional_traded,
                        net_pnl_usd=net_usd.quantize(Decimal("0.01")),
                        net_pnl_pct=net_ret.quantize(Decimal("0.0001")),
                        duration_seconds=duration_s,
                        exit_reason=close_info["reason"],
                        is_win=net_is_win,
                        mfe_pct=mfe_pct.quantize(Decimal("0.0001")),
                        mae_pct=mae_pct.quantize(Decimal("0.0001")),
                        wick_ratio=real_wick,
                        cvd_zscore=real_cvd,
                        is_slow_regime=pos.is_slow_regime,
                        created_at_utc=pos.entry_time_utc.isoformat(),
                        closed_at_utc=now_utc.isoformat(),
                        execution_mode=exec_mode,
                        autopsy_code=auto_code
                    )
                    learning.record_trade(forensics)
                    _record_unified_ledger_trade(
                        trade_id=pos_id,
                        symbol=pos.symbol,
                        side=pos.side,
                        entry_price=pos.entry_price,
                        exit_price=actual_exit_price,
                        notional_usd=notional_traded,
                        net_pnl_usd=net_usd,
                        net_pnl_pct=net_ret,
                        is_win=net_is_win,
                        exit_reason=close_info["reason"],
                        created_at_utc=pos.entry_time_utc.isoformat(),
                        closed_at_utc=now_utc.isoformat(),
                        is_paper=is_paper,
                    )
                    tiger_equity_usd += net_usd
                    if tiger_equity_usd > tiger_peak_equity_usd:
                        tiger_peak_equity_usd = tiger_equity_usd
                    if now_utc.date() != tiger_equity_day:
                        tiger_equity_day = now_utc.date()
                        tiger_intraday_start_usd = tiger_equity_usd

                    # Trigger autonomous learning distillation
                    distilled = learning.run_learning_distillation()
                    if distilled:
                        logger.info(f"[LEARNING AUDIT] Rules updated! Win Rate: {distilled.win_rate_pct}% | PF: {distilled.profit_factor}")

                    completed_live_trades += 1
                    if quota is not None:
                        logger.info(f"[TIGER SESSION PROGRESS] Executed {completed_live_trades}/{quota} trades.")
                        if completed_live_trades >= quota:
                            print("\n" + "=" * 92)
                            print(f"  [TIGER LIVE SESSION COMPLETE] Target quota of {quota} consecutive trades reached!")
                            print(f"  Final Net PnL: ${tiger_equity_usd - tiger_intraday_start_usd:+.2f} USDT")
                            print("=" * 92 + "\n")
                            logger.info(f"[TIGER LIVE QUOTA] Completed {quota} consecutive trades. Standing down gracefully.")
                            ws_manager.stop()
                            return

            # 4. Process Pending Signals: Causal Breakout Entry Fills (Zero Same-Candle Lookahead + Dynamic Slippage)
            for sig_id, sig in list(engine.pending_signals.items()):
                if sig.status == "PENDING":
                    klines = fetch_symbol_recent_klines(sig.symbol, limit=2, max_age_seconds=5.0)
                    if not klines:
                        continue
                    latest_bar_open_ms = int(klines[-1][0])
                    latest_high = Decimal(str(klines[-1][2]))
                    latest_low = Decimal(str(klines[-1][3]))

                    sig_created_ms = int(sig.created_at_utc.timestamp() * 1000)
                    tracker = ws_manager.get_tracker(sig.symbol)
                    ticks_after: List[TickQuote] = []
                    best_bid = None
                    best_ask = None
                    live_spread_pct = None
                    if tracker:
                        if tracker.last_depth:
                            best_bid = tracker.last_depth.best_bid
                            best_ask = tracker.last_depth.best_ask
                            live_spread_pct = tracker.last_depth.spread_pct
                        for tr in list(tracker.trades):
                            if tr.timestamp_ms > sig_created_ms:
                                ticks_after.append(TickQuote(price=tr.price, timestamp_ms=tr.timestamp_ms))

                    adv_usd = symbol_adv_map.get(sig.symbol, Decimal("50000000"))
                    est_notional = NOTIONAL_PER_TRADE
                    if cfg.brackets.volatility_parity_enabled:
                        est_notional, _ = engine.calculate_volatility_parity_sizing(sig.entry_trigger_price, sig.stop_loss_price)

                    if getattr(sig, "strategy_mode", "V2_LEGACY") == "V3_CVD_SWEEP":
                        # V3 Predatory Sweep enters causally at market right after confirmed 15m close
                        live_ref = None
                        fill_src = "V3_NEXT_TICK"
                        if ticks_after:
                            live_ref = ticks_after[-1].price
                            fill_src = "V3_WS_TICK"
                        elif sig.action == "BUY" and best_ask and best_ask > Decimal("0"):
                            live_ref = best_ask
                            fill_src = "V3_L2_ASK"
                        elif sig.action == "SELL" and best_bid and best_bid > Decimal("0"):
                            live_ref = best_bid
                            fill_src = "V3_L2_BID"
                        elif latest_bar_open_ms >= sig_created_ms - 60000:
                            live_ref = Decimal(str(klines[-1][4]))
                            fill_src = "V3_KLINE_CLOSE"
                        if live_ref is not None and live_ref > Decimal("0"):
                            slip_p = compute_dynamic_slippage_pct(
                                symbol=sig.symbol,
                                notional_usd=est_notional,
                                adv_24h_usd=adv_usd,
                                live_spread_pct=live_spread_pct,
                                is_stop_exit=False,
                                cfg=DEFAULT_FRICTION_CONFIG,
                            )
                            slipped_px = (
                                live_ref * (Decimal("1") + slip_p)
                                if sig.action == "BUY"
                                else live_ref * (Decimal("1") - slip_p)
                            )
                            from src.quant.execution_realism import EntryFillResult
                            entry_res = EntryFillResult(
                                filled=True,
                                fill_price=slipped_px,
                                slippage_pct=slip_p,
                                entry_fee_pct=DEFAULT_FRICTION_CONFIG.taker_fee_pct,
                                fill_source=fill_src,
                                reason="V3 confirmed-bar causal market entry",
                            )
                        else:
                            from src.quant.execution_realism import EntryFillResult
                            entry_res = EntryFillResult(filled=False, reason="Waiting for causal post-close tick")
                    else:
                        entry_res = evaluate_causal_breakout_entry(
                            side=sig.action,
                            trigger_price=sig.entry_trigger_price,
                            signal_created_ts_ms=sig_created_ms,
                            symbol=sig.symbol,
                            ticks_after_signal=ticks_after,
                            fallback_bar_open_ts_ms=latest_bar_open_ms,
                            fallback_bar_high=latest_high,
                            fallback_bar_low=latest_low,
                            best_bid=best_bid,
                            best_ask=best_ask,
                            live_spread_pct=live_spread_pct,
                            notional_usd=est_notional,
                            adv_24h_usd=adv_usd,
                            cfg=DEFAULT_FRICTION_CONFIG,
                        )

                    if entry_res.filled:
                        fill_price = entry_res.fill_price
                        # Proportionally re-anchor TP/SL to actual slipped fill_price BEFORE RiskEngine evaluation
                        eff_sl_eval = sig.stop_loss_price
                        eff_tp_eval = sig.take_profit_price
                        if sig.tp_pct > Decimal("0") and sig.sl_pct > Decimal("0"):
                            if sig.action == "BUY":
                                eff_sl_eval = fill_price * (Decimal("1") - sig.sl_pct)
                                eff_tp_eval = fill_price * (Decimal("1") + sig.tp_pct)
                            else:
                                eff_sl_eval = fill_price * (Decimal("1") + sig.sl_pct)
                                eff_tp_eval = fill_price * (Decimal("1") - sig.tp_pct)
                        # Guard against inverted bracket if extreme gap slipped past SL/TP
                        invalid_gap = (
                            (sig.action == "BUY" and (fill_price <= eff_sl_eval or fill_price >= eff_tp_eval))
                            or (sig.action == "SELL" and (fill_price >= eff_sl_eval or fill_price <= eff_tp_eval))
                        )
                        if invalid_gap:
                            logger.warning(
                                f"[TIGER GAP VETO] {sig.symbol} {sig.action} slipped fill {fill_price} breached bracket "
                                f"(TP:{eff_tp_eval}, SL:{eff_sl_eval}). Signal cancelled."
                            )
                            sig.status = "EXPIRED"
                            del engine.pending_signals[sig_id]
                            engine.save_state()
                            continue

                        if cfg.brackets.volatility_parity_enabled:
                            notional_usd, qty = engine.calculate_volatility_parity_sizing(fill_price, eff_sl_eval, symbol=sig.symbol)
                        else:
                            notional_usd = NOTIONAL_PER_TRADE
                            qty = (notional_usd / fill_price).quantize(Decimal("0.001"))

                        # Synchronous Sovereign RiskEngine Gatekeeper clearance (v3)
                        if now_utc.date() != tiger_equity_day:
                            tiger_equity_day = now_utc.date()
                            tiger_intraday_start_usd = tiger_equity_usd
                        now_ms_eval = int(now_utc.timestamp() * 1000)
                        tiger_pos_snaps = {
                            ap.symbol: PositionSnapshot(
                                symbol=ap.symbol,
                                side=OrderSide.coerce(ap.side),
                                quantity=ap.quantity,
                                entry_price=ap.entry_price,
                                mark_price=ap.entry_price,
                                leverage=Decimal(str(ap.leverage)),
                                stop_loss=ap.stop_loss,
                            )
                            for ap in engine.active_positions.values()
                        }
                        tiger_portfolio = PortfolioState(
                            equity_usd=tiger_equity_usd,
                            peak_equity_usd=tiger_peak_equity_usd,
                            intraday_start_equity_usd=tiger_intraday_start_usd,
                            free_margin_usd=tiger_equity_usd,
                            positions=tiger_pos_snaps,
                            timestamp_ms=now_ms_eval,
                        )
                        eff_bid = best_bid if (best_bid and best_bid > Decimal("0")) else fill_price * Decimal("0.9998")
                        eff_ask = best_ask if (best_ask and best_ask > Decimal("0")) else fill_price * Decimal("1.0002")
                        est_depth_usd = Decimal("25000.00")
                        if tracker and tracker.last_depth:
                            b_d = getattr(tracker.last_depth, "bid_depth_usd", None)
                            a_d = getattr(tracker.last_depth, "ask_depth_usd", None)
                            if b_d and a_d and Decimal(str(b_d)) > Decimal("0") and Decimal(str(a_d)) > Decimal("0"):
                                est_depth_usd = Decimal(str(b_d))
                                ask_d_val = Decimal(str(a_d))
                            else:
                                ask_d_val = est_depth_usd
                        else:
                            ask_d_val = est_depth_usd
                        tiger_market = build_market_snapshot_from_orderbook(
                            symbol=sig.symbol,
                            mark_price=fill_price,
                            best_bid=eff_bid,
                            best_ask=eff_ask,
                            bid_depth_usd=est_depth_usd,
                            ask_depth_usd=ask_d_val,
                            step_size=Decimal("0.001"),
                            min_qty=Decimal("0.001"),
                            min_notional_usd=Decimal("5.00"),
                            now_ms=now_ms_eval,
                        )
                        proposed_tiger = ProposedOrder(
                            symbol=sig.symbol,
                            side=OrderSide.coerce(sig.action),
                            order_type=OrderType.MARKET,
                            quantity=qty,
                            price=fill_price,
                            stop_loss=eff_sl_eval,
                            take_profit=eff_tp_eval,
                            conviction=Decimal("0.80"),
                            leverage=Decimal(str(sig.leverage)),
                            is_scalp=True,
                            client_order_id=sig_id,
                            timestamp_ms=now_ms_eval,
                        )
                        risk_dec = tiger_risk_engine.evaluate_order(
                            proposed_order=proposed_tiger,
                            portfolio_state=tiger_portfolio,
                            market_snapshot=tiger_market,
                            now_ms=now_ms_eval,
                        )
                        if not risk_dec.is_executable:
                            logger.warning(
                                f"[RISK-VETO] Tiger entry {sig.symbol} {sig.action} blocked ({risk_dec.status.value}): {risk_dec.reason_codes}"
                            )
                            engine.log_counterfactual_veto(sig, risk_dec.reason_codes, fill_price, now_utc)
                            sig.status = "CANCELLED"
                            del engine.pending_signals[sig_id]
                            engine.save_state()
                            continue
                        if risk_dec.status == DecisionStatus.RESIZED:
                            qty = risk_dec.approved_qty
                            notional_usd = (qty * fill_price).quantize(Decimal("0.01"))

                        # Real Capital Execution on Binance Futures
                        live_pos_id = None
                        if not is_paper and executor:
                            from src.quant.kev_risk_arbiter import TradeTicket
                            ticket = TradeTicket(
                                symbol=sig.symbol,
                                side="BUY" if sig.action == "BUY" else "SELL",
                                entry_price=fill_price,
                                stop_loss=eff_sl_eval,
                                take_profit=eff_tp_eval,
                                quantity=qty,
                                notional_usd=notional_usd,
                                leverage=sig.leverage,
                                reward_risk_ratio=Decimal("1.8"),
                                net_expected_gain_pct=sig.tp_pct if sig.tp_pct > Decimal("0") else Decimal("0.016"),
                                is_scalp=True
                            )
                            if os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
                                logger.error("[AWS-ONLY HARD LOCK] Blocked non-AWS Tiger live dispatch.")
                                continue
                            live_pos = executor.submit_live_bracket_order(ticket)
                            if not live_pos or not live_pos.entry_order_id:
                                logger.error(
                                    f"[TIGER LIVE REJECTED] Binance order failed for {sig.symbol}: "
                                    f"{live_pos.close_reason if live_pos else 'Order submission rejected'}"
                                )
                                sig.status = "CANCELLED"
                                del engine.pending_signals[sig_id]
                                engine.save_state()
                                continue
                            fill_price = live_pos.entry_price or fill_price
                            qty = live_pos.quantity or qty
                            live_pos_id = str(live_pos.entry_order_id)
                            logger.info(
                                f"[TIGER LIVE POUNCE DISPATCHED] Order ID {live_pos.entry_order_id} on Binance Futures "
                                f"for {sig.symbol} {sig.action} | Qty: {qty} | Notional: ${notional_usd:.2f} | Leverage: {sig.leverage}x"
                            )

                        pos_obj = engine.fill_signal(
                            sig_id,
                            fill_price=fill_price,
                            quantity=qty,
                            fill_time_utc=now_utc,
                            notional_usd=notional_usd,
                            external_position_id=live_pos_id,
                        )
                        if pos_obj:
                            pos_last_tick_ts_ms[pos_obj.position_id] = int(now_utc.timestamp() * 1000)
                            try:
                                alpha_recorder.capture_entry_state(
                                    trade_key=pos_obj.position_id,
                                    bot_id="STALKING_TIGER",
                                    symbol=pos_obj.symbol,
                                    side=pos_obj.side,
                                    entry_ts_ms=int(now_utc.timestamp() * 1000),
                                )
                            except Exception:
                                pass
                        logger.info(
                            f"[TIGER POUNCE FILLED] {sig.symbol} {sig.action} filled at {fill_price:.6f} "
                            f"(Trigger: {sig.entry_trigger_price}, Slip: {entry_res.slippage_pct*10000:.1f}bps via {entry_res.fill_source} | "
                            f"TP: {sig.take_profit_price}, SL: {sig.stop_loss_price}) | Notional: ${notional_usd:.2f}"
                        )
                        try:
                            from src.quant.trade_signal_notifier import trade_signal_notifier
                            trade_signal_notifier.notify_trade_signal(
                                bot_name="STALKING_TIGER",
                                symbol=sig.symbol,
                                side=sig.action,
                                entry_price=fill_price,
                                take_profit=sig.take_profit_price,
                                stop_loss=sig.stop_loss_price,
                                probability=getattr(sig, "confidence", getattr(sig, "probability", Decimal("75"))),
                                timestamp_utc=now_utc,
                                rationale=f"Stalking Tiger Pounce | Notional ${notional_usd:.2f}",
                            )
                        except Exception as ne:
                            logger.debug("Tiger trade signal email notify skipped: %s", ne)

            # 5. Scan Active Targets — BOT-02 TIGER V3 Predatory 15m CVD-Sweep Engine (Zero Lookahead)
            v3_max_slots = cfg.v3_sweep.max_concurrent_positions if cfg.v3_sweep.enabled else cfg.brackets.max_concurrent_positions
            total_committed = len(engine.active_positions) + len(engine.pending_signals)
            cycle_qualified_signals: List[Tuple[PreyCandidate, AbsorptionSignal, Decimal, Decimal, Decimal]] = []
            cycle_v3_candidates: List[Tuple[PreyCandidate, TigerV3Candidate]] = []
            if not engine.is_paused(now_utc) and not engine.is_fleet_in_cooldown(now_utc) and total_committed < v3_max_slots:
                btc_1m_ret, btc_cvd_z = ws_manager.get_btc_macro_pulse()

                if cfg.v3_sweep.enabled:
                    btc_15m = fetch_symbol_15m_klines("BTCUSDT", limit=220, max_age_seconds=90.0)
                    if len(btc_15m) >= 210:
                        for cand in top_5_prey:
                            if cand.symbol == "BTCUSDT" or cand.symbol in quarantined_symbols:
                                continue
                            if engine.is_symbol_in_cooldown(cand.symbol, now_utc):
                                continue
                            if any(p.symbol == cand.symbol for p in engine.active_positions.values()):
                                continue
                            if any(s.symbol == cand.symbol for s in engine.pending_signals.values()):
                                continue

                            alt_15m = fetch_symbol_15m_klines(cand.symbol, limit=220, max_age_seconds=90.0)
                            if len(alt_15m) < 210:
                                continue
                            closed_ot = int(alt_15m[-2][0])
                            if v3_last_evaluated_bar_ms.get(cand.symbol, 0) >= closed_ot:
                                continue

                            # Extract live Darwin cell (hard-blocking CELL_C_TOXIC_CHOP even in ADVISORY mode)
                            darwin_cell = "UNKNOWN"
                            try:
                                from src.quant.darwin.models import BotSpecies
                                dw = darwin_snapshot_router.evaluate_habitat(cand.symbol, BotSpecies.STALKING_TIGER)
                                darwin_cell = dw.cell.value if hasattr(dw.cell, "value") else str(dw.cell)
                            except Exception:
                                pass

                            # Extract live sub-second WS confluence (rolling 15s OFI + ΔOI + spread)
                            tracker = ws_manager.get_tracker(cand.symbol)
                            ws_ofi_15s = None
                            ws_doi_pct = None
                            ws_spread_bps = None
                            if tracker:
                                if tracker.ofi_history:
                                    ws_ofi_15s = tracker.compute_rolling_ofi(window_seconds=15)
                                if len(tracker.oi_history) >= 2:
                                    _, ws_doi_pct = tracker.compute_delta_oi()
                                if tracker.last_depth and tracker.last_depth.mid_price > Decimal("0"):
                                    ws_spread_bps = tracker.last_depth.spread_pct * Decimal("10000")

                            vp_snapshot = vp_cache.get_previous_day_profile(cand.symbol, now_utc)
                            v3_res = v3_evaluator.evaluate_candidate(
                                symbol=cand.symbol,
                                bars_15m=alt_15m,
                                btc_bars_15m=btc_15m,
                                include_live_bar=True,
                                darwin_cell=darwin_cell,
                                turnover_24h_usd=cand.turnover_24h_usd,
                                ws_ofi_15s=ws_ofi_15s,
                                ws_delta_oi_pct=ws_doi_pct,
                                ws_spread_bps=ws_spread_bps,
                                volume_profile=vp_snapshot,
                                min_24h_turnover_usd=cfg.sieve.min_24h_turnover_usd,
                            )
                            if tracker and v3_res.wick_ratio > Decimal("0"):
                                tracker.last_wick_ratio = v3_res.wick_ratio
                            v3_last_evaluated_bar_ms[cand.symbol] = closed_ot

                            if v3_res.approved:
                                cycle_v3_candidates.append((cand, v3_res))

                    # Rank #1 Champion Prey Selection using REAL conviction_score (zero hardcoded constants!)
                    if cycle_v3_candidates:
                        cycle_v3_candidates.sort(key=lambda item: item[1].conviction_score, reverse=True)
                        champ_cand, champ_v3 = cycle_v3_candidates[0]
                        if len(cycle_v3_candidates) > 1:
                            logger.info(
                                f"[TIGER V3 CHAMPION] {len(cycle_v3_candidates)} prey qualified "
                                f"({[c[0].symbol for c in cycle_v3_candidates]}). Selected Rank #1: "
                                f"{champ_cand.symbol} ({champ_v3.setup_type}, Score={champ_v3.conviction_score})"
                            )
                        abs_sig = AbsorptionSignal(
                            symbol=champ_v3.symbol,
                            action=champ_v3.side,
                            entry_trigger_price=champ_v3.entry_ref_price,
                            invalidation_stop_price=champ_v3.stop_loss_price,
                            cvd_zscore=champ_v3.cvd_r4 * Decimal("100"),
                            micro_price_skew_bps=Decimal("0"),
                            ofi_score=champ_v3.ws_ofi_15s,
                            wick_ratio=champ_v3.wick_ratio,
                            absorption_density=champ_v3.conviction_score,
                            is_steamroller_vetoed=False,
                            is_valid=True,
                            reason=f"TIGER_V3 {champ_v3.setup_type}: cvd1h={champ_v3.cvd_r4*100:+.2f}%, barD={champ_v3.bar_delta_ratio*100:+.2f}%, wick={champ_v3.wick_ratio*100:.1f}%",
                            delta_oi_pct=champ_v3.ws_delta_oi_pct,
                        )
                        cycle_qualified_signals.append((champ_cand, abs_sig, champ_v3.atr_pct, champ_v3.tp_pct, champ_v3.sl_pct))
                        created = engine.create_signal_from_absorption(
                            abs_sig,
                            atr_pct=champ_v3.atr_pct,
                            current_time_utc=now_utc,
                            custom_tp_pct=champ_v3.tp_pct,
                            custom_sl_pct=champ_v3.sl_pct,
                            volume_profile=None,  # Already cleared Gate 7 VP Spatial Veto
                            strategy_mode="V3_CVD_SWEEP",
                            leverage_override=champ_v3.leverage,
                            setup_type=champ_v3.setup_type,
                            bar_open_time_ms=champ_v3.bar_open_time_ms,
                        )
                        if created:
                            logger.info(
                                f"[TIGER V3 POUNCE ARMED] {champ_v3.symbol} {champ_v3.side} ({champ_v3.setup_type}) | "
                                f"Ref={champ_v3.entry_ref_price:.6f} SL={champ_v3.sl_pct*100:.2f}% TP={champ_v3.tp_pct*100:.2f}% "
                                f"NetRR={champ_v3.net_reward_risk_ratio} {champ_v3.leverage}x | Score={champ_v3.conviction_score}"
                            )
                else:
                    # Legacy V2 fallback path (preserved strictly on confirmed closed bar [-2] when v3_sweep.enabled=False)
                    for cand in top_5_prey:
                        if cand.symbol in quarantined_symbols or engine.is_symbol_in_cooldown(cand.symbol, now_utc):
                            continue
                        if any(p.symbol == cand.symbol for p in engine.active_positions.values()):
                            continue
                        if any(s.symbol == cand.symbol for s in engine.pending_signals.values()):
                            continue
                        klines = fetch_symbol_recent_klines(cand.symbol, limit=61)
                        if len(klines) < 22:
                            continue
                        # Confirmed closed 1m bar [-2] (eliminates V2 unclosed bar repainting bug!)
                        opens = [Decimal(str(k[1])) for k in klines[:-1]]
                        highs = [Decimal(str(k[2])) for k in klines[:-1]]
                        lows = [Decimal(str(k[3])) for k in klines[:-1]]
                        closes = [Decimal(str(k[4])) for k in klines[:-1]]
                        volumes = [Decimal(str(k[5])) for k in klines[:-1]]
                        bar_open, bar_high, bar_low, bar_close, bar_vol = opens[-1], highs[-1], lows[-1], closes[-1], volumes[-1]
                        bar_range = bar_high - bar_low
                        avg_vol_20 = sum(volumes[-21:-1]) / Decimal("20")
                        tr_list = [max(highs[j] - lows[j], abs(highs[j] - closes[j-1]), abs(lows[j] - closes[j-1])) for j in range(len(closes)-14, len(closes))]
                        atr_pct = (sum(tr_list) / Decimal("14")) / bar_close if bar_close > Decimal("0") else Decimal("0")
                        is_slow_cand = atr_pct < cfg.brackets.slow_vol_atr_threshold_pct
                        target_tp = active_slow_tp if is_slow_cand else cfg.brackets.fast_vol_tp_price_pct
                        target_sl = active_slow_sl if is_slow_cand else cfg.brackets.fast_vol_sl_price_pct
                        if bar_range > Decimal("0") and avg_vol_20 > Decimal("0"):
                            ret_1h = (closes[-1] - opens[0]) / opens[0] if opens[0] > Decimal("0") else Decimal("0")
                            macro_trend_1h = "BULLISH" if ret_1h >= Decimal("0.020") else ("BEARISH" if ret_1h <= Decimal("-0.020") else "NEUTRAL")
                            tracker = ws_manager.get_tracker(cand.symbol)
                            if tracker and len(tracker.trades) >= 5:
                                evaluated_sig = tracker.detect_trapped_trader_climax(
                                    bar_open=bar_open, bar_high=bar_high, bar_low=bar_low, bar_close=bar_close,
                                    bar_volume=bar_vol, avg_volume_20=avg_vol_20,
                                    macro_trend_1h=macro_trend_1h, btc_1m_return=btc_1m_ret, btc_cvd_zscore=btc_cvd_z
                                )
                                if evaluated_sig.is_valid:
                                    # Preserve REAL evaluated_sig metrics (fixing V2 fake hardcoded constants!)
                                    cycle_qualified_signals.append((cand, evaluated_sig, atr_pct, target_tp, target_sl))
                    if len(cycle_qualified_signals) > 1:
                        cycle_qualified_signals.sort(
                            key=lambda item: (abs(item[1].ofi_score) * Decimal("2.0") + item[1].wick_ratio + item[1].absorption_density),
                            reverse=True,
                        )
                        cycle_qualified_signals = [cycle_qualified_signals[0]]
                    if len(cycle_qualified_signals) == 1:
                        cand, sig, atr_pct, target_tp, target_sl = cycle_qualified_signals[0]
                        vp_snapshot = vp_cache.get_previous_day_profile(sig.symbol, now_utc)
                        engine.create_signal_from_absorption(
                            sig, atr_pct=atr_pct, current_time_utc=now_utc,
                            custom_tp_pct=target_tp, custom_sl_pct=target_sl, volume_profile=vp_snapshot
                        )

            # 6. Render Terminal Heartbeat Status with Adaptive Telemetry
            elapsed_loop = time.time() - loop_start
            q_count = len(quarantined_symbols)
            ws_ticks = ws_manager.total_ticks_received
            btc_pulse_str = f"BTC: {btc_1m_ret*100:+.2f}%" if "btc_1m_ret" in locals() else "BTC: 0.00%"
            heartbeat_msg = f"[HEARTBEAT] Active: {[c.symbol for c in top_5_prey[:3]]} | {btc_pulse_str} | WS: {ws_ticks}t | Quarantined: {q_count} | Pos: {len(engine.active_positions)} | Pend: {len(engine.pending_signals)} | Trades: {engine.total_trades_count} (W:{engine.total_wins_count}) | Weight: {used_weight}/2400"
            logger.info(heartbeat_msg)
            print(f"\r[{now_utc.strftime('%H:%M:%S')}] {heartbeat_msg}", flush=True)

            # Build enriched orderflow telemetry for active prey candidates
            active_prey_list = []
            for c in top_5_prey:
                tracker = ws_manager.get_tracker(c.symbol) if "ws_manager" in locals() and ws_manager else None
                oi_str = "0"
                doi_pct = Decimal("0.00")
                cvd_z = Decimal("0.0")
                micro_skew = Decimal("0.0")
                ofi = Decimal("0.0")
                spread_bps = Decimal("0.0")
                abs_signal = "NONE"

                if tracker:
                    if tracker.oi_history:
                        oi_str = str(tracker.oi_history[-1].open_interest)
                    _, raw_doi_pct = tracker.compute_delta_oi()
                    doi_pct = (raw_doi_pct * Decimal("100")).quantize(Decimal("0.01"))

                    try:
                        _, raw_cvd_z = tracker.compute_cvd_metrics()
                        cvd_z = raw_cvd_z.quantize(Decimal("0.1"))
                    except Exception:
                        pass

                    try:
                        ofi = tracker.compute_rolling_ofi(window_seconds=15).quantize(Decimal("0.01"))
                    except Exception:
                        pass

                    try:
                        ob_micro = tracker.get_order_book_microstructure()
                        if ob_micro:
                            micro_skew = ob_micro.micro_skew_bps.quantize(Decimal("0.01"))
                            if ob_micro.best_bid > Decimal("0") and ob_micro.best_ask > Decimal("0"):
                                mid = (ob_micro.best_bid + ob_micro.best_ask) / Decimal("2")
                                if mid > Decimal("0"):
                                    spread_bps = (((ob_micro.best_ask - ob_micro.best_bid) / mid) * Decimal("10000")).quantize(Decimal("0.1"))
                    except Exception:
                        pass

                if "cycle_qualified_signals" in locals() and cycle_qualified_signals:
                    for s_item in cycle_qualified_signals:
                        if s_item[0].symbol == c.symbol:
                            abs_signal = s_item[1].action
                            break

                active_prey_list.append({
                    "rank": c.rank,
                    "symbol": c.symbol,
                    "last_price": str(c.last_price),
                    "price_change_pct": str(c.price_change_pct),
                    "turnover_24h_usd": str(c.turnover_24h_usd),
                    "volatility_score": str(c.volatility_score),
                    "dynamic_strength_pct": str((getattr(c, "dynamic_strength", c.volatility_score) * Decimal("100")).quantize(Decimal("0.1"))),
                    "stagnation_status": getattr(c, "stagnation_status", "ACTIVE"),
                    "retention_ratio_pct": str((getattr(c, "retention_ratio", Decimal("1.00")) * Decimal("100")).quantize(Decimal("0.1"))),
                    "elapsed_seconds": round(getattr(c, "elapsed_seconds", 0.0), 1),
                    "is_quarantined": c.symbol in quarantined_symbols if "quarantined_symbols" in locals() else False,
                    "open_interest": oi_str,
                    "delta_oi_pct": str(doi_pct),
                    "cvd_zscore": str(cvd_z),
                    "micro_skew_bps": str(micro_skew),
                    "ofi_score": str(ofi),
                    "spread_bps": str(spread_bps),
                    "absorption_signal": abs_signal,
                })

            # Dump live radar snapshot atomically for WebUI visualization
            radar_dict = {
                "updated_at_utc": now_utc.isoformat(),
                "strategy_version": "V3_CVD_SWEEP" if cfg.v3_sweep.enabled else "V2_LEGACY",
                "ws_ticks": ws_ticks,
                "used_weight": used_weight,
                "btc_1m_return_pct": str((btc_1m_ret * Decimal("100")).quantize(Decimal("0.01"))) if "btc_1m_ret" in locals() else "0.00",
                "btc_cvd_zscore": str(btc_cvd_z.quantize(Decimal("0.1"))) if "btc_cvd_z" in locals() else "0.0",
                "quarantined_count": q_count,
                "quarantined_symbols": sorted(list(quarantined_symbols)) if "quarantined_symbols" in locals() else [],
                "recycler_evaluations": recycler_evaluations if "recycler_evaluations" in locals() else [],
                "active_prey": active_prey_list
            }
            try:
                radar_out_path = os.path.join(PROJECT_ROOT, "data", "tiger_radar.json")
                p_dir = os.path.dirname(radar_out_path)
                if p_dir and os.path.exists(p_dir):
                    tmp_radar = f"{radar_out_path}.tmp.{os.getpid()}"
                    with open(tmp_radar, "w", encoding="utf-8") as rf:
                        json.dump(radar_dict, rf, indent=2)
                    os.replace(tmp_radar, radar_out_path)
            except Exception as re_err:
                logger.debug(f"[RADAR WRITE NOTICE] {re_err}")

            # Run periodic AWS hygiene check every 30s (GC + log truncation)
            if iteration % 3 == 0:
                run_aws_hygiene_check()

            # Sleep remaining interval to maintain 10-12s continuous cycle
            sleep_time = max(2.0, 10.0 - elapsed_loop)
            time.sleep(sleep_time)

    finally:
        ws_manager.stop()


def main():
    parser = argparse.ArgumentParser(description="Kronos Strategy #3: Stalking Tiger Execution Daemon")
    parser.add_argument("--scan-once", action="store_true", help="Run a single bulk scan and output Top 5 Hot Prey")
    parser.add_argument("--paper", action="store_true", help="Run continuous real-time forward paper trading")
    parser.add_argument("--live", action="store_true", help="Run real money live trading on Binance USD(S)-M Futures")
    parser.add_argument("--quota", type=int, default=None, help="Stop after N consecutive trades (e.g. --quota 5)")
    parser.add_argument("--config", default="data/tiger_config.json", help="Path to config file")
    args = parser.parse_args()

    cfg = TigerMasterConfig.load(args.config)
    cfg.save(args.config)

    if args.scan_once:
        run_scan_once(cfg)
        return

    if args.live:
        target_quota = args.quota or 5
        logger.info(f"Launching Stalking Tiger in REAL CAPITAL LIVE TRADING mode with {target_quota}-trade quota...")
        run_realtime_paper_trading(cfg, is_paper=False, quota=target_quota)
        return

    if args.paper:
        lock_sock = None
        if os.getenv("KRONOS_DISABLE_INSTANCE_LOCK", "0") != "1":
            import socket
            lock_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                lock_sock.bind(("127.0.0.1", 7075))
                lock_sock.listen(1)
            except OSError:
                try:
                    lock_sock.close()
                except Exception:
                    pass
                logger.info("[SINGLE-INSTANCE] Another tiger_worker (--paper) is already running (lock port 7075). Standing down cleanly.")
                if os.getenv("KRONOS_SINGLE_INSTANCE_NO_SLEEP", "0") != "1":
                    time.sleep(60)
                return
        try:
            run_realtime_paper_trading(cfg, is_paper=True, quota=args.quota)
        finally:
            if lock_sock is not None:
                try:
                    lock_sock.close()
                except Exception:
                    pass
        return

    logger.info("Strategy #3 (Stalking Tiger) initialized. Run with --live --quota 5 for real money live trading or --paper.")


if __name__ == "__main__":
    main()
