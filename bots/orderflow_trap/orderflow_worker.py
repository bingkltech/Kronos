"""
bots/orderflow_trap/orderflow_worker.py — Kronos Worker for BOT-12 (Double Failed Buyer & HVN Absorption).

Integrates:
- Darwin natural-selection asset routing (`DarwinFileSnapshotRouter`, MICRO plane `BotSpecies.STALKING_TIGER`).
- APHA policy gating (`AphaPolicyGate`).
- Fail-closed AWS-only LIVE execution guard (AGENTS.md Invariant #8).
- Dual ledger reporting: SQLite WAL `unified_trade_ledger.db` + JSONL `unified_trades_ledger.jsonl` (Paper Trade Table).
"""

from __future__ import annotations

import datetime
from decimal import Decimal
import json
import logging
import os
from typing import Any, Callable, Dict, List, Optional, Sequence
import uuid

import pandas as pd

from bots.kronos_signal_worker import AphaPolicyGate
from bots.orderflow_trap.agg_bubble_detector import Bar5m, VolumeBubble, ZERO, df_to_bars, to_dec
from bots.orderflow_trap.orderflow_fsm import (
    OrderflowConfig,
    OrderflowEvent,
    OrderflowFSM,
    OrderflowSetup,
)
from ledger.writer import UnifiedLedgerWriter
from src.quant.darwin.live_arena_daemon import DarwinFileSnapshotRouter
from src.quant.darwin.models import AssetStage, BotSpecies

logger = logging.getLogger("kronos.bots.orderflow_worker")
DEFAULT_BOT12_FALLBACK = ("ENAUSDT", "AAVEUSDT", "XRPUSDT")


class OrderflowTrapWorker:
    """Standalone Kronos worker for BOT-12 (Orderflow Double-Failure & HVN Absorption)."""

    def __init__(
        self,
        ledger: UnifiedLedgerWriter,
        config: Optional[OrderflowConfig] = None,
        policy_gate: Optional[AphaPolicyGate] = None,
        darwin_router: Optional[DarwinFileSnapshotRouter] = None,
        bot_id: str = "orderflow_trap",
        mode: str = "PAPER",
        account_equity: Decimal = Decimal("10000"),
        live_executor: Optional[Callable[[Dict[str, Any]], Dict[str, Any]]] = None,
        jsonl_ledger_path: Optional[str] = None,
    ):
        self.mode = mode.upper()
        if self.mode not in ("PAPER", "LIVE"):
            raise ValueError(f"Unsupported mode '{mode}'. Must be PAPER or LIVE.")
        if self.mode == "LIVE":
            instance_tag = os.getenv("KRONOS_INSTANCE_TAG", "PC").upper()
            if instance_tag != "AWS":
                raise PermissionError(
                    f"Fail-closed: LIVE execution forbidden on KRONOS_INSTANCE_TAG={instance_tag} (requires AWS)."
                )

        self.ledger = ledger
        self.config = config or OrderflowConfig()
        self.policy_gate = policy_gate or AphaPolicyGate()
        self.darwin_router = darwin_router or DarwinFileSnapshotRouter("data/darwin_arena_state.json")
        self.bot_id = bot_id
        self.account_equity = to_dec(account_equity)
        self.live_executor = live_executor
        self.jsonl_ledger_path = jsonl_ledger_path or os.path.join("data", "unified_trades_ledger.jsonl")

        self._fsms: Dict[str, OrderflowFSM] = {}
        self._last_bar_ts: Dict[str, str] = {}
        self.event_log: List[OrderflowEvent] = []

    def get_fsm(self, symbol: str) -> OrderflowFSM:
        sym = symbol.upper()
        if sym not in self._fsms:
            self._fsms[sym] = OrderflowFSM(sym, self.config)
        return self._fsms[sym]

    def get_darwin_assets(
        self,
        fallback_symbols: Sequence[str] = DEFAULT_BOT12_FALLBACK,
        exclude_symbols: Sequence[str] = (),
    ) -> List[str]:
        """Pull active EXECUTION_RING symbols from Darwin pool, preferring symbols not claimed by other bots."""
        excluded = {s.upper() for s in exclude_symbols}
        snap = self.darwin_router._load() if self.darwin_router is not None else None
        if snap and isinstance(snap.get("slots"), list):
            ring = [
                str(r["symbol"]).upper()
                for r in snap["slots"]
                if r.get("symbol") and r.get("stage") == AssetStage.EXECUTION_RING.value
            ]
            unique = [s for s in ring if s not in excluded]
            if unique:
                return unique
            if ring:
                return ring
        return [s.upper() for s in fallback_symbols if s.upper() not in excluded] or [s.upper() for s in fallback_symbols]

    def _darwin_habitat_ok(self, symbol: str, proposed_side: Optional[str] = None) -> bool:
        if self.darwin_router is None:
            return True
        decision = self.darwin_router.evaluate_habitat(symbol, BotSpecies.STALKING_TIGER, proposed_side=proposed_side)
        return bool(decision.approved)

    def _mirror_to_paper_table_jsonl(
        self,
        setup: OrderflowSetup,
        trade_rec: Dict[str, Any],
        fees: Decimal,
        net_pnl: Decimal,
        net_pnl_pct: Decimal,
    ) -> None:
        if not self.jsonl_ledger_path:
            return
        try:
            os.makedirs(os.path.dirname(os.path.abspath(self.jsonl_ledger_path)), exist_ok=True)
            notional = (setup.entry_price * setup.position_size).quantize(Decimal("0.0001"))
            outcome = "WIN" if net_pnl > ZERO else ("LOSS" if net_pnl < ZERO else "EVEN")
            record = {
                "trade_id": trade_rec["trade_id"],
                "bot_id": "ORDERFLOW_TRAP",
                "bot_label": "BOT-12 ORDERFLOW",
                "execution_mode": self.mode,
                "provenance": "LIVE" if self.mode == "LIVE" else "REALISTIC_PAPER",
                "symbol": setup.symbol,
                "side": "SELL" if setup.mode.side == "SHORT" else "BUY",
                "direction": setup.mode.side,
                "entry_price": str(setup.entry_price),
                "exit_price": str(setup.exit_price),
                "quantity": str(setup.position_size),
                "notional_usd": str(notional),
                "fee_usd": str(fees),
                "slippage_usd": "0",
                "gross_pnl_usd": str((net_pnl + fees).quantize(Decimal("0.000001"))),
                "realized_pnl_usd": str(net_pnl),
                "return_pct": str((net_pnl_pct * Decimal("100")).quantize(Decimal("0.0001"))),
                "outcome": outcome,
                "exit_reason": trade_rec["exit_reason"],
                "entry_time": trade_rec["timestamp_open"],
                "close_time": trade_rec["timestamp_close"],
                "timestamp_ms": int(datetime.datetime.now(datetime.timezone.utc).timestamp() * 1000),
                "strategy_archetype": setup.mode.value,
                "meta": {"attribution_tags": list(setup.tags), "trap_count": setup.trap_count},
            }
            with open(self.jsonl_ledger_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(record) + "\n")
        except Exception as exc:
            logger.debug("BOT-12 JSONL paper table mirror skipped: %s", exc)

    def _emit_closed_trade(self, fsm: OrderflowFSM, setup: OrderflowSetup, exit_event: str, regime: str) -> str:
        fees, net_pnl, net_pnl_pct = fsm.compute_trade_pnl(setup, self.account_equity)
        self.account_equity = (self.account_equity + net_pnl).quantize(Decimal("0.000001"))
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        trade_rec = {
            "trade_id": setup.setup_id or str(uuid.uuid4()),
            "timestamp_open": setup.opened_at or now_iso,
            "timestamp_close": setup.closed_at or now_iso,
            "bot_id": self.bot_id,
            "mode": self.mode,
            "strategy_tag": setup.mode.value,
            "symbol": setup.symbol,
            "side": setup.mode.side,
            "entry_price": str(setup.entry_price),
            "exit_price": str(setup.exit_price),
            "position_size": str(setup.position_size),
            "fees_paid": str(fees),
            "slippage_bps": str(self.config.slippage_bps),
            "net_pnl": str(net_pnl),
            "net_pnl_pct": str(net_pnl_pct),
            "exit_reason": exit_event,
            "market_regime_snapshot": {
                "regime": regime,
                "level": str(setup.level),
                "trap_count": setup.trap_count,
                "attribution_tags": list(setup.tags),
            },
        }
        tid = self.ledger.enqueue_trade(trade_rec)
        self._mirror_to_paper_table_jsonl(setup, trade_rec, fees, net_pnl, net_pnl_pct)
        return tid

    def step_bars(
        self,
        symbol: str,
        bars: Sequence[Bar5m],
        bubbles: Optional[Sequence[VolumeBubble]] = None,
        regime: str = "MICRO_ORDERFLOW",
    ) -> List[OrderflowEvent]:
        """Advance BOT-12 FSM on a 5m bar window (APHA & Darwin gated for new entries)."""
        fsm = self.get_fsm(symbol)
        weight_mult = Decimal("1.0")
        if not fsm.has_active_setup:
            allowed, weight_mult, _, reason = self.policy_gate.evaluate(
                bot_id=self.bot_id, strategy_tag="ORDERFLOW_TRAP", regime=regime, symbol=symbol
            )
            if not allowed:
                logger.info("APHA vetoed BOT-12 on %s: %s", symbol, reason)
                return []
            if not self._darwin_habitat_ok(symbol):
                logger.info("Darwin habitat vetoed BOT-12 on %s", symbol)
                return []

        events = fsm.on_bars_window(bars, self.account_equity, bubbles=bubbles, weight_multiplier=weight_mult)
        for ev in events:
            self.event_log.append(ev)
            if ev.event_type in ("ORDERFLOW_FAILED_BUYER_SHORT", "ORDERFLOW_HVN_ABSORPTION_LONG") and self.mode == "LIVE":
                if self.live_executor is not None and fsm.active_setup is not None:
                    self.live_executor(
                        {
                            "action": "PLACE_MARKET_BRACKET",
                            "symbol": fsm.symbol,
                            "side": fsm.active_setup.mode.side,
                            "entry_price": str(fsm.active_setup.entry_price),
                            "stop_loss": str(fsm.active_setup.stop_loss),
                            "take_profit": str(fsm.active_setup.take_profit),
                            "position_size": str(fsm.active_setup.position_size),
                            "setup_id": fsm.active_setup.setup_id,
                        }
                    )
            elif ev.event_type in ("CLOSED_TP", "CLOSED_SL") and fsm.completed_setups:
                setup = fsm.completed_setups[-1]
                if setup.setup_id == ev.setup_id:
                    self._emit_closed_trade(fsm, setup, ev.event_type, regime)
        return events

    def replay_df(self, symbol: str, df_5m: pd.DataFrame, regime: str = "MICRO_ORDERFLOW") -> List[OrderflowEvent]:
        """Zero-lookahead chronological replay across a 5m OHLCV DataFrame (for backtests/tests)."""
        bars = df_to_bars(df_5m)
        all_events: List[OrderflowEvent] = []
        for end_idx in range(6, len(bars) + 1):
            all_events.extend(self.step_bars(symbol, bars[:end_idx], regime=regime))
        return all_events

    def step_incremental_df(self, symbol: str, df_5m: pd.DataFrame, regime: str = "MICRO_ORDERFLOW") -> List[OrderflowEvent]:
        """
        O(1) incremental 24/7 runner: only evaluates newly closed 5m bars since `_last_bar_ts[symbol]`.
        Eliminates O(N^2) full-history re-replay and duplicate trade emissions.
        """
        sym = symbol.upper()
        bars = df_to_bars(df_5m)
        if len(bars) < 6:
            return []
        last_ts = self._last_bar_ts.get(sym)
        if last_ts is None:
            # First cycle: seed only the latest bar window (O(1))
            self._last_bar_ts[sym] = bars[-1].timestamp
            return self.step_bars(sym, bars[-24:], regime=regime)

        new_indices = [i for i, b in enumerate(bars) if b.timestamp > last_ts]
        if not new_indices:
            return []

        events: List[OrderflowEvent] = []
        for idx in new_indices:
            start = max(0, idx - 23)
            events.extend(self.step_bars(sym, bars[start : idx + 1], regime=regime))
        self._last_bar_ts[sym] = bars[-1].timestamp
        return events
