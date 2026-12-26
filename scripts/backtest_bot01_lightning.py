#!/usr/bin/env python3
"""
scripts/backtest_bot01_lightning.py — Truth-Grade Zero-Lookahead 60-Day Benchmark for BOT-01 LIGHTNING.

Directly invokes production `ApexScalperEngine.evaluate_rs_momentum_candidate()` and `evaluate_ratchet()`
against 60 days of real Binance USD-M Futures 15m klines (with real `taker_buy_volume`) using
`src/quant/execution_realism.py`:
  - Pure Decimal accounting (AGENTS.md Invariant 1)
  - Strict zero-lookahead causality (bar i closes -> entry fills at bar i+1 open + dynamic slippage)
  - Pessimistic intrabar bracket resolution (high/low; SL always wins same-bar ties; hard TP cap)
  - VIP0 taker fees (0.05% entry/SL/flatten, 0.02% limit TP) + Almgren-Chriss slippage + funding drag
  - Chronological 60/40 Walk-Forward: In-Sample (36d) vs Blind Out-Of-Sample (24d)
  - Stress tested at 1.0x Reality, 1.5x Stressed, and 2.0x Hostile Friction
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
import time
from collections import Counter
from decimal import Decimal
from typing import Any, Dict, List, Optional

import certifi
import requests

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from src.quant.apex_scalper import ApexScalperEngine
from src.quant.config import ALL_SUPPORTED_SYMBOLS, FuturesSymbolConfig
from src.quant.execution_realism import (
    ExecutionFrictionConfig,
    calculate_exact_trade_pnl,
    compute_dynamic_slippage_pct,
    compute_funding_drag_usd,
    evaluate_market_flatten_exit,
    evaluate_pessimistic_bracket_exit,
)

ZERO = Decimal("0")
ONE = Decimal("1")
HUNDRED = Decimal("100")

# Diverse Darwin-eligible Binance USD-M Futures basket (DOGE excluded per Lesson #40)
DEFAULT_SYMBOLS = [
    "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
    "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "WIFUSDT", "TAOUSDT",
    "RENDERUSDT", "1000PEPEUSDT", "TIAUSDT", "STRKUSDT",
]

CACHE_DIR_15M = os.path.join("data", "backtest_cache", "bot01_15m_60d")


def _default_cfg(symbol: str) -> FuturesSymbolConfig:
    if symbol in ALL_SUPPORTED_SYMBOLS:
        return ALL_SUPPORTED_SYMBOLS[symbol]
    return FuturesSymbolConfig(
        symbol=symbol,
        price_precision=4,
        quantity_precision=1,
        min_quantity=Decimal("0.1"),
        min_notional=Decimal("5.0"),
    )


def fetch_or_load_15m_60d(symbols: List[str], days: int = 60, refresh: bool = False) -> Dict[str, List[Dict[str, Any]]]:
    os.makedirs(CACHE_DIR_15M, exist_ok=True)
    end_ms = (int(time.time() * 1000) // 900_000) * 900_000 - 1
    start_ms = end_ms - days * 86_400_000
    sess = requests.Session()
    out: Dict[str, List[Dict[str, Any]]] = {}

    for sym in symbols:
        p = os.path.join(CACHE_DIR_15M, f"{sym}_15m_{days}d.json")
        if not refresh and os.path.exists(p):
            with open(p, "r", encoding="utf-8") as f:
                out[sym] = json.load(f)
            continue
        bars, cur = [], start_ms
        while cur < end_ms:
            r = sess.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": sym, "interval": "15m", "startTime": cur, "endTime": end_ms, "limit": 1500},
                timeout=10,
                verify=certifi.where(),
            )
            r.raise_for_status()
            ch = r.json()
            if not ch:
                break
            for k in ch:
                bars.append({
                    "ot": int(k[0]), "o": str(k[1]), "h": str(k[2]), "l": str(k[3]),
                    "c": str(k[4]), "v": str(k[5]), "qv": str(k[7]), "tbv": str(k[9]),
                })
            if int(ch[-1][0]) <= cur:
                break
            cur = int(ch[-1][0]) + 900_000
            if len(ch) < 1500:
                break
            time.sleep(0.04)
        seen = {b["ot"]: b for b in bars}
        ordered = [seen[t] for t in sorted(seen)]
        with open(p, "w", encoding="utf-8") as f:
            json.dump(ordered, f)
        out[sym] = ordered
    return out


def prepare_decimal_bars(raw_map: Dict[str, List[Dict[str, Any]]]) -> Dict[str, Dict[str, Any]]:
    prepped: Dict[str, Dict[str, Any]] = {}
    for sym, bars in raw_map.items():
        dec_bars = []
        ts_map = {}
        adv = []
        rqv = ZERO
        for i, b in enumerate(bars):
            ot = int(b["ot"])
            ts_map[ot] = i
            qv = Decimal(b["qv"])
            rqv += qv
            if i >= 96:
                rqv -= Decimal(bars[i - 96]["qv"])
                adv.append(rqv)
            else:
                adv.append(rqv * Decimal("96") / Decimal(i + 1))
            dec_bars.append({
                "open_time": ot,
                "open": Decimal(b["o"]),
                "high": Decimal(b["h"]),
                "low": Decimal(b["l"]),
                "close": Decimal(b["c"]),
                "volume": Decimal(b["v"]),
                "quote_volume": qv,
                "taker_buy_volume": Decimal(b["tbv"]),
            })
        prepped[sym] = {"bars": dec_bars, "ts_map": ts_map, "adv": adv, "cfg": _default_cfg(sym)}
    return prepped


def run_production_v2_replay(
    prepped: Dict[str, Dict[str, Any]],
    label: str,
    t_start: int,
    t_end: int,
    max_slots: int = 1,
    stress_mult: Decimal = Decimal("1.0"),
) -> Dict[str, Any]:
    """
    Production-faithful replay invoking actual `ApexScalperEngine.evaluate_rs_momentum_candidate()`.
    """
    friction_cfg = ExecutionFrictionConfig(stress_multiplier=stress_mult)
    notional_usd = Decimal("50.00")
    btc_data = prepped["BTCUSDT"]
    timeline = [b["open_time"] for b in btc_data["bars"] if t_start <= b["open_time"] <= t_end]

    # Use real ApexScalperEngine instances (one slot manager per concurrent lane)
    engines = [ApexScalperEngine(cooldown_seconds=900) for _ in range(max_slots)]
    # Shared cooldown tracker across lanes (Lesson #50: 15m TP / 30m SL)
    cooldowns: Dict[str, int] = {}
    trades: List[Dict[str, Any]] = []

    for pos_i, ts in enumerate(timeline):
        if pos_i + 1 >= len(timeline):
            break
        next_ts = timeline[pos_i + 1]
        now_utc = datetime.datetime.fromtimestamp(ts / 1000.0, tz=datetime.timezone.utc)
        next_utc = datetime.datetime.fromtimestamp(next_ts / 1000.0, tz=datetime.timezone.utc)

        # 1. Manage open positions across slots (strictly causal: check SL/TP BEFORE ratcheting)
        active_syms = set()
        for eng in engines:
            if eng.active_scalp is None:
                continue
            pos = eng.active_scalp
            sym = pos.symbol
            active_syms.add(sym)
            sd = prepped[sym]
            idx = sd["ts_map"].get(ts)
            if idx is None:
                continue
            bar = sd["bars"][idx]
            adv_d = max(sd["adv"][idx], Decimal("1000000"))

            ex = evaluate_pessimistic_bracket_exit(
                side=pos.side,
                take_profit=pos.take_profit,
                stop_loss=pos.stop_loss,
                symbol=sym,
                notional_usd=notional_usd,
                adv_24h_usd=adv_d,
                interval_high=bar["high"],
                interval_low=bar["low"],
                cfg=friction_cfg,
            )
            dur_sec = int((now_utc - pos.entry_time_utc).total_seconds()) + 900
            reason = None
            if ex.triggered:
                reason = "TAKE_PROFIT_HIT" if ex.action == "TAKE_PROFIT" else (
                    "RATCHET_STOP_HIT" if pos.ratchet_active else "STOP_LOSS_HIT"
                )
                ex_p, ex_fee = ex.exit_price, ex.exit_fee_pct
            elif dur_sec >= pos.max_duration_seconds:
                reason = "TIME_EXPIRATION"
                fl = evaluate_market_flatten_exit(
                    side=pos.side, current_price=bar["close"], symbol=sym,
                    notional_usd=notional_usd, adv_24h_usd=adv_d, cfg=friction_cfg,
                )
                ex_p, ex_fee = fl.exit_price, fl.exit_fee_pct
            else:
                # Track peak excursion & apply causal production V2 ATR ratchet for NEXT bar
                eng.update_in_trade_path(bar["high"] if pos.side == "BUY" else bar["low"])
                eng.evaluate_ratchet(current_price=bar["close"], atr_5m=pos.atr_entry)

            if reason is not None:
                hrs = Decimal(dur_sec) / Decimal("3600")
                f_usd = compute_funding_drag_usd(notional_usd, pos.side, hrs, sym, default_rate_8h=Decimal("0.0001"))
                pnl = calculate_exact_trade_pnl(
                    side=pos.side, entry_price=pos.entry_price, exit_price=ex_p,
                    notional_usd=notional_usd, entry_fee_pct=friction_cfg.taker_fee_pct,
                    exit_fee_pct=ex_fee, funding_pct=(f_usd / notional_usd),
                )
                eng.close_scalp(
                    exit_price=ex_p, close_reason=reason, current_time_utc=now_utc,
                    exchange_fees_usd=pnl.friction_usd, trade_mode="PAPER",
                )
                cooldowns[sym] = ts + (900_000 if pnl.net_pnl_usd > ZERO else 1_800_000)
                active_syms.discard(sym)
                trades.append({
                    "symbol": sym, "side": pos.side, "reason": reason,
                    "gross_pct": float(pnl.gross_return_pct * HUNDRED),
                    "net_pct": float(pnl.net_return_pct * HUNDRED),
                    "net_usd": float(pnl.net_pnl_usd),
                })

        # 2. Screen for new entries if any slot is free
        free_engines = [e for e in engines if e.is_slot_available]
        if not free_engines:
            continue

        btc_idx = btc_data["ts_map"].get(ts)
        if btc_idx is None or btc_idx < 100:
            continue
        # Pass slice ending with dummy unclosed bar so production `klines[:-1]` evaluates bar `btc_idx` cleanly
        btc_slice = btc_data["bars"][btc_idx - 99:btc_idx + 1] + [btc_data["bars"][btc_idx]]

        cands = []
        eval_engine = free_engines[0]
        for sym, sd in prepped.items():
            if sym == "BTCUSDT" or sym in active_syms or ts < cooldowns.get(sym, 0):
                continue
            idx = sd["ts_map"].get(ts)
            nxt = sd["ts_map"].get(next_ts)
            if idx is None or nxt is None or idx < 100:
                continue
            adv_d = sd["adv"][idx]
            if adv_d < Decimal("50000000"):
                continue
            sym_slice = sd["bars"][idx - 99:idx + 1] + [sd["bars"][idx]]
            cand = eval_engine.evaluate_rs_momentum_candidate(
                symbol=sym,
                klines_15m=sym_slice,
                btc_klines_15m=btc_slice,
                current_time_utc=now_utc,
                symbol_cfg=sd["cfg"],
                adv_24h_usd=adv_d,
                enforce_darwin_non_chop=False,  # Evaluated on 15m market bars directly
            )
            if cand is not None:
                cands.append((cand, sd["bars"][nxt]["open"], adv_d, sd["cfg"]))

        cands.sort(key=lambda x: x[0].score, reverse=True)
        for (cand, raw_open, adv_d, sym_cfg), eng in zip(cands, free_engines):
            slip = compute_dynamic_slippage_pct(
                symbol=cand.symbol, notional_usd=notional_usd, adv_24h_usd=max(adv_d, Decimal("1000000")),
                is_stop_exit=False, cfg=friction_cfg,
            )
            fill_p = raw_open * (ONE + slip) if cand.side == "BUY" else raw_open * (ONE - slip)
            # Re-anchor TP/SL distances onto actual next-bar causal fill price
            sl_d = abs(cand.entry_price - cand.stop_loss)
            tp_d = abs(cand.take_profit - cand.entry_price)
            adj_cand = cand.__class__(
                **{
                    **cand.__dict__,
                    "entry_price": fill_p,
                    "take_profit": fill_p + tp_d if cand.side == "BUY" else fill_p - tp_d,
                    "stop_loss": fill_p - sl_d if cand.side == "BUY" else fill_p + sl_d,
                }
            )
            eng.open_scalp(
                adj_cand,
                account_equity=Decimal("200.00"),
                position_id=f"BT-{cand.symbol}-{next_ts}",
                current_time_utc=next_utc,
                available_balance_usd=Decimal("100.00"),
                symbol_cfg=sym_cfg,
            )
            active_syms.add(cand.symbol)

    n = len(trades)
    if n == 0:
        print(f"[{label:30s}] N=0")
        return {"n": 0}
    wins = [t for t in trades if t["net_usd"] > 0]
    losses = [t for t in trades if t["net_usd"] <= 0]
    gw = sum(t["net_usd"] for t in wins)
    gl = abs(sum(t["net_usd"] for t in losses))
    pf = gw / gl if gl > 0 else 99.0
    cum = pk = dd = 0.0
    for t in trades:
        cum += t["net_pct"]
        pk = max(pk, cum)
        dd = max(dd, pk - cum)
    bs = round(sum(t["net_pct"] for t in trades if t["side"] == "BUY"), 1)
    bn = sum(1 for t in trades if t["side"] == "BUY")
    ss = round(sum(t["net_pct"] for t in trades if t["side"] == "SELL"), 1)
    sn = sum(1 for t in trades if t["side"] == "SELL")
    exits = dict(Counter(t["reason"] for t in trades))
    print(
        f"[{label:30s}] N={n:3d} | WR={len(wins)/n*100:5.1f}% | PF={pf:5.2f}x | "
        f"GrossEV={sum(t['gross_pct'] for t in trades)/n:+.3f}% | NetEV={sum(t['net_pct'] for t in trades)/n:+.3f}% | "
        f"Cum={cum:+6.1f}% | DD={dd:5.1f}% | L={bs:+.1f}%({bn}) S={ss:+.1f}%({sn}) | {exits}"
    )
    return {"n": n, "wr": len(wins) / n * 100, "pf": pf, "cum": cum, "dd": dd}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--days", type=int, default=60)
    parser.add_argument("--refresh", action="store_true")
    args = parser.parse_args()

    print(f"Loading {args.days}d real Binance Futures 15m data for {len(DEFAULT_SYMBOLS)} Darwin symbols...")
    raw_map = fetch_or_load_15m_60d(DEFAULT_SYMBOLS, days=args.days, refresh=args.refresh)
    prepped = prepare_decimal_bars(raw_map)
    btc_bars = prepped["BTCUSDT"]["bars"]

    start_ts = btc_bars[220]["open_time"]
    split_ts = btc_bars[120 + int((len(btc_bars) - 122) * 0.60)]["open_time"]
    end_ts = btc_bars[-2]["open_time"]

    dt_s = datetime.datetime.fromtimestamp(start_ts / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
    dt_m = datetime.datetime.fromtimestamp(split_ts / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
    dt_e = datetime.datetime.fromtimestamp(end_ts / 1000, datetime.timezone.utc).strftime("%Y-%m-%d")
    print(f"Production ApexScalperEngine V2 Walk-Forward: IS=[{dt_s}->{dt_m}] (36d) | BLIND OOS=[{dt_m}->{dt_e}] (24d)")
    print("=" * 140)

    run_production_v2_replay(prepped, "IS  V2 Prod N=1 (1.0x real)", start_ts, split_ts, max_slots=1, stress_mult=Decimal("1.0"))
    run_production_v2_replay(prepped, "IS  V2 Prod N=1 (1.5x str) ", start_ts, split_ts, max_slots=1, stress_mult=Decimal("1.5"))
    run_production_v2_replay(prepped, "OOS V2 Prod N=1 (1.0x real)", split_ts, end_ts, max_slots=1, stress_mult=Decimal("1.0"))
    run_production_v2_replay(prepped, "OOS V2 Prod N=1 (1.5x str) ", split_ts, end_ts, max_slots=1, stress_mult=Decimal("1.5"))
    run_production_v2_replay(prepped, "OOS V2 Prod N=1 (2.0x host)", split_ts, end_ts, max_slots=1, stress_mult=Decimal("2.0"))
    print("-" * 140)
    run_production_v2_replay(prepped, "OOS V2 Prod N=3 (1.0x real)", split_ts, end_ts, max_slots=3, stress_mult=Decimal("1.0"))
    run_production_v2_replay(prepped, "OOS V2 Prod N=3 (1.5x str) ", split_ts, end_ts, max_slots=3, stress_mult=Decimal("1.5"))
    run_production_v2_replay(prepped, "OOS V2 Prod N=3 (2.0x host)", split_ts, end_ts, max_slots=3, stress_mult=Decimal("2.0"))


if __name__ == "__main__":
    main()
