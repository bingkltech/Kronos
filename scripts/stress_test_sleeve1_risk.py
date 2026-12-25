"""
scripts/stress_test_sleeve1_risk.py — Offline 2-Year Risk-Physics Stress Study for Sleeve 1.

Empirically compares Sleeve 1 (20d/30d/40d Vol-Scaled Donchian Trend) across the full
2-year 1h Binance dataset (`data/alpha_history_2y`, 7 majors) under four risk variants:
  1. BASELINE: Current Sleeve 1 (no portfolio directional-beta cap, no conviction trim)
  2. BETA_CAP_30: Cap net same-direction gross notional across correlated majors at 30% of equity
  3. BETA_CAP_25: Cap net same-direction gross notional across correlated majors at 25% of equity
  4. CONV_TRIM_50: Trim 50% of an open position once when conviction decays 1.0 -> <= 0.67
  5. COMBO_30_TRIM: Beta cap 30% + 50% conviction-decay trim

Strictly obeys AGENTS.md #1 (Zero Float Financial Math) for equity, PnL, fees, slippage, and DD.
Read-only: never mutates live paper state or ledger databases.
"""

from __future__ import annotations

from decimal import Decimal, ROUND_HALF_UP
import math
import os
import sys
from typing import Any, Dict, List, Optional, Sequence, Tuple

ROOT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT_DIR not in sys.path:
    sys.path.insert(0, ROOT_DIR)

from src.quant.alpha.self_play_gym import RealCandleBar, load_real_binance_candles

ZERO = Decimal("0")
ONE = Decimal("1")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")
Q6 = Decimal("0.000001")

SYMS = ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "LINKUSDT", "AVAXUSDT", "XRPUSDT")
FEE_ONE_WAY = Decimal("0.0005")       # 5 bps VIP0 taker
SLIP_ONE_WAY = Decimal("0.0006")      # 6 bps normal slip
STOP_SLIP_ONE_WAY = Decimal("0.0009") # 9 bps stop slip
FUND_LONG_HR = Decimal("0.0000125")   # +0.01%/8h long funding (~+1.25 bps/8h)


def _precompute_symbol_signals(
    bars: Sequence[RealCandleBar],
) -> Dict[int, Dict[str, Any]]:
    """
    Strictly causal bar-by-bar Donchian 20d/30d/40d ensemble signals matching
    `sovereign_learner.compute_vol_scaled_trend_signals` (zero lookahead).
    """
    n = len(bars)
    highs = [float(b.high) for b in bars]
    lows = [float(b.low) for b in bars]
    closes = [float(b.close) for b in bars]
    horizons = ((480, 240), (720, 360), (960, 480))
    # Track rolling Donchian state causally
    states = [0, 0, 0]
    out: Dict[int, Dict[str, Any]] = {}

    for i in range(960, n):
        c = closes[i]
        # 20d realized daily volatility from 1h log returns
        rets: List[float] = []
        for j in range(i - 479, i + 1):
            if closes[j - 1] > 0:
                rets.append(math.log(closes[j] / closes[j - 1]))
        if len(rets) >= 24:
            mu = sum(rets) / len(rets)
            var = sum((r - mu) ** 2 for r in rets) / max(1, len(rets) - 1)
            daily_vol = max(0.01, math.sqrt(var) * math.sqrt(24.0))
        else:
            daily_vol = 0.04

        votes = 0
        for h_idx, (en_w, ex_w) in enumerate(horizons):
            en_hi = max(highs[i - en_w : i])
            en_lo = min(lows[i - en_w : i])
            ex_hi = max(highs[i - ex_w : i])
            ex_lo = min(lows[i - ex_w : i])
            st = states[h_idx]
            if st == 0:
                if c > en_hi:
                    st = 1
                elif c < en_lo:
                    st = -1
            elif st == 1:
                if c < ex_lo:
                    st = -1 if c < en_lo else 0
            elif st == -1:
                if c > ex_hi:
                    st = 1 if c > en_hi else 0
            states[h_idx] = st
            votes += st

        direction = "LONG" if votes > 0 else ("SHORT" if votes < 0 else "FLAT")
        conviction = round(abs(votes) / 3.0, 2)
        vol_scale = max(0.25, min(1.50, 0.025 / daily_vol))
        stop_pct = max(0.04, min(0.15, daily_vol * 2.5))
        out[bars[i].timestamp_ms] = {
            "bar": bars[i],
            "direction": direction,
            "conviction": conviction,
            "vol_scale": Decimal(str(round(vol_scale, 4))),
            "stop_pct": Decimal(str(round(stop_pct, 4))),
        }
    return out


def run_variant(
    precomputed: Dict[str, Dict[int, Dict[str, Any]]],
    all_ts: Sequence[int],
    beta_cap_pct: Optional[Decimal] = None,
    conv_trim_ratio: Optional[Decimal] = None,
    initial_equity: Decimal = Decimal("200.00"),
) -> Dict[str, Any]:
    realized_eq = initial_equity
    peak_eq = initial_equity
    max_dd_pct = ZERO
    positions: Dict[str, Dict[str, Any]] = {}
    closed_pnls: List[Decimal] = []
    wins = 0
    losses = 0
    trims = 0
    total_fees = ZERO
    total_fund = ZERO
    n_syms = Decimal(len(precomputed))
    latest_px: Dict[str, Decimal] = {}

    for ts in all_ts:
        for sym, ts_map in precomputed.items():
            rec = ts_map.get(ts)
            if rec is None:
                continue
            bar: RealCandleBar = rec["bar"]
            latest_px[sym] = bar.close
            target_dir: str = rec["direction"]
            conv: float = rec["conviction"]
            vol_scale: Decimal = rec["vol_scale"]
            stop_pct: Decimal = rec["stop_pct"]

            # 1. Manage open position
            if sym in positions:
                pos = positions[sym]
                side = pos["side"]
                ep = pos["entry_price"]
                qty = pos["qty"]
                sl = pos["stop_loss"]
                notional = pos["notional"]
                # Bidirectional funding (longs pay +0.01%/8h; shorts earn +0.005%/8h conservative)
                fund_add = (notional * FUND_LONG_HR) if side == "LONG" else -(notional * FUND_LONG_HR * Decimal("0.5"))
                pos["acc_fund"] += fund_add

                hit_sl = (side == "LONG" and bar.low <= sl) or (side == "SHORT" and bar.high >= sl)
                sig_exit = (target_dir == "FLAT") or (target_dir in ("LONG", "SHORT") and target_dir != side)

                if hit_sl or sig_exit:
                    if hit_sl:
                        base_ex = min(sl, bar.open) if side == "LONG" else max(sl, bar.open)
                        slip = STOP_SLIP_ONE_WAY
                    else:
                        base_ex = bar.close
                        slip = SLIP_ONE_WAY
                    ex_px = (base_ex * (ONE - slip if side == "LONG" else ONE + slip)).quantize(Q6)
                    gross = (ex_px - ep) * qty if side == "LONG" else (ep - ex_px) * qty
                    exit_fee = (ex_px * qty * FEE_ONE_WAY).quantize(Q6)
                    tot_fee = pos["entry_fee"] + exit_fee
                    net = (gross - tot_fee - pos["acc_fund"]).quantize(Q4, rounding=ROUND_HALF_UP)
                    realized_eq = max(ONE, (realized_eq + net).quantize(Q4))
                    total_fees += tot_fee
                    total_fund += pos["acc_fund"]
                    closed_pnls.append(net)
                    if net > ZERO:
                        wins += 1
                    else:
                        losses += 1
                    del positions[sym]
                elif (
                    conv_trim_ratio is not None
                    and not pos["trimmed"]
                    and pos["peak_conv"] >= 0.99
                    and conv <= 0.68
                ):
                    # Partial de-risk on conviction decay (1.0 -> 0.67)
                    trim_qty = (qty * conv_trim_ratio).quantize(Q6)
                    rem_qty = (qty - trim_qty).quantize(Q6)
                    if trim_qty > ZERO and rem_qty > ZERO:
                        ex_px = (bar.close * (ONE - SLIP_ONE_WAY if side == "LONG" else ONE + SLIP_ONE_WAY)).quantize(Q6)
                        gross = (ex_px - ep) * trim_qty if side == "LONG" else (ep - ex_px) * trim_qty
                        t_fee = (pos["entry_fee"] * conv_trim_ratio) + (ex_px * trim_qty * FEE_ONE_WAY)
                        t_fund = pos["acc_fund"] * conv_trim_ratio
                        net = (gross - t_fee - t_fund).quantize(Q4, rounding=ROUND_HALF_UP)
                        realized_eq = max(ONE, (realized_eq + net).quantize(Q4))
                        total_fees += t_fee
                        total_fund += t_fund
                        pos["qty"] = rem_qty
                        pos["notional"] = (notional * (ONE - conv_trim_ratio)).quantize(Q2)
                        pos["entry_fee"] = pos["entry_fee"] * (ONE - conv_trim_ratio)
                        pos["acc_fund"] = pos["acc_fund"] * (ONE - conv_trim_ratio)
                        pos["trimmed"] = True
                        trims += 1
                else:
                    if conv > pos["peak_conv"]:
                        pos["peak_conv"] = conv

            # 2. Open new position
            if sym not in positions and target_dir in ("LONG", "SHORT"):
                unr = sum(
                    (
                        ((latest_px.get(s, p["entry_price"]) - p["entry_price"]) * p["qty"]
                         if p["side"] == "LONG"
                         else (p["entry_price"] - latest_px.get(s, p["entry_price"])) * p["qty"])
                        - p["entry_fee"]
                        - p["acc_fund"]
                    )
                    for s, p in positions.items()
                )
                mtm = max(ONE, realized_eq + unr)
                slice_usd = ((mtm / n_syms) * vol_scale).quantize(Q2, rounding=ROUND_HALF_UP)

                if beta_cap_pct is not None:
                    same_dir_notional = sum(
                        (p["notional"] for p in positions.values() if p["side"] == target_dir),
                        ZERO,
                    )
                    cap_usd = (mtm * beta_cap_pct).quantize(Q2, rounding=ROUND_HALF_UP)
                    room = cap_usd - same_dir_notional
                    if room < Decimal("5.00"):
                        continue
                    slice_usd = min(slice_usd, room)

                if slice_usd >= Decimal("5.00"):
                    fill_px = (
                        bar.close * (ONE + SLIP_ONE_WAY if target_dir == "LONG" else ONE - SLIP_ONE_WAY)
                    ).quantize(Q6)
                    qty = (slice_usd / fill_px).quantize(Q6)
                    sl_px = (
                        fill_px * (ONE - stop_pct if target_dir == "LONG" else ONE + stop_pct)
                    ).quantize(Q6)
                    efee = (slice_usd * FEE_ONE_WAY).quantize(Q6)
                    positions[sym] = {
                        "side": target_dir,
                        "entry_price": fill_px,
                        "qty": qty,
                        "notional": slice_usd,
                        "stop_loss": sl_px,
                        "entry_fee": efee,
                        "acc_fund": ZERO,
                        "peak_conv": conv,
                        "trimmed": False,
                    }

        # Track MTM drawdown
        unr_all = sum(
            (
                ((latest_px.get(s, p["entry_price"]) - p["entry_price"]) * p["qty"]
                 if p["side"] == "LONG"
                 else (p["entry_price"] - latest_px.get(s, p["entry_price"])) * p["qty"])
                - p["entry_fee"]
                - p["acc_fund"]
            )
            for s, p in positions.items()
        )
        mtm_now = max(ONE, (realized_eq + unr_all).quantize(Q2))
        if mtm_now > peak_eq:
            peak_eq = mtm_now
        if peak_eq > ZERO:
            dd = ((peak_eq - mtm_now) / peak_eq * Decimal("100")).quantize(Q2)
            if dd > max_dd_pct:
                max_dd_pct = dd

    # Final MTM
    unr_end = sum(
        (
            ((latest_px.get(s, p["entry_price"]) - p["entry_price"]) * p["qty"]
             if p["side"] == "LONG"
             else (p["entry_price"] - latest_px.get(s, p["entry_price"])) * p["qty"])
            - p["entry_fee"]
            - p["acc_fund"]
        )
        for s, p in positions.items()
    )
    final_mtm = (realized_eq + unr_end).quantize(Q2)
    net_ret_pct = ((final_mtm - initial_equity) / initial_equity * Decimal("100")).quantize(Q2)
    calmar = (net_ret_pct / max(max_dd_pct, Decimal("0.50"))).quantize(Q2)
    gp = sum((x for x in closed_pnls if x > ZERO), ZERO)
    gl = sum((abs(x) for x in closed_pnls if x < ZERO), ZERO)
    pf = (gp / gl).quantize(Q2) if gl > ZERO else ZERO
    tot_trades = wins + losses
    wr = (Decimal(wins * 100) / Decimal(tot_trades)).quantize(Q2) if tot_trades > 0 else ZERO

    return {
        "final_mtm_usd": str(final_mtm),
        "net_return_pct": str(net_ret_pct),
        "max_dd_pct": str(max_dd_pct),
        "net_calmar": str(calmar),
        "profit_factor": str(pf),
        "closed_trades": tot_trades,
        "win_rate_pct": str(wr),
        "conv_trims": trims,
        "fees_usd": str(total_fees.quantize(Q2)),
        "funding_usd": str(total_fund.quantize(Q2)),
    }


def main() -> None:
    ds = load_real_binance_candles(
        data_dir=os.path.join(ROOT_DIR, "data", "alpha_history_2y"),
        allowed_symbols=SYMS,
        max_bars=25000,
    )
    print(f"Loaded {len(ds)} symbols:", {k: len(v) for k, v in sorted(ds.items())})
    pre = {sym: _precompute_symbol_signals(bars) for sym, bars in sorted(ds.items())}
    all_ts = sorted({ts for m in pre.values() for ts in m.keys()})
    print(f"Simulated {len(all_ts)} aligned 1h bars (~{len(all_ts)//24} days)")

    variants = [
        ("BASELINE", None, None),
        ("BETA_CAP_35", Decimal("0.35"), None),
        ("BETA_CAP_30", Decimal("0.30"), None),
        ("BETA_CAP_25", Decimal("0.25"), None),
        ("CONV_TRIM_33", None, Decimal("0.33")),
        ("CONV_TRIM_50", None, Decimal("0.50")),
        ("COMBO_30_TRIM33", Decimal("0.30"), Decimal("0.33")),
        ("COMBO_30_TRIM50", Decimal("0.30"), Decimal("0.50")),
    ]
    print(f"{'VARIANT':<17} {'RET%':>8} {'MAXDD%':>8} {'CALMAR':>8} {'PF':>6} {'TRADES':>7} {'WR%':>7} {'TRIMS':>6} {'END$':>9}")
    for name, cap, trim in variants:
        r = run_variant(pre, all_ts, beta_cap_pct=cap, conv_trim_ratio=trim)
        print(
            f"{name:<17} {r['net_return_pct']:>8} {r['max_dd_pct']:>8} {r['net_calmar']:>8} "
            f"{r['profit_factor']:>6} {r['closed_trades']:>7} {r['win_rate_pct']:>7} {r['conv_trims']:>6} {r['final_mtm_usd']:>9}"
        )


if __name__ == "__main__":
    main()
