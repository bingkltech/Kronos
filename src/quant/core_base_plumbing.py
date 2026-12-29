"""Shared Kronos Core Base plumbing helpers for Fleet bots (BOT-02..BOT-10).

Provides unified, Decimal-strict helpers matching the BOT-01 V2 blueprint (commit eda9843):
  1. Darwin Toxicity & Bleeder Shield filtering
  2. FleetSymbolCoordinator atomic lease acquire/release
  3. UnifiedLedgerWriter trade enqueueing (APHA SQLite WAL)
  4. AWSHeadlessExecutioner signed TradeIntent forwarding (PC -> AWS only)
  5. trade_signal_notifier real TP/SL dispatch
  6. Asymmetric post-SL / post-ratchet cooldown calculation
"""

from __future__ import annotations

import datetime
import logging
import os
import threading
from decimal import Decimal
from typing import Any, Dict, Optional, Tuple

logger = logging.getLogger(__name__)

ZERO = Decimal("0")
_LEDGER_LOCK = threading.Lock()
_SHARED_LEDGER_WRITER: Any = None


def _to_dec(val: Any, default: str = "0") -> Decimal:
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val))
    except Exception:
        return Decimal(default)


def is_darwin_slot_blocked(info: Optional[Dict[str, Any]]) -> Tuple[bool, str]:
    """Return (blocked, reason) if a Darwin slot is toxic, bleeder-quarantined, or benched."""
    if not info or not isinstance(info, dict):
        return False, ""
    cell = str(info.get("cell_micro") or info.get("cell") or "").upper()
    tox = str(info.get("toxicity_verdict") or "").upper()
    status = str(info.get("status") or info.get("slot_status") or "").upper()
    bleeder_q = bool(info.get("bleeder_quarantined") or info.get("quarantined"))

    if tox == "HARD_BLOCK":
        return True, "DARWIN_HARD_BLOCK"
    if bleeder_q:
        return True, "DARWIN_BLEEDER_QUARANTINED"
    if cell == "CELL_C_TOXIC_CHOP":
        return True, "DARWIN_CELL_C_TOXIC_CHOP"
    if status == "COOLDOWN_BENCH" or cell == "COOLDOWN_BENCH":
        return True, "DARWIN_COOLDOWN_BENCH"
    return False, ""


def get_symbol_coordinator() -> Any:
    """Return the shared FleetSymbolCoordinator singleton from core_base_blueprint."""
    try:
        from webui.core_base_blueprint import _SHARED_COORDINATOR
        return _SHARED_COORDINATOR
    except Exception:
        return None


def acquire_fleet_lease(mode: str, symbol: str, bot_id: str, side: str) -> Tuple[bool, str]:
    """Acquire an atomic FleetSymbolCoordinator lease. Fails open only if coordinator unavailable."""
    coord = get_symbol_coordinator()
    if coord is None:
        return True, "COORDINATOR_UNAVAILABLE"
    try:
        norm_side = "LONG" if str(side).upper() in ("BUY", "LONG") else "SHORT"
        return coord.acquire(mode, symbol, bot_id, norm_side)
    except Exception as exc:
        logger.debug("%s FleetSymbolCoordinator acquire error on %s: %s", bot_id, symbol, exc)
        return True, f"COORDINATOR_ERROR:{exc}"


def release_fleet_lease(mode: str, symbol: str, bot_id: str) -> None:
    """Release an atomic FleetSymbolCoordinator lease."""
    coord = get_symbol_coordinator()
    if coord is None:
        return
    try:
        coord.release(mode, symbol, bot_id)
    except Exception as exc:
        logger.debug("%s FleetSymbolCoordinator release error on %s: %s", bot_id, symbol, exc)


def compute_asymmetric_cooldown_sec(reason: str, net_pnl_usd: Decimal) -> int:
    """Asymmetric cooldown: 60m post-ratchet, 30m post-loss/SL, 15m post-win."""
    r_up = str(reason or "").upper()
    if "RATCHET" in r_up:
        return 3600
    if net_pnl_usd > ZERO:
        return 900
    return 1800


def emit_unified_ledger_trade(
    *,
    trade_id: str,
    bot_id: str,
    strategy_tag: str,
    symbol: str,
    side: str,
    entry_price: Decimal,
    exit_price: Decimal,
    notional_usd: Decimal,
    fees_paid: Decimal,
    net_pnl: Decimal,
    exit_reason: str,
    entry_ts_ms: int,
    exit_ts_ms: int,
    mode: str = "PAPER",
    slippage_bps: Decimal = Decimal("5.0"),
) -> bool:
    """Enqueue a closed trade into UnifiedLedgerWriter (APHA SQLite WAL)."""
    global _SHARED_LEDGER_WRITER
    try:
        from ledger.writer import UnifiedLedgerWriter
        with _LEDGER_LOCK:
            if _SHARED_LEDGER_WRITER is None:
                _SHARED_LEDGER_WRITER = UnifiedLedgerWriter(start_async_worker=True)
            writer = _SHARED_LEDGER_WRITER
        ep = _to_dec(entry_price)
        xp = _to_dec(exit_price)
        notl = _to_dec(notional_usd)
        qty = (notl / ep) if ep > ZERO else ZERO
        ts_open = datetime.datetime.fromtimestamp(int(entry_ts_ms) / 1000.0, tz=datetime.timezone.utc).isoformat()
        ts_close = datetime.datetime.fromtimestamp(int(exit_ts_ms) / 1000.0, tz=datetime.timezone.utc).isoformat()
        norm_side = "LONG" if str(side).upper() in ("BUY", "LONG") else "SHORT"
        writer.enqueue_trade({
            "trade_id": str(trade_id),
            "timestamp_open": ts_open,
            "timestamp_close": ts_close,
            "bot_id": str(bot_id),
            "mode": str(mode),
            "strategy_tag": str(strategy_tag),
            "symbol": str(symbol),
            "side": norm_side,
            "entry_price": ep,
            "exit_price": xp,
            "position_size": qty,
            "fees_paid": _to_dec(fees_paid),
            "slippage_bps": _to_dec(slippage_bps, "5.0"),
            "net_pnl": _to_dec(net_pnl),
            "exit_reason": str(exit_reason),
        })
        return True
    except Exception as exc:
        logger.debug("%s unified ledger emit skipped: %s", bot_id, exc)
        return False


def emit_aws_executioner_intent(
    *,
    intent_id: str,
    bot_id: str,
    symbol: str,
    side: str,
    entry_price: Decimal,
    stop_loss: Decimal,
    take_profit: Decimal,
    notional_usd: Decimal,
    leverage: int,
    strategy_tag: str,
    created_at_ms: int,
    ttl_ms: int = 60_000,
) -> bool:
    """Forward a signed TradeIntent from PC paper sandbox to AWS Headless Executioner."""
    if os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() == "AWS":
        return False
    try:
        from src.quant.aws_executioner import sign_intent_payload
        from src.quant.aws_telemetry_bridge import aws_bridge
        if not aws_bridge or not aws_bridge.is_connected():
            return False
        norm_side = "LONG" if str(side).upper() in ("BUY", "LONG") else "SHORT"
        payload: Dict[str, Any] = {
            "intent_id": str(intent_id),
            "bot_id": str(bot_id),
            "symbol": str(symbol),
            "side": norm_side,
            "entry_price": str(_to_dec(entry_price)),
            "stop_loss": str(_to_dec(stop_loss)),
            "take_profit": str(_to_dec(take_profit)),
            "notional_usd": str(_to_dec(notional_usd)),
            "leverage": int(leverage),
            "strategy_tag": str(strategy_tag),
            "created_at_ms": int(created_at_ms),
            "expires_at_ms": int(created_at_ms) + int(ttl_ms),
        }
        exec_secret = os.getenv("KRONOS_EXECUTIONER_SECRET", "").strip()
        if exec_secret:
            payload["signature"] = sign_intent_payload(payload, exec_secret)
        aws_bridge.post_remote_json("/api/executioner/intent", payload, timeout=5.0)
        return True
    except Exception as exc:
        logger.debug("%s AWS executioner intent forward skipped: %s", bot_id, exc)
        return False


def emit_trade_signal_alert(
    *,
    bot_name: str,
    symbol: str,
    side: str,
    entry_price: Decimal,
    take_profit: Decimal,
    stop_loss: Decimal,
    probability: float,
    rationale: str,
) -> bool:
    """Dispatch real-time trade signal alert with real TP/SL prices (never entry fallback)."""
    try:
        from src.quant.trade_signal_notifier import trade_signal_notifier
        ep = _to_dec(entry_price)
        tp = _to_dec(take_profit)
        sl = _to_dec(stop_loss)
        if ep <= ZERO or tp <= ZERO or sl <= ZERO:
            return False
        trade_signal_notifier.notify_trade_signal_async(
            bot_name=str(bot_name),
            symbol=str(symbol),
            side=str(side),
            entry_price=ep,
            take_profit=tp,
            stop_loss=sl,
            probability=round(float(probability), 1),
            rationale=str(rationale),
        )
        return True
    except Exception as exc:
        logger.debug("%s trade_signal_notifier skipped: %s", bot_name, exc)
        return False
