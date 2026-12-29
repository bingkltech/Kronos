"""
bots/one_model/one_model_worker.py — Krono Worker Loop for "One Model For Life" (MTF FVG Chain).

Integrates `fvg_detector`, `mtf_chain_fsm`, and `risk_sizer` with:
- Krono SQLite WAL `unified_trade_ledger` (`UnifiedLedgerWriter`) with structured attribution tags.
- APHA policy gating (`AphaPolicyGate`) for regime vetoes and `weight_multiplier` sizing.
- Fail-closed AWS-only live execution guard (AGENTS.md Invariant #8).
"""

from __future__ import annotations

import datetime
from decimal import Decimal
import hashlib
import json
import logging
import os
from typing import Any, Callable, Dict, List, Optional, Sequence
import uuid

import pandas as pd

from bots.kronos_signal_worker import AphaPolicyGate
from bots.one_model.fvg_detector import (
    Bias,
    Candle,
    FairValueGap,
    ZERO,
    compute_atr_series,
    detect_fvgs,
    detect_swings,
    df_to_candles,
    evaluate_1d_macro_regime,
    find_nearest_erl,
    to_decimal,
)
from bots.one_model.mtf_chain_fsm import (
    ActiveSetup,
    ContextState,
    MTFChainFSM,
    SetupStatus,
    StateEvent,
)
from bots.one_model.risk_sizer import RiskSizer, StrategyConfig
from ledger.writer import UnifiedLedgerWriter
from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter
from src.quant.darwin.models import AssetStage, BotSpecies

logger = logging.getLogger("kronos.bots.one_model_worker")
DEFAULT_FALLBACK_ASSETS = (
    "BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
    "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "AAVEUSDT", "RENDERUSDT",
)

ATTRIBUTION_TAGS = frozenset(
    {
        "ENTRY_PATH_A_DAILY",
        "ENTRY_PATH_B_4H_CHAIN",
        "SL_ADJUSTED_DAILY_FVG",
        "CANCELLED_PREFILL_2R",
        "CANCELLED_SL_TOO_WIDE",
        "EXPIRED_HTF_INVALID",
    }
)


class OneModelWorker:
    """
    Standalone Krono strategy worker implementing the MTF FVG Chain ("One Model For Life") bot.
    Compatible with both PAPER and LIVE modes (fail-closed AWS-only for LIVE).
    """

    def __init__(
        self,
        ledger: UnifiedLedgerWriter,
        config: Optional[StrategyConfig] = None,
        policy_gate: Optional[AphaPolicyGate] = None,
        darwin_router: Optional[DarwinFileSnapshotRouter] = None,
        bot_id: str = "one_model_mtf_fvg",
        mode: str = "PAPER",
        account_equity: Decimal = Decimal("10000"),
        live_executor: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
        jsonl_ledger_path: Optional[str] = None,
        emit_cancelled_to_ledger: bool = False,
    ):
        self.mode = mode.upper()
        if self.mode not in ("PAPER", "LIVE"):
            raise ValueError(f"Unsupported mode '{mode}'. Must be PAPER or LIVE.")
        if self.mode == "LIVE":
            instance_tag = os.getenv("KRONOS_INSTANCE_TAG", "PC").upper()
            if instance_tag != "AWS":
                raise PermissionError(
                    f"Fail-closed: LIVE execution forbidden on KRONOS_INSTANCE_TAG={instance_tag} (requires AWS)."
                )

        self.ledger = ledger
        self.config = config or StrategyConfig(strict_video_mode=True)
        self.sizer = RiskSizer(self.config)
        self.policy_gate = policy_gate or AphaPolicyGate()
        self.darwin_router = darwin_router or DarwinFileSnapshotRouter("data/darwin_arena_state.json")
        self.bot_id = bot_id
        self.account_equity = to_decimal(account_equity)
        self.live_executor = live_executor
        self.jsonl_ledger_path = jsonl_ledger_path or os.path.join("data", "unified_trades_ledger.jsonl")
        self.emit_cancelled_to_ledger = bool(emit_cancelled_to_ledger)

        self._fsms: Dict[str, MTFChainFSM] = {}
        self._last_seen_ts: Dict[tuple[str, str], str] = {}
        self._emitted_trade_keys: set[str] = set()
        self._macro_1d_cache: Dict[str, Dict[str, Any]] = {}
        self.event_log: List[StateEvent] = []

    def get_darwin_assets(
        self,
        fallback_symbols: Sequence[str] = DEFAULT_FALLBACK_ASSETS,
        include_fallbacks: bool = False,
    ) -> List[str]:
        """Pull active EXECUTION_RING symbols from Darwin (+ active FSM symbols); merge fallbacks when requested or offline."""
        ordered: List[str] = []
        seen: set[str] = set()

        def _add(sym: str) -> None:
            u = str(sym).upper()
            if u and u not in seen:
                seen.add(u)
                ordered.append(u)

        # 1. Never drop a symbol with an active setup or CONTEXT_ACTIVE
        for sym, fsm in self._fsms.items():
            if fsm.has_active_setup or fsm.context_state is ContextState.CONTEXT_ACTIVE:
                _add(sym)

        # 2. Darwin EXECUTION_RING symbols + (in V2 include_fallbacks mode) all non-chop Darwin perpetuals ranked by opportunity_score
        ring_found = False
        snap = self.darwin_router._load() if self.darwin_router is not None else None
        if snap and isinstance(snap.get("slots"), list):
            for r in snap["slots"]:
                if r.get("symbol") and r.get("stage") == AssetStage.EXECUTION_RING.value:
                    _add(r["symbol"])
                    ring_found = True
            if include_fallbacks:
                non_chop = sorted(
                    [
                        (float(r.get("opportunity_score") or 0.0), str(r["symbol"]).upper())
                        for r in snap["slots"]
                        if r.get("symbol")
                        and str(r.get("symbol")).upper() != "DOGEUSDT"
                        and str(r.get("cell_micro", "")).upper() != "CELL_C_TOXIC_CHOP"
                    ],
                    key=lambda item: item[0],
                    reverse=True,
                )
                for _, sym in non_chop[:12]:
                    _add(sym)

        # 3. Persistent structural liquid perpetuals (when Darwin offline or include_fallbacks=True)
        if not ring_found or include_fallbacks:
            for s in fallback_symbols:
                _add(s)

        return ordered[:16]

    def _macro_1d_allows(self, symbol: str, bias: Bias) -> tuple[bool, str]:
        """Check causal 1D EMA50 trend alignment & ER14 non-chop gate when configured."""
        if not self.config.require_1d_trend_alignment and self.config.min_1d_efficiency_ratio <= ZERO:
            return (True, "Macro 1D gate disabled")
        info = self._macro_1d_cache.get(symbol.upper())
        if not info:
            return (True, "Macro 1D frame not supplied (fail-open)")
        er14 = to_decimal(info.get("er14", ZERO))
        if self.config.min_1d_efficiency_ratio > ZERO and er14 < self.config.min_1d_efficiency_ratio:
            return (False, f"1D ER14 {er14:.3f} < {self.config.min_1d_efficiency_ratio:.2f} (chop veto)")
        if self.config.require_1d_trend_alignment:
            tb = str(info.get("trend_bias", "NEUTRAL")).upper()
            if bias is Bias.BULLISH and tb != "BULLISH":
                return (False, f"1D trend {tb} opposes BULLISH setup")
            if bias is Bias.BEARISH and tb != "BEARISH":
                return (False, f"1D trend {tb} opposes BEARISH setup")
        return (True, "1D EMA50 + ER14 aligned")

    def _darwin_habitat_ok(self, symbol: str, proposed_side: Optional[str] = None) -> bool:
        """Check Darwin habitat gate (fails open when Darwin snapshot is offline/advisory)."""
        if self.darwin_router is None:
            return True
        decision = self.darwin_router.evaluate_habitat(symbol, BotSpecies.MACRO_STORM, proposed_side=proposed_side)
        return bool(decision.approved)

    def get_fsm(self, symbol: str) -> MTFChainFSM:
        """Return or initialize the per-symbol MTFChainFSM."""
        sym = symbol.upper()
        if sym not in self._fsms:
            self._fsms[sym] = MTFChainFSM(sym, self.config, self.sizer)
        return self._fsms[sym]

    def save_fsm_state(self, path: str) -> None:
        """Atomically persist all per-symbol FSM states and account equity to disk."""
        try:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            payload = {
                "bot_id": self.bot_id,
                "account_equity": str(self.account_equity),
                "saved_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "fsms": {sym: fsm.to_dict() for sym, fsm in self._fsms.items()},
            }
            tmp = f"{path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            for attempt in range(4):
                try:
                    os.replace(tmp, path)
                    return
                except PermissionError:
                    if attempt < 3:
                        import time as _t
                        _t.sleep(0.05 * (attempt + 1))
                    else:
                        with open(path, "w", encoding="utf-8") as f:
                            json.dump(payload, f, indent=2)
                        try:
                            os.remove(tmp)
                        except OSError:
                            pass
        except Exception as exc:
            logger.debug("OneModel FSM state save notice: %s", exc)

    def load_fsm_state(self, path: str) -> int:
        """Restore persisted per-symbol FSM states & paper equity. Returns count loaded."""
        if not path or not os.path.exists(path):
            return 0
        try:
            with open(path, "r", encoding="utf-8") as f:
                raw = json.load(f) or {}
            if raw.get("account_equity") is not None:
                self.account_equity = to_decimal(raw["account_equity"], "10000")
            loaded = 0
            for sym, fdict in (raw.get("fsms") or {}).items():
                fsm = self.get_fsm(sym)
                fsm.load_from_dict(fdict)
                loaded += 1
            return loaded
        except Exception as exc:
            logger.debug("OneModel FSM state load notice: %s", exc)
            return 0

    def flatten_all_paper(self, price_lookup: Optional[Dict[str, Decimal]] = None) -> int:
        """Flatten all PENDING/OPEN paper setups cleanly (strictly PAPER mode)."""
        if self.mode != "PAPER":
            raise PermissionError("flatten_all_paper is strictly restricted to PAPER mode.")
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        closed_n = 0
        for sym, fsm in self._fsms.items():
            setup = fsm.active_setup
            if setup is None:
                continue
            if setup.status is SetupStatus.PENDING:
                ev = fsm._cancel_pending("CANCELLED_MANUAL_FLATTEN", now_iso, "Manual paper flatten")
                self._record_events(fsm, [ev], regime="MANUAL")
                closed_n += 1
            elif setup.status is SetupStatus.OPEN:
                px = (price_lookup or {}).get(sym) or setup.plan.entry_price
                fsm._finish_setup(setup, SetupStatus.CLOSED_SL, now_iso, to_decimal(px))
                self._emit_closed_trade(setup, "MANUAL_FLATTEN", regime="MANUAL")
                closed_n += 1
        return closed_n

    def _apha_check(self, symbol: str, strategy_tag: str, regime: str) -> tuple[bool, Decimal, str]:
        allowed, weight_mult, _, reason = self.policy_gate.evaluate(
            bot_id=self.bot_id,
            strategy_tag=strategy_tag,
            regime=regime,
            symbol=symbol,
        )
        return (allowed, weight_mult, reason)

    def _record_events(
        self,
        fsm: MTFChainFSM,
        events: Sequence[StateEvent],
        regime: str = "TRENDING",
    ) -> List[StateEvent]:
        """Log state transitions, emit ledger rows for closed/cancelled setups, and dispatch live hooks."""
        for ev in events:
            self.event_log.append(ev)

            if ev.event_type in ("ENTRY_PATH_A_DAILY", "ENTRY_PATH_B_4H_CHAIN") and fsm.active_setup is not None:
                from src.quant.core_base_plumbing import (
                    acquire_fleet_lease,
                    emit_aws_executioner_intent,
                    is_darwin_slot_blocked,
                )
                now_ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
                acquire_fleet_lease(self.mode, fsm.symbol, "BOT-11", fsm.active_setup.bias.side)
                if getattr(self, "experience_recorder", None) is not None:
                    try:
                        self.experience_recorder.capture_entry_state(
                            trade_key=fsm.active_setup.setup_id or f"BOT11_{fsm.symbol}_{now_ms}",
                            bot_id="ONE_MODEL",
                            symbol=fsm.symbol,
                            side=fsm.active_setup.bias.side,
                            entry_ts_ms=now_ms,
                        )
                    except Exception:
                        pass
                emit_aws_executioner_intent(
                    intent_id=fsm.active_setup.setup_id or f"BOT11_{fsm.symbol}_{now_ms}",
                    bot_id="BOT-11",
                    symbol=fsm.symbol,
                    side=fsm.active_setup.bias.side,
                    entry_price=fsm.active_setup.plan.entry_price,
                    stop_loss=fsm.active_setup.plan.stop_loss,
                    take_profit=fsm.active_setup.plan.take_profit,
                    notional_usd=(fsm.active_setup.plan.entry_price * fsm.active_setup.plan.position_size).quantize(Decimal("0.01")),
                    leverage=3,
                    strategy_tag=str(ev.event_type),
                    created_at_ms=now_ms,
                )
                try:
                    from src.quant.trade_signal_notifier import trade_signal_notifier
                    trade_signal_notifier.notify_trade_signal_async(
                        bot_name="BOT-11",
                        symbol=fsm.symbol,
                        side=fsm.active_setup.bias.side,
                        entry_price=fsm.active_setup.plan.entry_price,
                        take_profit=fsm.active_setup.plan.take_profit,
                        stop_loss=fsm.active_setup.plan.stop_loss,
                        probability=Decimal("80"),
                        rationale=f"BOT-11 One-Model V2 all 6 MTF FVG gates satisfied ({ev.event_type}) - Live trade opportunity",
                    )
                except Exception:
                    pass
                if self.mode == "LIVE" and self.live_executor is not None:
                    self.live_executor(
                        {
                            "action": "PLACE_LIMIT",
                            "symbol": fsm.symbol,
                            "side": fsm.active_setup.bias.side,
                            "entry_price": str(fsm.active_setup.plan.entry_price),
                            "stop_loss": str(fsm.active_setup.plan.stop_loss),
                            "take_profit": str(fsm.active_setup.plan.take_profit),
                            "position_size": str(fsm.active_setup.plan.position_size),
                            "setup_id": fsm.active_setup.setup_id,
                            "tag": ev.event_type,
                        }
                    )

            elif ev.event_type in ("CLOSED_TP", "CLOSED_SL") and fsm.completed_setups:
                setup = fsm.completed_setups[-1]
                if setup.setup_id == ev.setup_id:
                    self._emit_closed_trade(setup, ev.event_type, regime)

            elif ev.event_type in (
                "CANCELLED_PREFILL_2R",
                "CANCELLED_SL_TOO_WIDE",
                "EXPIRED_HTF_INVALID",
                "CANCELLED_ENTRY_FVG_INVALID",
                "CANCELLED_PENDING_EXPIRY",
            ) and fsm.completed_setups:
                setup = fsm.completed_setups[-1]
                if setup.setup_id == ev.setup_id and self.emit_cancelled_to_ledger:
                    self._emit_cancelled_setup(setup, ev.event_type, regime)

        return list(events)

    def _emit_closed_trade(self, setup: ActiveSetup, exit_event: str, regime: str) -> str:
        """Write a closed trade outcome to `unified_trade_ledger` with full attribution tags."""
        assert setup.exit_price is not None
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        ts_open = setup.filled_at or setup.created_at or now_iso
        ts_close = setup.closed_at or now_iso
        dedup_key = f"{self.bot_id}|{setup.symbol}|{setup.entry_path}|{setup.bias.side}|{ts_open}|{ts_close}"
        if dedup_key in self._emitted_trade_keys:
            return setup.setup_id or ""
        self._emitted_trade_keys.add(dedup_key)
        det_trade_id = "OM-" + hashlib.sha256(dedup_key.encode("utf-8")).hexdigest()[:20]

        is_stop_exit = exit_event == "CLOSED_SL"
        fees, net_pnl, net_pnl_pct = self.sizer.compute_trade_pnl(
            entry_price=setup.plan.entry_price,
            exit_price=setup.exit_price,
            position_size=setup.plan.position_size,
            bias=setup.bias,
            account_equity=self.account_equity,
            is_stop_exit=is_stop_exit,
        )
        slip_usd = (
            (setup.exit_price * setup.plan.position_size * (self.config.slippage_bps / Decimal("10000"))).quantize(
                Decimal("0.000001")
            )
            if is_stop_exit
            else ZERO
        )
        # Deduct real holding-period Binance 8h perpetual funding drag in strict Decimal
        funding_usd = ZERO
        try:
            from src.quant.execution_realism import compute_funding_drag_usd
            dt_open = datetime.datetime.fromisoformat(str(ts_open).replace("Z", "+00:00"))
            dt_close = datetime.datetime.fromisoformat(str(ts_close).replace("Z", "+00:00"))
            hrs_held = Decimal(str(round(max(0.0, (dt_close - dt_open).total_seconds() / 3600.0), 4)))
            if hrs_held >= Decimal("0.25"):
                notional_est = setup.plan.entry_price * setup.plan.position_size
                funding_usd = compute_funding_drag_usd(notional_est, setup.bias.side, hrs_held, setup.symbol)
                if funding_usd != ZERO:
                    prev_eq = self.account_equity
                    net_pnl = (net_pnl - funding_usd).quantize(Decimal("0.000001"))
                    if prev_eq > ZERO:
                        net_pnl_pct = (net_pnl / prev_eq).quantize(Decimal("0.000001"))
        except Exception:
            funding_usd = ZERO
        self.account_equity = max(ZERO, (self.account_equity + net_pnl).quantize(Decimal("0.000001")))
        # Advisory / shadow consultation of 24/7 AlphaSovereignLearner (zero execution impact)
        alpha_shadow_mult = "1.0000"
        alpha_shadow_verdict = "UNAVAILABLE"
        try:
            from src.quant.alpha.sovereign_learner import AlphaSovereignLearner, compute_btc_macro_regime
            _entry_hr: Optional[int] = None
            try:
                _entry_hr = datetime.datetime.fromisoformat(str(ts_open).replace("Z", "+00:00")).hour
            except Exception:
                _entry_hr = None
            _sov = AlphaSovereignLearner()
            _alloc = _sov.recommend_risk_multiplier(
                self.bot_id,
                setup.entry_path,
                setup.symbol,
                setup.bias.side,
                utc_hour=_entry_hr,
                macro_regime=compute_btc_macro_regime(),
            )
            alpha_shadow_mult = str(_alloc.get("multiplier", "1.0000"))
            alpha_shadow_verdict = str(_alloc.get("verdict", "NEUTRAL"))
        except Exception:
            pass

        trade_rec = {
            "trade_id": det_trade_id,
            "timestamp_open": ts_open,
            "timestamp_close": ts_close,
            "bot_id": self.bot_id,
            "mode": self.mode,
            "strategy_tag": setup.entry_path,
            "symbol": setup.symbol,
            "side": setup.bias.side,
            "entry_price": str(setup.plan.entry_price),
            "exit_price": str(setup.exit_price),
            "position_size": str(setup.plan.position_size),
            "fees_paid": str(fees),
            "slippage_bps": str(self.config.slippage_bps if is_stop_exit else ZERO),
            "net_pnl": str(net_pnl),
            "net_pnl_pct": str(net_pnl_pct),
            "exit_reason": exit_event,
            "market_regime_snapshot": {
                "regime": regime,
                "htf_fvg_id": setup.htf_fvg.fvg_id,
                "entry_fvg_id": setup.entry_fvg.fvg_id,
                "attribution_tags": list(setup.tags),
                "strict_video_mode": self.config.strict_video_mode,
                "erl_price": str(setup.erl_price) if setup.erl_price is not None else None,
                "slippage_usd": str(slip_usd),
                "funding_usd": str(funding_usd),
                "realism_version": "v3_slip_funding_dedup",
                "alpha_eval_epoch": "v2",
                "alpha_shadow_multiplier": alpha_shadow_mult,
                "alpha_shadow_verdict": alpha_shadow_verdict,
            },
        }
        trade_id = self.ledger.enqueue_trade(trade_rec)
        from src.quant.core_base_plumbing import release_fleet_lease
        release_fleet_lease(self.mode, setup.symbol, "BOT-11")
        if getattr(self, "experience_recorder", None) is not None:
            try:
                from src.quant.alpha.schemas import TradeProvenance
                now_ms = int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000)
                notional_est = max(Decimal("1"), setup.plan.entry_price * setup.plan.position_size)
                self.experience_recorder.seal_closed_trade(
                    trade_key=det_trade_id,
                    bot_id="ONE_MODEL",
                    symbol=setup.symbol,
                    side=setup.bias.side,
                    provenance=TradeProvenance.REALISTIC_PAPER,
                    strategy_archetype=str(setup.entry_path),
                    entry_price=setup.plan.entry_price,
                    exit_price=setup.exit_price,
                    stop_loss=setup.plan.stop_loss,
                    take_profit=setup.plan.take_profit,
                    notional_usd=notional_est,
                    expected_slippage_pct=Decimal("0.0005"),
                    realized_slippage_pct=Decimal("0.0005"),
                    fee_pct=(fees / notional_est) if notional_est > ZERO else Decimal("0.0004"),
                    net_return_pct=net_pnl_pct,
                    entry_ts_ms=now_ms - 60_000,
                    exit_ts_ms=now_ms,
                )
            except Exception:
                pass
        self._mirror_to_paper_table_jsonl(setup, trade_rec, fees, net_pnl, net_pnl_pct, slip_usd)
        return trade_id

    def _mirror_to_paper_table_jsonl(
        self,
        setup: ActiveSetup,
        trade_rec: Dict[str, Any],
        fees: Decimal,
        net_pnl: Decimal,
        net_pnl_pct: Decimal,
        slippage_usd: Decimal = ZERO,
    ) -> None:
        """Mirror closed trade to `data/unified_trades_ledger.jsonl` for the main app Paper Trade Table."""
        if not self.jsonl_ledger_path:
            return
        try:
            os.makedirs(os.path.dirname(os.path.abspath(self.jsonl_ledger_path)), exist_ok=True)
            notional = (setup.plan.entry_price * setup.plan.position_size).quantize(Decimal("0.0001"))
            outcome = "WIN" if net_pnl > ZERO else ("LOSS" if net_pnl < ZERO else "EVEN")
            record = {
                "trade_id": trade_rec["trade_id"],
                "bot_id": "ONE_MODEL",
                "bot_label": "BOT-11 ONE-MODEL",
                "execution_mode": self.mode,
                "provenance": "LIVE" if self.mode == "LIVE" else "REALISTIC_PAPER",
                "symbol": setup.symbol,
                "side": "BUY" if setup.bias.side == "LONG" else "SELL",
                "direction": setup.bias.side,
                "entry_price": str(setup.plan.entry_price),
                "exit_price": str(setup.exit_price),
                "quantity": str(setup.plan.position_size),
                "notional_usd": str(notional),
                "fee_usd": str(fees),
                "slippage_usd": str(slippage_usd),
                "gross_pnl_usd": str((net_pnl + fees + slippage_usd).quantize(Decimal("0.000001"))),
                "realized_pnl_usd": str(net_pnl),
                "return_pct": str((net_pnl_pct * Decimal("100")).quantize(Decimal("0.0001"))),
                "outcome": outcome,
                "exit_reason": trade_rec["exit_reason"],
                "entry_time": trade_rec["timestamp_open"],
                "close_time": trade_rec["timestamp_close"],
                "timestamp_ms": int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000),
                "strategy_archetype": setup.entry_path,
                "meta": {"attribution_tags": list(setup.tags)},
            }
            with open(self.jsonl_ledger_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record) + "\n")
        except Exception as exc:
            logger.debug("JSONL paper table mirror skipped: %s", exc)

    def _emit_cancelled_setup(self, setup: ActiveSetup, cancel_code: str, regime: str) -> str:
        """Emit a BREAKEVEN/0-PnL telemetry record for cancelled setups so APHA tracks cancellations."""
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        rec = {
            "trade_id": setup.setup_id or str(uuid.uuid4()),
            "timestamp_open": setup.created_at or now_iso,
            "timestamp_close": setup.closed_at or now_iso,
            "bot_id": self.bot_id,
            "mode": self.mode,
            "strategy_tag": cancel_code,
            "symbol": setup.symbol,
            "side": setup.bias.side,
            "entry_price": str(setup.plan.entry_price),
            "exit_price": str(setup.plan.entry_price),
            "position_size": "0",
            "fees_paid": "0",
            "slippage_bps": "0",
            "net_pnl": "0",
            "net_pnl_pct": "0",
            "exit_reason": cancel_code,
            "market_regime_snapshot": {
                "regime": regime,
                "entry_path": setup.entry_path,
                "attribution_tags": list(setup.tags),
                "cancel_reason": setup.cancel_reason or cancel_code,
                "strict_video_mode": self.config.strict_video_mode,
            },
        }
        return self.ledger.enqueue_trade(rec)

    def step_htf(
        self,
        symbol: str,
        candle: Candle,
        candidate_htf_fvg: Optional[FairValueGap] = None,
        erl_price: Optional[Decimal] = None,
        regime: str = "TRENDING",
    ) -> List[StateEvent]:
        """Advance the symbol FSM on a new HTF bar."""
        fsm = self.get_fsm(symbol)
        events = fsm.on_htf_bar(candle, candidate_htf_fvg=candidate_htf_fvg, erl_price=erl_price)
        return self._record_events(fsm, events, regime=regime)

    def step_mtf(
        self,
        symbol: str,
        candle: Candle,
        new_mtf_fvg: Optional[FairValueGap] = None,
        regime: str = "TRENDING",
        sl_buffer_override: Optional[Decimal] = None,
    ) -> List[StateEvent]:
        """Advance the symbol FSM on a new MTF bar (APHA, 1D Macro & Darwin gated for Path A)."""
        fsm = self.get_fsm(symbol)
        if not fsm.has_active_setup:
            apha_tag = "ENTRY_PATH_A_DAILY" if self.config.strict_video_mode else "V2_SWING_PATH_A"
            allowed, weight_mult, reason = self._apha_check(symbol, apha_tag, regime)
            if not allowed:
                logger.info("APHA vetoed Path A on %s: %s", symbol, reason)
                return []
            if new_mtf_fvg is not None:
                ok_1d, r_1d = self._macro_1d_allows(symbol, new_mtf_fvg.bias)
                if not ok_1d:
                    logger.debug("1D Macro vetoed Path A on %s: %s", symbol, r_1d)
                    new_mtf_fvg = None
            if new_mtf_fvg is not None and not self._darwin_habitat_ok(symbol, new_mtf_fvg.bias.side):
                logger.info("Darwin habitat vetoed Path A on %s", symbol)
                return []
        else:
            # Active pending setup (e.g. Path B undergoing 1D SL adjustment): preserve its own unit sizing
            weight_mult = Decimal("1.0")
        events = fsm.on_mtf_bar(
            candle,
            new_mtf_fvg=new_mtf_fvg,
            account_equity=self.account_equity,
            weight_multiplier=weight_mult,
            sl_buffer_override=sl_buffer_override,
        )
        return self._record_events(fsm, events, regime=regime)

    def step_ltf(
        self,
        symbol: str,
        candle: Candle,
        new_ltf_fvg: Optional[FairValueGap] = None,
        regime: str = "TRENDING",
        sl_buffer_override: Optional[Decimal] = None,
    ) -> List[StateEvent]:
        """Advance the symbol FSM on a new LTF bar (APHA, 1D Macro & Darwin gated for Path B)."""
        fsm = self.get_fsm(symbol)
        if not fsm.has_active_setup:
            apha_tag = "ENTRY_PATH_B_4H_CHAIN" if self.config.strict_video_mode else "V2_SWING_PATH_B"
            allowed, weight_mult, reason = self._apha_check(symbol, apha_tag, regime)
            if not allowed:
                logger.info("APHA vetoed Path B on %s: %s", symbol, reason)
                return []
            if new_ltf_fvg is not None and fsm.displacement_broken:
                ok_1d, r_1d = self._macro_1d_allows(symbol, new_ltf_fvg.bias)
                if not ok_1d:
                    logger.debug("1D Macro vetoed Path B on %s: %s", symbol, r_1d)
                    new_ltf_fvg = None
            if new_ltf_fvg is not None and not self._darwin_habitat_ok(symbol, new_ltf_fvg.bias.side):
                logger.info("Darwin habitat vetoed Path B on %s", symbol)
                return []
        else:
            weight_mult = Decimal("1.0")
        events = fsm.on_ltf_bar(
            candle,
            new_ltf_fvg=new_ltf_fvg,
            account_equity=self.account_equity,
            weight_multiplier=weight_mult,
            sl_buffer_override=sl_buffer_override,
        )
        return self._record_events(fsm, events, regime=regime)

    def replay_frames(
        self,
        symbol: str,
        htf_df: pd.DataFrame,
        mtf_df: pd.DataFrame,
        ltf_df: pd.DataFrame,
        regime: str = "TRENDING",
        macro_1d_df: Optional[pd.DataFrame] = None,
    ) -> List[StateEvent]:
        """
        Zero-lookahead chronological batch runner across HTF/MTF/LTF DataFrames.
        Interleaves bars strictly by `(timestamp, priority)` so future HTF/MTF bars
        never leak ahead of LTF execution.
        """
        sym = symbol.upper()
        if macro_1d_df is not None and len(macro_1d_df) > 0:
            self._macro_1d_cache[sym] = evaluate_1d_macro_regime(macro_1d_df)

        htf_fvgs = detect_fvgs(htf_df, self.config.htf)
        htf_swings = detect_swings(htf_df, left=2, right=2)
        mtf_fvgs = {f.formed_index: f for f in detect_fvgs(mtf_df, self.config.mtf)}
        ltf_fvgs = {f.formed_index: f for f in detect_fvgs(ltf_df, self.config.ltf)}
        mtf_atrs = compute_atr_series(mtf_df, period=14) if self.config.sl_atr_buffer_mult > ZERO else []
        ltf_atrs = compute_atr_series(ltf_df, period=14) if self.config.sl_atr_buffer_mult > ZERO else []

        timeline: List[tuple[str, int, str, Candle]] = []
        for c in df_to_candles(htf_df):
            timeline.append((c.timestamp, 0, "HTF", c))
        for c in df_to_candles(mtf_df):
            timeline.append((c.timestamp, 1, "MTF", c))
        for c in df_to_candles(ltf_df):
            timeline.append((c.timestamp, 2, "LTF", c))
        timeline.sort(key=lambda item: (item[0], item[1]))

        age_cap = self.config.max_htf_fvg_age_bars
        all_events: List[StateEvent] = []
        for _, _, tf_kind, c in timeline:
            ts_key = (sym, tf_kind)
            last_ts = self._last_seen_ts.get(ts_key)
            if last_ts is not None and c.timestamp <= last_ts:
                continue
            self._last_seen_ts[ts_key] = c.timestamp
            if tf_kind == "HTF":
                cand_fvg = next(
                    (
                        f
                        for f in reversed(htf_fvgs)
                        if f.formed_index < c.index
                        and (age_cap <= 0 or (c.index - f.formed_index) <= age_cap)
                        and f.is_mitigated_by(c)
                    ),
                    None,
                )
                past_swings = [s for s in htf_swings if s.index + 2 <= c.index]
                erl = find_nearest_erl(past_swings, cand_fvg.bias, c.close) if cand_fvg else None
                all_events.extend(self.step_htf(sym, c, cand_fvg, erl, regime=regime))
            elif tf_kind == "MTF":
                buf = (
                    (mtf_atrs[c.index] * self.config.sl_atr_buffer_mult).quantize(Decimal("0.000001"))
                    if mtf_atrs and c.index < len(mtf_atrs)
                    else None
                )
                all_events.extend(self.step_mtf(sym, c, mtf_fvgs.get(c.index), regime=regime, sl_buffer_override=buf))
            else:
                buf = (
                    (ltf_atrs[c.index] * self.config.sl_atr_buffer_mult).quantize(Decimal("0.000001"))
                    if ltf_atrs and c.index < len(ltf_atrs)
                    else None
                )
                all_events.extend(self.step_ltf(sym, c, ltf_fvgs.get(c.index), regime=regime, sl_buffer_override=buf))
        return all_events
