"""
src/quant/alpha/fleet_consensus.py — Ring 2 (PRO_TRADER) All-Bots-Combined Synthesis Engine.

Bridges Ring 1 (Universal Eye / `AlphaSovereignLearner` across all 12 fleet bots) into Ring 2
(BOT-13's own `Sleeve1PaperTrader` + `DynamicAlphaEvolver`) so BOT-13 trades like an apex
multi-pod CIO combining all bots' learnings while obeying 5 formal axioms:
  1. Strict Causality (Zero-Lookahead): strictly filters `0 < r.exit_ts_ms <= eval_ts_ms`.
  2. Exact Decimal Math: all multipliers quantized to `Decimal("0.0001")` (`ROUND_HALF_UP`).
  3. Zero Double-Counting: weighted style fusion equals exact `TREND` baseline when pure Donchian.
  4. Cross-Pod Synergy + 4h Tactical Contagion Shield: hard-vetoes (`0.0000`) when >= 3 distinct
     sibling bots just lost on the exact `(symbol, side)` within 4h (0 winners).
  5. Scale Invariance: uses strictly percentage returns (`net_return_pct`), never dollar notionals.
"""

from __future__ import annotations

import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Sequence, Tuple

from src.quant.alpha.alpha_replay_buffer import AlphaReplayBuffer
from src.quant.alpha.contracts import MAX_ALLOC_MULTIPLIER, Q4, ZERO, verify_multiplier_contract
from src.quant.alpha.schemas import FleetTradeRecord, TradeProvenance
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner


ONE = Decimal("1.0000")
ORTHOGONAL_FAMILIES: Tuple[str, ...] = ("TREND", "MEAN_REVERSION", "ORDERFLOW", "AI_FORECAST")


def _dec(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


def _norm_side(side: str) -> str:
    return "LONG" if str(side or "").upper() in ("BUY", "LONG") else "SHORT"


class FleetConsensusSynthesizer:
    """
    Synthesizes all fleet bots' settled wins and losses (across TREND, MEAN_REVERSION,
    ORDERFLOW, and AI_FORECAST) into one contract-verified Decimal allocation for BOT-13.
    """

    def __init__(
        self,
        sovereign: AlphaSovereignLearner,
        replay_buffer: Optional[AlphaReplayBuffer] = None,
        contagion_window_ms: int = 14_400_000,
    ):
        self.sovereign = sovereign
        self.replay_buffer = replay_buffer
        self.contagion_window_ms = max(60_000, int(contagion_window_ms))

    def _resolve_causal_learner(
        self,
        eval_ts_ms: int,
        records_override: Optional[Sequence[FleetTradeRecord]],
        strict_causal_replay: bool,
        macro_regime: Optional[str],
    ) -> Tuple[AlphaSovereignLearner, List[FleetTradeRecord]]:
        """
        Resolves the strictly causal learner and filtered tactical record list for `eval_ts_ms`.
        When `records_override` is supplied (or `strict_causal_replay=True`), constructs an
        ephemeral causal learner containing ONLY records with `0 < r.exit_ts_ms <= eval_ts_ms`.
        """
        if records_override is not None:
            raw_recs = list(records_override)
            causal_recs = [
                r for r in raw_recs
                if r.provenance != TradeProvenance.LEGACY_PAPER
                and (eval_ts_ms <= 0 or (0 < int(r.exit_ts_ms) <= eval_ts_ms))
            ]
            learner = AlphaSovereignLearner(memory_path="")
            reg_lookup = (lambda _ts, _r=str(macro_regime).upper(): _r) if macro_regime else None
            if causal_recs:
                learner.ingest_records(causal_recs, macro_regime_lookup=reg_lookup)
            return learner, causal_recs

        buf_recs = self.replay_buffer.get_records(include_ghosts=False) if self.replay_buffer is not None else []
        causal_recs = [
            r for r in buf_recs
            if r.provenance != TradeProvenance.LEGACY_PAPER
            and (eval_ts_ms <= 0 or (0 < int(r.exit_ts_ms) <= eval_ts_ms))
        ]
        if strict_causal_replay:
            learner = AlphaSovereignLearner(memory_path="")
            reg_lookup = (lambda _ts, _r=str(macro_regime).upper(): _r) if macro_regime else None
            if causal_recs:
                learner.ingest_records(causal_recs, macro_regime_lookup=reg_lookup)
            return learner, causal_recs

        return self.sovereign, causal_recs

    def _compute_style_weights(self, genome: Optional[Any]) -> Tuple[Decimal, Decimal, Decimal]:
        if genome is None:
            return ONE, ZERO, ZERO
        w_trend = max(ZERO, _dec(getattr(genome, "w_donchian", 1.0), "1.0")) + max(
            ZERO, _dec(getattr(genome, "w_momentum", 0.0), "0.0")
        )
        w_mr = max(ZERO, _dec(getattr(genome, "w_pullback", 0.0), "0.0"))
        w_of = max(ZERO, _dec(getattr(genome, "w_squeeze", 0.0), "0.0"))
        tot = w_trend + w_mr + w_of
        if tot <= ZERO:
            return ONE, ZERO, ZERO
        return (w_trend / tot), (w_mr / tot), (w_of / tot)

    def _compute_cross_pod_synergy(
        self,
        learner: AlphaSovereignLearner,
        side_key: str,
        reg_u: str,
    ) -> Tuple[Decimal, str, Dict[str, Dict[str, Any]]]:
        """
        Evaluates orthogonal cross-pod agreement across all 4 fleet archetype families:
        TREND, MEAN_REVERSION, ORDERFLOW, AI_FORECAST.
        """
        family_stats: Dict[str, Dict[str, Any]] = {}
        k_pos = 0
        k_zero = 0

        with learner._lock:
            for fam in ORTHOGONAL_FAMILIES:
                bucket = None
                if reg_u in ("BULL", "BEAR", "NEUTRAL"):
                    cand = learner.by_archetype_regime_side.get(f"{fam}|{reg_u}|{side_key}")
                    if cand is not None and cand.total_n >= 3:
                        bucket = cand
                if bucket is None:
                    bucket = learner.by_archetype_side.get(f"{fam}|{side_key}")

                if bucket is not None:
                    n_f = int(bucket.total_n)
                    m_f = _dec(f"{bucket.risk_multiplier:.4f}", "1.0000").quantize(Q4, rounding=ROUND_HALF_UP)
                else:
                    n_f = 0
                    m_f = ONE

                family_stats[fam] = {"n": n_f, "multiplier": str(m_f)}
                if n_f >= 8 and m_f >= Decimal("1.0500"):
                    k_pos += 1
                if n_f >= 18 and m_f == ZERO:
                    k_zero += 1

        ai_n = int(family_stats["AI_FORECAST"]["n"])
        ai_m = _dec(family_stats["AI_FORECAST"]["multiplier"], "1.0000")

        if k_pos >= 2 and k_zero == 0:
            return Decimal("1.1000"), "SYNERGY_MULTI_POD_BOOST", family_stats
        if k_pos == 1 and k_zero == 0 and ai_n >= 5 and ai_m >= Decimal("1.0300"):
            return Decimal("1.0500"), "SYNERGY_AI_CONFIRMED", family_stats
        if k_zero >= 2 and k_pos == 0:
            return Decimal("0.8500"), "SYNERGY_MULTI_POD_DRAG", family_stats
        return ONE, "SYNERGY_NEUTRAL", family_stats

    def _compute_tactical_contagion(
        self,
        causal_recs: Sequence[FleetTradeRecord],
        symbol: str,
        side_key: str,
        eval_ts_ms: int,
    ) -> Tuple[Decimal, str, int, int]:
        """
        Causal 4h tactical contagion shield over distinct external sibling bots on `(symbol, side)`.
        Uses strictly percentage returns (`net_return_pct`), guaranteeing dollar-scale invariance.
        """
        if eval_ts_ms <= 0 or not causal_recs:
            return ONE, "CONTAGION_NONE", 0, 0

        sym_u = symbol.upper()
        win_start = eval_ts_ms - self.contagion_window_ms
        per_bot_ret: Dict[str, Decimal] = {}

        for r in causal_recs:
            if r.provenance == TradeProvenance.LEGACY_PAPER:
                continue
            bot_u = str(r.bot_id or "").upper()
            if not bot_u or bot_u == "ALPHA_SLEEVE_1":
                continue
            if str(r.symbol or "").upper() != sym_u:
                continue
            if _norm_side(r.side) != side_key:
                continue
            ex_ts = int(r.exit_ts_ms or 0)
            if ex_ts <= 0 or ex_ts < win_start or ex_ts > eval_ts_ms:
                continue
            per_bot_ret[bot_u] = per_bot_ret.get(bot_u, ZERO) + _dec(r.net_return_pct, "0")

        b_loss = sum(1 for v in per_bot_ret.values() if v < ZERO)
        b_win = sum(1 for v in per_bot_ret.values() if v > ZERO)

        if b_loss >= 3 and b_win == 0:
            return ZERO, "VETO_FLEET_CONTAGION_3BOTS", b_loss, b_win
        if b_loss == 2 and b_win == 0:
            return Decimal("0.5000"), "THROTTLE_FLEET_CONTAGION_2BOTS", b_loss, b_win
        if b_win >= 2 and b_loss == 0:
            return Decimal("1.0800"), "BOOST_FLEET_CONFLUENCE_2BOTS", b_loss, b_win
        return ONE, "CONTAGION_NONE", b_loss, b_win

    def recommend_pro_allocation(
        self,
        symbol: str,
        side: str,
        eval_ts_ms: int = 0,
        macro_regime: Optional[str] = None,
        utc_hour: Optional[int] = None,
        genome: Optional[Any] = None,
        records_override: Optional[Sequence[FleetTradeRecord]] = None,
        strict_causal_replay: bool = False,
    ) -> Dict[str, Any]:
        """
        Computes BOT-13's unified Pro-Trader allocation multiplier combining:
          1. Multi-archetype style-aligned sovereign posteriors (zero double-counting)
          2. Orthogonal 4-family cross-pod synergy
          3. Causal 4h sibling-bot tactical contagion shield
        """
        side_key = _norm_side(side)
        reg_u = str(macro_regime or "").upper() if macro_regime else ""
        hr = utc_hour
        if hr is None and eval_ts_ms > 0:
            hr = datetime.datetime.fromtimestamp(eval_ts_ms / 1000.0, tz=datetime.timezone.utc).hour

        learner, causal_recs = self._resolve_causal_learner(
            eval_ts_ms=eval_ts_ms,
            records_override=records_override,
            strict_causal_replay=strict_causal_replay,
            macro_regime=reg_u or None,
        )

        # Step B: Multi-Archetype Style-Aligned Sovereign Fusion (Zero Double-Counting)
        w_trend, w_mr, w_of = self._compute_style_weights(genome)
        style_parts: List[Tuple[Decimal, str, str]] = [
            (w_trend, "ALPHA_SLEEVE_1", "DONCHIAN_VOL_PARITY_20_30_40"),
            (w_mr, "ALPHA_STYLE_MR", "MEAN_REVERSION_PULLBACK"),
            (w_of, "ALPHA_STYLE_OF", "ORDERFLOW_BREAKOUT"),
        ]
        m_style = ZERO
        style_breakdown: Dict[str, str] = {}
        for w_k, style_bot_id, proto_arch in style_parts:
            if w_k <= ZERO:
                continue
            alloc = learner.recommend_risk_multiplier(
                style_bot_id,
                proto_arch,
                symbol,
                side_key,
                utc_hour=hr,
                macro_regime=reg_u or None,
            )
            m_k = _dec(alloc["multiplier"], "1.0000")
            m_style += w_k * m_k
            style_breakdown[proto_arch] = str(m_k.quantize(Q4, rounding=ROUND_HALF_UP))

        m_style = m_style.quantize(Q4, rounding=ROUND_HALF_UP)

        # Step C: Cross-Pod Synergy
        m_synergy, synergy_tag, family_stats = self._compute_cross_pod_synergy(learner, side_key, reg_u)

        # Step D: Causal 4h Tactical Contagion Shield
        m_contagion, contagion_tag, b_loss, b_win = self._compute_tactical_contagion(
            causal_recs=causal_recs,
            symbol=symbol,
            side_key=side_key,
            eval_ts_ms=eval_ts_ms,
        )

        # Step E: Final Bounded Contract-Verified Allocation
        m_raw = (m_style * m_synergy * m_contagion).quantize(Q4, rounding=ROUND_HALF_UP)
        m_clamped = min(MAX_ALLOC_MULTIPLIER, max(ZERO, m_raw))
        m_final = verify_multiplier_contract(m_clamped)

        if m_contagion == ZERO:
            verdict = "VETO_FLEET_CONTAGION_3BOTS"
        elif m_final == ZERO:
            verdict = "VETO_PROVEN_BLEEDER"
        elif m_final >= Decimal("1.0800"):
            verdict = "BOOST_PROVEN_EDGE"
        elif m_final <= Decimal("0.6500"):
            verdict = "THROTTLE_NEGATIVE_DRIFT"
        else:
            verdict = "NEUTRAL_PRIOR"

        return {
            "symbol": symbol.upper(),
            "side": side_key,
            "macro_regime": reg_u or "UNKNOWN",
            "multiplier": str(m_final),
            "verdict": verdict,
            "components": {
                "style_multiplier": str(m_style),
                "synergy_multiplier": str(m_synergy),
                "synergy_tag": synergy_tag,
                "contagion_multiplier": str(m_contagion),
                "contagion_tag": contagion_tag,
                "contagion_bleeding_bots_4h": b_loss,
                "contagion_winning_bots_4h": b_win,
                "style_breakdown": style_breakdown,
                "family_posteriors": family_stats,
            },
        }

    def snapshot(
        self,
        macro_regime: Optional[str] = None,
        genome: Optional[Any] = None,
    ) -> Dict[str, Any]:
        reg_u = str(macro_regime or "").upper()
        _, syn_long_tag, fam_long = self._compute_cross_pod_synergy(self.sovereign, "LONG", reg_u)
        _, syn_short_tag, fam_short = self._compute_cross_pod_synergy(self.sovereign, "SHORT", reg_u)
        w_trend, w_mr, w_of = self._compute_style_weights(genome)
        return {
            "macro_regime": reg_u or "UNKNOWN",
            "contagion_window_hours": round(self.contagion_window_ms / 3_600_000.0, 2),
            "active_style_weights": {
                "TREND": str(w_trend.quantize(Q4, rounding=ROUND_HALF_UP)),
                "MEAN_REVERSION": str(w_mr.quantize(Q4, rounding=ROUND_HALF_UP)),
                "ORDERFLOW": str(w_of.quantize(Q4, rounding=ROUND_HALF_UP)),
            },
            "synergy_long_tag": syn_long_tag,
            "synergy_short_tag": syn_short_tag,
            "family_posteriors_long": fam_long,
            "family_posteriors_short": fam_short,
        }
