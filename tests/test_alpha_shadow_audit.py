"""
tests/test_alpha_shadow_audit.py — Unit tests for Counterfactual Shadow Audit Engine.
"""

from __future__ import annotations

from decimal import Decimal
import json
import sqlite3

from flask import Flask

from src.quant.alpha.shadow_audit import (
    audit_recorded_forward,
    audit_walk_forward_replay,
    evaluate_counterfactual_series,
)
from webui.alpha_blueprint import AlphaDashboardRuntime, create_alpha_blueprint


def _init_ledger(db_path: str) -> sqlite3.Connection:
    conn = sqlite3.connect(db_path)
    conn.execute(
        """
        CREATE TABLE unified_trade_ledger (
            trade_id TEXT PRIMARY KEY,
            timestamp_open TEXT,
            timestamp_close TEXT,
            bot_id TEXT,
            mode TEXT,
            strategy_tag TEXT,
            symbol TEXT,
            side TEXT,
            entry_price REAL,
            exit_price REAL,
            position_size REAL,
            fees_paid REAL,
            slippage_bps REAL,
            net_pnl REAL,
            net_pnl_pct REAL,
            outcome TEXT,
            win_reason TEXT,
            loss_reason TEXT,
            market_regime_snapshot TEXT,
            ollama_cluster_id TEXT,
            apha_processed INTEGER
        )
        """
    )
    conn.commit()
    return conn


def test_evaluate_counterfactual_series_decimal_and_gates():
    # Insufficient sample gate
    small = [(Decimal("10.0"), Decimal("12.0"), Decimal("1.2"))] * 5
    res_small = evaluate_counterfactual_series(small, min_trades_for_gate=30)
    assert res_small["promotion_gate"]["status"] == "INSUFFICIENT_SAMPLE"
    assert res_small["delta_pnl_usd"] == "10.0000"

    # Passing canary gate (30 trades: 15 losers vetoed, 15 winners boosted 1.2x)
    rows = []
    for _ in range(15):
        rows.append((Decimal("-10.00"), Decimal("0.00"), Decimal("0.0000")))
        rows.append((Decimal("15.00"), Decimal("18.00"), Decimal("1.2000")))
    res_pass = evaluate_counterfactual_series(rows, min_trades_for_gate=30)
    assert res_pass["promotion_gate"]["status"] == "PASS_SHADOW_READY_FOR_CANARY"
    assert res_pass["vetoed_count"] == 15
    assert res_pass["veto_savings_usd"] == "150.0000"
    assert res_pass["boosted_count"] == 15
    assert res_pass["boosted_delta_usd"] == "45.0000"
    assert Decimal(res_pass["delta_pnl_usd"]) == Decimal("195.0000")

    # Failing gate when Alpha degrades PnL (boosts losers, vetoes winners)
    bad_rows = []
    for _ in range(15):
        bad_rows.append((Decimal("10.00"), Decimal("0.00"), Decimal("0.0000")))
        bad_rows.append((Decimal("-5.00"), Decimal("-6.50"), Decimal("1.3000")))
    res_fail = evaluate_counterfactual_series(bad_rows, min_trades_for_gate=30)
    assert res_fail["promotion_gate"]["status"] == "FAIL_SHADOW_GATE"


def test_audit_recorded_forward_shadow_and_applied_multipliers(tmp_path):
    db_path = str(tmp_path / "ledger.db")
    s1_path = str(tmp_path / "sleeve1.json")
    conn = _init_ledger(db_path)

    # 1. Shadow trade (BOT-11): raw=-20, shadow_mult=0.25 -> alpha=-5 (saves +15)
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "T-BOT11-1", "2026-12-21T10:00:00+00:00", "2026-12-21T11:00:00+00:00",
            "one_model_mtf_fvg", "PAPER", "ENTRY_PATH_B_4H_CHAIN", "BTCUSDT", "LONG",
            100000.0, 99000.0, 0.02, 0.5, 2.0, -20.0, -0.01, "LOSS", "", "",
            json.dumps({"alpha_shadow_multiplier": "0.2500", "alpha_shadow_verdict": "REDUCE"}),
            None, 0,
        ),
    )
    # 2. Applied trade (ALPHA_SLEEVE_1): logged net_pnl=12.0 with applied mult=1.2 -> raw=10.0, alpha=12.0 (+2)
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "T-S1-1", "2026-12-21T11:00:00+00:00", "2026-12-21T12:00:00+00:00",
            "ALPHA_SLEEVE_1", "PAPER", "DONCHIAN_VOL_PARITY_20_30_40", "ETHUSDT", "SHORT",
            3000.0, 2900.0, 0.12, 0.2, 6.0, 12.0, 1.2, "WIN", "", "",
            json.dumps({"alpha_multiplier": "1.2000", "realism_version": "v2_sleeve1"}),
            None, 0,
        ),
    )
    # 3. Uninstrumented legacy trade (ignored in Track A)
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "T-OLD-1", "2026-12-20T09:00:00+00:00", "2026-12-20T10:00:00+00:00",
            "orderflow_trap", "PAPER", "TRAP", "SOLUSDT", "LONG",
            100.0, 98.0, 1.0, 0.1, 2.0, -2.0, -0.02, "LOSS", "", "", "{}", None, 0,
        ),
    )
    conn.commit()
    conn.close()

    # JSON state has duplicate T-S1-1 (must be deduped) + 1 fresh trade T-S1-2 (alpha=5, mult=0.5 -> raw=10)
    with open(s1_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "closed_trades": [
                    {"trade_id": "T-S1-1", "alpha_multiplier": "1.2000", "net_pnl_usd": "12.0"},
                    {"trade_id": "T-S1-2", "alpha_multiplier": "0.5000", "net_pnl_usd": "5.0"},
                ]
            },
            f,
        )

    res = audit_recorded_forward(ledger_db_path=db_path, sleeve1_state_path=s1_path, min_trades_for_gate=3)
    assert res["trades"] == 3
    # Raw: -20 + 10 + 10 = 0.0000; Alpha: -5 + 12 + 5 = 12.0000
    assert res["raw_net_pnl_usd"] == "0.0000"
    assert res["alpha_net_pnl_usd"] == "12.0000"
    assert res["delta_pnl_usd"] == "12.0000"
    assert set(res["by_bot"].keys()) == {"ALPHA_SLEEVE_1", "one_model_mtf_fvg"}


def test_audit_walk_forward_replay_strictly_causal_and_reduces_bleeder_loss(tmp_path):
    db_path = str(tmp_path / "wf.db")
    conn = _init_ledger(db_path)
    # 35 sequential heavy losses on a bleeding bot/symbol -> causal learner must learn to reduce/veto later losses
    for i in range(35):
        h = i % 24
        day = 1 + (i // 24)
        ts_open = f"2026-11-{day:02d}T{h:02d}:00:00+00:00"
        ts_close = f"2026-11-{day:02d}T{h:02d}:30:00+00:00"
        conn.execute(
            "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                f"BLEED-{i:03d}", ts_open, ts_close,
                "BLEED_BOT", "PAPER", "BAD_STRAT", "DOGEUSDT", "LONG",
                0.20, 0.19, 500.0, 0.1, 2.0, -5.0, -0.05, "LOSS", "", "", "{}", None, 0,
            ),
        )
    conn.commit()
    conn.close()

    res = audit_walk_forward_replay(ledger_db_path=db_path, min_trades_for_gate=30)
    assert res["trades"] == 35
    # Raw loses -175.00; Alpha must lose strictly less (positive delta & some vetoes/scale-downs)
    assert Decimal(res["raw_net_pnl_usd"]) == Decimal("-175.0000")
    assert Decimal(res["alpha_net_pnl_usd"]) > Decimal(res["raw_net_pnl_usd"])
    assert Decimal(res["delta_pnl_usd"]) > Decimal("0")
    assert res["vetoed_count"] > 0 or res["scaled_down_count"] > 0


def test_audit_walk_forward_quarantines_legacy_blowups(tmp_path):
    db_path = str(tmp_path / "blowup.db")
    conn = _init_ledger(db_path)
    # 1 legacy >$1k blowup (no realism_version) + 1 normal legacy + 1 realistic v2 >$1k
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "LEGACY-BLOWUP", "2026-11-01T00:00:00+00:00", "2026-11-01T01:00:00+00:00",
            "one_model_mtf_fvg", "PAPER", "OLD", "BTCUSDT", "LONG",
            90000.0, 88000.0, 10.0, 10.0, 2.0, -50000.0, -0.02, "LOSS", "", "", "{}", None, 0,
        ),
    )
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "NORMAL-1", "2026-11-01T02:00:00+00:00", "2026-11-01T03:00:00+00:00",
            "one_model_mtf_fvg", "PAPER", "OLD", "BTCUSDT", "LONG",
            90000.0, 90500.0, 0.02, 0.2, 2.0, 10.0, 0.005, "WIN", "", "", "{}", None, 0,
        ),
    )
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "V2-LARGE", "2026-11-01T04:00:00+00:00", "2026-11-01T05:00:00+00:00",
            "ALPHA_SLEEVE_1", "PAPER", "DONCHIAN", "BTCUSDT", "SHORT",
            90000.0, 88000.0, 1.0, 1.0, 6.0, 1500.0, 0.02, "WIN", "", "",
            json.dumps({"realism_version": "v2_sleeve1"}), None, 0,
        ),
    )
    conn.commit()
    conn.close()

    res_clean = audit_walk_forward_replay(ledger_db_path=db_path, exclude_legacy_blowups=True)
    assert res_clean["quarantined_legacy_blowups"] == 1
    assert res_clean["trades"] == 2
    assert res_clean["raw_net_pnl_usd"] == "1510.0000"

    res_all = audit_walk_forward_replay(ledger_db_path=db_path, exclude_legacy_blowups=False)
    assert res_all["quarantined_legacy_blowups"] == 0
    assert res_all["trades"] == 3


def test_cross_bot_symbol_isolation_and_cancelled_filter(tmp_path):
    from src.quant.alpha.sovereign_learner import AlphaSovereignLearner
    from src.quant.alpha.schemas import AlphaAction, FleetTradeRecord, STATE_DIM, TradeProvenance
    from src.quant.darwin.models import RegimeCell

    # 1. Cross-bot symbol isolation: heavy losses on BOT_A|SOLUSDT must NOT hard-veto BOT_B|SOLUSDT
    sov = AlphaSovereignLearner(memory_path="")
    zvec = tuple(0.0 for _ in range(STATE_DIM))
    recs = []
    for i in range(30):
        recs.append(
            FleetTradeRecord(
                record_id=f"A-SOL-{i}",
                bot_id="BOT_A",
                symbol="SOLUSDT",
                basket="L1_ALT",
                provenance=TradeProvenance.REALISTIC_PAPER,
                strategy_archetype="SCALP",
                regime_cell=RegimeCell.CELL_A_TREND,
                liquidity_tier="TIER1_MAJOR",
                entry_bar_idx=i,
                exit_bar_idx=i + 1,
                entry_ts_ms=1700000000000 + i * 3600_000,
                exit_ts_ms=1700000000000 + i * 3600_000 + 60_000,
                side="BUY",
                action_taken=AlphaAction.ENTER_LONG,
                entry_price=Decimal("100"),
                exit_price=Decimal("95"),
                stop_loss=Decimal("95"),
                take_profit=Decimal("110"),
                notional_usd=Decimal("100"),
                expected_slippage_pct=Decimal("0"),
                realized_slippage_pct=Decimal("0"),
                fee_pct=Decimal("0"),
                net_return_pct=Decimal("-0.05"),
                state_vector=zvec,
            )
        )
    sov.ingest_records(recs)
    alloc_a = sov.recommend_risk_multiplier("BOT_A", "SCALP", "SOLUSDT", "LONG", utc_hour=12)
    alloc_b = sov.recommend_risk_multiplier("BOT_B", "DONCHIAN", "SOLUSDT", "SHORT", utc_hour=12)
    assert alloc_a["verdict"] == "VETO_PROVEN_BLEEDER"
    assert Decimal(alloc_a["multiplier"]) == Decimal("0.0000")
    assert alloc_b["verdict"] != "VETO_PROVEN_BLEEDER"
    assert Decimal(alloc_b["multiplier"]) >= Decimal("0.5000")

    # 2. Unfilled CANCELLED_* / EXPIRED_* zero-PnL rows excluded from Track B
    db_path = str(tmp_path / "cancel.db")
    conn = _init_ledger(db_path)
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "CANC-1", "2026-11-01T00:00:00+00:00", "2026-11-01T01:00:00+00:00",
            "one_model_mtf_fvg", "PAPER", "CANCELLED_PREFILL_2R", "BTCUSDT", "LONG",
            90000.0, 90000.0, 0.01, 0.0, 0.0, 0.0, 0.0, "CANCELLED", "", "", "{}", None, 0,
        ),
    )
    conn.execute(
        "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            "EXEC-1", "2026-11-01T02:00:00+00:00", "2026-11-01T03:00:00+00:00",
            "one_model_mtf_fvg", "PAPER", "ENTRY_PATH_B_4H_CHAIN", "BTCUSDT", "LONG",
            90000.0, 91000.0, 0.01, 0.1, 2.0, 10.0, 0.01, "WIN", "", "", "{}", None, 0,
        ),
    )
    conn.commit()
    conn.close()
    res = audit_walk_forward_replay(ledger_db_path=db_path)
    assert res["trades"] == 1


def test_alpha_shadow_audit_api_endpoint(tmp_path):
    rt = AlphaDashboardRuntime(data_dir=str(tmp_path), auto_start_worker=False)
    app = Flask(__name__)
    app.register_blueprint(create_alpha_blueprint(runtime=rt, auto_start_worker=False))
    client = app.test_client()

    resp = client.get("/api/alpha/shadow-audit?min_trades=10")
    assert resp.status_code == 200
    body = resp.get_json()
    assert "recorded_forward" in body
    assert "walk_forward_replay" in body
    assert "equal_notional" in body["walk_forward_replay"]
    assert body["recorded_forward"]["promotion_gate"]["min_trades_required"] == 10


def test_regime_conditioned_side_isolation_and_equal_notional_mirage(tmp_path):
    from src.quant.alpha.sovereign_learner import AlphaSovereignLearner
    from src.quant.alpha.schemas import AlphaAction, FleetTradeRecord, STATE_DIM, TradeProvenance
    from src.quant.darwin.models import RegimeCell

    # 1. BEAR market LONG losses must NOT throttle BULL market LONG entries
    sov = AlphaSovereignLearner(memory_path="")
    zvec = tuple(0.0 for _ in range(STATE_DIM))
    bear_longs = [
        FleetTradeRecord(
            record_id=f"BL-{i}",
            bot_id="MACRO_X",
            symbol="BTCUSDT",
            basket="BTC_BETA",
            provenance=TradeProvenance.REALISTIC_PAPER,
            strategy_archetype="SWING",
            regime_cell=RegimeCell.CELL_A_TREND,
            liquidity_tier="TIER1_MAJOR",
            entry_bar_idx=i,
            exit_bar_idx=i + 1,
            entry_ts_ms=1700000000000 + i * 3600_000,
            exit_ts_ms=1700000000000 + i * 3600_000 + 60_000,
            side="BUY",
            action_taken=AlphaAction.ENTER_LONG,
            entry_price=Decimal("50000"),
            exit_price=Decimal("48000"),
            stop_loss=Decimal("48000"),
            take_profit=Decimal("54000"),
            notional_usd=Decimal("100"),
            expected_slippage_pct=Decimal("0"),
            realized_slippage_pct=Decimal("0"),
            fee_pct=Decimal("0"),
            net_return_pct=Decimal("-0.04"),
            state_vector=zvec,
        )
        for i in range(25)
    ]
    sov.ingest_records(bear_longs, macro_regime_lookup=lambda _ts: "BEAR")
    bear_alloc = sov.recommend_risk_multiplier("NEW_BOT", "TREND", "ETHUSDT", "LONG", utc_hour=12, macro_regime="BEAR")
    bull_alloc = sov.recommend_risk_multiplier("NEW_BOT", "TREND", "ETHUSDT", "LONG", utc_hour=12, macro_regime="BULL")
    assert bear_alloc["components"]["side_source"] == "BEAR|LONG"
    assert bull_alloc["components"]["side_source"] == "BULL|LONG"
    assert bull_alloc["components"]["side"] == 1.0
    assert Decimal(bull_alloc["multiplier"]) > Decimal(bear_alloc["multiplier"])

    # 2. Equal-notional Track B catches dollar-sizing mirage
    db_path = str(tmp_path / "mirage.db")
    conn = _init_ledger(db_path)
    # 30 small-return big-dollar losses vetoed + 15 big-return tiny-dollar losses also vetoed
    for i in range(30):
        h = i % 24
        day = 1 + (i // 24)
        conn.execute(
            "INSERT INTO unified_trade_ledger VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                f"M-B-{i}", f"2026-11-{day:02d}T{h:02d}:00:00+00:00", f"2026-11-{day:02d}T{h:02d}:30:00+00:00",
                "SIZER_BOT", "PAPER", "STRAT", "BTCUSDT", "LONG",
                50000.0, 49900.0, 1.0, 0.5, 2.0, -500.0, -0.002, "LOSS", "", "", "{}", None, 0,
            ),
        )
    conn.commit()
    conn.close()
    res = audit_walk_forward_replay(ledger_db_path=db_path, min_trades_for_gate=30)
    assert "equal_notional" in res
    assert res["equal_notional"]["notional_per_trade_usd"] == "100"
    assert res["equal_notional"]["trades"] == 30
    assert Decimal(res["equal_notional"]["delta_pnl_usd"]) > Decimal("0")


def test_bidirectional_funding_realism_and_alpha_swarm_catalog(tmp_path):
    from src.quant.execution_realism import compute_funding_drag_usd

    # Negative 8h funding rate (-0.08% / 8h): SHORT pays positive cost, LONG earns negative drag (credit)
    f_dir = tmp_path / "f_data"
    f_dir.mkdir()
    (f_dir / "shared_binance_funding.json").write_text(
        json.dumps([{"symbol": "SOLUSDT", "lastFundingRate": "-0.00080000"}]),
        encoding="utf-8",
    )
    short_cost = compute_funding_drag_usd(Decimal("1000"), "SHORT", Decimal("8"), "SOLUSDT", data_dir=str(f_dir))
    long_credit = compute_funding_drag_usd(Decimal("1000"), "LONG", Decimal("8"), "SOLUSDT", data_dir=str(f_dir))
    assert short_cost == Decimal("0.800000")
    assert long_credit == Decimal("-0.800000")

    # Verify BOT-13 ALPHA-BRAIN is registered in canonical Swarm catalog
    with open("data/bot_catalog.json", "r", encoding="utf-8") as f:
        cat = json.load(f)
    bot_ids = {b["slot"] for b in cat["bots"]}
    slot_ids = {s["id"] for s in cat["swarm_slots"]}
    assert "BOT-13" in bot_ids
    assert "BOT-13" in slot_ids


def test_dynamic_genome_gradual_rewrite_and_rollback(tmp_path):
    from src.quant.alpha.genome_evolver import AlphaStrategyGenome, DynamicAlphaEvolver

    ev = DynamicAlphaEvolver(state_path=str(tmp_path / "genome.json"), data_dir=str(tmp_path))
    # Simulate a Challenger having won the Purged 2-Fold Arena -> enters at 25% Canary
    chall = AlphaStrategyGenome(
        genome_id="ALPHA_GENOME_G2",
        parent_id=ev.champion.genome_id,
        generation=2,
        w_donchian=0.60,
        w_momentum=0.40,
        donchian_fast_days=16,
        donchian_slow_days=36,
        regime_policy="TREND_ALIGNED",
    ).normalized()
    ev.canary = chall
    ev.canary_weight = Decimal("0.25")
    ev.canary_activated_ts_ms = 1_000

    # 4 profitable forward paper trades -> must step up gradually from 25% -> 50% (NOT 100% yet!)
    wins_4 = [
        {"trade_id": f"FW-{i}", "net_return_pct": "0.012", "exit_time_utc": "2026-12-23T01:00:00+00:00"}
        for i in range(4)
    ]
    tr1 = ev.update_canary_from_forward_trades(wins_4)
    assert tr1 is not None and "STEPPED_UP_50%" in tr1
    assert ev.canary_weight == Decimal("0.50")
    assert ev.champion.genome_id == "ALPHA_GENOME_V1_ANCHOR"

    # 6 more profitable forward paper trades (total 10 >= 10) -> Crowned 100% new Champion!
    wins_10 = wins_4 + [
        {"trade_id": f"FW-{i}", "net_return_pct": "0.010", "exit_time_utc": "2026-12-23T02:00:00+00:00"}
        for i in range(4, 10)
    ]
    tr2 = ev.update_canary_from_forward_trades(wins_10)
    assert tr2 is not None and "CROWNED_NEW_CHAMPION" in tr2
    assert ev.champion.genome_id == "ALPHA_GENOME_G2"
    assert ev.canary is None

    # Test instant self-healing rollback & quarantine if a future Canary bleeds <= -3.0%
    bad = AlphaStrategyGenome(genome_id="ALPHA_GENOME_BAD", generation=3, w_pullback=0.8, w_donchian=0.2).normalized()
    ev.canary = bad
    ev.canary_weight = Decimal("0.25")
    ev.canary_activated_ts_ms = 1_000
    tr3 = ev.update_canary_from_forward_trades(
        [{"trade_id": "BAD-1", "net_return_pct": "-0.035", "exit_time_utc": "2026-12-23T03:00:00+00:00"}]
    )
    assert tr3 is not None and "ROLLED_BACK" in tr3
    assert ev.canary is None
    assert bad.fingerprint() in ev.quarantined_hashes
