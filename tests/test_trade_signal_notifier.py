"""
tests/test_trade_signal_notifier.py — Unit tests for high-probability trade signal email alerts.
"""

import datetime
import json
from decimal import Decimal
from unittest.mock import MagicMock, patch

from src.quant.trade_signal_notifier import DEFAULT_RECIPIENT, TradeSignalNotifier


def test_default_recipient_and_below_threshold_skip(tmp_path):
    log_file = tmp_path / "alerts.json"
    notifier = TradeSignalNotifier(
        log_path=str(log_file),
        min_probability_pct=Decimal("65"),
        cooldown_seconds=900,
    )
    assert notifier.default_recipient == "benjohncarino@gmail.com"
    assert DEFAULT_RECIPIENT == "benjohncarino@gmail.com"

    sent = notifier.notify_trade_signal(
        bot_name="NEON",
        symbol="BTCUSDT",
        side="LONG",
        entry_price=Decimal("95000.00"),
        take_profit=Decimal("97000.00"),
        stop_loss=Decimal("94000.00"),
        probability=Decimal("55"),
    )
    assert sent is False
    assert not log_file.exists()


def test_smtp_dispatch_includes_bot_tp_sl_and_time(tmp_path, monkeypatch):
    log_file = tmp_path / "alerts.json"
    monkeypatch.setenv("SMTP_HOST", "smtp.gmail.com")
    monkeypatch.setenv("SMTP_PORT", "587")
    monkeypatch.setenv("SMTP_USER", "sender@example.com")
    monkeypatch.setenv("SMTP_PASS", "app-password")
    monkeypatch.setenv("SMTP_USE_TLS", "true")
    monkeypatch.delenv("ALERT_EMAIL_TO", raising=False)

    notifier = TradeSignalNotifier(
        log_path=str(log_file),
        min_probability_pct=Decimal("60"),
        cooldown_seconds=900,
    )
    ts = datetime.datetime(2026, 12, 27, 11, 45, 0, tzinfo=datetime.timezone.utc)

    mock_server = MagicMock()
    mock_smtp_cls = MagicMock()
    mock_smtp_cls.return_value.__enter__.return_value = mock_server

    with patch("src.quant.trade_signal_notifier.smtplib.SMTP", mock_smtp_cls):
        sent = notifier.notify_trade_signal(
            bot_name="STALKING_TIGER",
            symbol="ETHUSDT",
            side="BUY",
            entry_price=Decimal("3400.00"),
            take_profit=Decimal("3570.00"),
            stop_loss=Decimal("3315.00"),
            probability=Decimal("0.82"),  # 0..1 scale -> 82.0%
            timestamp_utc=ts,
            rationale="Trapped shorts absorption",
        )

    assert sent is True
    mock_server.starttls.assert_called_once()
    mock_server.login.assert_called_once_with("sender@example.com", "app-password")
    mock_server.sendmail.assert_called_once()

    from_addr, to_addrs, raw_msg = mock_server.sendmail.call_args[0]
    assert from_addr == "sender@example.com"
    assert to_addrs == ["benjohncarino@gmail.com"]
    assert "STALKING_TIGER" in raw_msg
    assert "ETHUSDT" in raw_msg
    assert "3570.00" in raw_msg
    assert "3315.00" in raw_msg
    assert "2026-12-27 11:45:00 UTC" in raw_msg
    assert "82.0%" in raw_msg

    records = json.loads(log_file.read_text(encoding="utf-8"))
    assert len(records) == 1
    assert records[0]["status"] == "SENT"
    assert records[0]["bot_name"] == "STALKING_TIGER"
    assert records[0]["risk_reward_ratio"] == "2.00"


def test_cooldown_deduplication_and_audit_log_without_smtp(tmp_path, monkeypatch):
    log_file = tmp_path / "alerts.json"
    monkeypatch.delenv("SMTP_HOST", raising=False)
    monkeypatch.delenv("SMTP_USER", raising=False)
    monkeypatch.delenv("SMTP_PASS", raising=False)

    notifier = TradeSignalNotifier(
        log_path=str(log_file),
        min_probability_pct=Decimal("60"),
        cooldown_seconds=900,
    )
    t0 = datetime.datetime(2026, 12, 27, 12, 0, 0, tzinfo=datetime.timezone.utc)
    t1 = t0 + datetime.timedelta(seconds=300)

    # First signal: logged (no SMTP creds)
    notifier.notify_trade_signal(
        bot_name="APEX_SCALPER",
        symbol="SOLUSDT",
        side="SELL",
        entry_price=Decimal("200.00"),
        take_profit=Decimal("190.00"),
        stop_loss=Decimal("205.00"),
        probability=Decimal("78"),
        timestamp_utc=t0,
    )
    # Duplicate within cooldown: skipped
    notifier.notify_trade_signal(
        bot_name="APEX_SCALPER",
        symbol="SOLUSDT",
        side="SELL",
        entry_price=Decimal("200.00"),
        take_profit=Decimal("190.00"),
        stop_loss=Decimal("205.00"),
        probability=Decimal("78"),
        timestamp_utc=t1,
    )
    # Different bot: allowed
    notifier.notify_trade_signal(
        bot_name="NEON",
        symbol="SOLUSDT",
        side="SELL",
        entry_price=Decimal("200.00"),
        take_profit=Decimal("190.00"),
        stop_loss=Decimal("205.00"),
        probability=Decimal("78"),
        timestamp_utc=t1,
    )

    records = json.loads(log_file.read_text(encoding="utf-8"))
    assert len(records) == 2
    assert records[0]["bot_name"] == "APEX_SCALPER"
    assert records[0]["status"] == "RECORDED_NO_SMTP_CREDENTIALS"
    assert records[1]["bot_name"] == "NEON"
