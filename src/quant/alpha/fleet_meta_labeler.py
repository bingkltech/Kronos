"""
src/quant/alpha/fleet_meta_labeler.py — Brain A 18D Fleet Calibrated Meta-Labeler (Lopez de Prado).

Trains strictly on genuine 18D entry-time microstructure telemetry (`has_real_telemetry=True`)
from live and realistic-paper fleet trades using chronological Purged & Embargoed Walk-Forward
folds (zero lookahead, zero leakage):
  - Predicts P(net profitable after fees & slippage | 18D state)
  - Evaluated strictly on Brier Skill Score (BSS > 0), ROC-AUC (>= 0.55), and Counterfactual
    Selectivity vs. BOTH Raw (1.0x) and the Blind Constant Haircut benchmark
  - Hard-gated on minimum genuine 18D sample count (`min_real_samples=150`); returns neutral
    1.0000 while collecting samples.

Strictly enforces AGENTS.md #1 (Decimal financial outputs) and Lesson #23 (PC-only training).
"""

from __future__ import annotations

from dataclasses import dataclass
import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
import math
import os
from typing import Any, Dict, List, Optional, Sequence, Tuple

import torch
import torch.nn.functional as F

from src.quant.alpha.schemas import FleetTradeRecord, STATE_DIM, TradeProvenance
from src.quant.alpha.shadow_audit import evaluate_counterfactual_series
from src.quant.alpha.sovereign_learner import normalize_archetype_family
from src.quant.darwin.evolution_engine import build_purged_walk_forward_folds

ZERO = Decimal("0")
ONE = Decimal("1")
Q4 = Decimal("0.0001")
META_FEATURE_DIM = STATE_DIM + 5  # 18D side-aligned state + side_sign + 4 archetype one-hots
DIRECTIONAL_INDICES = (0, 1, 2, 7, 17)  # obi, cvd_z_tanh, stoikov_skew_tanh, x_t, btc_tide_1m_tanh


def build_side_aligned_features(
    state_vector: Sequence[float],
    side: str = "BUY",
    strategy_archetype: str = "OTHER",
    bot_id: str = "",
) -> Tuple[float, ...]:
    """
    M5 Side-Aligned & Archetype-Conditioned 23D feature map:
    Multiplies directional microstructure features by trade side (+1 LONG, -1 SHORT)
    so LONG and SHORT winners reinforce instead of cancelling linear weights, and appends
    side_sign + 4 archetype family indicators.
    """
    s = 1.0 if str(side or "BUY").upper() in ("BUY", "LONG") else -1.0
    vec = [float(v) for v in state_vector[:STATE_DIM]]
    if len(vec) < STATE_DIM:
        vec.extend([0.0] * (STATE_DIM - len(vec)))
    for idx in DIRECTIONAL_INDICES:
        vec[idx] = vec[idx] * s
    arch = normalize_archetype_family(bot_id, strategy_archetype)
    vec.extend([
        s,
        1.0 if arch == "TREND" else 0.0,
        1.0 if arch == "AI_FORECAST" else 0.0,
        1.0 if arch == "ORDERFLOW" else 0.0,
        1.0 if arch == "MEAN_REVERSION" else 0.0,
    ])
    return tuple(vec)


def _compute_roc_auc(y_true: Sequence[int], y_prob: Sequence[float]) -> float:
    """Exact rank-based ROC-AUC without external ML dependencies."""
    n = len(y_true)
    if n < 2:
        return 0.5
    pos = sum(1 for y in y_true if y == 1)
    neg = n - pos
    if pos == 0 or neg == 0:
        return 0.5
    pairs = sorted(zip(y_prob, y_true), key=lambda item: item[0])
    rank_sum_pos = 0.0
    i = 0
    while i < n:
        j = i
        while j + 1 < n and abs(pairs[j + 1][0] - pairs[i][0]) <= 1e-12:
            j += 1
        avg_rank = 0.5 * (i + j) + 1.0
        for k in range(i, j + 1):
            if pairs[k][1] == 1:
                rank_sum_pos += avg_rank
        i = j + 1
    auc = (rank_sum_pos - pos * (pos + 1) / 2.0) / (pos * neg)
    return round(max(0.0, min(1.0, auc)), 4)


def probability_to_risk_multiplier(prob_win: float) -> Decimal:
    """
    Maps calibrated win probability p in [0, 1] into a bounded risk multiplier in [0.00, 1.35]:
      - p < 0.30 -> 0.0000 (hard veto on low-quality microstructure setups)
      - 0.30 <= p < 0.50 -> linear [0.25, 1.00]
      - 0.50 <= p <= 0.80 -> linear [1.00, 1.35]
      - p > 0.80 -> capped 1.3500
    """
    p = max(0.0, min(1.0, float(prob_win)))
    if p < 0.30:
        return ZERO.quantize(Q4)
    if p < 0.50:
        mult = 0.25 + ((p - 0.30) / 0.20) * 0.75
    else:
        mult = 1.00 + min(1.0, (p - 0.50) / 0.30) * 0.35
    return Decimal(str(round(max(0.0, min(1.35, mult)), 4))).quantize(Q4, rounding=ROUND_HALF_UP)


@dataclass
class FleetMetaLabelerReport:
    status: str
    certified: bool
    real_18d_count: int
    min_real_samples: int
    oos_samples: int
    oos_brier_score: float
    base_brier_score: float
    brier_skill_score: float
    oos_roc_auc: float
    oos_raw_net_pnl_usd: str
    oos_alpha_net_pnl_usd: str
    oos_blind_haircut_net_pnl_usd: str
    oos_selectivity_delta_usd: str
    oos_beats_blind_haircut: bool
    oos_raw_pf: str
    oos_alpha_pf: str
    updated_at_utc: str
    reasons: List[str]

    def to_dict(self) -> Dict[str, Any]:
        return {
            "status": self.status,
            "certified": self.certified,
            "real_18d_count": self.real_18d_count,
            "min_real_samples": self.min_real_samples,
            "oos_samples": self.oos_samples,
            "oos_brier_score": self.oos_brier_score,
            "base_brier_score": self.base_brier_score,
            "brier_skill_score": self.brier_skill_score,
            "oos_roc_auc": self.oos_roc_auc,
            "oos_raw_net_pnl_usd": self.oos_raw_net_pnl_usd,
            "oos_alpha_net_pnl_usd": self.oos_alpha_net_pnl_usd,
            "oos_blind_haircut_net_pnl_usd": self.oos_blind_haircut_net_pnl_usd,
            "oos_selectivity_delta_usd": self.oos_selectivity_delta_usd,
            "oos_beats_blind_haircut": self.oos_beats_blind_haircut,
            "oos_raw_pf": self.oos_raw_pf,
            "oos_alpha_pf": self.oos_alpha_pf,
            "updated_at_utc": self.updated_at_utc,
            "reasons": list(self.reasons),
        }


class AlphaFleetMetaLabeler:
    """
    Purged Walk-Forward L2-Regularized Calibrated Meta-Labeler over 18D entry-time state vectors.
    """

    def __init__(
        self,
        state_path: str = "candidates/alpha_gens/fleet_meta_labeler_state.json",
        min_real_samples: int = 150,
        l2_reg: float = 0.10,
        lr: float = 0.08,
        epochs: int = 120,
    ):
        self.state_path = state_path
        self.min_real_samples = max(20, int(min_real_samples))
        self.l2_reg = float(l2_reg)
        self.lr = float(lr)
        self.epochs = max(10, int(epochs))

        self.weights: List[float] = [0.0] * META_FEATURE_DIM
        self.bias: float = 0.0
        self.feat_mean: List[float] = [0.0] * META_FEATURE_DIM
        self.feat_std: List[float] = [1.0] * META_FEATURE_DIM
        self.last_report: Optional[FleetMetaLabelerReport] = None
        self._load()

    @staticmethod
    def _fit_logistic_fold(
        x_tr: List[Tuple[float, ...]],
        y_tr: List[int],
        w_tr: List[float],
        l2_reg: float,
        lr: float,
        epochs: int,
    ) -> Tuple[List[float], float, List[float], List[float]]:
        """Fits standardized L2-regularized weighted logistic regression strictly on train fold."""
        n = len(x_tr)
        d = len(x_tr[0])
        means = [sum(row[j] for row in x_tr) / n for j in range(d)]
        stds = []
        for j in range(d):
            var = sum((row[j] - means[j]) ** 2 for row in x_tr) / max(1, n)
            stds.append(math.sqrt(var) if var > 1e-8 else 1.0)

        x_norm = [[(row[j] - means[j]) / stds[j] for j in range(d)] for row in x_tr]
        xt = torch.tensor(x_norm, dtype=torch.float32)
        yt = torch.tensor(y_tr, dtype=torch.float32)
        wt = torch.tensor(w_tr, dtype=torch.float32)
        wt = wt / wt.sum().clamp(min=1e-8)

        # M5 Base-rate-calibrated provenance weights (no artificial 0.5/pos_rate distortion that ruins Brier Score)
        pos_rate = max(0.05, min(0.95, float(yt.mean().item())))
        sw = wt

        w_param = torch.zeros(d, dtype=torch.float32, requires_grad=True)
        b_param = torch.tensor(math.log(pos_rate / (1.0 - pos_rate)), dtype=torch.float32, requires_grad=True)
        opt = torch.optim.Adam([w_param, b_param], lr=lr)

        for _ in range(epochs):
            opt.zero_grad()
            logits = xt @ w_param + b_param
            bce = F.binary_cross_entropy_with_logits(logits, yt, reduction="none")
            loss = torch.sum(sw * bce) + l2_reg * torch.sum(w_param * w_param)
            loss.backward()
            opt.step()

        return (
            [round(float(v), 6) for v in w_param.detach().tolist()],
            round(float(b_param.detach().item()), 6),
            [round(float(v), 6) for v in means],
            [round(float(v), 6) for v in stds],
        )

    @staticmethod
    def _predict_probs(
        x_rows: Sequence[Sequence[float]],
        weights: Sequence[float],
        bias: float,
        means: Sequence[float],
        stds: Sequence[float],
    ) -> List[float]:
        out: List[float] = []
        for row in x_rows:
            z = bias
            for j in range(len(weights)):
                z += weights[j] * ((float(row[j]) - means[j]) / stds[j])
            z = max(-20.0, min(20.0, z))
            out.append(1.0 / (1.0 + math.exp(-z)))
        return out

    def predict_probability(
        self,
        state_vector: Sequence[float],
        side: str = "BUY",
        strategy_archetype: str = "OTHER",
        bot_id: str = "",
    ) -> float:
        if len(state_vector) != STATE_DIM:
            return 0.5
        feat = build_side_aligned_features(state_vector, side=side, strategy_archetype=strategy_archetype, bot_id=bot_id)
        return round(self._predict_probs([feat], self.weights, self.bias, self.feat_mean, self.feat_std)[0], 4)

    def recommend_multiplier(
        self,
        state_vector: Sequence[float],
        side: str = "BUY",
        strategy_archetype: str = "OTHER",
        bot_id: str = "",
    ) -> Dict[str, Any]:
        """Returns neutral 1.0000 while uncertified or quarantined; calibrated multiplier once certified."""
        prob = self.predict_probability(state_vector, side=side, strategy_archetype=strategy_archetype, bot_id=bot_id)
        certified = bool(self.last_report and self.last_report.certified)
        if not certified:
            return {
                "multiplier": "1.0000",
                "prob_win": prob,
                "certified": False,
                "status": self.last_report.status if self.last_report else "UNINITIALIZED",
            }
        mult = probability_to_risk_multiplier(prob)
        return {
            "multiplier": str(mult),
            "prob_win": prob,
            "certified": True,
            "status": "CERTIFIED_META_LABELER",
        }

    def evaluate_and_train(self, records: Sequence[FleetTradeRecord]) -> FleetMetaLabelerReport:
        """
        Runs strictly causal Purged & Embargoed Walk-Forward evaluation over genuine 18D
        telemetry records, then fits production weights on all real 18D records.
        Strictly PC-only (Lesson #23).
        """
        tag = os.environ.get("KRONOS_INSTANCE_TAG", "PC").strip().upper()
        if tag == "AWS":
            raise RuntimeError("PC_ONLY_ENFORCEMENT: AlphaFleetMetaLabeler training is forbidden on AWS (Lesson #23).")

        real_recs = [
            r for r in records
            if r.has_real_telemetry
            and r.provenance in (TradeProvenance.LIVE, TradeProvenance.REALISTIC_PAPER)
            and len(r.state_vector) == STATE_DIM
        ]
        real_recs.sort(key=lambda r: (r.entry_ts_ms, r.exit_ts_ms, r.record_id))
        now_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()
        n_real = len(real_recs)

        if n_real < 30:
            rep = FleetMetaLabelerReport(
                status="COLLECTING_18D_SAMPLES",
                certified=False,
                real_18d_count=n_real,
                min_real_samples=self.min_real_samples,
                oos_samples=0,
                oos_brier_score=0.25,
                base_brier_score=0.25,
                brier_skill_score=0.0,
                oos_roc_auc=0.5,
                oos_raw_net_pnl_usd="0.0000",
                oos_alpha_net_pnl_usd="0.0000",
                oos_blind_haircut_net_pnl_usd="0.0000",
                oos_selectivity_delta_usd="0.0000",
                oos_beats_blind_haircut=False,
                oos_raw_pf="0.0000",
                oos_alpha_pf="0.0000",
                updated_at_utc=now_utc,
                reasons=[f"Real 18D telemetry {n_real} < 30 minimum for purged walk-forward validation."],
            )
            self.last_report = rep
            self._save()
            return rep

        n_bars = n_real * 2 + 1
        folds = build_purged_walk_forward_folds(
            total_bars=n_bars,
            n_folds=3,
            purge_bars=4,
            embargo_bars=4,
            min_train_bars=max(24, n_bars // 3),
        )

        oos_y: List[int] = []
        oos_p: List[float] = []
        oos_cf_rows: List[Tuple[Decimal, Decimal, Decimal]] = []

        for fold in folds:
            tr_recs = [r for idx, r in enumerate(real_recs) if (idx * 2 + 1) <= fold.train_bar_end]
            va_recs = [
                r for idx, r in enumerate(real_recs)
                if (idx * 2) >= fold.val_bar_start and (idx * 2 + 1) <= fold.val_bar_end
            ]
            if len(tr_recs) < 12 or not va_recs:
                continue
            y_tr = [1 if r.net_return_pct > ZERO else 0 for r in tr_recs]
            if sum(y_tr) == 0 or sum(y_tr) == len(y_tr):
                continue
            x_tr = [
                build_side_aligned_features(r.state_vector, side=r.side, strategy_archetype=r.strategy_archetype, bot_id=r.bot_id)
                for r in tr_recs
            ]
            w_tr = [2.5 if r.provenance == TradeProvenance.LIVE else 1.0 for r in tr_recs]
            fw, fb, fm, fs = self._fit_logistic_fold(x_tr, y_tr, w_tr, self.l2_reg, self.lr, self.epochs)
            va_feats = [
                build_side_aligned_features(r.state_vector, side=r.side, strategy_archetype=r.strategy_archetype, bot_id=r.bot_id)
                for r in va_recs
            ]
            va_probs = self._predict_probs(va_feats, fw, fb, fm, fs)
            for r, p in zip(va_recs, va_probs):
                oos_y.append(1 if r.net_return_pct > ZERO else 0)
                oos_p.append(p)
                raw_usd = (r.notional_usd * r.net_return_pct).quantize(Q4, rounding=ROUND_HALF_UP)
                mult = probability_to_risk_multiplier(p)
                alpha_usd = (raw_usd * mult).quantize(Q4, rounding=ROUND_HALF_UP)
                oos_cf_rows.append((raw_usd, alpha_usd, mult))

        y_all = [1 if r.net_return_pct > ZERO else 0 for r in real_recs]
        if 0 < sum(y_all) < len(y_all):
            self.weights, self.bias, self.feat_mean, self.feat_std = self._fit_logistic_fold(
                [
                    build_side_aligned_features(r.state_vector, side=r.side, strategy_archetype=r.strategy_archetype, bot_id=r.bot_id)
                    for r in real_recs
                ],
                y_all,
                [2.5 if r.provenance == TradeProvenance.LIVE else 1.0 for r in real_recs],
                self.l2_reg,
                self.lr,
                self.epochs,
            )

        if not oos_y:
            rep = FleetMetaLabelerReport(
                status="INSUFFICIENT_CLASS_BALANCE",
                certified=False,
                real_18d_count=n_real,
                min_real_samples=self.min_real_samples,
                oos_samples=0,
                oos_brier_score=0.25,
                base_brier_score=0.25,
                brier_skill_score=0.0,
                oos_roc_auc=0.5,
                oos_raw_net_pnl_usd="0.0000",
                oos_alpha_net_pnl_usd="0.0000",
                oos_blind_haircut_net_pnl_usd="0.0000",
                oos_selectivity_delta_usd="0.0000",
                oos_beats_blind_haircut=False,
                oos_raw_pf="0.0000",
                oos_alpha_pf="0.0000",
                updated_at_utc=now_utc,
                reasons=["Training folds lacked both winning and losing trades."],
            )
            self.last_report = rep
            self._save()
            return rep

        brier = sum((p - y) ** 2 for p, y in zip(oos_p, oos_y)) / len(oos_y)
        base_rate = sum(oos_y) / len(oos_y)
        base_brier = sum((base_rate - y) ** 2 for y in oos_y) / len(oos_y)
        bss = 1.0 - (brier / max(base_brier, 1e-8))
        auc = _compute_roc_auc(oos_y, oos_p)
        cf = evaluate_counterfactual_series(oos_cf_rows, min_trades_for_gate=1)

        reasons: List[str] = []
        sample_ok = n_real >= self.min_real_samples
        if not sample_ok:
            reasons.append(f"Real 18D telemetry {n_real} < {self.min_real_samples} graduation threshold.")
        if bss <= 0.0:
            reasons.append(f"OOS Brier Skill Score ({bss:.4f}) <= 0 (no calibration edge over base rate).")
        if auc < 0.55:
            reasons.append(f"OOS ROC-AUC ({auc:.4f}) < 0.55 selectivity floor.")
        if not cf["beats_blind_haircut"]:
            reasons.append(
                f"OOS Selectivity vs Blind Haircut ({cf['selectivity_delta_vs_haircut_usd']} USD) did not pass."
            )

        certified = sample_ok and (bss > 0.0) and (auc >= 0.55) and bool(cf["beats_blind_haircut"])
        if certified:
            status = "CERTIFIED_META_LABELER"
            reasons = ["Passed 18D sample floor, OOS Brier Skill > 0, AUC >= 0.55, and Beat Blind Haircut."]
        elif not sample_ok:
            status = "SHADOW_COLLECTING_18D"
        else:
            status = "QUARANTINED_NO_OOS_EDGE"

        rep = FleetMetaLabelerReport(
            status=status,
            certified=certified,
            real_18d_count=n_real,
            min_real_samples=self.min_real_samples,
            oos_samples=len(oos_y),
            oos_brier_score=round(brier, 4),
            base_brier_score=round(base_brier, 4),
            brier_skill_score=round(bss, 4),
            oos_roc_auc=auc,
            oos_raw_net_pnl_usd=cf["raw_net_pnl_usd"],
            oos_alpha_net_pnl_usd=cf["alpha_net_pnl_usd"],
            oos_blind_haircut_net_pnl_usd=cf["blind_haircut_net_pnl_usd"],
            oos_selectivity_delta_usd=cf["selectivity_delta_vs_haircut_usd"],
            oos_beats_blind_haircut=bool(cf["beats_blind_haircut"]),
            oos_raw_pf=cf["raw_profit_factor"],
            oos_alpha_pf=cf["alpha_profit_factor"],
            updated_at_utc=now_utc,
            reasons=reasons,
        )
        self.last_report = rep
        self._save()
        return rep

    def snapshot(self) -> Dict[str, Any]:
        if self.last_report is None:
            return {
                "status": "UNINITIALIZED",
                "certified": False,
                "real_18d_count": 0,
                "min_real_samples": self.min_real_samples,
                "oos_samples": 0,
                "oos_brier_score": 0.25,
                "brier_skill_score": 0.0,
                "oos_roc_auc": 0.5,
                "oos_beats_blind_haircut": False,
                "reasons": ["Awaiting first Purged Walk-Forward 18D Fleet Meta-Labeler cycle."],
            }
        return self.last_report.to_dict()

    def _save(self) -> None:
        if not self.state_path:
            return
        try:
            parent = os.path.dirname(self.state_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            payload = {
                "version": 1,
                "min_real_samples": self.min_real_samples,
                "weights": self.weights,
                "bias": self.bias,
                "feat_mean": self.feat_mean,
                "feat_std": self.feat_std,
                "last_report": self.last_report.to_dict() if self.last_report else None,
            }
            tmp = f"{self.state_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.state_path)
        except Exception:
            pass

    def _load(self) -> None:
        if not self.state_path or not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                d = json.load(f)
            w = d.get("weights")
            if isinstance(w, list) and len(w) == META_FEATURE_DIM:
                self.weights = [float(v) for v in w]
                self.bias = float(d.get("bias", 0.0))
                self.feat_mean = [float(v) for v in (d.get("feat_mean") or [0.0] * META_FEATURE_DIM)]
                self.feat_std = [float(v) for v in (d.get("feat_std") or [1.0] * META_FEATURE_DIM)]
            lr_d = d.get("last_report")
            if isinstance(lr_d, dict):
                self.last_report = FleetMetaLabelerReport(
                    status=str(lr_d.get("status", "UNINITIALIZED")),
                    certified=bool(lr_d.get("certified", False)),
                    real_18d_count=int(lr_d.get("real_18d_count", 0)),
                    min_real_samples=int(lr_d.get("min_real_samples", self.min_real_samples)),
                    oos_samples=int(lr_d.get("oos_samples", 0)),
                    oos_brier_score=float(lr_d.get("oos_brier_score", 0.25)),
                    base_brier_score=float(lr_d.get("base_brier_score", 0.25)),
                    brier_skill_score=float(lr_d.get("brier_skill_score", 0.0)),
                    oos_roc_auc=float(lr_d.get("oos_roc_auc", 0.5)),
                    oos_raw_net_pnl_usd=str(lr_d.get("oos_raw_net_pnl_usd", "0.0000")),
                    oos_alpha_net_pnl_usd=str(lr_d.get("oos_alpha_net_pnl_usd", "0.0000")),
                    oos_blind_haircut_net_pnl_usd=str(lr_d.get("oos_blind_haircut_net_pnl_usd", "0.0000")),
                    oos_selectivity_delta_usd=str(lr_d.get("oos_selectivity_delta_usd", "0.0000")),
                    oos_beats_blind_haircut=bool(lr_d.get("oos_beats_blind_haircut", False)),
                    oos_raw_pf=str(lr_d.get("oos_raw_pf", "0.0000")),
                    oos_alpha_pf=str(lr_d.get("oos_alpha_pf", "0.0000")),
                    updated_at_utc=str(lr_d.get("updated_at_utc", "")),
                    reasons=list(lr_d.get("reasons") or []),
                )
        except Exception:
            pass
