"""
src/quant/pc_intent_dispatcher.py — Non-Blocking PC -> AWS Trade Intent Dispatcher.

Signs high-probability trade signals from PC bots with HMAC-SHA256 + unique
`intent_id` + short TTL (`expires_at_ms`) and forwards them to the AWS Headless
Executioner over the existing `AWSTelemetryBridge` encrypted tunnel.

Never blocks a bot's scan loop and fails closed if AWS is unreachable.
"""

from __future__ import annotations

from decimal import Decimal
import logging
import os
import threading
import time
from typing import Any, Optional, Union
import uuid

from src.quant.aws_executioner import sign_intent_payload

logger = logging.getLogger("kronos.pc_intent_dispatcher")


def dispatch_trade_intent_async(
    *,
    bot_id: str,
    symbol: str,
    side: str,
    entry_price: Union[Decimal, float, str],
    take_profit: Union[Decimal, float, str],
    stop_loss: Union[Decimal, float, str],
    probability_pct: Union[Decimal, float, str],
    notional_usd: Union[Decimal, float, str] = Decimal("25.00"),
    ttl_ms: int = 5000,
    max_slippage_bps: int = 25,
) -> Optional[str]:
    """Fires a signed Trade Intent to AWS in a background daemon thread. Returns intent_id."""
    if os.getenv("KRONOS_AWS_INTENT_DISPATCH", "0").strip() != "1":
        return None
    secret = os.getenv("KRONOS_EXECUTIONER_SECRET", "").strip()
    if not secret:
        logger.debug("KRONOS_EXECUTIONER_SECRET not set; skipping AWS intent dispatch.")
        return None

    now_ms = int(time.time() * 1000)
    intent_id = f"{bot_id.upper()}-{symbol.upper()}-{now_ms}-{uuid.uuid4().hex[:8]}"
    payload = {
        "intent_id": intent_id,
        "bot_id": bot_id.upper().strip(),
        "symbol": symbol.upper().strip(),
        "side": side.upper().strip(),
        "entry_price": str(Decimal(str(entry_price))),
        "take_profit": str(Decimal(str(take_profit))),
        "stop_loss": str(Decimal(str(stop_loss))),
        "probability_pct": str(Decimal(str(probability_pct))),
        "notional_usd": str(Decimal(str(notional_usd))),
        "max_slippage_bps": str(max_slippage_bps),
        "created_at_ms": now_ms,
        "expires_at_ms": now_ms + int(ttl_ms),
    }
    payload["signature"] = sign_intent_payload(payload, secret)

    def _send() -> None:
        try:
            from src.quant.aws_telemetry_bridge import AWSTelemetryBridge
            bridge = AWSTelemetryBridge()
            res = bridge.post_remote_json("/api/executioner/intent", payload, timeout=4.0)
            logger.info("[PC->AWS INTENT] %s %s %s -> %s", bot_id, symbol, side, res)
        except Exception as exc:
            logger.debug("[PC->AWS INTENT] Dispatch skipped/failed (%s): %s", intent_id, exc)

    threading.Thread(target=_send, name=f"AWSIntent-{symbol}", daemon=True).start()
    return intent_id
