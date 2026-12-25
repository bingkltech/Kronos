"""
src/quant/alpha/shadow_audit.py — Counterfactual Raw vs. Alpha-Weighted Shadow Audit Engine.

Empirically verifies whether `AlphaSovereignLearner`'s Bayesian allocation multipliers
genuinely add out-of-sample PnL, Profit Factor, and Drawdown reduction before ANY live
sizing authority is ever granted.

Two strictly separated audit tracks (never conflated):
  1. RECORDED_FORWARD:
     Evaluates trades that explicitly logged a pre-trade multiplier in `market_regime_snapshot`
     (`alpha_shadow_multiplier` on BOT-11 / NEON paper, or applied `alpha_multiplier` on Sleeve 1).
     This is the sole track eligible to satisfy the promotion gate.
  2. WALK_FORWARD_REPLAY:
     Strictly causal chronological replay over `unified_trade_ledger` using a fresh, in-memory
     `AlphaSovereignLearner(memory_path="")`. On every trade, the multiplier is queried BEFORE
     the trade is ingested (zero lookahead, zero mutation of live sovereign memory).

Enforces AGENTS.md #1 (Zero Float Financial Math): all PnL, drawdown, profit factor, and
delta metrics are computed in `decimal.Decimal`.
"""

from __future__ import annotations

import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import math
import os
import sqlite3
from typing import Any, Dict, List, Optional, Sequence, Tuple

from src.quant.alpha.schemas import AlphaAction, FleetTradeRecord, STATE_DIM, TradeProvenance
from src.quant.alpha.sovereign_learner import AlphaSovereignLearner, build_btc_regime_lookup
from src.quant.darwin.models import RegimeCell


ZERO = Decimal("0")
ONE = Decimal("1")
Q2 = Decimal("0.01")
Q4 = Decimal("0.0001")
Q6 = Decimal("0.000001")
PF_INF_SENTINEL = Decimal("999.99")


def _dec(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


def _parse_iso_ms(ts_str: Optional[str]) -> int:
    if not ts_str:
        return 0
    s = str(ts_str).strip()
    if not s:
        return 0
    try:
        if s.isdigit():
            v = int(s)
            return v if v > 10_000_000_000 else v * 1000
        dt = datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return int(dt.timestamp() * 1000)
    except Exception:
        return 0


def _parse_snapshot(raw: Any) -> Dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if not raw:
        return {}
    try:
        parsed = json.loads(str(raw))
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _profit_factor(gross_profit: Decimal, gross_loss_abs: Decimal) -> Tuple[Decimal, str]:
    if gross_loss_abs > ZERO:
        pf = (gross_profit / gross_loss_abs).quantize(Q4, rounding=ROUND_HALF_UP)
        return pf, str(pf)
    if gross_profit > ZERO:
        return PF_INF_SENTINEL, "INF"
    return ZERO, "0.0000"


def _pearson_corr(xs: Sequence[float], ys: Sequence[float]) -> float:
    n = len(xs)
    if n < 3 or n != len(ys):
        return 0.0
    mx = sum(xs) / n
    my = sum(ys) / n
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    dy = math.sqrt(sum((y - my) ** 2 for y in ys))
    if dx <= 1e-12 or dy <= 1e-12:
        return 0.0
    return round(max(-1.0, min(1.0, num / (dx * dy))), 4)


def evaluate_counterfactual_series(
    rows: Sequence[Tuple[Decimal, Decimal, Decimal]],
    min_trades_for_gate: int = 30,
    distinct_bots_count: Optional[int] = None,
    enforce_blind_haircut: bool = False,
) -> Dict[str, Any]:
    """
    Computes pure-Decimal counterfactual metrics from a chronological sequence of
    `(raw_pnl_usd, alpha_pnl_usd, multiplier)` tuples.
    """
    n = len(rows)
    raw_net = ZERO
    alpha_net = ZERO
    raw_gp = ZERO
    raw_gl = ZERO
    alpha_gp = ZERO
    alpha_gl = ZERO

    raw_eq = ZERO
    raw_peak = ZERO
    raw_max_dd = ZERO

    alpha_eq = ZERO
    alpha_peak = ZERO
    alpha_max_dd = ZERO

    raw_wins = 0
    alpha_active = 0
    alpha_wins = 0

    vetoed_count = 0
    vetoed_raw_pnl = ZERO
    scaled_down_count = 0
    scaled_down_raw_pnl = ZERO
    scaled_down_alpha_pnl = ZERO
    boosted_count = 0
    boosted_raw_pnl = ZERO
    boosted_alpha_pnl = ZERO
    mult_sum = ZERO

    for raw_pnl, alpha_pnl, mult in rows:
        raw_net += raw_pnl
        alpha_net += alpha_pnl
        mult_sum += mult

        if raw_pnl > ZERO:
            raw_gp += raw_pnl
            raw_wins += 1
        elif raw_pnl < ZERO:
            raw_gl += abs(raw_pnl)

        if alpha_pnl > ZERO:
            alpha_gp += alpha_pnl
        elif alpha_pnl < ZERO:
            alpha_gl += abs(alpha_pnl)

        if mult > ZERO:
            alpha_active += 1
            if alpha_pnl > ZERO:
                alpha_wins += 1

        raw_eq += raw_pnl
        if raw_eq > raw_peak:
            raw_peak = raw_eq
        raw_dd = raw_peak - raw_eq
        if raw_dd > raw_max_dd:
            raw_max_dd = raw_dd

        alpha_eq += alpha_pnl
        if alpha_eq > alpha_peak:
            alpha_peak = alpha_eq
        alpha_dd = alpha_peak - alpha_eq
        if alpha_dd > alpha_max_dd:
            alpha_max_dd = alpha_dd

        if mult == ZERO:
            vetoed_count += 1
            vetoed_raw_pnl += raw_pnl
        elif mult < ONE:
            scaled_down_count += 1
            scaled_down_raw_pnl += raw_pnl
            scaled_down_alpha_pnl += alpha_pnl
        elif mult > ONE:
            boosted_count += 1
            boosted_raw_pnl += raw_pnl
            boosted_alpha_pnl += alpha_pnl

    raw_pf_num, raw_pf_str = _profit_factor(raw_gp, raw_gl)
    alpha_pf_num, alpha_pf_str = _profit_factor(alpha_gp, alpha_gl)
    delta_pnl = (alpha_net - raw_net).quantize(Q4, rounding=ROUND_HALF_UP)
    dd_delta = (alpha_max_dd - raw_max_dd).quantize(Q4, rounding=ROUND_HALF_UP)
    avg_mult = (mult_sum / Decimal(n)).quantize(Q4, rounding=ROUND_HALF_UP) if n > 0 else ONE

    # Null Hypothesis #2: Blind Constant Haircut (`avg_mult` applied identically to every trade).
    # True Selectivity Alpha requires beating a blind constant haircut, not merely shrinking size!
    blind_net = (raw_net * avg_mult).quantize(Q4, rounding=ROUND_HALF_UP)
    blind_gp = (raw_gp * avg_mult).quantize(Q4, rounding=ROUND_HALF_UP)
    blind_gl = (raw_gl * avg_mult).quantize(Q4, rounding=ROUND_HALF_UP)
    blind_pf_num, blind_pf_str = _profit_factor(blind_gp, blind_gl)
    selectivity_delta = (alpha_net - blind_net).quantize(Q4, rounding=ROUND_HALF_UP)
    beats_blind_haircut = (n > 0) and (selectivity_delta > ZERO) and (alpha_pf_num >= blind_pf_num)
    mult_ret_corr = _pearson_corr(
        [float(m) for _, _, m in rows],
        [float(rp) for rp, _, _ in rows],
    )

    raw_wr = (Decimal(raw_wins * 100) / Decimal(n)).quantize(Q2, rounding=ROUND_HALF_UP) if n > 0 else ZERO
    alpha_wr = (
        (Decimal(alpha_wins * 100) / Decimal(alpha_active)).quantize(Q2, rounding=ROUND_HALF_UP)
        if alpha_active > 0
        else ZERO
    )

    gate_status, gate_reasons = evaluate_promotion_gate(
        trades=n,
        delta_pnl_usd=delta_pnl,
        raw_pf=raw_pf_num,
        alpha_pf=alpha_pf_num,
        raw_max_dd_usd=raw_max_dd,
        alpha_max_dd_usd=alpha_max_dd,
        min_trades=min_trades_for_gate,
        selectivity_delta_vs_haircut_usd=selectivity_delta if enforce_blind_haircut else None,
        distinct_bots_count=distinct_bots_count if enforce_blind_haircut else None,
    )

    return {
        "trades": n,
        "alpha_active_trades": alpha_active,
        "avg_multiplier": str(avg_mult),
        "raw_net_pnl_usd": str(raw_net.quantize(Q4, rounding=ROUND_HALF_UP)),
        "alpha_net_pnl_usd": str(alpha_net.quantize(Q4, rounding=ROUND_HALF_UP)),
        "delta_pnl_usd": str(delta_pnl),
        "blind_haircut_net_pnl_usd": str(blind_net),
        "blind_haircut_profit_factor": blind_pf_str,
        "selectivity_delta_vs_haircut_usd": str(selectivity_delta),
        "beats_blind_haircut": beats_blind_haircut,
        "multiplier_return_corr": mult_ret_corr,
        "distinct_bots_count": distinct_bots_count if distinct_bots_count is not None else 0,
        "raw_profit_factor": raw_pf_str,
        "alpha_profit_factor": alpha_pf_str,
        "raw_win_rate_pct": str(raw_wr),
        "alpha_win_rate_pct": str(alpha_wr),
        "raw_max_drawdown_usd": str(raw_max_dd.quantize(Q4, rounding=ROUND_HALF_UP)),
        "alpha_max_drawdown_usd": str(alpha_max_dd.quantize(Q4, rounding=ROUND_HALF_UP)),
        "drawdown_delta_usd": str(dd_delta),
        "vetoed_count": vetoed_count,
        "vetoed_raw_pnl_usd": str(vetoed_raw_pnl.quantize(Q4, rounding=ROUND_HALF_UP)),
        "veto_savings_usd": str((-vetoed_raw_pnl).quantize(Q4, rounding=ROUND_HALF_UP)),
        "scaled_down_count": scaled_down_count,
        "scaled_down_delta_usd": str((scaled_down_alpha_pnl - scaled_down_raw_pnl).quantize(Q4, rounding=ROUND_HALF_UP)),
        "boosted_count": boosted_count,
        "boosted_raw_pnl_usd": str(boosted_raw_pnl.quantize(Q4, rounding=ROUND_HALF_UP)),
        "boosted_alpha_pnl_usd": str(boosted_alpha_pnl.quantize(Q4, rounding=ROUND_HALF_UP)),
        "boosted_delta_usd": str((boosted_alpha_pnl - boosted_raw_pnl).quantize(Q4, rounding=ROUND_HALF_UP)),
        "promotion_gate": {
            "status": gate_status,
            "min_trades_required": min_trades_for_gate,
            "reasons": gate_reasons,
        },
    }


def evaluate_promotion_gate(
    trades: int,
    delta_pnl_usd: Decimal,
    raw_pf: Decimal,
    alpha_pf: Decimal,
    raw_max_dd_usd: Decimal,
    alpha_max_dd_usd: Decimal,
    min_trades: int = 30,
    selectivity_delta_vs_haircut_usd: Optional[Decimal] = None,
    distinct_bots_count: Optional[int] = None,
    min_distinct_bots: int = 3,
) -> Tuple[str, List[str]]:
    """
    Hard institutional gate before AlphaSovereignLearner may graduate from shadow to canary sizing.
    """
    reasons: List[str] = []
    if trades < min_trades:
        reasons.append(f"Sample size {trades} < {min_trades} minimum forward OOS trades.")
        return "INSUFFICIENT_SAMPLE", reasons

    failed = False
    if delta_pnl_usd <= ZERO:
        reasons.append(f"Alpha-weighted PnL delta ({delta_pnl_usd} USD) did not beat Raw PnL.")
        failed = True
    if alpha_pf < raw_pf:
        reasons.append(f"Alpha Profit Factor ({alpha_pf}) degraded below Raw PF ({raw_pf}).")
        failed = True
    if raw_max_dd_usd > ZERO and alpha_max_dd_usd > (raw_max_dd_usd * Decimal("1.05")):
        reasons.append(
            f"Alpha MaxDD ({alpha_max_dd_usd} USD) exceeded Raw MaxDD ({raw_max_dd_usd} USD) by >5%."
        )
        failed = True
    if selectivity_delta_vs_haircut_usd is not None and selectivity_delta_vs_haircut_usd <= ZERO:
        reasons.append(
            f"Selectivity vs Blind Haircut ({selectivity_delta_vs_haircut_usd} USD) <= 0 (no selectivity beyond size reduction)."
        )
        failed = True
    if distinct_bots_count is not None and distinct_bots_count < min_distinct_bots:
        reasons.append(
            f"Fleet breadth {distinct_bots_count} < {min_distinct_bots} distinct bots (selection bias guard)."
        )
        failed = True

    if failed:
        return "FAIL_SHADOW_GATE", reasons
    reasons.append("Alpha beat Raw PnL, preserved/improved Profit Factor, and respected Drawdown ceiling.")
    return "PASS_SHADOW_READY_FOR_CANARY", reasons


def _load_ledger_rows(ledger_db_path: str) -> List[Dict[str, Any]]:
    if not ledger_db_path or not os.path.exists(ledger_db_path):
        return []
    conn = sqlite3.connect(ledger_db_path)
    conn.row_factory = sqlite3.Row
    try:
        cur = conn.cursor()
        cur.execute(
            """
            SELECT trade_id, timestamp_open, timestamp_close, bot_id, mode, strategy_tag,
                   symbol, side, entry_price, exit_price, position_size, fees_paid,
                   slippage_bps, net_pnl, net_pnl_pct, outcome, market_regime_snapshot
            FROM unified_trade_ledger
            ORDER BY COALESCE(timestamp_close, timestamp_open) ASC, trade_id ASC
            """
        )
        return [dict(r) for r in cur.fetchall()]
    except sqlite3.Error:
        return []
    finally:
        conn.close()


def audit_recorded_forward(
    ledger_db_path: str = "data/unified_trade_ledger.db",
    sleeve1_state_path: Optional[str] = "data/sleeve1_paper_state.json",
    min_trades_for_gate: int = 30,
    eval_epoch: Optional[str] = None,
    enforce_blind_haircut: bool = False,
) -> Dict[str, Any]:
    """
    Track A: Strict Forward Shadow Audit.
    Evaluates ONLY closed trades that carry an explicitly recorded pre-trade multiplier:
      - Shadow bots (`alpha_shadow_multiplier` in `market_regime_snapshot`): raw = net_pnl, alpha = net_pnl * mult
      - Sleeve 1 (`alpha_multiplier` applied at entry): alpha = net_pnl, raw = net_pnl / mult (when mult > 0)
    Optional `eval_epoch` isolates a clean post-retune forward cohort (e.g., `v2`).
    """
    rows = _load_ledger_rows(ledger_db_path)
    seen_ids: set[str] = set()
    all_series: List[Tuple[Decimal, Decimal, Decimal]] = []
    by_bot_series: Dict[str, List[Tuple[Decimal, Decimal, Decimal]]] = {}
    epoch_counts: Dict[str, int] = {}

    for r in rows:
        tid = str(r.get("trade_id") or "")
        if tid in seen_ids:
            continue
        snap = _parse_snapshot(r.get("market_regime_snapshot"))
        bot_id = str(r.get("bot_id") or "UNKNOWN")
        net_pnl = _dec(r.get("net_pnl"), "0")
        row_epoch = str(snap.get("alpha_eval_epoch") or "v1")

        if "alpha_shadow_multiplier" in snap:
            mult = _dec(snap.get("alpha_shadow_multiplier"), "1")
            if mult < ZERO:
                mult = ZERO
            raw_pnl = net_pnl
            alpha_pnl = (net_pnl * mult).quantize(Q6, rounding=ROUND_HALF_UP)
        elif bot_id == "ALPHA_SLEEVE_1" and "alpha_multiplier" in snap:
            mult = _dec(snap.get("alpha_multiplier"), "1")
            if mult <= ZERO:
                continue
            alpha_pnl = net_pnl
            raw_pnl = (net_pnl / mult).quantize(Q6, rounding=ROUND_HALF_UP)
        else:
            continue

        epoch_counts[row_epoch] = epoch_counts.get(row_epoch, 0) + 1
        if eval_epoch and row_epoch != eval_epoch:
            continue

        seen_ids.add(tid)
        item = (raw_pnl, alpha_pnl, mult)
        all_series.append(item)
        by_bot_series.setdefault(bot_id, []).append(item)

    # Include any Sleeve 1 closed trades in JSON state not yet written to SQLite (deduped)
    if sleeve1_state_path and os.path.exists(sleeve1_state_path):
        try:
            with open(sleeve1_state_path, "r", encoding="utf-8") as f:
                s1 = json.load(f)
            for ct in s1.get("closed_trades") or []:
                tid = str(ct.get("trade_id") or "")
                if not tid or tid in seen_ids:
                    continue
                ct_epoch = str(ct.get("alpha_eval_epoch") or "v1")
                if eval_epoch and ct_epoch != eval_epoch:
                    continue
                mult = _dec(ct.get("alpha_multiplier"), "1")
                if mult <= ZERO:
                    continue
                alpha_pnl = _dec(ct.get("net_pnl_usd"), "0")
                raw_pnl = (alpha_pnl / mult).quantize(Q6, rounding=ROUND_HALF_UP)
                seen_ids.add(tid)
                item = (raw_pnl, alpha_pnl, mult)
                all_series.append(item)
                by_bot_series.setdefault("ALPHA_SLEEVE_1", []).append(item)
        except Exception:
            pass

    summary = evaluate_counterfactual_series(
        all_series,
        min_trades_for_gate=min_trades_for_gate,
        distinct_bots_count=len(by_bot_series),
        enforce_blind_haircut=enforce_blind_haircut,
    )
    summary["track"] = "RECORDED_FORWARD"
    summary["eval_epoch_filter"] = eval_epoch or "ALL"
    summary["epoch_counts"] = epoch_counts
    summary["by_bot"] = {
        bot: evaluate_counterfactual_series(series, min_trades_for_gate=min_trades_for_gate, distinct_bots_count=1)
        for bot, series in sorted(by_bot_series.items())
    }
    return summary


def audit_walk_forward_replay(
    ledger_db_path: str = "data/unified_trade_ledger.db",
    min_trades_for_gate: int = 30,
    bots_filter: Optional[Sequence[str]] = None,
    exclude_legacy_blowups: bool = True,
    legacy_blowup_threshold_usd: Decimal = Decimal("1000"),
) -> Dict[str, Any]:
    """
    Track B: Strictly Causal Chronological Walk-Forward Replay over `unified_trade_ledger`.
    Uses an ephemeral in-memory `AlphaSovereignLearner(memory_path="")` so live state is never
    touched. On each trade, `recommend_risk_multiplier(...)` is queried strictly BEFORE the trade
    is ingested into the Bayesian buckets (zero lookahead).

    When `exclude_legacy_blowups=True`, pre-fix legacy rows lacking `realism_version` with
    `|net_pnl| > legacy_blowup_threshold_usd` are quarantined and reported transparently under
    `quarantined_legacy_blowups` so runaway legacy sizing doesn't distort PF/MaxDD.
    """
    rows = _load_ledger_rows(ledger_db_path)
    allowed_bots = {b.upper() for b in bots_filter} if bots_filter else None

    sov = AlphaSovereignLearner(memory_path="")
    data_dir = os.path.dirname(os.path.abspath(ledger_db_path)) if ledger_db_path else "data"
    regime_lookup = build_btc_regime_lookup(data_dir=data_dir)
    eq_notional = Decimal("100")
    all_series: List[Tuple[Decimal, Decimal, Decimal]] = []
    by_bot_series: Dict[str, List[Tuple[Decimal, Decimal, Decimal]]] = {}
    eq_all_series: List[Tuple[Decimal, Decimal, Decimal]] = []
    eq_by_bot_series: Dict[str, List[Tuple[Decimal, Decimal, Decimal]]] = {}
    quarantined_legacy_blowups = 0
    zero_vec = tuple(0.0 for _ in range(STATE_DIM))

    for idx, r in enumerate(rows):
        bot_id = str(r.get("bot_id") or "UNKNOWN")
        if allowed_bots is not None and bot_id.upper() not in allowed_bots:
            continue

        entry_px = _dec(r.get("entry_price"), "0")
        exit_px = _dec(r.get("exit_price"), "0")
        if entry_px <= ZERO or exit_px <= ZERO:
            continue

        snap = _parse_snapshot(r.get("market_regime_snapshot"))
        net_pnl = _dec(r.get("net_pnl"), "0")
        has_realism_ver = bool(snap.get("realism_version"))
        if exclude_legacy_blowups and (not has_realism_ver) and abs(net_pnl) > legacy_blowup_threshold_usd:
            quarantined_legacy_blowups += 1
            continue

        strategy_tag = str(r.get("strategy_tag") or "UNKNOWN")
        # Exclude unfilled cancelled/expired limit orders from executed trade evaluation
        tag_up = strategy_tag.upper()
        if net_pnl == ZERO and (tag_up.startswith("CANCELLED_") or tag_up.startswith("EXPIRED_")):
            continue
        symbol = str(r.get("symbol") or "UNKNOWN").upper()
        raw_side = str(r.get("side") or "LONG").upper()
        side_norm = "BUY" if raw_side in ("BUY", "LONG") else "SELL"

        open_ms = _parse_iso_ms(r.get("timestamp_open"))
        close_ms = _parse_iso_ms(r.get("timestamp_close"))
        if open_ms <= 0:
            open_ms = close_ms or (1_700_000_000_000 + idx * 60_000)
        if close_ms < open_ms:
            close_ms = open_ms
        entry_hr = datetime.datetime.fromtimestamp(open_ms / 1000.0, tz=datetime.timezone.utc).hour

        # 1. STRICTLY CAUSAL QUERY: evaluate multiplier BEFORE seeing this trade's outcome
        entry_regime = regime_lookup(open_ms)
        alloc = sov.recommend_risk_multiplier(
            bot_id,
            strategy_tag,
            symbol,
            side_norm,
            utc_hour=entry_hr,
            macro_regime=entry_regime if entry_regime != "UNKNOWN" else None,
        )
        mult = _dec(alloc.get("multiplier", "1.0"), "1.0")
        if mult < ZERO:
            mult = ZERO
        alpha_pnl = (net_pnl * mult).quantize(Q6, rounding=ROUND_HALF_UP)

        item = (net_pnl, alpha_pnl, mult)
        all_series.append(item)
        by_bot_series.setdefault(bot_id, []).append(item)

        # Normalize net_return_pct to decimal fraction (e.g., +0.015 for +1.5%) BEFORE equal-notional scoring
        qty = _dec(r.get("position_size"), "0")
        notional = (entry_px * qty) if qty > ZERO else Decimal("100")
        if notional <= ZERO:
            notional = Decimal("100")
        net_ret_raw = _dec(r.get("net_pnl_pct"), "0")
        if abs(net_ret_raw) > Decimal("0.5"):
            net_ret_frac = (net_ret_raw / Decimal("100")).quantize(Q6)
        else:
            net_ret_frac = net_ret_raw.quantize(Q6)
        if net_ret_frac == ZERO and net_pnl != ZERO and notional > ZERO:
            net_ret_frac = (net_pnl / notional).quantize(Q6)
        # Bound runaway un-normalized return ratios to [-100%, +100%]
        net_ret_frac = max(Decimal("-1.0"), min(Decimal("1.0"), net_ret_frac))
        eq_raw_pnl = (net_ret_frac * eq_notional).quantize(Q6, rounding=ROUND_HALF_UP)
        eq_alpha_pnl = (eq_raw_pnl * mult).quantize(Q6, rounding=ROUND_HALF_UP)
        eq_item = (eq_raw_pnl, eq_alpha_pnl, mult)
        eq_all_series.append(eq_item)
        eq_by_bot_series.setdefault(bot_id, []).append(eq_item)

        # 2. POST-TRADE LEARNING: ingest outcome strictly AFTER counterfactual scoring
        fees = _dec(r.get("fees_paid"), "0")
        fee_pct = (fees / notional).quantize(Q6) if notional > ZERO else ZERO
        slip_bps = _dec(r.get("slippage_bps"), "0")
        slip_pct = (slip_bps / Decimal("10000")).quantize(Q6)

        gross_ret_frac = net_ret_frac + abs(fee_pct) + abs(slip_pct)
        mode_str = str(r.get("mode") or "PAPER").upper()
        prov = TradeProvenance.LIVE if mode_str == "LIVE" else TradeProvenance.REALISTIC_PAPER
        snap = _parse_snapshot(r.get("market_regime_snapshot"))
        exit_reason = str(snap.get("exit_reason") or r.get("outcome") or "")

        try:
            rec = FleetTradeRecord(
                record_id=str(r.get("trade_id") or f"WF-{idx}"),
                bot_id=bot_id,
                symbol=symbol,
                basket="MAJOR" if symbol in ("BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT") else "ALT_TAIL",
                provenance=prov,
                strategy_archetype=strategy_tag,
                regime_cell=RegimeCell.CELL_A_TREND,
                liquidity_tier="TIER1_MAJOR",
                entry_bar_idx=idx,
                exit_bar_idx=idx + 1,
                entry_ts_ms=open_ms,
                exit_ts_ms=close_ms,
                side=side_norm,
                action_taken=AlphaAction.ENTER_LONG if side_norm == "BUY" else AlphaAction.ENTER_SHORT,
                entry_price=entry_px,
                exit_price=exit_px,
                stop_loss=entry_px,
                take_profit=exit_px,
                notional_usd=notional,
                expected_slippage_pct=slip_pct,
                realized_slippage_pct=slip_pct,
                fee_pct=fee_pct,
                net_return_pct=net_ret_frac,
                state_vector=zero_vec,
                gross_return_pct=gross_ret_frac,
                exit_reason=exit_reason,
                hold_duration_seconds=max(0, int((close_ms - open_ms) / 1000)),
            )
            sov.ingest_records([rec], macro_regime_lookup=regime_lookup)
        except ValueError:
            continue

    summary = evaluate_counterfactual_series(
        all_series,
        min_trades_for_gate=min_trades_for_gate,
        distinct_bots_count=len(by_bot_series),
    )
    eq_summary = evaluate_counterfactual_series(
        eq_all_series,
        min_trades_for_gate=min_trades_for_gate,
        distinct_bots_count=len(eq_by_bot_series),
    )
    eq_summary["notional_per_trade_usd"] = str(eq_notional)
    eq_summary["by_bot"] = {
        bot: evaluate_counterfactual_series(series, min_trades_for_gate=min_trades_for_gate)
        for bot, series in sorted(eq_by_bot_series.items())
    }
    dollar_gate = summary["promotion_gate"]["status"]
    eq_gate = eq_summary["promotion_gate"]["status"]
    mirage = (dollar_gate == "PASS_SHADOW_READY_FOR_CANARY") and (eq_gate != "PASS_SHADOW_READY_FOR_CANARY")

    summary["track"] = "WALK_FORWARD_REPLAY"
    summary["exclude_legacy_blowups"] = exclude_legacy_blowups
    summary["quarantined_legacy_blowups"] = quarantined_legacy_blowups
    summary["equal_notional"] = eq_summary
    summary["dollar_sizing_mirage_warning"] = mirage
    summary["by_bot"] = {
        bot: evaluate_counterfactual_series(series, min_trades_for_gate=min_trades_for_gate)
        for bot, series in sorted(by_bot_series.items())
    }
    return summary


def build_shadow_audit_report(
    ledger_db_path: str = "data/unified_trade_ledger.db",
    sleeve1_state_path: Optional[str] = "data/sleeve1_paper_state.json",
    min_trades_for_gate: int = 30,
    exclude_legacy_blowups: bool = True,
    eval_epoch: Optional[str] = None,
    enforce_blind_haircut: bool = False,
) -> Dict[str, Any]:
    """Builds the unified dual-track counterfactual shadow audit report."""
    return {
        "generated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "recorded_forward": audit_recorded_forward(
            ledger_db_path=ledger_db_path,
            sleeve1_state_path=sleeve1_state_path,
            min_trades_for_gate=min_trades_for_gate,
            eval_epoch=eval_epoch,
            enforce_blind_haircut=enforce_blind_haircut,
        ),
        "walk_forward_replay": audit_walk_forward_replay(
            ledger_db_path=ledger_db_path,
            min_trades_for_gate=min_trades_for_gate,
            exclude_legacy_blowups=exclude_legacy_blowups,
        ),
    }
