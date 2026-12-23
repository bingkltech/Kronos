"""Unit tests for scripts/neon_paper_daemon.py (BOT-05 NEON-5 & BOT-06 NEON-6 24/7 PAPER daemon)."""

from decimal import Decimal
import datetime

from ledger.writer import UnifiedLedgerWriter
from scripts.neon_paper_daemon import NeonPaperEngine, run_cycle


def _make_candles(n: int = 80, base: float = 100.0, step: float = 0.25):
    start = datetime.datetime(2026, 12, 1, 0, 0, tzinfo=datetime.timezone.utc)
    out = []
    px = base
    for i in range(n):
        ts = (start + datetime.timedelta(hours=i)).isoformat()
        o = px
        c = px + step
        out.append({"timestamp": ts, "open": o, "high": max(o, c) + 0.3, "low": min(o, c) - 0.3, "close": c, "volume": 1000.0})
        px = c
    return out


def test_neon_paper_daemon_seeds_closed_bar_and_no_duplicates(tmp_path):
    ledger = UnifiedLedgerWriter(db_path=str(tmp_path / "utl.db"), start_async_worker=False)
    n5 = NeonPaperEngine("NEON_5", ledger, equity_usd=Decimal("200.00"))
    n6 = NeonPaperEngine("NEON_6", ledger, equity_usd=Decimal("200.00"), min_adx_floor=22.0, max_cost_ratio_pct=Decimal("8.0"))
    candles = _make_candles(80)

    # First cycle only seeds watermark (zero fake history replay)
    res1 = run_cycle([n5, n6], fetcher=lambda sym, lim: candles, symbols=["BTCUSDT", "LINKUSDT"])
    assert res1["events"] == 0
    assert n5.last_seen_ts["BTCUSDT"] == candles[-2]["timestamp"]  # stripped forming bar candles[-1]

    # Re-running with same candles emits 0 duplicate events
    res2 = run_cycle([n5, n6], fetcher=lambda sym, lim: candles, symbols=["BTCUSDT", "LINKUSDT"])
    assert res2["events"] == 0
    ledger.close()


def test_neon_paper_engine_applies_fees_and_slippage_decimal(tmp_path):
    ledger = UnifiedLedgerWriter(db_path=str(tmp_path / "utl2.db"), start_async_worker=False)
    eng = NeonPaperEngine("NEON_5", ledger, equity_usd=Decimal("200.00"))
    eng.positions["BTCUSDT"] = {
        "side": "LONG",
        "entry_d": Decimal("100.00"),
        "sl_d": Decimal("98.00"),
        "tp_d": Decimal("105.00"),
        "risk_dist_d": Decimal("2.00"),
        "qty_d": Decimal("1.00"),
        "opened_at": "2026-12-01T10:00:00+00:00",
        "bars_held": 2,
        "be_locked": False,
        "macro_regime": "BULLISH",
        "entry_adx": 25.0,
    }
    cfg = {"maker_fee_rate": 0.0002, "taker_fee_rate": 0.00045, "slippage_bps": 2.0}
    rec = eng._close_position(
        "BTCUSDT",
        {"timestamp": "2026-12-01T12:00:00+00:00", "close": 98.0},
        Decimal("98.00"),
        "STOP_LOSS",
        is_maker_exit=False,
        cfg=cfg,
    )
    assert Decimal(rec["net_pnl"]) < Decimal("-2.00")  # Gross -$2.00 minus maker entry + taker exit + 2bps slip
    assert Decimal(rec["fees_paid"]) > Decimal("0")
    assert Decimal(rec["market_regime_snapshot"]["slippage_usd"]) > Decimal("0")
    ledger.flush()
    assert ledger.query_trades(bot_id="NEON_5", limit=5)[0]["trade_id"] == rec["trade_id"]
    ledger.close()
