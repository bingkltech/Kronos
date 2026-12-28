"""
scripts/one_model_worker_daemon.py — 24/7 Autonomous Daemon for "One Model For Life" (MTF FVG Chain).

Connects `OneModelWorker` to:
- Darwin natural-selection asset routing (`data/darwin_arena_state.json`)
- Binance USD-M Futures public kline feeds (HTF / MTF / LTF)
- Kronos SQLite WAL `unified_trade_ledger` & APHA policy gate
- Fail-closed AWS-only LIVE execution guard (PAPER by default)
"""

from __future__ import annotations

import argparse
import datetime
from decimal import Decimal
import json
import logging
import os
import signal
import sys
import time
from typing import Any, Callable, Dict, List, Optional
import urllib.request

import pandas as pd

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from bots.one_model import OneModelWorker, StrategyConfig
from bots.one_model.fvg_detector import detect_fvgs, detect_swings, df_to_candles, evaluate_1d_macro_regime
from ledger.writer import UnifiedLedgerWriter

CONFIG_PATH = os.path.join(PROJECT_ROOT, "data", "one_model_config.json")

logger = logging.getLogger("kronos.one_model_daemon")

BINANCE_FAPI_KLINES = "https://fapi.binance.com/fapi/v1/klines"
BINANCE_VISION_KLINES = "https://data-api.binance.vision/api/v3/klines"
TF_TO_BINANCE = {
    "1M": "1M",
    "1W": "1w",
    "1D": "1d",
    "4H": "4h",
    "1H": "1h",
    "15m": "15m",
}


TF_CACHE_TTL_SEC = {
    "1M": 7200,
    "1W": 3600,
    "1D": 1800,
    "4H": 600,
    "1H": 300,
    "15m": 90,
}


def fetch_binance_klines(symbol: str, timeframe: str, limit: int = 120) -> pd.DataFrame:
    """Fetch OHLCV klines via Kronos shared cache with timeframe-aware TTL (low REST weight)."""
    interval = TF_TO_BINANCE.get(timeframe, timeframe.lower())
    ttl = TF_CACHE_TTL_SEC.get(timeframe, 300)
    raw: List[Any] = []
    try:
        from src.quant.shared_market_cache import get_shared_klines
        raw = get_shared_klines(symbol.upper(), interval=interval, limit=limit, ttl_seconds=ttl, timeout=8) or []
    except Exception:
        raw = []

    if not raw:
        for base in (BINANCE_FAPI_KLINES, BINANCE_VISION_KLINES):
            try:
                url = f"{base}?symbol={symbol.upper()}&interval={interval}&limit={limit}"
                req = urllib.request.Request(url, headers={"User-Agent": "Kronos-OneModel/1.0"})
                with urllib.request.urlopen(req, timeout=10.0) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                if raw:
                    break
            except Exception:
                continue

    if not raw:
        raise RuntimeError(f"Unable to fetch {interval} klines for {symbol} from Binance endpoints.")

    rows = []
    for k in raw:
        ts = datetime.datetime.fromtimestamp(int(k[0]) / 1000.0, tz=datetime.timezone.utc).isoformat()
        rows.append(
            {
                "timestamp": ts,
                "open": str(k[1]),
                "high": str(k[2]),
                "low": str(k[3]),
                "close": str(k[4]),
                "volume": str(k[5]),
            }
        )
    return pd.DataFrame(rows)


def _atomic_write_json(path: str, payload: Any) -> None:
    """Windows-safe atomic JSON write with brief retry on concurrent reader locks."""
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = f"{path}.{os.getpid()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    for attempt in range(4):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt < 3:
                time.sleep(0.05 * (attempt + 1))
            else:
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(payload, f, indent=2)
                try:
                    os.remove(tmp)
                except OSError:
                    pass


def write_status_heartbeat(
    status_path: str,
    worker: OneModelWorker,
    symbols: List[str],
    cycle_count: int,
    last_events: int,
) -> None:
    """Persist rich JSON heartbeat for BOT-11 Dashboard & Swarm Deck."""
    os.makedirs(os.path.dirname(os.path.abspath(status_path)), exist_ok=True)
    active = {}
    for sym, fsm in worker._fsms.items():
        macro = worker._macro_1d_cache.get(sym, {})
        setup = fsm.active_setup
        active[sym] = {
            "context": fsm.context_state.value,
            "bias": fsm.bias.value if fsm.bias else None,
            "chain_stage": fsm.chain_stage.value,
            "erl_price": str(fsm.erl_price) if fsm.erl_price is not None else None,
            "htf_fvg": (
                {
                    "id": fsm.htf_fvg.fvg_id,
                    "bottom": str(fsm.htf_fvg.bottom),
                    "top": str(fsm.htf_fvg.top),
                    "bias": fsm.htf_fvg.bias.value,
                }
                if fsm.htf_fvg
                else None
            ),
            "setup_status": setup.status.value if setup else "NONE",
            "entry_path": setup.entry_path if setup else None,
            "breakeven_locked": bool(setup.breakeven_locked) if setup else False,
            "plan": (
                {
                    "entry": str(setup.plan.entry_price),
                    "sl": str(setup.plan.stop_loss),
                    "tp": str(setup.plan.take_profit),
                    "sl_pct": str(setup.plan.sl_pct),
                    "size": str(setup.plan.position_size),
                }
                if setup
                else None
            ),
            "macro_1d": {
                "trend_bias": macro.get("trend_bias", "NEUTRAL"),
                "er14": str(macro.get("er14", "0")),
                "ema50": str(macro.get("ema50", "0")),
                "close": str(macro.get("close", "0")),
            },
        }
    payload = {
        "bot_id": worker.bot_id,
        "mode": worker.mode,
        "preset": f"{worker.config.htf}/{worker.config.mtf}/{worker.config.ltf}",
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "cycle_count": cycle_count,
        "account_equity": str(worker.account_equity),
        "darwin_symbols": symbols,
        "last_cycle_events": last_events,
        "fsm_states": active,
    }
    _atomic_write_json(status_path, payload)


def _apply_live_config_overrides(worker: OneModelWorker, config_path: str = CONFIG_PATH) -> None:
    """Hot-reload live dials from data/one_model_config.json so WebUI controls actually take effect."""
    if not os.path.exists(config_path):
        return
    try:
        with open(config_path, "r", encoding="utf-8") as f:
            raw = json.load(f) or {}
        cfg = worker.config
        if "risk_pct" in raw:
            cfg.risk_pct = Decimal(str(raw["risk_pct"])) / Decimal("100") if float(raw["risk_pct"]) > 0.2 else Decimal(str(raw["risk_pct"]))
        if "reward_multiple" in raw:
            cfg.reward_multiple = Decimal(str(raw["reward_multiple"]))
        if "max_sl_pct" in raw:
            v = float(raw["max_sl_pct"])
            cfg.max_sl_pct = Decimal(str(v / 100.0 if v > 0.5 else v))
        if "min_sl_pct" in raw:
            v = float(raw["min_sl_pct"])
            cfg.min_sl_pct = Decimal(str(v / 100.0 if v > 0.2 else v))
        if "max_pending_bars" in raw:
            cfg.max_pending_bars = max(4, min(48, int(raw["max_pending_bars"])))
        if "sl_atr_buffer_mult" in raw:
            cfg.sl_atr_buffer_mult = Decimal(str(raw["sl_atr_buffer_mult"]))
        if "breakeven_trigger_r" in raw:
            cfg.breakeven_trigger_r = Decimal(str(raw["breakeven_trigger_r"]))
        if "min_1d_efficiency_ratio" in raw:
            cfg.min_1d_efficiency_ratio = Decimal(str(raw["min_1d_efficiency_ratio"]))
        if "require_1d_trend_alignment" in raw:
            cfg.require_1d_trend_alignment = bool(raw["require_1d_trend_alignment"])
        if "allow_path_a" in raw:
            cfg.allow_path_a = bool(raw["allow_path_a"])
        if "allow_path_b" in raw:
            cfg.allow_path_b = bool(raw["allow_path_b"])
    except Exception as exc:
        logger.debug("BOT-11 config hot-reload notice: %s", exc)


def _load_last_seen(path: str) -> Dict[tuple[str, str], str]:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        out: Dict[tuple[str, str], str] = {}
        for k, v in (raw or {}).items():
            if "|" in k and v:
                sym, tf = k.split("|", 1)
                out[(sym.upper(), tf)] = str(v)
        return out
    except Exception:
        return {}


def _save_last_seen(path: str, seen: Dict[tuple[str, str], str]) -> None:
    try:
        payload = {f"{sym}|{tf}": ts for (sym, tf), ts in seen.items()}
        _atomic_write_json(path, payload)
    except Exception as exc:
        logger.debug("OneModel watermark save notice: %s", exc)


def run_cycle(
    worker: OneModelWorker,
    fetcher: Callable[[str, str, int], pd.DataFrame] = fetch_binance_klines,
    fallback_symbols: Optional[List[str]] = None,
    seed_new_symbols: bool = True,
    watermark_path: Optional[str] = None,
    include_fallbacks: bool = False,
    fsm_state_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Run one complete Darwin-routed scan & FSM evaluation cycle across all active symbols.

    Zero-Lookahead / Zero-Fake-History Invariants:
    - Strips the currently forming unclosed bar (`iloc[:-1]`) before signal evaluation.
    - On first encounter of a symbol, seeds `_last_seen_ts` to the latest closed bar so
      restarts and Darwin rotations never emit months of historical trades as live paper PnL.
    """
    _apply_live_config_overrides(worker)
    if fsm_state_path and not worker._fsms:
        worker.load_fsm_state(fsm_state_path)
    if watermark_path and not worker._last_seen_ts:
        worker._last_seen_ts.update(_load_last_seen(watermark_path))

    symbols = worker.get_darwin_assets(
        fallback_symbols
        or [
            "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
            "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "AAVEUSDT", "RENDERUSDT",
        ],
        include_fallbacks=include_fallbacks,
    )
    total_events = 0
    errors: Dict[str, str] = {}

    for sym in symbols:
        try:
            htf_raw = fetcher(sym, worker.config.htf, 60)
            mtf_raw = fetcher(sym, worker.config.mtf, 120)
            ltf_raw = fetcher(sym, worker.config.ltf, 180)
            d1_raw = fetcher(sym, "1D", 80) if worker.config.htf != "1D" else htf_raw
            # Strip forming unclosed candle to guarantee zero intra-bar repainting/lookahead
            htf_df = htf_raw.iloc[:-1].reset_index(drop=True) if len(htf_raw) > 4 else htf_raw
            mtf_df = mtf_raw.iloc[:-1].reset_index(drop=True) if len(mtf_raw) > 4 else mtf_raw
            ltf_df = ltf_raw.iloc[:-1].reset_index(drop=True) if len(ltf_raw) > 4 else ltf_raw
            d1_df = d1_raw.iloc[:-1].reset_index(drop=True) if len(d1_raw) > 4 else d1_raw

            sym_u = sym.upper()
            worker._macro_1d_cache[sym_u] = evaluate_1d_macro_regime(d1_df)
            fsm = worker.get_fsm(sym_u)
            # Bootstrap HTF CONTEXT_ACTIVE from already-mitigated closed HTF FVGs (fixes 30d/7d deadlock!)
            if len(htf_df) >= 4:
                fsm.bootstrap_htf_context(
                    df_to_candles(htf_df),
                    detect_fvgs(htf_df, worker.config.htf),
                    detect_swings(htf_df, left=2, right=2),
                )

            if seed_new_symbols and (sym_u, "LTF") not in worker._last_seen_ts and len(ltf_df) > 0:
                if len(htf_df) > 0:
                    worker._last_seen_ts[(sym_u, "HTF")] = str(htf_df["timestamp"].iloc[-1])
                if len(mtf_df) > 0:
                    worker._last_seen_ts[(sym_u, "MTF")] = str(mtf_df["timestamp"].iloc[-1])
                worker._last_seen_ts[(sym_u, "LTF")] = str(ltf_df["timestamp"].iloc[-1])
                logger.info("Seeded live closed-bar watermark for %s @ %s (HTF context=%s)", sym_u, ltf_df["timestamp"].iloc[-1], fsm.context_state.value)
                continue

            events = worker.replay_frames(sym, htf_df, mtf_df, ltf_df, macro_1d_df=d1_df)
            total_events += len(events)
        except Exception as exc:
            errors[sym] = str(exc)
            logger.warning("OneModel cycle error on %s: %s", sym, exc)

    if watermark_path:
        _save_last_seen(watermark_path, worker._last_seen_ts)
    if fsm_state_path:
        worker.save_fsm_state(fsm_state_path)
    return {"symbols": symbols, "events": total_events, "errors": errors}


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Kronos 24/7 One Model For Life (MTF FVG Chain) Daemon")
    parser.add_argument("--live", action="store_true", help="Enable LIVE mode (fail-closed: AWS only)")
    parser.add_argument("--preset", default="SWING_FRACTAL", choices=["SWING_FRACTAL", "DAILY_SWING", "INTRADAY_FRACTAL", "VIDEO_DEFAULT"])
    parser.add_argument("--equity", default="10000", help="Initial paper/tracking equity in USDT")
    parser.add_argument("--poll-sec", type=int, default=60, help="Seconds between 24/7 scan cycles")
    parser.add_argument("--once", action="store_true", help="Run a single cycle and exit")
    parser.add_argument("--status-path", default=os.path.join(PROJECT_ROOT, "logs", "one_model_status.json"))
    parser.add_argument("--watermark-path", default=os.path.join(PROJECT_ROOT, "logs", "one_model_last_seen.json"))
    parser.add_argument("--fsm-state-path", default=os.path.join(PROJECT_ROOT, "logs", "one_model_fsm_state.json"))
    parser.add_argument("--strict-video-mode", action="store_true", help="Disable production guardrails (8%% max SL, ERL cap, expiry, fee-adjusted R)")
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    args = parse_args(argv)
    mode = "LIVE" if args.live else "PAPER"
    strict_mode = bool(args.strict_video_mode)
    cfg = StrategyConfig.from_preset(
        args.preset,
        strict_video_mode=strict_mode,
        fee_adjusted_rr=not strict_mode,
        reward_multiple=Decimal("2.2") if not strict_mode else Decimal("2.0"),
        enable_max_sl_guard=not strict_mode,
        max_sl_pct=Decimal("0.08"),
        min_sl_pct=Decimal("0.008") if not strict_mode else Decimal("0"),
        sl_atr_buffer_mult=Decimal("0.50") if not strict_mode else Decimal("0"),
        breakeven_trigger_r=Decimal("1.2") if not strict_mode else Decimal("0"),
        require_1d_trend_alignment=not strict_mode,
        min_1d_efficiency_ratio=Decimal("0.25") if not strict_mode else Decimal("0"),
        enable_erl_cap=not strict_mode,
        enable_pending_expiry=not strict_mode,
        max_pending_bars=18,
        max_notional_usd=Decimal("50000"),
    )
    ledger = UnifiedLedgerWriter(start_async_worker=True)
    worker = OneModelWorker(ledger=ledger, config=cfg, mode=mode, account_equity=Decimal(args.equity))

    stop_flag = {"stop": False}

    def _handle_signal(_signum: int, _frame: Any) -> None:
        stop_flag["stop"] = True

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    cycle = 0
    logger.info(
        "Starting OneModelWorker 24/7 daemon | mode=%s | preset=%s | strict_video=%s | fee_adj_rr=%s | max_sl=8%% | poll=%ss",
        mode, args.preset, strict_mode, cfg.fee_adjusted_rr, args.poll_sec,
    )
    try:
        while not stop_flag["stop"]:
            cycle += 1
            res = run_cycle(
                worker,
                watermark_path=args.watermark_path,
                include_fallbacks=True,
                fsm_state_path=args.fsm_state_path,
            )
            write_status_heartbeat(args.status_path, worker, res["symbols"], cycle, res["events"])
            logger.info("Cycle #%d complete | symbols=%s | events=%d | errors=%d", cycle, res["symbols"], res["events"], len(res["errors"]))
            if args.once:
                break
            time.sleep(max(5, args.poll_sec))
    finally:
        ledger.close()
        logger.info("OneModelWorker daemon stopped cleanly.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
