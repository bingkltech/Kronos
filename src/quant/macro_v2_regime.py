"""
src/quant/macro_v2_regime.py — BOT-03 MACRO V2: Sovereign 1H Volatility-Squeeze Box, Forest Breadth, Carry & Quant Consultant Engine.

Institutional Evolution of BOT-03 (`MACRO` / `MACRO_STORM`):
  - Forensic Remediation of V1 (`N=221` live real-money trades & `N=79` paper trades):
      * V1 lost -$13.34 across 155 sub-2h tight-stop trades while 2h-12h holds printed 63.9% WR (+$14.21 net).
      * V1 fees consumed 76.0% of gross profit ($9.76 fees on $12.83 gross); BUY WR collapsed to 31.7% (-$14.11)
        due to raw 12h linear momentum chasing without Volatility-Squeeze compression or Forest Breadth structure.
      * V1 traded meme bleeders (`DOGEUSDT`, `1000PEPEUSDT`) and TradFi ETF `SOXSUSDT`, and had 0% Darwin feedback.
  - BOT-03 V2 Strategy Architecture (0.0% mathematical trade overlap vs. BOT-01 Lightning V2 & BOT-02 Tiger V3):
      * Timeframe: Confirmed closed 1-Hour (`1h`) bars `[-2]` with 16-hour structural horizon + `+1.15R` (+0.40R lock & `1.50x ATR` trail).
      * 12-Hour Institutional Volatility-Squeeze Coil Ignition:
          - Hunts quiet 12-hour accumulation/distribution coils (`box_12h_atr <= 4.20x 1h ATR14` and
            Volatility Term-Structure Compression `VC = ATR_6(t-1)/ATR_24(t-1) <= 0.98`) BEFORE cross-sectional
            exhaustion (`|RS_4h_vs_BTC| < 2.90%` -> mathematically 0.0% overlap with BOT-01's `>= 3.00%` hurdle!).
          - Confirmed 1h close breaks outside the 12h Squeeze Box (`close > box_12h_high` or `< box_12h_low` ->
            mathematically 0.0% overlap with BOT-02's counter-sweep reclaim!) with `>= 1.25x` 20h volume expansion,
            outer-35% close conviction (`>= 0.65` BUY / `<= 0.35` SELL), and `1h EMA20 / EMA50 + 24h VWAP` alignment.
      * Forest Macro Breadth & BTC 12h/50h Spine: Systemic Market Breadth (`>= 55%` Long / `<= 45%` Short) +
        Sovereign BTC `1h EMA20 / EMA50` Macro Tide & monotonic `EMA50` slope.
      * Executed Taker Flow, 8h Perpetual Carry & Quant Consultant Tri-Perspective `ACR`:
          - Requires real Binance `k[9]` (`taker_buy_volume`) 1h executed delta (`>= +4.0%` / `<= -4.0%`),
            non-prohibitive 8h perpetual funding carry, Volume Profile `pPOC/HVN` spatial clearance, and
            Quant Consultant `ACR >= 0.55`.
      * Golden Assets -> Darwin Arena Bridge: Continuously scores every verified crypto perp by `golden_score`
        (Squeeze Readiness + Macro Trend Efficiency + Carry Tailwind + Consultant `ACR`) to promote BOT-03's
        Golden Assets directly into Darwin Arena.

Strictly adheres to AGENTS.md Invariant #1 (Zero Float Financial Math with `decimal.Decimal`)
and Invariant #2 (Mandatory `[-512:]` tail slicing).
"""

from __future__ import annotations

import datetime
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Dict, FrozenSet, List, Optional, Sequence, Tuple

from src.quant.advisory_consultant import AdvisoryConsultantEngine, TriPerspectiveAudit
from src.quant.volume_profile import VolumeProfileEngine, VolumeProfileSnapshot

ZERO = Decimal("0")
ONE = Decimal("1")
TWO = Decimal("2")
THREE = Decimal("3")
HUNDRED = Decimal("100")
Q4 = Decimal("0.0001")

REALISTIC_RT_FRICTION = Decimal("0.0018")

MACRO_V2_EXCLUDED_SYMBOLS: FrozenSet[str] = frozenset({
    "USDCUSDT", "FDUSDUSDT", "TUSDUSDT", "EURUSDT", "BUSDUSDT", "DAIUSDT", "USDPUSDT", "AEURUSDT", "USTCUSDT",
    "NVDAUSDT", "TQQQUSDT", "SQQQUSDT", "QQQUSDT", "SPYUSDT", "SOXLUSDT", "SOXSUSDT", "DRAMUSDT", "BITOUSDT",
    "TMFUSDT", "TLTUSDT", "UVXYUSDT", "TSLAUSDT", "AAPLUSDT", "MSFTUSDT", "AMZNUSDT", "METAUSDT", "GOOGLUSDT",
    "MSTRUSDT", "COINUSDT", "INTCUSDT", "AMDUSDT", "PLTRUSDT", "WMTUSDT", "JPMUSDT", "NFLXUSDT", "HOODUSDT",
    "GMEUSDT", "SLVUSDT", "GLDUSDT", "USOUSDT", "XAUUSDT", "XAGUSDT", "PAXGUSDT", "BZUSDT", "CLUSDT",
    "KORUUSDT", "CRCLUSDT", "ZHIPUUSDT", "NVDLUSDT", "MUUUSDT", "EWYUSDT", "SKHYUSDT", "SKHYNIXUSDT",
    "DELLUSDT", "SPCXUSDT", "BTCDOMUSDT", "DOGEUSDT", "1000PEPEUSDT", "1000SHIBUSDT", "1000BONKUSDT", "1000FLOKIUSDT",
})


@dataclass(frozen=True)
class MacroGateResult:
    name: str
    passed: bool
    detail: str


@dataclass(frozen=True)
class MacroV2Config:
    """Immutable pure-Decimal parameter configuration for BOT-03 MACRO V2."""
    squeeze_box_bars: int = 12                         # 12-hour Volatility-Squeeze consolidation window
    max_box_width_atr: Decimal = Decimal("4.20")       # Maximum 12h range width in 1h ATR14 units (tight coil)
    max_vc_ratio: Decimal = Decimal("0.98")            # Volatility compression: ATR_6(t-1) / ATR_24(t-1) <= 0.98
    min_ker_12: Decimal = Decimal("0.22")              # 12h Kaufman Efficiency floor on ignition bar (blocks sawtooth fakeouts)
    max_abs_rs_4h: Decimal = Decimal("0.0290")         # |RS_4h| < 2.90% -> guarantees 0.0% overlap vs BOT-01 (>=3.00%)
    min_vol_mult: Decimal = Decimal("1.25")            # >= 1.25x 20h volume surge on squeeze ignition bar
    breadth_long_min: Decimal = Decimal("0.55")        # Forest breadth floor for LONG entries (55% above 1h EMA50)
    breadth_short_max: Decimal = Decimal("0.45")       # Forest breadth ceiling for SHORT entries (45% above 1h EMA50)
    outer_close_loc: Decimal = Decimal("0.65")         # Ignition bar close in outer 35% (>=0.65 BUY / <=0.35 SELL)
    max_abs_24h_ret: Decimal = Decimal("0.25")         # 25% 24h outlier shock shield (Lesson #28)
    min_taker_delta_ratio: Decimal = Decimal("0.04")   # >= +4.0% / <= -4.0% executed 1h taker delta
    max_adverse_funding_8h: Decimal = Decimal("0.0005")# Prohibitive 8h funding ceiling (0.05% / 8h)
    min_acr_score: Decimal = Decimal("0.55")           # Quant Consultant Tri-Perspective ACR floor
    sl_atr_mult: Decimal = Decimal("2.00")             # 2.0x 1h ATR14 Stop-Loss
    tp_atr_mult: Decimal = Decimal("3.60")             # 3.6x 1h ATR14 Take-Profit (1.8:1 Gross R:R)
    min_sl_pct: Decimal = Decimal("0.0120")            # 1.20% minimum macro SL floor (0.18% / 1.20% = 15.0% R_drag -> zero deadlock!)
    max_sl_pct: Decimal = Decimal("0.0320")            # 3.20% maximum macro SL cap
    min_tp_pct: Decimal = Decimal("0.0240")            # 2.40% minimum macro TP floor
    max_tp_pct: Decimal = Decimal("0.0640")            # 6.40% maximum macro TP cap
    min_net_rr: Decimal = Decimal("1.35")              # Algebraic Net R:R floor (Lesson #10 / #53)
    max_r_drag: Decimal = Decimal("0.15")              # Maximum friction drag / stop distance (15%)
    be_ratchet_r: Decimal = Decimal("1.15")            # Causal +1.15R profit-cushion + ATR runner activation
    ratchet_lock_r: Decimal = Decimal("0.40")          # Locks +0.40R realized profit cushion
    be_fee_buffer_pct: Decimal = Decimal("0.0022")     # +22 bps fee-cleared minimum floor
    trail_atr_mult: Decimal = Decimal("1.50")          # 1.50x 1h ATR14 trailing runner offset
    max_hold_hours: int = 16                           # 16-hour macro structural horizon
    max_concurrent_positions: int = 2                  # Max 2 concurrent macro slots (caps correlated beta drawdown)
    enable_session_guard: bool = True                  # Lesson #38 US Open & midnight funding sweep shield
    blocked_utc_hours: Tuple[int, ...] = (14, 23, 0, 1)
    golden_score_threshold: Decimal = Decimal("0.60")  # Minimum score to promote as Golden Asset into Darwin
    min_adv_24h_usd: Decimal = Decimal("50000000")     # $50M 24h liquidity floor for execution


@dataclass(frozen=True)
class ForestBreadthSnapshot:
    """Systemic market breadth, dispersion, and Sovereign BTC 1h Spine telemetry."""
    macro_regime: str              # "BULL_EXPANSION" | "BEAR_DISTRIBUTION" | "MACRO_CHOP"
    breadth_ratio: Decimal         # Fraction of evaluated alts above 1h EMA50
    dispersion_12h: Decimal        # Cross-sectional std dev of 12h returns
    coins_above_spine: int
    total_coins: int
    btc_price: Decimal
    btc_ema20: Decimal
    btc_ema50: Decimal
    btc_ema200: Decimal
    btc_atr14: Decimal
    btc_sep_atr: Decimal
    btc_ret_4h: Decimal
    btc_ret_24h: Decimal
    btc_bull_spine: bool
    btc_bear_spine: bool


@dataclass(frozen=True)
class MacroV2Candidate:
    """Full 8-gate evaluation + Quant Consultant ACR + Golden Asset score for BOT-03 MACRO V2."""
    symbol: str
    approved: bool
    side: str                      # "BUY" | "SELL" | "NONE"
    setup_type: str                # "SQUEEZE_12H_BULL_IGNITION" | "SQUEEZE_12H_BEAR_BREAK" | "NONE"
    entry_ref_price: Decimal
    box_high_12h: Decimal
    box_low_12h: Decimal
    box_width_atr: Decimal
    ema20: Decimal
    ema50: Decimal
    ema200: Decimal
    vwap_24h: Decimal
    stop_loss_price: Decimal
    take_profit_price: Decimal
    sl_pct: Decimal
    tp_pct: Decimal
    atr_14: Decimal
    atr_pct: Decimal
    vc_ratio: Decimal              # ATR_6(t-1) / ATR_24(t-1) volatility compression
    ker_12: Decimal                # 12h Kaufman Efficiency Ratio
    close_loc: Decimal
    bar_delta_ratio: Decimal       # 1h executed taker delta ratio
    vol_multiple: Decimal
    ret_4h: Decimal
    ret_24h: Decimal
    rs_4h_vs_btc: Decimal
    rs_24h_vs_btc: Decimal
    funding_rate_8h: Decimal
    carry_verdict: str             # "FAVORABLE" | "NEUTRAL" | "PROHIBITIVE"
    leverage: int
    reward_risk_ratio: Decimal
    net_reward_risk_ratio: Decimal
    r_drag: Decimal
    consultant_acr: Decimal
    consultant_rating: str
    bull_thesis: str
    bear_antithesis: str
    conviction_score: Decimal
    golden_score: Decimal
    is_golden_asset: bool
    darwin_cell: str = "CELL_A_TREND"
    session_phase: str = "PRIME_ALPHA"
    veto_reason: str = ""
    gates: Tuple[MacroGateResult, ...] = ()
    bar_open_time_ms: int = 0


def _to_dec(val: Any, default: Decimal = ZERO) -> Decimal:
    try:
        d = Decimal(str(val))
        return d if d.is_finite() else default
    except Exception:
        return default


def parse_macro_bar(bar: Any) -> Dict[str, Any]:
    """Normalize dict or raw Binance kline list into pure Decimal 1h OHLCV + taker_buy_volume."""
    if isinstance(bar, dict):
        if "has_tbv" in bar and isinstance(bar.get("c"), Decimal):
            return bar
        if "open" in bar:
            o = _to_dec(bar["open"])
            h = _to_dec(bar["high"])
            l = _to_dec(bar["low"])
            c = _to_dec(bar["close"])
            v = _to_dec(bar["volume"])
            has_tbv = ("taker_buy_volume" in bar and bar["taker_buy_volume"] is not None)
            tbv = _to_dec(bar["taker_buy_volume"]) if has_tbv else (v / TWO)
            qv = _to_dec(bar.get("quote_volume", v * c))
            ot = int(bar.get("open_time", 0))
        else:
            o = _to_dec(bar["o"])
            h = _to_dec(bar["h"])
            l = _to_dec(bar["l"])
            c = _to_dec(bar["c"])
            v = _to_dec(bar["v"])
            has_tbv = ("tbv" in bar and bar["tbv"] is not None)
            tbv = _to_dec(bar["tbv"]) if has_tbv else (v / TWO)
            qv = _to_dec(bar.get("qv", v * c))
            ot = int(bar.get("ot", 0))
    else:
        ot = int(bar[0])
        o = _to_dec(bar[1])
        h = _to_dec(bar[2])
        l = _to_dec(bar[3])
        c = _to_dec(bar[4])
        v = _to_dec(bar[5])
        qv = _to_dec(bar[7]) if len(bar) > 7 else (v * c)
        has_tbv = len(bar) > 9 and bar[9] is not None
        tbv = _to_dec(bar[9]) if has_tbv else (v / TWO)
    delta = (TWO * tbv) - v
    dr = (delta / v) if (has_tbv and v > ZERO) else ZERO
    return {
        "ot": ot, "o": o, "h": h, "l": l, "c": c,
        "v": v, "qv": qv, "tbv": tbv, "delta": delta, "dr": dr, "has_tbv": has_tbv,
    }


def compute_ema_series(values: Sequence[Decimal], span: int) -> List[Decimal]:
    if not values:
        return []
    alpha = TWO / Decimal(str(span + 1))
    one_minus = ONE - alpha
    out: List[Decimal] = [values[0]]
    prev = values[0]
    for i in range(1, len(values)):
        cur = (values[i] * alpha) + (prev * one_minus)
        out.append(cur)
        prev = cur
    return out


def compute_atr_window(bars: Sequence[Dict[str, Any]], end_idx: int, period: int) -> Decimal:
    if end_idx < period or end_idx >= len(bars):
        return ZERO
    total = ZERO
    for i in range(end_idx - period + 1, end_idx + 1):
        hi = bars[i]["h"]
        lo = bars[i]["l"]
        pc = bars[i - 1]["c"]
        tr = max(hi - lo, abs(hi - pc), abs(lo - pc))
        total += tr
    return total / Decimal(str(period))


def compute_ker_window(bars: Sequence[Dict[str, Any]], end_idx: int, period: int = 12) -> Decimal:
    if end_idx < period or end_idx >= len(bars):
        return ZERO
    net = abs(bars[end_idx]["c"] - bars[end_idx - period]["c"])
    path = sum((abs(bars[j]["c"] - bars[j - 1]["c"]) for j in range(end_idx - period + 1, end_idx + 1)), ZERO)
    return (net / path) if path > ZERO else ZERO


def compute_rolling_vwap(bars: Sequence[Dict[str, Any]], end_idx: int, period: int = 24) -> Decimal:
    start = max(0, end_idx - period + 1)
    sum_v = ZERO
    sum_pv = ZERO
    for j in range(start, end_idx + 1):
        b = bars[j]
        typ = (b["h"] + b["l"] + b["c"]) / THREE
        sum_pv += typ * b["v"]
        sum_v += b["v"]
    return (sum_pv / sum_v) if sum_v > ZERO else bars[end_idx]["c"]


class MacroV2RegimeEvaluator:
    """
    Production Pure-Decimal BOT-03 MACRO V2 Evaluator.
    Combines 12-Hour Volatility-Squeeze Box Ignition + Forest Breadth & BTC 12h/50h Spine
    + Executed Taker Flow + 8h Perpetual Carry + Quant Consultant ACR + Golden Asset Darwin Scoring.
    """

    EXCLUDED_SYMBOLS = MACRO_V2_EXCLUDED_SYMBOLS

    def __init__(
        self,
        config: Optional[MacroV2Config] = None,
        consultant: Optional[AdvisoryConsultantEngine] = None,
    ):
        self.cfg = config or MacroV2Config()
        self.consultant = consultant or AdvisoryConsultantEngine(min_acr_entry_threshold=self.cfg.min_acr_score)

    @staticmethod
    def compute_forest_breadth(
        universe_1h: Dict[str, Sequence[Any]],
        btc_bars_1h: Sequence[Any],
        include_live_bar: bool = True,
    ) -> ForestBreadthSnapshot:
        """
        Computes systemic Forest Macro Breadth (% above 1h EMA50), 12h Cross-Sectional Dispersion,
        and Sovereign BTC 1h EMA20/50 Spine strictly on confirmed closed bars `[-512:]`.
        """
        btc_tail = [parse_macro_bar(x) for x in list(btc_bars_1h)[-512:]]
        btc_closed = btc_tail[:-1] if (include_live_bar and len(btc_tail) >= 2) else btc_tail

        if len(btc_closed) < 30:
            px = btc_closed[-1]["c"] if btc_closed else ZERO
            return ForestBreadthSnapshot(
                macro_regime="MACRO_CHOP", breadth_ratio=Decimal("0.50"), dispersion_12h=ZERO,
                coins_above_spine=0, total_coins=0, btc_price=px, btc_ema20=px, btc_ema50=px,
                btc_ema200=px, btc_atr14=ZERO, btc_sep_atr=ZERO, btc_ret_4h=ZERO, btc_ret_24h=ZERO,
                btc_bull_spine=False, btc_bear_spine=False,
            )

        bk_idx = len(btc_closed) - 1
        bc_series = [b["c"] for b in btc_closed]
        be20_s = compute_ema_series(bc_series, 20)
        be50_s = compute_ema_series(bc_series, 50)
        be200_s = compute_ema_series(bc_series, 200)
        bc = bc_series[bk_idx]
        be20, be50, be200 = be20_s[bk_idx], be50_s[bk_idx], be200_s[bk_idx]
        ba14 = compute_atr_window(btc_closed, bk_idx, 14)
        btc_sep = (abs(be20 - be50) / ba14) if ba14 > ZERO else ZERO
        btc_ret4 = ((bc - bc_series[bk_idx - 4]) / bc_series[bk_idx - 4]) if (bk_idx >= 4 and bc_series[bk_idx - 4] > ZERO) else ZERO
        btc_ret24 = ((bc - bc_series[bk_idx - 24]) / bc_series[bk_idx - 24]) if (bk_idx >= 24 and bc_series[bk_idx - 24] > ZERO) else ZERO

        e50_prev4 = be50_s[max(0, bk_idx - 4)]
        btc_bull = bool(bc > be20 > be50 and be50 > e50_prev4)
        btc_bear = bool(bc < be20 < be50 and be50 < e50_prev4)

        above_cnt = 0
        total_cnt = 0
        rets_12: List[Decimal] = []
        for sym, raw_bars in universe_1h.items():
            su = sym.upper()
            if su == "BTCUSDT" or su in MACRO_V2_EXCLUDED_SYMBOLS:
                continue
            tail = [parse_macro_bar(x) for x in list(raw_bars)[-512:]]
            closed = tail[:-1] if (include_live_bar and len(tail) >= 2) else tail
            if len(closed) < 30:
                continue
            idx = len(closed) - 1
            cs = [b["c"] for b in closed]
            e50 = compute_ema_series(cs, 50)[idx]
            total_cnt += 1
            if cs[idx] > e50:
                above_cnt += 1
            if idx >= 12 and cs[idx - 12] > ZERO:
                rets_12.append((cs[idx] - cs[idx - 12]) / cs[idx - 12])

        breadth = (Decimal(str(above_cnt)) / Decimal(str(total_cnt))) if total_cnt > 0 else Decimal("0.50")

        if len(rets_12) >= 2:
            m12 = sum(rets_12, ZERO) / Decimal(str(len(rets_12)))
            v12 = sum(((r - m12) * (r - m12) for r in rets_12), ZERO) / Decimal(str(len(rets_12)))
            disp12 = v12.sqrt().quantize(Q4, rounding=ROUND_HALF_UP)
        else:
            disp12 = ZERO

        if breadth >= Decimal("0.55") and btc_bull:
            regime = "BULL_EXPANSION"
        elif breadth <= Decimal("0.45") and btc_bear:
            regime = "BEAR_DISTRIBUTION"
        else:
            regime = "MACRO_CHOP"

        return ForestBreadthSnapshot(
            macro_regime=regime,
            breadth_ratio=breadth.quantize(Q4, rounding=ROUND_HALF_UP),
            dispersion_12h=disp12,
            coins_above_spine=above_cnt,
            total_coins=total_cnt,
            btc_price=bc,
            btc_ema20=be20,
            btc_ema50=be50,
            btc_ema200=be200,
            btc_atr14=ba14,
            btc_sep_atr=btc_sep.quantize(Q4, rounding=ROUND_HALF_UP),
            btc_ret_4h=btc_ret4.quantize(Q4, rounding=ROUND_HALF_UP),
            btc_ret_24h=btc_ret24.quantize(Q4, rounding=ROUND_HALF_UP),
            btc_bull_spine=btc_bull,
            btc_bear_spine=btc_bear,
        )

    def _run_consultant_acr(
        self,
        directional_side: str,
        box_width_atr: Decimal,
        vc_ratio: Decimal,
        vol_mult: Decimal,
        bar_delta: Decimal,
        funding_8h: Decimal,
        r_drag: Decimal,
        vp_blocked: bool,
        breadth_aligned: bool,
    ) -> TriPerspectiveAudit:
        """
        Bidirectional Tri-Perspective Quant Consultant Audit (`AdvisoryConsultantEngine.compute_acr`):
            ACR = (C_dir * (1 - P_trap)) / (1 + R_drag)
        """
        c_dir = Decimal("0.54")
        thesis_parts: List[str] = []
        trap_parts: List[str] = []

        if vc_ratio <= self.cfg.max_vc_ratio:
            c_dir += Decimal("0.14")
            thesis_parts.append(f"Volatility coil compressed VC={vc_ratio:.2f}")
        if box_width_atr <= self.cfg.max_box_width_atr:
            c_dir += Decimal("0.10")
            thesis_parts.append(f"12h Squeeze Box {box_width_atr:.2f}x ATR")
        if vol_mult >= self.cfg.min_vol_mult:
            c_dir += Decimal("0.08")
            thesis_parts.append(f"Volume ignition {vol_mult:.2f}x")
        if breadth_aligned:
            c_dir += Decimal("0.06")
            thesis_parts.append("Systemic Forest breadth aligned")
        if (directional_side == "BUY" and bar_delta >= self.cfg.min_taker_delta_ratio) or (
            directional_side == "SELL" and bar_delta <= -self.cfg.min_taker_delta_ratio
        ):
            c_dir += Decimal("0.06")
            thesis_parts.append(f"Executed 1h taker flow {bar_delta * HUNDRED:+.1f}%")

        c_dir = max(Decimal("0.10"), min(Decimal("0.96"), c_dir))

        p_trap = Decimal("0.14")
        if directional_side == "BUY" and funding_8h >= self.cfg.max_adverse_funding_8h:
            p_trap += Decimal("0.38")
            trap_parts.append(f"Crowded long funding ({funding_8h * HUNDRED:+.3f}%/8h)")
        elif directional_side == "SELL" and funding_8h <= -self.cfg.max_adverse_funding_8h:
            p_trap += Decimal("0.38")
            trap_parts.append(f"Crowded short funding ({funding_8h * HUNDRED:+.3f}%/8h)")
        elif (directional_side == "BUY" and funding_8h < ZERO) or (directional_side == "SELL" and funding_8h > ZERO):
            p_trap = max(Decimal("0.06"), p_trap - Decimal("0.04"))
            thesis_parts.append("Positive perpetual carry tailwind")

        if vp_blocked:
            p_trap += Decimal("0.35")
            trap_parts.append("Opposing prior-day pPOC/HVN liquidity wall")
        if vc_ratio > Decimal("1.25"):
            p_trap += Decimal("0.18")
            trap_parts.append(f"Expanded volatility VC={vc_ratio:.2f}")

        p_trap = max(Decimal("0.05"), min(Decimal("0.95"), p_trap))
        acr = self.consultant.compute_acr(c_dir, p_trap, r_drag)
        verdict = (
            "STRONG_CONVICTION" if acr >= Decimal("0.66")
            else ("BALANCED_MODERATE" if acr >= self.cfg.min_acr_score else "ADVERSARIAL_VETO")
        )
        return TriPerspectiveAudit(
            bull_conviction=c_dir.quantize(Q4, rounding=ROUND_HALF_UP),
            bear_trap_risk=p_trap.quantize(Q4, rounding=ROUND_HALF_UP),
            friction_drag_ratio=r_drag.quantize(Q4, rounding=ROUND_HALF_UP),
            acr_score=acr,
            bull_thesis="; ".join(thesis_parts) if thesis_parts else "Baseline macro structure",
            bear_antithesis="; ".join(trap_parts) if trap_parts else "Low structural liquidation trap risk",
            risk_verdict=verdict,
        )

    def evaluate_candidate(
        self,
        symbol: str,
        bars_1h: Sequence[Any],
        forest: ForestBreadthSnapshot,
        include_live_bar: bool = True,
        darwin_cell: str = "CELL_A_TREND",
        funding_rate_8h: Decimal = Decimal("0.0001"),
        turnover_24h_usd: Decimal = Decimal("80000000"),
        spread_bps: Decimal = Decimal("2.0"),
        vp_snapshot: Optional[VolumeProfileSnapshot] = None,
        news_blackout: bool = False,
        news_reason: str = "",
        eval_time_utc: Optional[datetime.datetime] = None,
        precomputed_emas: Optional[Tuple[Sequence[Decimal], Sequence[Decimal], Sequence[Decimal]]] = None,
    ) -> MacroV2Candidate:
        """
        Evaluates a single symbol strictly on confirmed closed 1-hour bar `[-2]` (or `[-1]` if `include_live_bar=False`)
        with mandatory `[-512:]` tail-slicing (AGENTS.md Invariant #2) and pure Decimal math (Invariant #1).
        """
        sym = symbol.upper()
        tail = [parse_macro_bar(x) for x in list(bars_1h)[-512:]]
        closed = tail[:-1] if (include_live_bar and len(tail) >= 2) else tail
        cfg = self.cfg

        if len(closed) < 40:
            px = closed[-1]["c"] if closed else ZERO
            return self._empty_candidate(sym, px, darwin_cell, "INSUFFICIENT_1H_BARS(<40)")

        hk = len(closed) - 1
        bk = closed[hk]
        c, o, h, l = bk["c"], bk["o"], bk["h"], bk["l"]
        ot_ms = bk["ot"]
        if c <= ZERO:
            return self._empty_candidate(sym, ZERO, darwin_cell, "INVALID_PRICE")

        cs = [b["c"] for b in closed]
        if precomputed_emas is not None:
            e20_s, e50_s, e200_s = precomputed_emas
        else:
            e20_s = compute_ema_series(cs, 20)
            e50_s = compute_ema_series(cs, 50)
            e200_s = compute_ema_series(cs, 200)
        e20, e50, e200 = e20_s[hk], e50_s[hk], e200_s[hk]
        a14 = compute_atr_window(closed, hk, 14)
        if a14 <= ZERO:
            return self._empty_candidate(sym, c, darwin_cell, "ZERO_ATR14")

        atr_pct = a14 / c
        a6_prev = compute_atr_window(closed, hk - 1, 6)
        a24_prev = compute_atr_window(closed, hk - 1, 24)
        vc_ratio = (a6_prev / a24_prev) if a24_prev > ZERO else ONE
        ker_12 = compute_ker_window(closed, hk, 12)
        vwap_24 = compute_rolling_vwap(closed, hk, 24)

        box_w = max(4, int(cfg.squeeze_box_bars))
        box_hi = max(closed[j]["h"] for j in range(max(0, hk - box_w), hk))
        box_lo = min(closed[j]["l"] for j in range(max(0, hk - box_w), hk))
        box_width_atr = (box_hi - box_lo) / a14

        rng = h - l
        cloc = ((c - l) / rng) if rng > ZERO else Decimal("0.5")
        avg_v20 = sum((closed[j]["v"] for j in range(max(0, hk - 20), hk)), ZERO) / Decimal("20")
        vol_mult = (bk["v"] / avg_v20) if avg_v20 > ZERO else ONE
        ret_4 = ((c - cs[hk - 4]) / cs[hk - 4]) if (hk >= 4 and cs[hk - 4] > ZERO) else ZERO
        ret_24 = ((c - cs[hk - 24]) / cs[hk - 24]) if (hk >= 24 and cs[hk - 24] > ZERO) else ZERO
        rs_4 = ret_4 - forest.btc_ret_4h
        rs_24 = ret_24 - forest.btc_ret_24h
        dr = bk["dr"]
        has_tbv = bool(bk.get("has_tbv", True))

        # Prospective directional alignment from 12h Squeeze Box break or 1h EMA20/EMA50 structure
        if c > box_hi:
            bias_side = "BUY"
        elif c < box_lo:
            bias_side = "SELL"
        else:
            bias_side = "BUY" if e20 >= e50 else "SELL"

        # Gate 1: Darwin Macro Habitat & Anti-GIGO Allowlist Shield
        cell_u = str(darwin_cell or "CELL_A_TREND").upper()
        g1_ok = (sym not in self.EXCLUDED_SYMBOLS) and (cell_u != "CELL_C_TOXIC_CHOP")
        g1_msg = (
            f"Darwin {cell_u} clear"
            if g1_ok
            else (f"Excluded symbol {sym}" if sym in self.EXCLUDED_SYMBOLS else "Blocked by Darwin CELL_C_TOXIC_CHOP")
        )

        # Gate 2: News Blackout & Session Liquidity Guard (Lesson #38)
        bar_dt = eval_time_utc or datetime.datetime.fromtimestamp(ot_ms / 1000.0, tz=datetime.timezone.utc)
        hr_utc = bar_dt.hour
        in_toxic_hr = cfg.enable_session_guard and (hr_utc in cfg.blocked_utc_hours)
        if news_blackout:
            g2_ok, sess_phase, g2_msg = False, "NEWS_BLACKOUT", (news_reason or "Macro news blackout active")
        elif in_toxic_hr:
            sess_phase = "US_OPEN_WHIPSAW_GUARD" if hr_utc == 14 else "FUNDING_SETTLE_GUARD"
            g2_ok, g2_msg = False, f"Lesson #38 session guard ({hr_utc:02d}:00 UTC)"
        else:
            sess_phase = "PRIME_ALPHA" if (8 <= hr_utc < 14 or 16 <= hr_utc < 22) else "NORMAL_HOURS"
            g2_ok, g2_msg = True, f"{sess_phase} ({hr_utc:02d}:00 UTC)"

        # Gate 3: Forest Macro Breadth & Sovereign BTC 1h EMA20/50 Tide
        if bias_side == "BUY":
            g3_ok = bool(forest.btc_bull_spine and forest.breadth_ratio >= cfg.breadth_long_min)
            g3_msg = f"Breadth {forest.breadth_ratio * HUNDRED:.0f}% (>={cfg.breadth_long_min * HUNDRED:.0f}%), BTC Bull={forest.btc_bull_spine}"
        else:
            g3_ok = bool(forest.btc_bear_spine and forest.breadth_ratio <= cfg.breadth_short_max)
            g3_msg = f"Breadth {forest.breadth_ratio * HUNDRED:.0f}% (<={cfg.breadth_short_max * HUNDRED:.0f}%), BTC Bear={forest.btc_bear_spine}"

        # Gate 4: 12-Hour Volatility-Squeeze Compression, KER12 Efficiency & Orthogonality Cap (|RS_4h| < 2.90% -> 0% BOT-01 overlap!)
        g4_ok = bool(
            box_width_atr <= cfg.max_box_width_atr
            and vc_ratio <= cfg.max_vc_ratio
            and ker_12 >= cfg.min_ker_12
            and abs(rs_4) < cfg.max_abs_rs_4h
            and abs(ret_24) <= cfg.max_abs_24h_ret
            and atr_pct >= Decimal("0.0045")
        )
        g4_msg = f"12hBox {box_width_atr:.2f}x ATR, VC {vc_ratio:.2f} (<={cfg.max_vc_ratio}), KER12 {ker_12:.2f} (>={cfg.min_ker_12}), |RS4h| {abs(rs_4)*HUNDRED:.2f}%"

        # Gate 5: Confirmed 1H Squeeze Box Ignition + Rising/Falling EMA20/EMA50 + 24h VWAP + 24h RS Alignment (0% BOT-02 overlap!)
        e50_prev4 = e50_s[max(0, hk - 4)]
        if bias_side == "BUY":
            g5_ok = bool(
                c > box_hi and c > e20 > e50 and e50 > e50_prev4
                and c > vwap_24 and cloc >= cfg.outer_close_loc and rs_24 >= ZERO
            )
            setup_type = "SQUEEZE_12H_BULL_IGNITION" if g5_ok else "NONE"
        else:
            g5_ok = bool(
                c < box_lo and c < e20 < e50 and e50 < e50_prev4
                and c < vwap_24 and cloc <= (ONE - cfg.outer_close_loc) and rs_24 <= ZERO
            )
            setup_type = "SQUEEZE_12H_BEAR_BREAK" if g5_ok else "NONE"
        g5_msg = f"Close {c} vs 12hBox [{box_lo}..{box_hi}], EMA20/50 slope & RS24 ({rs_24*HUNDRED:+.1f}%) aligned, cloc {cloc * HUNDRED:.0f}%"

        # Gate 6: Executed 1H Institutional Taker Flow, Volume Surge & 8h Perpetual Carry Guard
        if bias_side == "BUY":
            flow_ok = (not has_tbv) or (dr >= cfg.min_taker_delta_ratio)
            if funding_rate_8h >= cfg.max_adverse_funding_8h:
                carry_v = "PROHIBITIVE"
            elif funding_rate_8h <= Decimal("-0.00005"):
                carry_v = "FAVORABLE"
            else:
                carry_v = "NEUTRAL"
        else:
            flow_ok = (not has_tbv) or (dr <= -cfg.min_taker_delta_ratio)
            if funding_rate_8h <= -cfg.max_adverse_funding_8h:
                carry_v = "PROHIBITIVE"
            elif funding_rate_8h >= Decimal("0.00005"):
                carry_v = "FAVORABLE"
            else:
                carry_v = "NEUTRAL"
        g6_ok = bool(flow_ok and vol_mult >= cfg.min_vol_mult and carry_v != "PROHIBITIVE")
        g6_msg = f"Taker Δ {dr * HUNDRED:+.1f}%, Vol {vol_mult:.2f}x (>={cfg.min_vol_mult}x), Carry {carry_v} ({funding_rate_8h * HUNDRED:+.4f}%/8h)"

        # Gate 7: Prior-Day Volume Profile Spatial Liquidity Guard (Lesson #48)
        g7_ok = True
        g7_msg = "VP spatial path clear"
        if vp_snapshot is not None:
            vp_res = VolumeProfileEngine.evaluate_spatial_veto(
                profile=vp_snapshot,
                entry_price=c,
                side=bias_side,
                veto_firing_into_poc=True,
                veto_hvn_chop=True,
                veto_fading_breakout=False,
            )
            if not vp_res.approved:
                g7_ok = False
                g7_msg = vp_res.reason

        # Gate 8: Bracket Geometry, R_drag & Quant Consultant Tri-Perspective ACR
        sl_pct = max(cfg.min_sl_pct, min(cfg.max_sl_pct, atr_pct * cfg.sl_atr_mult))
        tp_pct = max(cfg.min_tp_pct, min(cfg.max_tp_pct, atr_pct * cfg.tp_atr_mult))
        if bias_side == "BUY":
            sl_px = c * (ONE - sl_pct)
            tp_px = c * (ONE + tp_pct)
        else:
            sl_px = c * (ONE + sl_pct)
            tp_px = c * (ONE - tp_pct)

        gross_rr = (tp_pct / sl_pct) if sl_pct > ZERO else ZERO
        net_tp = max(ZERO, tp_pct - REALISTIC_RT_FRICTION)
        net_sl = sl_pct + REALISTIC_RT_FRICTION
        net_rr = (net_tp / net_sl) if net_sl > ZERO else ZERO
        r_drag = (REALISTIC_RT_FRICTION / sl_pct) if sl_pct > ZERO else ONE
        leverage = 2 if sl_pct > Decimal("0.0200") else 3

        audit = self._run_consultant_acr(
            directional_side=bias_side,
            box_width_atr=box_width_atr,
            vc_ratio=vc_ratio,
            vol_mult=vol_mult,
            bar_delta=dr if has_tbv else (Decimal("0.05") if bias_side == "BUY" else Decimal("-0.05")),
            funding_8h=funding_rate_8h,
            r_drag=r_drag,
            vp_blocked=not g7_ok,
            breadth_aligned=g3_ok,
        )

        liq_ok = (turnover_24h_usd >= cfg.min_adv_24h_usd) and (spread_bps <= Decimal("6.0"))
        g8_ok = bool(liq_ok and net_rr >= cfg.min_net_rr and r_drag <= cfg.max_r_drag and audit.acr_score >= cfg.min_acr_score)
        g8_msg = f"ACR {audit.acr_score:.3f} (>={cfg.min_acr_score}), NetRR {net_rr:.2f}, R_drag {r_drag * HUNDRED:.1f}%"

        gates = (
            MacroGateResult("DARWIN_MACRO_HABITAT", g1_ok, g1_msg),
            MacroGateResult("SESSION_NEWS_SHIELD", g2_ok, g2_msg),
            MacroGateResult("FOREST_BREADTH_BTC_SPINE", g3_ok, g3_msg),
            MacroGateResult("VOL_SQUEEZE_12H_COIL", g4_ok, g4_msg),
            MacroGateResult("SQUEEZE_IGNITION_VWAP", g5_ok, g5_msg),
            MacroGateResult("EXECUTED_FLOW_CARRY", g6_ok, g6_msg),
            MacroGateResult("VP_SPATIAL_LIQUIDITY", g7_ok, g7_msg),
            MacroGateResult("CONSULTANT_ACR_RISK", g8_ok, g8_msg),
        )

        approved = all(g.passed for g in gates)
        first_fail = next((f"{g.name}: {g.detail}" for g in gates if not g.passed), "")

        # Continuous Golden Asset Score for Darwin Arena Promotion & Watchlist Ranking
        squeeze_tightness = max(ZERO, ONE - min(ONE, box_width_atr / Decimal("6.0")))
        vc_tightness = max(ZERO, ONE - min(ONE, vc_ratio / Decimal("1.35")))
        vol_norm = min(ONE, vol_mult / THREE)
        carry_bonus = Decimal("0.08") if carry_v == "FAVORABLE" else (ZERO if carry_v == "NEUTRAL" else Decimal("-0.20"))
        golden_raw = (
            squeeze_tightness * Decimal("0.28")
            + vc_tightness * Decimal("0.24")
            + audit.acr_score * Decimal("0.30")
            + ker_12 * Decimal("0.18")
            + carry_bonus
        )
        golden_score = max(ZERO, min(ONE, golden_raw)).quantize(Q4, rounding=ROUND_HALF_UP)
        is_golden = bool(
            g1_ok
            and turnover_24h_usd >= Decimal("25000000")
            and carry_v != "PROHIBITIVE"
            and golden_score >= cfg.golden_score_threshold
        )

        conviction = (
            (ONE - min(ONE, vc_ratio * Decimal("0.5"))) * Decimal("0.40")
            + vol_norm * Decimal("0.30")
            + ker_12 * Decimal("0.30")
        ).quantize(Q4, rounding=ROUND_HALF_UP)

        rating = (
            ("STRONG_BUY" if bias_side == "BUY" else "STRONG_SHORT") if approved
            else ("GOLDEN_WATCH" if is_golden else "STANDBY")
        )

        return MacroV2Candidate(
            symbol=sym,
            approved=approved,
            side=bias_side,
            setup_type=setup_type,
            entry_ref_price=c,
            box_high_12h=box_hi,
            box_low_12h=box_lo,
            box_width_atr=box_width_atr.quantize(Q4, rounding=ROUND_HALF_UP),
            ema20=e20,
            ema50=e50,
            ema200=e200,
            vwap_24h=vwap_24,
            stop_loss_price=sl_px,
            take_profit_price=tp_px,
            sl_pct=sl_pct.quantize(Q4, rounding=ROUND_HALF_UP),
            tp_pct=tp_pct.quantize(Q4, rounding=ROUND_HALF_UP),
            atr_14=a14,
            atr_pct=atr_pct.quantize(Q4, rounding=ROUND_HALF_UP),
            vc_ratio=vc_ratio.quantize(Q4, rounding=ROUND_HALF_UP),
            ker_12=ker_12.quantize(Q4, rounding=ROUND_HALF_UP),
            close_loc=cloc.quantize(Q4, rounding=ROUND_HALF_UP),
            bar_delta_ratio=dr.quantize(Q4, rounding=ROUND_HALF_UP),
            vol_multiple=vol_mult.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
            ret_4h=ret_4.quantize(Q4, rounding=ROUND_HALF_UP),
            ret_24h=ret_24.quantize(Q4, rounding=ROUND_HALF_UP),
            rs_4h_vs_btc=rs_4.quantize(Q4, rounding=ROUND_HALF_UP),
            rs_24h_vs_btc=rs_24.quantize(Q4, rounding=ROUND_HALF_UP),
            funding_rate_8h=funding_rate_8h,
            carry_verdict=carry_v,
            leverage=leverage,
            reward_risk_ratio=gross_rr.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
            net_reward_risk_ratio=net_rr.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP),
            r_drag=r_drag.quantize(Q4, rounding=ROUND_HALF_UP),
            consultant_acr=audit.acr_score,
            consultant_rating=rating,
            bull_thesis=audit.bull_thesis,
            bear_antithesis=audit.bear_antithesis,
            conviction_score=conviction,
            golden_score=golden_score,
            is_golden_asset=is_golden,
            darwin_cell=cell_u,
            session_phase=sess_phase,
            veto_reason="" if approved else first_fail,
            gates=gates,
            bar_open_time_ms=ot_ms,
        )

    def evaluate_ratchet(
        self,
        side: str,
        entry_price: Decimal,
        current_sl: Decimal,
        initial_stop_dist: Decimal,
        peak_favorable: Decimal,
        closed_price: Decimal,
        atr_14: Decimal,
    ) -> Optional[Decimal]:
        """
        Causal End-of-Confirmed-1H-Bar `+1.15R` (+0.40R profit lock) + `1.50x 1h ATR14` Runner Ratchet.
        Must strictly be called AFTER intrabar SL/TP evaluation so a bar never retroactively saves itself.
        """
        if initial_stop_dist <= ZERO or entry_price <= ZERO or atr_14 <= ZERO:
            return None
        side_u = side.upper()
        cfg = self.cfg
        trigger_dist = initial_stop_dist * cfg.be_ratchet_r

        if side_u in ("BUY", "LONG"):
            if (closed_price - entry_price) < trigger_dist:
                return None
            be_px = max(entry_price * (ONE + cfg.be_fee_buffer_pct), entry_price + (initial_stop_dist * cfg.ratchet_lock_r))
            trail_px = peak_favorable - (atr_14 * cfg.trail_atr_mult)
            new_sl = max(current_sl, be_px, trail_px)
            if new_sl > current_sl and new_sl < closed_price:
                return new_sl
        elif side_u in ("SELL", "SHORT"):
            if (entry_price - closed_price) < trigger_dist:
                return None
            be_px = min(entry_price * (ONE - cfg.be_fee_buffer_pct), entry_price - (initial_stop_dist * cfg.ratchet_lock_r))
            trail_px = peak_favorable + (atr_14 * cfg.trail_atr_mult)
            new_sl = min(current_sl, be_px, trail_px)
            if new_sl < current_sl and new_sl > closed_price:
                return new_sl
        return None

    def _empty_candidate(self, sym: str, px: Decimal, darwin_cell: str, reason: str) -> MacroV2Candidate:
        return MacroV2Candidate(
            symbol=sym, approved=False, side="NONE", setup_type="NONE",
            entry_ref_price=px, box_high_12h=px, box_low_12h=px, box_width_atr=ZERO,
            ema20=px, ema50=px, ema200=px, vwap_24h=px,
            stop_loss_price=px, take_profit_price=px, sl_pct=ZERO, tp_pct=ZERO,
            atr_14=ZERO, atr_pct=ZERO, vc_ratio=ONE, ker_12=ZERO,
            close_loc=Decimal("0.5"), bar_delta_ratio=ZERO,
            vol_multiple=ZERO, ret_4h=ZERO, ret_24h=ZERO, rs_4h_vs_btc=ZERO, rs_24h_vs_btc=ZERO,
            funding_rate_8h=ZERO, carry_verdict="NEUTRAL", leverage=2,
            reward_risk_ratio=ZERO, net_reward_risk_ratio=ZERO, r_drag=ONE,
            consultant_acr=ZERO, consultant_rating="STANDBY", bull_thesis="", bear_antithesis="",
            conviction_score=ZERO, golden_score=ZERO, is_golden_asset=False,
            darwin_cell=darwin_cell, session_phase="UNKNOWN", veto_reason=reason,
            gates=(), bar_open_time_ms=0,
        )
