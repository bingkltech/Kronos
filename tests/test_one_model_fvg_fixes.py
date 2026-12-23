from decimal import Decimal
import pandas as pd
import pytest

from bots.one_model.fvg_detector import Bias
from bots.one_model.risk_sizer import RiskSizer, StrategyConfig
from bots.one_model.one_model_worker import OneModelWorker


class _DummyLedger:
    def __init__(self):
        self.rows = []

    def enqueue_trade(self, rec):
        self.rows.append(rec)
        return rec.get("trade_id", "t")


class _AllowAllPolicyGate:
    def evaluate(self, **kwargs):
        return (True, Decimal("1.0"), None, "OK")


def test_risk_sizer_enforces_max_leverage_on_tight_sl():
    cfg = StrategyConfig(strict_video_mode=True, max_leverage=Decimal("5.0"))
    sizer = RiskSizer(cfg)
    # 1% risk of $10,000 = $100; SL distance = 0.0001 on $0.10 altcoin -> raw qty = 1,000,000 ($100k notional = 10x)
    qty, risk_amt = sizer.compute_position_size(
        account_equity=Decimal("10000"),
        entry_price=Decimal("0.10"),
        stop_loss=Decimal("0.0999"),
    )
    notional = qty * Decimal("0.10")
    assert notional <= Decimal("50000.000001")  # 5x of $10,000
    assert qty == Decimal("500000.00000000")
    assert risk_amt == Decimal("50.000000")


def test_risk_sizer_enforces_max_notional_usd():
    cfg = StrategyConfig(strict_video_mode=True, max_leverage=Decimal("10.0"), max_notional_usd=Decimal("25000"))
    sizer = RiskSizer(cfg)
    qty, _ = sizer.compute_position_size(
        account_equity=Decimal("100000"),
        entry_price=Decimal("100"),
        stop_loss=Decimal("99.9"),
    )
    assert qty * Decimal("100") <= Decimal("25000.000001")


def test_risk_sizer_bearish_tp_never_non_positive():
    cfg = StrategyConfig(strict_video_mode=True, reward_multiple=Decimal("2.0"))
    sizer = RiskSizer(cfg)
    tp = sizer.compute_take_profit(
        entry_price=Decimal("1.0"),
        stop_loss=Decimal("2.0"),
        bias=Bias.BEARISH,
    )
    assert tp > Decimal("0")


def test_replay_frames_is_idempotent_across_repeated_polls():
    ledger = _DummyLedger()
    cfg = StrategyConfig(strict_video_mode=True, max_leverage=Decimal("5.0"), max_notional_usd=Decimal("50000"))
    worker = OneModelWorker(
        ledger=ledger,
        config=cfg,
        policy_gate=_AllowAllPolicyGate(),
        darwin_router=None,
        account_equity=Decimal("10000"),
        jsonl_ledger_path="",
    )

    def _make_df(timestamps, base=100.0):
        rows = []
        for i, ts in enumerate(timestamps):
            p = base + i * 2.0
            rows.append({
                "timestamp": ts,
                "open": p,
                "high": p + 3.0,
                "low": p - 1.0,
                "close": p + 2.0,
                "volume": 1000.0,
            })
        return pd.DataFrame(rows)

    htf = _make_df(["2026-12-01T00:00:00Z", "2026-12-02T00:00:00Z", "2026-12-03T00:00:00Z"])
    mtf = _make_df(["2026-12-01T04:00:00Z", "2026-12-02T04:00:00Z", "2026-12-03T04:00:00Z"])
    ltf = _make_df(["2026-12-01T08:00:00Z", "2026-12-02T08:00:00Z", "2026-12-03T08:00:00Z"])

    ev1 = worker.replay_frames("BTCUSDT", htf, mtf, ltf)
    eq1 = worker.account_equity
    n1 = len(ledger.rows)

    # Calling replay_frames 5 more times on the exact same frames must be a no-op
    for _ in range(5):
        ev_dup = worker.replay_frames("BTCUSDT", htf, mtf, ltf)
        assert ev_dup == []
        assert worker.account_equity == eq1
        assert len(ledger.rows) == n1


def test_cancelled_setups_not_emitted_to_ledger_by_default():
    ledger = _DummyLedger()
    worker = OneModelWorker(
        ledger=ledger,
        config=StrategyConfig(strict_video_mode=True),
        policy_gate=_AllowAllPolicyGate(),
        darwin_router=None,
        jsonl_ledger_path="",
    )
    assert worker.emit_cancelled_to_ledger is False
