"""Targeted unit tests for Fleet Core Base plumbing (BOT-02..BOT-10)."""

from decimal import Decimal
import os

from src.quant.core_base_plumbing import (
    acquire_fleet_lease,
    compute_asymmetric_cooldown_sec,
    emit_aws_executioner_intent,
    emit_trade_signal_alert,
    is_darwin_slot_blocked,
    release_fleet_lease,
)


def test_darwin_slot_shield_blocks_toxic_and_bleeder_slots():
    assert is_darwin_slot_blocked({"toxicity_verdict": "HARD_BLOCK"}) == (True, "DARWIN_HARD_BLOCK")
    assert is_darwin_slot_blocked({"bleeder_quarantined": True}) == (True, "DARWIN_BLEEDER_QUARANTINED")
    assert is_darwin_slot_blocked({"quarantined": True}) == (True, "DARWIN_BLEEDER_QUARANTINED")
    assert is_darwin_slot_blocked({"cell_micro": "CELL_C_TOXIC_CHOP"}) == (True, "DARWIN_CELL_C_TOXIC_CHOP")
    assert is_darwin_slot_blocked({"status": "COOLDOWN_BENCH"}) == (True, "DARWIN_COOLDOWN_BENCH")
    assert is_darwin_slot_blocked({"cell_micro": "CELL_A_TREND", "toxicity_verdict": "OK"}) == (False, "")


def test_asymmetric_cooldown_post_ratchet_loss_win():
    assert compute_asymmetric_cooldown_sec("TRAIL_RATCHET", Decimal("1.50")) == 3600
    assert compute_asymmetric_cooldown_sec("STOP_LOSS", Decimal("-1.00")) == 1800
    assert compute_asymmetric_cooldown_sec("TAKE_PROFIT", Decimal("2.25")) == 900


def test_fleet_symbol_coordinator_lease_acquire_and_release():
    sym = "SOLUSDT_TEST_PLUMBING"
    release_fleet_lease("PAPER", sym, "BOT-02")
    release_fleet_lease("PAPER", sym, "BOT-03")
    ok1, _ = acquire_fleet_lease("PAPER", sym, "BOT-02", "BUY")
    assert ok1 is True
    ok2, reason2 = acquire_fleet_lease("PAPER", sym, "BOT-03", "SELL")
    assert ok2 is False
    assert reason2
    release_fleet_lease("PAPER", sym, "BOT-02")
    ok3, reason3 = acquire_fleet_lease("PAPER", sym, "BOT-03", "SELL")
    assert ok3 is False
    assert "WHIPSAW_COOLDOWN" in reason3


def test_aws_executioner_intent_skips_on_aws_instance(monkeypatch):
    monkeypatch.setenv("KRONOS_INSTANCE_TAG", "AWS")
    sent = emit_aws_executioner_intent(
        intent_id="TEST-INTENT-1",
        bot_id="BOT-02",
        symbol="SOLUSDT",
        side="BUY",
        entry_price=Decimal("100.00"),
        stop_loss=Decimal("98.00"),
        take_profit=Decimal("104.00"),
        notional_usd=Decimal("50.00"),
        leverage=3,
        strategy_tag="V3_CVD_SWEEP",
        created_at_ms=1700000000000,
    )
    assert sent is False


def test_trade_signal_alert_rejects_non_positive_tp_sl():
    assert emit_trade_signal_alert(
        bot_name="BOT-04",
        symbol="SOLUSDT",
        side="BUY",
        entry_price=Decimal("100.00"),
        take_profit=Decimal("0"),
        stop_loss=Decimal("98.00"),
        probability=75.0,
        rationale="test",
    ) is False


def test_bot04_notifier_does_not_fallback_to_entry_price():
    with open("webui/bot04_blueprint.py", "r", encoding="utf-8") as f:
        src = f.read()
    assert 'pos.get("tp_price", fill_px)' not in src
    assert 'pos.get("sl_price", fill_px)' not in src


def test_aws_active_position_extraction_detects_committed_symbol():
    os.environ["KRONOS_DISABLE_DAEMONS"] = "1"
    from webui.app import _extract_active_aws_positions
    payload = {
        "positions": [
            {"symbol": "SOLUSDT", "positionAmt": "1.5"},
            {"symbol": "ETHUSDT", "positionAmt": "0"},
            {"symbol": "BTCUSDT", "notional_usd": "45.00"},
        ]
    }
    active_list, syms = _extract_active_aws_positions(payload)
    assert syms == {"SOLUSDT", "BTCUSDT"}
    assert len(active_list) == 2
