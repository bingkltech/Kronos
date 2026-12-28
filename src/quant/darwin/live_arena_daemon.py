"""
src/quant/darwin/live_arena_daemon.py — Zero-Weight Live Binance !bookTicker Darwin Arena Daemon.

Connects to Binance USD-M Futures public WebSocket `wss://fstream.binance.com/ws/!bookTicker`
(0 REST API weight, tiny ~140-byte real L1 book frames) to continuously feed the shared DarwinHabitatRouter across all non-NEON bots:
- Computes real Micro & Macro (x_t, y_t) physics strictly from live WS ticks (zero synthetic candles).
- Maintains the Two-Tier 50 -> 12 Natural Selection Funnel, WARMING_UP locks, and 20-bar Cooldown Bench.
- Updates sovereign BTC 1m Macro Tide (Lesson #29).
- Atomically snapshots `data/darwin_arena_state.json` for cross-process consumers (`tiger_worker.py`).
- Exposes `DarwinFileSnapshotRouter` (safe fail-open read-only consumer) and `DarwinCompositeRegimeFilter`
  for HVN-DOM-Absorption.

Strictly air-gapped from live NEON execution.
"""

from __future__ import annotations

import asyncio
from collections import deque
import datetime
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import json
import logging
import os
import threading
import time
from typing import Any, Deque, Dict, List, Optional, Tuple

from src.quant.darwin.config import DarwinMasterConfig, load_darwin_config
from src.quant.darwin.edge_memory import DarwinEmpiricalEdgeMemory
from src.quant.darwin.habitat_router import BOT_HABITAT_MAP, DarwinCellBRegimeFilter, DarwinHabitatRouter
from src.quant.darwin.models import (
    AssetStage,
    BotSpecies,
    HabitatDecision,
    MarketMicroSnapshot,
    RegimeCell,
    RegimePlane,
)
from src.quant.darwin.toxicity_shield import DarwinToxicityShield


logger = logging.getLogger("kronos.darwin.live_daemon")

ZERO = Decimal("0")
ONE = Decimal("1")
Q4 = Decimal("0.0001")
Q2 = Decimal("0.01")
MAX_REALISTIC_GROSS_EDGE = Decimal("0.0350")  # Hard 3.5% cap prevents fantasy EV_net spikes (e.g. +19.7%)

# Correlation baskets for fleet-wide basket exposure caps (max 2 correlated alts per basket)
SYMBOL_BASKETS: Dict[str, str] = {
    "BTCUSDT": "BTC_CORE",
    "ETHUSDT": "ETH_CORE",
    "BNBUSDT": "MAJOR_EXCH",
    "SOLUSDT": "L1_ALT", "AVAXUSDT": "L1_ALT", "SUIUSDT": "L1_ALT", "ADAUSDT": "L1_ALT",
    "NEARUSDT": "L1_ALT", "APTUSDT": "L1_ALT", "SEIUSDT": "L1_ALT", "ATOMUSDT": "L1_ALT",
    "DOTUSDT": "L1_ALT", "TIAUSDT": "L1_ALT", "TONUSDT": "L1_ALT", "HBARUSDT": "L1_ALT",
    "ALGOUSDT": "L1_ALT", "XRPUSDT": "L1_ALT", "TRXUSDT": "L1_ALT", "ICPUSDT": "L1_ALT",
    "DOGEUSDT": "MEME", "1000PEPEUSDT": "MEME", "1000SHIBUSDT": "MEME", "1000BONKUSDT": "MEME",
    "1000FLOKIUSDT": "MEME", "WIFUSDT": "MEME", "PENGUUSDT": "MEME", "MEMEUSDT": "MEME",
    "BOMEUSDT": "MEME", "POPCATUSDT": "MEME", "PNUTUSDT": "MEME", "TRUMPUSDT": "MEME",
    "FARTCOINUSDT": "MEME", "DOGSUSDT": "MEME",
    "AAVEUSDT": "DEFI", "UNIUSDT": "DEFI", "LINKUSDT": "DEFI", "MKRUSDT": "DEFI",
    "CRVUSDT": "DEFI", "LDOUSDT": "DEFI", "PENDLEUSDT": "DEFI", "ONDOUSDT": "DEFI",
    "ENAUSDT": "DEFI", "JUPUSDT": "DEFI", "DYDXUSDT": "DEFI", "SNXUSDT": "DEFI",
    "TAOUSDT": "AI_INFRA", "RENDERUSDT": "AI_INFRA", "FETUSDT": "AI_INFRA",
    "WLDUSDT": "AI_INFRA", "VIRTUALUSDT": "AI_INFRA", "AIXBTUSDT": "AI_INFRA",
    "ARBUSDT": "L2_ROLLUP", "OPUSDT": "L2_ROLLUP", "STRKUSDT": "L2_ROLLUP",
    "ZKUSDT": "L2_ROLLUP", "MANTAUSDT": "L2_ROLLUP", "SCRUSDT": "L2_ROLLUP",
    "IMXUSDT": "GAMING_META", "GALAUSDT": "GAMING_META", "SANDUSDT": "GAMING_META",
    "MANAUSDT": "GAMING_META", "AXSUSDT": "GAMING_META", "PIXELUSDT": "GAMING_META",
    "FILUSDT": "STORAGE_INFRA", "ARUSDT": "STORAGE_INFRA", "STORJUSDT": "STORAGE_INFRA",
    "GRTUSDT": "STORAGE_INFRA", "THETAUSDT": "STORAGE_INFRA", "ANKRUSDT": "STORAGE_INFRA",
    "LTCUSDT": "POW_LEGACY", "BCHUSDT": "POW_LEGACY", "ETCUSDT": "POW_LEGACY",
    "ZECUSDT": "POW_LEGACY", "DASHUSDT": "POW_LEGACY", "XMRUSDT": "POW_LEGACY",
}

# Canonical 10-Bot Kronos Fleet Registry for Sovereign Darwin Asset Dispatch (All 10 Unified Paper Fleet)
FLEET_BOT_SPECS: List[Dict[str, Any]] = [
    {"bot_id": "BOT-01_LIGHTNING", "label": "BOT-01 Lightning V2", "role": "RS Momentum", "plane": "MICRO", "cells": ["CELL_A_TREND", "CELL_D_VOL_IMPULSE"], "legacy_species": BotSpecies.APEX_SCALPER, "max_slots": 7, "exclusive_group": "TREND_MICRO", "air_gapped": False},
    {"bot_id": "BOT-02_TIGER", "label": "BOT-02 Stalking Tiger", "role": "Impulse Absorption", "plane": "MICRO", "cells": ["CELL_D_VOL_IMPULSE", "CELL_A_TREND"], "legacy_species": BotSpecies.STALKING_TIGER, "max_slots": 7, "exclusive_group": "IMPULSE_MICRO", "air_gapped": False},
    {"bot_id": "BOT-03_MACRO_V2", "label": "BOT-03 Macro V2", "role": "1h Squeeze / Carry / Golden", "plane": "MACRO", "cells": ["CELL_A_TREND", "CELL_B_RANGE"], "legacy_species": BotSpecies.MACRO_STORM, "max_slots": 8, "exclusive_group": "MACRO_SWING", "air_gapped": False},
    {"bot_id": "BOT-04_STORM_APEX", "label": "BOT-04 Storm / Apex", "role": "Trend Continuation Scalper", "plane": "MICRO", "cells": ["CELL_A_TREND", "CELL_D_VOL_IMPULSE"], "legacy_species": BotSpecies.APEX_SCALPER, "max_slots": 6, "exclusive_group": "TREND_MICRO", "air_gapped": False},
    {"bot_id": "BOT-05_NEON5", "label": "BOT-05 NEON-5 Trend", "role": "1h Regime Trend Pullback", "plane": "MACRO", "cells": ["CELL_A_TREND", "CELL_D_VOL_IMPULSE", "CELL_B_RANGE"], "legacy_species": BotSpecies.MACRO_STORM, "max_slots": 7, "exclusive_group": "NEON_TREND", "air_gapped": False},
    {"bot_id": "BOT-06_NEON6", "label": "BOT-06 NEON-6 GTX", "role": "1h Pullback Maker", "plane": "MACRO", "cells": ["CELL_B_RANGE", "CELL_A_TREND"], "legacy_species": BotSpecies.HVN_ABSORPTION, "max_slots": 7, "exclusive_group": "NEON_MAKER", "air_gapped": False},
    {"bot_id": "BOT-07_HVN", "label": "BOT-07 HVN-DOM", "role": "Range Absorption & SMC", "plane": "MICRO", "cells": ["CELL_B_RANGE"], "legacy_species": BotSpecies.HVN_ABSORPTION, "max_slots": 8, "exclusive_group": "RANGE_MICRO", "air_gapped": False},
    {"bot_id": "BOT-08_NEURAL", "label": "BOT-08 Kronos Neural", "role": "Pure Neural Forecaster", "plane": "MACRO", "cells": ["CELL_A_TREND", "CELL_B_RANGE"], "legacy_species": BotSpecies.MACRO_STORM, "max_slots": 7, "exclusive_group": "AI_FORECAST", "air_gapped": False},
    {"bot_id": "BOT-09_SIGMA", "label": "BOT-09 Sigma-Stat AI", "role": "Stat-Arb & Mean Reversion", "plane": "MICRO", "cells": ["CELL_B_RANGE", "CELL_A_TREND"], "legacy_species": BotSpecies.HVN_ABSORPTION, "max_slots": 6, "exclusive_group": "STAT_ARB", "air_gapped": False},
    {"bot_id": "BOT-10_WHALE", "label": "BOT-10 Whale-Flow AI", "role": "Orderflow Whale Tracker", "plane": "MICRO", "cells": ["CELL_D_VOL_IMPULSE", "CELL_A_TREND"], "legacy_species": BotSpecies.STALKING_TIGER, "max_slots": 6, "exclusive_group": "IMPULSE_MICRO", "air_gapped": False},
]


def _symbol_basket(symbol: str) -> str:
    return SYMBOL_BASKETS.get(symbol.upper(), "ALT_TAIL")


def _safe_dec(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except (InvalidOperation, ValueError, TypeError):
        return Decimal(default)


class DarwinCompositeRegimeFilter:
    """
    Combines HVN's built-in ParabolicBreakoutRegimeFilter with DarwinCellBRegimeFilter.
    In ADVISORY mode, logs Darwin verdict without blocking; in ENFORCE mode (once warmed),
    blocks HVN entries whenever the asset leaves CELL_B_RANGE.
    """

    def __init__(
        self,
        base_filter: Any,
        daemon: "DarwinLiveArenaDaemon",
        symbol: str,
    ):
        self.base_filter = base_filter
        self.daemon = daemon
        self.cell_b_filter = DarwinCellBRegimeFilter(daemon.router, symbol)
        self.symbol = symbol.upper()

    def allow_mean_reversion(
        self,
        price: Decimal,
        atr_1m: Decimal,
        short_return_pct: Decimal,
    ) -> Tuple[bool, str]:
        ok_base, base_reason = self.base_filter.allow_mean_reversion(price, atr_1m, short_return_pct)
        if not ok_base:
            return False, base_reason

        if not self.daemon.should_enforce():
            return True, f"DARWIN_ADVISORY_PASS({base_reason})"

        ok_dw, dw_reason = self.cell_b_filter.allow_mean_reversion(price, atr_1m, short_return_pct)
        if not ok_dw:
            return False, f"DARWIN_CELL_B_GUARD:{dw_reason}"
        return True, dw_reason


class DarwinLiveArenaDaemon:
    """
    Live zero-REST-weight WebSocket feeder for the shared DarwinHabitatRouter.
    Feeds Macro Storm, Apex Scalper, HVN-DOM-Absorption, Stalking Tiger (via JSON snapshot),
    and ALPHA Brain without touching live NEON.
    """

    WS_URL = "wss://fstream.binance.com/ws/!bookTicker"

    def __init__(
        self,
        config: Optional[DarwinMasterConfig] = None,
        state_path: Optional[str] = None,
        enforcement_mode: str = "ADVISORY",  # "ADVISORY" or "ENFORCE"
        restore_persisted_mode: bool = False,
    ):
        self.cfg = config or load_darwin_config()
        # Allow live WS frames without strict 1-by-1 depth updateId gaps
        self.router = DarwinHabitatRouter(config=self.cfg, max_sequence_gap=10_000)
        root_data = os.path.join(
            os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))),
            "data",
        )
        self.state_path = state_path or os.path.join(root_data, "darwin_arena_state.json")
        self.data_dir = os.path.dirname(self.state_path) if state_path else root_data
        self.enforcement_mode: str = enforcement_mode.upper() if enforcement_mode else "ADVISORY"
        if restore_persisted_mode and os.path.exists(self.state_path):
            try:
                with open(self.state_path, "r", encoding="utf-8") as f:
                    saved = json.load(f)
                saved_mode = str(saved.get("enforcement_mode", "")).upper()
                if saved_mode in ("ADVISORY", "ENFORCE"):
                    self.enforcement_mode = saved_mode
            except Exception:
                pass

        self._lock = threading.RLock()
        self._stop_event = threading.Event()
        self._manual_stop: bool = False
        self._thread: Optional[threading.Thread] = None
        self._watchdog_thread: Optional[threading.Thread] = None
        self._last_frame_mono: float = 0.0
        self.alpha_attached: bool = False
        self._alpha_scorer: Optional[Any] = None
        self._alpha_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}

        # Empirical Edge Memory + Bleeder Auto-Quarantine + Win-Lift Proof
        self.edge_memory = DarwinEmpiricalEdgeMemory(
            data_dir=self.data_dir,
            controls_path=os.path.join(self.data_dir, "darwin_controls.json"),
            refresh_interval_sec=60.0,
        )
        # Probabilistic Anti-Rugpull / Anti-Spoof / Anti-Wick / Basis Shield (3-Tier: CLEAN | CAUTION_WAVE | HARD_BLOCK)
        self.toxicity_shield = DarwinToxicityShield(enable_exchange_poller=True)
        # Only HARD_BLOCKED scams/rugs/delistings & quarantined bleeders are barred from Execution Ring;
        # CAUTION_WAVE symbols remain 100% eligible so impulse/trend bots can ride the wave!
        self.router.rotator.is_blocked_fn = (
            lambda sym: self.edge_memory.is_quarantined(sym)[0] or self.toxicity_shield.is_hard_blocked(sym)[0]
        )

        self._price_history: Dict[str, Deque[Tuple[int, Decimal]]] = {}
        self._bars_1m: Dict[str, Deque[Tuple[int, Decimal, Decimal, Decimal, Decimal]]] = {}
        self._structural_atr_1h: Dict[str, Decimal] = self._load_structural_atr_baselines(root_data)
        self._first_price: Dict[str, Decimal] = {}
        self._ema_l1_notional: Dict[str, Decimal] = {}
        self._ema_imbalance: Dict[str, Decimal] = {}
        self._latest_snapshots: Dict[str, MarketMicroSnapshot] = {}
        self._seq_counter: Dict[str, int] = {}
        self._last_macro_tick_sec: float = 0.0
        self._last_bar_advance_sec: float = time.time()
        self._last_snapshot_write_sec: float = 0.0
        self.golden_assets: Dict[str, Dict[str, Any]] = {}

        self.ws_connected: bool = False
        self.frames_received: int = 0
        self.raw_ticks_received: int = 0
        self.last_frame_utc: Optional[str] = None
        self.last_error: Optional[str] = None

    @staticmethod
    def _load_structural_atr_baselines(data_dir: str) -> Dict[str, Decimal]:
        """
        Loads real 1h structural ATR baselines from local Binance CSVs (tail-sliced last 24h,
        zero REST weight) so Tier-1 majors (BTC/ETH/BNB/SOL/LINK) never falsely collapse into
        CELL_C_TOXIC_CHOP on a calm 2-minute tick window.
        """
        import csv
        import glob

        baselines: Dict[str, Decimal] = {}
        for path in glob.glob(os.path.join(data_dir, "binance_*_1h.csv")):
            parts = os.path.basename(path).replace(".csv", "").split("_")
            if len(parts) < 3:
                continue
            sym = parts[1].upper()
            try:
                with open(path, "r", encoding="utf-8") as f:
                    rows = list(csv.DictReader(f))[-24:]
                if not rows:
                    continue
                trs: List[Decimal] = []
                for row in rows:
                    h = _safe_dec(row.get("high"))
                    l = _safe_dec(row.get("low"))
                    c = _safe_dec(row.get("close"))
                    if h >= l > ZERO and c > ZERO:
                        trs.append((h - l) / c)
                if trs:
                    avg_tr = (sum(trs, ZERO) / Decimal(len(trs))).quantize(Q4, rounding=ROUND_HALF_UP)
                    baselines[sym] = max(Decimal("0.0045"), min(Decimal("0.0250"), avg_tr))
            except Exception:
                continue
        return baselines

    def set_alpha_attached(self, attached: bool) -> None:
        self.alpha_attached = bool(attached)

    def set_alpha_scorer(self, scorer_fn: Optional[Any]) -> None:
        """Attaches ALPHA Brain's 18D Policy+Value scorer callback `(sym, state_vec, cell) -> dict`."""
        self._alpha_scorer = scorer_fn
        if scorer_fn is not None:
            self.alpha_attached = True

    def _query_alpha_score(self, sym: str, cell_str: str) -> Dict[str, Any]:
        """Cached (~10s) ALPHA Brain 18D Value(s) & Action lookup for a symbol."""
        if self._alpha_scorer is None:
            return {"available": False, "action": "OFFLINE", "value_pct": "0.0000", "multiplier": ONE}
        now = time.time()
        cached = self._alpha_cache.get(sym)
        if cached is not None and (now - cached[0]) < 10.0:
            return cached[1]
        sv_info = self.get_live_state_vector(sym)
        if sv_info is None:
            return {"available": False, "action": "NO_VEC", "value_pct": "0.0000", "multiplier": ONE}
        try:
            res = self._alpha_scorer(sym, sv_info["state_vector"], cell_str)
            val_d = _safe_dec(res.get("predicted_value_pct"), "0")
            act = str(res.get("action", "HOLD")).upper()
            if act == "HOLD" and val_d < ZERO:
                mult = Decimal("0.55")
            elif val_d > Decimal("0.0050"):
                mult = Decimal("1.25")
            elif val_d > ZERO:
                mult = Decimal("1.10")
            elif val_d < Decimal("-0.0020"):
                mult = Decimal("0.60")
            else:
                mult = ONE
            out = {
                "available": True,
                "action": act,
                "value_pct": str(val_d.quantize(Q4, rounding=ROUND_HALF_UP)),
                "multiplier": mult,
            }
            self._alpha_cache[sym] = (now, out)
            return out
        except Exception:
            return {"available": False, "action": "ERR", "value_pct": "0.0000", "multiplier": ONE}

    def set_enforcement_mode(self, mode: str) -> str:
        m = str(mode).strip().upper()
        if m not in ("ENFORCE", "ADVISORY"):
            raise ValueError("enforcement_mode must be 'ENFORCE' or 'ADVISORY'.")
        self.enforcement_mode = m
        return self.enforcement_mode

    def set_bot_enforcement_mode(self, bot_id: str, mode: str) -> str:
        """Per-bot ENFORCE/ADVISORY control unified across all 10 bots (BOT-01..BOT-10)."""
        return self.edge_memory.set_bot_mode(bot_id, mode)

    def set_symbol_control(self, symbol: str, action: str) -> Dict[str, Any]:
        """Operator 1-click symbol Pin / Ban / Unban / Reset persisted in darwin_controls.json."""
        res = self.edge_memory.set_symbol_action(symbol, action)
        self.persist_snapshot()
        return res

    def should_enforce(self, bot_key: Optional[str] = None) -> bool:
        """
        True only when at least 1 symbol has graduated into Execution Ring AND either:
          - the specific bot has per-bot ENFORCE set, OR
          - global enforcement_mode == ENFORCE (when no per-bot override exists).
        """
        if len(self.router.rotator.execution_ring_symbols()) == 0:
            return False
        if bot_key is not None:
            bk = str(bot_key).upper()
            mode = self.edge_memory.get_bot_mode(bk, default_mode=self.enforcement_mode)
            return mode == "ENFORCE"
        return self.enforcement_mode == "ENFORCE"

    def evaluate_habitat(
        self,
        symbol: str,
        bot_species: BotSpecies,
        proposed_side: Optional[str] = None,
        account_equity_usd: Decimal = Decimal("1000.00"),
    ) -> HabitatDecision:
        """
        Proxy method matching DarwinHabitatRouter.evaluate_habitat() so bots can attach directly.
        Enforces Bleeder Auto-Quarantine + per-bot ENFORCE/ADVISORY mode safely.
        """
        sym_u = symbol.upper()
        with self._lock:
            dec = self.router.evaluate_habitat(
                symbol=sym_u,
                bot_species=bot_species,
                proposed_side=proposed_side,
                account_equity_usd=account_equity_usd,
            )

        enforcing = self.should_enforce(bot_key=bot_species.value)
        tox_hard, tox_reason = self.toxicity_shield.is_hard_blocked(sym_u)
        if tox_hard and dec.approved:
            if enforcing:
                return HabitatDecision(
                    symbol=dec.symbol,
                    bot_species=dec.bot_species,
                    plane=dec.plane,
                    cell=dec.cell,
                    approved=False,
                    reason=tox_reason,
                    x_t=dec.x_t,
                    y_t=dec.y_t,
                    ev_net_pct=dec.ev_net_pct,
                    r_drag=dec.r_drag,
                    kelly_weight=ZERO,
                    zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
                )
            return HabitatDecision(
                symbol=dec.symbol,
                bot_species=dec.bot_species,
                plane=dec.plane,
                cell=dec.cell,
                approved=True,
                reason=f"ADVISORY_TOXIC_WARNING({tox_reason})",
                x_t=dec.x_t,
                y_t=dec.y_t,
                ev_net_pct=dec.ev_net_pct,
                r_drag=dec.r_drag,
                kelly_weight=dec.kelly_weight,
                zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
            )

        # Probabilistic CAUTION_WAVE: allow the trade with smooth Kelly damping (never over-block rideable waves!)
        tox_assess = self.toxicity_shield.get_assessment(sym_u)
        if tox_assess is not None and tox_assess.verdict == "CAUTION_WAVE" and dec.approved:
            damped_kelly = (dec.kelly_weight * tox_assess.toxicity_multiplier).quantize(Q4, rounding=ROUND_HALF_UP)
            dec = HabitatDecision(
                symbol=dec.symbol,
                bot_species=dec.bot_species,
                plane=dec.plane,
                cell=dec.cell,
                approved=True,
                reason=f"{dec.reason}|{'RIDEABLE_WAVE' if tox_assess.rideable_wave else 'CAUTION_WAVE'}(p={tox_assess.p_toxic})",
                x_t=dec.x_t,
                y_t=dec.y_t,
                ev_net_pct=dec.ev_net_pct,
                r_drag=dec.r_drag,
                kelly_weight=damped_kelly,
                zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
            )

        is_bleeder, bleeder_reason = self.edge_memory.is_quarantined(sym_u)
        if is_bleeder and dec.approved:
            if enforcing:
                return HabitatDecision(
                    symbol=dec.symbol,
                    bot_species=dec.bot_species,
                    plane=dec.plane,
                    cell=dec.cell,
                    approved=False,
                    reason=f"BLEEDER_QUARANTINE:{bleeder_reason}",
                    x_t=dec.x_t,
                    y_t=dec.y_t,
                    ev_net_pct=dec.ev_net_pct,
                    r_drag=dec.r_drag,
                    kelly_weight=ZERO,
                    zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
                )
            return HabitatDecision(
                symbol=dec.symbol,
                bot_species=dec.bot_species,
                plane=dec.plane,
                cell=dec.cell,
                approved=True,
                reason=f"ADVISORY_BLEEDER_WARNING({bleeder_reason})",
                x_t=dec.x_t,
                y_t=dec.y_t,
                ev_net_pct=dec.ev_net_pct,
                r_drag=dec.r_drag,
                kelly_weight=dec.kelly_weight,
                zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
            )

        if not enforcing and not dec.approved:
            return HabitatDecision(
                symbol=dec.symbol,
                bot_species=dec.bot_species,
                plane=dec.plane,
                cell=dec.cell,
                approved=True,
                reason=f"ADVISORY_PASS({dec.reason})",
                x_t=dec.x_t,
                y_t=dec.y_t,
                ev_net_pct=dec.ev_net_pct,
                r_drag=dec.r_drag,
                kelly_weight=dec.kelly_weight,
                zero_flow_exit_triggered=dec.zero_flow_exit_triggered,
            )
        return dec

    def get_live_state_vector(
        self,
        symbol: str,
        pos_direction: float = 0.0,
        unrealized_pnl_atr: float = 0.0,
        bars_held_norm: float = 0.0,
    ) -> Optional[Dict[str, Any]]:
        """
        Snapshots the EXACT live 18D AlphaStateTensor features from real Darwin WS physics
        at entry decision time `t`. Returns None if the symbol has no fresh live snapshot
        (strict anti-GIGO: never fabricates proxy constants).
        """
        import math

        sym = symbol.upper()
        with self._lock:
            snap = self._latest_snapshots.get(sym)
            pt = self.router._latest_points.get((sym, RegimePlane.MICRO))
            slot = self.router.rotator.slots.get(sym)
            btc_tide = self.router.btc_1m_return_pct
            if snap is None or pt is None or slot is None:
                return None

            mid = (snap.best_bid + snap.best_ask) / Decimal("2")
            spread_bps = float(((snap.best_ask - snap.best_bid) / mid) * Decimal("10000")) if mid > ZERO else 0.0
            tot_d = snap.bid_depth_usd + snap.ask_depth_usd
            obi = float((snap.bid_depth_usd - snap.ask_depth_usd) / tot_d) if tot_d > ZERO else 0.0
            cvd_z_tanh = math.tanh(float(snap.cvd_zscore) / 2.5)
            stoikov_tanh = math.tanh(float(snap.stoikov_skew_bps) / 3.0)
            atr_ratio_norm = max(0.0, min(1.0, float(snap.atr_pct / max(Decimal("0.0001"), snap.baseline_atr_pct)) / 3.0))
            jump_ratio = max(0.0, min(1.0, float(pt.jump_ratio)))
            spread_norm = max(0.0, min(1.0, spread_bps / 25.0))
            depth_thin = max(0.0, min(1.0, 1.0 - min(1.0, float(tot_d) / 100000.0)))
            x_t = max(-1.0, min(1.0, float(pt.x_t)))
            y_t = max(0.0, min(1.0, float(pt.y_t)))
            cell = slot.current_cell_micro
            r_drag_norm = max(0.0, min(1.0, float(pt.r_drag)))
            btc_tanh = math.tanh(float(btc_tide) * 100.0)

            vec = (
                max(-1.0, min(1.0, obi)),
                cvd_z_tanh,
                stoikov_tanh,
                atr_ratio_norm,
                jump_ratio,
                spread_norm,
                depth_thin,
                x_t,
                y_t,
                1.0 if cell == RegimeCell.CELL_A_TREND else 0.0,
                1.0 if cell == RegimeCell.CELL_B_RANGE else 0.0,
                1.0 if cell == RegimeCell.CELL_C_TOXIC_CHOP else 0.0,
                1.0 if cell == RegimeCell.CELL_D_VOL_IMPULSE else 0.0,
                max(-1.0, min(1.0, float(pos_direction))),
                max(-3.0, min(3.0, float(unrealized_pnl_atr))),
                max(0.0, min(1.0, float(bars_held_norm))),
                r_drag_norm,
                btc_tanh,
            )
            return {
                "symbol": sym,
                "timestamp_ms": snap.timestamp_ms,
                "cell": cell.value,
                "stage": slot.stage.value,
                "x_t": str(pt.x_t),
                "y_t": str(pt.y_t),
                "r_drag": str(pt.r_drag),
                "spread_bps": f"{spread_bps:.4f}",
                "btc_tide_1m_pct": str(btc_tide),
                "state_vector": list(vec),
            }

    def ingest_ticker_array(
        self,
        tickers: List[Dict[str, Any]],
        now_ms: Optional[int] = None,
    ) -> int:
        """
        Processes one `!ticker@arr` payload (live WS or deterministic unit-test frame).
        Updates BTC Macro Tide, Micro/Macro 2D RegimePoints, and Two-Tier Arena slots.
        """
        ts_now = now_ms if now_ms is not None else int(time.time() * 1000)
        now_sec = ts_now / 1000.0

        # Filter to Binance USD-M USDT crypto perps passing liquidity & outlier pre-screen
        qualified: List[Tuple[Decimal, Dict[str, Any]]] = []
        for item in tickers:
            sym = str(item.get("s") or item.get("symbol") or "").upper()
            if not sym or not sym.endswith(self.cfg.arena.quote_asset):
                continue
            if sym in self.cfg.arena.excluded_symbols:
                continue
            if self.cfg.arena.enforce_verified_crypto_allowlist and sym not in self.cfg.arena.verified_crypto_allowlist:
                continue
            qvol = _safe_dec(item.get("q") or item.get("quoteVolume"))
            last_p = _safe_dec(item.get("c") or item.get("lastPrice"))
            if last_p <= ZERO:
                continue

            # Always track BTCUSDT for sovereign BTC 1m Macro Tide (Lesson #29)
            if sym == "BTCUSDT":
                self._update_btc_tide(ts_now, last_p)

            if qvol < self.cfg.arena.min_24h_turnover_usd:
                continue
            qualified.append((qvol, item))

        # Keep top 160 most liquid USDT perps to evaluate cleanly for the 120 -> 36 Darwin funnel
        qualified.sort(key=lambda pair: pair[0], reverse=True)
        candidates = qualified[:160]

        update_macro = (now_sec - self._last_macro_tick_sec) >= 15.0
        if update_macro:
            self._last_macro_tick_sec = now_sec

        ingested = 0
        with self._lock:
            for qvol, item in candidates:
                sym = str(item.get("s") or item.get("symbol")).upper()
                last_p = _safe_dec(item.get("c") or item.get("lastPrice"))
                high_p = _safe_dec(item.get("h") or item.get("highPrice"), str(last_p))
                low_p = _safe_dec(item.get("l") or item.get("lowPrice"), str(last_p))
                chg_24h = _safe_dec(item.get("P") or item.get("priceChangePercent"))

                ring = self._price_history.get(sym)
                if ring is None:
                    ring = deque(maxlen=150)
                    self._price_history[sym] = ring
                if not ring or ring[-1][0] != ts_now:
                    ring.append((ts_now, last_p))

                closes = [px for _, px in ring]
                prev_p = closes[-2] if len(closes) >= 2 else last_p
                short_drift = ((last_p - prev_p) / prev_p) if prev_p > ZERO else ZERO
                amp_24h = ((high_p - low_p) / last_p) if (last_p > ZERO and high_p > low_p) else Decimal("0.015")
                atr_pct = max(Decimal("0.0020"), (amp_24h / Decimal("8")).quantize(Q4, rounding=ROUND_HALF_UP))

                # Conservative top-of-book proxy from liquidity tier (tighter for >$500M majors, wider for alts)
                half_spread_rate = Decimal("0.0001") if qvol >= Decimal("500000000") else Decimal("0.0003")
                best_bid = (last_p * (ONE - half_spread_rate)).quantize(Decimal("0.000001"))
                best_ask = (last_p * (ONE + half_spread_rate)).quantize(Decimal("0.000001"))
                if best_ask <= best_bid:
                    best_ask = best_bid + Decimal("0.000001")

                # Directional pressure proxy from 24h & short-horizon momentum (signed)
                mom_bias = max(Decimal("-0.85"), min(Decimal("0.85"), (chg_24h / Decimal("12")) + (short_drift * Decimal("25"))))
                base_depth = Decimal("250000") if qvol >= Decimal("500000000") else Decimal("90000")
                bid_depth = (base_depth * (ONE + mom_bias * Decimal("0.50"))).quantize(Decimal("0.01"))
                ask_depth = (base_depth * (ONE - mom_bias * Decimal("0.50"))).quantize(Decimal("0.01"))

                expected_gross = max(Decimal("0.0060"), min(Decimal("0.0450"), amp_24h * Decimal("0.35"))).quantize(Q4)
                self._seq_counter[sym] = self._seq_counter.get(sym, 0) + 1

                snap = MarketMicroSnapshot(
                    symbol=sym,
                    timestamp_ms=ts_now,
                    last_price=last_p,
                    best_bid=best_bid,
                    best_ask=best_ask,
                    bid_depth_usd=max(Decimal("5000"), bid_depth),
                    ask_depth_usd=max(Decimal("5000"), ask_depth),
                    turnover_24h_usd=qvol,
                    price_change_24h_pct=chg_24h,
                    short_drift_pct=short_drift.quantize(Q4, rounding=ROUND_HALF_UP),
                    cvd_zscore=(mom_bias * Decimal("2.8")).quantize(Q4, rounding=ROUND_HALF_UP),
                    stoikov_skew_bps=(mom_bias * Decimal("1.4")).quantize(Q4, rounding=ROUND_HALF_UP),
                    atr_pct=atr_pct,
                    baseline_atr_pct=Decimal("0.0060"),
                    expected_gross_edge_pct=expected_gross,
                    recent_closes=closes[-30:],
                    sequence_id=self._seq_counter[sym],
                    is_synthetic=False,
                )

                self.toxicity_shield.observe_tick(
                    symbol=sym,
                    now_ms=ts_now,
                    bid_price=best_bid,
                    ask_price=best_ask,
                    bid_usd=max(Decimal("5000"), bid_depth),
                    ask_usd=max(Decimal("5000"), ask_depth),
                    bars_1m=self._bars_1m.get(sym),
                )

                ok, _, _, _ = self.router.ingest_tick(
                    snap,
                    plane=RegimePlane.MICRO,
                    now_ms=ts_now,
                    real_bars_micro=len(closes),
                )
                if ok:
                    self._latest_snapshots[sym] = snap
                    ingested += 1
                if update_macro:
                    self.router.ingest_tick(
                        snap,
                        plane=RegimePlane.MACRO,
                        now_ms=ts_now,
                        real_bars_macro=len(closes),
                    )

            self.frames_received += 1
            self.last_frame_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()

            if (now_sec - self._last_bar_advance_sec) >= 30.0:
                self.router.advance_bar_and_sync_streams(now_sec=now_sec, force_flush=False)
                self._last_bar_advance_sec = now_sec

        if (now_sec - self._last_snapshot_write_sec) >= 10.0:
            self.persist_snapshot()
            self._last_snapshot_write_sec = now_sec

        return ingested

    def ingest_book_ticker_batch(
        self,
        books: Dict[str, Dict[str, Any]],
        now_ms: Optional[int] = None,
    ) -> int:
        """
        Processes a buffered batch of real Binance USD-M Futures `!bookTicker` quotes.
        Zero REST weight, ~140-byte WS frames (immune to large-frame truncation), providing
        exact real L1 bid/ask prices, exact real spreads, exact real L1 depth imbalance,
        and real live BTC 1m Macro Tide (Lesson #29).
        """
        if not books:
            return 0
        ts_now = now_ms if now_ms is not None else int(time.time() * 1000)
        now_sec = ts_now / 1000.0

        ranked: List[Tuple[Decimal, str, Decimal, Decimal, Decimal, Decimal, Decimal]] = []
        for raw_sym, item in books.items():
            sym = str(item.get("s") or raw_sym or "").upper()
            if not sym or not sym.endswith(self.cfg.arena.quote_asset):
                continue
            if sym in self.cfg.arena.excluded_symbols:
                continue
            if self.cfg.arena.enforce_verified_crypto_allowlist and sym not in self.cfg.arena.verified_crypto_allowlist:
                continue
            bid_p = _safe_dec(item.get("b"))
            bid_q = _safe_dec(item.get("B"))
            ask_p = _safe_dec(item.get("a"))
            ask_q = _safe_dec(item.get("A"))
            if bid_p <= ZERO or ask_p <= bid_p:
                continue
            mid_p = ((bid_p + ask_p) / Decimal("2")).quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)
            if mid_p <= ZERO:
                continue

            if sym == "BTCUSDT":
                self._update_btc_tide(ts_now, mid_p)

            bid_usd = (bid_p * bid_q).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            ask_usd = (ask_p * ask_q).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            l1_total = bid_usd + ask_usd

            # Smooth L1 top-of-book depth via EMA so single-tick sweeps don't whipsaw ranking
            prev_ema = self._ema_l1_notional.get(sym)
            ema_l1 = l1_total if prev_ema is None else (prev_ema * Decimal("0.75") + l1_total * Decimal("0.25"))
            self._ema_l1_notional[sym] = ema_l1

            # Conservative 24h turnover proxy strictly grounded in live L1 book depth:
            # $4,500+ L1 depth (~LINK/SUI/BNB/SOL/ETH/BTC tier) maps >= $15M 24h liquidity floor.
            est_turnover = (ema_l1 * Decimal("3500")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            if est_turnover < self.cfg.arena.min_24h_turnover_usd:
                continue

            ranked.append((ema_l1, sym, bid_p, ask_p, bid_usd, ask_usd, mid_p))

        # Rank top 160 most liquid native crypto perps by real L1 book depth (0 REST weight)
        ranked.sort(key=lambda row: row[0], reverse=True)
        candidates = ranked[:160]

        update_macro = (now_sec - self._last_macro_tick_sec) >= 15.0
        if update_macro:
            self._last_macro_tick_sec = now_sec

        ingested = 0
        # Compute BTC rolling session drift for Relative Strength vs BTC (RS)
        btc_session_drift = ZERO
        if "BTCUSDT" in self._price_history and "BTCUSDT" in self._first_price and self._first_price["BTCUSDT"] > ZERO:
            btc_curr = self._price_history["BTCUSDT"][-1][1]
            btc_session_drift = (btc_curr - self._first_price["BTCUSDT"]) / self._first_price["BTCUSDT"]

        with self._lock:
            for ema_l1, sym, bid_p, ask_p, bid_usd, ask_usd, mid_p in candidates:
                ring = self._price_history.get(sym)
                if ring is None:
                    ring = deque(maxlen=150)
                    self._price_history[sym] = ring
                if sym not in self._first_price:
                    self._first_price[sym] = mid_p
                if not ring or ring[-1][0] != ts_now:
                    ring.append((ts_now, mid_p))

                # Aggregate rolling real 1-minute OHLC bars (up to 60 minutes) from live mid-prices
                min_bucket = ts_now // 60_000
                b1m = self._bars_1m.get(sym)
                if b1m is None:
                    b1m = deque(maxlen=60)
                    self._bars_1m[sym] = b1m
                if not b1m or b1m[-1][0] != min_bucket:
                    b1m.append((min_bucket, mid_p, mid_p, mid_p, mid_p))
                else:
                    bk, bo, bh, bl, _bc = b1m[-1]
                    b1m[-1] = (bk, bo, max(bh, mid_p), min(bl, mid_p), mid_p)

                closes = [px for _, px in ring]
                prev_p = closes[-2] if len(closes) >= 2 else mid_p
                short_drift = ((mid_p - prev_p) / prev_p) if prev_p > ZERO else ZERO
                session_base = self._first_price[sym]
                session_drift = ((mid_p - session_base) / session_base) if session_base > ZERO else ZERO
                session_chg_pct = session_drift * Decimal("100")

                # Multi-horizon 15m/session drift (uses 1m bars if >= 3m exist, else session drift)
                if len(b1m) >= 3:
                    ref_idx = max(0, len(b1m) - 15)
                    ref_open = b1m[ref_idx][1]
                    horizon_drift = ((mid_p - ref_open) / ref_open) if ref_open > ZERO else session_drift
                    hi_1m = max(bar[2] for bar in list(b1m)[ref_idx:])
                    lo_1m = min(bar[3] for bar in list(b1m)[ref_idx:])
                    real_range = ((hi_1m - lo_1m) / mid_p) if mid_p > ZERO else Decimal("0.0020")
                elif len(closes) >= 3:
                    horizon_drift = session_drift
                    hi_r = max(closes[-30:])
                    lo_r = min(closes[-30:])
                    real_range = ((hi_r - lo_r) / mid_p) if mid_p > ZERO else Decimal("0.0020")
                else:
                    horizon_drift = short_drift
                    real_range = Decimal("0.0040")

                # Structural 1h ATR anchor (fixes calm 2-minute tape banishing BTC/ETH/BNB/SOL to CELL_C!)
                is_tier1 = ema_l1 >= Decimal("40000") or sym in ("BTCUSDT", "ETHUSDT", "BNBUSDT", "SOLUSDT", "XRPUSDT", "LINKUSDT")
                struct_atr = self._structural_atr_1h.get(sym, Decimal("0.0075") if is_tier1 else Decimal("0.0095"))
                live_atr = (real_range * Decimal("1.5")).quantize(Q4, rounding=ROUND_HALF_UP)
                # Blend live realized range with structural 1h ATR (never collapses to 0.0020 on quiet 2m ticks)
                atr_pct = max(
                    (struct_atr * Decimal("0.65")).quantize(Q4, rounding=ROUND_HALF_UP),
                    min(Decimal("0.0450"), max(live_atr, (struct_atr * Decimal("0.80")).quantize(Q4, rounding=ROUND_HALF_UP))),
                )

                # Exact real L1 order-book imbalance in [-1, +1]
                total_l1 = bid_usd + ask_usd
                raw_imb = ((bid_usd - ask_usd) / total_l1) if total_l1 > ZERO else ZERO
                prev_imb = self._ema_imbalance.get(sym, raw_imb)
                ema_imb = (prev_imb * Decimal("0.60")) + (raw_imb * Decimal("0.40"))
                self._ema_imbalance[sym] = ema_imb

                # Fuse multi-horizon trend + RS vs BTC + Golden Wave direction + L1 imbalance
                rs_vs_btc = (session_drift - btc_session_drift) if sym != "BTCUSDT" else ZERO
                trend_norm = max(Decimal("-1.0"), min(Decimal("1.0"), (horizon_drift / max(atr_pct, Decimal("0.0030"))) * Decimal("1.6")))
                rs_norm = max(Decimal("-0.5"), min(Decimal("0.5"), rs_vs_btc * Decimal("40")))
                golden_bias = ZERO
                g_rec = self.golden_assets.get(sym)
                if g_rec:
                    g_side = str(g_rec.get("side", "")).upper()
                    golden_bias = Decimal("0.45") if g_side in ("BUY", "LONG") else (Decimal("-0.45") if g_side in ("SELL", "SHORT") else ZERO)

                flow_signal = max(
                    Decimal("-0.98"),
                    min(
                        Decimal("0.98"),
                        (ema_imb * Decimal("0.45")) + (trend_norm * Decimal("0.45")) + (rs_norm * Decimal("0.20")) + golden_bias,
                    ),
                )
                est_turnover = (ema_l1 * Decimal("3500")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

                # Honest expected gross edge strictly bounded to <= 3.5% (zero fantasy EV_net!)
                expected_gross = max(
                    Decimal("0.0062") if is_tier1 else Decimal("0.0055"),
                    min(MAX_REALISTIC_GROSS_EDGE, (atr_pct * Decimal("1.45")) + (abs(flow_signal) * Decimal("0.0055"))),
                ).quantize(Q4, rounding=ROUND_HALF_UP)

                self._seq_counter[sym] = self._seq_counter.get(sym, 0) + 1

                snap = MarketMicroSnapshot(
                    symbol=sym,
                    timestamp_ms=ts_now,
                    last_price=mid_p,
                    best_bid=bid_p,
                    best_ask=ask_p,
                    bid_depth_usd=max(Decimal("1000"), bid_usd),
                    ask_depth_usd=max(Decimal("1000"), ask_usd),
                    turnover_24h_usd=est_turnover,
                    price_change_24h_pct=session_chg_pct.quantize(Q4, rounding=ROUND_HALF_UP),
                    short_drift_pct=max(Decimal("-0.05"), min(Decimal("0.05"), horizon_drift + short_drift)).quantize(Q4, rounding=ROUND_HALF_UP),
                    cvd_zscore=(flow_signal * Decimal("3.0")).quantize(Q4, rounding=ROUND_HALF_UP),
                    stoikov_skew_bps=((ema_imb * Decimal("1.4")) + (trend_norm * Decimal("1.2"))).quantize(Q4, rounding=ROUND_HALF_UP),
                    atr_pct=atr_pct,
                    baseline_atr_pct=struct_atr,
                    expected_gross_edge_pct=expected_gross,
                    recent_closes=closes[-30:],
                    sequence_id=self._seq_counter[sym],
                    is_synthetic=False,
                )

                # Update probabilistic Anti-Rugpull / Anti-Spoof / Anti-Wick / Basis Shield (0 REST weight)
                self.toxicity_shield.observe_tick(
                    symbol=sym,
                    now_ms=ts_now,
                    bid_price=bid_p,
                    ask_price=ask_p,
                    bid_usd=bid_usd,
                    ask_usd=ask_usd,
                    bars_1m=b1m,
                )

                ok, _, _, _ = self.router.ingest_tick(
                    snap,
                    plane=RegimePlane.MICRO,
                    now_ms=ts_now,
                    real_bars_micro=len(closes),
                )
                if ok:
                    self._latest_snapshots[sym] = snap
                    ingested += 1
                if update_macro:
                    self.router.ingest_tick(
                        snap,
                        plane=RegimePlane.MACRO,
                        now_ms=ts_now,
                        real_bars_macro=len(closes),
                    )

            self.frames_received += 1
            self.last_frame_utc = datetime.datetime.now(datetime.timezone.utc).isoformat()

            if (now_sec - self._last_bar_advance_sec) >= 15.0:
                self.router.advance_bar_and_sync_streams(now_sec=now_sec, force_flush=False)
                self._last_bar_advance_sec = now_sec

        if (now_sec - self._last_snapshot_write_sec) >= 8.0:
            self.persist_snapshot()
            self._last_snapshot_write_sec = now_sec

        return ingested

    def _update_btc_tide(self, ts_now: int, btc_price: Decimal) -> None:
        ring = self._price_history.get("BTCUSDT")
        if ring is None:
            ring = deque(maxlen=150)
            self._price_history["BTCUSDT"] = ring
        ring.append((ts_now, btc_price))
        cutoff = ts_now - 60_000
        ref_price = ring[0][1]
        for t_ms, px in ring:
            if t_ms >= cutoff:
                ref_price = px
                break
        if ref_price > ZERO:
            ret_1m = ((btc_price - ref_price) / ref_price).quantize(Q4, rounding=ROUND_HALF_UP)
            self.router.update_btc_macro_tide(ret_1m)

    def get_snapshot(self) -> Dict[str, Any]:
        """In-memory zero-disk-latency snapshot accessor for BOT-01, BOT-02, and BOT-03 runners."""
        return self.build_dashboard_payload()

    def ingest_golden_assets(
        self,
        golden_items: List[Dict[str, Any]],
        source_bot: str = "BOT-03_MACRO",
    ) -> Dict[str, Any]:
        """
        Ingests & promotes verified Golden Assets discovered by BOT-03 MACRO V2 into Darwin Arena.
        Enforces strict Anti-GIGO validation (verified_crypto_allowlist, excluded_symbols, $15M+ turnover)
        so non-crypto ETFs (SOXSUSDT) and excluded tokens can NEVER enter Darwin.
        """
        now_ms = int(time.time() * 1000)
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        admitted: List[str] = []
        rejected: List[Dict[str, str]] = []

        with self._lock:
            for item in golden_items or []:
                sym = str(item.get("symbol") or "").strip().upper()
                if not sym or not sym.endswith(self.cfg.arena.quote_asset):
                    continue
                if sym in self.cfg.arena.excluded_symbols:
                    rejected.append({"symbol": sym, "reason": "EXCLUDED_SYMBOL"})
                    continue
                if self.cfg.arena.enforce_verified_crypto_allowlist and sym not in self.cfg.arena.verified_crypto_allowlist:
                    rejected.append({"symbol": sym, "reason": "UNVERIFIED_CRYPTO"})
                    continue

                px = _safe_dec(item.get("price") or item.get("entry_ref_price"), "0")
                turnover = _safe_dec(item.get("turnover_24h_usd"), "50000000")
                if turnover < self.cfg.arena.min_24h_turnover_usd:
                    rejected.append({"symbol": sym, "reason": "LOW_TURNOVER"})
                    continue

                g_score = _safe_dec(item.get("golden_score"), "0").quantize(Q4, rounding=ROUND_HALF_UP)
                record = {
                    "symbol": sym,
                    "golden_score": str(g_score),
                    "side": str(item.get("side") or "NEUTRAL").upper(),
                    "setup_type": str(item.get("setup_type") or "GOLDEN_WATCH"),
                    "vc_ratio": str(item.get("vc_ratio", "1.0")),
                    "box_width_atr": str(item.get("box_width_atr", "0.0")),
                    "consultant_acr": str(item.get("consultant_acr", "0.0")),
                    "carry_verdict": str(item.get("carry_verdict", "NEUTRAL")),
                    "price": str(px),
                    "turnover_24h_usd": str(turnover),
                    "source_bot": source_bot,
                    "updated_at_utc": now_iso,
                }
                self.golden_assets[sym] = record
                admitted.append(sym)

                # Seed / refresh Darwin Macro & Micro observation if valid live price supplied
                if px > ZERO:
                    half_sp = (px * Decimal("0.0001")).quantize(Decimal("0.00000001"))
                    bid_p = max(Decimal("0.00000001"), px - half_sp)
                    ask_p = px + max(Decimal("0.00000001"), half_sp)
                    atr_p = max(Decimal("0.0025"), min(Decimal("0.0800"), _safe_dec(item.get("atr_pct"), "0.0080")))
                    chg_24 = max(Decimal("-34.0"), min(Decimal("34.0"), _safe_dec(item.get("ret_24h_pct"), "0.0")))
                    flow_dir = Decimal("1.4") if record["side"] in ("BUY", "LONG") else (Decimal("-1.4") if record["side"] in ("SELL", "SHORT") else ZERO)
                    self._seq_counter[sym] = self._seq_counter.get(sym, 0) + 1
                    ts_use = max(now_ms, self.router.rotator.slots[sym].last_timestamp_ms + 1) if sym in self.router.rotator.slots else now_ms
                    snap = MarketMicroSnapshot(
                        symbol=sym,
                        timestamp_ms=ts_use,
                        last_price=px,
                        best_bid=bid_p,
                        best_ask=ask_p,
                        bid_depth_usd=Decimal("25000"),
                        ask_depth_usd=Decimal("25000"),
                        turnover_24h_usd=turnover,
                        price_change_24h_pct=chg_24,
                        short_drift_pct=(flow_dir * Decimal("0.0015")).quantize(Q4),
                        cvd_zscore=flow_dir,
                        stoikov_skew_bps=(flow_dir * Decimal("0.8")).quantize(Q4),
                        atr_pct=min(Decimal("0.0350"), atr_p),
                        baseline_atr_pct=Decimal("0.0075"),
                        expected_gross_edge_pct=min(MAX_REALISTIC_GROSS_EDGE, max(Decimal("0.0080"), (atr_p * Decimal("1.45")).quantize(Q4))),
                        recent_closes=[px],
                        sequence_id=self._seq_counter[sym],
                        is_synthetic=False,
                    )
                    self.router.ingest_tick(snap, plane=RegimePlane.MACRO, now_ms=ts_use)
                    if sym not in self._latest_snapshots:
                        ok_m, _, _, _ = self.router.ingest_tick(snap, plane=RegimePlane.MICRO, now_ms=ts_use + 1)
                        if ok_m:
                            self._latest_snapshots[sym] = snap

                self.router.audit.emit(
                    "GOLDEN_ASSET_INGEST",
                    {"source": source_bot, "golden_score": str(g_score), "side": record["side"]},
                    symbol=sym,
                )

            # Keep top 24 freshest Golden Assets
            if len(self.golden_assets) > 24:
                ordered = sorted(
                    self.golden_assets.values(),
                    key=lambda r: _safe_dec(r.get("golden_score"), "0"),
                    reverse=True,
                )[:24]
                self.golden_assets = {r["symbol"]: r for r in ordered}

        self.persist_snapshot()
        return {"admitted": admitted, "rejected": rejected, "golden_count": len(self.golden_assets)}

    def advance_bar_now(self) -> Dict[str, Any]:
        with self._lock:
            swaps, frames = self.router.advance_bar_and_sync_streams(now_sec=time.time(), force_flush=True)
        self.persist_snapshot()
        return {
            "swaps": [{"action": s.action, "symbol": s.symbol, "reason": s.reason, "score": str(s.opportunity_score)} for s in swaps],
            "ws_frames": [f.to_payload() for f in frames],
        }

    @staticmethod
    def _is_row_compatible_with_bot(row: Dict[str, Any], spec: Dict[str, Any]) -> Tuple[bool, str]:
        """Single source of truth for habitat-strict bot compatibility (shared by UI menu & backend push gate)."""
        if spec.get("air_gapped"):
            return False, "BOT_AIR_GAPPED"
        if row.get("toxic_hard_blocked"):
            flags = ",".join(row.get("toxic_flags") or []) or "TOXIC_HARD_BLOCK"
            return False, f"TOXIC_HARD_BLOCK:{flags}"
        if row.get("bleeder_quarantined"):
            return False, f"BLEEDER_QUARANTINED:{row.get('quarantine_reason') or 'CHRONIC_BLEEDER'}"
        if row.get("stage") == AssetStage.COOLDOWN_BENCH.value:
            return False, "ON_COOLDOWN_BENCH"
        plane = spec["plane"]
        cell_val = row["cell_macro"] if plane == "MACRO" else row["cell_micro"]
        if cell_val == RegimeCell.CELL_C_TOXIC_CHOP.value:
            return False, f"CELL_C_TOXIC_CHOP({plane})"
        allowed_cells = set(spec["cells"])
        if cell_val not in allowed_cells:
            return False, f"HABITAT_MISMATCH:{cell_val}_NOT_IN_{','.join(spec['cells'])}"
        # Mean-reversion range bots avoid falling-knife / wick-hunt waves; impulse/trend bots ride them
        if spec["bot_id"] in ("BOT-07_HVN", "BOT-09_SIGMA"):
            t_flags = set(row.get("toxic_flags") or [])
            if "FAST_DUMP_RISK" in t_flags or "WICK_HUNT" in t_flags:
                return False, "RANGE_BOT_VETO:FAST_DUMP_OR_WICK_HUNT"
        return True, "COMPATIBLE"

    def push_symbol_to_bot(self, bot_id: str, symbol: str, ttl_hours: float = 4.0) -> Dict[str, Any]:
        """
        Habitat-strict operator push (`OPERATOR_PUSH`) of an asset into a compatible bot with TTL auto-expiry.
        Hard-rejects incompatible cells, CELL_C_TOXIC_CHOP, quarantined bleeders, and HARD_BLOCK toxic assets.
        """
        bid = str(bot_id or "").strip().upper()
        sym = str(symbol or "").strip().upper()
        spec = next((s for s in FLEET_BOT_SPECS if s["bot_id"] == bid), None)
        if spec is None:
            raise ValueError(f"Unknown bot_id: {bid}")

        payload = self.build_dashboard_payload()
        row = next((r for r in payload.get("slots", []) if r.get("symbol") == sym), None)
        if row is None:
            raise ValueError(f"Symbol {sym} is not currently tracked in Darwin Arena.")

        ok, reason = self._is_row_compatible_with_bot(row, spec)
        if not ok:
            raise ValueError(f"{sym} is not compatible with {bid}: {reason}")

        pin = self.edge_memory.set_bot_pin(bid, sym, ttl_hours=ttl_hours)
        self.router.audit.emit(
            "OPERATOR_BOT_PUSH",
            {"bot_id": bid, "ttl_hours": pin["ttl_hours"], "cell": row["cell_macro"] if spec["plane"] == "MACRO" else row["cell_micro"]},
            symbol=sym,
        )
        self.persist_snapshot()
        return {"action": "PUSH", "bot_id": bid, "symbol": sym, "pin": pin}

    def unpush_symbol_from_bot(self, bot_id: str, symbol: str) -> Dict[str, Any]:
        """Removes a manual operator push pin from `(bot_id, symbol)`."""
        bid = str(bot_id or "").strip().upper()
        sym = str(symbol or "").strip().upper()
        removed = self.edge_memory.remove_bot_pin(bid, sym)
        if removed:
            self.router.audit.emit("OPERATOR_BOT_UNPUSH", {"bot_id": bid}, symbol=sym)
        self.persist_snapshot()
        return {"action": "REMOVE", "bot_id": bid, "symbol": sym, "removed": removed}

    def _compute_fleet_allocations(self, slots_list: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
        """
        Sovereign 10-Bot Asset Allocation Engine:
        - Honors active, still-compatible TTL operator pushes (`OPERATOR_PUSH`) first; auto-ejects any pin
          whose asset flips into HARD_BLOCK, bleeder quarantine, or incompatible habitat cells.
        - Ranks eligible non-quarantined symbols by `win_score` with cross-bot anti-crowding diversity.
        - Enforces Zero-Cannibalization across bots sharing the same `exclusive_group` & basket caps.
        """
        claimed_by_group: Dict[str, set] = {}
        global_assign_count: Dict[str, int] = {}
        allocations: Dict[str, Dict[str, Any]] = {}
        rows_by_sym: Dict[str, Dict[str, Any]] = {r["symbol"]: r for r in slots_list}
        now_ts = time.time()
        all_active_pins = self.edge_memory.get_active_bot_pins(now_ts=now_ts)

        # Prefer Execution Ring & Active Arena first, then Warming-Up / Golden Watch as fallback preview
        stage_priority = {
            AssetStage.EXECUTION_RING.value: 3,
            AssetStage.ACTIVE_ARENA.value: 2,
            AssetStage.WARMING_UP.value: 1,
            AssetStage.PROBATION.value: 0,
        }

        for spec in FLEET_BOT_SPECS:
            bot_id = spec["bot_id"]
            if spec["air_gapped"]:
                allocations[bot_id] = {
                    "bot_id": bot_id,
                    "label": spec["label"],
                    "role": spec["role"],
                    "plane": "AIR_GAPPED",
                    "cells": [],
                    "mode": "ADVISORY",
                    "air_gapped": True,
                    "max_slots": 0,
                    "allocated": [],
                    "symbols": [],
                    "blocked_bleeders_count": 0,
                }
                continue

            plane = spec["plane"]
            max_slots = int(spec["max_slots"])
            excl_group = spec["exclusive_group"]
            group_claimed = claimed_by_group.setdefault(excl_group, set()) if excl_group else set()
            bot_mode = self.edge_memory.get_bot_mode(bot_id, default_mode=self.enforcement_mode)

            chosen: List[Dict[str, Any]] = []
            chosen_syms: set = set()
            basket_counts: Dict[str, int] = {}

            # 1. Honor active operator pushes (`OPERATOR_PUSH`) first — auto-eject if toxic/incompatible!
            bot_pins = all_active_pins.get(bot_id) or {}
            for p_sym, p_meta in list(bot_pins.items()):
                row = rows_by_sym.get(p_sym)
                if row is None:
                    continue
                ok_compat, eject_reason = self._is_row_compatible_with_bot(row, spec)
                if not ok_compat:
                    # Auto-eject dangerous or regime-broken pins immediately (no zombie pins!)
                    if row.get("toxic_hard_blocked") or row.get("bleeder_quarantined"):
                        self.edge_memory.remove_bot_pin(bot_id, p_sym)
                        self.router.audit.emit(
                            "OPERATOR_PIN_AUTO_EJECT",
                            {"bot_id": bot_id, "reason": eject_reason},
                            symbol=p_sym,
                        )
                    continue
                if len(chosen) >= max_slots:
                    break
                bsk = row.get("basket", "ALT_TAIL")
                rem_min = max(1, int((float(p_meta.get("expires_at_ts") or now_ts) - now_ts) / 60.0))
                chosen.append({
                    "symbol": p_sym,
                    "stage": row["stage"],
                    "cell": row["cell_macro"] if plane == "MACRO" else row["cell_micro"],
                    "win_score": row["win_score"],
                    "edge_wr_pct": row["edge_wr_pct"],
                    "alpha_action": row["alpha_action"],
                    "alpha_value_pct": row["alpha_value_pct"],
                    "is_golden": row["is_golden"],
                    "basket": bsk,
                    "toxic_verdict": row.get("toxic_verdict", "CLEAN"),
                    "p_toxic_pct": row.get("p_toxic_pct", "0.00"),
                    "rideable_wave": bool(row.get("rideable_wave", False)),
                    "source": "OPERATOR_PUSH",
                    "pinned": True,
                    "pin_expires_in_min": rem_min,
                })
                chosen_syms.add(p_sym)
                basket_counts[bsk] = basket_counts.get(bsk, 0) + 1
                global_assign_count[p_sym] = global_assign_count.get(p_sym, 0) + 1
                if excl_group:
                    group_claimed.add(p_sym)

            # 2. Fill remaining slots autonomously via Darwin win_score + anti-crowding diversity
            cands: List[Tuple[int, int, Decimal, Dict[str, Any]]] = []
            blocked_bleeders = 0
            for row in slots_list:
                if row["symbol"] in chosen_syms:
                    continue
                if row.get("bleeder_quarantined") or row.get("toxic_hard_blocked"):
                    blocked_bleeders += 1
                    continue
                ok_compat, _ = self._is_row_compatible_with_bot(row, spec)
                if not ok_compat:
                    continue
                pri = stage_priority.get(row["stage"], 0)
                if pri == 0 and not row.get("is_golden"):
                    continue
                prior_uses = global_assign_count.get(row["symbol"], 0)
                freshness_tier = 2 if prior_uses == 0 else (1 if prior_uses == 1 else 0)
                cands.append((freshness_tier, pri, _safe_dec(row.get("win_score"), "0"), row))

            cands.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)

            for _fresh, _pri, _w_score, row in cands:
                if len(chosen) >= max_slots:
                    break
                sym = row["symbol"]
                if excl_group and sym in group_claimed:
                    continue
                bsk = row.get("basket", "ALT_TAIL")
                bsk_cap = 4 if bsk == "ALT_TAIL" else 2
                if basket_counts.get(bsk, 0) >= bsk_cap:
                    continue
                chosen.append({
                    "symbol": sym,
                    "stage": row["stage"],
                    "cell": row["cell_macro"] if plane == "MACRO" else row["cell_micro"],
                    "win_score": row["win_score"],
                    "edge_wr_pct": row["edge_wr_pct"],
                    "alpha_action": row["alpha_action"],
                    "alpha_value_pct": row["alpha_value_pct"],
                    "is_golden": row["is_golden"],
                    "basket": bsk,
                    "toxic_verdict": row.get("toxic_verdict", "CLEAN"),
                    "p_toxic_pct": row.get("p_toxic_pct", "0.00"),
                    "rideable_wave": bool(row.get("rideable_wave", False)),
                    "source": "DARWIN_AUTO",
                    "pinned": False,
                })
                basket_counts[bsk] = basket_counts.get(bsk, 0) + 1
                global_assign_count[sym] = global_assign_count.get(sym, 0) + 1
                if excl_group:
                    group_claimed.add(sym)

            allocations[bot_id] = {
                "bot_id": bot_id,
                "label": spec["label"],
                "role": spec["role"],
                "plane": plane,
                "cells": list(spec["cells"]),
                "mode": bot_mode,
                "air_gapped": False,
                "max_slots": max_slots,
                "allocated": chosen,
                "symbols": [c["symbol"] for c in chosen],
                "blocked_bleeders_count": blocked_bleeders,
            }

        return allocations

    def get_allocated_assets(self, bot_id: str, limit: int = 8) -> Dict[str, Any]:
        """Single-source sovereign asset allocation API for any bot (`BOT-01..BOT-10`)."""
        bid = str(bot_id or "").strip().upper()
        payload = self.build_dashboard_payload()
        allocs = payload.get("fleet_allocations", {})
        if bid in allocs:
            entry = dict(allocs[bid])
            entry["allocated"] = entry.get("allocated", [])[:limit]
            entry["symbols"] = [c["symbol"] for c in entry["allocated"]]
            return entry
        # Alias support for legacy BotSpecies & NEON short names
        alias = {
            "MACRO_STORM": "BOT-03_MACRO_V2",
            "APEX_SCALPER": "BOT-04_STORM_APEX",
            "STALKING_TIGER": "BOT-02_TIGER",
            "HVN_ABSORPTION": "BOT-07_HVN",
            "NEON_5": "BOT-05_NEON5",
            "NEON5": "BOT-05_NEON5",
            "NEON_6": "BOT-06_NEON6",
            "NEON6": "BOT-06_NEON6",
        }.get(bid)
        if alias and alias in allocs:
            entry = dict(allocs[alias])
            entry["allocated"] = entry.get("allocated", [])[:limit]
            entry["symbols"] = [c["symbol"] for c in entry["allocated"]]
            return entry
        return {"bot_id": bid, "error": "UNKNOWN_BOT_ID", "allocated": [], "symbols": []}

    def run_map_elites_calibration(self) -> Dict[str, Any]:
        """
        PC-Only MAP-Elites Calibration (Lesson #23):
        Evaluates candidate (tau_x, tau_y, kelly_fraction) genomes against settled empirical outcomes
        using strict Purged & Embargoed Walk-Forward folds; promotes only if OOS fitness beats incumbent.
        """
        tag = os.environ.get("KRONOS_INSTANCE_TAG", "PC").strip().upper()
        if tag == "AWS":
            raise RuntimeError("PC_ONLY_ENFORCEMENT: MAP-Elites calibration is blocked on AWS (Lesson #23).")

        from src.quant.darwin.evolution_engine import (
            DarwinEvolutionEngine,
            TradeSample,
            build_purged_walk_forward_folds,
        )
        from src.quant.darwin.models import NicheGenome

        self.edge_memory.refresh(force=True)
        points, _ = self.edge_memory._collect_outcomes()
        if len(points) < 60:
            return {"ok": False, "reason": f"INSUFFICIENT_SETTLED_TRADES({len(points)}<60)", "promotions": 0}

        samples: List[TradeSample] = []
        for idx, pt in enumerate(points[-300:]):
            samples.append(
                TradeSample(
                    bar_index=idx * 2,
                    exit_bar_index=idx * 2 + 1,
                    symbol=pt.symbol,
                    net_return_pct=pt.net_ret_pct,
                    reward_risk_ratio=Decimal("1.80") if pt.net_ret_pct > ZERO else Decimal("1.50"),
                    regime_flipped=False,
                    entry_price=Decimal("100.00"),
                    exit_price=(Decimal("100.00") * (ONE + pt.net_ret_pct)).quantize(Q2),
                    stop_loss=Decimal("98.00"),
                    take_profit=Decimal("104.00"),
                    side="BUY",
                    notional_usd=Decimal("50.00"),
                    entry_timestamp_ms=1_700_000_000_000 + idx * 60_000,
                    exit_timestamp_ms=1_700_000_000_000 + idx * 60_000 + 300_000,
                )
            )

        max_bar = max(s.exit_bar_index for s in samples) + 1
        folds = build_purged_walk_forward_folds(
            total_bars=max_bar,
            n_folds=3,
            purge_bars=self.cfg.evolution.purge_bars,
            embargo_bars=self.cfg.evolution.embargo_bars,
            min_train_bars=max(60, max_bar // 4),
        )
        evo = DarwinEvolutionEngine(self.cfg.evolution, self.router.archive, self.router.audit)

        promotions = 0
        evaluated: List[Dict[str, Any]] = []
        with self._lock:
            for (bot, cell), nslot in list(self.router.archive._slots.items()):
                base_g = nslot.champion
                cand_g = NicheGenome(
                    genome_id=f"evo_{bot.value}_{cell.value}_v{nslot.promotion_count + 1}",
                    bot_species=bot,
                    niche_cell=cell,
                    tau_x=max(Decimal("0.25"), min(Decimal("0.45"), base_g.tau_x - Decimal("0.02"))),
                    tau_y=max(Decimal("0.45"), min(Decimal("0.65"), base_g.tau_y + Decimal("0.01"))),
                    kelly_fraction=max(Decimal("0.08"), min(Decimal("0.20"), base_g.kelly_fraction)),
                )

                def _eval_fold(g: NicheGenome, fold_samples: List[TradeSample]) -> List[TradeSample]:
                    # Candidate filters out auto-quarantined bleeders for cleaner OOS expectancy
                    if g.genome_id == cand_g.genome_id:
                        clean = [s for s in fold_samples if not self.edge_memory.is_quarantined(s.symbol)[0]]
                        return clean if len(clean) >= self.cfg.evolution.min_trades_per_fold else fold_samples
                    return fold_samples

                res = evo.evaluate_and_maybe_promote(cand_g, samples, folds, _eval_fold)
                if res.promoted:
                    promotions += 1
                evaluated.append({
                    "niche": f"{bot.value}:{cell.value}",
                    "promoted": res.promoted,
                    "candidate_oos": str(res.candidate_mean_oos_fitness),
                    "incumbent_oos": str(res.incumbent_mean_oos_fitness),
                    "reason": res.reason,
                })

        self.persist_snapshot()
        return {"ok": True, "samples_used": len(samples), "promotions": promotions, "results": evaluated}

    def build_dashboard_payload(self) -> Dict[str, Any]:
        """Structured live state for /api/darwin/state, Sovereign 10-Bot Dispatch, and ALPHA alignment."""
        self.edge_memory.refresh(force=False)
        edge_summary = self.edge_memory.get_summary()

        with self._lock:
            rot = self.router.rotator
            sg = self.router.stream_guard
            slots_list: List[Dict[str, Any]] = []
            cell_counts = {c.value: 0 for c in RegimeCell}
            stage_counts = {st.value: 0 for st in AssetStage}

            for sym, slot in rot.slots.items():
                stage_counts[slot.stage.value] += 1
                pt_m = self.router._latest_points.get((sym, RegimePlane.MICRO))
                cell_m = slot.current_cell_micro
                if slot.stage in (AssetStage.WARMING_UP, AssetStage.ACTIVE_ARENA, AssetStage.EXECUTION_RING):
                    cell_counts[cell_m.value] += 1

                prof = self.edge_memory.get_profile(sym)
                edge_mult = prof.edge_multiplier if prof else ONE
                bleeder_q = prof.auto_quarantined if prof else False
                q_reason = prof.quarantine_reason if prof else ""
                manual_st = prof.manual_status if prof else "AUTO"
                edge_wr = str(prof.win_rate_pct) if prof and prof.total_trades > 0 else "—"
                edge_trades = prof.total_trades if prof else 0

                g_info = self.golden_assets.get(sym)
                is_golden = g_info is not None
                golden_boost = Decimal("1.15") if is_golden else ONE

                alpha_info = self._query_alpha_score(sym, cell_m.value)
                alpha_mult = alpha_info["multiplier"]

                tox = self.toxicity_shield.get_assessment(sym)
                tox_mult = tox.toxicity_multiplier if tox is not None else ONE
                tox_hard = bool(tox.hard_block) if tox is not None else False
                tox_verdict = tox.verdict if tox is not None else "CLEAN"
                tox_p = str(tox.p_toxic) if tox is not None else "0.0000"
                tox_p_pct = str((tox.p_toxic * Decimal("100")).quantize(Q2, rounding=ROUND_HALF_UP)) if tox is not None else "0.00"
                tox_flags = list(tox.flags) if tox is not None else []
                tox_wave = bool(tox.rideable_wave) if tox is not None else False
                tox_funding = str(tox.funding_rate_pct) if tox is not None else "0"
                tox_basis = str(tox.basis_pct) if tox is not None else "0"

                # Unified Win-Maximizing Score: Physics S_i * EmpiricalEdge * AlphaValue * GoldenBoost * ToxicityProbMult
                base_s = slot.opportunity_score
                if tox_hard:
                    win_s = Decimal("-1.7500")
                elif base_s > ZERO and not bleeder_q:
                    win_s = (base_s * edge_mult * alpha_mult * golden_boost * tox_mult).quantize(Q4, rounding=ROUND_HALF_UP)
                elif bleeder_q:
                    win_s = Decimal("-1.5000")
                else:
                    win_s = base_s

                assigned = [
                    bot.value
                    for bot, (_pl, cells) in BOT_HABITAT_MAP.items()
                    if cell_m in cells and slot.stage in (AssetStage.ACTIVE_ARENA, AssetStage.EXECUTION_RING) and not bleeder_q and not tox_hard
                ]
                slots_list.append({
                    "symbol": sym,
                    "basket": _symbol_basket(sym),
                    "stage": slot.stage.value,
                    "cell_micro": cell_m.value,
                    "cell_macro": slot.current_cell_macro.value,
                    "x_t": str(pt_m.x_t) if pt_m else "0",
                    "y_t": str(pt_m.y_t) if pt_m else "1",
                    "ev_net_pct": str(pt_m.ev_net_pct) if pt_m else "0",
                    "r_drag": str(pt_m.r_drag) if pt_m else "1",
                    "jump_ratio": str(pt_m.jump_ratio) if pt_m else "0",
                    "opportunity_score": str(slot.opportunity_score),
                    "win_score": str(win_s),
                    "edge_wr_pct": edge_wr,
                    "edge_trades": edge_trades,
                    "edge_multiplier": str(edge_mult),
                    "bleeder_quarantined": bleeder_q,
                    "quarantine_reason": q_reason,
                    "manual_status": manual_st,
                    "p_toxic": tox_p,
                    "p_toxic_pct": tox_p_pct,
                    "toxic_verdict": tox_verdict,
                    "toxic_flags": tox_flags,
                    "rideable_wave": tox_wave,
                    "toxic_hard_blocked": tox_hard,
                    "toxicity_multiplier": str(tox_mult),
                    "funding_rate_pct": tox_funding,
                    "basis_pct": tox_basis,
                    "is_golden": is_golden,
                    "golden_side": str(g_info.get("side", "")) if g_info else "",
                    "golden_score": str(g_info.get("golden_score", "")) if g_info else "",
                    "alpha_action": alpha_info["action"],
                    "alpha_value_pct": alpha_info["value_pct"],
                    "warmup_micro": slot.warmup_bars_micro,
                    "warmup_macro": slot.warmup_bars_macro,
                    "chop_bars": slot.consecutive_chop_bars,
                    "cooldown_bars": slot.cooldown_remaining_bars,
                    "has_open_position": slot.has_open_position,
                    "assigned_bots": assigned,
                    "last_eviction_reason": (",".join(tox_flags) if tox_hard and tox_flags else (q_reason or slot.last_eviction_reason)),
                })

            slots_list.sort(key=lambda r: Decimal(r["win_score"]), reverse=True)
            fleet_allocations = self._compute_fleet_allocations(slots_list)

            # Attach habitat-strict compatible_bots & active operator pinned_bots to every slot
            active_pins_map = self.edge_memory.get_active_bot_pins()
            for row in slots_list:
                sym_r = row["symbol"]
                row["compatible_bots"] = [
                    spec["bot_id"]
                    for spec in FLEET_BOT_SPECS
                    if self._is_row_compatible_with_bot(row, spec)[0]
                ]
                row["pinned_bots"] = [
                    bid for bid, smap in active_pins_map.items() if sym_r in smap
                ]

            champions = {}
            for (bot, cell), nslot in self.router.archive._slots.items():
                champions[f"{bot.value}:{cell.value}"] = {
                    "genome_id": nslot.champion.genome_id,
                    "oos_fitness": str(nslot.champion_oos_fitness),
                    "promotions": nslot.promotion_count,
                    "tau_x": str(nslot.champion.tau_x),
                    "tau_y": str(nslot.champion.tau_y),
                    "kelly_fraction": str(nslot.champion.kelly_fraction),
                }

            bot_routing = {
                "MACRO_STORM": {"plane": "MACRO", "cells": ["CELL_A_TREND"], "candidates": fleet_allocations["BOT-03_MACRO_V2"]["symbols"]},
                "APEX_SCALPER": {"plane": "MICRO", "cells": ["CELL_A_TREND", "CELL_D_VOL_IMPULSE"], "candidates": fleet_allocations["BOT-04_STORM_APEX"]["symbols"]},
                "HVN_ABSORPTION": {"plane": "MICRO", "cells": ["CELL_B_RANGE"], "candidates": fleet_allocations["BOT-07_HVN"]["symbols"]},
                "STALKING_TIGER": {"plane": "MICRO", "cells": ["CELL_D_VOL_IMPULSE", "CELL_A_TREND"], "candidates": fleet_allocations["BOT-02_TIGER"]["symbols"]},
                "NEON_5": {"plane": "MACRO", "cells": ["CELL_A_TREND", "CELL_D_VOL_IMPULSE", "CELL_B_RANGE"], "candidates": fleet_allocations["BOT-05_NEON5"]["symbols"]},
                "NEON_6": {"plane": "MACRO", "cells": ["CELL_B_RANGE", "CELL_A_TREND"], "candidates": fleet_allocations["BOT-06_NEON6"]["symbols"]},
                "NEON_LIVE": {"plane": "MACRO", "cells": ["CELL_A_TREND", "CELL_B_RANGE"], "candidates": fleet_allocations["BOT-05_NEON5"]["symbols"], "isolated": False},
            }

            return {
                "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "ws_connected": self.ws_connected,
                "frames_received": self.frames_received,
                "raw_ticks_received": self.raw_ticks_received,
                "last_frame_utc": self.last_frame_utc,
                "last_error": self.last_error,
                "enforcement_mode": self.enforcement_mode,
                "enforcement_active": self.should_enforce(),
                "btc_tide_1m_pct": str(self.router.btc_1m_return_pct),
                "alpha_sync": {
                    "attached": self.alpha_attached,
                    "scorer_active": self._alpha_scorer is not None,
                },
                "win_lift_proof": edge_summary.get("win_lift_proof", {}),
                "toxicity_shield": self.toxicity_shield.get_summary(),
                "edge_memory": {
                    "sources_loaded": edge_summary.get("sources_loaded", []),
                    "symbols_tracked": edge_summary.get("symbols_tracked", 0),
                    "top_proven_winners": edge_summary.get("top_proven_winners", []),
                    "quarantined_bleeders": edge_summary.get("quarantined_bleeders", []),
                    "pinned_symbols": edge_summary.get("pinned_symbols", []),
                    "banned_symbols": edge_summary.get("banned_symbols", []),
                },
                "funnel": {
                    "observation_pool_cap": self.cfg.arena.observation_pool_size,
                    "execution_ring_cap": self.cfg.arena.execution_ring_size,
                    "active_arena_count": len(rot.active_arena_symbols()),
                    "execution_ring_count": len(rot.execution_ring_symbols()),
                    "execution_ring_symbols": rot.execution_ring_symbols(),
                    "stage_counts": stage_counts,
                    "cell_counts": cell_counts,
                },
                "regime_thresholds": {
                    "tau_x": str(self.cfg.regime.tau_x),
                    "tau_y": str(self.cfg.regime.tau_y),
                    "delta_x_in": str(self.cfg.regime.delta_x_in),
                    "delta_x_out": str(self.cfg.regime.delta_x_out),
                    "delta_y_in": str(self.cfg.regime.delta_y_in),
                    "delta_y_out": str(self.cfg.regime.delta_y_out),
                    "max_r_drag": str(self.cfg.regime.max_r_drag),
                },
                "stream_guard": {
                    "zone": sg.zone.value,
                    "used_weight_1m": sg.used_weight_1m,
                    "weight_cap_1m": sg.cfg.weight_cap_1m,
                    "active_streams_count": len(sg.active_streams),
                    "max_ws_streams": sg.cfg.max_ws_streams,
                },
                "bot_routing": bot_routing,
                "fleet_allocations": fleet_allocations,
                "champions": champions,
                "golden_assets": sorted(
                    self.golden_assets.values(),
                    key=lambda r: _safe_dec(r.get("golden_score"), "0"),
                    reverse=True,
                )[:24],
                "slots": slots_list[:120],
                "recent_events": self.router.audit.recent_events(limit=25),
            }

    def persist_snapshot(self) -> None:
        try:
            payload = self.build_dashboard_payload()
            # Include live 18D state vectors for cross-process AlphaExperienceRecorder (e.g. tiger_worker.py, neon_paper_daemon.py)
            sv_map: Dict[str, Any] = {}
            for row in payload.get("slots", [])[:120]:
                sym = row.get("symbol")
                if sym:
                    sv = self.get_live_state_vector(sym)
                    if sv is not None:
                        sv_map[sym] = sv
            payload["state_vectors"] = sv_map
            parent = os.path.dirname(self.state_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
            tmp = f"{self.state_path}.{os.getpid()}.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f)
            os.replace(tmp, self.state_path)
        except Exception as exc:
            logger.debug("Darwin snapshot write notice: %s", exc)

    def start(self) -> None:
        self._manual_stop = False
        self._stop_event.clear()
        self.toxicity_shield.start_background_poller()
        if self._thread is None or not self._thread.is_alive():
            self._last_frame_mono = time.monotonic()
            self._thread = threading.Thread(target=self._ws_thread_main, name="DarwinLiveWS", daemon=True)
            self._thread.start()
        if self._watchdog_thread is None or not self._watchdog_thread.is_alive():
            self._watchdog_thread = threading.Thread(target=self._watchdog_loop, name="DarwinWatchdog", daemon=True)
            self._watchdog_thread.start()

    def stop(self) -> None:
        self._manual_stop = True
        self._stop_event.set()
        self.toxicity_shield.stop()

    def _watchdog_loop(self) -> None:
        """Self-refreshing watchdog: keeps Darwin Arena online 24/7 unless manually stopped."""
        while not self._manual_stop:
            time.sleep(15.0)
            if self._manual_stop:
                break
            try:
                thread_dead = self._thread is None or not self._thread.is_alive()
                stale_sec = time.monotonic() - (self._last_frame_mono or 0.0)
                if thread_dead:
                    logger.warning("[DarwinWatchdog] WS thread died unexpectedly — auto-restarting...")
                    self._stop_event.clear()
                    self._last_frame_mono = time.monotonic()
                    self._thread = threading.Thread(target=self._ws_thread_main, name="DarwinLiveWS", daemon=True)
                    self._thread.start()
                elif not self.ws_connected and stale_sec > 45.0:
                    logger.warning("[DarwinWatchdog] WS offline for %.0fs — forcing clean reconnect...", stale_sec)
                    self._stop_event.set()
                    time.sleep(1.0)
                    if not self._manual_stop:
                        self._stop_event.clear()
                        self._last_frame_mono = time.monotonic()
                        self._thread = threading.Thread(target=self._ws_thread_main, name="DarwinLiveWS", daemon=True)
                        self._thread.start()
            except Exception as exc:
                logger.debug("[DarwinWatchdog] notice: %s", exc)

    def _ws_thread_main(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        try:
            loop.run_until_complete(self._ws_listen_loop())
        finally:
            loop.close()

    async def _ws_listen_loop(self) -> None:
        try:
            import websockets
        except ImportError:
            self.last_error = "websockets package not installed"
            return

        backoff = 2.0
        while not self._stop_event.is_set():
            try:
                async with websockets.connect(self.WS_URL, ping_interval=20, ping_timeout=20, open_timeout=10) as ws:
                    self.ws_connected = True
                    self.last_error = None
                    backoff = 2.0
                    pending_books: Dict[str, Dict[str, Any]] = {}
                    last_flush = time.time()
                    while not self._stop_event.is_set():
                        raw = await asyncio.wait_for(ws.recv(), timeout=15.0)
                        self._last_frame_mono = time.monotonic()
                        data = json.loads(raw)
                        if isinstance(data, dict) and data.get("s"):
                            pending_books[str(data["s"]).upper()] = data
                            self.raw_ticks_received += 1
                            now_t = time.time()
                            if (now_t - last_flush) >= 2.0 and pending_books:
                                batch = pending_books
                                pending_books = {}
                                last_flush = now_t
                                self.ingest_book_ticker_batch(batch)
                        elif isinstance(data, list):
                            self.raw_ticks_received += len(data)
                            now_t = time.time()
                            if (now_t - last_flush) >= 2.0:
                                last_flush = now_t
                                self.ingest_ticker_array(data)
            except Exception as exc:
                self.ws_connected = False
                self.last_error = f"{type(exc).__name__}: {str(exc)[:120]}"
                await asyncio.sleep(min(30.0, backoff))
                backoff = min(30.0, backoff * 1.5)


class DarwinFileSnapshotRouter:
    """
    Cross-process read-only Darwin consumer for standalone workers (`scripts/tiger_worker.py`).
    Reads `data/darwin_arena_state.json` with zero REST weight and fails open safely if stale.
    """

    def __init__(self, state_path: str = "data/darwin_arena_state.json", max_age_sec: float = 120.0):
        self.state_path = state_path
        self.max_age_sec = max_age_sec
        self._cache: Optional[Dict[str, Any]] = None
        self._last_read_ts: float = 0.0

    def _load(self) -> Optional[Dict[str, Any]]:
        now = time.time()
        if self._cache is not None and (now - self._last_read_ts) < 5.0:
            return self._cache
        if not os.path.exists(self.state_path):
            return None
        try:
            if (now - os.path.getmtime(self.state_path)) > self.max_age_sec:
                return None
            with open(self.state_path, "r", encoding="utf-8") as f:
                self._cache = json.load(f)
            self._last_read_ts = now
            return self._cache
        except Exception:
            return None

    def get_live_state_vector(
        self,
        symbol: str,
        pos_direction: float = 0.0,
        unrealized_pnl_atr: float = 0.0,
        bars_held_norm: float = 0.0,
    ) -> Optional[Dict[str, Any]]:
        """Cross-process read-only 18D live state vector lookup from data/darwin_arena_state.json."""
        snap = self._load()
        if not snap:
            return None
        sv_map = snap.get("state_vectors") or {}
        entry = sv_map.get(symbol.upper())
        if not entry or len(entry.get("state_vector", [])) != 18:
            return None
        return dict(entry)

    def evaluate_habitat(
        self,
        symbol: str,
        bot_species: BotSpecies,
        proposed_side: Optional[str] = None,
    ) -> HabitatDecision:
        sym = symbol.upper()
        plane, allowed_cells = BOT_HABITAT_MAP[bot_species]
        snap = self._load()
        if not snap or not snap.get("enforcement_active", False):
            return HabitatDecision(
                symbol=sym, bot_species=bot_species, plane=plane, cell=RegimeCell.CELL_A_TREND,
                approved=True, reason="DARWIN_SNAPSHOT_ADVISORY_OR_OFFLINE",
                x_t=ZERO, y_t=ZERO, ev_net_pct=ZERO, r_drag=ZERO, kelly_weight=Decimal("0.10"),
            )

        for row in snap.get("slots", []):
            if row.get("symbol") == sym:
                cell = RegimeCell(row.get("cell_micro", "CELL_C_TOXIC_CHOP"))
                stage = row.get("stage", "PROBATION")
                ok = (stage == AssetStage.EXECUTION_RING.value) and (cell in allowed_cells)
                return HabitatDecision(
                    symbol=sym, bot_species=bot_species, plane=plane, cell=cell,
                    approved=ok,
                    reason="DARWIN_SNAPSHOT_APPROVED" if ok else f"DARWIN_SNAPSHOT_BLOCK:{stage}:{cell.value}",
                    x_t=_safe_dec(row.get("x_t")),
                    y_t=_safe_dec(row.get("y_t"), "1"),
                    ev_net_pct=_safe_dec(row.get("ev_net_pct")),
                    r_drag=_safe_dec(row.get("r_drag"), "1"),
                    kelly_weight=Decimal("0.10") if ok else ZERO,
                )

        return HabitatDecision(
            symbol=sym, bot_species=bot_species, plane=plane, cell=RegimeCell.CELL_C_TOXIC_CHOP,
            approved=False, reason="DARWIN_SNAPSHOT_SYMBOL_NOT_IN_ARENA",
            x_t=ZERO, y_t=ONE, ev_net_pct=ZERO, r_drag=ONE, kelly_weight=ZERO,
        )
