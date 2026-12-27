"""
src/quant/neon_twin_base.py — Shared Live-Trade Foundation Base for BOT-05 (NEON-5) & BOT-06 (NEON-6).

Enforces:
1. AGENTS.md Invariant #1: Strict Zero-Float Financial Math (decimal.Decimal).
2. AGENTS.md Invariant #2: Strict Tail-Slicing (<= 512 bars).
3. Lesson #16: Confirmed-Closed Candle Causality (drops live unclosed tip bar before signal evaluation).
4. Wilder's RMA Smoothing (alpha = 1/period) for ATR(14) and ADX(14) — matches TypeScript 1:1.
5. Persistent Per-Symbol Post-Exit Quarantine Cooldown Registry (Lessons #22 & #50).
"""

from __future__ import annotations

import datetime
import json
import os
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Tuple

NEON_CORE_UNIVERSE: Tuple[str, ...] = ("BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "LINKUSDT")
NEON_QUARANTINED_SYMBOLS: Tuple[str, ...] = ("DOGEUSDT", "1000PEPEUSDT", "ADAUSDT", "SUIUSDT", "XRPUSDT")
NEON_ALPHA_UTC_HOURS = {3, 4, 8, 9, 10, 11, 12, 16, 17, 18, 19, 20, 21}

ZERO = Decimal("0")
ONE = Decimal("1")
HUNDRED = Decimal("100")

WORKSPACE_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
DATA_DIR = os.path.join(WORKSPACE_ROOT, "data")


def dec(val: Any, fallback: str = "0") -> Decimal:
    if val is None or val == "":
        return Decimal(fallback)
    try:
        d = Decimal(str(val))
        return d if d.is_finite() else Decimal(fallback)
    except Exception:
        return Decimal(fallback)


def calc_ema(values: List[float], period: int) -> List[float]:
    if not values:
        return []
    k = 2.0 / (period + 1.0)
    out = [values[0]]
    for i in range(1, len(values)):
        out.append(values[i] * k + out[-1] * (1.0 - k))
    return out


def calc_wilder_rma(values: List[float], period: int) -> List[float]:
    n = len(values)
    if n == 0:
        return []
    out = [0.0] * n
    if n <= period:
        running = 0.0
        for i in range(n):
            running += values[i]
            out[i] = running / (i + 1)
        return out
    s = 0.0
    for i in range(period):
        s += values[i]
        out[i] = s / (i + 1)
    prev = s / period
    out[period - 1] = prev
    for i in range(period, n):
        prev = (prev * (period - 1) + values[i]) / period
        out[i] = prev
    return out


def calc_wilder_atr(candles: List[Dict[str, Any]], period: int = 14) -> List[float]:
    if not candles:
        return []
    tr: List[float] = []
    for i, c in enumerate(candles):
        h = float(c["high"])
        l = float(c["low"])
        if i == 0:
            tr.append(h - l)
        else:
            pc = float(candles[i - 1]["close"])
            tr.append(max(h - l, abs(h - pc), abs(l - pc)))
    return calc_wilder_rma(tr, period)


def calc_wilder_adx(candles: List[Dict[str, Any]], period: int = 14) -> List[float]:
    n = len(candles)
    if n == 0:
        return []
    if n <= period:
        return [20.0] * n
    tr = [float(candles[0]["high"]) - float(candles[0]["low"])]
    plus_dm = [0.0]
    minus_dm = [0.0]
    for i in range(1, n):
        h = float(candles[i]["high"])
        l = float(candles[i]["low"])
        ph = float(candles[i - 1]["high"])
        pl = float(candles[i - 1]["low"])
        pc = float(candles[i - 1]["close"])
        up = h - ph
        dn = pl - l
        plus_dm.append(up if (up > dn and up > 0.0) else 0.0)
        minus_dm.append(dn if (dn > up and dn > 0.0) else 0.0)
        tr.append(max(h - l, abs(h - pc), abs(l - pc)))

    sm_tr = calc_wilder_rma(tr, period)
    sm_plus = calc_wilder_rma(plus_dm, period)
    sm_minus = calc_wilder_rma(minus_dm, period)

    dx: List[float] = []
    for i in range(n):
        pdi = (100.0 * sm_plus[i] / sm_tr[i]) if sm_tr[i] > 0 else 0.0
        mdi = (100.0 * sm_minus[i] / sm_tr[i]) if sm_tr[i] > 0 else 0.0
        dx.append((100.0 * abs(pdi - mdi) / (pdi + mdi)) if (pdi + mdi) > 0 else 0.0)
    return calc_wilder_rma(dx, period)


def calc_rsi(closes: List[float], period: int = 14) -> List[float]:
    n = len(closes)
    out = [50.0] * n
    if n <= period:
        return out
    avg_gain = 0.0
    avg_loss = 0.0
    for i in range(1, n):
        diff = closes[i] - closes[i - 1]
        gain = diff if diff > 0 else 0.0
        loss = -diff if diff < 0 else 0.0
        if i <= period:
            avg_gain += gain / period
            avg_loss += loss / period
        else:
            avg_gain = (avg_gain * (period - 1) + gain) / period
            avg_loss = (avg_loss * (period - 1) + loss) / period
        if i >= period:
            out[i] = 100.0 if avg_loss == 0 else 100.0 - (100.0 / (1.0 + avg_gain / avg_loss))
    return out


def calc_rolling_vwap(candles: List[Dict[str, Any]], end_idx: int, window: int = 24) -> float:
    start = max(0, end_idx - window + 1)
    pv = 0.0
    vol = 0.0
    for i in range(start, end_idx + 1):
        tp = (float(candles[i]["high"]) + float(candles[i]["low"]) + float(candles[i]["close"])) / 3.0
        v = max(1e-6, float(candles[i].get("volume", 1.0)))
        pv += tp * v
        vol += v
    return (pv / vol) if vol > 0 else float(candles[end_idx]["close"])


def interval_to_ms(interval: str = "1h") -> int:
    norm = str(interval or "1h").strip().lower()
    if norm == "15m":
        return 15 * 60 * 1000
    if norm == "4h":
        return 4 * 3600 * 1000
    if norm == "1d":
        return 24 * 3600 * 1000
    return 3600 * 1000


def extract_bar_open_ms(bar: Dict[str, Any]) -> int:
    t = bar.get("time") or bar.get("open_time_ms") or bar.get("open_time") or 0
    try:
        t_int = int(float(t))
        if t_int > 100_000_000_000:
            return t_int
        if t_int > 0:
            return t_int * 1000
    except Exception:
        pass
    ts = str(bar.get("timestamp") or bar.get("open_time") or "").strip()
    if ts:
        try:
            dt = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            return int(dt.timestamp() * 1000)
        except Exception:
            pass
    return 0


def slice_confirmed_closed_candles(
    raw_candles: List[Dict[str, Any]],
    interval: str = "1h",
    require_closed: bool = True,
    now_utc: Optional[datetime.datetime] = None,
) -> Tuple[List[Dict[str, Any]], bool]:
    """
    Tail-slices <= 512 bars (AGENTS.md Invariant #2) and drops the live unclosed tip bar
    when require_closed=True (Lesson #16 — prevents intra-hour wick repainting).
    """
    tail = list(raw_candles[-513:])
    if len(tail) < 3:
        return tail[-512:], False
    now_dt = now_utc or datetime.datetime.now(datetime.timezone.utc)
    now_ms = int(now_dt.timestamp() * 1000)
    bar_ms = interval_to_ms(interval)
    last_open_ms = extract_bar_open_ms(tail[-1])
    is_unclosed = last_open_ms > 0 and now_ms < (last_open_ms + bar_ms - 1500)
    if require_closed and is_unclosed:
        return tail[:-1][-512:], True
    return tail[-512:], False


def get_session_label(utc_hour: int) -> str:
    if utc_hour in (3, 4):
        return "TOKYO_MOMENTUM (PRIME)"
    if 8 <= utc_hour <= 12:
        return "LONDON_EXPANSION (PRIME)"
    if 16 <= utc_hour <= 21:
        return "NY_CRYSTALLIZATION (PRIME)"
    if 13 <= utc_hour <= 15:
        return "US_OPEN_WHIPSAW (VETO)"
    if 5 <= utc_hour <= 7:
        return "PRE_LONDON_DEADZONE (VETO)"
    return "OVERNIGHT_ROLLOVER (VETO)"


def detect_closed_bar_knife_veto(
    closed_bar: Dict[str, Any],
    prev_bar: Dict[str, Any],
    atr_val: float,
) -> Tuple[bool, bool, str]:
    """
    Lightweight deterministic Anti-Knife / Anti-Squeeze detector on the confirmed closed bar.
    Returns (veto_long_knife, veto_short_squeeze, pattern_name).
    """
    o = float(closed_bar["open"])
    h = float(closed_bar["high"])
    l = float(closed_bar["low"])
    c = float(closed_bar["close"])
    po = float(prev_bar["open"])
    pc = float(prev_bar["close"])

    atr = max(1e-8, atr_val)
    body = abs(c - o)
    rng = max(1e-8, h - l)
    upper_wick = h - max(o, c)
    lower_wick = min(o, c) - l

    bear_engulf = (c < o) and (pc > po) and (o >= pc) and (c <= po) and (body >= 0.55 * atr)
    shooting_star = (upper_wick >= 2.0 * max(body, 0.12 * atr)) and (lower_wick <= 0.40 * rng) and (rng >= 0.65 * atr)
    bull_engulf = (c > o) and (pc < po) and (c >= po) and (o <= pc) and (body >= 0.55 * atr)
    hammer_pin = (lower_wick >= 2.0 * max(body, 0.12 * atr)) and (upper_wick <= 0.40 * rng) and (rng >= 0.65 * atr)

    if bear_engulf:
        return True, False, "BEARISH_ENGULFING"
    if shooting_star:
        return True, False, "SHOOTING_STAR"
    if bull_engulf:
        return False, True, "BULLISH_ENGULFING"
    if hammer_pin:
        return False, True, "HAMMER_PIN_BAR"
    return False, False, "CLEAR"


class PersistentCooldownLedger:
    """Persistent per-bot post-exit symbol quarantine ledger (Lessons #22 & #50)."""

    def __init__(self, filename: str):
        self.filepath = os.path.join(DATA_DIR, filename)
        self.cooldowns_until_ms: Dict[str, int] = {}
        self._load()

    def _load(self) -> None:
        if not os.path.exists(self.filepath):
            return
        try:
            with open(self.filepath, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                self.cooldowns_until_ms = {str(k).upper(): int(v) for k, v in data.items() if int(v) > 0}
        except Exception:
            self.cooldowns_until_ms = {}

    def _save(self) -> None:
        try:
            os.makedirs(os.path.dirname(self.filepath), exist_ok=True)
            tmp = self.filepath + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(self.cooldowns_until_ms, f, indent=2)
            os.replace(tmp, self.filepath)
        except Exception:
            pass

    def record_exit_cooldown(self, symbol: str, minutes: int, now_ms: Optional[int] = None) -> None:
        sym = str(symbol or "").strip().upper()
        if not sym or minutes <= 0:
            return
        base_ms = now_ms if now_ms is not None else int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
        self.cooldowns_until_ms[sym] = base_ms + int(minutes) * 60 * 1000
        self._save()

    def remaining_minutes(self, symbol: str, now_ms: Optional[int] = None) -> int:
        sym = str(symbol or "").strip().upper()
        base_ms = now_ms if now_ms is not None else int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
        until = self.cooldowns_until_ms.get(sym, 0)
        if until <= base_ms:
            return 0
        return int((until - base_ms + 59999) // 60000)


def compute_live_ratchet_stop(
    side: str,
    entry_price: Decimal,
    initial_stop_loss: Decimal,
    current_stop_loss: Decimal,
    peak_favorable_price: Decimal,
    be_lock_r_multiple: Decimal,
    be_fee_buffer_pct: Decimal,
    trail_start_r_multiple: Decimal,
    atr_price_units: Decimal,
    trail_atr_multiplier: Decimal = Decimal("1.00"),
) -> Tuple[Decimal, bool, Optional[str]]:
    """
    Pure Zero-Float 2-Stage Live Ratchet Evaluator (Lessons #18, #20, #41).
    Returns (recommended_stop_loss, should_update, stage_label).
    """
    is_long = str(side).upper() in ("BUY", "LONG")
    risk_dist = abs(entry_price - initial_stop_loss)
    if risk_dist <= ZERO or entry_price <= ZERO:
        return current_stop_loss, False, None

    fav_move = (peak_favorable_price - entry_price) if is_long else (entry_price - peak_favorable_price)
    if fav_move <= ZERO:
        return current_stop_loss, False, None

    fav_r = fav_move / risk_dist
    new_sl = current_stop_loss
    stage: Optional[str] = None

    if fav_r >= be_lock_r_multiple:
        buf_frac = be_fee_buffer_pct / HUNDRED
        be_sl = entry_price * (ONE + buf_frac) if is_long else entry_price * (ONE - buf_frac)
        if (is_long and be_sl > new_sl) or ((not is_long) and be_sl < new_sl):
            new_sl = be_sl
            stage = "STAGE_1_BE_FEE_LOCK"

    if fav_r >= trail_start_r_multiple and atr_price_units > ZERO:
        trail_dist = atr_price_units * trail_atr_multiplier
        trail_sl = (peak_favorable_price - trail_dist) if is_long else (peak_favorable_price + trail_dist)
        if (is_long and trail_sl > new_sl) or ((not is_long) and trail_sl < new_sl):
            new_sl = trail_sl
            stage = "STAGE_2_ATR_TRAIL"

    # Require meaningful improvement (>= 5 bps) before cancelling/replacing exchange algo SL
    improvement_bps = (abs(new_sl - current_stop_loss) / entry_price) * Decimal("10000")
    if stage is not None and improvement_bps >= Decimal("5"):
        return new_sl, True, stage
    return current_stop_loss, False, None
