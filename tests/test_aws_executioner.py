"""Unit tests for the Kronos AWS Headless Executioner safeguards."""

from decimal import Decimal
import json
import time

from src.quant.aws_executioner import (
    AWSHeadlessExecutioner,
    sign_intent_payload,
)


def _make_signed_intent(secret: str, **overrides):
    now_ms = int(time.time() * 1000)
    payload = {
        "intent_id": "BOT-11-BTCUSDT-1",
        "bot_id": "BOT-11",
        "symbol": "BTCUSDT",
        "side": "BUY",
        "entry_price": "50000.00",
        "take_profit": "51500.00",
        "stop_loss": "49250.00",
        "probability_pct": "80.0",
        "notional_usd": "50.00",
        "max_slippage_bps": "25",
        "created_at_ms": now_ms,
        "expires_at_ms": now_ms + 5000,
    }
    payload.update(overrides)
    payload["signature"] = sign_intent_payload(payload, secret)
    return payload, now_ms


def test_rejects_bad_signature_and_expired_intent(tmp_path):
    secret = "test-secret-key"
    eng = AWSHeadlessExecutioner(
        secret=secret,
        policy_path=str(tmp_path / "policy.json"),
        audit_path=str(tmp_path / "audit.jsonl"),
    )
    payload, now_ms = _make_signed_intent(secret)
    payload["signature"] = "tampered"
    res = eng.process_intent(payload, now_ms=now_ms)
    assert res.accepted is False
    assert res.reason == "INVALID_OR_MISSING_SIGNATURE"

    exp_payload, _ = _make_signed_intent(secret, expires_at_ms=now_ms - 10)
    res2 = eng.process_intent(exp_payload, now_ms=now_ms)
    assert res2.accepted is False
    assert res2.reason == "INTENT_EXPIRED"


def test_slippage_gate_and_shadow_idempotency(tmp_path):
    secret = "test-secret-key"
    eng = AWSHeadlessExecutioner(
        secret=secret,
        policy_path=str(tmp_path / "policy.json"),
        audit_path=str(tmp_path / "audit.jsonl"),
        price_fetcher=lambda _sym: Decimal("50200.00"),  # +40 bps > 25 bps
    )
    payload, now_ms = _make_signed_intent(secret)
    res = eng.process_intent(payload, now_ms=now_ms)
    assert res.accepted is False
    assert res.reason.startswith("SLIPPAGE_EXCEEDED")

    # Within slippage -> SHADOW_LOGGED, then duplicate intent_id rejected
    eng.price_fetcher = lambda _sym: Decimal("50005.00")  # +1 bps
    res_ok = eng.process_intent(payload, now_ms=now_ms)
    assert res_ok.accepted is True
    assert res_ok.status == "SHADOW_LOGGED"

    res_dup = eng.process_intent(payload, now_ms=now_ms)
    assert res_dup.accepted is False
    assert res_dup.reason == "DUPLICATE_INTENT_ID"


def test_aws_only_live_guard_and_symbol_execution_lease(tmp_path, monkeypatch):
    secret = "test-secret-key"
    policy_file = tmp_path / "policy.json"
    policy_file.write_text(json.dumps({"enabled": True, "bot_tiers": {"BOT-11": "MICRO", "BOT-02": "MICRO"}}))

    placed = []

    def fake_order(req):
        placed.append(req)
        return True, "FILLED", "ORD-123"

    eng = AWSHeadlessExecutioner(
        secret=secret,
        policy_path=str(policy_file),
        audit_path=str(tmp_path / "audit.jsonl"),
        price_fetcher=lambda _sym: Decimal("50000.00"),
        live_order_fn=fake_order,
    )

    # On PC -> fail-closed
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "PC")
    p1, now_ms = _make_signed_intent(secret, intent_id="ID-1", bot_id="BOT-11")
    r_pc = eng.process_intent(p1, now_ms=now_ms)
    assert r_pc.accepted is False
    assert r_pc.reason == "LIVE_EXECUTION_FORBIDDEN_ON_PC"

    # On AWS -> executes MICRO ($25) and acquires BTCUSDT lease
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "AWS")
    r_aws = eng.process_intent(p1, now_ms=now_ms)
    assert r_aws.accepted is True
    assert r_aws.status == "EXECUTED"
    assert placed[0]["notional_usd"] == Decimal("25.00")

    # Second bot trying BTCUSDT is blocked by Symbol Execution Lease
    p2, _ = _make_signed_intent(secret, intent_id="ID-2", bot_id="BOT-02")
    r_lease = eng.process_intent(p2, now_ms=now_ms)
    assert r_lease.accepted is False
    assert r_lease.reason == "SYMBOL_LEASED_BY:BOT-11"

    # After release, BOT-02 can acquire BTCUSDT in same direction, but opposite reverse is blocked by cooldown
    assert eng.release_lease("BTCUSDT", bot_id="BOT-11", now_ms=now_ms) is True
    p_rev, _ = _make_signed_intent(
        secret, intent_id="ID-REV", bot_id="BOT-02", side="SELL",
        entry_price="50000.00", take_profit="48500.00", stop_loss="50750.00",
    )
    r_rev = eng.process_intent(p_rev, now_ms=now_ms + 1000)
    assert r_rev.accepted is False
    assert r_rev.reason.startswith("REVERSAL_COOLDOWN_ACTIVE")

    p3, _ = _make_signed_intent(secret, intent_id="ID-3", bot_id="BOT-02")
    r_after = eng.process_intent(p3, now_ms=now_ms + 1000)
    assert r_after.accepted is True
    assert r_after.status == "EXECUTED"


def test_common_sense_brackets_and_disconnect_sync(tmp_path, monkeypatch):
    secret = "test-secret-key"
    policy_file = tmp_path / "policy.json"
    policy_file.write_text(json.dumps({"enabled": True, "bot_tiers": {"BOT-11": "MICRO"}}))
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "AWS")

    eng = AWSHeadlessExecutioner(
        secret=secret,
        policy_path=str(policy_file),
        audit_path=str(tmp_path / "audit.jsonl"),
        price_fetcher=lambda _sym: Decimal("50000.00"),
        live_order_fn=lambda req: (True, "FILLED", "ORD-999"),
    )

    # Inverted LONG bracket (SL above entry) -> rejected
    p_bad, now_ms = _make_signed_intent(secret, intent_id="BAD-1", stop_loss="51000.00", take_profit="52000.00")
    assert eng.process_intent(p_bad, now_ms=now_ms).reason == "INVERTED_BRACKET_LONG"

    # Disconnect/Reconnect Exchange Sync adopts existing live ETHUSDT LONG and blocks cannibal SHORT
    sync = eng.sync_exchange_positions({"ETHUSDT": {"side": "LONG", "bot_id": "BOT-08"}}, now_ms=now_ms)
    assert sync["adopted"] == ["ETHUSDT"]
    p_can, _ = _make_signed_intent(
        secret, intent_id="CAN-1", bot_id="BOT-11", symbol="ETHUSDT", side="SELL",
        entry_price="50000.00", take_profit="48500.00", stop_loss="50750.00",
    )
    r_can = eng.process_intent(p_can, now_ms=now_ms)
    assert r_can.accepted is False
    assert r_can.reason == "CANNIBAL_REVERSE_BLOCKED:BOT-08_HOLDS_LONG"

