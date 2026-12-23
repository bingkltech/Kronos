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
from ledger.writer import UnifiedLedgerWriter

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


def fetch_binance_klines(symbol: str, timeframe: str, limit: int = 120) -> pd.DataFrame:
    """Fetch OHLCV klines via Kronos shared cache with automatic Binance Vision fallback."""
    interval = TF_TO_BINANCE.get(timeframe, timeframe.lower())
    raw: List[Any] = []
    try:
        from src.quant.shared_market_cache import get_shared_klines
        raw = get_shared_klines(symbol.upper(), interval=interval, limit=limit, ttl_seconds=60, timeout=8) or []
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


def write_status_heartbeat(
    status_path: str,
    worker: OneModelWorker,
    symbols: List[str],
    cycle_count: int,
    last_events: int,
) -> None:
    """Persist lightweight JSON heartbeat for Swarm Deck / WebUI monitoring."""
    os.makedirs(os.path.dirname(os.path.abspath(status_path)), exist_ok=True)
    active = {
        sym: {
            "context": fsm.context_state.value,
            "chain_stage": fsm.chain_stage.value,
            "setup_status": fsm.active_setup.status.value if fsm.active_setup else "NONE",
            "entry_path": fsm.active_setup.entry_path if fsm.active_setup else None,
        }
        for sym, fsm in worker._fsms.items()
    }
    payload = {
        "bot_id": worker.bot_id,
        "mode": worker.mode,
        "updated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "cycle_count": cycle_count,
        "account_equity": str(worker.account_equity),
        "darwin_symbols": symbols,
        "last_cycle_events": last_events,
        "fsm_states": active,
    }
    tmp = f"{status_path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    os.replace(tmp, status_path)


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
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        payload = {f"{sym}|{tf}": ts for (sym, tf), ts in seen.items()}
        tmp = f"{path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, indent=2)
        os.replace(tmp, path)
    except Exception as exc:
        logger.debug("OneModel watermark save notice: %s", exc)


def run_cycle(
    worker: OneModelWorker,
    fetcher: Callable[[str, str, int], pd.DataFrame] = fetch_binance_klines,
    fallback_symbols: Optional[List[str]] = None,
    seed_new_symbols: bool = True,
    watermark_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Run one complete Darwin-routed scan & FSM evaluation cycle across all active symbols.

    Zero-Lookahead / Zero-Fake-History Invariants:
    - Strips the currently forming unclosed bar (`iloc[:-1]`) before signal evaluation.
    - On first encounter of a symbol, seeds `_last_seen_ts` to the latest closed bar so
      restarts and Darwin rotations never emit months of historical trades as live paper PnL.
    """
    if watermark_path and not worker._last_seen_ts:
        worker._last_seen_ts.update(_load_last_seen(watermark_path))

    symbols = worker.get_darwin_assets(fallback_symbols or ["BTCUSDT", "ETHUSDT", "SOLUSDT"])
    total_events = 0
    errors: Dict[str, str] = {}

    for sym in symbols:
        try:
            htf_raw = fetcher(sym, worker.config.htf, 60)
            mtf_raw = fetcher(sym, worker.config.mtf, 120)
            ltf_raw = fetcher(sym, worker.config.ltf, 180)
            # Strip forming unclosed candle to guarantee zero intra-bar repainting/lookahead
            htf_df = htf_raw.iloc[:-1].reset_index(drop=True) if len(htf_raw) > 4 else htf_raw
            mtf_df = mtf_raw.iloc[:-1].reset_index(drop=True) if len(mtf_raw) > 4 else mtf_raw
            ltf_df = ltf_raw.iloc[:-1].reset_index(drop=True) if len(ltf_raw) > 4 else ltf_raw

            sym_u = sym.upper()
            if seed_new_symbols and (sym_u, "LTF") not in worker._last_seen_ts and len(ltf_df) > 0:
                if len(htf_df) > 0:
                    worker._last_seen_ts[(sym_u, "HTF")] = str(htf_df["timestamp"].iloc[-1])
                if len(mtf_df) > 0:
                    worker._last_seen_ts[(sym_u, "MTF")] = str(mtf_df["timestamp"].iloc[-1])
                worker._last_seen_ts[(sym_u, "LTF")] = str(ltf_df["timestamp"].iloc[-1])
                logger.info("Seeded live closed-bar watermark for %s @ %s (zero fake history replay)", sym_u, ltf_df["timestamp"].iloc[-1])
                continue

            events = worker.replay_frames(sym, htf_df, mtf_df, ltf_df)
            total_events += len(events)
        except Exception as exc:
            errors[sym] = str(exc)
            logger.warning("OneModel cycle error on %s: %s", sym, exc)

    if watermark_path:
        _save_last_seen(watermark_path, worker._last_seen_ts)
    return {"symbols": symbols, "events": total_events, "errors": errors}


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Kronos 24/7 One Model For Life (MTF FVG Chain) Daemon")
    parser.add_argument("--live", action="store_true", help="Enable LIVE mode (fail-closed: AWS only)")
    parser.add_argument("--preset", default="VIDEO_DEFAULT", choices=["VIDEO_DEFAULT", "SWING_FRACTAL", "INTRADAY_FRACTAL"])
    parser.add_argument("--equity", default="10000", help="Initial paper/tracking equity in USDT")
    parser.add_argument("--poll-sec", type=int, default=60, help="Seconds between 24/7 scan cycles")
    parser.add_argument("--once", action="store_true", help="Run a single cycle and exit")
    parser.add_argument("--status-path", default=os.path.join(PROJECT_ROOT, "logs", "one_model_status.json"))
    parser.add_argument("--watermark-path", default=os.path.join(PROJECT_ROOT, "logs", "one_model_last_seen.json"))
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
        enable_max_sl_guard=not strict_mode,
        max_sl_pct=Decimal("0.08"),
        enable_erl_cap=not strict_mode,
        enable_pending_expiry=not strict_mode,
        max_pending_bars=12,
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
            res = run_cycle(worker, watermark_path=args.watermark_path)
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
