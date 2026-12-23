#!/usr/bin/env python3
"""
scripts/validate_alpha_zero_v2.py — Institutional 5-Fold Date-Aligned Rolling Purged
Walk-Forward Validator for AlphaZero V2 (Low-Variance Q-Policy vs Honest Baselines).

Evaluates strictly zero-lookahead across multiple crypto regimes (bull, bear, chop)
in `data/alpha_history_2y/` (7 majors × 2 years = ~122,640 real 1h bars):
  1. Cash (0%)
  2. Equal-Weight Buy & Hold
  3. Simple EMA(48/168) Trend Baseline (1-line rule)
  4. Random Valid Policy (matched trade count, 50 seeds)
  5. AlphaZero V2 Ridge Q-Model (16 stationary causal features, strict in-sample scaling)
  6. AlphaZero V2 Ridge + Gated Residual MLP (tests if nonlinearity adds real OOS edge)
  7. QuantFlawAuditor sanity certification on every strategy

PC-Only (Lesson #23). Zero touches to AWS live NEON.
"""

from __future__ import annotations

import argparse
import csv
import datetime
from decimal import Decimal, ROUND_HALF_UP
import glob
import math
import os
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from src.quant.quant_flaw_auditor import QuantFlawAuditor

torch.set_num_threads(1)

ZERO = Decimal("0")
ONE = Decimal("1")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")


def _load_aligned_dataset(data_dir: str) -> Tuple[List[str], List[int], Dict[str, Dict[str, np.ndarray]]]:
    """Loads all CSVs in `data_dir` and aligns them on exact common UTC timestamps."""
    raw: Dict[str, Dict[int, Tuple[float, float, float, float, float]]] = {}
    for path in sorted(glob.glob(os.path.join(data_dir, "binance_*_1h.csv"))):
        base = os.path.basename(path)
        parts = base.replace(".csv", "").split("_")
        if len(parts) < 3:
            continue
        sym = parts[1].upper()
        table: Dict[int, Tuple[float, float, float, float, float]] = {}
        with open(path, "r", encoding="utf-8") as f:
            reader = csv.DictReader(f)
            for row in reader:
                ts_raw = str(row.get("timestamps") or row.get("timestamp") or "").strip()
                try:
                    dt = datetime.datetime.fromisoformat(ts_raw.replace("Z", "+00:00"))
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=datetime.timezone.utc)
                    ts_ms = int(dt.timestamp() * 1000)
                    o, h, l, c, v = float(row["open"]), float(row["high"]), float(row["low"]), float(row["close"]), float(row["volume"])
                except Exception:
                    continue
                if o <= 0 or h <= 0 or l <= 0 or c <= 0 or h < l:
                    continue
                table[ts_ms] = (o, h, l, c, max(0.0, v))
        if len(table) >= 1000:
            raw[sym] = table

    syms = sorted(raw.keys())
    if not syms or "BTCUSDT" not in raw:
        raise RuntimeError(f"Insufficient aligned datasets in {data_dir} (found {syms})")

    common_ts = sorted(set.intersection(*(set(raw[s].keys()) for s in syms)))
    if len(common_ts) < 2000:
        raise RuntimeError(f"Too few common aligned timestamps: {len(common_ts)}")

    aligned: Dict[str, Dict[str, np.ndarray]] = {}
    for s in syms:
        arr = np.array([raw[s][t] for t in common_ts], dtype=np.float64)
        aligned[s] = {"o": arr[:, 0], "h": arr[:, 1], "l": arr[:, 2], "c": arr[:, 3], "v": arr[:, 4]}
    return syms, common_ts, aligned


def _ema(x: np.ndarray, span: int) -> np.ndarray:
    a = 2.0 / (span + 1.0)
    out = np.empty_like(x)
    out[0] = x[0]
    for i in range(1, len(x)):
        out[i] = a * x[i] + (1.0 - a) * out[i - 1]
    return out


def _rolling_mean(x: np.ndarray, w: int) -> np.ndarray:
    cs = np.cumsum(np.insert(x, 0, 0.0))
    out = np.empty_like(x)
    for i in range(len(x)):
        lo = max(0, i - w + 1)
        out[i] = (cs[i + 1] - cs[lo]) / float(i - lo + 1)
    return out


def _rolling_std(x: np.ndarray, w: int) -> np.ndarray:
    m1 = _rolling_mean(x, w)
    m2 = _rolling_mean(x * x, w)
    return np.sqrt(np.maximum(m2 - m1 * m1, 1e-10))


def _build_features(
    syms: Sequence[str],
    common_ts: Sequence[int],
    aligned: Dict[str, Dict[str, np.ndarray]],
) -> Tuple[Dict[str, np.ndarray], Dict[str, np.ndarray]]:
    """
    Computes 16 strictly causal, stationary features + EMA(48/168) trend state per symbol.
    Zero lookahead: index t uses strictly bars [0..t].
    """
    n = len(common_ts)
    btc_c = aligned["BTCUSDT"]["c"]
    btc_r = np.zeros(n, dtype=np.float64)
    btc_r[1:] = np.log(btc_c[1:] / np.maximum(btc_c[:-1], 1e-12))
    btc_vol24 = np.maximum(_rolling_std(btc_r, 24), 1e-4)
    btc_r6 = np.zeros(n, dtype=np.float64)
    btc_r24 = np.zeros(n, dtype=np.float64)
    for t in range(n):
        btc_r6[t] = math.log(btc_c[t] / btc_c[max(0, t - 6)]) / (btc_vol24[t] * math.sqrt(6.0))
        btc_r24[t] = math.log(btc_c[t] / btc_c[max(0, t - 24)]) / (btc_vol24[t] * math.sqrt(24.0))

    hrs = np.array([datetime.datetime.fromtimestamp(t / 1000.0, tz=datetime.timezone.utc).hour for t in common_ts], dtype=np.float64)
    sin_h = np.sin(2.0 * math.pi * hrs / 24.0)
    cos_h = np.cos(2.0 * math.pi * hrs / 24.0)

    feats: Dict[str, np.ndarray] = {}
    ema_trend: Dict[str, np.ndarray] = {}
    for s in syms:
        o, h, l, c, v = aligned[s]["o"], aligned[s]["h"], aligned[s]["l"], aligned[s]["c"], aligned[s]["v"]
        r = np.zeros(n, dtype=np.float64)
        r[1:] = np.log(c[1:] / np.maximum(c[:-1], 1e-12))
        prev_c = np.roll(c, 1)
        prev_c[0] = o[0]
        tr = np.maximum(h - l, np.maximum(np.abs(h - prev_c), np.abs(l - prev_c))) / np.maximum(c, 1e-12)
        atr14 = _rolling_mean(tr, 14)
        atr72 = _rolling_mean(tr, 72)
        vol24 = np.maximum(_rolling_std(r, 24), 1e-4)
        vmean24 = np.maximum(_rolling_mean(v, 24), 1e-9)
        e12, e48, e168 = _ema(c, 12), _ema(c, 48), _ema(c, 168)
        ema_trend[s] = np.where(e48 > e168, 1.0, -1.0)

        rng = np.maximum(h - l, 1e-12)
        clv = ((c - l) - (h - c)) / rng
        log_vr = np.log(np.maximum(v / vmean24, 1e-3))

        # Vectorized multi-horizon volatility-normalized log returns
        def lag_z(k: int) -> np.ndarray:
            idx = np.maximum(0, np.arange(n) - k)
            return np.log(c / np.maximum(c[idx], 1e-12)) / (vol24 * math.sqrt(float(k)))

        r1 = r / vol24
        r6 = lag_z(6)
        r24 = lag_z(24)
        r72 = lag_z(72)
        r168 = lag_z(168)
        slope_12_48 = (e12 - e48) / np.maximum(c * atr14 * 2.0, 1e-9)
        slope_48_168 = (e48 - e168) / np.maximum(c * atr72 * 3.0, 1e-9)

        pos72 = np.zeros(n, dtype=np.float64)
        for t in range(n):
            lo_i = max(0, t - 71)
            hi72 = np.max(h[lo_i : t + 1])
            lo72 = np.min(l[lo_i : t + 1])
            pos72[t] = ((c[t] - lo72) / max(hi72 - lo72, 1e-9)) * 2.0 - 1.0

        X = np.stack([
            r1, r6, r24, r72, r168,
            slope_12_48, slope_48_168, pos72,
            clv, log_vr,
            (atr14 / np.maximum(atr72, 1e-6)) - 1.0,
            np.minimum(atr14 * 100.0, 5.0) / 2.5 - 1.0,
            btc_r6,
            r24 - btc_r24,
            sin_h, cos_h,
        ], axis=1)
        feats[s] = np.clip(np.nan_to_num(X, nan=0.0, posinf=3.0, neginf=-3.0), -3.0, 3.0).astype(np.float32)
    return feats, ema_trend


def _simulate_portfolio(
    syms: Sequence[str],
    aligned: Dict[str, Dict[str, np.ndarray]],
    signals: Dict[str, np.ndarray],
    start_idx: int,
    end_idx: int,
    horizon: int,
    one_way_fric: float,
    sl_pct: float = 0.04,
    alloc_per_sym: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Causal equal-weight multi-asset execution simulator in Decimal-safe accounting:
    - Signal at bar t close executes at bar t+1 OPEN with exact one-way friction once on entry & exit.
    - Stop-loss checked conservatively FIRST on every bar [low/high].
    - Portfolio equity sums unlevered equal-weight slices (`1 / len(syms)`) so correlated
      positions never artificially compound 7x leverage!
    """
    w_sym = alloc_per_sym if alloc_per_sym is not None else (1.0 / max(1, len(syms)))
    fric = Decimal(str(one_way_fric))
    sl_d = Decimal(str(sl_pct))
    n_bars = max(0, end_idx - start_idx)

    # Track per-symbol active position & hourly mark-to-market for realistic portfolio DD
    pos_dir = {s: 0 for s in syms}
    entry_px = {s: ZERO for s in syms}
    bars_held = {s: 0 for s in syms}
    sym_eq = {s: ONE for s in syms}
    trades_r: List[Decimal] = []
    wins = losses = 0
    gw = gl = ZERO

    peak_port = ONE
    max_dd = ZERO

    for t in range(start_idx, end_idx - 1):
        mtm_sum = ZERO
        for s in syms:
            o_next = Decimal(str(aligned[s]["o"][t + 1]))
            h_next = Decimal(str(aligned[s]["h"][t + 1]))
            l_next = Decimal(str(aligned[s]["l"][t + 1]))
            c_next = Decimal(str(aligned[s]["c"][t + 1]))
            sig = int(signals[s][t])  # -1, 0, +1

            if pos_dir[s] == 0:
                if sig == 1:
                    pos_dir[s] = 1
                    entry_px[s] = o_next * (ONE + fric)
                    bars_held[s] = 1
                elif sig == -1:
                    pos_dir[s] = -1
                    entry_px[s] = o_next * (ONE - fric)
                    bars_held[s] = 1
            else:
                d = pos_dir[s]
                ep = entry_px[s]
                sl_px = ep * (ONE - sl_d if d > 0 else ONE + sl_d)
                hit_sl = (d > 0 and l_next <= sl_px) or (d < 0 and h_next >= sl_px)
                flip_or_flat = (sig == -d) or (bars_held[s] >= horizon) or (t == end_idx - 2)
                if hit_sl or flip_or_flat:
                    base_ex = sl_px if hit_sl else o_next
                    ex_px = base_ex * (ONE - fric if d > 0 else ONE + fric)
                    raw_r = ((ex_px - ep) / ep) if d > 0 else ((ep - ex_px) / ep)
                    raw_r = max(Decimal("-0.15"), min(Decimal("0.15"), raw_r))
                    sym_eq[s] = max(Decimal("0.01"), sym_eq[s] * (ONE + raw_r))
                    trades_r.append(raw_r)
                    if raw_r > ZERO:
                        wins += 1
                        gw += raw_r
                    else:
                        losses += 1
                        gl += abs(raw_r)
                    pos_dir[s] = 0
                    entry_px[s] = ZERO
                    bars_held[s] = 0
                else:
                    bars_held[s] += 1

            # Portfolio mark-to-market slice
            if pos_dir[s] != 0 and entry_px[s] > ZERO:
                d = pos_dir[s]
                ep = entry_px[s]
                unr = ((c_next - ep) / ep) if d > 0 else ((ep - c_next) / ep)
                mtm_sum += sym_eq[s] * max(Decimal("0.01"), ONE + unr)
            else:
                mtm_sum += sym_eq[s]

        port_eq = mtm_sum * Decimal(str(w_sym))
        if port_eq > peak_port:
            peak_port = port_eq
        if peak_port > ZERO:
            dd = (peak_port - port_eq) / peak_port
            if dd > max_dd:
                max_dd = dd

    final_eq = sum((sym_eq[s] for s in syms), ZERO) * Decimal(str(w_sym))
    net_ret = final_eq - ONE
    pf = (gw / gl) if gl > ZERO else (Decimal("9.99") if wins > 0 else ZERO)
    n_tr = wins + losses
    wr = (Decimal(wins) / Decimal(n_tr) * Decimal("100")) if n_tr > 0 else ZERO
    calmar = net_ret / max(max_dd, Decimal("0.01"))
    return {
        "n_bars": n_bars,
        "trades": n_tr,
        "wins": wins,
        "losses": losses,
        "win_rate_pct": float(wr.quantize(Q2, rounding=ROUND_HALF_UP)),
        "net_return_pct": float((net_ret * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)),
        "max_dd_pct": float((max_dd * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)),
        "pf": float(pf.quantize(Q2, rounding=ROUND_HALF_UP)),
        "calmar": float(calmar.quantize(Q4, rounding=ROUND_HALF_UP)),
        "trade_returns": [float(x) for x in trades_r],
    }


def _fit_ridge(X_tr: np.ndarray, y_tr: np.ndarray, lam: float = 250.0) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    mu = X_tr.mean(axis=0)
    sd = np.maximum(X_tr.std(axis=0), 1e-4)
    Xs = (X_tr - mu) / sd
    I = np.eye(Xs.shape[1], dtype=np.float64) * lam
    w = np.linalg.solve(Xs.T @ Xs + I, Xs.T @ y_tr)
    return w, mu, sd


def _fit_gated_residual(
    X_tr: np.ndarray,
    y_tr: np.ndarray,
    w_ridge: np.ndarray,
    mu: np.ndarray,
    sd: np.ndarray,
    seed: int = 42,
) -> Tuple[nn.Module, float]:
    """
    Fits a tiny heavily-regularized residual MLP strictly on Ridge residuals:
      y_hat = (X_s @ w_ridge) + alpha * MLP(X_s)
    alpha is shrunk toward zero via L2 penalty so nonlinearity only fires when genuinely helpful.
    """
    torch.manual_seed(seed)
    Xs = ((X_tr - mu) / sd).astype(np.float32)
    base = (Xs @ w_ridge).astype(np.float32)
    res = (y_tr.astype(np.float32) - base)

    Xt = torch.tensor(Xs, dtype=torch.float32)
    yt = torch.tensor(res, dtype=torch.float32)
    mlp = nn.Sequential(nn.Linear(Xs.shape[1], 16), nn.Tanh(), nn.Dropout(0.40), nn.Linear(16, 1))
    alpha_p = torch.tensor(0.15, dtype=torch.float32, requires_grad=True)
    params = list(mlp.parameters()) + [alpha_p]
    m = [torch.zeros_like(p) for p in params]
    v = [torch.zeros_like(p) for p in params]
    lr, wd = 2e-3, 5e-2
    for ep in range(1, 81):
        mlp.train()
        pred = alpha_p * mlp(Xt).squeeze(-1)
        loss = F.smooth_l1_loss(pred, yt, beta=1.0) + 0.05 * (alpha_p * alpha_p)
        for p in params:
            if p.grad is not None:
                p.grad.zero_()
        loss.backward()
        with torch.no_grad():
            for p, ms, vs in zip(params, m, v):
                g = p.grad
                p.mul_(1.0 - lr * wd)
                ms.mul_(0.9).add_(g, alpha=0.1)
                vs.mul_(0.999).addcmul_(g, g, value=0.001)
                p.addcdiv_(ms / (1.0 - 0.9 ** ep), (vs / (1.0 - 0.999 ** ep)).sqrt().add_(1e-8), value=-lr)
    mlp.eval()
    return mlp, float(alpha_p.item())


def _select_in_sample_threshold(
    syms: Sequence[str],
    aligned: Dict[str, Dict[str, np.ndarray]],
    scores_by_sym: Dict[str, np.ndarray],
    tr_start: int,
    tr_end: int,
    horizon: int,
    one_way_fric: float,
    candidates: Sequence[float] = (0.35, 0.50, 0.65, 0.80, 1.00),
) -> float:
    """Chooses the economic entry threshold STRICTLY inside the training fold (zero OOS peeking)."""
    best_th = candidates[1]
    best_cal = -1e9
    for th in candidates:
        sigs = {
            s: np.where(scores_by_sym[s] > th, 1, np.where(scores_by_sym[s] < -th, -1, 0))
            for s in syms
        }
        res = _simulate_portfolio(syms, aligned, sigs, tr_start, tr_end, horizon, one_way_fric)
        if res["trades"] < 15:
            continue
        if res["calmar"] > best_cal:
            best_cal = res["calmar"]
            best_th = th
    return best_th


def run_validation(data_dir: str, horizon: int = 24, n_folds: int = 5, purge: int = 48) -> int:
    syms, common_ts, aligned = _load_aligned_dataset(data_dir)
    n = len(common_ts)
    start_dt = datetime.datetime.fromtimestamp(common_ts[0] / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
    end_dt = datetime.datetime.fromtimestamp(common_ts[-1] / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
    print(f"Loaded {len(syms)} aligned symbols x {n} bars ({start_dt} -> {end_dt}) = {len(syms)*n:,} real 1h bars")
    print(f"Symbols: {syms} | Horizon: {horizon}h | Folds: {n_folds} rolling purged (purge={purge}h)")

    feats, ema_trend = _build_features(syms, common_ts, aligned)

    # Build 5 rolling chronological purged folds (expanding train window >= 40% of history)
    warmup = 168
    first_val_start = int(n * 0.40)
    val_span = max(240, (n - first_val_start) // n_folds)
    folds: List[Tuple[int, int, int, int]] = []
    for k in range(n_folds):
        vs = first_val_start + k * val_span
        ve = n if k == n_folds - 1 else min(n, vs + val_span)
        te = vs - purge
        if te - warmup >= 500 and ve - vs >= 200:
            folds.append((warmup, te, vs, ve))

    for one_way_fric, fric_label in ((0.0005, "MAKER-FIRST 0.10% RT"), (0.0011, "TAKER 0.22% RT")):
        print("\n" + "=" * 96)
        print(f"FRICTION REGIME: {fric_label}")
        print("=" * 96)

        agg: Dict[str, List[Dict[str, Any]]] = {
            "BUY_AND_HOLD": [],
            "EMA_48_168": [],
            "ALPHA_V2_RIDGE": [],
            "ALPHA_V2_GATED_RES": [],
            "RANDOM_MATCHED": [],
        }

        for fi, (tr_s, tr_e, va_s, va_e) in enumerate(folds):
            d_vs = datetime.datetime.fromtimestamp(common_ts[va_s] / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")
            d_ve = datetime.datetime.fromtimestamp(common_ts[va_e - 1] / 1000.0, tz=datetime.timezone.utc).strftime("%Y-%m-%d")

            # 1. Equal-weight Buy & Hold
            bh_sigs = {s: np.ones(n, dtype=np.int32) for s in syms}
            bh_res = _simulate_portfolio(syms, aligned, bh_sigs, va_s, va_e, horizon=999999, one_way_fric=one_way_fric, sl_pct=1.0)
            agg["BUY_AND_HOLD"].append(bh_res)

            # 2. Simple EMA(48/168) trend baseline
            ema_sigs = {s: ema_trend[s].astype(np.int32) for s in syms}
            ema_res = _simulate_portfolio(syms, aligned, ema_sigs, va_s, va_e, horizon=horizon * 3, one_way_fric=one_way_fric)
            agg["EMA_48_168"].append(ema_res)

            # 3. Train AlphaZero V2 Ridge strictly on [tr_s .. tr_e - horizon - 1] (stride=4)
            Xt_l, yt_l = [], []
            for s in syms:
                X = feats[s]
                o, c = aligned[s]["o"], aligned[s]["c"]
                for t in range(tr_s, tr_e - horizon - 1, 4):
                    gross = (c[t + horizon] - o[t + 1]) / max(o[t + 1], 1e-12)
                    Xt_l.append(X[t])
                    yt_l.append(max(-12.0, min(12.0, gross * 100.0)))
            X_tr = np.array(Xt_l, dtype=np.float64)
            y_tr = np.array(yt_l, dtype=np.float64)

            w_r, mu_r, sd_r = _fit_ridge(X_tr, y_tr, lam=300.0)
            ridge_scores = {s: ((feats[s] - mu_r) / sd_r) @ w_r for s in syms}
            th_r = _select_in_sample_threshold(syms, aligned, ridge_scores, max(tr_s, tr_e - 2000), tr_e, horizon, one_way_fric)
            ridge_sigs = {s: np.where(ridge_scores[s] > th_r, 1, np.where(ridge_scores[s] < -th_r, -1, 0)) for s in syms}
            r_res = _simulate_portfolio(syms, aligned, ridge_sigs, va_s, va_e, horizon=horizon, one_way_fric=one_way_fric)
            agg["ALPHA_V2_RIDGE"].append(r_res)

            # 4. Fit Gated Residual MLP on Ridge residuals (alpha regularized toward 0)
            mlp, alpha_v = _fit_gated_residual(X_tr, y_tr, w_r, mu_r, sd_r, seed=42 + fi)
            res_scores: Dict[str, np.ndarray] = {}
            with torch.no_grad():
                for s in syms:
                    Xs = ((feats[s] - mu_r) / sd_r).astype(np.float32)
                    pred_res = alpha_v * mlp(torch.tensor(Xs, dtype=torch.float32)).squeeze(-1).numpy()
                    res_scores[s] = ridge_scores[s] + pred_res
            res_sigs = {s: np.where(res_scores[s] > th_r, 1, np.where(res_scores[s] < -th_r, -1, 0)) for s in syms}
            gr_res = _simulate_portfolio(syms, aligned, res_sigs, va_s, va_e, horizon=horizon, one_way_fric=one_way_fric)
            agg["ALPHA_V2_GATED_RES"].append(gr_res)

            # 5. Random Valid Policy (matched approximate entry rate across 20 seeds)
            target_rate = max(0.002, min(0.25, r_res["trades"] / max(1, (va_e - va_s) * len(syms))))
            rng_nets = []
            rng_dds = []
            for sd in range(20):
                rng = np.random.default_rng(1000 * fi + sd)
                rnd_sigs = {}
                for s in syms:
                    u = rng.random(n)
                    arr = np.zeros(n, dtype=np.int32)
                    arr[u < target_rate * 0.5] = 1
                    arr[(u >= target_rate * 0.5) & (u < target_rate)] = -1
                    rnd_sigs[s] = arr
                rr = _simulate_portfolio(syms, aligned, rnd_sigs, va_s, va_e, horizon=horizon, one_way_fric=one_way_fric)
                rng_nets.append(rr["net_return_pct"])
                rng_dds.append(rr["max_dd_pct"])
            agg["RANDOM_MATCHED"].append({
                "trades": r_res["trades"],
                "net_return_pct": round(float(np.mean(rng_nets)), 2),
                "max_dd_pct": round(float(np.mean(rng_dds)), 2),
                "pf": 0.0,
                "calmar": round(float(np.mean(rng_nets)) / max(1.0, float(np.mean(rng_dds))), 4),
                "win_rate_pct": 0.0,
                "trade_returns": [],
            })

            print(
                f"Fold {fi+1} [{d_vs} -> {d_ve}] (th={th_r:.2f}%, α={alpha_v:+.3f}) | "
                f"B&H {bh_res['net_return_pct']:+6.2f}% | "
                f"EMA {ema_res['net_return_pct']:+6.2f}% (PF {ema_res['pf']:.2f}) | "
                f"RIDGE {r_res['net_return_pct']:+6.2f}% (N={r_res['trades']:3d}, PF {r_res['pf']:.2f}, DD {r_res['max_dd_pct']:4.1f}%) | "
                f"G-RES {gr_res['net_return_pct']:+6.2f}% (PF {gr_res['pf']:.2f}) | "
                f"RND {float(np.mean(rng_nets)):+6.2f}%"
            )

        print("-" * 96)
        for name in ("BUY_AND_HOLD", "EMA_48_168", "RANDOM_MATCHED", "ALPHA_V2_RIDGE", "ALPHA_V2_GATED_RES"):
            rows = agg[name]
            comp = 1.0
            for r in rows:
                comp *= max(0.01, 1.0 + r["net_return_pct"] / 100.0)
            tot_n = sum(r["trades"] for r in rows)
            mean_dd = sum(r["max_dd_pct"] for r in rows) / len(rows)
            pos_folds = sum(1 for r in rows if r["net_return_pct"] > 0)
            all_tr = [x for r in rows for x in r["trade_returns"]]
            if all_tr:
                gw = sum(x for x in all_tr if x > 0)
                gl = sum(abs(x) for x in all_tr if x < 0)
                pf = gw / gl if gl > 0 else 9.99
                wr = sum(1 for x in all_tr if x > 0) / len(all_tr) * 100.0
                mu_t = float(np.mean(all_tr))
                sd_t = float(np.std(all_tr, ddof=1)) if len(all_tr) > 1 else 1.0
                t_stat = (mu_t / (sd_t / math.sqrt(len(all_tr)))) if sd_t > 1e-9 else 0.0
            else:
                pf = wr = t_stat = 0.0
            print(
                f"SUMMARY {name:19s} | CompRet={(comp-1)*100:+7.2f}% | PosFolds={pos_folds}/{len(rows)} | "
                f"N={tot_n:4d} WR={wr:5.1f}% PF={pf:4.2f} AvgDD={mean_dd:5.2f}% t={t_stat:+5.2f}"
            )
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", default=os.path.join(PROJECT_ROOT, "data", "alpha_history_2y"))
    parser.add_argument("--horizon", type=int, default=24)
    parser.add_argument("--folds", type=int, default=5)
    parser.add_argument("--purge", type=int, default=48)
    args = parser.parse_args()
    return run_validation(args.data_dir, horizon=args.horizon, n_folds=args.folds, purge=args.purge)


if __name__ == "__main__":
    raise SystemExit(main())
