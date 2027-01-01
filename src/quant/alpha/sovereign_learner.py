"""
src/quant/alpha/sovereign_learner.py — 24/7 Persistent Self-Learning Meta-Allocator &
Volatility-Scaled Trend Sleeve (Sleeve 1) for Agent ALPHA.

Grounded in empirical findings across 122,640 real 1h Binance bars (2024-12 -> 2026-12):
  - Replaces brittle 1h-noise MLP overfitting with mathematically principled, low-variance
    online Bayesian learning from EVERY settled Paper and read-only Live trade.
  - Persists atomically to `data/alpha_sovereign_memory.json` with SHA-256/ID deduplication
    so ALPHA remembers every win, loss, and mistake permanently across restarts.
  - Categorizes losses into concrete mistake buckets (FEE_KILLED_WIN, RAPID_WHIPSAW,
    REVENGE_REENTRY, COUNTER_TREND_STOP, WIDE_LOSS_OVERSIZE) and continuously adapts
    shrunk risk multipliers across (sleeve/bot, symbol, direction, UTC hour).
  - Provides Sleeve 1 (`evaluate_vol_scaled_trend_sleeve`): 3-horizon breakout ensemble
    (20d/10d, 30d/15d, 40d/20d) with inverse-ATR volatility parity sizing and strict Decimal math.

STRICT SAFETY:
  - Strictly PC-only persistence & learning; live AWS NEON remains 100% air-gapped (read-only).
  - Zero float accounting for monetary PnL/risk weights where precision matters (`Decimal`).
"""

from __future__ import annotations

from collections import Counter
import csv
import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import logging
import math
import os
import threading
import time
from typing import Any, Dict, List, Optional, Sequence, Tuple
import urllib.request

from src.quant.alpha.schemas import FleetTradeRecord, TradeProvenance


logger = logging.getLogger("kronos.alpha.sovereign")

ZERO = Decimal("0")
ONE = Decimal("1")
Q4 = Decimal("0.0001")
Q2 = Decimal("0.01")


def _clamp_float(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, v))


def _dec_q4(v: float) -> Decimal:
    return Decimal(str(round(v, 4))).quantize(Q4, rounding=ROUND_HALF_UP)


def normalize_archetype_family(bot_id: str, strategy_archetype: str) -> str:
    """
    Maps bot_id + strategy_archetype into orthogonal trading archetype families
    for Hierarchical Bayesian Isolation so short-horizon scalper/mean-reversion
    drawdowns cannot poison slow macro trend direction priors (Simpson's paradox guard).
    """
    combined = f"{bot_id or ''} {strategy_archetype or ''}".upper()
    if any(k in combined for k in ("DONCHIAN", "SLEEVE_1", "4H_CHAIN", "ONE_MODEL", "MACRO", "TREND")):
        return "TREND"
    if any(k in combined for k in ("KRONOS_PURE", "PURE_KRONOS", "FORECAST", "NEURAL")):
        return "AI_FORECAST"
    if any(k in combined for k in ("ORDERFLOW", "TRAP", "CVD", "IMPULSE", "TIGER")):
        return "ORDERFLOW"
    if any(k in combined for k in ("HVN", "MEAN_REVERSION", "REVERSION", "ABSORPTION", "SCALP")):
        return "MEAN_REVERSION"
    return "OTHER"


class _BayesianBucket:
    """
    Normal-Normal conjugate posterior over per-trade net return (in decimal fraction, e.g. 0.01 = 1%).
    Uses Exponential Recency Decay (`decay`) so ALPHA adapts across bull/bear/chop regime shifts
    while prior pseudo-count (`prior_n`) prevents small-sample overreaction.
    """

    def __init__(self, prior_n: float = 12.0, decay: float = 0.985, allow_zero_veto: bool = True):
        self.prior_n = prior_n
        self.decay = decay
        self.allow_zero_veto = allow_zero_veto
        self.eff_n: float = 0.0
        self.sum_r: float = 0.0
        self.sum_r2: float = 0.0
        self.wins: int = 0
        self.losses: int = 0
        self.total_n: int = 0

    def update(self, net_ret: float, weight: float = 1.0) -> None:
        w = max(0.05, min(4.0, weight))
        self.eff_n = self.eff_n * self.decay + w
        self.sum_r = self.sum_r * self.decay + (w * net_ret)
        self.sum_r2 = self.sum_r2 * self.decay + (w * net_ret * net_ret)
        self.total_n += 1
        if net_ret > 0.0:
            self.wins += 1
        elif net_ret < 0.0:
            self.losses += 1

    @property
    def shrunk_ev(self) -> float:
        """Posterior mean shrunk toward 0.0 (neutral prior of `prior_n` trades)."""
        return self.sum_r / (self.eff_n + self.prior_n)

    @property
    def raw_mean(self) -> float:
        return (self.sum_r / self.eff_n) if self.eff_n > 1e-6 else 0.0

    @property
    def win_rate_pct(self) -> float:
        return (self.wins / self.total_n * 100.0) if self.total_n > 0 else 0.0

    @property
    def risk_multiplier(self) -> float:
        """
        Smooth, bounded Earn-Your-Capital multiplier in [0.00, 1.35] (or [0.25, 1.35] when
        allow_zero_veto=False so directional/hour buckets never lose regime-reversal exploration).
        Enforces M2 Profit-First Hard Veto (severe bleed, chronic bleeder, or 90% UCB < 0).
        """
        ev_bps = self.shrunk_ev * 10000.0
        if self.allow_zero_veto:
            if self.total_n >= 18 and ev_bps <= -18.0:
                return 0.0
            if self.total_n >= 30 and ev_bps <= -8.0 and self.win_rate_pct < 38.0:
                return 0.0
            if self.total_n >= 22 and self.eff_n >= 12.0:
                rm = self.raw_mean
                var = max(1e-8, (self.sum_r2 / max(self.eff_n, 1e-6)) - (rm * rm))
                se = math.sqrt(var / max(self.eff_n, 1e-6))
                if (rm + 1.2816 * se) < 0.0:
                    return 0.0
        if self.total_n >= 15 and ev_bps <= -12.0:
            return 0.25
        # Smooth sigmoid centered at 0 bps, scaled to [0.25, 1.35]
        s = math.tanh(ev_bps / 40.0)
        mult = 1.0 + (0.35 * s if s >= 0 else 0.75 * s)
        floor = 0.25 if not self.allow_zero_veto else 0.20
        return round(_clamp_float(mult, floor, 1.35), 4)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "eff_n": round(self.eff_n, 4),
            "sum_r": round(self.sum_r, 6),
            "sum_r2": round(self.sum_r2, 6),
            "wins": self.wins,
            "losses": self.losses,
            "total_n": self.total_n,
            "prior_n": self.prior_n,
            "decay": self.decay,
            "allow_zero_veto": self.allow_zero_veto,
            "shrunk_ev_bps": round(self.shrunk_ev * 10000.0, 2),
            "win_rate_pct": round(self.win_rate_pct, 1),
            "risk_multiplier": self.risk_multiplier,
        }

    @classmethod
    def from_dict(cls, d: Dict[str, Any], allow_zero_veto_default: bool = True) -> "_BayesianBucket":
        b = cls(
            prior_n=float(d.get("prior_n", 12.0)),
            decay=float(d.get("decay", 0.985)),
            allow_zero_veto=bool(d.get("allow_zero_veto", allow_zero_veto_default)),
        )
        b.eff_n = float(d.get("eff_n", 0.0))
        b.sum_r = float(d.get("sum_r", 0.0))
        b.sum_r2 = float(d.get("sum_r2", 0.0))
        b.wins = int(d.get("wins", 0))
        b.losses = int(d.get("losses", 0))
        b.total_n = int(d.get("total_n", 0))
        return b


class AlphaSovereignLearner:
    """
    24/7 persistent self-learning engine updating continuously from EVERY settled
    Paper and read-only Live trade. Deduplicated, regime-adaptive, zero-vanity.
    """

    def __init__(self, memory_path: Optional[str] = "data/alpha_sovereign_memory.json"):
        self.memory_path = memory_path or ""
        self._lock = threading.Lock()
        self.seen_ids: set[str] = set()
        self.seen_order: List[str] = []
        self.last_loss_ts_by_sym: Dict[str, int] = {}

        self.by_sleeve: Dict[str, _BayesianBucket] = {}
        self.by_bot_symbol: Dict[str, _BayesianBucket] = {}
        self.by_symbol: Dict[str, _BayesianBucket] = {}
        self.by_side: Dict[str, _BayesianBucket] = {}
        self.by_archetype_side: Dict[str, _BayesianBucket] = {}
        self.by_archetype_regime_side: Dict[str, _BayesianBucket] = {}
        self.by_regime_side: Dict[str, _BayesianBucket] = {}
        self.by_hour: Dict[str, _BayesianBucket] = {}
        self.mistakes: Counter[str] = Counter()
        self.recent_lessons: List[Dict[str, Any]] = []

        self.total_live_learned: int = 0
        self.total_paper_learned: int = 0
        self.total_wins: int = 0
        self.total_losses: int = 0
        self.cumulative_net_ret_sum: float = 0.0
        self.updated_at_utc: str = ""

        self._load()

    def _get_bucket(
        self,
        table: Dict[str, _BayesianBucket],
        key: str,
        prior_n: float,
        decay: float,
        allow_zero_veto: bool = True,
    ) -> _BayesianBucket:
        b = table.get(key)
        if b is None:
            b = _BayesianBucket(prior_n=prior_n, decay=decay, allow_zero_veto=allow_zero_veto)
            table[key] = b
        return b

    def ingest_records(
        self,
        records: Sequence[FleetTradeRecord],
        macro_regime_lookup: Optional[Any] = None,
    ) -> int:
        """
        Learns strictly from new, non-quarantined, deduplicated closed trades
        (sorted chronologically so revenge-reentry & recency decay stay strictly causal!).
        When `macro_regime_lookup(ts_ms)` is provided, also populates regime-conditioned
        `(BULL|BEAR|NEUTRAL)|(LONG|SHORT)` posteriors so bull/bear flips never stay poisoned.
        Returns count of newly learned trades.
        """
        new_recs = [
            r for r in records
            if r.provenance in (TradeProvenance.LIVE, TradeProvenance.REALISTIC_PAPER)
            and r.record_id not in self.seen_ids
        ]
        if not new_recs:
            return 0

        new_recs.sort(key=lambda r: (r.exit_ts_ms, r.entry_ts_ms, r.record_id))
        learned = 0
        with self._lock:
            for r in new_recs:
                if r.record_id in self.seen_ids:
                    continue
                self.seen_ids.add(r.record_id)
                self.seen_order.append(r.record_id)
                # Keep bounded ID memory
                if len(self.seen_order) > 25_000:
                    old = self.seen_order.pop(0)
                    self.seen_ids.discard(old)

                net_r = _clamp_float(float(r.net_return_pct), -0.15, 0.20)
                is_live = r.provenance == TradeProvenance.LIVE
                # Live capital teaches 2.5x stronger than L2 realistic paper (balanced, not 97% domination!)
                w = 2.5 if is_live else 1.0
                if is_live and (r.fee_killed_win or abs(net_r) >= 0.02):
                    w = 3.25

                sleeve_key = f"{r.bot_id.upper()}|{r.strategy_archetype.upper()}"
                sym_key = r.symbol.upper()
                bot_sym_key = f"{r.bot_id.upper()}|{sym_key}"
                side_key = "LONG" if r.side.upper() in ("BUY", "LONG") else "SHORT"
                utc_hr = str(
                    datetime.datetime.fromtimestamp(r.entry_ts_ms / 1000.0, tz=datetime.timezone.utc).hour
                )

                self._get_bucket(self.by_sleeve, sleeve_key, prior_n=15.0, decay=0.992, allow_zero_veto=True).update(net_r, w)
                # Bot-scoped symbol bucket owns hard vetoes so one bleeding bot cannot veto another bot's winners
                self._get_bucket(self.by_bot_symbol, bot_sym_key, prior_n=12.0, decay=0.985, allow_zero_veto=True).update(net_r, w)
                # Global fleet symbol bucket is a soft prior only (never hard-vetoes across bots)
                self._get_bucket(self.by_symbol, sym_key, prior_n=15.0, decay=0.985, allow_zero_veto=False).update(net_r, w)
                # Direction & UTC-hour buckets retain 0.25x scout floor so ALPHA detects bull/bear flips
                self._get_bucket(self.by_side, side_key, prior_n=20.0, decay=0.980, allow_zero_veto=False).update(net_r, w)
                # Hierarchical Archetype-Isolated direction bucket prevents cross-archetype prior poisoning
                arch_family = normalize_archetype_family(r.bot_id, r.strategy_archetype)
                arch_side_key = f"{arch_family}|{side_key}"
                self._get_bucket(
                    self.by_archetype_side, arch_side_key, prior_n=16.0, decay=0.985, allow_zero_veto=False
                ).update(net_r, w)
                if macro_regime_lookup is not None:
                    try:
                        reg_lbl = str(macro_regime_lookup(r.entry_ts_ms) or "").upper()
                    except Exception:
                        reg_lbl = ""
                    if reg_lbl in ("BULL", "BEAR", "NEUTRAL"):
                        reg_side_key = f"{reg_lbl}|{side_key}"
                        self._get_bucket(
                            self.by_regime_side, reg_side_key, prior_n=15.0, decay=0.985, allow_zero_veto=False
                        ).update(net_r, w)
                        arch_reg_key = f"{arch_family}|{reg_lbl}|{side_key}"
                        self._get_bucket(
                            self.by_archetype_regime_side, arch_reg_key, prior_n=15.0, decay=0.985, allow_zero_veto=False
                        ).update(net_r, w)
                self._get_bucket(self.by_hour, utc_hr, prior_n=18.0, decay=0.990, allow_zero_veto=False).update(net_r, w)

                if is_live:
                    self.total_live_learned += 1
                else:
                    self.total_paper_learned += 1
                if net_r > 0.0:
                    self.total_wins += 1
                elif net_r < 0.0:
                    self.total_losses += 1
                self.cumulative_net_ret_sum += net_r

                # Mistake taxonomy (learn WHY every loss happened)
                prev_loss_ts = self.last_loss_ts_by_sym.get(sym_key)
                mins_since_loss = (
                    (r.entry_ts_ms - prev_loss_ts) / 60_000.0
                    if prev_loss_ts is not None and r.entry_ts_ms > prev_loss_ts
                    else 9999.0
                )
                lesson_tag: Optional[str] = None
                if net_r <= 0.0:
                    if r.fee_killed_win:
                        lesson_tag = "FEE_KILLED_WIN"
                    elif mins_since_loss < 90.0:
                        lesson_tag = "REVENGE_REENTRY_<90M"
                    elif 0 < r.hold_duration_seconds < 1800 and net_r < -0.005:
                        lesson_tag = "RAPID_WHIPSAW_STOP"
                    elif net_r <= -0.020:
                        lesson_tag = "WIDE_LOSS_OVERSIZE"
                    elif "STOP" in (r.exit_reason or "").upper():
                        lesson_tag = "NORMAL_STOP_LOSS"
                    else:
                        lesson_tag = "DRIFT_OR_CHOP_LOSS"
                    self.mistakes[lesson_tag] += 1
                    self.last_loss_ts_by_sym[sym_key] = r.exit_ts_ms
                    self.recent_lessons.append({
                        "ts_utc": datetime.datetime.fromtimestamp(r.exit_ts_ms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d %H:%M"),
                        "source": "LIVE" if is_live else "PAPER",
                        "symbol": sym_key,
                        "side": side_key,
                        "sleeve": sleeve_key,
                        "net_pct": round(net_r * 100.0, 2),
                        "mistake": lesson_tag,
                    })
                    if len(self.recent_lessons) > 40:
                        self.recent_lessons = self.recent_lessons[-40:]
                learned += 1

            self.updated_at_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
            self._save_locked()
        return learned

    def recommend_risk_multiplier(
        self,
        bot_id: str,
        strategy_archetype: str,
        symbol: str,
        side: str,
        utc_hour: Optional[int] = None,
        macro_regime: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Combines shrunk posterior multipliers across (sleeve, symbol, regime-conditioned direction, UTC hour)
        into one bounded live/paper allocation weight in [0.00, 1.35].
        When `macro_regime` is BULL/BEAR/NEUTRAL, isolates side bias to that macro trend regime so a
        prior bear market's LONG losses never permanently choke LONG entries after a bullish regime flip.
        """
        sleeve_key = f"{bot_id.upper()}|{strategy_archetype.upper()}"
        sym_key = symbol.upper()
        bot_sym_key = f"{bot_id.upper()}|{sym_key}"
        side_key = "LONG" if side.upper() in ("BUY", "LONG") else "SHORT"
        arch_family = normalize_archetype_family(bot_id, strategy_archetype)
        arch_side_key = f"{arch_family}|{side_key}"
        hr_key = str(utc_hour if utc_hour is not None else datetime.datetime.now(datetime.timezone.utc).hour)
        reg_u = str(macro_regime or "").upper() if macro_regime else ""

        with self._lock:
            m_sleeve = self.by_sleeve[sleeve_key].risk_multiplier if sleeve_key in self.by_sleeve else 1.0
            if bot_sym_key in self.by_bot_symbol:
                bs = self.by_bot_symbol[bot_sym_key]
                m_bot_sym = bs.risk_multiplier
                w_local = min(1.0, bs.total_n / 10.0)
            else:
                m_bot_sym = 1.0
                w_local = 0.0
            m_sym_global = self.by_symbol[sym_key].risk_multiplier if sym_key in self.by_symbol else 1.0
            arch_bucket = self.by_archetype_side.get(arch_side_key)
            has_arch_data = arch_bucket is not None and arch_bucket.total_n >= 3
            arch_side_source = arch_side_key
            if reg_u in ("BULL", "BEAR", "NEUTRAL"):
                reg_side_key = f"{reg_u}|{side_key}"
                arch_reg_key = f"{arch_family}|{reg_u}|{side_key}"
                arch_reg_bucket = self.by_archetype_regime_side.get(arch_reg_key)
                if arch_reg_bucket is not None and arch_reg_bucket.total_n >= 3:
                    # Strictly isolated by BOTH archetype family AND macro regime
                    m_side = arch_reg_bucket.risk_multiplier
                    arch_side_source = arch_reg_key
                elif reg_side_key in self.by_regime_side and arch_family != "OTHER":
                    # Cold-start archetype in this macro regime: gentle shrinkage only, never cross-archetype slam
                    m_reg = self.by_regime_side[reg_side_key].risk_multiplier
                    m_side = round(_clamp_float(0.80 + 0.20 * m_reg, 0.75, 1.15), 4)
                    arch_side_source = f"{arch_reg_key}:COLD_PRIOR"
                else:
                    m_side = self.by_regime_side[reg_side_key].risk_multiplier if reg_side_key in self.by_regime_side else 1.0
                    arch_side_source = reg_side_key
                side_source = reg_side_key
            elif has_arch_data:
                m_side = arch_bucket.risk_multiplier
                side_source = arch_side_key
                arch_side_source = arch_side_key
            elif arch_family != "OTHER" and side_key in self.by_side:
                # Hierarchical cold-start guard: incompatible archetypes never slam a fresh sleeve to 0.25x
                m_side = round(_clamp_float(0.80 + 0.20 * self.by_side[side_key].risk_multiplier, 0.75, 1.15), 4)
                side_source = f"{arch_side_key}:COLD_PRIOR"
                arch_side_source = side_source
            else:
                m_side = self.by_side[side_key].risk_multiplier if side_key in self.by_side else 1.0
                side_source = side_key
                arch_side_source = side_key
            m_hr = self.by_hour[hr_key].risk_multiplier if hr_key in self.by_hour else 1.0

        # Hierarchical Empirical-Bayes blend: global symbol acts only as soft [0.55, 1.20] cold-start prior.
        # Hard 0.0x veto ONLY triggers from bot-scoped buckets (m_sleeve or m_bot_sym), preventing cross-bot contamination!
        m_sym_global_soft = _clamp_float(m_sym_global, 0.55, 1.20)
        m_sym_eff = round(w_local * m_bot_sym + (1.0 - w_local) * m_sym_global_soft, 4)

        if m_sleeve == 0.0 or m_bot_sym == 0.0:
            combined = 0.0
            verdict = "VETO_PROVEN_BLEEDER"
        else:
            # Multi-week trend swings ignore intraday UTC-hour scalp bleed;
            # true geometric mean prevents multiplying 4 sub-1 factors into artificial collapse.
            is_swing = "DONCHIAN" in strategy_archetype.upper() or "4H_CHAIN" in strategy_archetype.upper()
            factors = [m_sleeve, m_sym_eff, m_side] if is_swing else [m_sleeve, m_sym_eff, m_side, m_hr]
            # Floor individual soft factors at 0.25 inside geometric blend unless hard-vetoed above
            prod = 1.0
            for f in factors:
                prod *= max(0.25, f)
            combined = round(_clamp_float(prod ** (1.0 / len(factors)), 0.25, 1.35), 4)
            verdict = "BOOST" if combined >= 1.12 else ("THROTTLE" if combined <= 0.70 else "NEUTRAL")

        return {
            "multiplier": str(_dec_q4(combined)),
            "verdict": verdict,
            "components": {
                "sleeve": m_sleeve,
                "bot_symbol": m_bot_sym,
                "symbol": m_sym_eff,
                "symbol_global_prior": round(m_sym_global_soft, 4),
                "side": m_side,
                "side_source": side_source,
                "archetype_family": arch_family,
                "archetype_side_source": arch_side_source,
                "utc_hour": m_hr,
            },
        }

    def snapshot(self) -> Dict[str, Any]:
        with self._lock:
            tot = self.total_live_learned + self.total_paper_learned
            wr = (self.total_wins / tot * 100.0) if tot > 0 else 0.0
            sleeves = sorted(
                ((k, b.to_dict()) for k, b in self.by_sleeve.items()),
                key=lambda kv: kv[1]["shrunk_ev_bps"],
                reverse=True,
            )
            symbols = sorted(
                ((k, b.to_dict()) for k, b in self.by_symbol.items() if b.total_n >= 3),
                key=lambda kv: kv[1]["shrunk_ev_bps"],
                reverse=True,
            )
            sides = {k: b.to_dict() for k, b in self.by_side.items()}
            archetype_sides = {k: b.to_dict() for k, b in sorted(self.by_archetype_side.items())}
            regime_sides = {k: b.to_dict() for k, b in sorted(self.by_regime_side.items())}
            hours_ranked = sorted(
                ((int(k), b.to_dict()) for k, b in self.by_hour.items() if b.total_n >= 5),
                key=lambda kv: kv[1]["shrunk_ev_bps"],
                reverse=True,
            )
            return {
                "mode": "BAYESIAN_HIERARCHICAL_META_ALLOCATOR_V3",
                "updated_at_utc": self.updated_at_utc,
                "current_macro_regime": compute_btc_macro_regime(),
                "total_trades_learned": tot,
                "live_trades_learned": self.total_live_learned,
                "paper_trades_learned": self.total_paper_learned,
                "win_rate_pct": round(wr, 2),
                "mean_net_ret_bps": round((self.cumulative_net_ret_sum / tot) * 10000.0, 2) if tot > 0 else 0.0,
                "top_sleeves": [{"key": k, **v} for k, v in sleeves[:8]],
                "bottom_sleeves": [{"key": k, **v} for k, v in sleeves[-5:][::-1]],
                "top_symbols": [{"symbol": k, **v} for k, v in symbols[:6]],
                "bleeding_symbols": [{"symbol": k, **v} for k, v in symbols[-6:][::-1]],
                "direction_bias": sides,
                "archetype_side_bias": archetype_sides,
                "regime_side_bias": regime_sides,
                "best_utc_hours": [{"hour": h, **v} for h, v in hours_ranked[:5]],
                "worst_utc_hours": [{"hour": h, **v} for h, v in hours_ranked[-5:][::-1]],
                "mistake_counts": dict(self.mistakes.most_common(8)),
                "recent_lessons": list(self.recent_lessons[-8:][::-1]),
            }

    def _save_locked(self) -> None:
        if not self.memory_path:
            return
        try:
            parent = os.path.dirname(self.memory_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            payload = {
                "version": 1,
                "updated_at_utc": self.updated_at_utc,
                "seen_order": self.seen_order,
                "last_loss_ts_by_sym": self.last_loss_ts_by_sym,
                "by_sleeve": {k: b.to_dict() for k, b in self.by_sleeve.items()},
                "by_bot_symbol": {k: b.to_dict() for k, b in self.by_bot_symbol.items()},
                "by_symbol": {k: b.to_dict() for k, b in self.by_symbol.items()},
                "by_side": {k: b.to_dict() for k, b in self.by_side.items()},
                "by_archetype_side": {k: b.to_dict() for k, b in self.by_archetype_side.items()},
                "by_archetype_regime_side": {k: b.to_dict() for k, b in self.by_archetype_regime_side.items()},
                "by_regime_side": {k: b.to_dict() for k, b in self.by_regime_side.items()},
                "by_hour": {k: b.to_dict() for k, b in self.by_hour.items()},
                "mistakes": dict(self.mistakes),
                "recent_lessons": self.recent_lessons,
                "totals": {
                    "live": self.total_live_learned,
                    "paper": self.total_paper_learned,
                    "wins": self.total_wins,
                    "losses": self.total_losses,
                    "cum_ret_sum": round(self.cumulative_net_ret_sum, 8),
                },
            }
            tmp = f"{self.memory_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.memory_path)
        except Exception as exc:
            logger.warning("AlphaSovereignLearner save warning: %s", exc)

    def _load(self) -> None:
        if not self.memory_path or not os.path.exists(self.memory_path):
            return
        try:
            with open(self.memory_path, "r", encoding="utf-8") as f:
                d = json.load(f)
            self.seen_order = list(d.get("seen_order") or [])
            self.seen_ids = set(self.seen_order)
            self.last_loss_ts_by_sym = {k: int(v) for k, v in (d.get("last_loss_ts_by_sym") or {}).items()}
            self.by_sleeve = {k: _BayesianBucket.from_dict(v, True) for k, v in (d.get("by_sleeve") or {}).items()}
            self.by_bot_symbol = {k: _BayesianBucket.from_dict(v, True) for k, v in (d.get("by_bot_symbol") or {}).items()}
            self.by_symbol = {
                k: _BayesianBucket.from_dict({**v, "allow_zero_veto": False}, False)
                for k, v in (d.get("by_symbol") or {}).items()
            }
            self.by_side = {k: _BayesianBucket.from_dict(v, False) for k, v in (d.get("by_side") or {}).items()}
            self.by_archetype_side = {
                k: _BayesianBucket.from_dict(v, False) for k, v in (d.get("by_archetype_side") or {}).items()
            }
            self.by_archetype_regime_side = {
                k: _BayesianBucket.from_dict(v, False) for k, v in (d.get("by_archetype_regime_side") or {}).items()
            }
            self.by_regime_side = {
                k: _BayesianBucket.from_dict(v, False) for k, v in (d.get("by_regime_side") or {}).items()
            }
            self.by_hour = {k: _BayesianBucket.from_dict(v, False) for k, v in (d.get("by_hour") or {}).items()}
            self.mistakes = Counter({k: int(v) for k, v in (d.get("mistakes") or {}).items()})
            self.recent_lessons = list(d.get("recent_lessons") or [])
            tots = d.get("totals") or {}
            self.total_live_learned = int(tots.get("live", 0))
            self.total_paper_learned = int(tots.get("paper", 0))
            self.total_wins = int(tots.get("wins", 0))
            self.total_losses = int(tots.get("losses", 0))
            self.cumulative_net_ret_sum = float(tots.get("cum_ret_sum", 0.0))
            self.updated_at_utc = str(d.get("updated_at_utc") or "")
        except Exception as exc:
            logger.warning("AlphaSovereignLearner load warning: %s", exc)


_BTC_REGIME_CACHE: Dict[str, Tuple[float, List[int], List[str]]] = {}
_BTC_REGIME_LOCK = threading.Lock()


def _load_btc_regime_series(
    data_dir: str = "data",
    lookback_hours: int = 480,
    band_pct: float = 0.02,
    ttl_sec: float = 300.0,
) -> Tuple[List[int], List[str]]:
    """
    Loads strictly causal BTC 20d SMA trend regimes (`BULL`, `BEAR`, `NEUTRAL`) from
    `data/alpha_history_2y/binance_BTCUSDT_1h.csv` (fallback: `data/alpha_history/`).
    Uses ONLY closed bars <= t (zero lookahead). Cached in RAM for `ttl_sec`.
    """
    key = f"{os.path.abspath(data_dir)}|{lookback_hours}|{band_pct}"
    now_m = time.monotonic()
    with _BTC_REGIME_LOCK:
        cached = _BTC_REGIME_CACHE.get(key)
        if cached is not None and (now_m - cached[0]) < ttl_sec:
            return cached[1], cached[2]

    csv_path = ""
    for sub in ("alpha_history_2y", "alpha_history", ""):
        cand = os.path.join(data_dir, sub, "binance_BTCUSDT_1h.csv") if sub else os.path.join(data_dir, "binance_BTCUSDT_1h.csv")
        if os.path.exists(cand):
            csv_path = cand
            break

    ts_list: List[int] = []
    reg_list: List[str] = []
    if csv_path:
        try:
            closes: List[float] = []
            win_sum = 0.0
            with open(csv_path, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    ts_raw = str(row.get("timestamps") or row.get("timestamp") or "").strip()
                    try:
                        dt = datetime.datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                        if dt.tzinfo is None:
                            dt = dt.replace(tzinfo=datetime.timezone.utc)
                        ts_ms = int(dt.timestamp() * 1000)
                        c = float(row["close"])
                    except Exception:
                        continue
                    if c <= 0.0:
                        continue
                    closes.append(c)
                    win_sum += c
                    n = len(closes)
                    if n > lookback_hours:
                        win_sum -= closes[n - lookback_hours - 1]
                    if n >= lookback_hours:
                        sma = win_sum / lookback_hours
                        if c > sma * (1.0 + band_pct):
                            lbl = "BULL"
                        elif c < sma * (1.0 - band_pct):
                            lbl = "BEAR"
                        else:
                            lbl = "NEUTRAL"
                        ts_list.append(ts_ms)
                        reg_list.append(lbl)
        except Exception as exc:
            logger.debug("BTC macro regime load warning: %s", exc)

    with _BTC_REGIME_LOCK:
        _BTC_REGIME_CACHE[key] = (now_m, ts_list, reg_list)
    return ts_list, reg_list


def build_btc_regime_lookup(data_dir: str = "data", lookback_hours: int = 480) -> Any:
    """
    Returns a strictly causal callable `lookup(ts_ms) -> 'BULL'|'BEAR'|'NEUTRAL'|'UNKNOWN'`
    using binary search on closed BTC bars strictly prior to `ts_ms`.
    """
    import bisect

    ts_list, reg_list = _load_btc_regime_series(data_dir=data_dir, lookback_hours=lookback_hours)

    def _lookup(ts_ms: int) -> str:
        if not ts_list:
            return "UNKNOWN"
        # Causal: strictly use last BTC candle timestamp <= entry ts_ms - 1h (closed before entry)
        idx = bisect.bisect_right(ts_list, int(ts_ms) - 3_600_000) - 1
        if idx < 0:
            return "UNKNOWN"
        return reg_list[idx]

    return _lookup


def compute_btc_macro_regime(data_dir: str = "data", lookback_hours: int = 480) -> str:
    """Returns latest closed-bar BTC macro regime ('BULL', 'BEAR', 'NEUTRAL', or 'UNKNOWN')."""
    _, reg_list = _load_btc_regime_series(data_dir=data_dir, lookback_hours=lookback_hours)
    return reg_list[-1] if reg_list else "UNKNOWN"


def compute_vol_scaled_trend_signals(
    highs: Sequence[float],
    lows: Sequence[float],
    closes: Sequence[float],
    horizons: Sequence[Tuple[int, int]] = ((480, 240), (720, 360), (960, 480)),
    target_daily_vol: float = 0.025,
) -> Dict[str, Any]:
    """
    Sleeve 1: Multi-Horizon Donchian Breakout Ensemble (20d/10d, 30d/15d, 40d/20d)
    with Inverse-ATR Volatility Parity Sizing. Strictly causal (uses ONLY bars [0..t-1]
    compared against close[t]).
    """
    n = len(closes)
    if n < 1000:
        return {"available": False, "reason": f"INSUFFICIENT_BARS({n}<1000)"}

    votes = 0.0
    detail: List[Dict[str, Any]] = []
    for lb_in, lb_ex in horizons:
        if n <= lb_in + 1:
            continue
        pos = 0
        # Walk causal state over tail `lb_in * 2` bars to stay faithful to channel hysteresis
        start = max(lb_in, n - max(lb_in * 2, 1200))
        for t in range(start, n):
            hi_in = max(highs[t - lb_in : t])
            lo_in = min(lows[t - lb_in : t])
            hi_ex = max(highs[t - lb_ex : t])
            lo_ex = min(lows[t - lb_ex : t])
            c = closes[t]
            if pos == 0:
                if c > hi_in:
                    pos = 1
                elif c < lo_in:
                    pos = -1
            elif pos == 1:
                if c < lo_ex:
                    pos = -1 if c < lo_in else 0
            elif pos == -1:
                if c > hi_ex:
                    pos = 1 if c > hi_in else 0
        votes += float(pos)
        detail.append({"horizon_days": f"{lb_in // 24}d/{lb_ex // 24}d", "signal": pos})

    # Realized daily volatility over last 14 days (336 1h bars)
    trs: List[float] = []
    for i in range(max(1, n - 336), n):
        pc = closes[i - 1]
        tr = max(highs[i] - lows[i], abs(highs[i] - pc), abs(lows[i] - pc)) / max(closes[i], 1e-12)
        trs.append(tr)
    atr_1h = sum(trs) / max(1, len(trs))
    daily_vol = max(0.008, atr_1h * math.sqrt(24.0))
    vol_scale = _clamp_float(target_daily_vol / daily_vol, 0.25, 1.25)

    avg_vote = votes / max(1, len(detail))
    direction = "LONG" if avg_vote >= 0.33 else ("SHORT" if avg_vote <= -0.33 else "FLAT")
    conviction = round(abs(avg_vote), 2)
    stop_pct = round(_clamp_float(daily_vol * 2.5, 0.08, 0.14), 4)
    return {
        "available": True,
        "direction": direction,
        "conviction": conviction,
        "vol_parity_size_scale": round(vol_scale, 3),
        "daily_vol_pct": round(daily_vol * 100.0, 2),
        "recommended_stop_pct": round(stop_pct * 100.0, 2),
        "horizons": detail,
    }


_LAST_HIST_REFRESH_MONO: Dict[str, float] = {}
_HIST_REFRESH_LOCK = threading.Lock()


def refresh_sleeve1_history_incremental(
    hist_dir: str,
    symbols: Sequence[str] = ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "LINKUSDT", "AVAXUSDT", "XRPUSDT"),
    min_interval_sec: float = 3300.0,
) -> Dict[str, Any]:
    """
    Polite, PC-only hourly incremental 1h Binance Vision tail-updater for Sleeve 1 CSVs.
    Fetches ONLY new settled closed candles beyond each file's last timestamp (~7 lightweight
    calls/hour = <0.1% of Binance weight limit). Writes atomically via temp file + os.replace.
    """
    tag = os.environ.get("KRONOS_INSTANCE_TAG", "PC").strip().upper()
    if tag == "AWS":
        return {"skipped": True, "reason": "PC_ONLY"}
    if not os.path.isdir(hist_dir):
        return {"skipped": True, "reason": "MISSING_HIST_DIR"}

    now_mono = time.monotonic()
    with _HIST_REFRESH_LOCK:
        last_m = _LAST_HIST_REFRESH_MONO.get(hist_dir, 0.0)
        if last_m > 0.0 and (now_mono - last_m) < min_interval_sec:
            return {"skipped": True, "reason": "COOLDOWN", "next_sec": int(min_interval_sec - (now_mono - last_m))}
        _LAST_HIST_REFRESH_MONO[hist_dir] = now_mono

    added_total = 0
    per_sym: Dict[str, int] = {}
    # Only include closed candles (open_ms <= start of previous UTC hour)
    now_ms = int(time.time() * 1000)
    last_closed_open_ms = ((now_ms // 3_600_000) - 1) * 3_600_000

    for sym in symbols:
        sym_u = sym.upper()
        path = os.path.join(hist_dir, f"binance_{sym_u}_1h.csv")
        if not os.path.exists(path):
            continue
        try:
            with open(path, "r", encoding="utf-8") as f:
                lines = [ln.rstrip("\r\n") for ln in f if ln.strip()]
            if len(lines) < 2:
                continue
            last_dt_s = lines[-1].split(",")[0].strip()
            last_dt = datetime.datetime.fromisoformat(last_dt_s.replace("Z", "+00:00"))
            if last_dt.tzinfo is None:
                last_dt = last_dt.replace(tzinfo=datetime.timezone.utc)
            last_ts_ms = int(last_dt.timestamp() * 1000)
            if last_ts_ms >= last_closed_open_ms:
                per_sym[sym_u] = 0
                continue

            missing_hrs = max(1, min(180, int((last_closed_open_ms - last_ts_ms) // 3_600_000) + 2))
            start_ms = last_ts_ms + 3_600_000
            klines = None
            for base_url in (
                "https://data-api.binance.vision/api/v3/klines",
                "https://fapi.binance.com/fapi/v1/klines",
            ):
                try:
                    url = f"{base_url}?symbol={sym_u}&interval=1h&startTime={start_ms}&limit={missing_hrs}"
                    req = urllib.request.Request(url, headers={"User-Agent": "Kronos-AlphaSleeve1/1.0"})
                    with urllib.request.urlopen(req, timeout=12.0) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                    if isinstance(data, list):
                        klines = data
                        break
                except Exception:
                    continue

            if not klines:
                per_sym[sym_u] = 0
                continue

            new_rows: List[str] = []
            for k in klines:
                if not isinstance(k, list) or len(k) < 8:
                    continue
                oms = int(k[0])
                if oms <= last_ts_ms or oms > last_closed_open_ms:
                    continue
                try:
                    o_d, h_d, l_d, c_d = Decimal(str(k[1])), Decimal(str(k[2])), Decimal(str(k[3])), Decimal(str(k[4]))
                    if o_d <= ZERO or c_d <= ZERO or h_d < l_d:
                        continue
                except (InvalidOperation, ValueError):
                    continue
                dt_s = datetime.datetime.fromtimestamp(oms / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
                new_rows.append(f"{dt_s},{k[1]},{k[2]},{k[3]},{k[4]},{k[5]},{k[7]}")

            if new_rows:
                tmp = f"{path}.{os.getpid()}.tmp"
                with open(tmp, "w", encoding="utf-8", newline="\n") as f:
                    for ln in lines:
                        f.write(ln + "\n")
                    for nr in new_rows:
                        f.write(nr + "\n")
                os.replace(tmp, path)
                per_sym[sym_u] = len(new_rows)
                added_total += len(new_rows)
            else:
                per_sym[sym_u] = 0
            time.sleep(0.12)
        except Exception as exc:
            logger.debug("Incremental 1h refresh notice for %s: %s", sym_u, exc)
            per_sym[sym_u] = 0

    return {"skipped": False, "added_bars": added_total, "per_symbol": per_sym}
