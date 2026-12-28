"""
src/quant/aws_executioner.py — Kronos Headless AWS Executioner (v1.0)
=====================================================================
Ultra-lean, autonomous execution engine for AWS EC2 (`KRONOS_INSTANCE_TAG=AWS`).
Replaces heavy Neon/UI/ML workloads on AWS with a single, crash-proof Referee &
Executioner that receives signed Trade Intents from the PC Bot Fleet.

Core Institutional Safeguards:
1. Fail-Closed AWS Guard: Refuses live order placement unless KRONOS_INSTANCE_TAG == 'AWS'.
2. HMAC-SHA256 Authentication: Rejects unsigned or tampered intents.
3. Strict Idempotency: Deduplicates `intent_id` so network retries never double-order.
4. Freshness & Slippage Gate: Rejects expired intents (`expires_at_ms`) or price drift
   exceeding `max_slippage_bps` against live Binance mark price.
5. Per-Bot Promotion Gate: Every bot defaults to `SHADOW` (audit-only) until explicitly
   promoted to `MICRO` or `LIVE` in `data/aws_executioner_policy.json`.
6. Per-Symbol Execution Lease: Prevents two bots from colliding on the same symbol in
   Binance One-Way Mode; auto-reconciles against exchange positions.
7. Zero Float Financial Math: All prices, sizes, and slippage checks use `Decimal`.
"""

from __future__ import annotations

from collections import OrderedDict
from dataclasses import dataclass
from decimal import Decimal
import hashlib
import hmac
import json
import logging
import os
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

logger = logging.getLogger("kronos.aws_executioner")

WORKSPACE_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
POLICY_PATH = os.path.join(WORKSPACE_ROOT, "data", "aws_executioner_policy.json")
AUDIT_LOG_PATH = os.path.join(WORKSPACE_ROOT, "data", "aws_executioner_audit.jsonl")

DEFAULT_POLICY: Dict[str, Any] = {
    "enabled": True,
    "default_tier": "SHADOW",          # SHADOW | MICRO | LIVE
    "micro_notional_usd": "25.00",
    "max_daily_loss_usd": "25.00",
    "max_concurrent_positions": 3,
    "default_max_slippage_bps": "25",
    "reversal_cooldown_sec": 300,
    "min_rr_ratio": "1.0",
    "max_sl_pct": "10.0",
    "margin_type": "ISOLATED",
    "leverage": 8,
    "session_expires_at_ms": 0,        # 0 = no expiry; >0 = hard UTC ms cutoff
    "bot_tiers": {
        "BOT-01": "SHADOW",
        "BOT-02": "SHADOW",
        "BOT-04": "SHADOW",
        "BOT-08": "SHADOW",
        "BOT-09": "SHADOW",
        "BOT-10": "SHADOW",
        "BOT-11": "SHADOW",
    },
}


def _d(val: Any, default: Decimal = Decimal("0")) -> Decimal:
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val))
    except Exception:
        return default


def sign_intent_payload(payload: Dict[str, Any], secret: str) -> str:
    """Deterministic HMAC-SHA256 signature over canonical JSON (excluding 'signature')."""
    clean = {k: v for k, v in payload.items() if k != "signature"}
    canonical = json.dumps(clean, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hmac.new(secret.encode("utf-8"), canonical, hashlib.sha256).hexdigest()


def verify_intent_signature(payload: Dict[str, Any], secret: str) -> bool:
    sig = str(payload.get("signature") or "").strip()
    if not sig or not secret:
        return False
    expected = sign_intent_payload(payload, secret)
    return hmac.compare_digest(sig, expected)


@dataclass
class ExecutionResult:
    accepted: bool
    status: str          # EXECUTED | SHADOW_LOGGED | REJECTED
    reason: str
    intent_id: str
    bot_id: str
    symbol: str
    tier: str = "SHADOW"
    order_id: Optional[str] = None

    def to_dict(self) -> Dict[str, Any]:
        return {
            "accepted": self.accepted,
            "status": self.status,
            "reason": self.reason,
            "intent_id": self.intent_id,
            "bot_id": self.bot_id,
            "symbol": self.symbol,
            "tier": self.tier,
            "order_id": self.order_id,
        }


class AWSHeadlessExecutioner:
    """Autonomous Headless Executioner & Risk Referee for AWS EC2."""

    def __init__(
        self,
        *,
        secret: Optional[str] = None,
        policy_path: str = POLICY_PATH,
        audit_path: str = AUDIT_LOG_PATH,
        price_fetcher: Optional[Callable[[str], Optional[Decimal]]] = None,
        live_order_fn: Optional[Callable[[Dict[str, Any]], Tuple[bool, str, Optional[str]]]] = None,
        max_idempotency_keys: int = 2000,
    ):
        self.secret = (secret if secret is not None else os.getenv("KRONOS_EXECUTIONER_SECRET", "")).strip()
        self.policy_path = policy_path
        self.audit_path = audit_path
        self.price_fetcher = price_fetcher
        self.live_order_fn = live_order_fn
        self._max_idem = max(100, int(max_idempotency_keys))

        self._lock = threading.Lock()
        self._seen_intents: "OrderedDict[str, ExecutionResult]" = OrderedDict()
        self._symbol_leases: Dict[str, Dict[str, Any]] = {}  # symbol -> {bot_id, side, intent_id, opened_ms}
        self._recent_closes: Dict[str, Dict[str, Any]] = {}  # symbol -> {side, closed_ms} (anti-whipsaw/reverse)
        self._daily_realized_pnl = Decimal("0")
        self.policy = self._load_policy()

    def _load_policy(self) -> Dict[str, Any]:
        merged = dict(DEFAULT_POLICY)
        merged["bot_tiers"] = dict(DEFAULT_POLICY["bot_tiers"])
        if os.path.exists(self.policy_path):
            try:
                with open(self.policy_path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                if isinstance(raw, dict):
                    bt = raw.get("bot_tiers")
                    merged.update({k: v for k, v in raw.items() if k != "bot_tiers"})
                    if isinstance(bt, dict):
                        merged["bot_tiers"].update(bt)
            except Exception as exc:
                logger.warning("Failed loading executioner policy: %s", exc)
        return merged

    def _audit(self, event: Dict[str, Any]) -> None:
        try:
            os.makedirs(os.path.dirname(self.audit_path), exist_ok=True)
            with open(self.audit_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event) + "\n")
        except Exception as exc:
            logger.debug("Executioner audit write skipped: %s", exc)

    def release_lease(self, symbol: str, bot_id: Optional[str] = None, now_ms: Optional[int] = None) -> bool:
        sym = symbol.upper().strip()
        ts = int(now_ms if now_ms is not None else time.time() * 1000)
        with self._lock:
            cur = self._symbol_leases.get(sym)
            if not cur:
                return False
            if bot_id and cur.get("bot_id") != bot_id.upper().strip():
                return False
            self._symbol_leases.pop(sym, None)
            self._recent_closes[sym] = {"side": cur.get("side", ""), "closed_ms": ts}
            return True

    def sync_exchange_positions(
        self,
        live_positions: Dict[str, Dict[str, Any]],
        now_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        """
        Reconciles AWS leases with real Binance open positions (disconnect/reconnect sync).
        - Any live exchange position not in local leases is adopted & locked (prevents double/cannibal trades).
        - Any local lease no longer open on the exchange is released cleanly (TP/SL hit while disconnected).
        """
        ts = int(now_ms if now_ms is not None else time.time() * 1000)
        norm_live = {k.upper().strip(): v for k, v in (live_positions or {}).items()}
        adopted: List[str] = []
        released: List[str] = []
        with self._lock:
            for sym in list(self._symbol_leases.keys()):
                if sym not in norm_live:
                    cur = self._symbol_leases.pop(sym)
                    self._recent_closes[sym] = {"side": cur.get("side", ""), "closed_ms": ts}
                    released.append(sym)
            for sym, pos in norm_live.items():
                if sym not in self._symbol_leases:
                    self._symbol_leases[sym] = {
                        "bot_id": str(pos.get("bot_id") or "EXCHANGE_SYNCED").upper(),
                        "side": str(pos.get("side") or "UNKNOWN").upper(),
                        "intent_id": "EXCHANGE_SYNC",
                        "opened_ms": ts,
                    }
                    adopted.append(sym)
        return {"adopted": adopted, "released": released, "active_count": len(self._symbol_leases)}

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "instance_tag": os.getenv("KRONOS_INSTANCE_TAG", "PC").upper(),
                "enabled": bool(self.policy.get("enabled", True)),
                "active_leases": dict(self._symbol_leases),
                "seen_intents_count": len(self._seen_intents),
                "daily_realized_pnl": str(self._daily_realized_pnl),
                "bot_tiers": dict(self.policy.get("bot_tiers", {})),
            }

    def process_intent(self, payload: Dict[str, Any], now_ms: Optional[int] = None) -> ExecutionResult:
        now = int(now_ms if now_ms is not None else time.time() * 1000)
        intent_id = str(payload.get("intent_id") or "").strip()
        bot_id = str(payload.get("bot_id") or "UNKNOWN").upper().strip()
        symbol = str(payload.get("symbol") or "").upper().strip()
        side = str(payload.get("side") or "").upper().strip()

        def _reject(reason: str, tier: str = "SHADOW") -> ExecutionResult:
            res = ExecutionResult(False, "REJECTED", reason, intent_id, bot_id, symbol, tier=tier)
            self._audit({"ts_ms": now, **res.to_dict()})
            return res

        if not intent_id or not symbol or side not in ("BUY", "SELL", "LONG", "SHORT"):
            return _reject("INVALID_PAYLOAD_FIELDS")

        # 1. HMAC Signature Gate
        if not verify_intent_signature(payload, self.secret):
            return _reject("INVALID_OR_MISSING_SIGNATURE")

        # 2. Idempotency Gate (prevent duplicate orders on network retry)
        with self._lock:
            if intent_id in self._seen_intents:
                return _reject("DUPLICATE_INTENT_ID")

        # 3. Freshness / TTL Gate
        expires_at_ms = int(payload.get("expires_at_ms") or 0)
        if expires_at_ms <= 0 or now > expires_at_ms:
            return _reject("INTENT_EXPIRED")

        # 4. Kill-Switch & Daily Drawdown Gate
        if not bool(self.policy.get("enabled", True)):
            return _reject("EXECUTIONER_DISABLED")
        max_loss = _d(self.policy.get("max_daily_loss_usd", "50.00"))
        if self._daily_realized_pnl <= -abs(max_loss):
            return _reject("DAILY_DRAWDOWN_KILLSWITCH")

        # 5. Price, Common-Sense Bracket Geometry & Slippage Gate
        entry_px = _d(payload.get("entry_price"))
        tp_px = _d(payload.get("take_profit"))
        sl_px = _d(payload.get("stop_loss"))
        if entry_px <= Decimal("0") or tp_px <= Decimal("0") or sl_px <= Decimal("0"):
            return _reject("INVALID_BRACKET_PRICES")

        is_long = side in ("BUY", "LONG")
        if is_long and not (sl_px < entry_px < tp_px):
            return _reject("INVERTED_BRACKET_LONG")
        if (not is_long) and not (tp_px < entry_px < sl_px):
            return _reject("INVERTED_BRACKET_SHORT")

        sl_dist = abs(entry_px - sl_px)
        tp_dist = abs(tp_px - entry_px)
        sl_pct = (sl_dist / entry_px) * Decimal("100")
        rr_ratio = tp_dist / sl_dist if sl_dist > Decimal("0") else Decimal("0")
        max_sl_pct = _d(self.policy.get("max_sl_pct", "10.0"))
        min_rr = _d(self.policy.get("min_rr_ratio", "1.0"))
        if sl_pct > max_sl_pct:
            return _reject(f"SL_TOO_WIDE:{sl_pct.quantize(Decimal('0.01'))}%>{max_sl_pct}%")
        if rr_ratio < min_rr:
            return _reject(f"RR_TOO_LOW:{rr_ratio.quantize(Decimal('0.01'))}<{min_rr}")

        max_slip_bps = _d(payload.get("max_slippage_bps") or self.policy.get("default_max_slippage_bps", "25"))
        if self.price_fetcher is not None:
            live_px = self.price_fetcher(symbol)
            if live_px is None or live_px <= Decimal("0"):
                return _reject("LIVE_PRICE_UNAVAILABLE")
            slip_bps = (abs(live_px - entry_px) / entry_px) * Decimal("10000")
            if slip_bps > max_slip_bps:
                return _reject(f"SLIPPAGE_EXCEEDED:{slip_bps.quantize(Decimal('0.1'))}bps>{max_slip_bps}bps")

        # 6. Promotion Tier Lookup
        bot_tiers = self.policy.get("bot_tiers") or {}
        tier = str(bot_tiers.get(bot_id, self.policy.get("default_tier", "SHADOW"))).upper()

        # 7. Per-Symbol Execution Lease (No Double / Cannibal / Opposite-Reverse Trades)
        norm_dir = "LONG" if is_long else "SHORT"
        rev_cool_ms = int(self.policy.get("reversal_cooldown_sec", 300)) * 1000
        with self._lock:
            if symbol in self._symbol_leases:
                cur = self._symbol_leases[symbol]
                holder = cur.get("bot_id")
                cur_dir = cur.get("side", "")
                if cur_dir and cur_dir != norm_dir:
                    return _reject(f"CANNIBAL_REVERSE_BLOCKED:{holder}_HOLDS_{cur_dir}", tier=tier)
                return _reject(f"SYMBOL_LEASED_BY:{holder}", tier=tier)

            recent = self._recent_closes.get(symbol)
            if recent and rev_cool_ms > 0:
                elapsed_ms = now - int(recent.get("closed_ms", 0))
                if elapsed_ms < rev_cool_ms and recent.get("side") and recent.get("side") != norm_dir:
                    return _reject(f"REVERSAL_COOLDOWN_ACTIVE:{int((rev_cool_ms - elapsed_ms) / 1000)}s", tier=tier)

            max_conc = int(self.policy.get("max_concurrent_positions", 3))
            if len(self._symbol_leases) >= max_conc:
                return _reject(f"MAX_CONCURRENT_POSITIONS:{max_conc}", tier=tier)

            # Record idempotency key (bounded LRU)
            if len(self._seen_intents) >= self._max_idem:
                self._seen_intents.popitem(last=False)

            if tier == "SHADOW":
                res = ExecutionResult(True, "SHADOW_LOGGED", "SHADOW_MODE_AUDIT_ONLY", intent_id, bot_id, symbol, tier=tier)
                self._seen_intents[intent_id] = res
                self._audit({"ts_ms": now, **res.to_dict(), "entry": str(entry_px), "tp": str(tp_px), "sl": str(sl_px)})
                return res

            # 4b. Hard Session Expiry Gate (e.g., 48-hour live/micro test window)
            sess_exp = int(self.policy.get("session_expires_at_ms") or 0)
            if sess_exp > 0 and now > sess_exp and tier in ("MICRO", "LIVE"):
                return _reject("SESSION_WINDOW_EXPIRED", tier=tier)

            # 8. Fail-Closed AWS Live Execution Guard (AGENTS.md Rule #8)
            inst_tag = os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper()
            if inst_tag != "AWS":
                return _reject(f"LIVE_EXECUTION_FORBIDDEN_ON_{inst_tag}", tier=tier)

            notional = _d(self.policy.get("micro_notional_usd", "25.00")) if tier == "MICRO" else _d(payload.get("notional_usd", "50.00"))
            order_req = {
                "intent_id": intent_id,
                "bot_id": bot_id,
                "symbol": symbol,
                "side": side,
                "entry_price": entry_px,
                "take_profit": tp_px,
                "stop_loss": sl_px,
                "notional_usd": notional,
                "margin_type": str(self.policy.get("margin_type", "ISOLATED")).upper(),
                "leverage": int(self.policy.get("leverage", 8)),
                "tier": tier,
            }

            if self.live_order_fn is None:
                return _reject("NO_LIVE_EXECUTOR_ATTACHED", tier=tier)

            ok, msg, order_id = self.live_order_fn(order_req)
            if not ok:
                return _reject(f"EXCHANGE_ORDER_FAILED:{msg}", tier=tier)

            self._symbol_leases[symbol] = {"bot_id": bot_id, "side": norm_dir, "intent_id": intent_id, "opened_ms": now, "order_id": order_id}
            res = ExecutionResult(True, "EXECUTED", msg, intent_id, bot_id, symbol, tier=tier, order_id=order_id)
            self._seen_intents[intent_id] = res
            self._audit({"ts_ms": now, **res.to_dict(), "notional_usd": str(notional)})
            return res


def create_executioner_app(executioner: Optional[AWSHeadlessExecutioner] = None):
    """Creates a minimal, zero-bloat Flask HTTP app for AWS EC2 (`127.0.0.1:7070`)."""
    from flask import Flask, jsonify, request

    app = Flask("kronos_aws_executioner")
    eng = executioner or AWSHeadlessExecutioner()

    @app.route("/api/executioner/health", methods=["GET"])
    def health():
        return jsonify({"ok": True, "role": "AWS_HEADLESS_EXECUTIONER", "ts_ms": int(time.time() * 1000)})

    @app.route("/api/executioner/status", methods=["GET"])
    def status():
        return jsonify({"ok": True, **eng.get_status()})

    @app.route("/api/executioner/intent", methods=["POST"])
    def submit_intent():
        body = request.get_json(silent=True) or {}
        res = eng.process_intent(body)
        code = 200 if res.accepted else 400
        return jsonify(res.to_dict()), code

    @app.route("/api/executioner/reconcile", methods=["POST"])
    def reconcile():
        body = request.get_json(silent=True) or {}
        live_pos = body.get("live_positions") if isinstance(body, dict) else {}
        summary = eng.sync_exchange_positions(live_pos or {})
        return jsonify({"ok": True, **summary})

    return app


def _binance_mark_price(symbol: str) -> Optional[Decimal]:
    import urllib.request
    try:
        url = f"https://fapi.binance.com/fapi/v1/ticker/price?symbol={symbol.upper()}"
        req = urllib.request.Request(url, headers={"User-Agent": "Kronos-AWS-Executioner/1.0"})
        with urllib.request.urlopen(req, timeout=3.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        return _d(data.get("price"))
    except Exception:
        return None


def _build_aws_live_executor() -> Optional[Callable[[Dict[str, Any]], Tuple[bool, str, Optional[str]]]]:
    if os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
        return None
    try:
        from src.quant.binance_execution import BinanceAtomicExecutor
        executor = BinanceAtomicExecutor()

        def _exec(req: Dict[str, Any]) -> Tuple[bool, str, Optional[str]]:
            res = executor.submit_live_bracket_order(
                symbol=req["symbol"],
                side=req["side"],
                notional_usd=req["notional_usd"],
                entry_price=req["entry_price"],
                take_profit=req["take_profit"],
                stop_loss=req["stop_loss"],
                bot_id=req["bot_id"],
            )
            ok = bool(res.get("success") or res.get("ok"))
            return ok, str(res.get("message") or res.get("error") or ("FILLED" if ok else "FAILED")), str(res.get("order_id") or "")

        return _exec
    except Exception as exc:
        logger.warning("BinanceAtomicExecutor unavailable (staying SHADOW-safe): %s", exc)
        return None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="[%(asctime)s UTC] [%(levelname)s] %(message)s")
    eng = AWSHeadlessExecutioner(
        price_fetcher=_binance_mark_price,
        live_order_fn=_build_aws_live_executor(),
    )
    app = create_executioner_app(eng)
    port = int(os.getenv("KRONOS_EXECUTIONER_PORT", "7070"))
    logger.info("Starting Kronos AWS Headless Executioner on 127.0.0.1:%d (tag=%s)", port, os.getenv("KRONOS_INSTANCE_TAG", "PC"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False, threaded=True)
