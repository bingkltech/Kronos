#!/usr/bin/env python3
"""
scripts/bootstrap_apha_and_cleanse.py — Cleanse corrupt duplicate paper rows and
bootstrap empirical APHA knowledge state (`data/apha_knowledge_state.json`).

Enforces:
- Full backup before modifying `unified_trade_ledger.db` or `unified_trades_ledger.jsonl`.
- Strict `Decimal` financial math (AGENTS.md Invariant #1).
- Honest uncompounded cost-adjusted EV calculation (zero false hope).
- Atomic write of `data/apha_knowledge_state.json` so `AphaPolicyGate` throttles
  negative-EV strategies and prioritizes proven positive-EV strategies immediately.
"""

from __future__ import annotations

from collections import defaultdict
import datetime
from decimal import Decimal, ROUND_HALF_UP
import json
import os
import shutil
import sqlite3
import time
from typing import Any, Dict, List

PROJECT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATA_DIR = os.path.join(PROJECT_ROOT, "data")
ARCHIVE_DIR = os.path.join(DATA_DIR, "archive")
DB_PATH = os.path.join(DATA_DIR, "unified_trade_ledger.db")
JSONL_PATH = os.path.join(DATA_DIR, "unified_trades_ledger.jsonl")
APHA_STATE_PATH = os.path.join(DATA_DIR, "apha_knowledge_state.json")

ZERO = Decimal("0")
Q4 = Decimal("0.0001")
Q6 = Decimal("0.000001")


def _d(v: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(v))
    except Exception:
        return Decimal(default)


def cleanse_unified_ledger() -> Dict[str, Any]:
    """Backup, deduplicate, and purge corrupt compounding rows (`|net_pnl|>1e6`) from SQLite & JSONL."""
    if not os.path.exists(DB_PATH):
        return {"ok": False, "reason": "DB_MISSING"}

    os.makedirs(ARCHIVE_DIR, exist_ok=True)
    ts = int(time.time())
    bak_db = os.path.join(ARCHIVE_DIR, f"unified_trade_ledger_corrupt_{ts}.db")
    shutil.copy2(DB_PATH, bak_db)
    if os.path.exists(JSONL_PATH):
        shutil.copy2(JSONL_PATH, os.path.join(ARCHIVE_DIR, f"unified_trades_ledger_corrupt_{ts}.jsonl"))

    conn = sqlite3.connect(DB_PATH, timeout=30.0)
    conn.execute("PRAGMA journal_mode=WAL;")
    before_count = conn.execute("SELECT COUNT(*) FROM unified_trade_ledger").fetchone()[0]

    rows = conn.execute(
        """
        SELECT trade_id, timestamp_open, timestamp_close, bot_id, mode, strategy_tag,
               symbol, side, entry_price, exit_price, position_size, fees_paid,
               slippage_bps, net_pnl, net_pnl_pct, outcome, win_reason, loss_reason,
               market_regime_snapshot, ollama_cluster_id, apha_processed
        FROM unified_trade_ledger
        ORDER BY timestamp_open ASC
        """
    ).fetchall()

    seen = set()
    kept: List[tuple] = []
    purged_dups = 0
    purged_corrupt = 0

    for r in rows:
        (
            tid, t_open, t_close, bid, mode_s, stag, sym, side_s,
            ep, xp, sz, fee_p, slip_bps, npnl, npct, outc, wr, lr, snap_s, cl_id, apha_p
        ) = r
        key = (str(bid), str(stag), str(sym), str(side_s), f"{float(ep or 0):.6f}", str(t_open or "")[:16])
        if key in seen:
            purged_dups += 1
            continue
        seen.add(key)

        if abs(float(npnl or 0)) > 1e6 or abs(float(sz or 0)) > 1e12:
            # Preserve the real price-return trade ONLY as sanitized normalized $100 notional reference
            ep_d = _d(ep)
            xp_d = _d(xp)
            if ep_d <= ZERO or xp_d <= ZERO:
                purged_corrupt += 1
                continue
            ref_notional = Decimal("100.00")
            ref_qty = (ref_notional / ep_d).quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)
            raw_ret = ((xp_d - ep_d) / ep_d) if str(side_s).upper() == "LONG" else ((ep_d - xp_d) / ep_d)
            fric = Decimal("0.0010")
            net_ret = (raw_ret - fric).quantize(Q6, rounding=ROUND_HALF_UP)
            ref_fees = (ref_notional * Decimal("0.0007")).quantize(Q6, rounding=ROUND_HALF_UP)
            ref_pnl = (ref_notional * net_ret).quantize(Q6, rounding=ROUND_HALF_UP)
            outc_clean = "WIN" if ref_pnl > ZERO else ("LOSS" if ref_pnl < ZERO else "BREAKEVEN")
            try:
                snap_d = json.loads(snap_s) if isinstance(snap_s, str) else {}
            except Exception:
                snap_d = {}
            snap_d["sanitized_from_compounding_bug"] = True
            snap_d["ref_notional_usd"] = "100.00"
            r = (
                tid, t_open, t_close, bid, mode_s, stag, sym, side_s,
                float(ep_d), float(xp_d), float(ref_qty), float(ref_fees),
                3.0, float(ref_pnl), float(net_ret), outc_clean, wr, lr,
                json.dumps(snap_d), cl_id, 2,
            )
            purged_corrupt += 1
        else:
            r = r[:-1] + (2,)
        kept.append(r)

    conn.execute("DELETE FROM unified_trade_ledger")
    conn.executemany(
        """
        INSERT OR IGNORE INTO unified_trade_ledger (
            trade_id, timestamp_open, timestamp_close, bot_id, mode, strategy_tag,
            symbol, side, entry_price, exit_price, position_size, fees_paid,
            slippage_bps, net_pnl, net_pnl_pct, outcome, win_reason, loss_reason,
            market_regime_snapshot, ollama_cluster_id, apha_processed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """,
        kept,
    )
    conn.commit()
    after_count = conn.execute("SELECT COUNT(*) FROM unified_trade_ledger").fetchone()[0]
    conn.close()

    # Rebuild compact clean JSONL mirror for the WebUI Paper Trade Table
    tmp_jsonl = f"{JSONL_PATH}.tmp"
    with open(tmp_jsonl, "w", encoding="utf-8") as f:
        for r in kept:
            if r[15] not in ("WIN", "LOSS"):
                continue
            bot_id = str(r[3])
            label_map = {
                "one_model_mtf_fvg": ("ONE_MODEL", "BOT-11 ONE-MODEL"),
                "orderflow_trap": ("ORDERFLOW_TRAP", "BOT-12 ORDERFLOW"),
                "PURE_KRONOS_AI_5M": ("PURE_KRONOS_AI_5M", "BOT-10 KRONOS 5M"),
                "PURE_KRONOS_AI_15M": ("PURE_KRONOS_AI_15M", "BOT-09 KRONOS 15M"),
                "PURE_KRONOS_AI_1H": ("PURE_KRONOS_AI_1H", "BOT-08 KRONOS 1H"),
            }
            ui_bid, ui_lbl = label_map.get(bot_id, (bot_id.upper(), bot_id.upper()))
            rec = {
                "trade_id": r[0],
                "bot_id": ui_bid,
                "bot_label": ui_lbl,
                "execution_mode": r[4],
                "provenance": "LEGACY_PAPER",
                "symbol": r[6],
                "side": "BUY" if r[7] == "LONG" else "SELL",
                "direction": r[7],
                "entry_price": str(r[8]),
                "exit_price": str(r[9]),
                "quantity": str(r[10]),
                "notional_usd": str(round(float(r[8]) * float(r[10]), 4)),
                "fee_usd": str(round(float(r[11]), 6)),
                "slippage_usd": str(round(float(r[8]) * float(r[10]) * float(r[12]) / 10000.0, 6)),
                "realized_pnl_usd": str(round(float(r[13]), 6)),
                "return_pct": str(round(float(r[14]) * 100.0, 4)),
                "outcome": r[15],
                "exit_reason": r[5],
                "entry_time": r[1],
                "close_time": r[2],
                "strategy_archetype": r[5],
            }
            f.write(json.dumps(rec) + "\n")
    os.replace(tmp_jsonl, JSONL_PATH)

    return {
        "ok": True,
        "backup_db": bak_db,
        "before_rows": before_count,
        "after_rows": after_count,
        "purged_duplicates": purged_dups,
        "sanitized_compounding_rows": purged_corrupt,
    }


def synthesize_apha_state() -> Dict[str, Any]:
    """Compute empirical uncompounded cost-adjusted PF/EV and write `apha_knowledge_state.json`."""
    conn = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    rows = conn.execute(
        """
        SELECT bot_id, strategy_tag, side, entry_price, exit_price, outcome
        FROM unified_trade_ledger
        WHERE outcome IN ('WIN', 'LOSS')
        """
    ).fetchall()
    conn.close()

    stats: Dict[str, Dict[str, Any]] = defaultdict(lambda: {"n": 0, "w": 0, "wp": ZERO, "lp": ZERO, "sum_net": ZERO})
    for bid, stag, side_s, ep, xp, _ in rows:
        ep_d, xp_d = _d(ep), _d(xp)
        if ep_d <= ZERO or xp_d <= ZERO:
            continue
        raw = ((xp_d - ep_d) / ep_d) if str(side_s).upper() == "LONG" else ((ep_d - xp_d) / ep_d)
        fric = Decimal("0.0014") if "orderflow" in str(bid).lower() else Decimal("0.0010")
        net = raw - fric
        key = f"{bid}|{stag}"
        s = stats[key]
        s["n"] += 1
        s["sum_net"] += net
        if net > ZERO:
            s["w"] += 1
            s["wp"] += net
        else:
            s["lp"] += abs(net)

    policies: Dict[str, Dict[str, Any]] = {}
    lessons: List[str] = []
    for key, s in sorted(stats.items()):
        n = s["n"]
        if n < 15:
            continue
        pf = (s["wp"] / s["lp"]).quantize(Decimal("0.01")) if s["lp"] > ZERO else Decimal("2.00")
        wr = (Decimal(s["w"]) / Decimal(n) * Decimal("100")).quantize(Decimal("0.1"))
        avg_bps = (s["sum_net"] / Decimal(n) * Decimal("10000")).quantize(Decimal("0.1"))
        if n >= 50 and pf >= Decimal("1.25"):
            mult = "1.25"
            action = "CHAMPION_BOOST_125PCT"
        elif n >= 50 and pf < Decimal("0.95"):
            # Earn-Your-Capital Gate: statistically proven losers (N>=50, PF<0.95) are hard-vetoed (0.00x)
            # so they stop destroying capital and stop blocking single-setup locks from winners.
            mult = "0.00"
            action = "HARD_VETO_PROVEN_LOSER"
        elif pf >= Decimal("1.05"):
            mult = "0.50"
            action = "PROBATION_50PCT"
        else:
            # Insufficient sample (N<50) or borderline EV -> defensive 0.25x for continued data collection
            mult = "0.25"
            action = "THROTTLE_DEFENSIVE_25PCT"

        policies[key] = {
            "weight_multiplier": mult,
            "min_expected_return_bps": "20.0" if pf < Decimal("1.00") else "15.0",
            "empirical_n": n,
            "empirical_wr_pct": str(wr),
            "empirical_pf": str(pf),
            "avg_net_ev_bps": str(avg_bps),
            "action": action,
        }
        lessons.append(f"{key}: N={n}, WR={wr}%, PF={pf}, EV={avg_bps:+}bps -> {action} ({mult}x)")

    state = {
        "synthesizer_source": "EARN_YOUR_CAPITAL_APHA_V2",
        "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "synthesized_rows_last_run": len(rows),
        "policies": policies,
        "vetoed_regimes": {},
        "lessons": lessons,
    }
    tmp = f"{APHA_STATE_PATH}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(state, f, indent=2)
    os.replace(tmp, APHA_STATE_PATH)
    return state


def main() -> int:
    import sys
    apha_only = "--apha-only" in sys.argv
    if not apha_only:
        clean_res = cleanse_unified_ledger()
        print("CLEANSE:", json.dumps(clean_res, indent=2))
    apha = synthesize_apha_state()
    print("APHA POLICIES:", json.dumps(apha["policies"], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
