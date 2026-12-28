"""
src/quant/darwin/toxicity_shield.py — Probabilistic Anti-Rugpull, Anti-Spoof, Anti-Wick & Basis Shield.

Design philosophy (Institutional Quant / Non-Conservative):
- Binary "ban everything noisy" filters starve bots of the exact violent waves that generate alpha.
- Instead, we compute 5 orthogonal probabilistic risk scores in strict `Decimal` [0.0000, 1.0000]:
    1. `p_rug`   : Fast 5m/15m waterfall crash + one-sided bid vacuum + spread explosion.
    2. `p_spoof` : L1 flash-wall flicker (>=4.5x EMA vanishing in <6s with <0.05% follow-through)
                   + rapid OBI whiplash flipping.
    3. `p_wick`  : Rolling 1m OHLC stop-hunt / wick-harvest ratio (huge two-sided wicks closing flat).
    4. `p_basis` : Mark-vs-Index basis blowout, extreme funding squeeze, or impending Binance delisting
                   (gentle async poll of `/fapi/v1/premiumIndex` every 5m & `/fapi/v1/exchangeInfo` every 15m).
    5. `p_spam`  : Dead-tape burst followed by depth collapse / chronic thin-book spam.

- Combined Probabilistic Score `p_toxic` drives a **3-Tier Graduated Policy**:
    - `CLEAN`        (`p_toxic < 0.35`)        -> Full speed (`multiplier = 1.00`), all bots eligible.
    - `CAUTION_WAVE` (`0.35 <= p_toxic < 0.78`) -> **STILL TRADEABLE & IN EXECUTION RING!**
        Smooth score damping (`0.95 -> 0.72`). If directional velocity + healthy depth exist, marks
        `rideable_wave = True` so impulse/trend bots (TIGER, LIGHTNING, WHALE, STORM) can ride the wave
        while mean-reversion range bots (HVN) apply extra caution on wick-hunts/waterfalls.
    - `HARD_BLOCK`   (`p_toxic >= 0.78` OR hard exchange/rug failure: `DELIST_RISK`, `RUG_VACUUM`,
                      `EXTREME_BASIS_RIG`)     -> Hard-excluded from Execution Ring & bot dispatch.

Strictly obeys AGENTS.md Invariant #1 (Zero Float Financial Math via `decimal.Decimal`).
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
import json
import logging
import threading
import time
from typing import Any, Deque, Dict, List, Optional, Tuple
import urllib.request

logger = logging.getLogger("kronos.darwin.toxicity_shield")

ZERO = Decimal("0")
ONE = Decimal("1")
Q4 = Decimal("0.0001")
Q2 = Decimal("0.01")

# Graduated probabilistic thresholds (calibrated so normal crypto volatility stays CLEAN/CAUTION_WAVE)
CAUTION_THRESHOLD = Decimal("0.3500")
HARD_BLOCK_THRESHOLD = Decimal("0.7800")

# Hard-block exchange / liquidity-vacuum invariants (zero-edge scams / delistings only)
HARD_RUG_DROP_5M = Decimal("0.0800")          # >= 8.0% crash within 5 minutes
HARD_BID_VACUUM_RATIO = Decimal("0.0600")     # bid_usd / total_l1 < 6% while crashing
HARD_BASIS_BLOWOUT = Decimal("0.0300")        # |mark - index| / index >= 3.0% (broken oracle/halt)
DELIST_WARNING_DAYS = 7


def _d(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except Exception:
        return Decimal(default)


def _clamp01(val: Decimal) -> Decimal:
    if val < ZERO:
        return ZERO
    if val > ONE:
        return ONE
    return val.quantize(Q4, rounding=ROUND_HALF_UP)


@dataclass(frozen=True)
class ToxicityAssessment:
    """Immutable probabilistic toxicity & wave-rideability snapshot for one symbol."""
    symbol: str
    p_toxic: Decimal
    p_rug: Decimal
    p_spoof: Decimal
    p_wick: Decimal
    p_basis: Decimal
    p_spam: Decimal
    verdict: str                  # "CLEAN" | "CAUTION_WAVE" | "HARD_BLOCK"
    toxicity_multiplier: Decimal  # Smooth multiplier applied to Darwin win_score (1.00 .. 0.70, or 0 for HARD_BLOCK)
    rideable_wave: bool           # True when elevated vol/spoof/squeeze has directional momentum & healthy exit depth
    hard_block: bool
    flags: Tuple[str, ...]
    funding_rate_pct: Decimal = ZERO
    basis_pct: Decimal = ZERO

    def to_dict(self) -> Dict[str, Any]:
        return {
            "symbol": self.symbol,
            "p_toxic": str(self.p_toxic),
            "p_toxic_pct": str((self.p_toxic * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)),
            "p_rug": str(self.p_rug),
            "p_spoof": str(self.p_spoof),
            "p_wick": str(self.p_wick),
            "p_basis": str(self.p_basis),
            "p_spam": str(self.p_spam),
            "verdict": self.verdict,
            "toxicity_multiplier": str(self.toxicity_multiplier),
            "rideable_wave": self.rideable_wave,
            "hard_block": self.hard_block,
            "flags": list(self.flags),
            "funding_rate_pct": str(self.funding_rate_pct),
            "basis_pct": str(self.basis_pct),
        }


class _SymbolMicroState:
    """Bounded rolling O(1) memory state per symbol for zero-REST-weight toxicity scoring."""

    __slots__ = (
        "ema_l1",
        "ema_spread_bps",
        "price_window",
        "l1_spike_ts",
        "l1_spike_mid",
        "l1_spike_side",
        "flicker_events",
        "obi_signs",
        "last_tick_ts",
        "tick_gaps",
        "thin_burst_count",
        "obs_count",
    )

    def __init__(self) -> None:
        self.ema_l1: Decimal = ZERO
        self.ema_spread_bps: Decimal = Decimal("2.0")
        self.price_window: Deque[Tuple[int, Decimal]] = deque(maxlen=90)  # ~3–5m at 2s cadence
        self.l1_spike_ts: int = 0
        self.l1_spike_mid: Decimal = ZERO
        self.l1_spike_side: int = 0  # +1 bid wall, -1 ask wall
        self.flicker_events: Deque[int] = deque(maxlen=20)  # timestamps of confirmed flash-wall cancels
        self.obi_signs: Deque[int] = deque(maxlen=16)
        self.last_tick_ts: int = 0
        self.tick_gaps: Deque[int] = deque(maxlen=20)
        self.thin_burst_count: int = 0
        self.obs_count: int = 0


class DarwinToxicityShield:
    """
    Probabilistic real-time microstructure & exchange toxicity shield for Kronos Darwin.
    Never blocks normal volatility; grades manipulation smoothly and marks rideable waves.
    """

    PREMIUM_INDEX_URL = "https://fapi.binance.com/fapi/v1/premiumIndex"
    EXCHANGE_INFO_URL = "https://fapi.binance.com/fapi/v1/exchangeInfo"

    def __init__(
        self,
        enable_exchange_poller: bool = True,
        premium_poll_sec: float = 300.0,
        exchange_info_poll_sec: float = 900.0,
    ):
        self._lock = threading.RLock()
        self._states: Dict[str, _SymbolMicroState] = {}
        self._assessments: Dict[str, ToxicityAssessment] = {}
        # Exchange metadata from lightweight REST polls (basis, funding, delisting)
        self._premium_meta: Dict[str, Dict[str, Decimal]] = {}
        self._delist_symbols: Dict[str, str] = {}  # sym -> reason
        self._last_premium_poll: float = 0.0
        self._last_exinfo_poll: float = 0.0
        self._premium_poll_sec = max(60.0, float(premium_poll_sec))
        self._exchange_info_poll_sec = max(300.0, float(exchange_info_poll_sec))
        self._enable_poller = bool(enable_exchange_poller)
        self._stop_event = threading.Event()
        self._poller_thread: Optional[threading.Thread] = None

    def start_background_poller(self) -> None:
        if not self._enable_poller:
            return
        if self._poller_thread is not None and self._poller_thread.is_alive():
            return
        self._stop_event.clear()
        self._poller_thread = threading.Thread(
            target=self._poll_loop,
            name="DarwinToxicityExchangePoller",
            daemon=True,
        )
        self._poller_thread.start()

    def stop(self) -> None:
        self._stop_event.set()

    def _poll_loop(self) -> None:
        """Fail-open lightweight exchange poller (<= 11 weight per 5m, < 0.1% of Binance cap)."""
        while not self._stop_event.is_set():
            now = time.time()
            if (now - self._last_premium_poll) >= self._premium_poll_sec:
                self._refresh_premium_index()
                self._last_premium_poll = now
            if (now - self._last_exinfo_poll) >= self._exchange_info_poll_sec:
                self._refresh_exchange_info()
                self._last_exinfo_poll = now
            self._stop_event.wait(30.0)

    def _refresh_premium_index(self) -> None:
        try:
            req = urllib.request.Request(self.PREMIUM_INDEX_URL, headers={"User-Agent": "Kronos-DarwinShield/1.0"})
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                rows = json.loads(resp.read().decode("utf-8"))
            if isinstance(rows, list):
                self.ingest_premium_index(rows)
        except Exception as exc:
            logger.debug("DarwinToxicityShield premiumIndex poll notice (fail-open): %s", exc)

    def _refresh_exchange_info(self) -> None:
        try:
            req = urllib.request.Request(self.EXCHANGE_INFO_URL, headers={"User-Agent": "Kronos-DarwinShield/1.0"})
            with urllib.request.urlopen(req, timeout=10.0) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            if isinstance(data, dict):
                self.ingest_exchange_info(data)
        except Exception as exc:
            logger.debug("DarwinToxicityShield exchangeInfo poll notice (fail-open): %s", exc)

    def ingest_premium_index(self, rows: List[Dict[str, Any]]) -> int:
        """Deterministic hook (live or unit tests) ingesting `/fapi/v1/premiumIndex` rows."""
        updated = 0
        with self._lock:
            for item in rows or []:
                sym = str(item.get("symbol") or "").upper()
                if not sym:
                    continue
                mark = _d(item.get("markPrice"))
                index = _d(item.get("indexPrice"))
                funding = _d(item.get("lastFundingRate"))
                basis = abs((mark - index) / index) if (mark > ZERO and index > ZERO) else ZERO
                self._premium_meta[sym] = {
                    "basis_frac": basis.quantize(Q4, rounding=ROUND_HALF_UP),
                    "funding_frac": funding.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP),
                }
                updated += 1
        return updated

    def ingest_exchange_info(self, data: Dict[str, Any], now_ms: Optional[int] = None) -> int:
        """Deterministic hook flagging non-TRADING or near-term delisting perps."""
        ts_now = now_ms if now_ms is not None else int(time.time() * 1000)
        horizon_ms = ts_now + (DELIST_WARNING_DAYS * 86_400_000)
        flagged: Dict[str, str] = {}
        for item in (data.get("symbols") or []):
            sym = str(item.get("symbol") or "").upper()
            if not sym:
                continue
            status = str(item.get("status") or "TRADING").upper()
            ctype = str(item.get("contractType") or "PERPETUAL").upper()
            delivery_ms = int(item.get("deliveryDate") or 0)
            if status != "TRADING":
                flagged[sym] = f"EXCHANGE_STATUS:{status}"
            elif ctype == "PERPETUAL" and 0 < delivery_ms <= horizon_ms:
                flagged[sym] = "IMPENDING_DELISTING"
        with self._lock:
            self._delist_symbols = flagged
        return len(flagged)

    def observe_tick(
        self,
        symbol: str,
        now_ms: int,
        bid_price: Decimal,
        ask_price: Decimal,
        bid_usd: Decimal,
        ask_usd: Decimal,
        bars_1m: Optional[Deque[Tuple[int, Decimal, Decimal, Decimal, Decimal]]] = None,
    ) -> ToxicityAssessment:
        """
        Zero-REST-weight probabilistic toxicity update called on every `!bookTicker` observation.
        Returns a graduated `ToxicityAssessment` (`CLEAN` | `CAUTION_WAVE` | `HARD_BLOCK`).
        """
        sym = symbol.upper()
        mid = (bid_price + ask_price) / Decimal("2")
        spread_bps = (((ask_price - bid_price) / mid) * Decimal("10000")) if mid > ZERO else Decimal("999")
        l1_total = max(ZERO, bid_usd + ask_usd)
        obi = ((bid_usd - ask_usd) / l1_total) if l1_total > ZERO else ZERO

        with self._lock:
            st = self._states.get(sym)
            if st is None:
                st = _SymbolMicroState()
                self._states[sym] = st

            st.obs_count += 1
            prev_ema_l1 = st.ema_l1 if st.ema_l1 > ZERO else l1_total
            prev_ema_sp = st.ema_spread_bps if st.ema_spread_bps > ZERO else max(Decimal("0.5"), spread_bps)

            if st.obs_count == 1:
                st.ema_l1 = max(Decimal("1"), l1_total)
                st.ema_spread_bps = max(Decimal("0.5"), spread_bps)
            else:
                st.ema_l1 = (st.ema_l1 * Decimal("0.85")) + (l1_total * Decimal("0.15"))
                st.ema_spread_bps = (st.ema_spread_bps * Decimal("0.85")) + (spread_bps * Decimal("0.15"))

            if st.last_tick_ts > 0 and now_ms > st.last_tick_ts:
                st.tick_gaps.append(now_ms - st.last_tick_ts)
            st.last_tick_ts = now_ms
            st.price_window.append((now_ms, mid))

            flags: List[str] = []
            hard_block = False

            # --------------------------------------------------------------
            # 1. P_RUG: Fast 5m Waterfall Drop + One-Sided Bid Vacuum + Spread Blowout
            # --------------------------------------------------------------
            cutoff_5m = now_ms - 300_000
            ref_high_5m = mid
            ref_open_5m = mid
            for t_ms, px in st.price_window:
                if t_ms >= cutoff_5m:
                    if px > ref_high_5m:
                        ref_high_5m = px
                    if ref_open_5m == mid:
                        ref_open_5m = px
            drop_5m = ((ref_high_5m - mid) / ref_high_5m) if ref_high_5m > ZERO else ZERO
            move_5m_abs = abs((mid - ref_open_5m) / ref_open_5m) if ref_open_5m > ZERO else ZERO
            bid_share = (bid_usd / l1_total) if l1_total > ZERO else Decimal("0.5")
            spread_ratio = (spread_bps / max(Decimal("1.0"), prev_ema_sp)) if prev_ema_sp > ZERO else ONE

            p_rug = ZERO
            if drop_5m >= Decimal("0.0250"):  # >= 2.5% drop in <= 5m starts probabilistic curve
                p_rug += _clamp01((drop_5m - Decimal("0.0250")) / Decimal("0.0750")) * Decimal("0.55")
            if drop_5m >= Decimal("0.0300") and bid_share < Decimal("0.15"):
                p_rug += _clamp01((Decimal("0.15") - bid_share) / Decimal("0.12")) * Decimal("0.30")
            if spread_ratio >= Decimal("3.0") and spread_bps >= Decimal("8.0"):
                p_rug += _clamp01((spread_ratio - Decimal("3.0")) / Decimal("4.0")) * Decimal("0.25")
            p_rug = _clamp01(p_rug)

            if drop_5m >= HARD_RUG_DROP_5M and (bid_share <= HARD_BID_VACUUM_RATIO or spread_ratio >= Decimal("4.5")):
                hard_block = True
                p_rug = max(p_rug, Decimal("0.9200"))
                flags.append("RUG_VACUUM")
            elif p_rug >= Decimal("0.40"):
                flags.append("FAST_DUMP_RISK")

            # --------------------------------------------------------------
            # 2. P_SPOOF: L1 Flash-Wall Flicker + Rapid OBI Whiplash
            # --------------------------------------------------------------
            # Detect giant sudden L1 wall (>= 4.5x EMA)
            if st.obs_count >= 4 and prev_ema_l1 > ZERO and l1_total >= (prev_ema_l1 * Decimal("4.5")) and abs(obi) >= Decimal("0.60"):
                st.l1_spike_ts = now_ms
                st.l1_spike_mid = mid
                st.l1_spike_side = 1 if obi > ZERO else -1
            elif st.l1_spike_ts > 0:
                elapsed = now_ms - st.l1_spike_ts
                if elapsed <= 8_000:
                    # Wall vanished back near/below EMA with almost zero price follow-through!
                    price_moved = abs(mid - st.l1_spike_mid) / st.l1_spike_mid if st.l1_spike_mid > ZERO else ZERO
                    if l1_total <= (prev_ema_l1 * Decimal("1.4")) and price_moved < Decimal("0.0008"):
                        st.flicker_events.append(now_ms)
                        st.l1_spike_ts = 0
                else:
                    st.l1_spike_ts = 0

            # Count recent confirmed flash-wall flickers in last 60s
            cutoff_60s = now_ms - 60_000
            recent_flickers = sum(1 for t in st.flicker_events if t >= cutoff_60s)

            # Track OBI whiplash sign flips on significant imbalance
            if abs(obi) >= Decimal("0.55"):
                st.obi_signs.append(1 if obi > ZERO else -1)
            flips = 0
            if len(st.obi_signs) >= 5:
                signs = list(st.obi_signs)
                for idx in range(1, len(signs)):
                    if signs[idx] != signs[idx - 1]:
                        flips += 1
            flip_rate = (Decimal(flips) / Decimal(max(1, len(st.obi_signs) - 1))) if len(st.obi_signs) >= 5 else ZERO

            p_spoof = ZERO
            if recent_flickers >= 1:
                p_spoof += min(Decimal("0.65"), Decimal(recent_flickers) * Decimal("0.22"))
            if flip_rate >= Decimal("0.60") and len(st.obi_signs) >= 6:
                p_spoof += _clamp01((flip_rate - Decimal("0.55")) / Decimal("0.45")) * Decimal("0.45")
            p_spoof = _clamp01(p_spoof)
            if p_spoof >= Decimal("0.38"):
                flags.append("SPOOF_FLICKER")

            # --------------------------------------------------------------
            # 3. P_WICK: 1m OHLC Stop-Hunt / Wick-Harvest Toxicity
            # --------------------------------------------------------------
            p_wick = ZERO
            if bars_1m is not None and len(bars_1m) >= 4:
                recent_bars = list(bars_1m)[-8:]
                wick_hits = 0
                for _bk, bo, bh, bl, bc in recent_bars:
                    if bo <= ZERO or bh <= bl:
                        continue
                    rng = (bh - bl) / bo
                    body = abs(bc - bo) / bo
                    # Only count meaningful bars (>= 0.30% 1m range) whose wick dominates >= 4x body
                    if rng >= Decimal("0.0030") and rng >= (max(body, Decimal("0.0002")) * Decimal("4.0")):
                        wick_hits += 1
                wick_ratio = Decimal(wick_hits) / Decimal(len(recent_bars))
                if wick_ratio >= Decimal("0.35"):
                    p_wick = _clamp01((wick_ratio - Decimal("0.25")) / Decimal("0.60"))
                    if p_wick >= Decimal("0.40"):
                        flags.append("WICK_HUNT")

            # --------------------------------------------------------------
            # 4. P_BASIS: Exchange Delisting, Mark-vs-Index Basis Blowout, Funding Squeeze
            # --------------------------------------------------------------
            p_basis = ZERO
            funding_pct = ZERO
            basis_pct = ZERO
            delist_reason = self._delist_symbols.get(sym)
            if delist_reason:
                hard_block = True
                p_basis = ONE
                flags.append("DELIST_RISK")
            else:
                meta = self._premium_meta.get(sym)
                if meta:
                    b_frac = meta["basis_frac"]
                    f_frac = meta["funding_frac"]
                    basis_pct = (b_frac * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)
                    funding_pct = (f_frac * Decimal("100")).quantize(Q4, rounding=ROUND_HALF_UP)
                    if b_frac >= HARD_BASIS_BLOWOUT:
                        hard_block = True
                        p_basis = Decimal("0.9500")
                        flags.append("EXTREME_BASIS_RIG")
                    else:
                        if b_frac >= Decimal("0.0060"):  # >= 0.6% basis starts probabilistic squeeze curve
                            p_basis += _clamp01((b_frac - Decimal("0.0060")) / Decimal("0.0200")) * Decimal("0.65")
                        if abs(f_frac) >= Decimal("0.0008"):  # >= 0.08% 8h funding
                            p_basis += _clamp01((abs(f_frac) - Decimal("0.0008")) / Decimal("0.0025")) * Decimal("0.45")
                        p_basis = _clamp01(p_basis)
                        if p_basis >= Decimal("0.38"):
                            flags.append("BASIS_SQUEEZE")

            # --------------------------------------------------------------
            # 5. P_SPAM: Dead-Tape / Micro-Depth Spam Collapse
            # --------------------------------------------------------------
            p_spam = ZERO
            if l1_total < Decimal("3000") and spread_bps >= Decimal("10.0"):
                st.thin_burst_count = min(20, st.thin_burst_count + 1)
            elif st.thin_burst_count > 0:
                st.thin_burst_count -= 1

            if st.thin_burst_count >= 4:
                p_spam = _clamp01(Decimal(st.thin_burst_count - 2) / Decimal("10"))
                if p_spam >= Decimal("0.40"):
                    flags.append("SPAM_THIN_TAPE")

            # --------------------------------------------------------------
            # Probabilistic Noisy-OR Fusion (captures compound risk without over-triggering on 1 mild signal)
            # P_combined = 1 - prod(1 - w_i * p_i)
            # --------------------------------------------------------------
            terms = (
                p_rug * Decimal("0.95"),
                p_basis * Decimal("0.90"),
                p_spoof * Decimal("0.72"),
                p_wick * Decimal("0.65"),
                p_spam * Decimal("0.70"),
            )
            clean_prob = ONE
            for t in terms:
                clean_prob = clean_prob * (ONE - _clamp01(t))
            p_toxic = _clamp01(ONE - clean_prob)
            if hard_block:
                p_toxic = max(p_toxic, Decimal("0.9000"))

            # Determine if elevated activity is actually a RIDEABLE WAVE (healthy depth + directional move)
            healthy_exit_book = (
                l1_total >= Decimal("8000")
                and spread_bps <= Decimal("12.0")
                and Decimal("0.12") <= bid_share <= Decimal("0.88")
            )
            rideable_wave = (
                (not hard_block)
                and (p_toxic >= CAUTION_THRESHOLD)
                and (p_toxic < HARD_BLOCK_THRESHOLD)
                and healthy_exit_book
                and (move_5m_abs >= Decimal("0.0040") or p_basis >= Decimal("0.35") or p_spoof >= Decimal("0.35"))
            )

            # 3-Tier Graduated Verdict & Smooth Multiplier
            if hard_block or p_toxic >= HARD_BLOCK_THRESHOLD:
                verdict = "HARD_BLOCK"
                hard_block = True
                mult = ZERO
            elif p_toxic >= CAUTION_THRESHOLD:
                verdict = "CAUTION_WAVE"
                # Smoothly scales from 0.95 (at 0.35) down to 0.72 (at 0.78); rideable waves keep >= 0.85!
                span = (p_toxic - CAUTION_THRESHOLD) / (HARD_BLOCK_THRESHOLD - CAUTION_THRESHOLD)
                raw_mult = Decimal("0.95") - (span * Decimal("0.23"))
                if rideable_wave:
                    raw_mult = max(Decimal("0.85"), raw_mult)
                mult = raw_mult.quantize(Q4, rounding=ROUND_HALF_UP)
            else:
                verdict = "CLEAN"
                mult = ONE

            if rideable_wave and "RIDEABLE_WAVE" not in flags:
                flags.append("RIDEABLE_WAVE")

            assessment = ToxicityAssessment(
                symbol=sym,
                p_toxic=p_toxic,
                p_rug=p_rug,
                p_spoof=p_spoof,
                p_wick=p_wick,
                p_basis=p_basis,
                p_spam=p_spam,
                verdict=verdict,
                toxicity_multiplier=mult,
                rideable_wave=rideable_wave,
                hard_block=hard_block,
                flags=tuple(flags),
                funding_rate_pct=funding_pct,
                basis_pct=basis_pct,
            )
            self._assessments[sym] = assessment
            return assessment

    def get_assessment(self, symbol: str) -> Optional[ToxicityAssessment]:
        with self._lock:
            return self._assessments.get(symbol.upper())

    def is_hard_blocked(self, symbol: str) -> Tuple[bool, str]:
        with self._lock:
            a = self._assessments.get(symbol.upper())
            if a is not None and a.hard_block:
                tag = ",".join(a.flags) if a.flags else "HIGH_P_TOXIC"
                return True, f"TOXIC_HARD_BLOCK({tag}:p={a.p_toxic})"
            return False, ""

    def get_summary(self) -> Dict[str, Any]:
        with self._lock:
            items = list(self._assessments.values())
        clean_n = sum(1 for a in items if a.verdict == "CLEAN")
        wave_items = [a for a in items if a.verdict == "CAUTION_WAVE"]
        blocked_items = [a for a in items if a.hard_block]
        wave_items.sort(key=lambda a: a.p_toxic, reverse=True)
        blocked_items.sort(key=lambda a: a.p_toxic, reverse=True)
        return {
            "tracked_symbols": len(items),
            "clean_count": clean_n,
            "caution_wave_count": len(wave_items),
            "rideable_wave_count": sum(1 for a in wave_items if a.rideable_wave),
            "hard_blocked_count": len(blocked_items),
            "caution_waves": [a.to_dict() for a in wave_items[:12]],
            "hard_blocked": [a.to_dict() for a in blocked_items[:12]],
        }
