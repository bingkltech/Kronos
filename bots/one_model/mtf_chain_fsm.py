"""
bots/one_model/mtf_chain_fsm.py — Deterministic HTF -> MTF/LTF State Machine for "One Model For Life".

Implements:
- Step 1: HTF FVG mitigation (`CONTEXT_ACTIVE`) & opposing ERL draw tracking.
- Step 2: OR-logic Entry Qualification:
  - Path A (`ENTRY_PATH_A_DAILY`): Direct MTF (1D) FVG entry.
  - Path B (`ENTRY_PATH_B_4H_CHAIN`): 3-stage LTF (4H) FVG Chain (`STAGE_1_ANCHOR_LEG` ->
    `STAGE_2_MITIGATION` -> `STAGE_3_CHAIN_CONFIRMED`) with `latest_anchor_fvg` updates.
- Step 3: Single-setup lock per symbol, Dynamic Pre-Fill Daily FVG SL adjustment
  (`SL_ADJUSTED_DAILY_FVG`), pre-fill 2R / HTF / FVG / expiry cancellation, and OCO SL/TP.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from decimal import Decimal, ROUND_HALF_UP
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence
import uuid

from bots.one_model.fvg_detector import Bias, Candle, FairValueGap, SwingPoint, ZERO, find_nearest_erl, to_decimal
from bots.one_model.risk_sizer import RiskPlan, RiskSizer, StrategyConfig


class ContextState(str, Enum):
    IDLE = "IDLE"
    CONTEXT_ACTIVE = "CONTEXT_ACTIVE"

class ChainStage(str, Enum):
    NONE = "NONE"
    STAGE_1_ANCHOR_LEG = "STAGE_1_ANCHOR_LEG"
    STAGE_2_MITIGATION = "STAGE_2_MITIGATION"
    STAGE_3_CHAIN_CONFIRMED = "STAGE_3_CHAIN_CONFIRMED"

class SetupStatus(str, Enum):
    PENDING = "PENDING"
    OPEN = "OPEN"
    CLOSED_TP = "CLOSED_TP"
    CLOSED_SL = "CLOSED_SL"
    CANCELLED = "CANCELLED"

@dataclass
class StateEvent:
    """Structured event emitted by MTFChainFSM on every transition."""
    event_type: str
    symbol: str
    timestamp: str
    setup_id: Optional[str] = None
    bias: Optional[Bias] = None
    details: Dict[str, Any] = field(default_factory=dict)

@dataclass
class ActiveSetup:
    """Single active (PENDING or OPEN) setup for a symbol."""
    setup_id: str
    symbol: str
    bias: Bias
    entry_path: str  # ENTRY_PATH_A_DAILY or ENTRY_PATH_B_4H_CHAIN
    entry_fvg: FairValueGap
    htf_fvg: FairValueGap
    plan: RiskPlan
    created_at: str
    erl_price: Optional[Decimal] = None
    status: SetupStatus = SetupStatus.PENDING
    filled_at: Optional[str] = None
    closed_at: Optional[str] = None
    exit_price: Optional[Decimal] = None
    pending_bars: int = 0
    tags: List[str] = field(default_factory=list)
    cancel_reason: Optional[str] = None
    initial_sl_distance: Optional[Decimal] = None
    breakeven_locked: bool = False


class MTFChainFSM:
    """Per-symbol deterministic state machine for the MTF FVG Chain strategy."""

    def __init__(self, symbol: str, config: StrategyConfig, sizer: Optional[RiskSizer] = None):
        self.symbol = symbol.upper()
        self.config = config
        self.sizer = sizer or RiskSizer(config)
        self.context_state: ContextState = ContextState.IDLE
        self.htf_fvg: Optional[FairValueGap] = None
        self.bias: Optional[Bias] = None
        self.erl_price: Optional[Decimal] = None
        self.chain_stage: ChainStage = ChainStage.NONE
        self.latest_anchor_fvg: Optional[FairValueGap] = None
        self.micro_swing: Optional[Decimal] = None
        self.mitigation_extreme: Optional[Decimal] = None
        self.displacement_broken: bool = False
        self.active_setup: Optional[ActiveSetup] = None
        self.completed_setups: List[ActiveSetup] = []

    @property
    def has_active_setup(self) -> bool:
        return self.active_setup is not None and self.active_setup.status in (SetupStatus.PENDING, SetupStatus.OPEN)

    def _emit(
        self,
        event_type: str,
        timestamp: str,
        setup_id: Optional[str] = None,
        bias: Optional[Bias] = None,
        **details: Any,
    ) -> StateEvent:
        return StateEvent(event_type, self.symbol, timestamp, setup_id, bias or self.bias, details)

    def _reset_chain(self) -> None:
        self.chain_stage = ChainStage.NONE
        self.latest_anchor_fvg = None
        self.micro_swing = None
        self.mitigation_extreme = None
        self.displacement_broken = False

    def _finish_setup(self, setup: ActiveSetup, status: SetupStatus, timestamp: str, exit_price: Optional[Decimal] = None) -> None:
        setup.status = status
        setup.closed_at = timestamp
        setup.exit_price = exit_price
        self.completed_setups.append(setup)
        self.active_setup = None
        self._reset_chain()

    def _cancel_pending(self, reason_code: str, timestamp: str, detail: str = "") -> StateEvent:
        setup = self.active_setup
        assert setup is not None
        setup.cancel_reason = reason_code
        if reason_code not in setup.tags:
            setup.tags.append(reason_code)
        self._finish_setup(setup, SetupStatus.CANCELLED, timestamp)
        return self._emit(reason_code, timestamp, setup.setup_id, setup.bias, reason=detail or reason_code, tags=list(setup.tags))

    def _sl_with_buffer(self, raw_sl: Decimal, bias: Bias, sl_buffer_override: Optional[Decimal] = None) -> Decimal:
        buf = self.config.sl_buffer if sl_buffer_override is None else sl_buffer_override
        return raw_sl - buf if bias is Bias.BULLISH else raw_sl + buf

    def _place_pending_setup(
        self,
        entry_path: str,
        entry_fvg: FairValueGap,
        raw_sl: Decimal,
        timestamp: str,
        account_equity: Decimal,
        weight_multiplier: Decimal,
        sl_buffer_override: Optional[Decimal] = None,
    ) -> StateEvent:
        assert self.bias is not None and self.htf_fvg is not None
        entry_price = entry_fvg.near_edge
        stop_loss = self._sl_with_buffer(raw_sl, self.bias, sl_buffer_override=sl_buffer_override)
        plan, guard = self.sizer.build_plan(
            account_equity, entry_price, stop_loss, self.bias, self.erl_price, weight_multiplier
        )
        setup_id = str(uuid.uuid4())
        if not guard.passed:
            return self._emit(guard.code, timestamp, setup_id, self.bias, entry_path=entry_path, reason=guard.reason)

        self.active_setup = ActiveSetup(
            setup_id=setup_id,
            symbol=self.symbol,
            bias=self.bias,
            entry_path=entry_path,
            entry_fvg=entry_fvg,
            htf_fvg=self.htf_fvg,
            plan=plan,
            created_at=timestamp,
            erl_price=self.erl_price,
            status=SetupStatus.PENDING,
            tags=[entry_path],
            initial_sl_distance=plan.sl_distance,
        )
        return self._emit(
            entry_path,
            timestamp,
            setup_id,
            self.bias,
            entry=str(plan.entry_price),
            sl=str(plan.stop_loss),
            tp=str(plan.take_profit),
            size=str(plan.position_size),
            fvg_id=entry_fvg.fvg_id,
        )

    def on_htf_bar(
        self,
        candle: Candle,
        candidate_htf_fvg: Optional[FairValueGap] = None,
        erl_price: Optional[Decimal] = None,
    ) -> List[StateEvent]:
        """Process an HTF (1M) bar for context activation or invalidation."""
        events: List[StateEvent] = []
        if self.context_state is ContextState.CONTEXT_ACTIVE and self.htf_fvg is not None:
            if self.htf_fvg.is_invalidated_by(candle):
                if self.active_setup is not None and self.active_setup.status is SetupStatus.PENDING:
                    events.append(
                        self._cancel_pending(
                            "EXPIRED_HTF_INVALID",
                            candle.timestamp,
                            f"HTF FVG {self.htf_fvg.fvg_id} invalidated by close {candle.close}",
                        )
                    )
                self.context_state = ContextState.IDLE
                self.htf_fvg = None
                self.bias = None
                self.erl_price = None
                self._reset_chain()
                return events

        if self.context_state is ContextState.IDLE and candidate_htf_fvg is not None:
            if candidate_htf_fvg.is_mitigated_by(candle):
                self.context_state = ContextState.CONTEXT_ACTIVE
                self.htf_fvg = candidate_htf_fvg
                self.bias = candidate_htf_fvg.bias
                self.erl_price = erl_price
                self._reset_chain()
                events.append(
                    self._emit(
                        "CONTEXT_ACTIVE",
                        candle.timestamp,
                        bias=self.bias,
                        htf_fvg_id=candidate_htf_fvg.fvg_id,
                        erl_price=str(erl_price) if erl_price is not None else None,
                    )
                )
        return events

    def bootstrap_htf_context(
        self,
        htf_candles: Sequence[Candle],
        htf_fvgs: Sequence[FairValueGap],
        htf_swings: Sequence[SwingPoint],
        max_age_bars: Optional[int] = None,
    ) -> bool:
        """
        Bootstrap `CONTEXT_ACTIVE` from already-closed HTF history without emitting fake trades.
        Solves the 30-day / 7-day startup deadlock when onboarding a symbol or restarting the daemon.
        """
        if self.context_state is ContextState.CONTEXT_ACTIVE or not htf_candles or not htf_fvgs:
            return False
        age_cap = self.config.max_htf_fvg_age_bars if max_age_bars is None else max_age_bars
        last_idx = htf_candles[-1].index
        # Walk recent closed HTF candles to find the latest mitigated, still-uninvalidated HTF FVG
        lookback = htf_candles[max(0, len(htf_candles) - 8) :]
        for f in reversed(htf_fvgs):
            if (last_idx - f.formed_index) > age_cap:
                continue
            # Check if invalidated by any closed bar after formation
            post_bars = [c for c in htf_candles if c.index > f.formed_index]
            if any(f.is_invalidated_by(c) for c in post_bars):
                continue
            # Check if mitigated by any recent closed bar after formation
            mitigated = any(f.is_mitigated_by(c) for c in lookback if c.index > f.formed_index)
            if mitigated:
                self.context_state = ContextState.CONTEXT_ACTIVE
                self.htf_fvg = f
                self.bias = f.bias
                confirmed_swings = [s for s in htf_swings if s.index + 2 <= last_idx]
                self.erl_price = find_nearest_erl(confirmed_swings, f.bias, htf_candles[-1].close)
                self._reset_chain()
                return True
        return False

    def on_mtf_bar(
        self,
        candle: Candle,
        new_mtf_fvg: Optional[FairValueGap],
        account_equity: Decimal,
        weight_multiplier: Decimal = Decimal("1.0"),
        sl_buffer_override: Optional[Decimal] = None,
    ) -> List[StateEvent]:
        """Process an MTF (1D) bar: Dynamic Pre-Fill Daily SL adjustment (Path B) or Path A direct entry."""
        events: List[StateEvent] = []
        if self.context_state is not ContextState.CONTEXT_ACTIVE or self.bias is None:
            return events
        if new_mtf_fvg is None or new_mtf_fvg.bias is not self.bias:
            return events

        # Dynamic Pre-Fill Daily Breakout Gap Adjustment (Path B Only)
        if (
            self.active_setup is not None
            and self.active_setup.status is SetupStatus.PENDING
            and self.active_setup.entry_path == "ENTRY_PATH_B_4H_CHAIN"
        ):
            entry = self.active_setup.plan.entry_price
            qualifies = (
                (self.bias is Bias.BULLISH and new_mtf_fvg.bottom < entry)
                or (self.bias is Bias.BEARISH and new_mtf_fvg.top > entry)
            )
            if qualifies:
                new_sl = self._sl_with_buffer(new_mtf_fvg.far_edge, self.bias, sl_buffer_override=sl_buffer_override)
                new_plan, guard = self.sizer.build_plan(
                    account_equity, entry, new_sl, self.bias, self.erl_price, weight_multiplier
                )
                if not guard.passed:
                    events.append(self._cancel_pending(guard.code, candle.timestamp, guard.reason))
                    return events
                old_sl = self.active_setup.plan.stop_loss
                self.active_setup.plan = new_plan
                self.active_setup.initial_sl_distance = new_plan.sl_distance
                if "SL_ADJUSTED_DAILY_FVG" not in self.active_setup.tags:
                    self.active_setup.tags.append("SL_ADJUSTED_DAILY_FVG")
                events.append(
                    self._emit(
                        "SL_ADJUSTED_DAILY_FVG",
                        candle.timestamp,
                        self.active_setup.setup_id,
                        self.bias,
                        old_sl=str(old_sl),
                        new_sl=str(new_plan.stop_loss),
                        new_tp=str(new_plan.take_profit),
                        new_size=str(new_plan.position_size),
                        mtf_fvg_id=new_mtf_fvg.fvg_id,
                    )
                )
            return events

        # Path A (HTF -> MTF Direct): strictly gated by single-setup lock & allow_path_a
        if not self.has_active_setup and self.config.allow_path_a:
            events.append(
                self._place_pending_setup(
                    "ENTRY_PATH_A_DAILY", new_mtf_fvg, new_mtf_fvg.far_edge,
                    candle.timestamp, account_equity, weight_multiplier,
                    sl_buffer_override=sl_buffer_override,
                )
            )
        return events

    def _manage_active_setup_on_ltf(self, candle: Candle) -> List[StateEvent]:
        """Manage pending fills, pre-fill cancellations, and post-fill OCO SL/TP."""
        setup = self.active_setup
        assert setup is not None
        plan = setup.plan

        if setup.status is SetupStatus.PENDING:
            tp_hit = candle.high >= plan.take_profit if setup.bias is Bias.BULLISH else candle.low <= plan.take_profit
            entry_touched = candle.low <= plan.entry_price if setup.bias is Bias.BULLISH else candle.high >= plan.entry_price
            if tp_hit and not entry_touched:
                return [self._cancel_pending("CANCELLED_PREFILL_2R", candle.timestamp, f"Reached 2R TP {plan.take_profit} pre-fill")]
            if setup.entry_fvg.is_invalidated_by(candle) and not entry_touched:
                return [self._cancel_pending("CANCELLED_ENTRY_FVG_INVALID", candle.timestamp, "Entry FVG invalidated pre-fill")]
            setup.pending_bars += 1
            if self.config.enable_pending_expiry and setup.pending_bars > self.config.max_pending_bars:
                return [self._cancel_pending("CANCELLED_PENDING_EXPIRY", candle.timestamp, f"Exceeded {self.config.max_pending_bars} bars")]
            if entry_touched:
                setup.status = SetupStatus.OPEN
                setup.filled_at = candle.timestamp
                ev_list = [self._emit("ORDER_FILLED", candle.timestamp, setup.setup_id, setup.bias, entry=str(plan.entry_price), size=str(plan.position_size))]
                sl_hit = candle.low <= plan.stop_loss if setup.bias is Bias.BULLISH else candle.high >= plan.stop_loss
                if sl_hit:
                    self._finish_setup(setup, SetupStatus.CLOSED_SL, candle.timestamp, plan.stop_loss)
                    ev_list.append(self._emit("CLOSED_SL", candle.timestamp, setup.setup_id, setup.bias, exit_price=str(plan.stop_loss), tags=list(setup.tags)))
                return ev_list
            return []

        if setup.status is SetupStatus.OPEN:
            sl_hit = candle.low <= plan.stop_loss if setup.bias is Bias.BULLISH else candle.high >= plan.stop_loss
            tp_hit = candle.high >= plan.take_profit if setup.bias is Bias.BULLISH else candle.low <= plan.take_profit
            if sl_hit:
                self._finish_setup(setup, SetupStatus.CLOSED_SL, candle.timestamp, plan.stop_loss)
                return [self._emit("CLOSED_SL", candle.timestamp, setup.setup_id, setup.bias, exit_price=str(plan.stop_loss), tags=list(setup.tags))]
            if tp_hit:
                self._finish_setup(setup, SetupStatus.CLOSED_TP, candle.timestamp, plan.take_profit)
                return [self._emit("CLOSED_TP", candle.timestamp, setup.setup_id, setup.bias, exit_price=str(plan.take_profit), tags=list(setup.tags))]
            # Causal Breakeven Lock AFTER intrabar SL/TP resolution (applies only to subsequent bars)
            if self.config.breakeven_trigger_r > ZERO and not setup.breakeven_locked:
                base_sl_dist = setup.initial_sl_distance or plan.sl_distance
                reached = (
                    (candle.close - plan.entry_price) >= base_sl_dist * self.config.breakeven_trigger_r
                    if setup.bias is Bias.BULLISH
                    else (plan.entry_price - candle.close) >= base_sl_dist * self.config.breakeven_trigger_r
                )
                if reached:
                    pad = plan.entry_price * self.config.breakeven_pad_pct
                    new_sl = (
                        (plan.entry_price + pad) if setup.bias is Bias.BULLISH else (plan.entry_price - pad)
                    ).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
                    setup.plan = replace(plan, stop_loss=new_sl)
                    setup.breakeven_locked = True
                    if "SL_LOCKED_BREAKEVEN" not in setup.tags:
                        setup.tags.append("SL_LOCKED_BREAKEVEN")
                    return [self._emit("SL_LOCKED_BREAKEVEN", candle.timestamp, setup.setup_id, setup.bias, new_sl=str(new_sl))]
        return []

    def on_ltf_bar(
        self,
        candle: Candle,
        new_ltf_fvg: Optional[FairValueGap],
        account_equity: Decimal,
        weight_multiplier: Decimal = Decimal("1.0"),
        sl_buffer_override: Optional[Decimal] = None,
    ) -> List[StateEvent]:
        """Process an LTF (4H) bar for active setup management or Path B 3-stage chain."""
        if self.has_active_setup:
            return self._manage_active_setup_on_ltf(candle)

        if self.context_state is not ContextState.CONTEXT_ACTIVE or self.bias is None:
            return []

        # Stage 1: Anchor leg tracking (DO NOT TRADE first leg or consecutive unmitigated FVGs)
        if self.chain_stage in (ChainStage.NONE, ChainStage.STAGE_1_ANCHOR_LEG):
            if self.bias is Bias.BULLISH:
                self.micro_swing = candle.high if self.micro_swing is None else max(self.micro_swing, candle.high)
            else:
                self.micro_swing = candle.low if self.micro_swing is None else min(self.micro_swing, candle.low)

            if new_ltf_fvg is not None and new_ltf_fvg.bias is self.bias:
                self.latest_anchor_fvg = new_ltf_fvg
                self.chain_stage = ChainStage.STAGE_1_ANCHOR_LEG
                return [self._emit("ANCHOR_FVG_SKIPPED", candle.timestamp, bias=self.bias, anchor_fvg_id=new_ltf_fvg.fvg_id)]

            if self.chain_stage is ChainStage.STAGE_1_ANCHOR_LEG and self.latest_anchor_fvg is not None:
                if self.latest_anchor_fvg.is_invalidated_by(candle):
                    self._reset_chain()
                elif self.latest_anchor_fvg.is_mitigated_by(candle):
                    self.chain_stage = ChainStage.STAGE_2_MITIGATION
                    self.mitigation_extreme = candle.low if self.bias is Bias.BULLISH else candle.high
                    self.displacement_broken = False
                    return [
                        self._emit(
                            "ANCHOR_MITIGATED",
                            candle.timestamp,
                            bias=self.bias,
                            anchor_fvg_id=self.latest_anchor_fvg.fvg_id,
                            mitigation_extreme=str(self.mitigation_extreme),
                        )
                    ]
            return []

        # Stage 2 -> Stage 3: Mitigation -> Displacement breaking micro-swing -> New LTF FVG
        if self.chain_stage is ChainStage.STAGE_2_MITIGATION and self.latest_anchor_fvg is not None:
            if self.latest_anchor_fvg.is_invalidated_by(candle):
                self._reset_chain()
                return []

            assert self.mitigation_extreme is not None
            if self.bias is Bias.BULLISH:
                self.mitigation_extreme = min(self.mitigation_extreme, candle.low)
                if self.micro_swing is not None and candle.high > self.micro_swing:
                    self.displacement_broken = True
            else:
                self.mitigation_extreme = max(self.mitigation_extreme, candle.high)
                if self.micro_swing is not None and candle.low < self.micro_swing:
                    self.displacement_broken = True

            if self.displacement_broken and self.config.allow_path_b and new_ltf_fvg is not None and new_ltf_fvg.bias is self.bias:
                self.chain_stage = ChainStage.STAGE_3_CHAIN_CONFIRMED
                raw_sl = (
                    min(new_ltf_fvg.far_edge, self.mitigation_extreme)
                    if self.bias is Bias.BULLISH
                    else max(new_ltf_fvg.far_edge, self.mitigation_extreme)
                )
                return [
                    self._place_pending_setup(
                        "ENTRY_PATH_B_4H_CHAIN",
                        new_ltf_fvg,
                        raw_sl,
                        candle.timestamp,
                        account_equity,
                        weight_multiplier,
                        sl_buffer_override=sl_buffer_override,
                    )
                ]
        return []

    @staticmethod
    def _fvg_to_dict(f: Optional[FairValueGap]) -> Optional[Dict[str, Any]]:
        if f is None:
            return None
        return {
            "fvg_id": f.fvg_id,
            "timeframe": f.timeframe,
            "bias": f.bias.value,
            "formed_index": f.formed_index,
            "timestamp": f.timestamp,
            "bottom": str(f.bottom),
            "top": str(f.top),
        }

    @staticmethod
    def _fvg_from_dict(d: Optional[Dict[str, Any]]) -> Optional[FairValueGap]:
        if not d:
            return None
        return FairValueGap(
            fvg_id=str(d["fvg_id"]),
            timeframe=str(d["timeframe"]),
            bias=Bias(str(d["bias"])),
            formed_index=int(d["formed_index"]),
            timestamp=str(d["timestamp"]),
            bottom=to_decimal(d["bottom"]),
            top=to_decimal(d["top"]),
        )

    def to_dict(self) -> Dict[str, Any]:
        """Serialize FSM state with exact string-Decimal fidelity for restart persistence."""
        setup_d = None
        if self.active_setup is not None:
            s = self.active_setup
            p = s.plan
            setup_d = {
                "setup_id": s.setup_id,
                "symbol": s.symbol,
                "bias": s.bias.value,
                "entry_path": s.entry_path,
                "entry_fvg": self._fvg_to_dict(s.entry_fvg),
                "htf_fvg": self._fvg_to_dict(s.htf_fvg),
                "plan": {
                    "entry_price": str(p.entry_price),
                    "stop_loss": str(p.stop_loss),
                    "take_profit": str(p.take_profit),
                    "position_size": str(p.position_size),
                    "risk_amount": str(p.risk_amount),
                    "sl_distance": str(p.sl_distance),
                    "sl_pct": str(p.sl_pct),
                    "reward_multiple": str(p.reward_multiple),
                    "erl_overshoot_ratio": str(p.erl_overshoot_ratio) if p.erl_overshoot_ratio is not None else None,
                },
                "created_at": s.created_at,
                "erl_price": str(s.erl_price) if s.erl_price is not None else None,
                "status": s.status.value,
                "filled_at": s.filled_at,
                "closed_at": s.closed_at,
                "exit_price": str(s.exit_price) if s.exit_price is not None else None,
                "pending_bars": s.pending_bars,
                "tags": list(s.tags),
                "cancel_reason": s.cancel_reason,
                "initial_sl_distance": str(s.initial_sl_distance) if s.initial_sl_distance is not None else None,
                "breakeven_locked": bool(s.breakeven_locked),
            }
        return {
            "symbol": self.symbol,
            "context_state": self.context_state.value,
            "htf_fvg": self._fvg_to_dict(self.htf_fvg),
            "bias": self.bias.value if self.bias else None,
            "erl_price": str(self.erl_price) if self.erl_price is not None else None,
            "chain_stage": self.chain_stage.value,
            "latest_anchor_fvg": self._fvg_to_dict(self.latest_anchor_fvg),
            "micro_swing": str(self.micro_swing) if self.micro_swing is not None else None,
            "mitigation_extreme": str(self.mitigation_extreme) if self.mitigation_extreme is not None else None,
            "displacement_broken": bool(self.displacement_broken),
            "active_setup": setup_d,
        }

    def load_from_dict(self, data: Dict[str, Any]) -> None:
        """Restore FSM state from a serialized dictionary."""
        if not data:
            return
        self.context_state = ContextState(str(data.get("context_state", "IDLE")))
        self.htf_fvg = self._fvg_from_dict(data.get("htf_fvg"))
        self.bias = Bias(str(data["bias"])) if data.get("bias") else None
        self.erl_price = to_decimal(data["erl_price"]) if data.get("erl_price") is not None else None
        self.chain_stage = ChainStage(str(data.get("chain_stage", "NONE")))
        self.latest_anchor_fvg = self._fvg_from_dict(data.get("latest_anchor_fvg"))
        self.micro_swing = to_decimal(data["micro_swing"]) if data.get("micro_swing") is not None else None
        self.mitigation_extreme = (
            to_decimal(data["mitigation_extreme"]) if data.get("mitigation_extreme") is not None else None
        )
        self.displacement_broken = bool(data.get("displacement_broken", False))
        sd = data.get("active_setup")
        if sd and sd.get("entry_fvg") and sd.get("htf_fvg") and sd.get("plan"):
            pd_ = sd["plan"]
            plan = RiskPlan(
                entry_price=to_decimal(pd_["entry_price"]),
                stop_loss=to_decimal(pd_["stop_loss"]),
                take_profit=to_decimal(pd_["take_profit"]),
                position_size=to_decimal(pd_["position_size"]),
                risk_amount=to_decimal(pd_["risk_amount"]),
                sl_distance=to_decimal(pd_["sl_distance"]),
                sl_pct=to_decimal(pd_["sl_pct"]),
                reward_multiple=to_decimal(pd_["reward_multiple"]),
                erl_overshoot_ratio=to_decimal(pd_["erl_overshoot_ratio"]) if pd_.get("erl_overshoot_ratio") is not None else None,
            )
            ef = self._fvg_from_dict(sd["entry_fvg"])
            hf = self._fvg_from_dict(sd["htf_fvg"])
            assert ef is not None and hf is not None
            self.active_setup = ActiveSetup(
                setup_id=str(sd["setup_id"]),
                symbol=str(sd["symbol"]),
                bias=Bias(str(sd["bias"])),
                entry_path=str(sd["entry_path"]),
                entry_fvg=ef,
                htf_fvg=hf,
                plan=plan,
                created_at=str(sd["created_at"]),
                erl_price=to_decimal(sd["erl_price"]) if sd.get("erl_price") is not None else None,
                status=SetupStatus(str(sd.get("status", "PENDING"))),
                filled_at=sd.get("filled_at"),
                closed_at=sd.get("closed_at"),
                exit_price=to_decimal(sd["exit_price"]) if sd.get("exit_price") is not None else None,
                pending_bars=int(sd.get("pending_bars", 0)),
                tags=list(sd.get("tags") or []),
                cancel_reason=sd.get("cancel_reason"),
                initial_sl_distance=to_decimal(sd["initial_sl_distance"]) if sd.get("initial_sl_distance") is not None else plan.sl_distance,
                breakeven_locked=bool(sd.get("breakeven_locked", False)),
            )
        else:
            self.active_setup = None
