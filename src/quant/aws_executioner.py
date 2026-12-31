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
        self._live_account_snapshot: Dict[str, Any] = {}
        self._last_sync_ms: int = 0
        self._sync_running = False
        self.pc_report_url = os.getenv("KRONOS_PC_REPORT_URL", "http://127.0.0.1:7073/api/executioner/aws-report").strip()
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

    def _read_recent_audit(self, limit: int = 30) -> List[Dict[str, Any]]:
        if not os.path.exists(self.audit_path):
            return []
        try:
            with open(self.audit_path, "r", encoding="utf-8") as f:
                lines = f.readlines()[-limit:]
            out: List[Dict[str, Any]] = []
            for ln in reversed(lines):
                ln = ln.strip()
                if ln:
                    try:
                        out.append(json.loads(ln))
                    except Exception:
                        pass
            return out
        except Exception:
            return []

    def update_policy(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        """Thread-safe atomic policy update (kill-switch, bot tier promotion, 48h window, loss cap)."""
        with self._lock:
            if "enabled" in updates:
                self.policy["enabled"] = bool(updates["enabled"])
            for k in ("micro_notional_usd", "max_daily_loss_usd", "default_max_slippage_bps", "min_rr_ratio", "max_sl_pct"):
                if k in updates and updates[k] is not None:
                    self.policy[k] = str(_d(updates[k]))
            if "max_concurrent_positions" in updates and updates["max_concurrent_positions"] is not None:
                self.policy["max_concurrent_positions"] = max(1, min(10, int(updates["max_concurrent_positions"])))
            if "leverage" in updates and updates["leverage"] is not None:
                self.policy["leverage"] = max(1, min(20, int(updates["leverage"])))
            if "margin_type" in updates and updates["margin_type"]:
                self.policy["margin_type"] = str(updates["margin_type"]).upper()
            if "session_hours" in updates and updates["session_hours"] is not None:
                hrs = float(updates["session_hours"])
                self.policy["session_expires_at_ms"] = int((time.time() + hrs * 3600) * 1000) if hrs > 0 else 0
            elif "session_expires_at_ms" in updates and updates["session_expires_at_ms"] is not None:
                self.policy["session_expires_at_ms"] = int(updates["session_expires_at_ms"])
            if isinstance(updates.get("bot_tiers"), dict):
                bt = self.policy.setdefault("bot_tiers", {})
                for b_id, tier in updates["bot_tiers"].items():
                    t_norm = str(tier).upper().strip()
                    if t_norm in ("SHADOW", "MICRO", "LIVE"):
                        bt[str(b_id).upper().strip()] = t_norm
            try:
                os.makedirs(os.path.dirname(self.policy_path), exist_ok=True)
                tmp = self.policy_path + f".tmp.{os.getpid()}"
                with open(tmp, "w", encoding="utf-8") as f:
                    json.dump(self.policy, f, indent=2)
                os.replace(tmp, self.policy_path)
            except Exception as exc:
                logger.warning("Failed persisting executioner policy: %s", exc)
            return dict(self.policy)

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "instance_tag": os.getenv("KRONOS_INSTANCE_TAG", "PC").upper(),
                "enabled": bool(self.policy.get("enabled", True)),
                "active_leases": dict(self._symbol_leases),
                "seen_intents_count": len(self._seen_intents),
                "daily_realized_pnl": str(self._daily_realized_pnl),
                "bot_tiers": dict(self.policy.get("bot_tiers", {})),
                "live_account": dict(self._live_account_snapshot),
                "last_sync_ms": self._last_sync_ms,
                "policy": {
                    "micro_notional_usd": str(self.policy.get("micro_notional_usd", "25.00")),
                    "max_daily_loss_usd": str(self.policy.get("max_daily_loss_usd", "25.00")),
                    "max_concurrent_positions": int(self.policy.get("max_concurrent_positions", 3)),
                    "margin_type": str(self.policy.get("margin_type", "ISOLATED")),
                    "leverage": int(self.policy.get("leverage", 8)),
                    "session_expires_at_ms": int(self.policy.get("session_expires_at_ms", 0)),
                    "default_max_slippage_bps": str(self.policy.get("default_max_slippage_bps", "25")),
                },
                "recent_audit": self._read_recent_audit(30),
            }

    def push_report_to_pc(self, event: str = "HEARTBEAT_SYNC", extra: Optional[Dict[str, Any]] = None) -> bool:
        """Push current AWS executioner state, leases, and committed trades to PC over reverse SSH tunnel."""
        if not self.pc_report_url:
            return False
        import urllib.request
        payload = {
            "event": event,
            "ts_ms": int(time.time() * 1000),
            **self.get_status(),
        }
        if extra:
            payload["detail"] = extra
        try:
            body = json.dumps(payload).encode("utf-8")
            req = urllib.request.Request(
                self.pc_report_url,
                data=body,
                headers={"Content-Type": "application/json", "User-Agent": "Kronos-AWS-Executioner/1.0"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=2.5) as resp:
                return resp.status == 200
        except Exception:
            return False

    def start_joint_sync_loop(self, account_fetcher: Optional[Callable[[], Dict[str, Any]]] = None, interval_sec: float = 15.0) -> None:
        """Background loop: reconciles real Binance positions and pushes joint state to PC every 15s."""
        if self._sync_running:
            return
        self._sync_running = True

        def _loop():
            while self._sync_running:
                try:
                    if account_fetcher is not None:
                        acct = account_fetcher() or {}
                        if isinstance(acct, dict) and acct:
                            with self._lock:
                                self._live_account_snapshot = acct
                                self._last_sync_ms = int(time.time() * 1000)
                            # Reconcile leases against real Binance open positions
                            pos_list = acct.get("positions") or []
                            live_map = {}
                            for p in pos_list:
                                sym = str(p.get("symbol") or "").upper().strip()
                                amt = _d(p.get("positionAmt") or p.get("amount") or "0")
                                if sym and amt != Decimal("0"):
                                    live_map[sym] = {
                                        "side": "LONG" if amt > Decimal("0") else "SHORT",
                                        "amount": str(amt),
                                        "bot_id": "EXCHANGE_SYNCED",
                                    }
                            self.sync_exchange_positions(live_map)
                    self.push_report_to_pc(event="HEARTBEAT_SYNC")
                except Exception as exc:
                    logger.debug("Joint sync loop notice: %s", exc)
                time.sleep(max(5.0, float(interval_sec)))

        t = threading.Thread(target=_loop, daemon=True, name="AWSJointSyncLoop")
        t.start()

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
        # Autonomous intents strictly obey bot_tiers (SHADOW/MICRO/LIVE).
        # Explicit human-confirmed HMAC-signed 1-click PC pushes (MANUAL_PC_PUSH)
        # execute LIVE from any bot while still passing every risk/lease/slippage gate.
        bot_tiers = self.policy.get("bot_tiers") or {}
        is_manual_push = str(payload.get("source") or "").upper().strip() == "MANUAL_PC_PUSH"
        tier = "LIVE" if is_manual_push else str(bot_tiers.get(bot_id, self.policy.get("default_tier", "SHADOW"))).upper()

        # 7. Per-Symbol Execution Lease (No Double / Cannibal / Opposite-Reverse Trades)
        norm_dir = "LONG" if is_long else "SHORT"
        rev_cool_ms = int(self.policy.get("reversal_cooldown_sec", 300)) * 1000
        with self._lock:
            if symbol in self._symbol_leases:
                cur = self._symbol_leases[symbol]
                holder = cur.get("bot_id")
                cur_dir = cur.get("side", "")
                if cur_dir and cur_dir != norm_dir:
                    if holder == bot_id:
                        # Same owner bot flipped its own projection (e.g., BOT-01 SHORT -> LONG)
                        flip_info = {"symbol": symbol, "bot_id": bot_id, "live_side": cur_dir, "new_projection": norm_dir}
                        threading.Thread(target=self.push_report_to_pc, args=("OWNER_BOT_FLIPPED", flip_info), daemon=True).start()
                        return _reject(f"OWNER_BOT_FLIPPED:{bot_id}_{cur_dir}_TO_{norm_dir}", tier=tier)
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
            threading.Thread(target=self.push_report_to_pc, args=("TRADE_EXECUTED", res.to_dict()), daemon=True).start()
            return res


def create_executioner_app(executioner: Optional[AWSHeadlessExecutioner] = None):
    """Creates a minimal, zero-bloat Flask HTTP app for AWS EC2 (`127.0.0.1:7070`)."""
    from flask import Flask, jsonify, request

    app = Flask("kronos_aws_executioner")
    eng = executioner or AWSHeadlessExecutioner()

    @app.route("/api/executioner/health", methods=["GET"])
    def health():
        return jsonify({"ok": True, "role": "AWS_HEADLESS_EXECUTIONER", "ts_ms": int(time.time() * 1000)})

    @app.route("/api/executioner/vitals", methods=["GET"])
    def vitals():
        """Real-time AWS EC2 vital signs, network bandwidth, and Free-Tier / post-free billing forecast."""
        import datetime
        import shutil
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        # Next billing date = 1st of next month UTC
        next_y = now_utc.year + (1 if now_utc.month == 12 else 0)
        next_m = 1 if now_utc.month == 12 else now_utc.month + 1
        next_bill_dt = datetime.datetime(next_y, next_m, 1, tzinfo=datetime.timezone.utc)
        days_to_bill = max(0, (next_bill_dt - now_utc).days)

        # RAM from /proc/meminfo
        mem_total_mb = 0.0
        mem_avail_mb = 0.0
        try:
            with open("/proc/meminfo", "r", encoding="utf-8") as f:
                for ln in f:
                    if ln.startswith("MemTotal:"):
                        mem_total_mb = int(ln.split()[1]) / 1024.0
                    elif ln.startswith("MemAvailable:"):
                        mem_avail_mb = int(ln.split()[1]) / 1024.0
        except Exception:
            pass
        mem_used_mb = max(0.0, mem_total_mb - mem_avail_mb)
        mem_pct = (mem_used_mb / mem_total_mb * 100.0) if mem_total_mb > 0 else 0.0

        # CPU load & uptime
        load_1m = 0.0
        uptime_hrs = 0.0
        try:
            with open("/proc/loadavg", "r", encoding="utf-8") as f:
                load_1m = float(f.read().split()[0])
            with open("/proc/uptime", "r", encoding="utf-8") as f:
                uptime_hrs = float(f.read().split()[0]) / 3600.0
        except Exception:
            pass

        # Disk usage
        disk_total_gb = 0.0
        disk_used_gb = 0.0
        disk_pct = 0.0
        try:
            du = shutil.disk_usage("/")
            disk_total_gb = du.total / (1024 ** 3)
            disk_used_gb = du.used / (1024 ** 3)
            disk_pct = (du.used / du.total * 100.0) if du.total > 0 else 0.0
        except Exception:
            pass

        # Network bandwidth from /proc/net/dev (exclude loopback lo)
        rx_bytes = 0
        tx_bytes = 0
        try:
            with open("/proc/net/dev", "r", encoding="utf-8") as f:
                for ln in f.readlines()[2:]:
                    if ":" not in ln:
                        continue
                    iface, rest = ln.split(":", 1)
                    if iface.strip() == "lo":
                        continue
                    cols = rest.split()
                    if len(cols) >= 9:
                        rx_bytes += int(cols[0])
                        tx_bytes += int(cols[8])
        except Exception:
            pass
        rx_mb = rx_bytes / (1024 ** 2)
        tx_mb = tx_bytes / (1024 ** 2)
        total_gb = (rx_bytes + tx_bytes) / (1024 ** 3)

        return jsonify({
            "ok": True,
            "instance_type": os.getenv("AWS_INSTANCE_TYPE", "t3.micro"),
            "service_status": "ACTIVE",
            "uptime_hours": round(uptime_hrs, 1),
            "cpu_load_1m": round(load_1m, 2),
            "ram_used_mb": round(mem_used_mb, 1),
            "ram_total_mb": round(mem_total_mb, 1),
            "ram_pct": round(mem_pct, 1),
            "disk_used_gb": round(disk_used_gb, 2),
            "disk_total_gb": round(disk_total_gb, 2),
            "disk_pct": round(disk_pct, 1),
            "bandwidth": {
                "rx_mb": round(rx_mb, 2),
                "tx_mb": round(tx_mb, 2),
                "total_gb": round(total_gb, 3),
                "free_tier_limit_gb": 100,
            },
            "billing": {
                "next_bill_date_utc": next_bill_dt.strftime("%Y-%m-%d"),
                "days_until_next_bill": days_to_bill,
                "free_tier_hours_limit": 750,
                "est_post_free_t3_micro_usd": "8.30",
                "est_post_free_t3_medium_usd": "33.00",
                "recommendation": "Stay on t3.micro (~$8.30/mo after Free Tier) for Executioner-only.",
            },
        })

    @app.route("/api/executioner/status", methods=["GET"])
    def status():
        return jsonify({"ok": True, **eng.get_status()})

    @app.route("/api/executioner/policy", methods=["POST"])
    def update_policy():
        body = request.get_json(silent=True) or {}
        if not isinstance(body, dict):
            return jsonify({"ok": False, "error": "INVALID_JSON"}), 400
        updated = eng.update_policy(body)
        return jsonify({"ok": True, "policy": updated, **eng.get_status()})

    @app.route("/api/executioner/intent", methods=["POST"])
    def submit_intent():
        try:
            body = request.get_json(silent=True) or {}
            res = eng.process_intent(body)
            code = 200 if res.accepted else 400
            return jsonify(res.to_dict()), code
        except Exception as err:
            logger.exception("Unhandled error in /api/executioner/intent: %s", err)
            return jsonify({"accepted": False, "status": "ERROR", "reason": f"INTERNAL_ERROR:{err}"}), 500

    @app.route("/api/executioner/reconcile", methods=["POST"])
    def reconcile():
        body = request.get_json(silent=True) or {}
        live_pos = body.get("live_positions") if isinstance(body, dict) else {}
        summary = eng.sync_exchange_positions(live_pos or {})
        return jsonify({"ok": True, **summary})

    @app.route("/api/executioner/reconcile-now", methods=["POST"])
    def reconcile_now():
        """Force immediate Binance -> AWS -> PC state reconciliation after disconnect/reconnect."""
        fetcher = getattr(eng, "_account_fetcher", None)
        acct = fetcher() if callable(fetcher) else {}
        live_map: Dict[str, Dict[str, Any]] = {}
        if isinstance(acct, dict) and acct:
            with eng._lock:
                eng._live_account_snapshot = acct
                eng._last_sync_ms = int(time.time() * 1000)
            for p in (acct.get("positions") or []):
                sym = str(p.get("symbol") or "").upper().strip()
                amt = _d(p.get("positionAmt") or p.get("amount") or "0")
                if sym and amt != Decimal("0"):
                    live_map[sym] = {"side": "LONG" if amt > Decimal("0") else "SHORT", "amount": str(amt), "bot_id": "EXCHANGE_SYNCED"}
        summary = eng.sync_exchange_positions(live_map)
        pushed = eng.push_report_to_pc(event="MANUAL_RECONCILE", extra=summary)
        return jsonify({"ok": True, "reconcile": summary, "pc_notified": pushed, **eng.get_status()})

    @app.route("/api/executioner/history", methods=["GET"])
    def history():
        """Return up to 90 days (3 months) of committed & manually closed Binance Futures trades."""
        days = max(1, min(90, int(request.args.get("days", "90"))))
        hist_fn = getattr(eng, "_history_fetcher", None)
        trades = hist_fn(days) if callable(hist_fn) else []
        wins = 0
        losses = 0
        total_pnl = Decimal("0")
        total_fee = Decimal("0")
        for t in trades:
            rpnl = _d(t.get("realizedPnl") or t.get("realized_pnl") or "0")
            fee = abs(_d(t.get("commission") or t.get("fee") or "0"))
            total_pnl += rpnl
            total_fee += fee
            if rpnl > Decimal("0"):
                wins += 1
            elif rpnl < Decimal("0"):
                losses += 1
        closed_n = wins + losses
        win_rate = (Decimal(wins) / Decimal(closed_n) * Decimal("100")).quantize(Decimal("0.1")) if closed_n > 0 else Decimal("0.0")
        return jsonify({
            "ok": True,
            "days": days,
            "count": len(trades),
            "summary": {
                "wins": wins,
                "losses": losses,
                "win_rate_pct": str(win_rate),
                "total_realized_pnl": str(total_pnl.quantize(Decimal("0.01"))),
                "total_fees": str(total_fee.quantize(Decimal("0.01"))),
                "net_pnl": str((total_pnl - total_fee).quantize(Decimal("0.01"))),
            },
            "trades": trades,
        })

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
        from decimal import ROUND_HALF_UP
        from src.quant.binance_execution import BinanceAtomicExecutor, PositionState
        from src.quant.kev_risk_arbiter import TradeTicket
        executor = BinanceAtomicExecutor()

        def _exec(req: Dict[str, Any]) -> Tuple[bool, str, Optional[str]]:
            try:
                symbol = str(req["symbol"]).upper().strip()
                side = "BUY" if str(req["side"]).upper().strip() in ("BUY", "LONG") else "SELL"
                entry_px = _d(req["entry_price"])
                sl_px = _d(req["stop_loss"])
                tp_px = _d(req["take_profit"])
                notional_usd = _d(req["notional_usd"], Decimal("25.00"))
                lev = max(1, min(10, int(req.get("leverage", 5) or 5)))

                price_prec, qty_prec = executor._resolve_symbol_precision(symbol)
                fmt_price = Decimal("10") ** -price_prec
                fmt_qty = Decimal("10") ** -qty_prec

                entry_q = entry_px.quantize(fmt_price, rounding=ROUND_HALF_UP)
                sl_q = sl_px.quantize(fmt_price, rounding=ROUND_HALF_UP)
                tp_q = tp_px.quantize(fmt_price, rounding=ROUND_HALF_UP)
                qty = (notional_usd / entry_q).quantize(fmt_qty, rounding=ROUND_HALF_UP)
                if qty <= Decimal("0"):
                    qty = fmt_qty
                real_notional = (qty * entry_q).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

                sl_dist = abs(entry_q - sl_q)
                tp_dist = abs(tp_q - entry_q)
                risk_usd = (real_notional * (sl_dist / entry_q)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                rr = (tp_dist / sl_dist).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) if sl_dist > Decimal("0") else Decimal("1.50")
                gain_pct = (tp_dist / entry_q).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)

                ticket = TradeTicket(
                    symbol=symbol,
                    side=side,
                    entry_price=entry_q,
                    stop_loss=sl_q,
                    take_profit=tp_q,
                    quantity=qty,
                    notional_usd=real_notional,
                    effective_leverage=lev,
                    risk_budget_usd=risk_usd,
                    reward_risk_ratio=rr,
                    net_expected_gain_pct=gain_pct,
                    bot_source=str(req.get("bot_id") or "BOT-08"),
                )
                pos = executor.submit_live_bracket_order(ticket)
                if isinstance(pos, dict):
                    ok = bool(pos.get("success") or pos.get("ok"))
                    return ok, str(pos.get("message") or pos.get("error") or ("FILLED" if ok else "FAILED")), str(pos.get("order_id") or "")
                rejected = getattr(pos, "state", None) == PositionState.REJECTED
                ok = not rejected
                oid = str(getattr(pos, "entry_order_id", None) or getattr(pos, "position_id", "") or "")
                msg = str(getattr(pos, "close_reason", None) or (f"FILLED {side} {qty} {symbol} @ {entry_q}" if ok else "REJECTED"))
                return ok, msg, oid
            except Exception as err:
                logger.exception("AWS live bracket execution error for %s: %s", req.get("symbol"), err)
                return False, str(err), None

        return _exec
    except Exception as exc:
        logger.warning("BinanceAtomicExecutor unavailable (staying SHADOW-safe): %s", exc)
        return None


def _build_aws_account_fetcher() -> Optional[Callable[[], Dict[str, Any]]]:
    if os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
        return None
    try:
        from src.quant.binance_execution import BinanceAtomicExecutor
        executor = BinanceAtomicExecutor()
        return lambda: executor.get_live_account_summary() or {}
    except Exception:
        return None


def _build_aws_history_fetcher() -> Optional[Callable[[int], List[Dict[str, Any]]]]:
    if os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
        return None
    _cache: Dict[str, Any] = {"ts": 0.0, "trades": []}
    try:
        from src.quant.binance_execution import BinanceAtomicExecutor
        executor = BinanceAtomicExecutor()

        def _fetch(days: int = 90) -> List[Dict[str, Any]]:
            now_s = time.time()
            if (now_s - _cache["ts"]) < 60.0 and _cache["trades"]:
                return _cache["trades"]
            cutoff_ms = int((now_s - days * 86400) * 1000)
            try:
                raw = executor.get_live_trade_history(limit=1000) or []
            except Exception as exc:
                logger.warning("get_live_trade_history failed: %s", exc)
                raw = []

            def _to_ms(v: Any) -> int:
                if v is None:
                    return 0
                if isinstance(v, (int, float)):
                    return int(v)
                s = str(v).strip()
                if s.isdigit():
                    return int(s)
                try:
                    import datetime
                    return int(datetime.datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp() * 1000)
                except Exception:
                    return 0

            filtered = []
            for t in raw:
                if not isinstance(t, dict):
                    continue
                t_ms = _to_ms(t.get("time") or t.get("timestamp_ms") or t.get("time_utc"))
                if t_ms == 0 or t_ms >= cutoff_ms:
                    t_copy = dict(t)
                    if t_ms > 0 and not t_copy.get("time"):
                        t_copy["time"] = t_ms
                    filtered.append(t_copy)
            filtered.sort(key=lambda x: _to_ms(x.get("time") or x.get("timestamp_ms") or x.get("time_utc")), reverse=True)
            _cache["ts"] = now_s
            _cache["trades"] = filtered
            return filtered

        return _fetch
    except Exception:
        return None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="[%(asctime)s UTC] [%(levelname)s] %(message)s")
    eng = AWSHeadlessExecutioner(
        price_fetcher=_binance_mark_price,
        live_order_fn=_build_aws_live_executor(),
    )
    acct_fn = _build_aws_account_fetcher()
    eng._account_fetcher = acct_fn
    eng._history_fetcher = _build_aws_history_fetcher()
    eng.start_joint_sync_loop(account_fetcher=acct_fn, interval_sec=15.0)
    app = create_executioner_app(eng)
    port = int(os.getenv("KRONOS_EXECUTIONER_PORT", "7070"))
    logger.info("Starting Kronos AWS Headless Executioner on 127.0.0.1:%d (tag=%s)", port, os.getenv("KRONOS_INSTANCE_TAG", "PC"))
    app.run(host="127.0.0.1", port=port, debug=False, use_reloader=False, threaded=True)
