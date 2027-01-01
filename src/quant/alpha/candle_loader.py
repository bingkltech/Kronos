"""
src/quant/alpha/candle_loader.py — Ring 0 (CORE_PHYSICS) Pure-Decimal Real Binance 1h OHLCV Loader.

Extracted from `self_play_gym.py` so active Ring 2 Pro-Trader engines (`genome_evolver.py`,
`sleeve1_paper_engine.py`) load real Binance candles in pure `Decimal` with zero PyTorch
or Ring 3 Legacy Neural Arena dependencies.
"""

from __future__ import annotations

import csv
from dataclasses import dataclass
import datetime
from decimal import Decimal, InvalidOperation
import glob
import os
from typing import Any, Dict, List, Optional, Sequence


ZERO = Decimal("0")

# Native crypto majors only (TradFi NVDAUSDT/TQQQUSDT excluded from crypto Gym per Lesson #56)
DEFAULT_GYM_CRYPTO_SYMBOLS = frozenset({"BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "LINKUSDT", "PEPEUSDT"})


def _dec(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


@dataclass(frozen=True)
class RealCandleBar:
    """Single real Binance OHLCV candle in strict Decimal."""
    timestamp_ms: int
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    volume: Decimal


def load_real_binance_candles(
    data_dir: str = "data",
    allowed_symbols: Optional[Sequence[str]] = None,
    max_bars: int = 4500,
) -> Dict[str, List[RealCandleBar]]:
    """
    Loads real Binance 1h OHLCV CSVs, preferring `data/alpha_history_2y/` and
    `data/alpha_history/` over short root snapshots when available.
    Strictly tail-slices to `[-max_bars:]` (AGENTS.md #2). Excludes TradFi perps.
    """
    allow = set(s.upper() for s in allowed_symbols) if allowed_symbols else set(DEFAULT_GYM_CRYPTO_SYMBOLS)
    datasets: Dict[str, List[RealCandleBar]] = {}
    search_dirs = [os.path.join(data_dir, "alpha_history_2y"), os.path.join(data_dir, "alpha_history"), data_dir]
    candidate_paths: Dict[str, str] = {}
    for d in search_dirs:
        if not os.path.isdir(d):
            continue
        for path in sorted(glob.glob(os.path.join(d, "binance_*_1h.csv"))):
            base = os.path.basename(path)
            parts = base.replace(".csv", "").split("_")
            if len(parts) < 3:
                continue
            sym = parts[1].upper()
            if sym not in allow or sym in candidate_paths:
                continue
            candidate_paths[sym] = path

    for sym, path in sorted(candidate_paths.items()):
        bars: List[RealCandleBar] = []
        try:
            with open(path, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    ts_raw = str(row.get("timestamps") or row.get("timestamp") or "").strip()
                    try:
                        dt = datetime.datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=datetime.timezone.utc)
                        ts_ms = int(dt.timestamp() * 1000)
                    except Exception:
                        continue
                    o = _dec(row.get("open"))
                    h = _dec(row.get("high"))
                    l = _dec(row.get("low"))
                    c = _dec(row.get("close"))
                    v = _dec(row.get("volume"))
                    if o <= ZERO or h <= ZERO or l <= ZERO or c <= ZERO or h < l:
                        continue
                    bars.append(RealCandleBar(timestamp_ms=ts_ms, open=o, high=h, low=l, close=c, volume=max(ZERO, v)))
        except Exception:
            continue
        if len(bars) >= 80:
            datasets[sym] = bars[-max_bars:]
    return datasets
