"""
scripts/orderflow_trap_daemon.py — 24/7 Autonomous Daemon for BOT-12 (Orderflow Double-Trap & HVN Absorption).

Connects `OrderflowTrapWorker` to:
- Darwin natural-selection asset pool (`data/darwin_arena_state.json`)
- Binance 5m klines (Kronos shared cache + Binance Vision fallback)
- Kronos SQLite WAL `unified_trade_ledger.db` & JSONL Paper Trade Table (`unified_trades_ledger.jsonl`)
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
import urllib.error
import urllib.request

import pandas as pd

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from bots.orderflow_trap import OrderflowConfig, OrderflowTrapWorker
from ledger.writer import UnifiedLedgerWriter

logger = logging.getLogger("kronos.bot12_orderflow_daemon")

BINANCE_FAPI_KLINES = "https://fapi.binance.com/fapi/v1/klines"
BINANCE_VISION_KLINES = "https://data-api.binance.vision/api/v3/klines"
MAX_DARWIN_SYMBOLS = 3
CACHE_TTL_SECONDS = 180  # 3 min TTL -> <= 1 Binance weight/min across 3 symbols
BOT07_BASKET_EXCLUDE = ("BTCUSDT", "ETHUSDT", "XRPUSDT", "SOLUSDT", "LINKUSDT")


def fetch_5m_klines(symbol: str, limit: int = 60) -> pd.DataFrame:
    """
    Read-only public Binance USD-M Futures 5m klines via Kronos shared cache (180s TTL).
    Uses limit=60 (weight=1) with automatic 429/418 rate-limit guard & Vision fallback.
    """
    raw: List[Any] = []
    try:
        from src.quant.shared_market_cache import get_shared_klines
        raw = get_shared_klines(symbol.upper(), interval="5m", limit=limit, ttl_seconds=CACHE_TTL_SECONDS, timeout=8) or []
    except Exception:
        raw = []

    if not raw:
        for base in (BINANCE_FAPI_KLINES, BINANCE_VISION_KLINES):
            try:
                url = f"{base}?symbol={symbol.upper()}&interval=5m&limit={limit}"
                req = urllib.request.Request(url, headers={"User-Agent": "Kronos-Bot12-ReadOnly/1.0"})
                with urllib.request.urlopen(req, timeout=8.0) as resp:
                    raw = json.loads(resp.read().decode("utf-8"))
                if raw:
                    break
            except urllib.error.HTTPError as he:
                if he.code in (418, 429):
                    raise RuntimeError(f"RATE_LIMIT_{he.code}") from he
                continue
            except Exception:
                continue

    if not raw:
        raise RuntimeError(f"Unable to fetch 5m klines for {symbol} from Binance endpoints.")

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
    worker: OrderflowTrapWorker,
    symbols: List[str],
    cycle_count: int,
    last_events: int,
) -> None:
    """Persist lightweight JSON heartbeat for Swarm Deck / BOT-12 Exclusive Dashboard."""
    os.makedirs(os.path.dirname(os.path.abspath(status_path)), exist_ok=True)
    fsm_states = {
        sym: {
            "setup_status": fsm.active_setup.status.value if fsm.active_setup else "SCANNING",
            "mode": fsm.active_setup.mode.value if fsm.active_setup else (fsm.last_signal_mode.value if fsm.last_signal_mode else "DUAL_MIRROR"),
            "swing_low": str(fsm.last_swing_low) if fsm.last_swing_low is not None else None,
            "hvn_level": str(fsm.last_hvn) if fsm.last_hvn is not None else None,
            "trap_count": fsm.last_trap_count,
            "entry": str(fsm.active_setup.entry_price) if fsm.active_setup else None,
            "sl": str(fsm.active_setup.stop_loss) if fsm.active_setup else None,
            "tp": str(fsm.active_setup.take_profit) if fsm.active_setup else None,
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
        "fsm_states": fsm_states,
    }
    tmp = f"{status_path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)
    os.replace(tmp, status_path)


def _load_b12_seen(path: str) -> Dict[str, str]:
    if not os.path.exists(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as f:
            raw = json.load(f)
        return {str(k).upper(): str(v) for k, v in (raw or {}).items() if v}
    except Exception:
        return {}


def _save_b12_seen(path: str, seen: Dict[str, str]) -> None:
    try:
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        tmp = f"{path}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(seen, f, indent=2)
        os.replace(tmp, path)
    except Exception as exc:
        logger.debug("BOT-12 watermark save notice: %s", exc)


def run_cycle(
    worker: OrderflowTrapWorker,
    fetcher: Callable[[str, int], pd.DataFrame] = fetch_5m_klines,
    fallback_symbols: Optional[List[str]] = None,
    watermark_path: Optional[str] = None,
) -> Dict[str, Any]:
    """Run one ultra-light O(1) Darwin-routed 5m cycle (closed bars only, persistent watermark)."""
    if watermark_path and not worker._last_bar_ts:
        worker._last_bar_ts.update(_load_b12_seen(watermark_path))
    symbols = worker.get_darwin_assets(
        fallback_symbols or ["ENAUSDT", "AAVEUSDT", "ORDIUSDT"],
        exclude_symbols=BOT07_BASKET_EXCLUDE,
    )[:MAX_DARWIN_SYMBOLS]
    total_events = 0
    errors: Dict[str, str] = {}
    for sym in symbols:
        try:
            df_raw = fetcher(sym, 60)
            # Strip forming unclosed 5m bar to prevent intra-bar repainting/lookahead
            df_5m = df_raw.iloc[:-1].reset_index(drop=True) if len(df_raw) > 8 else df_raw
            events = worker.step_incremental_df(sym, df_5m)
            total_events += len(events)
        except Exception as exc:
            errors[sym] = str(exc)
            logger.warning("BOT-12 cycle error on %s: %s", sym, exc)
            if "RATE_LIMIT_" in str(exc):
                logger.error("Binance rate limit guard triggered — halting cycle for 120s backoff.")
                time.sleep(120)
                break
    if watermark_path:
        _save_b12_seen(watermark_path, worker._last_bar_ts)
    return {"symbols": symbols, "events": total_events, "errors": errors}


def parse_args(argv: Optional[List[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Kronos 24/7 BOT-12 Orderflow Double-Trap & HVN Absorption Daemon")
    parser.add_argument("--live", action="store_true", help="Enable LIVE mode (fail-closed: AWS only)")
    parser.add_argument("--equity", default="10000", help="Initial paper/tracking equity in USDT")
    parser.add_argument("--poll-sec", type=int, default=60, help="Seconds between 24/7 scan cycles (default 60s)")
    parser.add_argument("--once", action="store_true", help="Run a single cycle and exit")
    parser.add_argument("--status-path", default=os.path.join(PROJECT_ROOT, "logs", "bot12_orderflow_status.json"))
    parser.add_argument("--watermark-path", default=os.path.join(PROJECT_ROOT, "logs", "bot12_last_seen.json"))
    return parser.parse_args(argv)


def main(argv: Optional[List[str]] = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
    args = parse_args(argv)
    mode = "LIVE" if args.live else "PAPER"
    ledger = UnifiedLedgerWriter(start_async_worker=True)
    worker = OrderflowTrapWorker(ledger=ledger, config=OrderflowConfig(), mode=mode, account_equity=Decimal(args.equity))

    stop_flag = {"stop": False}

    def _handle_signal(_signum: int, _frame: Any) -> None:
        stop_flag["stop"] = True

    signal.signal(signal.SIGINT, _handle_signal)
    signal.signal(signal.SIGTERM, _handle_signal)

    cycle = 0
    logger.info("Starting BOT-12 OrderflowTrap 24/7 daemon | mode=%s | poll=%ss", mode, args.poll_sec)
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
        logger.info("BOT-12 OrderflowTrap daemon stopped cleanly.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
