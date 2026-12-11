"""
bots/orderflow_trap/agg_bubble_detector.py — Aggressor Volume Bubble, 5m Swing & HVN Detector for BOT-12.

Strict `decimal.Decimal` financial math (AGENTS.md Invariant #1).
Detects:
- 5m fractal swing highs/lows and High Volume Nodes (HVN).
- Large aggressive buy/sell prints ("Big Buyer" / "Big Seller" volume bubbles).
- Double-Failed Aggressor Absorption (`>= 2` large prints absorbed at a key level).
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import pandas as pd

ZERO = Decimal("0")
Q6 = Decimal("0.000001")


def to_dec(val: Any, default: str = "0") -> Decimal:
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


class TrapMode(str, Enum):
    """Mirror-half trapped-aggressor strategy modes."""

    FAILED_BUYER_SHORT = "FAILED_BUYER_SHORT"  # Short · Buyers Fail 2x at 5m Swing Low
    HVN_ABSORPTION_LONG = "HVN_ABSORPTION_LONG"  # Long · Sellers Absorbed 2x at HVN Wall

    @property
    def side(self) -> str:
        return "SHORT" if self is TrapMode.FAILED_BUYER_SHORT else "LONG"


@dataclass(frozen=True)
class Bar5m:
    """Immutable Decimal 5m OHLCV bar with estimated buy/sell volume."""

    index: int
    timestamp: str
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    volume: Decimal
    buy_vol: Decimal
    sell_vol: Decimal

    @property
    def delta(self) -> Decimal:
        return self.buy_vol - self.sell_vol


@dataclass(frozen=True)
class VolumeBubble:
    """Aggressive orderflow print / bubble at a price level."""

    index: int
    timestamp: str
    price: Decimal
    buy_vol: Decimal
    sell_vol: Decimal
    is_big_trap: bool = False
    label: str = ""

    @property
    def total_vol(self) -> Decimal:
        return self.buy_vol + self.sell_vol


@dataclass(frozen=True)
class DoubleFailureSignal:
    """Detected >= 2 trapped aggressor prints at a key 5m swing / HVN level."""

    mode: TrapMode
    level: Decimal
    trap_count: int
    trap_extreme: Decimal
    trigger_price: Decimal
    timestamp: str
    bubbles: Tuple[VolumeBubble, ...]


def df_to_bars(df: pd.DataFrame) -> List[Bar5m]:
    """Convert an OHLCV DataFrame into Decimal `Bar5m` objects with buy/sell volume split."""
    cols = {c.lower(): c for c in df.columns}
    bars: List[Bar5m] = []
    for i in range(len(df)):
        o = to_dec(df[cols["open"]].iat[i])
        h = to_dec(df[cols["high"]].iat[i])
        l = to_dec(df[cols["low"]].iat[i])
        c = to_dec(df[cols["close"]].iat[i])
        v = to_dec(df[cols["volume"]].iat[i]) if "volume" in cols else Decimal("100")
        ts = str(df[cols["timestamp"]].iat[i]) if "timestamp" in cols else str(df.index[i])
        rng = h - l
        if rng > ZERO:
            buy_ratio = max(Decimal("0.1"), min(Decimal("0.9"), (c - l) / rng))
        else:
            buy_ratio = Decimal("0.5")
        buy_v = (v * buy_ratio).quantize(Q6, rounding=ROUND_HALF_UP)
        sell_v = (v - buy_v).quantize(Q6, rounding=ROUND_HALF_UP)
        bars.append(Bar5m(i, ts, o, h, l, c, v, buy_v, sell_v))
    return bars


def compute_atr(bars: Sequence[Bar5m], period: int = 14) -> Decimal:
    """Compute exact Decimal ATR over recent 5m bars."""
    if len(bars) < 2:
        return Decimal("0.001")
    trs: List[Decimal] = []
    window = bars[-max(period + 1, 2) :]
    for i in range(1, len(window)):
        cur, prev = window[i], window[i - 1]
        tr = max(cur.high - cur.low, abs(cur.high - prev.close), abs(cur.low - prev.close))
        trs.append(tr)
    if not trs:
        return Decimal("0.001")
    return (sum(trs, ZERO) / Decimal(len(trs))).quantize(Q6, rounding=ROUND_HALF_UP)


def find_key_levels(bars: Sequence[Bar5m], lookback: int = 24) -> Tuple[Optional[Decimal], Optional[Decimal]]:
    """
    Identify the recent 5m Swing Low (resistance on break/retest) and HVN Support level.
    Returns `(swing_low, hvn_price)`.
    """
    if len(bars) < 5:
        return (None, None)
    recent = bars[-lookback:]
    lows = [b.low for b in recent[:-2]]
    swing_low = min(lows) if lows else None

    # Volume profile binning for High Volume Node (HVN)
    buckets: Dict[Decimal, Decimal] = {}
    atr = compute_atr(recent)
    bin_size = max(atr * Decimal("0.25"), Decimal("0.0001"))
    for b in recent:
        mid = (b.high + b.low) / Decimal("2")
        bucket = (mid / bin_size).quantize(Decimal("1"), rounding=ROUND_HALF_UP) * bin_size
        buckets[bucket] = buckets.get(bucket, ZERO) + b.volume
    hvn_price = max(buckets.items(), key=lambda kv: kv[1])[0] if buckets else None
    return (swing_low, hvn_price)


def extract_bubbles_from_bars(bars: Sequence[Bar5m], vol_mult: Decimal = Decimal("1.35")) -> List[VolumeBubble]:
    """
    Derive aggressive orderflow bubbles from 5m bars when raw tick tape is unavailable.
    Flags bars with volume >= `vol_mult * median_vol` as big aggressor prints.
    """
    if not bars:
        return []
    vols = np.array([float(b.volume) for b in bars], dtype=float)
    med_vol = to_dec(float(np.median(vols))) if len(vols) else Decimal("1")
    thresh = med_vol * vol_mult

    bubbles: List[VolumeBubble] = []
    for b in bars:
        is_big = b.volume >= thresh and b.volume > ZERO
        price = b.high if b.buy_vol >= b.sell_vol else b.low
        lbl = ("BIG BUYER" if b.buy_vol >= b.sell_vol else "BIG SELLER") if is_big else ""
        bubbles.append(
            VolumeBubble(
                index=b.index,
                timestamp=b.timestamp,
                price=price,
                buy_vol=b.buy_vol,
                sell_vol=b.sell_vol,
                is_big_trap=is_big,
                label=lbl,
            )
        )
    return bubbles


def detect_double_failure(
    level: Decimal,
    bubbles: Sequence[VolumeBubble],
    last_price: Decimal,
    mode: TrapMode,
    tolerance: Decimal,
    min_trap_prints: int = 2,
    confirm_offset: Decimal = ZERO,
) -> Optional[DoubleFailureSignal]:
    """
    Core Unified Trapped-Aggressor Absorption Detector:
    - FAILED_BUYER_SHORT: >= 2 big buyer prints within `tolerance` of `level`,
      followed by `last_price < level - confirm_offset`.
    - HVN_ABSORPTION_LONG: >= 2 big seller prints within `tolerance` of `level`,
      followed by `last_price > level + confirm_offset`.
    """
    if tolerance <= ZERO or not bubbles:
        return None

    trapped: List[VolumeBubble] = []
    for b in bubbles:
        if not b.is_big_trap:
            continue
        if abs(b.price - level) > tolerance:
            continue
        if mode is TrapMode.FAILED_BUYER_SHORT and b.buy_vol >= b.sell_vol:
            trapped.append(b)
        elif mode is TrapMode.HVN_ABSORPTION_LONG and b.sell_vol >= b.buy_vol:
            trapped.append(b)

    if len(trapped) < min_trap_prints:
        return None

    if mode is TrapMode.FAILED_BUYER_SHORT:
        if last_price >= level - confirm_offset:
            return None
        trap_extreme = max(b.price for b in trapped)
    else:
        if last_price <= level + confirm_offset:
            return None
        trap_extreme = min(b.price for b in trapped)

    return DoubleFailureSignal(
        mode=mode,
        level=level,
        trap_count=len(trapped),
        trap_extreme=trap_extreme,
        trigger_price=last_price,
        timestamp=trapped[-1].timestamp,
        bubbles=tuple(trapped),
    )
