"""
bots/orderflow_trap/orderflow_fsm.py — Bidirectional Orderflow Absorption FSM for BOT-12.

Implements:
- Mirror-half Trapped Aggressor Absorption:
  - `FAILED_BUYER_SHORT`: Short under >= 2 trapped big buyers at 5m swing low, SL above traps, TP 3.0R.
  - `HVN_ABSORPTION_LONG`: Long above >= 2 trapped big sellers at HVN wall, SL below wall, TP 3.0R.
- Strict single-setup-per-symbol lock, exact `Decimal` sizing, and conservative same-bar SL check.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from decimal import Decimal, ROUND_HALF_UP
from enum import Enum
from typing import Any, Dict, List, Optional, Sequence
import uuid

from bots.orderflow_trap.agg_bubble_detector import (
    Bar5m,
    DoubleFailureSignal,
    Q6,
    TrapMode,
    VolumeBubble,
    ZERO,
    compute_atr,
    detect_double_failure,
    extract_bubbles_from_bars,
    find_key_levels,
    to_dec,
)

Q8 = Decimal("0.00000001")
BPS_DIV = Decimal("10000")


class OrderflowStatus(str, Enum):
    OPEN = "OPEN"
    CLOSED_TP = "CLOSED_TP"
    CLOSED_SL = "CLOSED_SL"


@dataclass
class OrderflowConfig:
    """Configuration for BOT-12 (Double Failed Buyer & HVN Absorption)."""

    risk_pct: Decimal = field(default_factory=lambda: Decimal("0.01"))
    reward_multiple: Decimal = field(default_factory=lambda: Decimal("3.0"))
    min_trap_prints: int = 2
    vol_trap_mult: Decimal = field(default_factory=lambda: Decimal("1.35"))
    sl_atr_buffer: Decimal = field(default_factory=lambda: Decimal("0.35"))
    level_tolerance_atr: Decimal = field(default_factory=lambda: Decimal("1.25"))
    min_sl_pct: Decimal = field(default_factory=lambda: Decimal("0.0035"))
    max_sl_pct: Decimal = field(default_factory=lambda: Decimal("0.05"))
    maker_fee_bps: Decimal = field(default_factory=lambda: Decimal("2"))
    taker_fee_bps: Decimal = field(default_factory=lambda: Decimal("5"))
    slippage_bps: Decimal = field(default_factory=lambda: Decimal("2"))
    max_leverage: Decimal = field(default_factory=lambda: Decimal("5.0"))
    max_notional_usd: Optional[Decimal] = field(default_factory=lambda: Decimal("50000"))

    def __post_init__(self) -> None:
        self.risk_pct = to_dec(self.risk_pct)
        self.reward_multiple = to_dec(self.reward_multiple)
        self.vol_trap_mult = to_dec(self.vol_trap_mult)
        self.sl_atr_buffer = to_dec(self.sl_atr_buffer)
        self.level_tolerance_atr = to_dec(self.level_tolerance_atr)
        self.min_sl_pct = to_dec(self.min_sl_pct)
        self.max_sl_pct = to_dec(self.max_sl_pct)
        self.maker_fee_bps = to_dec(self.maker_fee_bps)
        self.taker_fee_bps = to_dec(self.taker_fee_bps)
        self.slippage_bps = to_dec(self.slippage_bps)
        self.max_leverage = to_dec(self.max_leverage)
        if self.max_notional_usd is not None:
            self.max_notional_usd = to_dec(self.max_notional_usd)


@dataclass
class OrderflowSetup:
    """Single active or completed BOT-12 Orderflow Absorption trade."""

    setup_id: str
    symbol: str
    mode: TrapMode
    entry_price: Decimal
    stop_loss: Decimal
    take_profit: Decimal
    position_size: Decimal
    level: Decimal
    trap_count: int
    opened_at: str
    status: OrderflowStatus = OrderflowStatus.OPEN
    closed_at: Optional[str] = None
    exit_price: Optional[Decimal] = None
    tags: List[str] = field(default_factory=list)


@dataclass
class OrderflowEvent:
    """Structured state transition emitted by OrderflowFSM."""

    event_type: str
    symbol: str
    timestamp: str
    setup_id: Optional[str] = None
    mode: Optional[TrapMode] = None
    details: Dict[str, Any] = field(default_factory=dict)


class OrderflowFSM:
    """Per-symbol deterministic state machine for BOT-12."""

    def __init__(self, symbol: str, config: Optional[OrderflowConfig] = None):
        self.symbol = symbol.upper()
        self.config = config or OrderflowConfig()
        self.active_setup: Optional[OrderflowSetup] = None
        self.completed_setups: List[OrderflowSetup] = []
        self.last_swing_low: Optional[Decimal] = None
        self.last_hvn: Optional[Decimal] = None
        self.last_trap_count: int = 0
        self.last_signal_mode: Optional[TrapMode] = None

    @property
    def has_active_setup(self) -> bool:
        return self.active_setup is not None and self.active_setup.status is OrderflowStatus.OPEN

    def _size_position(self, equity: Decimal, entry: Decimal, sl: Decimal, mult: Decimal) -> Decimal:
        sl_dist = abs(entry - sl)
        if equity <= ZERO or entry <= ZERO or sl_dist <= ZERO or mult <= ZERO:
            return ZERO
        risk_amt = (equity * self.config.risk_pct * mult).quantize(Q6, rounding=ROUND_HALF_UP)
        qty = (risk_amt / sl_dist).quantize(Q8, rounding=ROUND_HALF_UP)
        # Hard leverage & notional cap prevents runaway notional/fee explosions on tight 5m stops
        max_notional = equity * self.config.max_leverage if self.config.max_leverage > ZERO else None
        if self.config.max_notional_usd is not None and self.config.max_notional_usd > ZERO:
            max_notional = (
                min(max_notional, self.config.max_notional_usd)
                if max_notional is not None
                else self.config.max_notional_usd
            )
        if max_notional is not None:
            max_qty = (max_notional / entry).quantize(Q8, rounding=ROUND_HALF_UP)
            if qty > max_qty:
                qty = max_qty
        return qty

    def _manage_open_setup(self, bar: Bar5m) -> List[OrderflowEvent]:
        setup = self.active_setup
        assert setup is not None
        is_short = setup.mode is TrapMode.FAILED_BUYER_SHORT
        sl_hit = bar.high >= setup.stop_loss if is_short else bar.low <= setup.stop_loss
        tp_hit = bar.low <= setup.take_profit if is_short else bar.high >= setup.take_profit

        # Conservative: if both SL and TP touched on same bar, SL fills first
        if sl_hit:
            setup.status = OrderflowStatus.CLOSED_SL
            setup.closed_at = bar.timestamp
            setup.exit_price = setup.stop_loss
            self.completed_setups.append(setup)
            self.active_setup = None
            return [
                OrderflowEvent(
                    "CLOSED_SL",
                    self.symbol,
                    bar.timestamp,
                    setup.setup_id,
                    setup.mode,
                    {"exit_price": str(setup.stop_loss), "tags": list(setup.tags)},
                )
            ]
        if tp_hit:
            setup.status = OrderflowStatus.CLOSED_TP
            setup.closed_at = bar.timestamp
            setup.exit_price = setup.take_profit
            self.completed_setups.append(setup)
            self.active_setup = None
            return [
                OrderflowEvent(
                    "CLOSED_TP",
                    self.symbol,
                    bar.timestamp,
                    setup.setup_id,
                    setup.mode,
                    {"exit_price": str(setup.take_profit), "tags": list(setup.tags)},
                )
            ]
        return []

    def _open_from_signal(
        self,
        sig: DoubleFailureSignal,
        atr: Decimal,
        account_equity: Decimal,
        weight_multiplier: Decimal,
    ) -> List[OrderflowEvent]:
        entry = sig.trigger_price
        buf = max(atr * self.config.sl_atr_buffer, entry * Decimal("0.001"))
        min_sl_dist = entry * self.config.min_sl_pct
        if sig.mode is TrapMode.FAILED_BUYER_SHORT:
            sl = max(sig.trap_extreme + buf, entry + min_sl_dist).quantize(Q6, rounding=ROUND_HALF_UP)
            sl_dist = sl - entry
            tp = (entry - sl_dist * self.config.reward_multiple).quantize(Q6, rounding=ROUND_HALF_UP)
            tag = "ORDERFLOW_FAILED_BUYER_SHORT"
        else:
            sl = min(sig.trap_extreme - buf, entry - min_sl_dist).quantize(Q6, rounding=ROUND_HALF_UP)
            sl_dist = entry - sl
            tp = (entry + sl_dist * self.config.reward_multiple).quantize(Q6, rounding=ROUND_HALF_UP)
            tag = "ORDERFLOW_HVN_ABSORPTION_LONG"

        if sl_dist <= ZERO or entry <= ZERO or (sl_dist / entry) > self.config.max_sl_pct:
            return []

        qty = self._size_position(account_equity, entry, sl, weight_multiplier)
        if qty <= ZERO:
            return []

        setup_id = str(uuid.uuid4())
        self.active_setup = OrderflowSetup(
            setup_id=setup_id,
            symbol=self.symbol,
            mode=sig.mode,
            entry_price=entry,
            stop_loss=sl,
            take_profit=tp,
            position_size=qty,
            level=sig.level,
            trap_count=sig.trap_count,
            opened_at=sig.timestamp,
            tags=[tag, f"TRAPS_{sig.trap_count}X"],
        )
        self.last_trap_count = sig.trap_count
        self.last_signal_mode = sig.mode
        return [
            OrderflowEvent(
                tag,
                self.symbol,
                sig.timestamp,
                setup_id,
                sig.mode,
                {
                    "entry": str(entry),
                    "sl": str(sl),
                    "tp": str(tp),
                    "size": str(qty),
                    "level": str(sig.level),
                    "trap_count": sig.trap_count,
                },
            )
        ]

    def on_bars_window(
        self,
        bars: Sequence[Bar5m],
        account_equity: Decimal,
        bubbles: Optional[Sequence[VolumeBubble]] = None,
        weight_multiplier: Decimal = Decimal("1.0"),
    ) -> List[OrderflowEvent]:
        """Evaluate the latest 5m bar window for OCO management or new Double-Failure entry."""
        if not bars:
            return []
        latest = bars[-1]
        if self.has_active_setup:
            return self._manage_open_setup(latest)

        if len(bars) < 6:
            return []

        atr = compute_atr(bars)
        swing_low, hvn_price = find_key_levels(bars)
        self.last_swing_low = swing_low
        self.last_hvn = hvn_price
        tol = max(atr * self.config.level_tolerance_atr, latest.close * Decimal("0.002"))
        confirm = atr * Decimal("0.15")
        bubs = list(bubbles) if bubbles is not None else extract_bubbles_from_bars(bars[-16:], self.config.vol_trap_mult)

        # 1. Check Video 2 Short (Buyers Fail 2x at 5m Swing Low)
        if swing_low is not None:
            sig_short = detect_double_failure(
                swing_low, bubs, latest.close, TrapMode.FAILED_BUYER_SHORT, tol, self.config.min_trap_prints, confirm
            )
            if sig_short is not None:
                return self._open_from_signal(sig_short, atr, account_equity, weight_multiplier)

        # 2. Check Video 1 Long Mirror (Sellers Absorbed 2x at HVN Support Wall)
        if hvn_price is not None:
            sig_long = detect_double_failure(
                hvn_price, bubs, latest.close, TrapMode.HVN_ABSORPTION_LONG, tol, self.config.min_trap_prints, confirm
            )
            if sig_long is not None:
                return self._open_from_signal(sig_long, atr, account_equity, weight_multiplier)

        return []

    def compute_trade_pnl(self, setup: OrderflowSetup, account_equity: Decimal) -> tuple[Decimal, Decimal, Decimal]:
        """Return realistic `(fees_paid, net_pnl, net_pnl_pct)` in exact Decimal.

        BOT-12 uses market bracket entries (`PLACE_MARKET_BRACKET`), so BOTH entry and
        stop exit pay Binance Futures taker fees + slippage (no fantasy maker discounts).
        """
        assert setup.exit_price is not None
        gross = (
            (setup.entry_price - setup.exit_price) * setup.position_size
            if setup.mode is TrapMode.FAILED_BUYER_SHORT
            else (setup.exit_price - setup.entry_price) * setup.position_size
        )
        entry_notional = setup.entry_price * setup.position_size
        exit_notional = setup.exit_price * setup.position_size
        taker_rate = self.config.taker_fee_bps / BPS_DIV
        exit_fee_rate = (
            self.config.maker_fee_bps / BPS_DIV
            if setup.status is OrderflowStatus.CLOSED_TP
            else taker_rate
        )
        fees = (entry_notional * taker_rate + exit_notional * exit_fee_rate).quantize(Q6, rounding=ROUND_HALF_UP)
        slip_rate = self.config.slippage_bps / BPS_DIV
        slip_sides = Decimal("1") if setup.status is OrderflowStatus.CLOSED_TP else Decimal("2")
        slippage = ((entry_notional + exit_notional) / Decimal("2") * slip_rate * slip_sides).quantize(
            Q6, rounding=ROUND_HALF_UP
        )
        net_pnl = (gross - fees - slippage).quantize(Q6, rounding=ROUND_HALF_UP)
        net_pct = (net_pnl / account_equity).quantize(Q6, rounding=ROUND_HALF_UP) if account_equity > ZERO else ZERO
        return (fees, net_pnl, net_pct)
