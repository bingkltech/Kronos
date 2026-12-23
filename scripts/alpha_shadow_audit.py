#!/usr/bin/env python3
"""
scripts/alpha_shadow_audit.py — CLI Counterfactual Shadow Audit (Raw vs. Alpha-Weighted PnL).

Runs both:
  1. RECORDED_FORWARD: Strict forward audit of trades with recorded pre-trade Alpha multipliers.
  2. WALK_FORWARD_REPLAY: Strictly causal zero-lookahead replay over `unified_trade_ledger.db`.
"""

from __future__ import annotations

import argparse
import json
import os
import sys

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if PROJECT_ROOT not in sys.path:
    sys.path.insert(0, PROJECT_ROOT)

from src.quant.alpha.shadow_audit import build_shadow_audit_report


def _print_track(title: str, data: dict) -> None:
    gate = data.get("promotion_gate", {})
    print(f"\n=== {title} ===")
    q_blow = data.get("quarantined_legacy_blowups", 0)
    q_txt = f" | Quarantined Legacy >$1k: {q_blow}" if q_blow else ""
    print(
        f"Gate: {gate.get('status')} | Trades: {data['trades']} (Active: {data['alpha_active_trades']}, "
        f"Vetoed: {data['vetoed_count']}, AvgMult: {data['avg_multiplier']}x){q_txt}"
    )
    print(
        f"Raw PnL: ${data['raw_net_pnl_usd']} (PF {data['raw_profit_factor']}, MaxDD ${data['raw_max_drawdown_usd']}) "
        f"-> Alpha PnL: ${data['alpha_net_pnl_usd']} (PF {data['alpha_profit_factor']}, MaxDD ${data['alpha_max_drawdown_usd']})"
    )
    print(
        f"Delta PnL: ${data['delta_pnl_usd']} | DD Delta: ${data['drawdown_delta_usd']} | "
        f"Veto Savings: ${data['veto_savings_usd']} | Boost Delta: ${data['boosted_delta_usd']} (N={data['boosted_count']})"
    )
    for reason in gate.get("reasons", []):
        print(f"  - {reason}")

    by_bot = data.get("by_bot") or {}
    if by_bot:
        print("Per-Bot Breakdown:")
        for bot, b in by_bot.items():
            print(
                f"  {bot:20s} N={b['trades']:4d} | Raw=${b['raw_net_pnl_usd']:>10s} (PF {b['raw_profit_factor']:>6s}) "
                f"-> Alpha=${b['alpha_net_pnl_usd']:>10s} (PF {b['alpha_profit_factor']:>6s}) | "
                f"Delta=${b['delta_pnl_usd']:>10s} | Vetoes={b['vetoed_count']:3d} (Saved ${b['veto_savings_usd']})"
            )


def main() -> int:
    ap = argparse.ArgumentParser(description="Kronos AlphaSovereignLearner Counterfactual Shadow Audit")
    ap.add_argument("--ledger", default="data/unified_trade_ledger.db")
    ap.add_argument("--sleeve1", default="data/sleeve1_paper_state.json")
    ap.add_argument("--min-trades", type=int, default=30)
    ap.add_argument("--include-legacy-blowups", action="store_true", help="Include pre-fix legacy >$1000 blowup rows")
    ap.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = ap.parse_args()

    report = build_shadow_audit_report(
        ledger_db_path=args.ledger,
        sleeve1_state_path=args.sleeve1,
        min_trades_for_gate=args.min_trades,
        exclude_legacy_blowups=not args.include_legacy_blowups,
    )
    if args.json:
        print(json.dumps(report, indent=2))
        return 0

    _print_track("TRACK A: RECORDED FORWARD SHADOW AUDIT (PROMOTION GATE)", report["recorded_forward"])
    _print_track("TRACK B: CAUSAL WALK-FORWARD LEDGER REPLAY (RAW USD)", report["walk_forward_replay"])
    eq = report["walk_forward_replay"].get("equal_notional")
    if eq:
        _print_track("TRACK B-EQ: EQUAL-NOTIONAL ($100/TRADE) RETURN TRUTH", eq)
    if report["walk_forward_replay"].get("dollar_sizing_mirage_warning"):
        print("\n[WARNING] DOLLAR_SIZING_MIRAGE: Raw USD gate passed while Equal-Notional gate did NOT.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
