"""
webui/bot03_blueprint.py — Dedicated Independent Flask Blueprint for BOT-03 · MACRO V2.

Powers the standalone BOT-03 MACRO V2 Dashboard (#view-bot03 / /bot03):
  - Strategy: 1H Volatility-Squeeze 12h Coil Ignition + Forest Macro Breadth + 8h Carry + Quant Consultant ACR
    (0.0% mathematical trade overlap vs. BOT-01 LIGHTNING V2 and BOT-02 STALKING TIGER V3)
  - Bidirectional Darwin Integration:
      1) Pulls healthy non-chop (`!= CELL_C_TOXIC_CHOP`) verified crypto perpetuals from Darwin Arena
      2) Actively pushes & promotes BOT-03's top-scoring Golden Assets back into Darwin (`ingest_golden_assets`)
  - Truth-Grade Near-Realistic Paper Broker (`src/quant/execution_realism.py`):
      * Zero lookahead (confirmed closed 1h bar `[-2]` signals -> dynamic Almgren-Chriss + spread slipped fills)
      * Fine-grained 15m intrabar High/Low pessimistic bracket checks (SL always wins ties, 8 bps alt stop slip,
        hard TP limit cap, VIP0 maker/taker fees, real 8h perpetual funding drag, causal post-check ratchet)
  - Dedicated Paper Trades Table AND Dedicated Live Trades Table (AWS EC2 telemetry push receiver + historical live archive)
  - Strictly PAPER execution on PC / dashboard (AGENTS.md Invariant #8; live execution locked exclusively to AWS)

Endpoints:
  - GET  /api/bot03/state
  - GET  /api/bot03/symbol/<symbol>?chart_tf=1h
  - POST /api/bot03/scan
  - POST /api/bot03/control
  - POST /api/bot03/paper-order
  - POST /api/bot03/push-golden
  - POST /api/bot03/replay
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal, ROUND_HALF_UP
from typing import Any, Dict, List, Optional, Tuple

import certifi
import requests
from flask import Blueprint, jsonify, request

from src.quant.advisory_consultant import AdvisoryConsultantEngine
from src.quant.config import LIVE_EXCLUDED_SYMBOLS
from src.quant.execution_realism import (
    ExecutionFrictionConfig,
    calculate_exact_trade_pnl,
    compute_dynamic_slippage_pct,
    compute_funding_drag_usd,
    evaluate_market_flatten_exit,
    evaluate_pessimistic_bracket_exit,
)
from src.quant.macro_v2_regime import (
    MACRO_V2_EXCLUDED_SYMBOLS,
    ForestBreadthSnapshot,
    MacroV2Candidate,
    MacroV2Config,
    MacroV2RegimeEvaluator,
    compute_atr_window,
    compute_ema_series,
    compute_ker_window,
    compute_rolling_vwap,
    parse_macro_bar,
)
from src.quant.unified_trade_reporter import read_unified_trades, report_unified_trade

logger = logging.getLogger("kronos.bot03_dash")

ZERO = Decimal("0")
ONE = Decimal("1")
TWO = Decimal("2")
HUNDRED = Decimal("100")

DEFAULT_STATE_PATH = os.path.join("data", "bot03_macro_v2", "bot_state.json")

DEFAULT_KNOBS: Dict[str, Any] = {
    "squeeze_box_bars": 12,
    "max_box_width_atr": "4.20",
    "max_vc_ratio": "0.98",
    "min_ker_12": "0.22",
    "min_vol_mult": "1.25",
    "breadth_long_pct": "55.0",
    "breadth_short_pct": "45.0",
    "outer_close_pct": "65.0",
    "min_taker_delta_pct": "4.0",
    "min_acr_score": "0.55",
    "sl_atr_mult": "2.00",
    "tp_atr_mult": "3.60",
    "be_ratchet_r": "1.15",
    "ratchet_lock_r": "0.40",
    "trail_atr_mult": "1.50",
    "max_hold_hours": 16,
    "max_slots": 2,
    "paper_notional_usd": "50.00",
    "golden_score_threshold": "0.60",
    "enable_session_guard": True,
}

CORE_MACRO_UNIVERSE = [
    "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
    "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "AAVEUSDT",
    "TAOUSDT", "RENDERUSDT", "APTUSDT", "ARBUSDT", "INJUSDT",
    "OPUSDT", "TIAUSDT", "ONDOUSDT", "LTCUSDT", "UNIUSDT",
]


def _d(val: Any, default: str = "0") -> Decimal:
    try:
        d = Decimal(str(val))
        return d if d.is_finite() else Decimal(default)
    except Exception:
        return Decimal(default)


class Bot03MacroV2Runner:
    """
    Independent BOT-03 MACRO V2 24/7 Paper Execution Sandbox, Darwin Golden-Asset Feeder & Dashboard Controller.
    """

    def __init__(
        self,
        index_engine: Any = None,
        carry_specialist: Any = None,
        news_specialist: Any = None,
        volume_profile_cache: Any = None,
        darwin_daemon: Any = None,
        aws_bridge: Any = None,
        experience_recorder: Any = None,
        state_path: str = DEFAULT_STATE_PATH,
    ):
        self.index_engine = index_engine
        self.carry_specialist = carry_specialist
        self.news_specialist = news_specialist
        self.volume_profile_cache = volume_profile_cache
        self.darwin_daemon = darwin_daemon
        self.aws_bridge = aws_bridge
        self.experience_recorder = experience_recorder
        self.state_path = state_path
        self._lock = threading.RLock()
        self._friction_cfg = ExecutionFrictionConfig(stress_multiplier=ONE)
        self._consultant = AdvisoryConsultantEngine()

        self.auto_trade: bool = True  # 24/7 PC Realistic Paper Sandbox enabled by default
        self.paper_equity_usd: Decimal = Decimal("200.00")
        self.initial_equity_usd: Decimal = Decimal("200.00")
        self.open_positions: Dict[str, Dict[str, Any]] = {}
        self.closed_trades: List[Dict[str, Any]] = []
        self.cooldowns: Dict[str, Dict[str, Any]] = {}
        self.knobs: Dict[str, Any] = dict(DEFAULT_KNOBS)

        self.last_scan_utc: Optional[str] = None
        self.last_forest: Dict[str, Any] = {
            "macro_regime": "UNKNOWN",
            "breadth_pct": "50.0",
            "dispersion_12h_pct": "0.00",
            "coins_above_spine": 0,
            "total_coins": 0,
            "btc_price": None,
            "btc_ema20": None,
            "btc_ema50": None,
            "btc_ema200": None,
            "btc_ret_4h_pct": None,
            "btc_ret_24h_pct": None,
            "btc_bull_spine": False,
            "btc_bear_spine": False,
        }
        self.last_watchlist: List[Dict[str, Any]] = []
        self.last_golden_assets: List[Dict[str, Any]] = []
        self.last_darwin_push: Dict[str, Any] = {"admitted": [], "golden_count": 0, "pushed_at_utc": None}
        self.last_darwin_summary: Dict[str, int] = {"non_chop": 0, "chop_shielded": 0, "total_slots": 0, "golden_in_darwin": 0}
        self._last_eval_bar_ms: Dict[str, int] = {}
        self._scan_inflight: bool = False
        self._daemon_thread: Optional[threading.Thread] = None
        self._daemon_stop = threading.Event()

        self._load_state()

    def _build_v2_cfg(self) -> MacroV2Config:
        k = self.knobs
        return MacroV2Config(
            squeeze_box_bars=max(6, min(36, int(k.get("squeeze_box_bars", 12)))),
            max_box_width_atr=max(Decimal("1.50"), min(Decimal("8.00"), _d(k.get("max_box_width_atr", "4.20"), "4.20"))),
            max_vc_ratio=max(Decimal("0.55"), min(Decimal("1.40"), _d(k.get("max_vc_ratio", "0.98"), "0.98"))),
            min_ker_12=max(Decimal("0.05"), min(Decimal("0.75"), _d(k.get("min_ker_12", "0.22"), "0.22"))),
            min_vol_mult=max(Decimal("0.60"), min(Decimal("3.50"), _d(k.get("min_vol_mult", "1.25"), "1.25"))),
            breadth_long_min=max(Decimal("0.35"), min(Decimal("0.90"), _d(k.get("breadth_long_pct", "55.0"), "55.0") / HUNDRED)),
            breadth_short_max=max(Decimal("0.10"), min(Decimal("0.65"), _d(k.get("breadth_short_pct", "45.0"), "45.0") / HUNDRED)),
            outer_close_loc=max(Decimal("0.50"), min(Decimal("0.90"), _d(k.get("outer_close_pct", "65.0"), "65.0") / HUNDRED)),
            min_taker_delta_ratio=max(ZERO, min(Decimal("0.35"), _d(k.get("min_taker_delta_pct", "4.0"), "4.0") / HUNDRED)),
            min_acr_score=max(Decimal("0.35"), min(Decimal("0.85"), _d(k.get("min_acr_score", "0.55"), "0.55"))),
            sl_atr_mult=max(Decimal("1.20"), min(Decimal("3.80"), _d(k.get("sl_atr_mult", "2.00"), "2.00"))),
            tp_atr_mult=max(Decimal("2.20"), min(Decimal("6.50"), _d(k.get("tp_atr_mult", "3.60"), "3.60"))),
            be_ratchet_r=max(Decimal("0.70"), min(Decimal("2.50"), _d(k.get("be_ratchet_r", "1.15"), "1.15"))),
            ratchet_lock_r=max(Decimal("0.10"), min(Decimal("1.20"), _d(k.get("ratchet_lock_r", "0.40"), "0.40"))),
            trail_atr_mult=max(Decimal("0.80"), min(Decimal("3.00"), _d(k.get("trail_atr_mult", "1.50"), "1.50"))),
            max_hold_hours=max(2, min(48, int(k.get("max_hold_hours", 16)))),
            max_concurrent_positions=max(1, min(5, int(k.get("max_slots", 3)))),
            golden_score_threshold=max(Decimal("0.40"), min(Decimal("0.90"), _d(k.get("golden_score_threshold", "0.60"), "0.60"))),
            enable_session_guard=bool(k.get("enable_session_guard", True)),
        )

    def start_daemon(self, interval_seconds: float = 60.0) -> None:
        """Starts the 24/7 background realistic paper-trading, position-management & Darwin Golden-Asset sync loop."""
        if self._daemon_thread is not None and self._daemon_thread.is_alive():
            return
        self._daemon_stop.clear()

        def _loop():
            while not self._daemon_stop.is_set():
                try:
                    self.run_scan_cycle(allow_auto_entry=None)
                except Exception as err:
                    logger.debug("BOT-03 MACRO V2 24/7 daemon cycle notice: %s", err)
                self._daemon_stop.wait(timeout=max(15.0, float(interval_seconds)))

        self._daemon_thread = threading.Thread(target=_loop, name="BOT03MacroV2Daemon", daemon=True)
        self._daemon_thread.start()

    # ------------------------------------------------------------------
    # Atomic State Persistence
    # ------------------------------------------------------------------
    def _load_state(self) -> None:
        if not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.auto_trade = bool(data.get("auto_trade", True))
            self.paper_equity_usd = _d(data.get("paper_equity_usd", "200.00"), "200.00")
            self.initial_equity_usd = _d(data.get("initial_equity_usd", "200.00"), "200.00")
            self.open_positions = dict(data.get("open_positions") or {})
            self.closed_trades = list(data.get("closed_trades") or [])[-250:]
            self.cooldowns = dict(data.get("cooldowns") or {})
            saved_knobs = data.get("knobs") or {}
            self.knobs = {**DEFAULT_KNOBS, **saved_knobs}
            self.last_scan_utc = data.get("last_scan_utc")
            if isinstance(data.get("last_golden_assets"), list):
                self.last_golden_assets = data["last_golden_assets"][:24]
        except Exception as err:
            logger.debug("BOT-03 V2 state load warning: %s", err)

    def _save_state(self) -> None:
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = f"{self.state_path}.tmp.{os.getpid()}"
            payload = {
                "version": "2.0.0",
                "strategy": "BOT03_MACRO_V2_SQUEEZE_CARRY_ACR",
                "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "auto_trade": self.auto_trade,
                "paper_equity_usd": str(self.paper_equity_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
                "initial_equity_usd": str(self.initial_equity_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
                "open_positions": self.open_positions,
                "closed_trades": self.closed_trades[-250:],
                "cooldowns": self.cooldowns,
                "knobs": self.knobs,
                "last_scan_utc": self.last_scan_utc,
                "last_golden_assets": self.last_golden_assets[:24],
            }
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.state_path)
        except Exception as err:
            logger.debug("BOT-03 V2 state save warning: %s", err)

    # ------------------------------------------------------------------
    # Darwin Arena Bidirectional Feed & Market Data
    # ------------------------------------------------------------------
    def _get_darwin_slot_map(self) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, int]]:
        slot_map: Dict[str, Dict[str, Any]] = {}
        counts = {"non_chop": 0, "chop_shielded": 0, "total_slots": 0, "golden_in_darwin": 0}
        snap = None
        try:
            if self.darwin_daemon is not None and hasattr(self.darwin_daemon, "get_snapshot"):
                snap = self.darwin_daemon.get_snapshot()
        except Exception:
            snap = None
        if not isinstance(snap, dict):
            state_file = os.path.join("data", "darwin_arena_state.json")
            if os.path.exists(state_file):
                try:
                    with open(state_file, "r", encoding="utf-8") as f:
                        snap = json.load(f)
                except Exception:
                    snap = None

        if isinstance(snap, dict):
            counts["golden_in_darwin"] = len(snap.get("golden_assets") or [])
            for row in snap.get("slots", []):
                sym = str(row.get("symbol", "")).upper()
                if not sym:
                    continue
                cell_macro = str(row.get("cell_macro") or row.get("cell_micro") or "CELL_A_TREND").upper()
                cell_micro = str(row.get("cell_micro") or "CELL_A_TREND").upper()
                stage = str(row.get("stage", "UNKNOWN")).upper()
                tox_verdict = str(row.get("toxicity_verdict", "OK")).upper()
                bleeder_q = bool(row.get("bleeder_quarantined") or row.get("quarantined"))
                status_val = str(row.get("status", row.get("slot_status", ""))).upper()
                try:
                    opp = float(row.get("opportunity_score", 0) or 0)
                except Exception:
                    opp = 0.0
                from src.quant.core_base_plumbing import is_darwin_slot_blocked
                blocked, _ = is_darwin_slot_blocked({
                    "cell_micro": cell_micro,
                    "toxicity_verdict": tox_verdict,
                    "bleeder_quarantined": bleeder_q,
                    "status": status_val,
                })
                is_chop = blocked or (cell_macro == "CELL_C_TOXIC_CHOP" and cell_micro == "CELL_C_TOXIC_CHOP")
                slot_map[sym] = {
                    "cell_macro": cell_macro,
                    "cell_micro": "CELL_C_TOXIC_CHOP" if blocked else cell_micro,
                    "effective_cell": "CELL_C_TOXIC_CHOP" if is_chop else cell_macro,
                    "stage": stage,
                    "opportunity_score": opp,
                    "toxicity_verdict": tox_verdict,
                    "bleeder_quarantined": bleeder_q,
                    "status": status_val,
                }
                counts["total_slots"] += 1
                if is_chop:
                    counts["chop_shielded"] += 1
                else:
                    counts["non_chop"] += 1
        return slot_map, counts

    def _get_verified_allowlist(self) -> set:
        try:
            if self.darwin_daemon is not None and hasattr(self.darwin_daemon, "cfg"):
                al = getattr(self.darwin_daemon.cfg.arena, "verified_crypto_allowlist", None)
                if al:
                    return set(al)
        except Exception:
            pass
        spec_p = os.path.join("config", "darwin_spec.json")
        if os.path.exists(spec_p):
            try:
                with open(spec_p, "r", encoding="utf-8") as f:
                    doc = json.load(f)
                return set((doc.get("scope") or {}).get("verified_crypto_allowlist") or [])
            except Exception:
                pass
        return set()

    def _select_universe(
        self,
        slot_map: Dict[str, Dict[str, Any]],
        ticker_map: Dict[str, Dict[str, Any]],
        limit: int = 20,
    ) -> List[str]:
        allowlist = self._get_verified_allowlist()
        excluded = set(MACRO_V2_EXCLUDED_SYMBOLS) | set(LIVE_EXCLUDED_SYMBOLS) | {"BTCUSDT"}
        chosen: List[str] = []
        seen = set()

        def _eligible(s: str) -> bool:
            if not s or not s.endswith("USDT") or s in seen or s in excluded:
                return False
            if allowlist and s not in allowlist:
                return False
            return True

        # 1. Always track open positions first
        for sym in list(self.open_positions.keys()):
            su = sym.upper()
            if _eligible(su):
                chosen.append(su)
                seen.add(su)

        # 2. Top Darwin Arena non-chop symbols by opportunity score (preferring CELL_A_TREND)
        darwin_ranked = sorted(
            [
                (s, info)
                for s, info in slot_map.items()
                if _eligible(s) and info.get("effective_cell") != "CELL_C_TOXIC_CHOP"
            ],
            key=lambda kv: (kv[1].get("cell_macro") == "CELL_A_TREND", kv[1].get("opportunity_score", 0.0)),
            reverse=True,
        )
        for sym, _ in darwin_ranked:
            if len(chosen) >= limit - 4:
                break
            chosen.append(sym)
            seen.add(sym)

        # 3. High-turnover ($60M+) verified crypto movers from 24h tickers so BOT-03 discovers fresh Golden Assets FOR Darwin!
        if ticker_map:
            liq_ranked = []
            for sym, tk in ticker_map.items():
                su = sym.upper()
                if not _eligible(su):
                    continue
                if slot_map.get(su, {}).get("effective_cell") == "CELL_C_TOXIC_CHOP":
                    continue
                qv = _d(tk.get("quoteVolume", "0"), "0")
                chg = abs(_d(tk.get("priceChangePercent", "0"), "0"))
                if qv >= Decimal("60000000") and chg <= Decimal("25.0"):
                    liq_ranked.append((qv, su))
            liq_ranked.sort(key=lambda x: x[0], reverse=True)
            for _, sym in liq_ranked:
                if len(chosen) >= limit:
                    break
                chosen.append(sym)
                seen.add(sym)

        # 4. Core liquid perpetual fallback
        for sym in CORE_MACRO_UNIVERSE:
            if len(chosen) >= limit:
                break
            if _eligible(sym):
                chosen.append(sym)
                seen.add(sym)

        return chosen[:limit]

    def _push_golden_assets_to_darwin(self, golden_rows: List[Dict[str, Any]]) -> Dict[str, Any]:
        """Pushes BOT-03's discovered Golden Assets directly into DarwinLiveArenaDaemon (and snapshot file fallback)."""
        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        if not golden_rows:
            return self.last_darwin_push

        if self.darwin_daemon is not None and hasattr(self.darwin_daemon, "ingest_golden_assets"):
            try:
                res = self.darwin_daemon.ingest_golden_assets(golden_rows, source_bot="BOT-03_MACRO_V2")
                self.last_darwin_push = {
                    "admitted": res.get("admitted", []),
                    "rejected": res.get("rejected", []),
                    "golden_count": res.get("golden_count", len(golden_rows)),
                    "pushed_at_utc": now_iso,
                }
                return self.last_darwin_push
            except Exception as err:
                logger.debug("BOT-03 Darwin daemon Golden Asset push notice: %s", err)

        # File-level fallback when running headless/standalone
        state_file = os.path.join("data", "darwin_arena_state.json")
        if os.path.exists(state_file):
            try:
                with open(state_file, "r", encoding="utf-8") as f:
                    snap = json.load(f)
                if isinstance(snap, dict):
                    snap["golden_assets"] = golden_rows[:24]
                    tmp = f"{state_file}.b03.{os.getpid()}.tmp"
                    with open(tmp, "w", encoding="utf-8") as wf:
                        json.dump(snap, wf)
                    os.replace(tmp, state_file)
                    self.last_darwin_push = {
                        "admitted": [g["symbol"] for g in golden_rows[:24]],
                        "rejected": [],
                        "golden_count": len(golden_rows[:24]),
                        "pushed_at_utc": now_iso,
                    }
            except Exception:
                pass
        return self.last_darwin_push

    def _fetch_klines(self, symbol: str, interval: str = "1h", limit: int = 240, ttl_seconds: int = 60) -> List[List[Any]]:
        try:
            from src.quant.shared_market_cache import get_shared_klines
            rows = get_shared_klines(symbol.upper(), interval=interval, limit=limit, ttl_seconds=ttl_seconds, timeout=8)
            if rows:
                return rows[-512:]
        except Exception:
            pass
        try:
            r = requests.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": symbol.upper(), "interval": interval, "limit": min(500, limit)},
                timeout=8,
                verify=certifi.where(),
            )
            r.raise_for_status()
            data = r.json()
            return data[-512:] if isinstance(data, list) else []
        except Exception:
            return []

    def _fetch_24h_tickers(self) -> Dict[str, Dict[str, Any]]:
        try:
            from src.quant.shared_market_cache import get_shared_24h_tickers
            rows = get_shared_24h_tickers(ttl_seconds=60)
            if isinstance(rows, list):
                return {str(x.get("symbol", "")).upper(): x for x in rows if x.get("symbol")}
        except Exception:
            pass
        p = os.path.join("data", "shared_binance_tickers.json")
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                rows = raw.get("tickers", raw) if isinstance(raw, dict) else raw
                if isinstance(rows, list):
                    return {str(x.get("symbol", "")).upper(): x for x in rows if x.get("symbol")}
            except Exception:
                pass
        return {}

    def _fetch_funding_map(self) -> Dict[str, Decimal]:
        out: Dict[str, Decimal] = {}
        if self.carry_specialist is not None:
            try:
                fmap = self.carry_specialist.fetch_funding_rates()
                for s, info in (fmap or {}).items():
                    out[s.upper()] = _d(info.get("funding_rate", "0.0001"), "0.0001")
                if out:
                    return out
            except Exception:
                pass
        p = os.path.join("data", "shared_binance_funding.json")
        if os.path.exists(p):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                rows = raw.get("rates", raw) if isinstance(raw, dict) else raw
                if isinstance(rows, list):
                    for item in rows:
                        s = str(item.get("symbol", "")).upper()
                        if s:
                            out[s] = _d(item.get("lastFundingRate", "0.0001"), "0.0001")
                elif isinstance(rows, dict):
                    for s, val in rows.items():
                        if isinstance(val, dict):
                            out[s.upper()] = _d(val.get("lastFundingRate") or val.get("funding_rate") or "0.0001", "0.0001")
                        else:
                            out[s.upper()] = _d(val, "0.0001")
            except Exception:
                pass
        return out

    def _get_vp(self, symbol: str, now_utc: datetime.datetime):
        if self.volume_profile_cache is None:
            return None
        try:
            return self.volume_profile_cache.get_previous_day_profile(symbol.upper(), now_utc)
        except Exception:
            return None

    # ------------------------------------------------------------------
    # Live AWS Trades & Live Positions Reader (for Dedicated Live Table)
    # ------------------------------------------------------------------
    def _collect_live_macro_telemetry(self) -> Dict[str, Any]:
        """
        Aggregates live BOT-03 MACRO positions & closed live trades pushed from AWS EC2
        (plus historical real-money live audit records clearly badged by provenance).
        """
        instance_tag = os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper()
        aws_connected = False
        live_wallet_usd: Optional[str] = None
        live_open_positions: List[Dict[str, Any]] = []
        live_closed_trades: List[Dict[str, Any]] = []
        seen_ids = set()

        # 1. Live AWS Bridge snapshot pushed via /api/telemetry/push
        if self.aws_bridge is not None:
            try:
                aws_connected = bool(self.aws_bridge.is_connected())
                cached_st = getattr(self.aws_bridge, "_cached_live_status", None) or {}
                acct = cached_st.get("live_account") or {}
                if acct.get("total_wallet_balance_usd") is not None:
                    live_wallet_usd = str(_d(acct["total_wallet_balance_usd"]).quantize(Decimal("0.01")))
                bot_pos_map = cached_st.get("bot_positions") or {}
                for p in acct.get("positions") or []:
                    sym = str(p.get("symbol", "")).upper()
                    btag = str(p.get("bot_tag") or bot_pos_map.get(sym) or "").upper()
                    if btag in ("MACRO", "MACRO_STORM", "BOT-03"):
                        live_open_positions.append({
                            "symbol": sym,
                            "side": str(p.get("side", "BUY")).upper(),
                            "entry_price": str(p.get("entry_price", "0")),
                            "mark_price": str(p.get("mark_price", p.get("entry_price", "0"))),
                            "notional_usd": str(p.get("notional_usd") or p.get("notional") or "50.00"),
                            "unrealized_pnl_usd": str(p.get("unrealized_pnl_usd") or p.get("unrealizedProfit") or "0.00"),
                            "leverage": int(p.get("leverage", 3)),
                            "source": "AWS_EC2_LIVE",
                        })
            except Exception:
                pass

        # 2. Unified trade ledger real LIVE trades for MACRO
        try:
            for row in reversed(read_unified_trades()):
                if str(row.get("bot_id", "")).upper() == "MACRO" and str(row.get("execution_mode", "")).upper() == "LIVE":
                    tid = str(row.get("trade_id") or "")
                    if tid in seen_ids:
                        continue
                    seen_ids.add(tid)
                    live_closed_trades.append({
                        "trade_id": tid,
                        "symbol": row.get("symbol"),
                        "side": row.get("side"),
                        "entry_price": row.get("entry_price"),
                        "exit_price": row.get("exit_price"),
                        "notional_usd": row.get("notional_usd"),
                        "fees_usd": row.get("fee_usd", "0.00"),
                        "net_pnl_usd": row.get("realized_pnl_usd", "0.00"),
                        "net_ret_pct": row.get("return_pct", "0.00"),
                        "is_win": row.get("outcome") == "WIN",
                        "reason": row.get("exit_reason", "EXCHANGE_SETTLED"),
                        "closed_at_utc": row.get("close_time"),
                        "provenance": "AWS_LIVE_V2",
                    })
                    if len(live_closed_trades) >= 100:
                        break
        except Exception:
            pass

        # 3. Historical Real-Money V1 Live Binance Audit Archive (for transparent V1 vs V2 comparison)
        v1_archive_summary: Dict[str, Any] = {}
        v1_recent_samples: List[Dict[str, Any]] = []
        audit_path = os.path.join("data", "live_audit_summary.json")
        if os.path.exists(audit_path):
            try:
                with open(audit_path, "r", encoding="utf-8") as f:
                    adoc = json.load(f)
                ms = adoc.get("macro_summary") or {}
                v1_archive_summary = {
                    "count": int(ms.get("count", 0)),
                    "wins": int(ms.get("wins", 0)),
                    "losses": int(ms.get("losses", 0)),
                    "win_rate_pct": round(float(ms.get("win_rate", 0.0)), 1),
                    "gross_pnl_usd": str(_d(ms.get("gross_pnl", "0")).quantize(Decimal("0.01"))),
                    "fees_usd": str(_d(ms.get("fees", "0")).quantize(Decimal("0.01"))),
                    "net_pnl_usd": str(_d(ms.get("net_pnl", "0")).quantize(Decimal("0.01"))),
                }
                for row in list(adoc.get("macro_trades") or [])[-30:]:
                    oid = str(row.get("order_id") or "")
                    net_d = _d(row.get("net_pnl", "0"))
                    notl_d = _d(row.get("notional", "50"), "50")
                    ret_p = ((net_d / notl_d) * HUNDRED).quantize(Decimal("0.01")) if notl_d > ZERO else ZERO
                    cid = str(row.get("client_order_id") or "")
                    rsn = "STOP_LOSS" if cid.startswith("SL_") else ("TAKE_PROFIT" if cid.startswith("TP_") else ("RATCHET" if cid.startswith("RATCHET") else "BINANCE_FILL"))
                    v1_recent_samples.append({
                        "trade_id": oid,
                        "symbol": row.get("symbol"),
                        "side": row.get("side"),
                        "entry_price": str(_d(row.get("entry_price", "0"))),
                        "exit_price": str(_d(row.get("exit_price", "0"))),
                        "notional_usd": str(notl_d.quantize(Decimal("0.01"))),
                        "fees_usd": str(_d(row.get("fee", "0")).quantize(Decimal("0.03"))),
                        "net_pnl_usd": str(net_d.quantize(Decimal("0.02"))),
                        "net_ret_pct": str(ret_p),
                        "is_win": net_d > ZERO,
                        "reason": rsn,
                        "duration_min": round(float(row.get("duration_seconds", 0) or 0) / 60.0, 1),
                        "closed_at_utc": row.get("exit_time"),
                        "provenance": "BINANCE_V1_HISTORICAL_LIVE",
                    })
                v1_recent_samples.reverse()
            except Exception:
                pass

        return {
            "instance_tag": instance_tag,
            "pc_fail_closed_guard": (instance_tag != "AWS"),
            "aws_bridge_connected": aws_connected,
            "live_wallet_usd": live_wallet_usd,
            "live_open_positions": live_open_positions,
            "live_v2_closed_trades": live_closed_trades,
            "v1_historical_live_summary": v1_archive_summary,
            "v1_historical_live_trades": v1_recent_samples,
        }

    # ------------------------------------------------------------------
    # Truth-Grade Realistic Position Lifecycle (15m Intrabar + 1h Causal Ratchet)
    # ------------------------------------------------------------------
    def _manage_open_positions(
        self,
        now_utc: datetime.datetime,
        klines_1h_map: Dict[str, List[List[Any]]],
        ticker_map: Dict[str, Dict[str, Any]],
        evaluator: MacroV2RegimeEvaluator,
    ) -> None:
        now_ms = int(now_utc.timestamp() * 1000)
        cfg = evaluator.cfg
        for sym in list(self.open_positions.keys()):
            pos = self.open_positions[sym]
            raw_1h = klines_1h_map.get(sym)
            if not raw_1h or len(raw_1h) < 20:
                continue
            parsed_1h = [parse_macro_bar(x) for x in raw_1h]
            live_1h = parsed_1h[-1]
            closed_1h = parsed_1h[-2]

            # Fine-grained 15m intrabar High/Low check so we NEVER miss intra-hour stop wicks!
            raw_15m = self._fetch_klines(sym, interval="15m", limit=48, ttl_seconds=25)
            parsed_15m = [parse_macro_bar(x) for x in raw_15m] if raw_15m else parsed_1h[-12:]

            side = str(pos["side"]).upper()
            ep = _d(pos["entry_price"])
            sl = _d(pos["stop_loss"])
            tp = _d(pos["take_profit"])
            notional = _d(pos.get("notional_usd", "50.00"), "50.00")
            init_stop_dist = _d(pos.get("initial_stop_dist", "0"))
            if init_stop_dist <= ZERO:
                init_stop_dist = abs(ep - sl)
                pos["initial_stop_dist"] = str(init_stop_dist)
            entry_ms = int(pos.get("entry_ts_ms", now_ms))
            adv = _d((ticker_map.get(sym) or {}).get("quoteVolume", "60000000"), "60000000")

            # Strictly causal bars AFTER entry timestamp
            post_bars = [b for b in parsed_15m if int(b["ot"]) >= entry_ms]
            mark_px = parsed_15m[-1]["c"] if parsed_15m else live_1h["c"]
            hi_chk = max((b["h"] for b in post_bars), default=mark_px)
            lo_chk = min((b["l"] for b in post_bars), default=mark_px)

            peak_prev = _d(pos.get("peak_favorable_price", str(ep)), str(ep))
            trough_prev = _d(pos.get("trough_adverse_price", str(ep)), str(ep))
            if side == "BUY":
                peak_now = max(peak_prev, hi_chk)
                trough_now = min(trough_prev, lo_chk)
                unr_ret = ((mark_px - ep) / ep) if ep > ZERO else ZERO
            else:
                peak_now = min(peak_prev, lo_chk)
                trough_now = max(trough_prev, hi_chk)
                unr_ret = ((ep - mark_px) / ep) if ep > ZERO else ZERO

            hold_hours = Decimal(str(max(0.0, (now_ms - entry_ms) / 3_600_000.0)))
            est_fund_usd = compute_funding_drag_usd(notional, side, hold_hours, sym)
            est_fee_usd = notional * (self._friction_cfg.taker_fee_pct * TWO)
            net_unr_usd = (notional * unr_ret) - est_fee_usd - est_fund_usd

            pos["peak_favorable_price"] = str(peak_now)
            pos["trough_adverse_price"] = str(trough_now)
            pos["mark_price"] = str(mark_px)
            pos["hold_hours"] = str(hold_hours.quantize(Decimal("0.1")))
            pos["unrealized_ret_pct"] = str((unr_ret * HUNDRED).quantize(Decimal("0.01")))
            pos["unrealized_pnl_usd"] = str(net_unr_usd.quantize(Decimal("0.01")))
            pos["r_multiple"] = (
                str(((abs(mark_px - ep) / init_stop_dist) * (ONE if unr_ret >= ZERO else Decimal("-1"))).quantize(Decimal("0.02")))
                if init_stop_dist > ZERO else "0.00"
            )

            # 1. Pessimistic Bracket Check FIRST (SL wins same-bar ties; 8bps alt stop slip; hard TP cap)
            br = evaluate_pessimistic_bracket_exit(
                side=side,
                take_profit=tp,
                stop_loss=sl,
                symbol=sym,
                interval_high=hi_chk if post_bars else None,
                interval_low=lo_chk if post_bars else None,
                current_price=mark_px,
                notional_usd=notional,
                adv_24h_usd=adv,
                require_tp_penetration=False,
                cfg=self._friction_cfg,
            )

            exit_price = None
            exit_fee = self._friction_cfg.taker_fee_pct
            exit_slip_pct = ZERO
            exit_reason = None
            max_hold_h = Decimal(str(pos.get("max_hold_hours", cfg.max_hold_hours)))

            if br.triggered:
                exit_price = br.exit_price
                exit_fee = br.exit_fee_pct
                exit_slip_pct = br.slippage_pct
                exit_reason = br.action
            elif hold_hours >= max_hold_h:
                fl = evaluate_market_flatten_exit(
                    side=side,
                    current_price=mark_px,
                    symbol=sym,
                    notional_usd=notional,
                    adv_24h_usd=adv,
                    action_label="TIME_EXPIRED",
                    reason_prefix=f"V2 {int(max_hold_h)}h macro horizon",
                    cfg=self._friction_cfg,
                )
                exit_price = fl.exit_price
                exit_fee = fl.exit_fee_pct
                exit_slip_pct = fl.slippage_pct
                exit_reason = f"TIME_{int(max_hold_h)}H"

            if exit_price is not None:
                self._close_position_internal(sym, exit_price, exit_fee, exit_slip_pct, exit_reason or "CLOSED", now_utc)
                continue

            # 2. Causal End-of-Confirmed-1H-Bar Runner Ratchet (strictly AFTER SL/TP check)
            closed_ot = int(closed_1h["ot"])
            if closed_ot > int(pos.get("last_ratchet_bar_ms", 0)) and closed_ot >= entry_ms:
                pos["last_ratchet_bar_ms"] = closed_ot
                atr14 = compute_atr_window(parsed_1h[:-1], len(parsed_1h) - 2, 14)
                new_sl = evaluator.evaluate_ratchet(
                    side=side,
                    entry_price=ep,
                    current_sl=sl,
                    initial_stop_dist=init_stop_dist,
                    peak_favorable=peak_now,
                    closed_price=closed_1h["c"],
                    atr_14=atr14,
                )
                if new_sl is not None:
                    pos["stop_loss"] = str(new_sl)
                    pos["ratchet_active"] = True

    def _close_position_internal(
        self,
        symbol: str,
        exit_price: Decimal,
        exit_fee_pct: Decimal,
        exit_slip_pct: Decimal,
        reason: str,
        now_utc: datetime.datetime,
    ) -> Optional[Dict[str, Any]]:
        pos = self.open_positions.pop(symbol, None)
        if not pos:
            return None
        side = str(pos["side"]).upper()
        ep = _d(pos["entry_price"])
        notional = _d(pos.get("notional_usd", "50.00"), "50.00")
        entry_slip_pct = _d(pos.get("entry_slip_pct", "0.0005"), "0.0005")
        now_ms = int(now_utc.timestamp() * 1000)
        entry_ms = int(pos.get("entry_ts_ms", now_ms))
        hold_hours = Decimal(str(max(0.0, (now_ms - entry_ms) / 3_600_000.0)))

        fund_usd = compute_funding_drag_usd(notional_usd=notional, side=side, hours_held=hold_hours, symbol=symbol)
        fund_pct = (fund_usd / notional) if notional > ZERO else ZERO
        pnl = calculate_exact_trade_pnl(
            side=side,
            entry_price=ep,
            exit_price=exit_price,
            notional_usd=notional,
            entry_fee_pct=self._friction_cfg.taker_fee_pct,
            exit_fee_pct=exit_fee_pct,
            funding_pct=fund_pct,
        )

        fee_only_usd = (notional * (self._friction_cfg.taker_fee_pct + exit_fee_pct)).quantize(Decimal("0.0001"))
        slip_only_usd = (notional * (entry_slip_pct + exit_slip_pct)).quantize(Decimal("0.0001"))
        total_net_usd = pnl.net_pnl_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        is_win = pnl.is_net_win

        self.paper_equity_usd = (self.paper_equity_usd + total_net_usd).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

        # Asymmetric Macro Cooldown (Lesson #50: 1h after win / 3h after loss)
        cd_min = 60 if is_win else 180
        cd_until = now_utc + datetime.timedelta(minutes=cd_min)
        self.cooldowns[symbol] = {
            "symbol": symbol,
            "until_utc": cd_until.isoformat(),
            "until_ms": int(cd_until.timestamp() * 1000),
            "reason": f"{'WIN' if is_win else 'LOSS'}_{reason} ({cd_min}m)",
        }
        from src.quant.core_base_plumbing import emit_unified_ledger_trade, release_fleet_lease
        release_fleet_lease("PAPER", symbol, "BOT-03")
        emit_unified_ledger_trade(
            trade_id=str(pos.get("trade_id", f"BOT03_{symbol}_{now_ms}")),
            bot_id="BOT-03",
            strategy_tag=str(pos.get("setup_type", "SQUEEZE_12H_COIL")),
            symbol=symbol,
            side=side,
            entry_price=ep,
            exit_price=exit_price,
            notional_usd=notional,
            fees_paid=fee_only_usd,
            net_pnl=total_net_usd,
            exit_reason=reason,
            entry_ts_ms=entry_ms,
            exit_ts_ms=now_ms,
        )

        # Quant Consultant Post-Trade Reflection
        btc_ep = _d(pos.get("btc_entry_price", "0"), "0")
        btc_xp = _d(self.last_forest.get("btc_price") or str(btc_ep), "0")
        reflection = self._consultant.settle_and_reflect(
            position_id=str(pos.get("trade_id", f"BOT03_{symbol}_{now_ms}")),
            symbol=symbol,
            side=side,
            entry_price=ep,
            exit_price=exit_price,
            holding_seconds=max(60, (now_ms - entry_ms) // 1000),
            btc_entry_price=btc_ep,
            btc_exit_price=btc_xp,
            is_scalp=False,
        )

        trade_id = str(pos.get("trade_id", f"BOT03_{symbol}_{now_ms}"))
        closed_rec = {
            "trade_id": trade_id,
            "execution_mode": "PAPER",
            "provenance": "REALISTIC_PAPER_V2",
            "symbol": symbol,
            "side": side,
            "setup_type": pos.get("setup_type", "SQUEEZE_12H_COIL"),
            "entry_price": str(ep),
            "exit_price": str(exit_price),
            "stop_loss": str(pos.get("stop_loss")),
            "take_profit": str(pos.get("take_profit")),
            "notional_usd": str(notional),
            "leverage": int(pos.get("leverage", 3)),
            "gross_pnl_usd": str(pnl.gross_pnl_usd.quantize(Decimal("0.02"))),
            "fees_usd": str(fee_only_usd.quantize(Decimal("0.03"))),
            "slippage_usd": str(slip_only_usd.quantize(Decimal("0.03"))),
            "funding_usd": str(fund_usd.quantize(Decimal("0.03"))),
            "net_ret_pct": str((pnl.net_return_pct * HUNDRED).quantize(Decimal("0.02"))),
            "net_pnl_usd": str(total_net_usd),
            "alpha_vs_btc_pct": str(reflection.alpha_return_pct),
            "consultant_acr": str(pos.get("consultant_acr", "0.60")),
            "golden_score": str(pos.get("golden_score", "0.60")),
            "hold_hours": str(hold_hours.quantize(Decimal("0.1"))),
            "is_win": is_win,
            "reason": reason,
            "root_cause": reflection.dominant_root_cause,
            "lesson": reflection.empirical_lesson,
            "entry_ts_ms": entry_ms,
            "exit_ts_ms": now_ms,
            "opened_at_utc": datetime.datetime.fromtimestamp(entry_ms / 1000.0, tz=datetime.timezone.utc).isoformat(),
            "closed_at_utc": now_utc.isoformat(),
        }
        self.closed_trades.insert(0, closed_rec)
        self.closed_trades = self.closed_trades[:250]

        # Emit to Canonical Unified Trade Ledger + Alpha Brain Experience Recorder
        try:
            qty = (notional / ep) if ep > ZERO else ZERO
            report_unified_trade(
                bot_id="MACRO",
                bot_label="BOT-03 MACRO V2",
                symbol=symbol,
                side=side,
                execution_mode="PAPER",
                provenance="REALISTIC_PAPER",
                entry_price=ep,
                exit_price=exit_price,
                quantity=qty,
                notional_usd=notional,
                fee_usd=fee_only_usd + abs(fund_usd),
                slippage_usd=slip_only_usd,
                gross_pnl_usd=pnl.gross_pnl_usd,
                realized_pnl_usd=total_net_usd,
                return_pct=pnl.net_return_pct * HUNDRED,
                trade_id=trade_id,
                exit_reason=reason,
                entry_time=closed_rec["opened_at_utc"],
                close_time=closed_rec["closed_at_utc"],
                timestamp_ms=now_ms,
                strategy_archetype="MACRO_SQUEEZE_12H",
            )
        except Exception as err:
            logger.debug("BOT-03 unified ledger emit notice: %s", err)

        if self.experience_recorder is not None:
            try:
                from src.quant.alpha.schemas import TradeProvenance
                self.experience_recorder.seal_closed_trade(
                    trade_key=trade_id,
                    bot_id="MACRO_STORM",
                    symbol=symbol,
                    side=side,
                    provenance=TradeProvenance.REALISTIC_PAPER,
                    strategy_archetype="MACRO_SQUEEZE_12H",
                    entry_price=ep,
                    exit_price=exit_price,
                    stop_loss=_d(pos.get("stop_loss", str(ep))),
                    take_profit=_d(pos.get("take_profit", str(ep))),
                    notional_usd=notional,
                    expected_slippage_pct=entry_slip_pct,
                    realized_slippage_pct=entry_slip_pct + exit_slip_pct,
                    fee_pct=self._friction_cfg.taker_fee_pct + exit_fee_pct,
                    net_return_pct=pnl.net_return_pct,
                    entry_ts_ms=entry_ms,
                    exit_ts_ms=now_ms,
                )
            except Exception:
                pass

        return closed_rec

    def _open_paper_position(
        self,
        cand_row: Dict[str, Any],
        adv_usd: Decimal,
        now_utc: datetime.datetime,
        manual: bool = False,
    ) -> Tuple[bool, str, Optional[Dict[str, Any]]]:
        sym = str(cand_row["symbol"]).upper()
        if sym in self.open_positions:
            return False, f"{sym} already has an active BOT-03 position", None
        max_slots = max(1, min(5, int(self.knobs.get("max_slots", 3))))
        if len(self.open_positions) >= max_slots:
            return False, f"Max slots occupied ({len(self.open_positions)}/{max_slots})", None

        now_ms = int(now_utc.timestamp() * 1000)
        cd = self.cooldowns.get(sym)
        if cd and int(cd.get("until_ms", 0)) > now_ms and not manual:
            return False, f"{sym} in post-exit cooldown", None

        if not cand_row.get("approved") and not manual:
            return False, cand_row.get("veto_reason") or "8-Gate Macro V2 criteria not met", None

        side = str(cand_row.get("side") or "NONE").upper()
        if side not in ("BUY", "SELL"):
            return False, f"No directional setup on {sym}", None

        from src.quant.core_base_plumbing import (
            acquire_fleet_lease,
            emit_aws_executioner_intent,
            emit_trade_signal_alert,
        )
        ok_lease, lease_reason = acquire_fleet_lease("PAPER", sym, "BOT-03", side)
        if not ok_lease:
            return False, f"FleetSymbolCoordinator blocked {sym}: {lease_reason}", None

        ref_px = _d(cand_row.get("live_price") or cand_row.get("entry_ref_price"))
        if ref_px <= ZERO:
            return False, "Invalid reference price", None

        notional = max(Decimal("10.00"), min(Decimal("50.00"), _d(self.knobs.get("paper_notional_usd", "50.00"), "50.00")))
        slip_pct = compute_dynamic_slippage_pct(
            symbol=sym,
            notional_usd=notional,
            adv_24h_usd=max(adv_usd, Decimal("50000000")),
            is_stop_exit=False,
            cfg=self._friction_cfg,
        )
        fill_px = ref_px * (ONE + slip_pct) if side == "BUY" else ref_px * (ONE - slip_pct)
        sl_pct = max(Decimal("0.0120"), _d(cand_row.get("sl_pct_dec", "0.0180"), "0.0180"))
        tp_pct = max(Decimal("0.0240"), _d(cand_row.get("tp_pct_dec", "0.0360"), "0.0360"))
        sl_px = fill_px * (ONE - sl_pct) if side == "BUY" else fill_px * (ONE + sl_pct)
        tp_px = fill_px * (ONE + tp_pct) if side == "BUY" else fill_px * (ONE - tp_pct)

        trade_id = f"BOT03_{sym}_{now_ms}"
        pos = {
            "trade_id": trade_id,
            "symbol": sym,
            "side": side,
            "setup_type": cand_row.get("setup_type") or ("MANUAL_MACRO_V2" if manual else "SQUEEZE_12H_COIL"),
            "entry_price": str(fill_px),
            "mark_price": str(fill_px),
            "stop_loss": str(sl_px),
            "take_profit": str(tp_px),
            "initial_stop_dist": str(abs(fill_px - sl_px)),
            "peak_favorable_price": str(fill_px),
            "trough_adverse_price": str(fill_px),
            "entry_slip_pct": str(slip_pct),
            "entry_slip_bps": str((slip_pct * Decimal("10000")).quantize(Decimal("0.1"))),
            "notional_usd": str(notional),
            "leverage": int(cand_row.get("leverage", 3)),
            "max_hold_hours": int(self.knobs.get("max_hold_hours", 16)),
            "hold_hours": "0.0",
            "unrealized_ret_pct": "0.00",
            "unrealized_pnl_usd": "0.00",
            "r_multiple": "0.00",
            "ratchet_active": False,
            "consultant_acr": str(cand_row.get("consultant_acr", "0.60")),
            "golden_score": str(cand_row.get("golden_score", "0.60")),
            "btc_entry_price": str(self.last_forest.get("btc_price") or "0"),
            "entry_ts_ms": now_ms,
            "opened_at_utc": now_utc.isoformat(),
            "last_ratchet_bar_ms": int(cand_row.get("bar_open_time_ms", 0)),
        }
        self.open_positions[sym] = pos
        if self.experience_recorder is not None:
            try:
                self.experience_recorder.capture_entry_state(
                    trade_key=trade_id, bot_id="MACRO_STORM", symbol=sym, side=side, entry_ts_ms=now_ms,
                )
            except Exception:
                pass
        emit_trade_signal_alert(
            bot_name="BOT-03",
            symbol=sym,
            side=side,
            entry_price=fill_px,
            take_profit=tp_px,
            stop_loss=sl_px,
            probability=float(_d(cand_row.get("golden_score", "0.60"), "0.60") * HUNDRED),
            rationale=f"BOT-03 Macro V2 entry (ACR={cand_row.get('consultant_acr', '0.60')}) - Live trade opportunity",
        )
        emit_aws_executioner_intent(
            intent_id=trade_id,
            bot_id="BOT-03",
            symbol=sym,
            side=side,
            entry_price=fill_px,
            stop_loss=sl_px,
            take_profit=tp_px,
            notional_usd=notional,
            leverage=int(pos["leverage"]),
            strategy_tag=str(pos.get("setup_type", "SQUEEZE_12H_COIL")),
            created_at_ms=now_ms,
        )
        return True, f"Opened realistic PAPER {side} on {sym} @ {fill_px} (slip {pos['entry_slip_bps']} bps)", pos

    # ------------------------------------------------------------------
    # Full Universe Scan, Golden Asset Promotion -> Darwin, & Auto-Paper
    # ------------------------------------------------------------------
    def run_scan_cycle(self, allow_auto_entry: Optional[bool] = None) -> Dict[str, Any]:
        if self._scan_inflight:
            return self.get_state_payload()
        self._scan_inflight = True
        try:
            now_utc = datetime.datetime.now(datetime.timezone.utc)
            now_ms = int(now_utc.timestamp() * 1000)
            cfg = self._build_v2_cfg()
            evaluator = MacroV2RegimeEvaluator(config=cfg, consultant=self._consultant)

            slot_map, darwin_counts = self._get_darwin_slot_map()
            ticker_map = self._fetch_24h_tickers()
            funding_map = self._fetch_funding_map()
            symbols = self._select_universe(slot_map, ticker_map, limit=18)

            fetch_targets = ["BTCUSDT"] + [s for s in symbols if s != "BTCUSDT"]
            klines_1h_map: Dict[str, List[List[Any]]] = {}
            with ThreadPoolExecutor(max_workers=6) as pool:
                futs = {s: pool.submit(self._fetch_klines, s, "1h", 240, 45) for s in fetch_targets}
                for s, fut in futs.items():
                    try:
                        rows = fut.result(timeout=10)
                        if rows and len(rows) >= 45:
                            klines_1h_map[s] = rows
                    except Exception:
                        pass

            btc_raw = klines_1h_map.get("BTCUSDT")
            if not btc_raw or len(btc_raw) < 45:
                return self.get_state_payload()

            alt_1h_only = {s: rows for s, rows in klines_1h_map.items() if s != "BTCUSDT"}
            forest = MacroV2RegimeEvaluator.compute_forest_breadth(
                universe_1h=alt_1h_only, btc_bars_1h=btc_raw, include_live_bar=True,
            )

            news_blk, news_rsn = False, ""
            if self.news_specialist is not None:
                try:
                    nv = self.news_specialist.evaluate_blackout(now_utc)
                    news_blk, news_rsn = bool(nv.is_blackout), str(nv.reason)
                except Exception:
                    pass

            with self._lock:
                # Prune expired cooldowns
                for csym in list(self.cooldowns.keys()):
                    if int(self.cooldowns[csym].get("until_ms", 0)) <= now_ms:
                        del self.cooldowns[csym]

                # 1. Manage open positions FIRST (15m intrabar SL/TP + 1h causal ratchet)
                self._manage_open_positions(now_utc, klines_1h_map, ticker_map, evaluator)

                # 2. Evaluate all candidates on confirmed closed 1h bar [-2]
                watchlist: List[Dict[str, Any]] = []
                golden_for_darwin: List[Dict[str, Any]] = []

                for sym in symbols:
                    raw_bars = klines_1h_map.get(sym)
                    if not raw_bars or len(raw_bars) < 45:
                        continue
                    live_px = _d(raw_bars[-1][4])
                    tk = ticker_map.get(sym) or {}
                    adv_usd = max(_d(tk.get("quoteVolume", "60000000"), "60000000"), Decimal("25000000"))
                    d_slot = slot_map.get(sym) or {}
                    d_cell = str(d_slot.get("effective_cell") or "CELL_A_TREND")
                    fund_8h = funding_map.get(sym, Decimal("0.0001"))
                    vp_snap = self._get_vp(sym, now_utc)

                    cand: MacroV2Candidate = evaluator.evaluate_candidate(
                        symbol=sym,
                        bars_1h=raw_bars,
                        forest=forest,
                        include_live_bar=True,
                        darwin_cell=d_cell,
                        funding_rate_8h=fund_8h,
                        turnover_24h_usd=adv_usd,
                        vp_snapshot=vp_snap,
                        news_blackout=news_blk,
                        news_reason=news_rsn,
                        eval_time_utc=now_utc,
                    )

                    row_dict = self._serialize_candidate(cand, live_px, adv_usd, sym in self.open_positions, sym in self.cooldowns)
                    watchlist.append(row_dict)

                    if cand.is_golden_asset:
                        golden_for_darwin.append({
                            "symbol": sym,
                            "golden_score": str(cand.golden_score),
                            "side": cand.side,
                            "setup_type": cand.setup_type if cand.approved else "GOLDEN_SQUEEZE_COIL",
                            "vc_ratio": str(cand.vc_ratio),
                            "box_width_atr": str(cand.box_width_atr),
                            "consultant_acr": str(cand.consultant_acr),
                            "carry_verdict": cand.carry_verdict,
                            "price": str(live_px),
                            "atr_pct": str(cand.atr_pct),
                            "ret_24h_pct": str((cand.ret_24h * HUNDRED).quantize(Decimal("0.01"))),
                            "turnover_24h_usd": str(adv_usd.quantize(Decimal("1"))),
                        })

                watchlist.sort(
                    key=lambda r: (
                        bool(r["approved"]),
                        bool(r["is_golden_asset"]),
                        float(r["golden_score"]),
                        float(r["conviction_score"]),
                    ),
                    reverse=True,
                )
                golden_for_darwin.sort(key=lambda g: float(g["golden_score"]), reverse=True)

                # 3. Actively push BOT-03 Golden Assets INTO Darwin Arena!
                push_res = self._push_golden_assets_to_darwin(golden_for_darwin)
                darwin_counts["golden_in_darwin"] = int(push_res.get("golden_count", len(golden_for_darwin)))

                # 4. Auto-Paper Dispatch on newly confirmed 1h GO signals (once per closed 1h bar per symbol)
                do_auto = self.auto_trade if allow_auto_entry is None else bool(allow_auto_entry)
                if do_auto:
                    for row in watchlist:
                        if not row["approved"]:
                            continue
                        sym = row["symbol"]
                        bar_ms = int(row.get("bar_open_time_ms", 0))
                        if bar_ms > 0 and self._last_eval_bar_ms.get(sym) == bar_ms:
                            continue
                        adv_u = _d(row.get("turnover_24h_usd", "60000000"), "60000000")
                        ok, _, _ = self._open_paper_position(row, adv_u, now_utc, manual=False)
                        if ok and bar_ms > 0:
                            self._last_eval_bar_ms[sym] = bar_ms

                self.last_forest = {
                    "macro_regime": forest.macro_regime,
                    "breadth_pct": str((forest.breadth_ratio * HUNDRED).quantize(Decimal("0.1"))),
                    "dispersion_12h_pct": str((forest.dispersion_12h * HUNDRED).quantize(Decimal("0.01"))),
                    "coins_above_spine": forest.coins_above_spine,
                    "total_coins": forest.total_coins,
                    "btc_price": str(forest.btc_price),
                    "btc_ema20": str(forest.btc_ema20.quantize(Decimal("0.01"))),
                    "btc_ema50": str(forest.btc_ema50.quantize(Decimal("0.01"))),
                    "btc_ema200": str(forest.btc_ema200.quantize(Decimal("0.01"))),
                    "btc_ret_4h_pct": str((forest.btc_ret_4h * HUNDRED).quantize(Decimal("0.02"))),
                    "btc_ret_24h_pct": str((forest.btc_ret_24h * HUNDRED).quantize(Decimal("0.02"))),
                    "btc_bull_spine": forest.btc_bull_spine,
                    "btc_bear_spine": forest.btc_bear_spine,
                }
                self.last_watchlist = watchlist
                self.last_golden_assets = golden_for_darwin[:20]
                self.last_darwin_summary = darwin_counts
                self.last_scan_utc = now_utc.isoformat()
                self._save_state()

            return self.get_state_payload()
        finally:
            self._scan_inflight = False

    def _serialize_candidate(
        self,
        c: MacroV2Candidate,
        live_px: Decimal,
        adv_usd: Decimal,
        is_open: bool,
        in_cd: bool,
    ) -> Dict[str, Any]:
        passed_cnt = sum(1 for g in c.gates if g.passed)
        return {
            "symbol": c.symbol,
            "approved": c.approved,
            "side": c.side,
            "setup_type": c.setup_type,
            "live_price": str(live_px),
            "entry_ref_price": str(c.entry_ref_price),
            "box_high_12h": str(c.box_high_12h),
            "box_low_12h": str(c.box_low_12h),
            "box_width_atr": str(c.box_width_atr),
            "ema20": str(c.ema20),
            "ema50": str(c.ema50),
            "vwap_24h": str(c.vwap_24h),
            "stop_loss_price": str(c.stop_loss_price),
            "take_profit_price": str(c.take_profit_price),
            "sl_pct_dec": str(c.sl_pct),
            "tp_pct_dec": str(c.tp_pct),
            "sl_pct": str((c.sl_pct * HUNDRED).quantize(Decimal("0.01"))),
            "tp_pct": str((c.tp_pct * HUNDRED).quantize(Decimal("0.01"))),
            "atr_pct": str((c.atr_pct * HUNDRED).quantize(Decimal("0.02"))),
            "vc_ratio": str(c.vc_ratio),
            "ker_12": str(c.ker_12),
            "close_loc_pct": str((c.close_loc * HUNDRED).quantize(Decimal("0.1"))),
            "bar_delta_pct": str((c.bar_delta_ratio * HUNDRED).quantize(Decimal("0.1"))),
            "vol_multiple": str(c.vol_multiple),
            "rs_4h_pct": str((c.rs_4h_vs_btc * HUNDRED).quantize(Decimal("0.02"))),
            "rs_24h_pct": str((c.rs_24h_vs_btc * HUNDRED).quantize(Decimal("0.02"))),
            "ret_24h_pct": str((c.ret_24h * HUNDRED).quantize(Decimal("0.02"))),
            "funding_8h_pct": str((c.funding_rate_8h * HUNDRED).quantize(Decimal("0.0001"))),
            "carry_verdict": c.carry_verdict,
            "leverage": c.leverage,
            "net_rr": str(c.net_reward_risk_ratio),
            "r_drag_pct": str((c.r_drag * HUNDRED).quantize(Decimal("0.1"))),
            "consultant_acr": str(c.consultant_acr),
            "consultant_rating": c.consultant_rating,
            "bull_thesis": c.bull_thesis,
            "bear_antithesis": c.bear_antithesis,
            "conviction_score": str(c.conviction_score),
            "golden_score": str(c.golden_score),
            "is_golden_asset": c.is_golden_asset,
            "darwin_cell": c.darwin_cell,
            "session_phase": c.session_phase,
            "turnover_24h_usd": str(adv_usd.quantize(Decimal("1"))),
            "gates_passed": passed_cnt,
            "gates_total": len(c.gates),
            "gates": [{"name": g.name, "passed": g.passed, "detail": g.detail} for g in c.gates],
            "veto_reason": c.veto_reason,
            "is_open": is_open,
            "in_cooldown": in_cd,
            "bar_open_time_ms": c.bar_open_time_ms,
        }

    # ------------------------------------------------------------------
    # State, Symbol Chart Overlay & Causal Historical 1H Replay Payloads
    # ------------------------------------------------------------------
    def get_state_payload(self) -> Dict[str, Any]:
        with self._lock:
            wins = [t for t in self.closed_trades if t.get("is_win")]
            losses = [t for t in self.closed_trades if not t.get("is_win")]
            gw = sum((_d(t.get("net_pnl_usd", "0")) for t in wins), ZERO)
            gl = abs(sum((_d(t.get("net_pnl_usd", "0")) for t in losses), ZERO))
            pf = (gw / gl).quantize(Decimal("0.01")) if gl > ZERO else (Decimal("99.00") if gw > ZERO else ZERO)
            n_tot = len(self.closed_trades)
            wr = (Decimal(str(len(wins))) / Decimal(str(n_tot)) * HUNDRED).quantize(Decimal("0.1")) if n_tot > 0 else ZERO

            open_list = list(self.open_positions.values())
            unr_sum = sum((_d(p.get("unrealized_pnl_usd", "0")) for p in open_list), ZERO)
            realized_pnl = (self.paper_equity_usd - self.initial_equity_usd).quantize(Decimal("0.01"))
            total_eq = (self.paper_equity_usd + unr_sum).quantize(Decimal("0.01"))

            go_rows = [w for w in self.last_watchlist if w.get("approved")]
            squeeze_rows = [w for w in self.last_watchlist if float(w.get("vc_ratio", "9")) <= float(self.knobs.get("max_vc_ratio", "0.98"))]
            live_telemetry = self._collect_live_macro_telemetry()

            return {
                "success": True,
                "bot_id": "BOT-03",
                "canonical_id": "MACRO",
                "strategy_name": "BOT-03 · MACRO V2 (1H Volatility-Squeeze 12h Coil · Forest Breadth · Carry · Quant Consultant ACR)",
                "daemon_alive": bool(self._daemon_thread and self._daemon_thread.is_alive()),
                "auto_trade": self.auto_trade,
                "paper_equity_usd": str(total_eq),
                "cash_equity_usd": str(self.paper_equity_usd),
                "initial_equity_usd": str(self.initial_equity_usd),
                "realized_pnl_usd": str(realized_pnl),
                "unrealized_pnl_usd": str(unr_sum.quantize(Decimal("0.01"))),
                "win_count": len(wins),
                "loss_count": len(losses),
                "trade_count": n_tot,
                "win_rate_pct": float(wr),
                "profit_factor": str(pf),
                "go_count": len(go_rows),
                "squeeze_count": len(squeeze_rows),
                "golden_count": len(self.last_golden_assets),
                "top_go_symbol": go_rows[0]["symbol"] if go_rows else None,
                "top_golden_symbol": self.last_golden_assets[0]["symbol"] if self.last_golden_assets else None,
                "forest": self.last_forest,
                "darwin_summary": self.last_darwin_summary,
                "darwin_push": self.last_darwin_push,
                "golden_assets": self.last_golden_assets,
                "watchlist": self.last_watchlist,
                "open_positions": open_list,
                "paper_trades": self.closed_trades[:150],
                "live_telemetry": live_telemetry,
                "cooldowns": list(self.cooldowns.values()),
                "knobs": dict(self.knobs),
                "last_scan_utc": self.last_scan_utc,
            }

    def get_symbol_chart_payload(self, symbol: str, chart_tf: str = "1h") -> Dict[str, Any]:
        sym = symbol.upper().strip()
        tf = chart_tf if chart_tf in ("15m", "1h", "4h") else "1h"
        if not self.last_watchlist:
            self.run_scan_cycle(allow_auto_entry=False)

        raw_tf = self._fetch_klines(sym, interval=tf, limit=180, ttl_seconds=20)
        raw_1h = raw_tf if tf == "1h" else self._fetch_klines(sym, interval="1h", limit=180, ttl_seconds=35)
        btc_1h = self._fetch_klines("BTCUSDT", interval="1h", limit=180, ttl_seconds=35)

        if not raw_tf or len(raw_tf) < 35:
            return {"success": False, "error": f"Insufficient Binance {tf} klines for {sym}"}

        bars = [parse_macro_bar(x) for x in raw_tf]
        overlays = self._compute_chart_overlays(bars)

        # Fresh 1h Macro V2 evaluation on confirmed 1h series
        cfg = self._build_v2_cfg()
        evaluator = MacroV2RegimeEvaluator(config=cfg, consultant=self._consultant)
        forest = MacroV2RegimeEvaluator.compute_forest_breadth(
            universe_1h={sym: raw_1h or raw_tf}, btc_bars_1h=btc_1h or raw_tf, include_live_bar=True,
        )
        # Prefer full universe forest if already computed recently
        if self.last_forest.get("total_coins", 0) >= 3 and self.last_forest.get("btc_price"):
            forest = ForestBreadthSnapshot(
                macro_regime=str(self.last_forest["macro_regime"]),
                breadth_ratio=_d(self.last_forest["breadth_pct"], "50") / HUNDRED,
                dispersion_12h=_d(self.last_forest["dispersion_12h_pct"], "0") / HUNDRED,
                coins_above_spine=int(self.last_forest["coins_above_spine"]),
                total_coins=int(self.last_forest["total_coins"]),
                btc_price=_d(self.last_forest["btc_price"]),
                btc_ema20=_d(self.last_forest["btc_ema20"]),
                btc_ema50=_d(self.last_forest["btc_ema50"]),
                btc_ema200=_d(self.last_forest["btc_ema200"]),
                btc_atr14=ZERO,
                btc_sep_atr=ZERO,
                btc_ret_4h=_d(self.last_forest.get("btc_ret_4h_pct") or "0") / HUNDRED,
                btc_ret_24h=_d(self.last_forest.get("btc_ret_24h_pct") or "0") / HUNDRED,
                btc_bull_spine=bool(self.last_forest["btc_bull_spine"]),
                btc_bear_spine=bool(self.last_forest["btc_bear_spine"]),
            )

        now_utc = datetime.datetime.now(datetime.timezone.utc)
        tk = (self._fetch_24h_tickers().get(sym)) or {}
        adv_usd = max(_d(tk.get("quoteVolume", "60000000"), "60000000"), Decimal("50000000"))
        fund_8h = self._fetch_funding_map().get(sym, Decimal("0.0001"))
        vp_snap = self._get_vp(sym, now_utc)
        slot_map, _ = self._get_darwin_slot_map()
        d_cell = str((slot_map.get(sym) or {}).get("effective_cell") or "CELL_A_TREND")

        cand = evaluator.evaluate_candidate(
            symbol=sym,
            bars_1h=raw_1h or raw_tf,
            forest=forest,
            include_live_bar=True,
            darwin_cell=d_cell,
            funding_rate_8h=fund_8h,
            turnover_24h_usd=adv_usd,
            vp_snapshot=vp_snap,
            eval_time_utc=now_utc,
        )
        live_px = bars[-1]["c"]
        cand_dict = self._serialize_candidate(cand, live_px, adv_usd, sym in self.open_positions, sym in self.cooldowns)

        active_pos = self.open_positions.get(sym)
        if active_pos:
            ep = _d(active_pos["entry_price"])
            sl = _d(active_pos["stop_loss"])
            tp = _d(active_pos["take_profit"])
            idist = _d(active_pos.get("initial_stop_dist", str(abs(ep - sl))))
            side_p = active_pos["side"]
            r_trig = ep + idist * cfg.be_ratchet_r if side_p == "BUY" else ep - idist * cfg.be_ratchet_r
            bracket = {
                "is_active": True,
                "side": side_p,
                "entry": float(ep),
                "sl": float(sl),
                "tp": float(tp),
                "ratchet_trigger": float(r_trig),
                "ratchet_active": bool(active_pos.get("ratchet_active", False)),
            }
        else:
            ep = cand.entry_ref_price
            sl = cand.stop_loss_price
            tp = cand.take_profit_price
            idist = abs(ep - sl)
            r_trig = ep + idist * cfg.be_ratchet_r if cand.side == "BUY" else ep - idist * cfg.be_ratchet_r
            bracket = {
                "is_active": False,
                "side": cand.side,
                "entry": float(ep),
                "sl": float(sl),
                "tp": float(tp),
                "ratchet_trigger": float(r_trig),
                "ratchet_active": False,
            }

        vp_dict = None
        if vp_snap is not None:
            vp_dict = {
                "poc": float(vp_snap.poc),
                "vah": float(vp_snap.vah),
                "val": float(vp_snap.val),
            }

        return {
            "success": True,
            "symbol": sym,
            "chart_tf": tf,
            "candles": [
                {
                    "ot": int(b["ot"]),
                    "o": float(b["o"]),
                    "h": float(b["h"]),
                    "l": float(b["l"]),
                    "c": float(b["c"]),
                    "v": float(b["v"]),
                    "dr_pct": float((b["dr"] * HUNDRED).quantize(Decimal("0.01"))),
                }
                for b in bars
            ],
            "overlays": overlays,
            "vp": vp_dict,
            "bracket": bracket,
            "evaluation": cand_dict,
            "forest": self.last_forest,
        }

    def _compute_chart_overlays(self, bars: List[Dict[str, Any]]) -> Dict[str, Any]:
        cfg = self._build_v2_cfg()
        n = len(bars)
        cs = [b["c"] for b in bars]
        e20 = compute_ema_series(cs, 20)
        e50 = compute_ema_series(cs, 50)
        box_w = max(4, int(cfg.squeeze_box_bars))

        vwap_arr: List[float] = []
        box_hi_arr: List[Optional[float]] = []
        box_lo_arr: List[Optional[float]] = []
        vc_arr: List[float] = []
        acr_arr: List[float] = []
        ignitions: List[Dict[str, Any]] = []

        for i in range(n):
            vw = compute_rolling_vwap(bars, i, 24)
            vwap_arr.append(float(vw))
            if i >= 25:
                a14 = compute_atr_window(bars, i, 14)
                a6_p = compute_atr_window(bars, i - 1, 6)
                a24_p = compute_atr_window(bars, i - 1, 24)
                vc = (a6_p / a24_p) if a24_p > ZERO else ONE
                b_hi = max(bars[j]["h"] for j in range(i - box_w, i))
                b_lo = min(bars[j]["l"] for j in range(i - box_w, i))
                bw_atr = ((b_hi - b_lo) / a14) if a14 > ZERO else Decimal("9")
                box_hi_arr.append(float(b_hi))
                box_lo_arr.append(float(b_lo))
                vc_arr.append(float(vc.quantize(Decimal("0.001"))))

                # Lightweight per-bar ACR proxy for subchart curve
                c_dir = Decimal("0.54") + (Decimal("0.14") if vc <= cfg.max_vc_ratio else ZERO) + (Decimal("0.10") if bw_atr <= cfg.max_box_width_atr else ZERO)
                acr_v = self._consultant.compute_acr(c_dir, Decimal("0.14"), Decimal("0.09"))
                acr_arr.append(float(acr_v))

                if bw_atr <= cfg.max_box_width_atr and vc <= cfg.max_vc_ratio:
                    if bars[i]["c"] > b_hi and bars[i]["c"] > e20[i] > e50[i]:
                        ignitions.append({"idx": i, "ot": int(bars[i]["ot"]), "side": "BUY", "price": float(bars[i]["c"]), "level": float(b_hi)})
                    elif bars[i]["c"] < b_lo and bars[i]["c"] < e20[i] < e50[i]:
                        ignitions.append({"idx": i, "ot": int(bars[i]["ot"]), "side": "SELL", "price": float(bars[i]["c"]), "level": float(b_lo)})
            else:
                box_hi_arr.append(None)
                box_lo_arr.append(None)
                vc_arr.append(1.0)
                acr_arr.append(0.50)

        return {
            "ema20": [float(x) for x in e20],
            "ema50": [float(x) for x in e50],
            "vwap24": vwap_arr,
            "box_hi": box_hi_arr,
            "box_lo": box_lo_arr,
            "vc_ratio": vc_arr,
            "acr_curve": acr_arr,
            "ignitions": ignitions,
            "max_vc_threshold": float(cfg.max_vc_ratio),
            "min_acr_threshold": float(cfg.min_acr_score),
        }

    def run_causal_replay(self, symbol: str, anchor_iso: str) -> Dict[str, Any]:
        sym = symbol.upper().strip()
        try:
            dt = datetime.datetime.fromisoformat(anchor_iso.strip().replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            anchor_ms = int(dt.timestamp() * 1000)
        except Exception:
            return {"success": False, "error": "Invalid ISO UTC timestamp (use YYYY-MM-DDTHH:MMZ)"}

        end_ms = anchor_ms + (24 * 3_600_000)
        try:
            r_sym = requests.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": sym, "interval": "1h", "endTime": end_ms, "limit": 220},
                timeout=10,
                verify=certifi.where(),
            )
            r_btc = requests.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": "BTCUSDT", "interval": "1h", "endTime": end_ms, "limit": 220},
                timeout=10,
                verify=certifi.where(),
            )
            raw_sym = r_sym.json()
            raw_btc = r_btc.json()
        except Exception as err:
            return {"success": False, "error": f"Replay fetch error: {err}"}

        if not isinstance(raw_sym, list) or len(raw_sym) < 60 or not isinstance(raw_btc, list) or len(raw_btc) < 60:
            return {"success": False, "error": "Not enough historical 1h bars around anchor timestamp"}

        bars = [parse_macro_bar(x) for x in raw_sym]
        btc_bars = [parse_macro_bar(x) for x in raw_btc]
        anchor_idx = max(45, next((i for i, b in enumerate(bars) if int(b["ot"]) >= anchor_ms), len(bars) - 18))
        anchor_idx = min(anchor_idx, len(bars) - 2)

        past_sym = bars[:anchor_idx + 1]
        past_btc = [b for b in btc_bars if int(b["ot"]) <= int(bars[anchor_idx]["ot"])]
        if len(past_btc) < 35:
            past_btc = btc_bars[:anchor_idx + 1]

        cfg = self._build_v2_cfg()
        evaluator = MacroV2RegimeEvaluator(config=cfg, consultant=self._consultant)
        forest = MacroV2RegimeEvaluator.compute_forest_breadth(
            universe_1h={sym: past_sym}, btc_bars_1h=past_btc, include_live_bar=False,
        )
        anchor_dt = datetime.datetime.fromtimestamp(int(bars[anchor_idx]["ot"]) / 1000.0, tz=datetime.timezone.utc)
        cand = evaluator.evaluate_candidate(
            symbol=sym,
            bars_1h=past_sym,
            forest=forest,
            include_live_bar=False,
            darwin_cell="CELL_A_TREND",
            eval_time_utc=anchor_dt,
        )
        overlays = self._compute_chart_overlays(bars)
        cand_dict = self._serialize_candidate(cand, bars[anchor_idx]["c"], Decimal("60000000"), False, False)

        ep = cand.entry_ref_price
        sl = cand.stop_loss_price
        tp = cand.take_profit_price
        idist = abs(ep - sl)
        r_trig = ep + idist * cfg.be_ratchet_r if cand.side == "BUY" else ep - idist * cfg.be_ratchet_r

        return {
            "success": True,
            "symbol": sym,
            "chart_tf": "1h",
            "anchor_idx": anchor_idx,
            "anchor_utc": anchor_dt.isoformat(),
            "candles": [
                {
                    "ot": int(b["ot"]),
                    "o": float(b["o"]),
                    "h": float(b["h"]),
                    "l": float(b["l"]),
                    "c": float(b["c"]),
                    "v": float(b["v"]),
                    "dr_pct": float((b["dr"] * HUNDRED).quantize(Decimal("0.01"))),
                }
                for b in bars
            ],
            "overlays": overlays,
            "vp": None,
            "bracket": {
                "is_active": cand.approved,
                "side": cand.side,
                "entry": float(ep),
                "sl": float(sl),
                "tp": float(tp),
                "ratchet_trigger": float(r_trig),
                "ratchet_active": False,
            },
            "evaluation": cand_dict,
        }


def create_bot03_blueprint(
    index_engine: Any = None,
    carry_specialist: Any = None,
    news_specialist: Any = None,
    volume_profile_cache: Any = None,
    darwin_daemon: Any = None,
    aws_bridge: Any = None,
    experience_recorder: Any = None,
    state_path: str = DEFAULT_STATE_PATH,
) -> Blueprint:
    bp = Blueprint("bot03_blueprint", __name__)
    runner = Bot03MacroV2Runner(
        index_engine=index_engine,
        carry_specialist=carry_specialist,
        news_specialist=news_specialist,
        volume_profile_cache=volume_profile_cache,
        darwin_daemon=darwin_daemon,
        aws_bridge=aws_bridge,
        experience_recorder=experience_recorder,
        state_path=state_path,
    )
    bp.bot03_runner = runner  # type: ignore[attr-defined]

    @bp.route("/api/bot03/state", methods=["GET"])
    def api_bot03_state():
        if not runner.last_watchlist:
            runner.run_scan_cycle(allow_auto_entry=None)
        return jsonify({"success": True, "state": runner.get_state_payload()})

    @bp.route("/api/bot03/symbol/<symbol>", methods=["GET"])
    def api_bot03_symbol(symbol: str):
        tf = request.args.get("chart_tf", "1h")
        return jsonify(runner.get_symbol_chart_payload(symbol, chart_tf=tf))

    @bp.route("/api/bot03/scan", methods=["POST"])
    def api_bot03_scan():
        st = runner.run_scan_cycle(allow_auto_entry=None)
        return jsonify({"success": True, "state": st})

    @bp.route("/api/bot03/push-golden", methods=["POST"])
    def api_bot03_push_golden():
        if not runner.last_golden_assets:
            runner.run_scan_cycle(allow_auto_entry=False)
        res = runner._push_golden_assets_to_darwin(runner.last_golden_assets)
        return jsonify({"success": True, "darwin_push": res, "state": runner.get_state_payload()})

    @bp.route("/api/bot03/control", methods=["POST"])
    def api_bot03_control():
        body = request.get_json(silent=True) or {}
        action = str(body.get("action") or "").strip().lower()
        now_utc = datetime.datetime.now(datetime.timezone.utc)

        with runner._lock:
            if action == "auto_trade":
                runner.auto_trade = bool(body.get("enabled", not runner.auto_trade))
                runner._save_state()
                return jsonify({"success": True, "message": f"BOT-03 Auto-Paper {'ENABLED' if runner.auto_trade else 'PAUSED'}", "state": runner.get_state_payload()})

            if action == "flatten":
                closed = []
                tk_map = runner._fetch_24h_tickers()
                for sym in list(runner.open_positions.keys()):
                    pos = runner.open_positions[sym]
                    mark = _d(pos.get("mark_price") or pos.get("entry_price"))
                    adv = _d((tk_map.get(sym) or {}).get("quoteVolume", "60000000"), "60000000")
                    fl = evaluate_market_flatten_exit(
                        side=pos["side"], current_price=mark, symbol=sym,
                        notional_usd=_d(pos.get("notional_usd", "50"), "50"),
                        adv_24h_usd=adv, action_label="MANUAL_FLATTEN", cfg=runner._friction_cfg,
                    )
                    rec = runner._close_position_internal(sym, fl.exit_price, fl.exit_fee_pct, fl.slippage_pct, "MANUAL_FLATTEN", now_utc)
                    if rec:
                        closed.append(rec)
                runner._save_state()
                return jsonify({"success": True, "closed_count": len(closed), "state": runner.get_state_payload()})

            if action == "reset_cooldowns":
                runner.cooldowns.clear()
                runner._save_state()
                return jsonify({"success": True, "message": "All BOT-03 cooldowns cleared", "state": runner.get_state_payload()})

            if action == "reset_paper":
                runner.open_positions.clear()
                runner.closed_trades.clear()
                runner.cooldowns.clear()
                runner.paper_equity_usd = Decimal("200.00")
                runner.initial_equity_usd = Decimal("200.00")
                runner._last_eval_bar_ms.clear()
                runner._save_state()
                return jsonify({"success": True, "message": "BOT-03 paper ledger reset to $200.00", "state": runner.get_state_payload()})

            if action == "knobs":
                incoming = body.get("knobs") or {}
                for k, v in incoming.items():
                    if k in DEFAULT_KNOBS:
                        if isinstance(DEFAULT_KNOBS[k], bool):
                            runner.knobs[k] = bool(v)
                        elif isinstance(DEFAULT_KNOBS[k], int):
                            runner.knobs[k] = int(float(v))
                        else:
                            runner.knobs[k] = str(v)
                runner._save_state()
                return jsonify({"success": True, "message": "BOT-03 V2 parameters updated", "state": runner.get_state_payload()})

        return jsonify({"success": False, "error": f"Unknown control action: {action}"}), 400

    @bp.route("/api/bot03/paper-order", methods=["POST"])
    def api_bot03_paper_order():
        body = request.get_json(silent=True) or {}
        sym = str(body.get("symbol") or "").strip().upper()
        force_manual = bool(body.get("manual_override", False))
        if not sym:
            return jsonify({"success": False, "error": "symbol required"}), 400
        if not runner.last_watchlist:
            runner.run_scan_cycle(allow_auto_entry=False)
        cand = next((w for w in runner.last_watchlist if w["symbol"] == sym), None)
        if cand is None:
            chart_p = runner.get_symbol_chart_payload(sym, "1h")
            if not chart_p.get("success"):
                return jsonify({"success": False, "error": f"Could not evaluate {sym}"}), 400
            cand = chart_p["evaluation"]
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        with runner._lock:
            ok, msg, pos = runner._open_paper_position(
                cand, _d(cand.get("turnover_24h_usd", "60000000"), "60000000"), now_utc, manual=force_manual,
            )
            if ok:
                runner._save_state()
        return jsonify({"success": ok, "message": msg, "position": pos, "state": runner.get_state_payload()}), (200 if ok else 400)

    @bp.route("/api/bot03/replay", methods=["POST"])
    def api_bot03_replay():
        body = request.get_json(silent=True) or {}
        sym = str(body.get("symbol") or "ETHUSDT").strip().upper()
        anchor = str(body.get("anchor_utc") or "").strip()
        res = runner.run_causal_replay(sym, anchor)
        return jsonify(res), (200 if res.get("success") else 400)

    return bp
