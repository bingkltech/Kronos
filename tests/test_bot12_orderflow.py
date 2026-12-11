"""
tests/test_bot12_orderflow.py — Unit & Replay Tests for BOT-12 (Orderflow Double-Trap & HVN Absorption).
"""

from __future__ import annotations

from decimal import Decimal
import json
import os
import pandas as pd
import pytest

from bots.orderflow_trap import (
    Bar5m,
    OrderflowConfig,
    OrderflowFSM,
    OrderflowStatus,
    OrderflowTrapWorker,
    TrapMode,
    VolumeBubble,
    detect_double_failure,
)
from ledger.writer import UnifiedLedgerWriter
from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter


def _bar(idx: int, o: str, h: str, l: str, c: str, v: str = "100") -> Bar5m:
    return Bar5m(
        index=idx,
        timestamp=f"2026-01-01T00:{idx:02d}:00Z",
        open=Decimal(o),
        high=Decimal(h),
        low=Decimal(l),
        close=Decimal(c),
        volume=Decimal(v),
        buy_vol=Decimal(v) / Decimal("2"),
        sell_vol=Decimal(v) / Decimal("2"),
    )


def test_double_failed_buyer_short_to_3r_tp(tmp_path):
    """Verify Video 2 Short: >=2 big buyers trapped at 5m swing low -> SHORT -> 3.0R TP -> dual ledger."""
    db_path = str(tmp_path / "utl_bot12.db")
    jsonl_path = str(tmp_path / "utl_bot12.jsonl")
    ledger = UnifiedLedgerWriter(db_path=db_path, start_async_worker=False)
    cfg = OrderflowConfig(risk_pct=Decimal("0.01"), reward_multiple=Decimal("3.0"), max_sl_pct=Decimal("0.10"))
    worker = OrderflowTrapWorker(ledger=ledger, config=cfg, account_equity=Decimal("10000"), jsonl_ledger_path=jsonl_path)

    bars = [
        _bar(0, "105", "106", "100", "101"),
        _bar(1, "101", "102", "99", "100"),
        _bar(2, "100", "101", "98", "99"),
        _bar(3, "99", "101", "98.5", "100"),
        _bar(4, "100", "101", "98", "99"),
        _bar(5, "99", "100", "96", "96.5"),  # Breaks below 5m swing low (98)
    ]
    bubbles = [
        VolumeBubble(1, "2026-01-01T00:01:00Z", Decimal("98.5"), Decimal("250"), Decimal("20"), True, "BIG BUYER #1"),
        VolumeBubble(4, "2026-01-01T00:04:00Z", Decimal("98.8"), Decimal("280"), Decimal("25"), True, "BIG BUYER #2"),
    ]
    ev = worker.step_bars("ENAUSDT", bars, bubbles=bubbles)
    assert [e.event_type for e in ev] == ["ORDERFLOW_FAILED_BUYER_SHORT"]
    fsm = worker.get_fsm("ENAUSDT")
    assert fsm.has_active_setup
    tp = fsm.active_setup.take_profit

    # Price flushes through 3.0R TP
    bars.append(_bar(6, "96.5", "97", str(tp - Decimal("1")), str(tp)))
    ev2 = worker.step_bars("ENAUSDT", bars)
    assert [e.event_type for e in ev2] == ["CLOSED_TP"]
    assert not fsm.has_active_setup

    ledger.flush()
    rows = ledger.query_trades(bot_id="orderflow_trap")
    assert len(rows) == 1 and rows[0]["outcome"] == "WIN"
    # Verify Paper Trade Table JSONL mirror
    lines = (tmp_path / "utl_bot12.jsonl").read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) == 1
    rec = json.loads(lines[0])
    assert rec["bot_id"] == "ORDERFLOW_TRAP" and rec["bot_label"] == "BOT-12 ORDERFLOW"
    ledger.close()


def test_hvn_absorption_long_mirror():
    """Verify Video 1 Long mirror: >=2 big sellers absorbed at HVN -> LONG signal."""
    bubbles = [
        VolumeBubble(1, "t1", Decimal("100.2"), Decimal("20"), Decimal("300"), True, "BIG SELLER #1"),
        VolumeBubble(2, "t2", Decimal("100.0"), Decimal("25"), Decimal("310"), True, "BIG SELLER #2"),
    ]
    sig = detect_double_failure(
        level=Decimal("100.0"),
        bubbles=bubbles,
        last_price=Decimal("101.5"),
        mode=TrapMode.HVN_ABSORPTION_LONG,
        tolerance=Decimal("1.0"),
        min_trap_prints=2,
        confirm_offset=Decimal("0.5"),
    )
    assert sig is not None
    assert sig.mode is TrapMode.HVN_ABSORPTION_LONG
    assert sig.trap_count == 2


def test_bot12_darwin_pool_and_aws_live_guard(tmp_path):
    """Verify Darwin EXECUTION_RING asset routing and fail-closed AWS-only LIVE guard."""
    darwin_file = tmp_path / "darwin_arena_state.json"
    darwin_file.write_text(
        json.dumps(
            {
                "enforcement_active": True,
                "slots": [
                    {"symbol": "ENAUSDT", "stage": "EXECUTION_RING", "cell_micro": "CELL_A_TREND"},
                    {"symbol": "AAVEUSDT", "stage": "EXECUTION_RING", "cell_micro": "CELL_A_TREND"},
                ],
            }
        ),
        encoding="utf-8",
    )
    ledger = UnifiedLedgerWriter(db_path=str(tmp_path / "utl_d12.db"), start_async_worker=False)
    router = DarwinFileSnapshotRouter(state_path=str(darwin_file), max_age_sec=3600.0)
    worker = OrderflowTrapWorker(ledger=ledger, darwin_router=router)
    assert worker.get_darwin_assets(exclude_symbols=["ENAUSDT"]) == ["AAVEUSDT"]

    old_tag = os.environ.pop("KRONOS_INSTANCE_TAG", None)
    try:
        with pytest.raises(PermissionError):
            OrderflowTrapWorker(ledger=ledger, mode="LIVE")
    finally:
        if old_tag is not None:
            os.environ["KRONOS_INSTANCE_TAG"] = old_tag
        ledger.close()
