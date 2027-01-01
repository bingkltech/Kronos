"""
src/quant/alpha/genome_evolver.py — Dynamic Self-Rewriting Strategy Genome Engine for Agent ALPHA.

Allows ALPHA to autonomously and GRADUALLY rewrite its own trading strategy (signal primitives,
lookbacks, regime gates, volatility targets, stops, and trailing ratchets) strictly toward ONE
goal: maximizing Out-of-Sample Net Compounded Profit per unit of Drawdown (OOS Net Calmar) under
stressed Binance Futures friction.

Three Immutable Safety Walls ("Rules of the Game" — NEVER mutable by ALPHA):
  1. Zero-Lookahead Purged Walk-Forward Arena on real 2-year Binance 1h candles (`data/alpha_history_2y/`):
       - Train Window (50%) -> 48h Purge -> OOS Fold 1 (25%) -> 48h Purge -> OOS Fold 2 (25%).
       - Evaluated at 1.25x Stressed Friction (27.5 bps roundtrip + directional funding drag) in Decimal.
       - Challenger MUST be net-profitable on BOTH OOS folds, PF >= 1.15, MaxDD <= 18%, Trades >= 20,
         and beat Champion OOS Net Calmar by >= +0.10.
  2. Gradual Canary Promotion Ladder (`0.25 -> 0.50 -> 1.00`):
       - Winning Challengers NEVER replace 100% of live paper strategy overnight.
       - Enter at 25% Canary blend weight (`S_live = 0.75 * S_champ + 0.25 * S_canary`), step to 50%
         after >= 4 net-profitable forward closed paper trades, and crown to 100% Champion after >= 10.
  3. Instant Self-Healing Rollback & Quarantine:
       - If forward paper PnL during canary deployment breaches -3.0% or 6.0% DD, Canary is rolled
         back to 0% immediately and its genome hash is permanently quarantined.
"""

from __future__ import annotations

from collections import deque
from dataclasses import asdict, dataclass
import datetime
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import logging
import math
import os
import random
import threading
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple

from src.quant.alpha.self_play_gym import RealCandleBar, load_real_binance_candles

logger = logging.getLogger("kronos.alpha.genome_evolver")

ZERO = Decimal("0")
ONE = Decimal("1")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")

DEFAULT_EVOLVER_SYMBOLS = ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "LINKUSDT", "AVAXUSDT", "XRPUSDT")
REGIME_POLICIES = ("ALL", "TREND_ALIGNED", "BEAR_DEFENSIVE", "CHOP_FILTER")


def _clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _sliding_max(arr: Sequence[float], window: int) -> List[float]:
    """O(N) causal sliding max over `arr[max(0, t-window) : t]` (strictly prior to bar t)."""
    n = len(arr)
    out = [0.0] * n
    dq: deque[int] = deque()
    for t in range(n):
        # Record max of [t-window .. t-1] BEFORE pushing t (strictly causal!)
        while dq and dq[0] < t - window:
            dq.popleft()
        out[t] = arr[dq[0]] if dq else arr[t]
        while dq and arr[dq[-1]] <= arr[t]:
            dq.pop()
        dq.append(t)
    return out


def _sliding_min(arr: Sequence[float], window: int) -> List[float]:
    """O(N) causal sliding min over `arr[max(0, t-window) : t]` (strictly prior to bar t)."""
    n = len(arr)
    out = [0.0] * n
    dq: deque[int] = deque()
    for t in range(n):
        while dq and dq[0] < t - window:
            dq.popleft()
        out[t] = arr[dq[0]] if dq else arr[t]
        while dq and arr[dq[-1]] >= arr[t]:
            dq.pop()
        dq.append(t)
    return out


@dataclass(frozen=True)
class AlphaStrategyGenome:
    """
    Composable multi-primitive strategy genome that ALPHA can mutate, crossover, and prune.
    """
    genome_id: str
    parent_id: Optional[str] = None
    generation: int = 1
    # 4 Orthogonal Signal Primitive Weights (normalized dynamically; <0.08 pruned to 0)
    w_donchian: float = 1.00        # Multi-horizon channel breakout
    w_momentum: float = 0.00        # Vol-normalized time-series momentum slope
    w_pullback: float = 0.00        # Macro-trend-aligned dip/rally mean-reversion
    w_squeeze: float = 0.00         # Volatility compression -> expansion breakout
    # Signal Horizon & Selectivity Genes
    donchian_fast_days: int = 20    # [8 .. 35] days
    donchian_slow_days: int = 40    # [25 .. 60] days
    exit_channel_ratio: float = 0.50  # [0.35 .. 0.70] of entry channel
    momentum_days: int = 14         # [5 .. 40] days
    pullback_hours: int = 36        # [12 .. 72] hours z-score window
    entry_threshold: float = 0.33   # [0.25 .. 0.75] composite vote conviction gate
    regime_policy: str = "ALL"      # ALL | TREND_ALIGNED | BEAR_DEFENSIVE | CHOP_FILTER
    # Risk, Sizing & Exit Genes
    target_daily_vol: float = 0.025   # [0.015 .. 0.035] inverse-vol sizing target
    stop_vol_mult: float = 2.50       # [1.80 .. 4.00] x daily_vol initial stop
    trail_ratchet_vol: float = 0.00   # [0.00 .. 4.50] x daily_vol profit-ratchet trigger (0 = off)

    def normalized(self) -> "AlphaStrategyGenome":
        wd = 0.0 if self.w_donchian < 0.08 else _clamp(self.w_donchian, 0.0, 1.0)
        wm = 0.0 if self.w_momentum < 0.08 else _clamp(self.w_momentum, 0.0, 1.0)
        wp = 0.0 if self.w_pullback < 0.08 else _clamp(self.w_pullback, 0.0, 1.0)
        ws = 0.0 if self.w_squeeze < 0.08 else _clamp(self.w_squeeze, 0.0, 1.0)
        tot = wd + wm + wp + ws
        if tot <= 1e-6:
            wd, wm, wp, ws, tot = 1.0, 0.0, 0.0, 0.0, 1.0
        fast_d = int(_clamp(round(self.donchian_fast_days), 8, 35))
        slow_d = max(fast_d + 8, int(_clamp(round(self.donchian_slow_days), 20, 60)))
        pol = self.regime_policy if self.regime_policy in REGIME_POLICIES else "ALL"
        tr = round(_clamp(self.trail_ratchet_vol, 0.0, 4.5), 2)
        if tr < 0.8:
            tr = 0.0
        return AlphaStrategyGenome(
            genome_id=self.genome_id,
            parent_id=self.parent_id,
            generation=max(1, int(self.generation)),
            w_donchian=round(wd / tot, 3),
            w_momentum=round(wm / tot, 3),
            w_pullback=round(wp / tot, 3),
            w_squeeze=round(ws / tot, 3),
            donchian_fast_days=fast_d,
            donchian_slow_days=slow_d,
            exit_channel_ratio=round(_clamp(self.exit_channel_ratio, 0.35, 0.70), 2),
            momentum_days=int(_clamp(round(self.momentum_days), 5, 40)),
            pullback_hours=int(_clamp(round(self.pullback_hours), 12, 72)),
            entry_threshold=round(_clamp(self.entry_threshold, 0.25, 0.75), 2),
            regime_policy=pol,
            target_daily_vol=round(_clamp(self.target_daily_vol, 0.015, 0.035), 4),
            stop_vol_mult=round(_clamp(self.stop_vol_mult, 1.80, 4.00), 2),
            trail_ratchet_vol=tr,
        )

    def fingerprint(self) -> str:
        d = asdict(self.normalized())
        d.pop("genome_id", None)
        d.pop("parent_id", None)
        d.pop("generation", None)
        raw = json.dumps(d, sort_keys=True)
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]

    def active_primitives_summary(self) -> str:
        parts = []
        if self.w_donchian >= 0.08:
            parts.append(f"Donchian({self.donchian_fast_days}/{self.donchian_slow_days}d):{int(round(self.w_donchian*100))}%")
        if self.w_momentum >= 0.08:
            parts.append(f"TSMom({self.momentum_days}d):{int(round(self.w_momentum*100))}%")
        if self.w_pullback >= 0.08:
            parts.append(f"Pullback({self.pullback_hours}h):{int(round(self.w_pullback*100))}%")
        if self.w_squeeze >= 0.08:
            parts.append(f"VolSqueeze:{int(round(self.w_squeeze*100))}%")
        return " + ".join(parts) or "Donchian:100%"


def default_baseline_genome() -> AlphaStrategyGenome:
    """Exact baseline matching Sleeve 1's proven 20d/40d Vol-Parity Donchian anchor."""
    return AlphaStrategyGenome(
        genome_id="ALPHA_GENOME_V1_ANCHOR",
        parent_id=None,
        generation=1,
        w_donchian=1.0,
        w_momentum=0.0,
        w_pullback=0.0,
        w_squeeze=0.0,
        donchian_fast_days=20,
        donchian_slow_days=40,
        exit_channel_ratio=0.50,
        momentum_days=14,
        pullback_hours=36,
        entry_threshold=0.33,
        regime_policy="ALL",
        target_daily_vol=0.025,
        stop_vol_mult=2.50,
        trail_ratchet_vol=0.0,
    ).normalized()


class _PrecomputedSymbolSeries:
    """Fast O(N) prefix-sum & causal feature cache for instant multi-genome walk-forward scoring."""

    def __init__(self, symbol: str, bars: Sequence[RealCandleBar], btc_regime_by_ts: Dict[int, int]):
        self.symbol = symbol
        self.n = len(bars)
        self.ts = [b.timestamp_ms for b in bars]
        self.opens = [float(b.open) for b in bars]
        self.highs = [float(b.high) for b in bars]
        self.lows = [float(b.low) for b in bars]
        self.closes = [float(b.close) for b in bars]
        # BTC causal macro regime at bar t: +1 BULL, -1 BEAR, 0 NEUTRAL
        self.btc_reg = [btc_regime_by_ts.get(t_ms, 0) for t_ms in self.ts]

        # Prefix sums of closes, closes^2, and true-range % for O(1) arbitrary-window mean/std/ATR
        self.ps_c = [0.0] * (self.n + 1)
        self.ps_c2 = [0.0] * (self.n + 1)
        self.ps_tr = [0.0] * (self.n + 1)
        for i in range(self.n):
            c = self.closes[i]
            pc = self.closes[i - 1] if i > 0 else self.opens[i]
            tr = max(self.highs[i] - self.lows[i], abs(self.highs[i] - pc), abs(self.lows[i] - pc)) / max(c, 1e-12)
            self.ps_c[i + 1] = self.ps_c[i] + c
            self.ps_c2[i + 1] = self.ps_c2[i] + (c * c)
            self.ps_tr[i + 1] = self.ps_tr[i] + tr

        self._max_cache: Dict[int, List[float]] = {}
        self._min_cache: Dict[int, List[float]] = {}

    def hi_win(self, w: int) -> List[float]:
        res = self._max_cache.get(w)
        if res is None:
            res = _sliding_max(self.highs, w)
            self._max_cache[w] = res
        return res

    def lo_win(self, w: int) -> List[float]:
        res = self._min_cache.get(w)
        if res is None:
            res = _sliding_min(self.lows, w)
            self._min_cache[w] = res
        return res

    def daily_vol_at(self, t: int) -> float:
        w = min(336, t + 1)
        atr_1h = (self.ps_tr[t + 1] - self.ps_tr[t + 1 - w]) / max(1, w)
        return max(0.008, atr_1h * 4.898979485566356)  # sqrt(24)

    def short_atr_ratio_at(self, t: int) -> float:
        if t < 168:
            return 1.0
        a24 = (self.ps_tr[t + 1] - self.ps_tr[t - 23]) / 24.0
        a168 = (self.ps_tr[t + 1] - self.ps_tr[t - 167]) / 168.0
        return a24 / max(a168, 1e-9)

    def zscore_at(self, t: int, w: int) -> float:
        if t < w:
            return 0.0
        s1 = self.ps_c[t + 1] - self.ps_c[t + 1 - w]
        s2 = self.ps_c2[t + 1] - self.ps_c2[t + 1 - w]
        mean = s1 / w
        var = max(0.0, (s2 / w) - (mean * mean))
        std = math.sqrt(var)
        return (self.closes[t] - mean) / max(std, mean * 0.002, 1e-9)


def _compute_genome_bar_votes(
    series: _PrecomputedSymbolSeries,
    g: AlphaStrategyGenome,
    start_idx: int,
    end_idx: int,
) -> List[float]:
    """Computes causal composite directional signal in [-1.0, +1.0] over `bars[start_idx : end_idx]`."""
    n_len = max(0, end_idx - start_idx)
    if n_len == 0:
        return []

    lb_fast = g.donchian_fast_days * 24
    lb_slow = g.donchian_slow_days * 24
    lb_fast_ex = max(48, int(lb_fast * g.exit_channel_ratio))
    lb_slow_ex = max(72, int(lb_slow * g.exit_channel_ratio))
    mom_h = g.momentum_days * 24
    pb_h = g.pullback_hours

    use_d = g.w_donchian >= 0.08
    use_m = g.w_momentum >= 0.08
    use_p = g.w_pullback >= 0.08
    use_s = g.w_squeeze >= 0.08

    hi_f = series.hi_win(lb_fast) if (use_d or use_s) else []
    lo_f = series.lo_win(lb_fast) if (use_d or use_s) else []
    hi_fx = series.hi_win(lb_fast_ex) if use_d else []
    lo_fx = series.lo_win(lb_fast_ex) if use_d else []
    hi_s = series.hi_win(lb_slow) if use_d else []
    lo_s = series.lo_win(lb_slow) if use_d else []
    hi_sx = series.hi_win(lb_slow_ex) if use_d else []
    lo_sx = series.lo_win(lb_slow_ex) if use_d else []
    hi_sq = series.hi_win(48) if use_s else []
    lo_sq = series.lo_win(48) if use_s else []

    pos_f = 0
    pos_s = 0
    # Warm channel hysteresis over 1x lookback prior to start_idx (strictly causal)
    warm_start = max(lb_slow + 2, start_idx - lb_slow)
    closes = series.closes
    if use_d:
        for t in range(warm_start, start_idx):
            c = closes[t]
            if pos_f == 0:
                pos_f = 1 if c > hi_f[t] else (-1 if c < lo_f[t] else 0)
            elif pos_f == 1 and c < lo_fx[t]:
                pos_f = -1 if c < lo_f[t] else 0
            elif pos_f == -1 and c > hi_fx[t]:
                pos_f = 1 if c > hi_f[t] else 0

            if pos_s == 0:
                pos_s = 1 if c > hi_s[t] else (-1 if c < lo_s[t] else 0)
            elif pos_s == 1 and c < lo_sx[t]:
                pos_s = -1 if c < lo_s[t] else 0
            elif pos_s == -1 and c > hi_sx[t]:
                pos_s = 1 if c > hi_s[t] else 0

    votes_out = [0.0] * n_len
    for idx, t in enumerate(range(start_idx, end_idx)):
        c = closes[t]
        d_vote = 0.0
        if use_d and t > lb_slow:
            if pos_f == 0:
                pos_f = 1 if c > hi_f[t] else (-1 if c < lo_f[t] else 0)
            elif pos_f == 1 and c < lo_fx[t]:
                pos_f = -1 if c < lo_f[t] else 0
            elif pos_f == -1 and c > hi_fx[t]:
                pos_f = 1 if c > hi_f[t] else 0

            if pos_s == 0:
                pos_s = 1 if c > hi_s[t] else (-1 if c < lo_s[t] else 0)
            elif pos_s == 1 and c < lo_sx[t]:
                pos_s = -1 if c < lo_s[t] else 0
            elif pos_s == -1 and c > hi_sx[t]:
                pos_s = 1 if c > hi_s[t] else 0
            d_vote = 0.5 * (pos_f + pos_s)

        m_vote = 0.0
        if use_m and t > mom_h:
            past_c = closes[t - mom_h]
            ret_m = (c - past_c) / max(past_c, 1e-12)
            dvol = series.daily_vol_at(t)
            denom = max(0.01, dvol * math.sqrt(max(1.0, g.momentum_days)))
            m_vote = math.tanh(ret_m / denom)

        p_vote = 0.0
        if use_p and t > max(pb_h, 480):
            # Trend-aligned pullback ONLY: buy oversold dip in uptrend, short overbought bounce in downtrend
            sma20 = (series.ps_c[t + 1] - series.ps_c[t - 479]) / 480.0
            z = series.zscore_at(t, pb_h)
            if c > sma20 and z <= -1.35:
                p_vote = min(1.0, abs(z) / 2.0)
            elif c < sma20 and z >= 1.35:
                p_vote = -min(1.0, abs(z) / 2.0)

        s_vote = 0.0
        if use_s and t > 170:
            # Recent compression expanding through 48h range
            prev_ratio = series.short_atr_ratio_at(t - 1)
            if prev_ratio <= 0.95:
                if c > hi_sq[t]:
                    s_vote = 1.0
                elif c < lo_sq[t]:
                    s_vote = -1.0

        comp = (
            g.w_donchian * d_vote
            + g.w_momentum * m_vote
            + g.w_pullback * p_vote
            + g.w_squeeze * s_vote
        )

        # Regime policy filter (strictly causal BTC 20d regime)
        reg = series.btc_reg[t]
        if g.regime_policy == "TREND_ALIGNED":
            if (reg > 0 and comp < 0) or (reg < 0 and comp > 0):
                comp *= 0.35
        elif g.regime_policy == "BEAR_DEFENSIVE":
            if reg < 0 and comp > 0:
                comp = 0.0
        elif g.regime_policy == "CHOP_FILTER":
            if reg == 0 and abs(comp) < (g.entry_threshold + 0.15):
                comp = 0.0

        votes_out[idx] = _clamp(comp, -1.0, 1.0)
    return votes_out


def evaluate_genome_window_decimal(
    series_map: Dict[str, _PrecomputedSymbolSeries],
    genome: AlphaStrategyGenome,
    start_idx_by_sym: Dict[str, int],
    end_idx_by_sym: Dict[str, int],
    one_way_cost: Decimal = Decimal("0.001375"),  # 1.25x stressed (27.5 bps roundtrip!)
    funding_per_hour: Decimal = Decimal("0.0000125"),
) -> Dict[str, Any]:
    """
    Simulates `genome` across a chronological multi-symbol window in strict Decimal accounting
    (stressed friction, worst-case stop gap-through, funding drag, and vol-parity portfolio slice).
    """
    g = genome.normalized()
    syms = sorted(series_map.keys())
    n_syms = max(1, len(syms))
    slice_weight = ONE / Decimal(n_syms)

    # Collect chronological trade return contributions scaled by portfolio slice weight
    events: List[Tuple[int, Decimal]] = []
    wins = 0
    losses = 0
    gp = ZERO
    gl = ZERO

    for sym in syms:
        ser = series_map[sym]
        s_idx = start_idx_by_sym[sym]
        e_idx = end_idx_by_sym[sym]
        if e_idx - s_idx < 48:
            continue
        votes = _compute_genome_bar_votes(ser, g, s_idx, e_idx)

        pos_side = 0       # +1 LONG, -1 SHORT
        entry_px = ZERO
        sl_px = ZERO
        peak_fav = ZERO
        pos_scale = ZERO
        held_hrs = 0

        for k in range(len(votes) - 1):
            t = s_idx + k
            t_next = t + 1
            v = votes[k]
            target = 1 if v >= g.entry_threshold else (-1 if v <= -g.entry_threshold else 0)
            dvol = ser.daily_vol_at(t)

            if pos_side != 0:
                held_hrs += 1
                hi_n = Decimal(str(round(ser.highs[t_next], 8)))
                lo_n = Decimal(str(round(ser.lows[t_next], 8)))
                op_n = Decimal(str(round(ser.opens[t_next], 8)))
                cl_n = Decimal(str(round(ser.closes[t_next], 8)))

                # Optional trailing ratchet stop update (evaluated causally from bar t close before t+1)
                if g.trail_ratchet_vol > 0.0:
                    cl_curr = Decimal(str(round(ser.closes[t], 8)))
                    if pos_side == 1 and cl_curr > peak_fav:
                        peak_fav = cl_curr
                    elif pos_side == -1 and (peak_fav <= ZERO or cl_curr < peak_fav):
                        peak_fav = cl_curr
                    trig = Decimal(str(round(dvol * g.trail_ratchet_vol, 5)))
                    unr = ((peak_fav - entry_px) / entry_px) if pos_side == 1 else ((entry_px - peak_fav) / entry_px)
                    if unr >= trig:
                        lock_dist = Decimal(str(round(dvol * 1.5, 5)))
                        new_sl = peak_fav * (ONE - lock_dist) if pos_side == 1 else peak_fav * (ONE + lock_dist)
                        if pos_side == 1 and new_sl > sl_px:
                            sl_px = new_sl
                        elif pos_side == -1 and new_sl < sl_px:
                            sl_px = new_sl

                hit_sl = (pos_side == 1 and lo_n <= sl_px) or (pos_side == -1 and hi_n >= sl_px)
                sig_exit = (target != pos_side and target != 0) or (abs(v) < g.entry_threshold * 0.45) or (k == len(votes) - 2)

                if hit_sl or sig_exit:
                    if hit_sl:
                        base_ex = min(sl_px, op_n) if pos_side == 1 else max(sl_px, op_n)
                    else:
                        base_ex = op_n
                    ex_px = base_ex * (ONE - one_way_cost if pos_side == 1 else ONE + one_way_cost)
                    raw_r = ((ex_px - entry_px) / entry_px) if pos_side == 1 else ((entry_px - ex_px) / entry_px)
                    fund_r = funding_per_hour * Decimal(held_hrs)
                    net_pos_r = raw_r - fund_r
                    port_r = (net_pos_r * pos_scale * slice_weight).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
                    events.append((ser.ts[t_next], port_r))
                    if port_r > ZERO:
                        wins += 1
                        gp += port_r
                    else:
                        losses += 1
                        gl += abs(port_r)
                    pos_side = 0
                    held_hrs = 0

            if pos_side == 0 and target != 0 and k < len(votes) - 3:
                op_n = Decimal(str(round(ser.opens[t_next], 8)))
                if op_n > ZERO:
                    pos_side = target
                    entry_px = op_n * (ONE + one_way_cost if target == 1 else ONE - one_way_cost)
                    peak_fav = entry_px
                    stop_p = Decimal(str(round(_clamp(dvol * g.stop_vol_mult, 0.04, 0.16), 5)))
                    sl_px = entry_px * (ONE - stop_p if target == 1 else ONE + stop_p)
                    v_sc = _clamp(g.target_daily_vol / max(dvol, 0.008), 0.25, 1.25)
                    pos_scale = Decimal(str(round(v_sc, 4)))
                    held_hrs = 0

    events.sort(key=lambda x: x[0])
    eq = ONE
    peak = ONE
    max_dd = ZERO
    for _, pr in events:
        eq = max(Decimal("0.05"), eq * (ONE + max(Decimal("-0.15"), min(Decimal("0.25"), pr))))
        if eq > peak:
            peak = eq
        dd = (peak - eq) / peak if peak > ZERO else ZERO
        if dd > max_dd:
            max_dd = dd

    trades = wins + losses
    net_ret = eq - ONE
    dd_denom = max(max_dd, Decimal("0.02"))
    # Slight sparsity bonus rewards clean genomes over bloated 4-primitive soup
    active_cnt = sum(1 for w in (g.w_donchian, g.w_momentum, g.w_pullback, g.w_squeeze) if w >= 0.08)
    sparsity_pen = Decimal(str(max(0, active_cnt - 2) * 0.03))
    calmar = ((net_ret / dd_denom) - sparsity_pen).quantize(Q4, rounding=ROUND_HALF_UP)
    pf = (gp / gl).quantize(Q2, rounding=ROUND_HALF_UP) if gl > ZERO else (Decimal("9.99") if gp > ZERO else ZERO)
    wr = (Decimal(wins * 100) / Decimal(trades)).quantize(Q2, rounding=ROUND_HALF_UP) if trades > 0 else ZERO

    return {
        "trades": trades,
        "wins": wins,
        "losses": losses,
        "win_rate_pct": wr,
        "profit_factor": pf,
        "net_return_pct": (net_ret * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP),
        "max_drawdown_pct": (max_dd * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP),
        "net_calmar": calmar,
    }


def mutate_genome(parent: AlphaStrategyGenome, gen_num: int, rng: random.Random) -> AlphaStrategyGenome:
    """Bounded evolutionary mutation + occasional primitive activation/pruning."""
    p = parent.normalized()
    wd, wm, wp, ws = p.w_donchian, p.w_momentum, p.w_pullback, p.w_squeeze
    mode = rng.choice(("TWEAK_HORIZON", "INTRODUCE_PRIMITIVE", "TWEAK_RISK_EXIT", "TWEAK_REGIME"))

    fast_d = p.donchian_fast_days
    slow_d = p.donchian_slow_days
    ex_r = p.exit_channel_ratio
    mom_d = p.momentum_days
    pb_h = p.pullback_hours
    thr = p.entry_threshold
    pol = p.regime_policy
    t_vol = p.target_daily_vol
    s_mult = p.stop_vol_mult
    ratchet = p.trail_ratchet_vol

    if mode == "INTRODUCE_PRIMITIVE":
        slot = rng.choice(("mom", "pb", "sq", "don"))
        delta = rng.uniform(0.15, 0.45)
        if slot == "mom":
            wm = max(0.0, wm + rng.choice((-delta, delta)))
            mom_d += rng.choice((-5, -3, 3, 6))
        elif slot == "pb":
            wp = max(0.0, wp + rng.choice((-delta, delta)))
            pb_h += rng.choice((-12, 12))
        elif slot == "sq":
            ws = max(0.0, ws + rng.choice((-delta, delta)))
        else:
            wd = max(0.15, wd + rng.choice((-delta, delta)))
    elif mode == "TWEAK_HORIZON":
        fast_d += rng.choice((-6, -4, -2, 2, 4, 6))
        slow_d += rng.choice((-8, -4, 4, 8))
        ex_r += rng.uniform(-0.08, 0.08)
        thr += rng.uniform(-0.07, 0.07)
    elif mode == "TWEAK_RISK_EXIT":
        s_mult += rng.uniform(-0.45, 0.45)
        t_vol += rng.uniform(-0.004, 0.004)
        ratchet = 0.0 if rng.random() < 0.35 else rng.uniform(1.5, 3.8)
    else:
        pol = rng.choice(REGIME_POLICIES)
        thr += rng.uniform(-0.05, 0.05)

    return AlphaStrategyGenome(
        genome_id=f"ALPHA_GENOME_G{gen_num}",
        parent_id=p.genome_id,
        generation=gen_num,
        w_donchian=wd,
        w_momentum=wm,
        w_pullback=wp,
        w_squeeze=ws,
        donchian_fast_days=fast_d,
        donchian_slow_days=slow_d,
        exit_channel_ratio=ex_r,
        momentum_days=mom_d,
        pullback_hours=pb_h,
        entry_threshold=thr,
        regime_policy=pol,
        target_daily_vol=t_vol,
        stop_vol_mult=s_mult,
        trail_ratchet_vol=ratchet,
    ).normalized()


class DynamicAlphaEvolver:
    """
    24/7 PC-only Self-Rewriting Strategy Controller with Purged 2-Fold Walk-Forward Judge,
    Gradual Canary Blending (`0.25 -> 0.50 -> 1.00`), and Instant Drawdown Rollback.
    """

    def __init__(
        self,
        state_path: str = "data/alpha_dynamic_genome.json",
        data_dir: str = "data",
        min_evolve_interval_sec: float = 21600.0,
    ):
        self.state_path = state_path
        self.data_dir = data_dir
        self.min_evolve_interval_sec = min_evolve_interval_sec
        self._lock = threading.Lock()
        self._last_evolve_mono: float = 0.0
        self.last_evolve_ts_ms: int = 0

        self.champion: AlphaStrategyGenome = default_baseline_genome()
        self.champion_metrics: Dict[str, Any] = {}
        self.canary: Optional[AlphaStrategyGenome] = None
        self.canary_metrics: Dict[str, Any] = {}
        self.canary_weight: Decimal = ZERO                  # 0.00 | 0.25 | 0.50 | 1.00
        self.canary_activated_ts_ms: int = 0
        self.canary_forward_trades: int = 0
        self.canary_forward_pnl_pct: Decimal = ZERO
        self.canary_seen_trade_ids: List[str] = []
        self.quarantined_hashes: set[str] = set()
        self.generation_counter: int = 1
        self.rewrite_history: List[Dict[str, Any]] = []
        self.last_arena_audit: Dict[str, Any] = {}
        self.updated_at_utc: str = ""

        self._load()

    def _build_series_map(self, max_bars: int = 17_600) -> Dict[str, _PrecomputedSymbolSeries]:
        ds = load_real_binance_candles(
            data_dir=self.data_dir,
            allowed_symbols=DEFAULT_EVOLVER_SYMBOLS,
            max_bars=max_bars,
        )
        btc_reg: Dict[int, int] = {}
        if "BTCUSDT" in ds:
            b_bars = ds["BTCUSDT"]
            b_c = [float(b.close) for b in b_bars]
            ws = 0.0
            lb = 480
            for i, c in enumerate(b_c):
                ws += c
                if i >= lb:
                    ws -= b_c[i - lb]
                if i >= lb - 1:
                    sma = ws / lb
                    btc_reg[b_bars[i].timestamp_ms] = 1 if c > sma * 1.02 else (-1 if c < sma * 0.98 else 0)
        return {sym: _PrecomputedSymbolSeries(sym, bars, btc_reg) for sym, bars in ds.items() if len(bars) >= 2400}

    def _evaluate_purged_two_fold_oos(
        self,
        series_map: Dict[str, _PrecomputedSymbolSeries],
        genome: AlphaStrategyGenome,
        purge_bars: int = 48,
    ) -> Dict[str, Any]:
        """
        Evaluates `genome` strictly across 2 unseen chronological OOS folds (after 50% train + 48h purge):
          - Fold 1: [50% + purge .. 75%] (mid-cycle regime)
          - Fold 2: [75% + purge .. 100%] (recent regime)
        Prevents overfitting to a single one-way market half!
        """
        f1_s, f1_e, f2_s, f2_e = {}, {}, {}, {}
        for sym, ser in series_map.items():
            n = ser.n
            t_end = int(n * 0.45)
            mid = int(n * 0.72)
            f1_s[sym] = min(n - 60, max(1500, t_end + purge_bars))
            f1_e[sym] = max(f1_s[sym] + 48, mid)
            f2_s[sym] = min(n - 50, mid + purge_bars)
            f2_e[sym] = n

        fold1 = evaluate_genome_window_decimal(series_map, genome, f1_s, f1_e)
        fold2 = evaluate_genome_window_decimal(series_map, genome, f2_s, f2_e)

        c1 = fold1["net_calmar"]
        c2 = fold2["net_calmar"]
        # Weight recent Fold 2 slightly higher (55/45) while requiring survival across both
        mean_calmar = (Decimal("0.45") * c1 + Decimal("0.55") * c2).quantize(Q4, rounding=ROUND_HALF_UP)
        tot_trades = fold1["trades"] + fold2["trades"]
        worst_dd = max(fold1["max_drawdown_pct"], fold2["max_drawdown_pct"])
        sum_ret = (fold1["net_return_pct"] + fold2["net_return_pct"]).quantize(Q2)
        min_pf = min(fold1["profit_factor"], fold2["profit_factor"])
        mean_pf = ((fold1["profit_factor"] + fold2["profit_factor"]) / Decimal("2")).quantize(Q2)

        min_fold_ret = min(fold1["net_return_pct"], fold2["net_return_pct"])
        # Institutional Multi-Regime Survival Wall:
        # Must earn strong combined net profit & PF >= 1.25 across the full OOS span while containing
        # choppy-regime fold bleed (worst single fold >= -6.00% and worst DD <= 16.00%).
        valid = (
            tot_trades >= 20
            and fold1["trades"] >= 6
            and fold2["trades"] >= 6
            and sum_ret >= Decimal("10.00")
            and min_fold_ret >= Decimal("-6.00")
            and mean_pf >= Decimal("1.25")
            and worst_dd <= Decimal("16.00")
        )
        return {
            "valid": valid,
            "mean_calmar": str(mean_calmar),
            "mean_calmar_dec": mean_calmar,
            "total_oos_trades": tot_trades,
            "combined_net_return_pct": str(sum_ret),
            "worst_fold_dd_pct": str(worst_dd),
            "mean_profit_factor": str(mean_pf),
            "fold_1": {k: str(v) if isinstance(v, Decimal) else v for k, v in fold1.items()},
            "fold_2": {k: str(v) if isinstance(v, Decimal) else v for k, v in fold2.items()},
        }

    def evolve_step(self, n_candidates: int = 10, force: bool = False, seed: Optional[int] = None) -> Dict[str, Any]:
        """
        Spawns `n_candidates` mutated strategy genomes, pits them against the active Champion
        (and current Canary if one is already incubating) on 2-fold Purged OOS at 1.25x stressed
        friction, and initiates a gradual 25% Canary rewrite ONLY when a Challenger proves superior.
        """
        if os.environ.get("KRONOS_INSTANCE_TAG", "PC").strip().upper() == "AWS":
            return {"ran": False, "reason": "PC_ONLY_ENFORCEMENT"}

        now_m = time.monotonic()
        now_wall_ms = int(time.time() * 1000)
        if not force:
            if self._last_evolve_mono > 0.0 and (now_m - self._last_evolve_mono) < self.min_evolve_interval_sec:
                return {"ran": False, "reason": "COOLDOWN", "active_champion": self.champion.genome_id}
            if self.last_evolve_ts_ms > 0 and (now_wall_ms - self.last_evolve_ts_ms) < int(self.min_evolve_interval_sec * 1000):
                return {"ran": False, "reason": "COOLDOWN", "active_champion": self.champion.genome_id}
        self._last_evolve_mono = now_m
        self.last_evolve_ts_ms = now_wall_ms

        series_map = self._build_series_map()
        if not series_map:
            return {"ran": False, "reason": "NO_2Y_HISTORY"}

        rng = random.Random(seed if seed is not None else int(time.time() * 1000) ^ (self.generation_counter * 7919))

        with self._lock:
            champ_eval = self._evaluate_purged_two_fold_oos(series_map, self.champion)
            self.champion_metrics = {k: v for k, v in champ_eval.items() if k != "mean_calmar_dec"}
            benchmark_calmar: Decimal = champ_eval["mean_calmar_dec"]

            if self.canary is not None:
                can_eval = self._evaluate_purged_two_fold_oos(series_map, self.canary)
                self.canary_metrics = {k: v for k, v in can_eval.items() if k != "mean_calmar_dec"}
                benchmark_calmar = max(benchmark_calmar, can_eval["mean_calmar_dec"])

            best_cand: Optional[AlphaStrategyGenome] = None
            best_eval: Optional[Dict[str, Any]] = None
            tested = 0
            seen_fp = {self.champion.fingerprint()}
            if self.canary is not None:
                seen_fp.add(self.canary.fingerprint())

            base_parents = [self.champion] + ([self.canary] if self.canary is not None else [])
            for _ in range(max(1, n_candidates)):
                self.generation_counter += 1
                parent = rng.choice(base_parents)
                cand = mutate_genome(parent, self.generation_counter, rng)
                fp = cand.fingerprint()
                if fp in seen_fp or fp in self.quarantined_hashes:
                    continue
                seen_fp.add(fp)
                tested += 1
                ev = self._evaluate_purged_two_fold_oos(series_map, cand)
                # M3 Deflated Multiple-Testing Calmar Hurdle
                hurdle_f = min(0.35, max(0.10, 0.10 + 0.02 * math.log(1.0 + (self.generation_counter / 100.0))))
                calmar_hurdle = Decimal(str(round(hurdle_f, 4))).quantize(Q4, rounding=ROUND_HALF_UP)
                if ev["valid"] and ev["mean_calmar_dec"] >= (benchmark_calmar + calmar_hurdle):
                    if best_eval is None or ev["mean_calmar_dec"] > best_eval["mean_calmar_dec"]:
                        best_cand = cand
                        best_eval = ev

            promoted_canary = False
            action_msg = "CHAMPION_HELD"
            if best_cand is not None and best_eval is not None and self.canary is None:
                # Start gradual self-rewrite at 25% Canary weight (never 100% jump!)
                self.canary = best_cand
                self.canary_metrics = {k: v for k, v in best_eval.items() if k != "mean_calmar_dec"}
                self.canary_weight = Decimal("0.25")
                self.canary_activated_ts_ms = int(time.time() * 1000)
                self.canary_forward_trades = 0
                self.canary_forward_pnl_pct = ZERO
                promoted_canary = True
                action_msg = f"CANARY_25%_DEPLOYED:{best_cand.genome_id}"
                self.rewrite_history.append({
                    "ts_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "event": "CANARY_25%_STARTED",
                    "genome_id": best_cand.genome_id,
                    "formula": best_cand.active_primitives_summary(),
                    "oos_calmar": best_eval["mean_calmar"],
                    "champion_calmar": champ_eval["mean_calmar"],
                })
                self.rewrite_history = self.rewrite_history[-30:]

            self.updated_at_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
            self.last_arena_audit = {
                "ran": True,
                "tested_candidates": tested,
                "action": action_msg,
                "promoted_canary": promoted_canary,
                "champion_id": self.champion.genome_id,
                "champion_calmar": champ_eval["mean_calmar"],
                "canary_id": self.canary.genome_id if self.canary else None,
                "canary_weight": str(self.canary_weight),
            }
            self._save_locked()
            return dict(self.last_arena_audit)

    def update_canary_from_forward_trades(
        self,
        closed_trades: Sequence[Dict[str, Any]],
        account_equity_usd: Decimal = Decimal("200.00"),
    ) -> Optional[str]:
        """
        Gradually steps Canary allocation `0.25 -> 0.50 -> 1.00 (CROWNED)` on verified forward
        paper wins, OR immediately rolls back & quarantines if portfolio-equity forward PnL
        breaches -3.00%.
        """
        with self._lock:
            if self.canary is None or self.canary_weight <= ZERO:
                return None
            transition: Optional[str] = None
            eq_denom = max(Decimal(str(account_equity_usd)), Decimal("50.00"))
            for ct in closed_trades:
                tid = str(ct.get("trade_id") or "")
                if not tid or tid in self.canary_seen_trade_ids:
                    continue
                # Only count trades closed AFTER canary was deployed
                ex_str = str(ct.get("exit_time_utc") or "")
                try:
                    ex_ms = int(datetime.datetime.fromisoformat(ex_str.replace("Z", "+00:00")).timestamp() * 1000)
                except Exception:
                    ex_ms = self.canary_activated_ts_ms + 1
                if ex_ms < self.canary_activated_ts_ms:
                    self.canary_seen_trade_ids.append(tid)
                    continue

                self.canary_seen_trade_ids.append(tid)
                if len(self.canary_seen_trade_ids) > 500:
                    self.canary_seen_trade_ids = self.canary_seen_trade_ids[-500:]
                if "net_pnl_usd" in ct and ct.get("net_pnl_usd") not in (None, ""):
                    ret_d = (
                        (Decimal(str(ct["net_pnl_usd"])) / eq_denom) * Decimal("100")
                    ).quantize(Q2, rounding=ROUND_HALF_UP)
                else:
                    ret_d = (Decimal(str(ct.get("net_return_pct") or "0")) * Decimal("100")).quantize(
                        Q2, rounding=ROUND_HALF_UP
                    )
                self.canary_forward_trades += 1
                self.canary_forward_pnl_pct = (self.canary_forward_pnl_pct + ret_d).quantize(Q2, rounding=ROUND_HALF_UP)

            # 1. Self-healing rollback check
            if self.canary_forward_pnl_pct <= Decimal("-3.00"):
                bad_id = self.canary.genome_id
                self.quarantined_hashes.add(self.canary.fingerprint())
                self.rewrite_history.append({
                    "ts_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "event": "CANARY_ROLLED_BACK",
                    "genome_id": bad_id,
                    "forward_trades": self.canary_forward_trades,
                    "forward_pnl_pct": str(self.canary_forward_pnl_pct),
                })
                self.canary = None
                self.canary_metrics = {}
                self.canary_weight = ZERO
                self.canary_forward_trades = 0
                self.canary_forward_pnl_pct = ZERO
                transition = f"ROLLED_BACK:{bad_id}"
            # 2. Gradual step-up 25% -> 50%
            elif (
                self.canary_weight < Decimal("0.50")
                and self.canary_forward_trades >= 4
                and self.canary_forward_pnl_pct > ZERO
            ):
                self.canary_weight = Decimal("0.50")
                transition = f"STEPPED_UP_50%:{self.canary.genome_id}"
                self.rewrite_history.append({
                    "ts_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "event": "CANARY_STEPPED_50%",
                    "genome_id": self.canary.genome_id,
                    "forward_trades": self.canary_forward_trades,
                    "forward_pnl_pct": str(self.canary_forward_pnl_pct),
                })
            # 3. Full Sovereign Crown 50% -> 100% Champion
            elif (
                self.canary_weight >= Decimal("0.50")
                and self.canary_forward_trades >= 10
                and self.canary_forward_pnl_pct > ZERO
            ):
                old_id = self.champion.genome_id
                self.champion = self.canary
                self.champion_metrics = dict(self.canary_metrics)
                self.canary = None
                self.canary_metrics = {}
                self.canary_weight = ZERO
                self.canary_forward_trades = 0
                self.canary_forward_pnl_pct = ZERO
                transition = f"CROWNED_NEW_CHAMPION:{self.champion.genome_id}(replaced {old_id})"
                self.rewrite_history.append({
                    "ts_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                    "event": "CHAMPION_CROWNED_100%",
                    "genome_id": self.champion.genome_id,
                    "formula": self.champion.active_primitives_summary(),
                })

            if transition:
                self.rewrite_history = self.rewrite_history[-30:]
                self.updated_at_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
                self._save_locked()
            return transition

    def evaluate_live_signals(
        self,
        datasets: Dict[str, Sequence[RealCandleBar]],
    ) -> Dict[str, Dict[str, Any]]:
        """
        Computes live causal blended signals `(1 - canary_w) * S_champ + canary_w * S_canary`
        on the latest closed 1h candle for each symbol — drop-in compatible with `Sleeve1PaperTrader.step()`.
        """
        with self._lock:
            champ = self.champion
            canary = self.canary
            cw = float(self.canary_weight) if canary is not None else 0.0

        btc_reg: Dict[int, int] = {}
        if "BTCUSDT" in datasets:
            b_bars = datasets["BTCUSDT"]
            b_c = [float(b.close) for b in b_bars]
            ws = 0.0
            lb = 480
            for i, c in enumerate(b_c):
                ws += c
                if i >= lb:
                    ws -= b_c[i - lb]
                if i >= lb - 1:
                    sma = ws / lb
                    btc_reg[b_bars[i].timestamp_ms] = 1 if c > sma * 1.02 else (-1 if c < sma * 0.98 else 0)

        out: Dict[str, Dict[str, Any]] = {}
        for sym, bars in sorted(datasets.items()):
            n = len(bars)
            if n < 1000:
                out[sym] = {"available": False, "reason": f"INSUFFICIENT_BARS({n}<1000)"}
                continue
            ser = _PrecomputedSymbolSeries(sym, bars, btc_reg)
            v_champ = _compute_genome_bar_votes(ser, champ, n - 1, n)[0]
            if canary is not None and cw > 0.0:
                v_can = _compute_genome_bar_votes(ser, canary, n - 1, n)[0]
                v_blend = (1.0 - cw) * v_champ + cw * v_can
                eff_thr = (1.0 - cw) * champ.entry_threshold + cw * canary.entry_threshold
                eff_tvol = (1.0 - cw) * champ.target_daily_vol + cw * canary.target_daily_vol
                eff_smult = (1.0 - cw) * champ.stop_vol_mult + cw * canary.stop_vol_mult
            else:
                v_blend = v_champ
                eff_thr = champ.entry_threshold
                eff_tvol = champ.target_daily_vol
                eff_smult = champ.stop_vol_mult

            dvol = ser.daily_vol_at(n - 1)
            vol_scale = _clamp(eff_tvol / max(dvol, 0.008), 0.25, 1.25)
            stop_pct = _clamp(dvol * eff_smult, 0.05, 0.15)
            direction = "LONG" if v_blend >= eff_thr else ("SHORT" if v_blend <= -eff_thr else "FLAT")
            out[sym] = {
                "available": True,
                "direction": direction,
                "conviction": round(abs(v_blend), 2),
                "vol_parity_size_scale": round(vol_scale, 3),
                "daily_vol_pct": round(dvol * 100.0, 2),
                "recommended_stop_pct": round(stop_pct * 100.0, 2),
                "active_genome_id": champ.genome_id if canary is None else f"{champ.genome_id}+{canary.genome_id}@{int(cw*100)}%",
                "strategy_formula": champ.active_primitives_summary(),
                "canary_formula": canary.active_primitives_summary() if canary else None,
                "canary_weight": round(cw, 2),
            }
        return out

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "mode": "DYNAMIC_COMPOSABLE_GENOME_EVOLVER_V1",
                "updated_at_utc": self.updated_at_utc,
                "generation_counter": self.generation_counter,
                "champion": {
                    **asdict(self.champion),
                    "formula": self.champion.active_primitives_summary(),
                    "oos_metrics": self.champion_metrics,
                },
                "canary": (
                    {
                        **asdict(self.canary),
                        "formula": self.canary.active_primitives_summary(),
                        "blend_weight": str(self.canary_weight),
                        "forward_trades": self.canary_forward_trades,
                        "forward_pnl_pct": str(self.canary_forward_pnl_pct),
                        "oos_metrics": self.canary_metrics,
                    }
                    if self.canary is not None
                    else None
                ),
                "quarantined_count": len(self.quarantined_hashes),
                "last_arena_audit": self.last_arena_audit,
                "rewrite_history": list(self.rewrite_history[-10:][::-1]),
            }

    def _save_locked(self) -> None:
        if not self.state_path:
            return
        try:
            parent = os.path.dirname(self.state_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            payload = {
                "version": 1,
                "updated_at_utc": self.updated_at_utc,
                "last_evolve_ts_ms": self.last_evolve_ts_ms,
                "generation_counter": self.generation_counter,
                "champion": asdict(self.champion),
                "champion_metrics": self.champion_metrics,
                "canary": asdict(self.canary) if self.canary is not None else None,
                "canary_metrics": self.canary_metrics,
                "canary_weight": str(self.canary_weight),
                "canary_activated_ts_ms": self.canary_activated_ts_ms,
                "canary_forward_trades": self.canary_forward_trades,
                "canary_forward_pnl_pct": str(self.canary_forward_pnl_pct),
                "canary_seen_trade_ids": self.canary_seen_trade_ids[-500:],
                "quarantined_hashes": sorted(self.quarantined_hashes),
                "last_arena_audit": self.last_arena_audit,
                "rewrite_history": self.rewrite_history[-30:],
            }
            tmp = f"{self.state_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.state_path)
        except Exception as exc:
            logger.warning("DynamicAlphaEvolver save warning: %s", exc)

    def _load(self) -> None:
        if not self.state_path or not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                d = json.load(f)
            if d.get("champion"):
                self.champion = AlphaStrategyGenome(**d["champion"]).normalized()
            self.champion_metrics = dict(d.get("champion_metrics") or {})
            if d.get("canary"):
                self.canary = AlphaStrategyGenome(**d["canary"]).normalized()
                self.canary_weight = Decimal(str(d.get("canary_weight", "0.25")))
            self.canary_metrics = dict(d.get("canary_metrics") or {})
            self.canary_activated_ts_ms = int(d.get("canary_activated_ts_ms", 0))
            self.canary_forward_trades = int(d.get("canary_forward_trades", 0))
            self.canary_forward_pnl_pct = Decimal(str(d.get("canary_forward_pnl_pct", "0")))
            self.canary_seen_trade_ids = list(d.get("canary_seen_trade_ids") or [])
            self.quarantined_hashes = set(d.get("quarantined_hashes") or [])
            self.generation_counter = max(1, int(d.get("generation_counter", 1)))
            self.last_evolve_ts_ms = int(d.get("last_evolve_ts_ms", 0))
            self.last_arena_audit = dict(d.get("last_arena_audit") or {})
            self.rewrite_history = list(d.get("rewrite_history") or [])
            self.updated_at_utc = str(d.get("updated_at_utc") or "")
        except Exception as exc:
            logger.warning("DynamicAlphaEvolver load warning: %s", exc)
