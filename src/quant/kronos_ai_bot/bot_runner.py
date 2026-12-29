"""
src/quant/kronos_ai_bot/bot_runner.py — Independent Pure Kronos-AI Bot Runtime & Paper Broker.

Strictly enforces:
- AGENTS.md Invariant #1: Zero Float Financial Math (Decimal for all equity, size, fees, PnL).
- AGENTS.md Invariant #8: Local PC runs Brain + Paper Sim + Dashboard only; NEVER places live orders.
- Fail-Closed Neural Purity: never opens trades without a fresh, qualified NEURAL evaluation.
- Isolated persistence in data/kronos_ai_bot/ (zero overlap with Tiger, Apex, HVN, or Macro files).
"""

from __future__ import annotations

from dataclasses import dataclass, asdict
from decimal import Decimal, ROUND_DOWN, ROUND_HALF_UP
import json
import logging
import os
import threading
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

from src.quant.config import ALL_SUPPORTED_SYMBOLS, DEFAULT_RISK_CONFIG
from src.quant.kronos_ai_bot.distribution_engine import (
    KronosModelRegistry,
    PureKronosEngine,
    evaluate_paths_to_signal,
)
from src.quant.kronos_ai_bot.market_data import BOT_DATA_DIR, IsolatedBinanceFuturesFeed
from src.quant.kronos_ai_bot.models import (
    KronosAssetEvaluation,
    KronosBotConfig,
    KronosSignalPacket,
    ONE,
    Q4,
    Q6,
    ZERO,
    d,
    q_dec,
)
from src.quant.macro_specialists import NewsCatalystSpecialist
from src.quant.volume_profile import VolumeProfileEngine

logger = logging.getLogger("kronos.ai_bot.runner")


@dataclass
class ActivePaperPosition:
    position_id: str
    packet_id: str
    symbol: str
    direction: str          # "LONG" | "SHORT"
    side: str               # "BUY" | "SELL"
    entry_price: str
    stop_loss: str
    take_profit: str
    quantity: str
    notional_usd: str
    margin_used_usd: str
    leverage: int
    horizon_hours: int
    opened_at_ms: int
    expires_at_ms: int
    p_dir: str
    p_tp_predicted: str
    ev_net_predicted_pct: str
    model_ids: List[str]
    funding_rate_8h: str
    breakeven_armed: bool = False
    partial_tp_taken: bool = False
    partial_tp_realized_usd: str = "0.00"
    last_mark_price: str = "0"
    unrealized_pnl_usd: str = "0"
    last_alignment_note: str = "OPENED"
    alpha_shadow_multiplier: str = "1.0000"
    alpha_shadow_verdict: str = "UNAVAILABLE"


@dataclass
class ClosedPaperTrade:
    position_id: str
    packet_id: str
    symbol: str
    direction: str
    entry_price: str
    exit_price: str
    stop_loss: str
    take_profit: str
    quantity: str
    notional_usd: str
    opened_at_ms: int
    closed_at_ms: int
    exit_reason: str        # "TP" | "SL" | "BREAKEVEN_SL" | "MODEL_FLIP" | "HORIZON_TIMEOUT" | "MANUAL_FLATTEN"
    p_dir: str
    p_tp_predicted: str
    ev_net_predicted_pct: str
    gross_pnl_usd: str
    fees_and_funding_usd: str
    net_pnl_usd: str
    net_return_pct: str
    equity_after_usd: str
    alpha_shadow_multiplier: str = "1.0000"
    alpha_shadow_verdict: str = "UNAVAILABLE"


class PureKronosBotRunner:
    """
    Single-purpose Pure Kronos-AI trading bot runtime backing the Neural Forecaster Dashboard.
    """

    def __init__(
        self,
        config: Optional[KronosBotConfig] = None,
        registry: Optional[KronosModelRegistry] = None,
        feed: Optional[IsolatedBinanceFuturesFeed] = None,
        data_dir: Optional[str] = None,
        experience_recorder: Optional[Any] = None,
        bot_source: str = "PURE_KRONOS_AI",
        darwin_daemon: Optional[Any] = None,
    ):
        self.cfg = config or KronosBotConfig()
        self.bot_source = str(bot_source or "PURE_KRONOS_AI")
        self.data_dir = data_dir or BOT_DATA_DIR
        self.experience_recorder = experience_recorder
        self.darwin_daemon = darwin_daemon
        os.makedirs(self.data_dir, exist_ok=True)
        self.state_file = os.path.join(self.data_dir, "bot_state.json")
        self.audit_file = os.path.join(self.data_dir, "audit_log.jsonl")

        self.registry = registry or KronosModelRegistry(device="cpu")
        self.engine = PureKronosEngine(registry=self.registry, config=self.cfg)
        self.feed = feed or IsolatedBinanceFuturesFeed(
            data_dir=self.data_dir,
            darwin_daemon=self.darwin_daemon,
        )
        self.news_specialist = NewsCatalystSpecialist(blackout_window_minutes=self.cfg.news_blackout_minutes)

        self._lock = threading.RLock()
        self._cycle_lock = threading.Lock()
        self._cycle_running = False
        self._stop_event = threading.Event()
        self._daemon_thread: Optional[threading.Thread] = None
        self._warmup_thread: Optional[threading.Thread] = None
        self._warmup_in_progress: bool = False

        # Runtime state
        self.auto_trade: bool = False
        self.instance_tag: str = os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper()
        self.initial_equity: Decimal = DEFAULT_RISK_CONFIG.default_paper_equity
        self.equity_usd: Decimal = self.initial_equity
        self.peak_equity_usd: Decimal = self.initial_equity
        self.day_start_equity_usd: Decimal = self.initial_equity
        self.day_utc: str = time.strftime("%Y-%m-%d", time.gmtime())
        self.daily_halted: bool = False

        self.active_positions: Dict[str, ActivePaperPosition] = {}
        self.closed_trades: List[ClosedPaperTrade] = []
        self.audit_events: List[Dict[str, Any]] = []

        # Cached latest evaluations & closed candles per symbol
        self.latest_evaluations: Dict[str, KronosAssetEvaluation] = {}
        self.latest_ranked_symbols: List[str] = list(self.cfg.watchlist)
        self.latest_candles: Dict[str, pd.DataFrame] = {}
        self.latest_packet: Optional[KronosSignalPacket] = None
        self.last_cycle_at_ms: int = 0
        self.last_cycle_error: str = ""
        self.last_cycle_ms: int = 0

        # Darwin First-Defense cache (live asset selection + toxic chop shield)
        self.latest_darwin_meta: Dict[str, Dict[str, Any]] = {}
        self.latest_darwin_blocked: List[Dict[str, Any]] = []
        self.latest_darwin_source: str = "STATIC_FALLBACK"
        self.pinned_watchlist: List[str] = list(self.cfg.watchlist)
        self.pinned_watchlist_at_ms: int = 0

        # 13-hour #QUALIFIED tracking pins (keep qualified assets on watchlist + frozen H+12 cone)
        self.qualified_pin_ttl_ms: int = 13 * 3600 * 1000
        self.qualified_pins: Dict[str, Dict[str, Any]] = {}

        self._load_state()

    # ------------------------------------------------------------------
    # Persistence & Audit Trail
    # ------------------------------------------------------------------
    def _record_event(self, event_type: str, message: str, meta: Optional[Dict[str, Any]] = None) -> None:
        entry = {
            "ts_ms": int(time.time() * 1000),
            "ts_utc": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
            "type": event_type,
            "message": message,
            "meta": meta or {},
        }
        with self._lock:
            self.audit_events.insert(0, entry)
            self.audit_events = self.audit_events[:150]
        try:
            with open(self.audit_file, "a", encoding="utf-8") as f:
                f.write(json.dumps(entry) + "\n")
        except Exception as err:
            logger.debug("Audit log write skipped: %s", err)

    def _save_state(self) -> None:
        with self._lock:
            payload = {
                "auto_trade": self.auto_trade,
                "initial_equity": str(self.initial_equity),
                "equity_usd": str(self.equity_usd),
                "peak_equity_usd": str(self.peak_equity_usd),
                "day_start_equity_usd": str(self.day_start_equity_usd),
                "day_utc": self.day_utc,
                "daily_halted": self.daily_halted,
                "active_positions": {k: asdict(v) for k, v in self.active_positions.items()},
                "closed_trades": [asdict(t) for t in self.closed_trades[-200:]],
                "qualified_pins": self._prune_qualified_pins(),
                "audit_events": self.audit_events[:100],
                "config": {
                    "model_mode": self.cfg.model_mode,
                    "horizon_bars": self.cfg.horizon_bars,
                    "stage_a_samples": self.cfg.stage_a_samples,
                    "stage_b_samples": self.cfg.stage_b_samples,
                    "temperature": self.cfg.temperature,
                    "top_p": self.cfg.top_p,
                    "min_consensus": str(self.cfg.min_consensus),
                    "min_net_ev_pct": str(self.cfg.min_net_ev_pct),
                    "min_rr_ratio": str(self.cfg.min_rr_ratio),
                },
            }
        tmp = self.state_file + ".tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.state_file)
        except Exception as err:
            logger.warning("Failed to persist Pure Kronos bot state: %s", err)

    def _load_state(self) -> None:
        if not os.path.exists(self.state_file):
            return
        try:
            with open(self.state_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.auto_trade = bool(data.get("auto_trade", False))
            self.initial_equity = d(data.get("initial_equity", str(DEFAULT_RISK_CONFIG.default_paper_equity)))
            self.equity_usd = d(data.get("equity_usd", str(self.initial_equity)))
            self.peak_equity_usd = d(data.get("peak_equity_usd", str(self.equity_usd)))
            self.day_start_equity_usd = d(data.get("day_start_equity_usd", str(self.equity_usd)))
            self.day_utc = str(data.get("day_utc", self.day_utc))
            self.daily_halted = bool(data.get("daily_halted", False))
            self.active_positions = {
                k: ActivePaperPosition(**v) for k, v in (data.get("active_positions") or {}).items()
            }
            self.closed_trades = [ClosedPaperTrade(**t) for t in (data.get("closed_trades") or [])]
            self.qualified_pins = dict(data.get("qualified_pins") or {})
            self._prune_qualified_pins()
            self.audit_events = list(data.get("audit_events") or [])
        except Exception as err:
            logger.warning("Could not load Pure Kronos bot state (starting clean): %s", err)

    def _prune_qualified_pins(self, now_ms: Optional[int] = None) -> Dict[str, Dict[str, Any]]:
        """Drop #QUALIFIED tracking pins older than 13 hours and return active pins."""
        t_now = int(time.time() * 1000) if now_ms is None else int(now_ms)
        with self._lock:
            active = {
                sym: pin
                for sym, pin in self.qualified_pins.items()
                if isinstance(pin, dict) and int(pin.get("expires_at_ms", 0) or 0) > t_now
            }
            self.qualified_pins = active
            return dict(active)

    def _pin_qualified_evaluation(self, ev: KronosAssetEvaluation) -> None:
        """
        Freeze a #QUALIFIED symbol's H+12 prediction cone and keep it pinned on the
        watchlist for 13 hours so the user can visually compare actual price vs prediction.
        Does not overwrite an already-active 13h pin so the original forecast stays intact.
        """
        if not ev.qualified:
            return
        now_ms = int(time.time() * 1000)
        self._prune_qualified_pins(now_ms=now_ms)
        sym = ev.symbol.upper().strip()
        with self._lock:
            if sym in self.qualified_pins:
                return
            cone_rows = [
                {
                    "step": int(pt.step),
                    "timestamp": str(pt.timestamp_iso),
                    "p10": str(pt.p10),
                    "p25": str(pt.p25),
                    "p50": str(pt.p50),
                    "p75": str(pt.p75),
                    "p90": str(pt.p90),
                }
                for pt in (ev.cone or ())
            ]
            anchor_sec = now_ms // 1000
            if cone_rows:
                try:
                    first_ts = pd.to_datetime(cone_rows[0]["timestamp"], utc=True)
                    anchor_sec = int(first_ts.timestamp()) - self._interval_seconds()
                except Exception:
                    pass
            self.qualified_pins[sym] = {
                "symbol": sym,
                "direction": ev.direction,
                "pinned_at_ms": now_ms,
                "expires_at_ms": now_ms + self.qualified_pin_ttl_ms,
                "anchor_time_sec": anchor_sec,
                "spot_price": str(ev.spot_price),
                "entry_price": str(ev.entry_price),
                "stop_loss": str(ev.stop_loss),
                "take_profit": str(ev.take_profit),
                "p_dir": str(ev.p_dir),
                "p_tp": str(ev.first_passage.p_tp if ev.first_passage else ZERO),
                "ev_net_pct": str(ev.first_passage.ev_net_pct if ev.first_passage else ZERO),
                "rr_ratio": str(ev.rr_ratio),
                "model_ids": list(ev.model_ids),
                "cone": cone_rows,
            }

    # ------------------------------------------------------------------
    # Model & Config Controls
    # ------------------------------------------------------------------
    def load_required_models(self, model_mode: Optional[str] = None, local_files_only: bool = False) -> Dict[str, Any]:
        mode = model_mode or self.cfg.model_mode
        if mode not in ("mini", "small", "two_stage"):
            raise ValueError(f"Unsupported model_mode: {mode}")
        if mode != self.cfg.model_mode:
            self.cfg = KronosBotConfig(**{**self.cfg.__dict__, "model_mode": mode})
            self.engine.cfg = self.cfg

        keys = ["kronos-mini"] if mode == "mini" else (["kronos-small"] if mode == "small" else ["kronos-mini", "kronos-small"])
        for k in keys:
            self.registry.load_model(k, local_files_only=local_files_only)
        self._record_event("MODEL_LOADED", f"Loaded pure Kronos checkpoint(s): {', '.join(keys)} (mode={mode})")
        self._save_state()
        return self.registry.status()

    def update_knobs(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        cfg_dict = dict(self.cfg.__dict__)
        if "model_mode" in updates and updates["model_mode"] in ("mini", "small", "two_stage"):
            cfg_dict["model_mode"] = str(updates["model_mode"])
        if "horizon_bars" in updates:
            cfg_dict["horizon_bars"] = max(4, min(48, int(updates["horizon_bars"])))
        if "stage_a_samples" in updates:
            cfg_dict["stage_a_samples"] = max(8, min(64, int(updates["stage_a_samples"])))
        if "stage_b_samples" in updates:
            cfg_dict["stage_b_samples"] = max(8, min(64, int(updates["stage_b_samples"])))
        if "temperature" in updates:
            cfg_dict["temperature"] = max(0.3, min(1.5, float(updates["temperature"])))
        if "top_p" in updates:
            cfg_dict["top_p"] = max(0.5, min(1.0, float(updates["top_p"])))
        if "min_consensus" in updates:
            cfg_dict["min_consensus"] = max(Decimal("0.55"), min(Decimal("0.90"), d(updates["min_consensus"])))
        if "min_net_ev_pct" in updates:
            cfg_dict["min_net_ev_pct"] = max(Decimal("0.0010"), min(Decimal("0.0500"), d(updates["min_net_ev_pct"])))
        if "min_rr_ratio" in updates:
            cfg_dict["min_rr_ratio"] = max(Decimal("1.10"), min(Decimal("4.00"), d(updates["min_rr_ratio"])))

        with self._lock:
            self.cfg = KronosBotConfig(**cfg_dict)
            self.engine.cfg = self.cfg
        self._record_event("CONFIG_UPDATED", f"Updated Kronos knobs (mode={self.cfg.model_mode}, H={self.cfg.horizon_bars}, T={self.cfg.temperature})")
        self._save_state()
        return self.get_state_snapshot()

    def set_auto_trade(self, enabled: bool) -> Dict[str, Any]:
        with self._lock:
            self.auto_trade = bool(enabled)
        if self.auto_trade:
            self.start_daemon()
            self._record_event("AUTOTRADE_ON", "Hourly Pure Kronos auto-trade loop ENABLED (PC Paper mode).")
        else:
            self._record_event("AUTOTRADE_OFF", "Hourly Pure Kronos auto-trade loop PAUSED.")
        self._save_state()
        return self.get_state_snapshot()

    def start_daemon(self) -> None:
        if self._daemon_thread and self._daemon_thread.is_alive():
            return
        self._stop_event.clear()
        self._daemon_thread = threading.Thread(target=self._hourly_loop, name="PureKronosHourlyLoop", daemon=True)
        self._daemon_thread.start()

    def stop_daemon(self) -> None:
        self._stop_event.set()

    def start_background_warmup(self, run_initial_scan: bool = True) -> None:
        """Load cached Pure Kronos checkpoints on boot in background so the dashboard starts ready."""
        if self._warmup_thread and self._warmup_thread.is_alive():
            return
        self._warmup_in_progress = True

        def _worker():
            try:
                self.load_required_models(model_mode=self.cfg.model_mode, local_files_only=False)
                self.start_daemon()
                if run_initial_scan and not self.latest_evaluations:
                    self.run_cycle_now(allow_auto_entry=self.auto_trade)
            except Exception as err:
                logger.warning("Background Pure Kronos warmup notice: %s", err)
            finally:
                self._warmup_in_progress = False

        self._warmup_thread = threading.Thread(target=_worker, name="PureKronosWarmup", daemon=True)
        self._warmup_thread.start()

    def start_live_paper_bot(self) -> Dict[str, Any]:
        """One-click launch: ensure models loaded, enable hourly auto-trade + 15s live mark monitor, run cycle now."""
        if not self.registry.status()["any_loaded"]:
            self.load_required_models(model_mode=self.cfg.model_mode, local_files_only=False)
        self.set_auto_trade(True)
        return self.run_cycle_now(allow_auto_entry=True)

    def reset_paper_account(self) -> Dict[str, Any]:
        """Reset PC paper ledger cleanly to $200.00 baseline (active positions flattened first)."""
        if self.active_positions:
            self.flatten_all_paper()
        with self._lock:
            self.equity_usd = self.initial_equity
            self.peak_equity_usd = self.initial_equity
            self.day_start_equity_usd = self.initial_equity
            self.daily_halted = False
            self.closed_trades = []
            self.audit_events = []
        self._record_event("PAPER_RESET", f"Reset Pure Kronos paper ledger cleanly to ${self.initial_equity} USD.")
        self._save_state()
        return {"success": True, "state": self.get_state_snapshot()}

    def _poll_live_marks_for_active_positions(self) -> None:
        """Realistic 15s live Binance Mark-Price monitor for open paper positions (SL/TP/BE/Horizon)."""
        if not self.active_positions:
            return
        try:
            marks = self.feed.fetch_mark_prices(list(self.active_positions.keys()))
        except Exception as err:
            logger.debug("Live mark poll notice: %s", err)
            return

        now_ms = int(time.time() * 1000)
        changed = False
        for sym in list(self.active_positions.keys()):
            pos = self.active_positions.get(sym)
            mark = marks.get(sym)
            if pos is None or mark is None or mark <= ZERO:
                continue

            entry = d(pos.entry_price)
            sl = d(pos.stop_loss)
            tp = d(pos.take_profit)
            notional = d(pos.notional_usd)
            upnl_pct = (mark - entry) / entry if pos.direction == "LONG" else (entry - mark) / entry
            new_upnl = str((notional * upnl_pct).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
            if pos.last_mark_price != str(mark) or pos.unrealized_pnl_usd != new_upnl:
                pos.last_mark_price = str(mark)
                pos.unrealized_pnl_usd = new_upnl
                changed = True

            # Exchange-native MARK_PRICE SL & Limit TP triggers
            hit_sl = (mark <= sl) if pos.direction == "LONG" else (mark >= sl)
            hit_tp = (mark >= tp) if pos.direction == "LONG" else (mark <= tp)
            if hit_sl:
                self._close_paper_position(sym, sl, "BREAKEVEN_SL" if pos.breakeven_armed else "SL")
                continue
            if hit_tp:
                self._close_paper_position(sym, tp, "TP")
                continue

            # +1.0R 50% Partial Take-Profit + True Fee-Aware Breakeven trail
            r_dist = abs(entry - sl)
            if not pos.partial_tp_taken and r_dist > ZERO:
                ptp_mult = getattr(self.cfg, "partial_tp_r_multiple", ONE)
                ptp_trig = (
                    entry + r_dist * ptp_mult
                    if pos.direction == "LONG"
                    else entry - r_dist * ptp_mult
                )
                if (pos.direction == "LONG" and mark >= ptp_trig) or (pos.direction == "SHORT" and mark <= ptp_trig):
                    half_notional = (notional / Decimal("2")).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
                    half_qty = (d(pos.quantity) / Decimal("2")).quantize(Decimal("0.0001"), rounding=ROUND_DOWN)
                    gross_ptp_pct = (mark - entry) / entry if pos.direction == "LONG" else (entry - mark) / entry
                    ptp_cost_pct = (self.cfg.maker_fee_rate * Decimal("2")) + self.cfg.est_slippage_rate
                    net_ptp_usd = (half_notional * (gross_ptp_pct - ptp_cost_pct)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

                    self.equity_usd = max(Decimal("1.00"), (self.equity_usd + net_ptp_usd).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
                    if self.equity_usd > self.peak_equity_usd:
                        self.peak_equity_usd = self.equity_usd
                    pos.notional_usd = str(max(Decimal("1.00"), notional - half_notional))
                    if half_qty > ZERO:
                        pos.quantity = str(max(half_qty, d(pos.quantity) - half_qty))
                    pos.partial_tp_taken = True
                    pos.partial_tp_realized_usd = str(net_ptp_usd)

                    # Immediately arm true fee-adjusted breakeven SL on the remaining 50% runner
                    be_buffer_pct = (
                        self.cfg.maker_fee_rate
                        + self.cfg.taker_fee_rate
                        + (self.cfg.est_slippage_rate * Decimal("2"))
                        + Decimal("0.0002")
                    )
                    be_sl = (
                        entry * (ONE + be_buffer_pct)
                        if pos.direction == "LONG"
                        else entry * (ONE - be_buffer_pct)
                    )
                    tick = Decimal("0.000001") if entry < Decimal("1") else Decimal("0.0001")
                    pos.stop_loss = str(be_sl.quantize(tick, rounding=ROUND_HALF_UP))
                    pos.breakeven_armed = True
                    pos.last_alignment_note = "PARTIAL_TP_1R_BE_ARMED"
                    self._record_event(
                        "PARTIAL_TP_1R",
                        f"Realized 50% partial TP on {sym} @ {mark} (+${net_ptp_usd}) & armed true-BE SL @ {pos.stop_loss}",
                    )
                    changed = True

            # Horizon time-stop
            if now_ms >= pos.expires_at_ms:
                self._close_paper_position(sym, mark, "HORIZON_TIMEOUT")
                continue

        if changed:
            self._save_state()

    def _interval_seconds(self) -> int:
        iv = str(getattr(self.cfg, "timeframe", "1h") or "1h").strip().lower()
        return {"1m": 60, "3m": 180, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600, "4h": 14400}.get(iv, 3600)

    def _forecast_refresh_seconds(self) -> int:
        return max(300, int(getattr(self.cfg, "forecast_refresh_sec", 900) or 900))

    def _scan_offset_seconds(self) -> int:
        """Per-bot phase offset (seconds) so independent bots never contend on CPU at the same instant."""
        return max(0, int(getattr(self, "scan_offset_sec", 0) or 0))

    def _hourly_loop(self) -> None:
        last_refresh_bucket = -1
        last_mark_poll = 0.0
        while not self._stop_event.is_set():
            try:
                now_ts = time.time()
                # Live 15s Mark-to-Market monitoring whenever a paper position is open
                if self.active_positions and (now_ts - last_mark_poll) >= 15.0:
                    last_mark_poll = now_ts
                    self._poll_live_marks_for_active_positions()

                refresh_sec = self._forecast_refresh_seconds()
                offset_ts = now_ts - self._scan_offset_seconds()
                refresh_bucket = int(offset_ts) // refresh_sec
                sec_into_bucket = int(offset_ts) % refresh_sec
                # Always-on forecast refresh every 15m (decoupled from auto_trade!):
                # auto_trade only gates order placement, never blinds the forecaster.
                if (
                    self.registry.status().get("any_loaded")
                    and refresh_bucket != last_refresh_bucket
                    and sec_into_bucket >= 10
                ):
                    last_refresh_bucket = refresh_bucket
                    self.run_cycle_now(allow_auto_entry=self.auto_trade)
            except Exception as err:
                logger.warning("Pure Kronos loop (%s) notice: %s", self.bot_source, err)
            self._stop_event.wait(3.0)

    # ------------------------------------------------------------------
    # Darwin First-Defense: Dynamic Healthy Asset Selection & Toxic Shield
    # ------------------------------------------------------------------
    _DARWIN_CELL_LABELS: Dict[str, str] = {
        "CELL_A_TREND": "TREND",
        "CELL_B_RANGE": "RANGE",
        "CELL_D_VOL_IMPULSE": "IMPULSE",
        "CELL_C_TOXIC_CHOP": "TOXIC_CHOP",
    }
    _DARWIN_EXCLUDED_SYMBOLS = frozenset({"DOGEUSDT"})  # Lesson #40 hard exclusion

    def _read_darwin_slots(self) -> List[Dict[str, Any]]:
        """Read live Darwin regime slots (in-memory daemon first, else fresh persisted state file)."""
        if self.darwin_daemon is not None:
            try:
                payload = self.darwin_daemon.build_dashboard_payload()
                slots = payload.get("slots") if isinstance(payload, dict) else None
                if isinstance(slots, list):
                    return slots
            except Exception as err:
                logger.debug("Darwin live daemon read notice: %s", err)

        # Fallback: read shared persisted Darwin snapshot if fresh (<= 120s)
        try:
            root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
            state_path = os.path.join(root_dir, "data", "darwin_arena_state.json")
            if os.path.exists(state_path) and (time.time() - os.path.getmtime(state_path)) <= 120.0:
                with open(state_path, "r", encoding="utf-8") as f:
                    data = json.load(f)
                slots = data.get("slots") if isinstance(data, dict) else None
                if isinstance(slots, list):
                    return slots
        except Exception as err:
            logger.debug("Darwin state file read notice: %s", err)
        return []

    def resolve_darwin_watchlist(self) -> Dict[str, Any]:
        """
        First-defense asset selection powered by Darwin's 2D Regime Grid:
        - Selects assets in good condition (CELL_A_TREND, CELL_B_RANGE, CELL_D_VOL_IMPULSE)
          from EXECUTION_RING and ACTIVE_ARENA, ranked by opportunity_score.
        - Hard-blocks CELL_C_TOXIC_CHOP and COOLDOWN_BENCH assets so Neural Forecaster
          never wastes inference or capital on toxic chop.
        - Gracefully falls back to default watchlist if Darwin is offline or still cold-booting.
        """
        default_wl = list(self.cfg.watchlist)
        if not self.cfg.use_darwin_selection:
            self.latest_darwin_source = "STATIC_CONFIG"
            return {
                "selected_symbols": default_wl,
                "darwin_meta_by_symbol": {},
                "blocked_symbols": [],
                "source": "STATIC_CONFIG",
            }

        slots = self._read_darwin_slots()
        meta_by_sym: Dict[str, Dict[str, Any]] = {}
        blocked: List[Dict[str, Any]] = []
        ring_candidates: List[Tuple[Decimal, str]] = []
        arena_candidates: List[Tuple[Decimal, str]] = []
        allowed_cells = set(self.cfg.darwin_allowed_cells)

        for sl in slots:
            sym = str(sl.get("symbol", "")).upper().strip()
            if not sym or sym in self._DARWIN_EXCLUDED_SYMBOLS or not sym.endswith("USDT"):
                continue

            stage = str(sl.get("stage", "DISCOVERY")).upper()
            cell_micro = str(sl.get("cell_micro", "CELL_C_TOXIC_CHOP")).upper()
            cell_macro = str(sl.get("cell_macro", cell_micro)).upper()
            warmup_macro = int(sl.get("warmup_macro", 0) or 0)
            effective_cell = cell_macro if warmup_macro > 0 else cell_micro
            opp_score = d(sl.get("opportunity_score", "0"))

            approved = True
            reason = "OK"
            condition = self._DARWIN_CELL_LABELS.get(effective_cell, effective_cell)

            if stage == "COOLDOWN_BENCH":
                approved = False
                reason = "DARWIN_COOLDOWN_BENCH"
                condition = "COOLDOWN"
            elif self.cfg.darwin_block_toxic_chop and effective_cell == "CELL_C_TOXIC_CHOP":
                approved = False
                reason = "DARWIN_TOXIC_CHOP"
                condition = "TOXIC_CHOP"
            elif effective_cell not in allowed_cells:
                approved = False
                reason = f"DARWIN_DISALLOWED_CELL:{effective_cell}"

            meta = {
                "symbol": sym,
                "stage": stage,
                "cell_macro": cell_macro,
                "cell_micro": cell_micro,
                "effective_cell": effective_cell,
                "condition": condition,
                "opportunity_score": str(opp_score),
                "x_t": str(sl.get("x_t", "0")),
                "y_t": str(sl.get("y_t", "0")),
                "approved": approved,
                "reason": reason,
            }
            meta_by_sym[sym] = meta

            if not approved:
                blocked.append(meta)
                continue

            if stage == "EXECUTION_RING":
                ring_candidates.append((opp_score, sym))
            elif stage == "ACTIVE_ARENA":
                arena_candidates.append((opp_score, sym))

        ring_candidates.sort(key=lambda pair: pair[0], reverse=True)
        arena_candidates.sort(key=lambda pair: pair[0], reverse=True)

        selected: List[str] = []
        seen: set = set()
        cap = max(1, int(self.cfg.darwin_max_watchlist))

        # Always retain open positions first so SL/TP/Model-Flip monitoring never drops an active trade
        for open_sym in self.active_positions.keys():
            if open_sym not in seen:
                selected.append(open_sym)
                seen.add(open_sym)

        # Always retain 13-hour #QUALIFIED tracking pins so users can inspect H+12 actual vs prediction
        active_pins = self._prune_qualified_pins()
        for pin_sym in active_pins.keys():
            if pin_sym not in seen:
                selected.append(pin_sym)
                seen.add(pin_sym)

        effective_cap = max(cap, len(selected))
        for _score, sym in ring_candidates + arena_candidates:
            if len(selected) >= effective_cap:
                break
            if sym not in seen:
                selected.append(sym)
                seen.add(sym)

        if ring_candidates or arena_candidates:
            source = "DARWIN_DYNAMIC"
        elif meta_by_sym:
            # Darwin is active (warming up) -> shield default watchlist from toxic/cooldown symbols
            source = "DARWIN_SHIELD_FALLBACK"
            for sym in default_wl:
                if len(selected) >= cap:
                    break
                if sym in seen:
                    continue
                m = meta_by_sym.get(sym)
                if m is not None and not m["approved"]:
                    continue
                selected.append(sym)
                seen.add(sym)
            if not selected:
                selected = default_wl[:cap]
        else:
            source = "STATIC_FALLBACK"
            for sym in default_wl:
                if sym not in seen:
                    selected.append(sym)
                    seen.add(sym)

        with self._lock:
            self.latest_darwin_meta = meta_by_sym
            self.latest_darwin_blocked = blocked
            self.latest_darwin_source = source

        return {
            "selected_symbols": selected,
            "darwin_meta_by_symbol": meta_by_sym,
            "blocked_symbols": blocked,
            "source": source,
        }

    # ------------------------------------------------------------------
    # Risk, Sizing & Paper Execution (Strict Decimal)
    # ------------------------------------------------------------------
    def _roll_daily_drawdown_window(self) -> None:
        today = time.strftime("%Y-%m-%d", time.gmtime())
        if today != self.day_utc:
            self.day_utc = today
            self.day_start_equity_usd = self.equity_usd
            self.daily_halted = False
        if self.day_start_equity_usd > ZERO:
            dd = (self.day_start_equity_usd - self.equity_usd) / self.day_start_equity_usd
            if dd >= self.cfg.daily_drawdown_limit:
                self.daily_halted = True

    def _open_paper_position(self, ev: KronosAssetEvaluation, source: str = "AUTO") -> Tuple[bool, str, Optional[ActivePaperPosition]]:
        with self._lock:
            self._roll_daily_drawdown_window()
            if self.daily_halted:
                return False, "DAILY_DRAWDOWN_HALTED", None
            if len(self.active_positions) >= self.cfg.max_concurrent_slots:
                return False, f"MAX_SLOTS_FULL ({len(self.active_positions)}/{self.cfg.max_concurrent_slots})", None
            if ev.symbol in self.active_positions:
                return False, f"ALREADY_IN_POSITION:{ev.symbol}", None
            if not ev.qualified or ev.provenance != "NEURAL" or ev.direction not in ("LONG", "SHORT"):
                return False, f"SIGNAL_NOT_QUALIFIED:{ev.veto_reason}", None
            if ev.is_stale():
                return False, "SIGNAL_STALE_PAST_TTL", None
            # Darwin First-Defense entry shield: never open a trade into TOXIC_CHOP, HARD_BLOCK, bleeder_quarantined, COOLDOWN_BENCH, or against CELL_A_TREND
            from src.quant.core_base_plumbing import (
                acquire_fleet_lease,
                emit_aws_executioner_intent,
                is_darwin_slot_blocked,
            )
            if self.cfg.use_darwin_selection and self.cfg.darwin_block_toxic_chop:
                d_meta = self.latest_darwin_meta.get(ev.symbol)
                if d_meta is not None:
                    blocked, block_reason = is_darwin_slot_blocked(d_meta)
                    if blocked:
                        return False, f"DARWIN_FIRST_DEFENSE_BLOCK:{block_reason}", None
                    if not d_meta.get("approved", True):
                        return False, f"DARWIN_FIRST_DEFENSE_BLOCK:{d_meta.get('reason', 'TOXIC_CHOP')}", None
                if (
                    d_meta is not None
                    and getattr(self.cfg, "darwin_enforce_trend_direction", True)
                    and d_meta.get("effective_cell") == "CELL_A_TREND"
                ):
                    xt = d(d_meta.get("x_t", "0"))
                    if (xt > ZERO and ev.direction == "SHORT") or (xt < ZERO and ev.direction == "LONG"):
                        return False, f"DARWIN_TREND_DIRECTION_MISMATCH:x_t={xt},dir={ev.direction}", None

            bot_tag = self.bot_source or "BOT-08"
            ok_lease, lease_reason = acquire_fleet_lease("PAPER", ev.symbol, bot_tag, ev.direction)
            if not ok_lease:
                return False, f"FLEET_COORDINATOR_BLOCK:{lease_reason}", None

            sym_cfg = ALL_SUPPORTED_SYMBOLS.get(ev.symbol)
            qty_prec = sym_cfg.quantity_precision if sym_cfg else 4
            qty_step = Decimal("10") ** -qty_prec
            min_qty = sym_cfg.min_quantity if sym_cfg else qty_step

            risk_dist = abs(ev.entry_price - ev.stop_loss) / ev.entry_price
            if risk_dist <= ZERO:
                return False, "ZERO_STOP_DISTANCE", None

            risk_budget = self.equity_usd * self.cfg.risk_per_trade_ratio
            notional_by_risk = risk_budget / risk_dist
            max_by_lev = self.equity_usd * Decimal(self.cfg.max_leverage)
            notional = min(notional_by_risk, max_by_lev)
            if self.equity_usd <= DEFAULT_RISK_CONFIG.small_account_threshold_usd:
                notional = min(notional, DEFAULT_RISK_CONFIG.max_micro_notional_usd)

            quantity = (notional / ev.entry_price).quantize(qty_step, rounding=ROUND_DOWN)
            if quantity < min_qty:
                quantity = min_qty
            notional = (quantity * ev.entry_price).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            margin_used = (notional / Decimal(self.cfg.max_leverage)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

            pkt = KronosSignalPacket.from_evaluation(ev, horizon_hours=self.cfg.horizon_bars)
            self.latest_packet = pkt
            now_ms = int(time.time() * 1000)

            # Strictly pre-trade causal shadow consultation of AlphaSovereignLearner (zero execution impact)
            alpha_shadow_mult = "1.0000"
            alpha_shadow_verdict = "UNAVAILABLE"
            try:
                from datetime import datetime as _dt, timezone as _tz
                from src.quant.alpha.sovereign_learner import AlphaSovereignLearner, compute_btc_macro_regime
                _sov = AlphaSovereignLearner()
                _tf_tag = str(getattr(self.cfg, "timeframe", "1h")).upper()
                _alloc = _sov.recommend_risk_multiplier(
                    self.bot_source,
                    f"KRONOS_PURE_{_tf_tag}",
                    ev.symbol,
                    ev.direction,
                    utc_hour=_dt.fromtimestamp(now_ms / 1000.0, tz=_tz.utc).hour,
                    macro_regime=compute_btc_macro_regime(),
                )
                alpha_shadow_mult = str(_alloc.get("multiplier", "1.0000"))
                alpha_shadow_verdict = str(_alloc.get("verdict", "NEUTRAL"))
            except Exception:
                pass

            pos = ActivePaperPosition(
                position_id=f"POS-{uuid.uuid4().hex[:8].upper()}",
                packet_id=pkt.packet_id,
                symbol=ev.symbol,
                direction=ev.direction,
                side=pkt.side,
                entry_price=str(ev.entry_price),
                stop_loss=str(ev.stop_loss),
                take_profit=str(ev.take_profit),
                quantity=str(quantity),
                notional_usd=str(notional),
                margin_used_usd=str(margin_used),
                leverage=self.cfg.max_leverage,
                horizon_hours=self.cfg.horizon_bars,
                opened_at_ms=now_ms,
                expires_at_ms=now_ms + self.cfg.horizon_bars * self._interval_seconds() * 1000,
                p_dir=str(ev.p_dir),
                p_tp_predicted=str(ev.first_passage.p_tp if ev.first_passage else ZERO),
                ev_net_predicted_pct=str(ev.first_passage.ev_net_pct if ev.first_passage else ZERO),
                model_ids=list(ev.model_ids),
                funding_rate_8h=str(ev.funding_rate_8h),
                last_mark_price=str(ev.entry_price),
                alpha_shadow_multiplier=alpha_shadow_mult,
                alpha_shadow_verdict=alpha_shadow_verdict,
            )
            self.active_positions[ev.symbol] = pos
            try:
                from src.quant.trade_signal_notifier import trade_signal_notifier
                trade_signal_notifier.notify_trade_signal_async(
                    bot_name=self.bot_source or "BOT-08",
                    symbol=pos.symbol,
                    side=pos.side,
                    entry_price=pos.entry_price,
                    take_profit=pos.take_profit,
                    stop_loss=pos.stop_loss,
                    probability=pos.p_dir,
                    rationale=f"[{source}] {self.bot_source or 'BOT-08'} EV={pos.ev_net_predicted_pct}% - Live trade opportunity",
                )
            except Exception:
                pass
            if self.experience_recorder is not None:
                try:
                    self.experience_recorder.capture_entry_state(
                        trade_key=pos.position_id,
                        bot_id=self.bot_source,
                        symbol=pos.symbol,
                        side=pos.side,
                        entry_ts_ms=pos.opened_at_ms,
                    )
                except Exception as rec_err:
                    logger.debug("Alpha experience entry capture skipped: %s", rec_err)
            emit_aws_executioner_intent(
                intent_id=pos.position_id,
                bot_id=bot_tag,
                symbol=pos.symbol,
                side=pos.side,
                entry_price=ev.entry_price,
                stop_loss=ev.stop_loss,
                take_profit=ev.take_profit,
                notional_usd=notional,
                leverage=self.cfg.max_leverage,
                strategy_tag=f"KRONOS_PURE_{str(getattr(self.cfg, 'timeframe', '1h')).upper()}",
                created_at_ms=now_ms,
            )
            self._record_event(
                "PAPER_ENTRY",
                f"[{source}] Opened {pos.direction} {pos.symbol} @ {pos.entry_price} | SL {pos.stop_loss} | TP {pos.take_profit} | Notional ${pos.notional_usd}",
                {"packet_id": pkt.packet_id, "p_dir": pos.p_dir, "ev_net_pct": pos.ev_net_predicted_pct},
            )
            self._save_state()
            return True, f"Opened {pos.direction} {pos.symbol} ({pos.position_id})", pos

    def _close_paper_position(self, symbol: str, exit_price: Decimal, exit_reason: str) -> Optional[ClosedPaperTrade]:
        with self._lock:
            pos = self.active_positions.pop(symbol, None)
            if pos is None:
                return None
            now_ms = int(time.time() * 1000)
            entry = d(pos.entry_price)
            qty = d(pos.quantity)
            notional = d(pos.notional_usd)
            hours_held = max(Decimal("0.1"), Decimal(str(max(1, (now_ms - pos.opened_at_ms) / 3600000.0))))

            gross_pct = (exit_price - entry) / entry if pos.direction == "LONG" else (entry - exit_price) / entry
            gross_pnl = (notional * gross_pct).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

            fund_rate = d(pos.funding_rate_8h)
            signed_fund = fund_rate * (hours_held / Decimal("8")) if pos.direction == "LONG" else (-fund_rate * (hours_held / Decimal("8")))
            fund_cost = max(ZERO, signed_fund)
            if exit_reason == "TP":
                cost_pct = (self.cfg.maker_fee_rate * Decimal("2")) + self.cfg.est_slippage_rate + fund_cost
            else:
                cost_pct = self.cfg.maker_fee_rate + self.cfg.taker_fee_rate + (self.cfg.est_slippage_rate * Decimal("2")) + fund_cost

            cost_usd = (notional * cost_pct).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            net_pnl = (gross_pnl - cost_usd).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            net_ret_pct = q_dec(gross_pct - cost_pct, Q6)

            # Equity already includes partial_tp_realized_usd from +1R partial TP trigger;
            # only add remaining runner net_pnl to equity, while ClosedPaperTrade records full trade PnL.
            self.equity_usd = max(Decimal("1.00"), (self.equity_usd + net_pnl).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
            if self.equity_usd > self.peak_equity_usd:
                self.peak_equity_usd = self.equity_usd
            self._roll_daily_drawdown_window()

            partial_realized = d(getattr(pos, "partial_tp_realized_usd", "0") or "0")
            total_net_pnl = (net_pnl + partial_realized).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            if pos.partial_tp_taken and notional > ZERO:
                orig_notional = notional * Decimal("2")
                total_net_ret_pct = q_dec(total_net_pnl / orig_notional, Q6)
            else:
                total_net_ret_pct = net_ret_pct

            closed = ClosedPaperTrade(
                position_id=pos.position_id,
                packet_id=pos.packet_id,
                symbol=pos.symbol,
                direction=pos.direction,
                entry_price=pos.entry_price,
                exit_price=str(exit_price),
                stop_loss=pos.stop_loss,
                take_profit=pos.take_profit,
                quantity=pos.quantity,
                notional_usd=pos.notional_usd,
                opened_at_ms=pos.opened_at_ms,
                closed_at_ms=now_ms,
                exit_reason=exit_reason,
                p_dir=pos.p_dir,
                p_tp_predicted=pos.p_tp_predicted,
                ev_net_predicted_pct=pos.ev_net_predicted_pct,
                gross_pnl_usd=str(gross_pnl),
                fees_and_funding_usd=str(cost_usd),
                net_pnl_usd=str(total_net_pnl),
                net_return_pct=str(total_net_ret_pct),
                equity_after_usd=str(self.equity_usd),
                alpha_shadow_multiplier=getattr(pos, "alpha_shadow_multiplier", "1.0000"),
                alpha_shadow_verdict=getattr(pos, "alpha_shadow_verdict", "UNAVAILABLE"),
            )
            self.closed_trades.append(closed)
            from src.quant.core_base_plumbing import release_fleet_lease
            release_fleet_lease("PAPER", pos.symbol, self.bot_source or "BOT-08")
            self._emit_to_unified_ledger(closed)
            if self.experience_recorder is not None:
                try:
                    from src.quant.alpha.schemas import TradeProvenance as _AlphaProv
                    fee_pct_est = (cost_usd / notional).quantize(Q6, rounding=ROUND_HALF_UP) if notional > ZERO else ZERO
                    self.experience_recorder.seal_closed_trade(
                        trade_key=pos.position_id,
                        bot_id=self.bot_source,
                        symbol=pos.symbol,
                        side=pos.side,
                        provenance=_AlphaProv.REALISTIC_PAPER,
                        strategy_archetype=f"KRONOS_PURE_{self.cfg.timeframe.upper()}",
                        entry_price=entry,
                        exit_price=exit_price,
                        stop_loss=d(pos.stop_loss),
                        take_profit=d(pos.take_profit),
                        notional_usd=notional,
                        expected_slippage_pct=self.cfg.est_slippage_rate,
                        realized_slippage_pct=self.cfg.est_slippage_rate if exit_reason == "TP" else self.cfg.est_slippage_rate * Decimal("2"),
                        fee_pct=fee_pct_est,
                        net_return_pct=total_net_ret_pct,
                        entry_ts_ms=pos.opened_at_ms,
                        exit_ts_ms=now_ms,
                    )
                except Exception as rec_err:
                    logger.debug("Alpha experience exit seal skipped: %s", rec_err)
            self._record_event(
                "PAPER_EXIT",
                f"Closed {pos.direction} {pos.symbol} [{exit_reason}] @ {exit_price} | Net PnL ${total_net_pnl:+} | Equity ${self.equity_usd}",
                {"position_id": pos.position_id, "exit_reason": exit_reason, "net_pnl_usd": str(total_net_pnl)},
            )
            self._save_state()
            return closed

    def _emit_to_unified_ledger(self, closed: ClosedPaperTrade) -> None:
        """Non-blocking bridge emitting closed paper trades to unified_trade_ledger.db for APHA."""
        try:
            from datetime import datetime, timezone
            from ledger.writer import UnifiedLedgerWriter

            if not hasattr(self, "_unified_ledger_writer") or self._unified_ledger_writer is None:
                self._unified_ledger_writer = UnifiedLedgerWriter(start_async_worker=True)

            ts_open = datetime.fromtimestamp(closed.opened_at_ms / 1000.0, tz=timezone.utc).isoformat()
            ts_close = datetime.fromtimestamp(closed.closed_at_ms / 1000.0, tz=timezone.utc).isoformat()
            tf_tag = str(getattr(self.cfg, "timeframe", "1h")).upper()
            self._unified_ledger_writer.enqueue_trade({
                "trade_id": closed.position_id,
                "timestamp_open": ts_open,
                "timestamp_close": ts_close,
                "bot_id": self.bot_source,
                "mode": "PAPER",
                "strategy_tag": f"KRONOS_PURE_{tf_tag}",
                "symbol": closed.symbol,
                "side": "LONG" if str(closed.direction).upper() in ("LONG", "BUY") else "SHORT",
                "entry_price": Decimal(str(closed.entry_price)),
                "exit_price": Decimal(str(closed.exit_price)),
                "position_size": Decimal(str(closed.quantity)),
                "fees_paid": Decimal(str(closed.fees_and_funding_usd)),
                "slippage_bps": Decimal("2.0"),
                "net_pnl": Decimal(str(closed.net_pnl_usd)),
                "net_pnl_pct": Decimal(str(closed.net_return_pct)),
                "exit_reason": closed.exit_reason,
                "market_regime_snapshot": {
                    "timeframe": tf_tag,
                    "exit_reason": closed.exit_reason,
                    "p_dir": closed.p_dir,
                    "p_tp_predicted": closed.p_tp_predicted,
                    "ev_net_predicted_pct": closed.ev_net_predicted_pct,
                    "regime": "UNKNOWN",
                    "realism_version": "v3_kronos_ai_paper",
                    "alpha_eval_epoch": "v2",
                    "alpha_shadow_multiplier": getattr(closed, "alpha_shadow_multiplier", "1.0000"),
                    "alpha_shadow_verdict": getattr(closed, "alpha_shadow_verdict", "UNAVAILABLE"),
                },
            })
        except Exception as exc:
            logger.debug("Unified ledger bridge emit skipped: %s", exc)

    def _manage_active_positions(self, candles_by_sym: Dict[str, pd.DataFrame]) -> None:
        now_ms = int(time.time() * 1000)
        for sym in list(self.active_positions.keys()):
            pos = self.active_positions.get(sym)
            df = candles_by_sym.get(sym)
            if pos is None or df is None or len(df) == 0:
                continue

            last_row = df.iloc[-1]
            mark = d(str(last_row["close"]))
            hi = d(str(last_row["high"]))
            lo = d(str(last_row["low"]))
            entry = d(pos.entry_price)
            sl = d(pos.stop_loss)
            tp = d(pos.take_profit)
            notional = d(pos.notional_usd)

            # Update mark & unrealized PnL
            upnl_pct = (mark - entry) / entry if pos.direction == "LONG" else (entry - mark) / entry
            pos.last_mark_price = str(mark)
            pos.unrealized_pnl_usd = str((notional * upnl_pct).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))

            # 1. SL / TP check (conservative SL-first)
            hit_sl = (lo <= sl) if pos.direction == "LONG" else (hi >= sl)
            hit_tp = (hi >= tp) if pos.direction == "LONG" else (lo <= tp)
            if hit_sl:
                self._close_paper_position(sym, sl, "BREAKEVEN_SL" if pos.breakeven_armed else "SL")
                continue
            if hit_tp:
                self._close_paper_position(sym, tp, "TP")
                continue

            # 2. Breakeven trail at +1.0R
            r_dist = abs(entry - sl)
            if not pos.breakeven_armed and r_dist > ZERO:
                be_trig = entry + r_dist * self.cfg.breakeven_trigger_r if pos.direction == "LONG" else entry - r_dist * self.cfg.breakeven_trigger_r
                if (pos.direction == "LONG" and hi >= be_trig) or (pos.direction == "SHORT" and lo <= be_trig):
                    be_sl = entry * (ONE + self.cfg.maker_fee_rate * Decimal("3")) if pos.direction == "LONG" else entry * (ONE - self.cfg.maker_fee_rate * Decimal("3"))
                    pos.stop_loss = str(be_sl.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))
                    pos.breakeven_armed = True
                    pos.last_alignment_note = "BREAKEVEN_ARMED"
                    self._record_event("BREAKEVEN_TRAIL", f"Armed breakeven SL on {sym} @ {pos.stop_loss}")

            # 3. Horizon Time-Stop
            if now_ms >= pos.expires_at_ms:
                self._close_paper_position(sym, mark, "HORIZON_TIMEOUT")
                continue

            # 4. Pure-Kronos Model-Flip Re-Inference Exit
            should_flip, opp_p, note = self.engine.check_model_flip(sym, pos.direction, df)
            pos.last_alignment_note = note
            if should_flip:
                self._close_paper_position(sym, mark, "MODEL_FLIP")

    # ------------------------------------------------------------------
    # Main Scan Cycle, Manual Ticket & Historical Replay
    # ------------------------------------------------------------------
    def run_cycle_now(self, allow_auto_entry: Optional[bool] = None) -> Dict[str, Any]:
        """Single-flight scan cycle across the watchlist (fetches closed bars, runs real Kronos)."""
        if not self._cycle_lock.acquire(blocking=False):
            return {"success": False, "error": "A Pure Kronos scan cycle is already running."}

        self._cycle_running = True
        t0 = time.perf_counter()
        try:
            # First-defense asset selection from Darwin (pinned for the entire 15m cycle so
            # Darwin's fast 1s WS board never churns symbols while Kronos AI is thinking!)
            darwin_res = self.resolve_darwin_watchlist()
            scan_symbols = list(darwin_res["selected_symbols"])
            with self._lock:
                self.pinned_watchlist = list(scan_symbols)
                self.pinned_watchlist_at_ms = int(time.time() * 1000)
            if darwin_res["source"] == "DARWIN_DYNAMIC":
                self._record_event(
                    "DARWIN_FIRST_DEFENSE",
                    f"Darwin selected {len(scan_symbols)} healthy assets ({', '.join(scan_symbols[:5])}{'...' if len(scan_symbols) > 5 else ''}); shielded {len(darwin_res['blocked_symbols'])} toxic/benched.",
                    {
                        "source": darwin_res["source"],
                        "selected": scan_symbols,
                        "blocked_count": len(darwin_res["blocked_symbols"]),
                    },
                )

            bars_needed = max(self.cfg.mini_context_bars, self.cfg.small_context_bars) + 8
            candles_by_sym: Dict[str, pd.DataFrame] = {}
            for sym in scan_symbols:
                try:
                    df = self.feed.fetch_closed_klines(sym, interval=self.cfg.timeframe, total_bars=bars_needed, save_cache=True)
                    candles_by_sym[sym] = df
                except Exception as err:
                    cached = self.feed.load_cached_klines(sym, interval=self.cfg.timeframe)
                    if cached is not None and len(cached) >= 64:
                        candles_by_sym[sym] = cached
                    else:
                        logger.warning("Failed to fetch closed klines for %s: %s", sym, err)

            hygiene_map = {}
            try:
                hygiene_map = self.feed.fetch_hygiene_snapshot(candles_by_sym.keys(), self.cfg)
            except Exception as err:
                logger.warning("Hygiene snapshot notice: %s", err)

            # Manage existing paper positions first (SL/TP/BE/Horizon/Flip)
            if self.active_positions:
                self._manage_active_positions(candles_by_sym)

            news_verdict = self.news_specialist.evaluate_blackout()
            ranked = self.engine.evaluate_watchlist(
                candles_by_symbol=candles_by_sym,
                hygiene_by_symbol=hygiene_map,
                is_news_blackout=news_verdict.is_blackout,
                news_reason=news_verdict.reason,
            )

            elapsed_ms = int((time.perf_counter() - t0) * 1000)
            with self._lock:
                self.latest_candles = candles_by_sym
                self.latest_evaluations = {ev.symbol: ev for ev in ranked}
                self.latest_ranked_symbols = [ev.symbol for ev in ranked]
                self.last_cycle_at_ms = int(time.time() * 1000)
                self.last_cycle_ms = elapsed_ms
                self.last_cycle_error = ""

            qualified_list = [ev for ev in ranked if ev.qualified]
            for q_ev in qualified_list:
                self._pin_qualified_evaluation(q_ev)
            if qualified_list:
                top = qualified_list[0]
                self.latest_packet = KronosSignalPacket.from_evaluation(top, horizon_hours=self.cfg.horizon_bars)
                self._record_event(
                    "CYCLE_QUALIFIED",
                    f"Cycle ({elapsed_ms}ms): #1 {top.symbol} {top.direction} | P(dir)={top.p_dir} | EV={top.first_passage.ev_net_pct*Decimal('100'):+.2f}% | R:R={top.rr_ratio}:1",
                    {"symbol": top.symbol, "direction": top.direction, "packet_id": self.latest_packet.packet_id},
                )
                do_auto = self.auto_trade if allow_auto_entry is None else allow_auto_entry
                if do_auto:
                    self._open_paper_position(top, source="AUTO")
            else:
                top_note = f"{ranked[0].symbol}: {ranked[0].veto_reason}" if ranked else "NO_DATA"
                self._record_event("CYCLE_FLAT", f"Cycle ({elapsed_ms}ms): 0/{len(ranked)} qualified — FLAT ({top_note})")

            self._save_state()
            return {"success": True, "state": self.get_state_snapshot()}
        except Exception as err:
            self.last_cycle_error = str(err)
            self._record_event("CYCLE_ERROR", f"Cycle failed: {err}")
            return {"success": False, "error": str(err)}
        finally:
            self._cycle_running = False
            self._cycle_lock.release()

    def refresh_symbol_forecast(self, symbol: str) -> Dict[str, Any]:
        """Fast on-demand single-symbol Kronos AI forecast (~8-15s) using shared klines cache."""
        sym = symbol.upper().strip()
        if not self.registry.status().get("any_loaded"):
            return {"success": False, "error": "No Kronos model loaded. Load Kronos-mini or Kronos-small first."}
        if not self._cycle_lock.acquire(blocking=False):
            return {"success": False, "error": "A Pure Kronos forecast cycle is already running."}

        self._cycle_running = True
        t0 = time.perf_counter()
        try:
            bars_needed = max(self.cfg.mini_context_bars, self.cfg.small_context_bars) + 8
            df = self.feed.fetch_closed_klines(sym, interval=self.cfg.timeframe, total_bars=bars_needed, save_cache=True)
            hygiene_map = {}
            try:
                hygiene_map = self.feed.fetch_hygiene_snapshot([sym], self.cfg)
            except Exception as err:
                logger.debug("Single-symbol hygiene notice for %s: %s", sym, err)

            news_verdict = self.news_specialist.evaluate_blackout()
            ranked = self.engine.evaluate_watchlist(
                candles_by_symbol={sym: df},
                hygiene_by_symbol=hygiene_map,
                is_news_blackout=news_verdict.is_blackout,
                news_reason=news_verdict.reason,
            )
            elapsed_ms = int((time.perf_counter() - t0) * 1000)
            with self._lock:
                self.latest_candles[sym] = df
                for ev in ranked:
                    self.latest_evaluations[ev.symbol] = ev
                    if ev.symbol not in self.latest_ranked_symbols:
                        self.latest_ranked_symbols.insert(0, ev.symbol)
            if ranked:
                ev0 = ranked[0]
                if ev0.qualified:
                    self._pin_qualified_evaluation(ev0)
                    self._save_state()
                self._record_event(
                    "SYMBOL_FORECAST",
                    f"Fast forecast {sym} ({elapsed_ms}ms): {ev0.direction} | P(dir)={ev0.p_dir} | {ev0.veto_reason}",
                    {"symbol": sym, "direction": ev0.direction, "latency_ms": elapsed_ms},
                )
            return {
                "success": True,
                "symbol": sym,
                "elapsed_ms": elapsed_ms,
                "detail": self.get_symbol_detail(sym),
                "state": self.get_state_snapshot(),
            }
        except Exception as err:
            return {"success": False, "error": f"Single-symbol forecast failed for {sym}: {err}"}
        finally:
            self._cycle_running = False
            self._cycle_lock.release()

    def execute_manual_paper_order(self, symbol: str) -> Dict[str, Any]:
        sym = symbol.upper().strip()
        ev = self.latest_evaluations.get(sym)
        if ev is None:
            return {"success": False, "error": f"No live Kronos evaluation for {sym}. Run a scan cycle first."}
        ok, msg, pos = self._open_paper_position(ev, source="MANUAL_PAPER")
        if not ok:
            return {"success": False, "error": msg}
        return {"success": True, "message": msg, "position": asdict(pos), "state": self.get_state_snapshot()}

    def flatten_all_paper(self) -> Dict[str, Any]:
        closed_list = []
        for sym in list(self.active_positions.keys()):
            pos = self.active_positions[sym]
            df = self.latest_candles.get(sym)
            mark = d(str(df["close"].iloc[-1])) if df is not None and len(df) > 0 else d(pos.last_mark_price or pos.entry_price)
            tr = self._close_paper_position(sym, mark, "MANUAL_FLATTEN")
            if tr:
                closed_list.append(asdict(tr))
        return {"success": True, "closed_count": len(closed_list), "closed": closed_list, "state": self.get_state_snapshot()}

    def run_historical_replay(self, symbol: str, start_date_iso: str) -> Dict[str, Any]:
        """Causal historical replay: slice strictly BEFORE start_date, generate real cone, compare with actuals."""
        sym = symbol.upper().strip()
        key = "kronos-small" if self.registry.is_loaded("kronos-small") else ("kronos-mini" if self.registry.is_loaded("kronos-mini") else None)
        if key is None:
            return {"success": False, "error": "No Kronos model loaded. Load Kronos-mini or Kronos-small first."}

        df = self.latest_candles.get(sym) or self.feed.load_cached_klines(sym, self.cfg.timeframe)
        if df is None or len(df) < 200:
            df = self.feed.fetch_closed_klines(sym, interval=self.cfg.timeframe, total_bars=1000, save_cache=True)

        ts_col = pd.to_datetime(df["timestamps"])
        target_dt = pd.to_datetime(start_date_iso)
        idx_matches = df.index[ts_col <= target_dt].tolist()
        if not idx_matches:
            return {"success": False, "error": f"No historical candles at or before {start_date_iso}"}
        decision_idx = idx_matches[-1]
        ctx = self.cfg.small_context_bars if key != "kronos-mini" else self.cfg.mini_context_bars
        if decision_idx < 64:
            return {"success": False, "error": "Insufficient prior history before selected replay date."}

        hist_df = df.iloc[max(0, decision_idx - ctx + 1) : decision_idx + 1].copy()
        actual_df = df.iloc[decision_idx + 1 : decision_idx + 1 + self.cfg.horizon_bars].copy()
        predictor = self.registry.get_predictor(key)
        x_ts = pd.to_datetime(hist_df["timestamps"])
        step = (x_ts.iloc[-1] - x_ts.iloc[-2]) if len(x_ts) >= 2 else pd.Timedelta(hours=1)
        y_ts = pd.Series(pd.date_range(start=x_ts.iloc[-1] + step, periods=self.cfg.horizon_bars, freq=step))

        t0 = time.perf_counter()
        paths = predictor.predict_samples(
            hist_df, x_ts, y_ts,
            pred_len=self.cfg.horizon_bars,
            T=self.cfg.temperature,
            top_p=self.cfg.top_p,
            sample_count=self.cfg.stage_a_samples,
            verbose=False,
        )
        lat_ms = int((time.perf_counter() - t0) * 1000)
        spot = d(str(hist_df["close"].iloc[-1]))
        ev = evaluate_paths_to_signal(
            symbol=sym,
            spot_price=spot,
            sample_paths=paths,
            future_timestamps=y_ts,
            cfg=self.cfg,
            model_ids=(key,),
            latency_ms=lat_ms,
        )

        # Build actual comparison rows
        actual_bars = [
            {
                "time": int(pd.to_datetime(r["timestamps"]).timestamp()),
                "timestamp": str(r["timestamps"]),
                "open": float(r["open"]),
                "high": float(r["high"]),
                "low": float(r["low"]),
                "close": float(r["close"]),
                "volume": float(r["volume"]),
            }
            for _, r in actual_df.iterrows()
        ]
        # Check whether realized actuals stayed inside p10-p90 and hit TP/SL
        inside_cone = 0
        for i, row in enumerate(actual_bars):
            if i < len(ev.cone):
                c = d(row["close"])
                if ev.cone[i].p10 <= c <= ev.cone[i].p90:
                    inside_cone += 1

        # Strictly causal visual-only 24h Session POC (zero lookahead — computed strictly from hist_df)
        replay_poc = self._compute_independent_poc(
            symbol=sym,
            df=hist_df,
            spot_price=spot,
            ev=ev,
            window_label="24H (1H)",
            lookback_bars=24,
        )

        return {
            "success": True,
            "symbol": sym,
            "decision_timestamp": str(hist_df["timestamps"].iloc[-1]),
            "evaluation": ev.to_detail_dict(),
            "independent_poc": replay_poc,
            "historical_candles": [
                {
                    "time": int(pd.to_datetime(r["timestamps"]).timestamp()),
                    "open": float(r["open"]),
                    "high": float(r["high"]),
                    "low": float(r["low"]),
                    "close": float(r["close"]),
                    "volume": float(r["volume"]),
                }
                for _, r in hist_df.iloc[-120:].iterrows()
            ],
            "actual_candles": actual_bars,
            "actual_inside_p10_p90_count": inside_cone,
            "actual_total_bars": len(actual_bars),
        }

    # ------------------------------------------------------------------
    # Independent Visual-Only Volume Profile POC (Zero Gate Coupling)
    # ------------------------------------------------------------------
    def _compute_independent_poc(
        self,
        symbol: str,
        df: Optional[pd.DataFrame],
        spot_price: Optional[Decimal],
        ev: Optional[KronosAssetEvaluation] = None,
        window_label: str = "24H (1H)",
        lookback_bars: int = 24,
    ) -> Optional[Dict[str, Any]]:
        """
        Compute a pure-Decimal Fixed-Range Volume Profile POC strictly for visual
        comparison against Kronos AI's forecast cone. Never feeds into signals or gates.
        """
        if df is None or len(df) == 0:
            return None
        try:
            tail = df.iloc[-max(1, int(lookback_bars)):]
            vp_candles = [
                {
                    "high": d(r["high"]),
                    "low": d(r["low"]),
                    "close": d(r["close"]),
                    "volume": d(r["volume"]),
                }
                for _, r in tail.iterrows()
            ]
            snap = VolumeProfileEngine(
                row_size=60,
                value_area_pct=Decimal("0.70"),
            ).build_profile(
                symbol=symbol,
                session_date_utc=window_label,
                candles=vp_candles,
            )
            if snap is None or snap.poc <= ZERO:
                return None

            ref_spot = (
                spot_price
                if (spot_price is not None and spot_price > ZERO)
                else d(tail["close"].iloc[-1])
            )
            spot_vs_poc_pct = q_dec(((ref_spot - snap.poc) / snap.poc) * Decimal("100"), Decimal("0.01"))
            p50_end = ev.cone[-1].p50 if (ev is not None and ev.cone) else None

            if p50_end is not None:
                fc_vs_poc_pct = q_dec(((p50_end - snap.poc) / snap.poc) * Decimal("100"), Decimal("0.01"))
                if ref_spot < snap.poc and p50_end > snap.poc:
                    relation = "CROSSING ABOVE POC"
                elif ref_spot > snap.poc and p50_end < snap.poc:
                    relation = "CROSSING BELOW POC"
                elif abs(spot_vs_poc_pct) <= Decimal("0.20"):
                    if p50_end > snap.poc:
                        relation = "LAUNCHING ABOVE POC"
                    elif p50_end < snap.poc:
                        relation = "REJECTING BELOW POC"
                    else:
                        relation = "PINNED AT POC"
                elif ref_spot < snap.poc:
                    relation = "TOWARD POC (MAGNET)" if p50_end > ref_spot else "AWAY BELOW POC"
                else:
                    relation = "TOWARD POC (MAGNET)" if p50_end < ref_spot else "AWAY ABOVE POC"
            else:
                fc_vs_poc_pct = None
                if abs(spot_vs_poc_pct) <= Decimal("0.20"):
                    relation = "SPOT AT POC"
                elif ref_spot > snap.poc:
                    relation = "SPOT ABOVE POC"
                else:
                    relation = "SPOT BELOW POC"

            return {
                "poc": str(snap.poc),
                "vah": str(snap.vah),
                "val": str(snap.val),
                "window_label": window_label,
                "bars_used": len(vp_candles),
                "spot_price": str(ref_spot),
                "spot_vs_poc_pct": str(spot_vs_poc_pct),
                "forecast_p50_end": str(p50_end) if p50_end is not None else None,
                "forecast_vs_poc_pct": str(fc_vs_poc_pct) if fc_vs_poc_pct is not None else None,
                "relation": relation,
                "visual_only": True,
            }
        except Exception as err:
            logger.debug("Independent POC calculation notice for %s: %s", symbol, err)
            return None

    # ------------------------------------------------------------------
    # Dashboard API Payloads (/api/kronos-bot/state & /symbol/<sym>)
    # ------------------------------------------------------------------
    def _compute_calibration_metrics(self) -> Dict[str, Any]:
        trades = self.closed_trades
        n = len(trades)
        unrealized = sum(
            (d(p.unrealized_pnl_usd or "0") for p in self.active_positions.values()),
            ZERO,
        ).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        total_pnl = ((self.equity_usd - self.initial_equity) + unrealized).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )
        return_pct = (
            q_dec((total_pnl / self.initial_equity) * Decimal("100"), Decimal("0.01"))
            if self.initial_equity > ZERO
            else Decimal("0.00")
        )
        if n == 0:
            return {
                "trades_count": 0,
                "wins": 0,
                "losses": 0,
                "breakevens": 0,
                "win_rate_pct": "0.00",
                "profit_factor": "0.00",
                "gross_profit_usd": "0.00",
                "gross_loss_usd": "0.00",
                "avg_win_usd": "0.00",
                "avg_loss_usd": "0.00",
                "best_trade_usd": "0.00",
                "worst_trade_usd": "0.00",
                "current_streak": "--",
                "net_pnl_usd": "0.00",
                "unrealized_pnl_usd": str(unrealized),
                "total_pnl_usd": str(total_pnl),
                "return_pct": str(return_pct),
                "brier_score": None,
                "avg_pred_p_tp": "0.000",
                "realized_tp_rate": "0.000",
            }
        pnls = [d(t.net_pnl_usd) for t in trades]
        wins = [p for p in pnls if p > ZERO]
        losses = [p for p in pnls if p < ZERO]
        breakevens = [p for p in pnls if p == ZERO]
        gp = sum(wins, ZERO).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        gl = abs(sum(losses, ZERO)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        net = sum(pnls, ZERO).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        avg_win = (gp / Decimal(len(wins))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) if wins else Decimal("0.00")
        avg_loss = (-gl / Decimal(len(losses))).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP) if losses else Decimal("0.00")
        best_trade = max(pnls).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        worst_trade = min(pnls).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        wr = q_dec((Decimal(len(wins)) / Decimal(n)) * Decimal("100"), Decimal("0.01"))
        pf = q_dec(gp / gl, Decimal("0.01")) if gl > ZERO else (Decimal("99.99") if gp > ZERO else ZERO)

        last_pnl = pnls[-1]
        if last_pnl > ZERO:
            cnt = 0
            for p in reversed(pnls):
                if p > ZERO:
                    cnt += 1
                else:
                    break
            streak = f"W{cnt}"
        elif last_pnl < ZERO:
            cnt = 0
            for p in reversed(pnls):
                if p < ZERO:
                    cnt += 1
                else:
                    break
            streak = f"L{cnt}"
        else:
            streak = "BE"

        brier_terms = []
        tp_hits = 0
        pred_sum = 0.0
        for t in trades:
            p = float(d(t.p_tp_predicted))
            y = 1.0 if t.exit_reason == "TP" else 0.0
            tp_hits += int(y)
            pred_sum += p
            brier_terms.append((p - y) ** 2)

        return {
            "trades_count": n,
            "wins": len(wins),
            "losses": len(losses),
            "breakevens": len(breakevens),
            "win_rate_pct": str(wr),
            "profit_factor": str(pf),
            "gross_profit_usd": str(gp),
            "gross_loss_usd": str(gl),
            "avg_win_usd": str(avg_win),
            "avg_loss_usd": str(avg_loss),
            "best_trade_usd": str(best_trade),
            "worst_trade_usd": str(worst_trade),
            "current_streak": streak,
            "net_pnl_usd": str(net),
            "unrealized_pnl_usd": str(unrealized),
            "total_pnl_usd": str(total_pnl),
            "return_pct": str(return_pct),
            "brier_score": round(sum(brier_terms) / n, 4),
            "avg_pred_p_tp": f"{pred_sum / n:.3f}",
            "realized_tp_rate": f"{tp_hits / n:.3f}",
        }

    def get_state_snapshot(self) -> Dict[str, Any]:
        now_ms = int(time.time() * 1000)
        # Next 1h close AND next 15m auto-refresh countdown (real UTC clock math)
        interval_sec = self._interval_seconds()
        sec_into_bar = int(time.time()) % interval_sec
        next_close_sec = interval_sec - sec_into_bar
        refresh_sec = self._forecast_refresh_seconds()
        next_refresh_sec = refresh_sec - (int(time.time()) % refresh_sec)

        model_status = self.registry.status()
        if not model_status["any_loaded"]:
            bot_state = "UNLOADED_FLAT"
        elif self.daily_halted:
            bot_state = "DAILY_HALTED"
        elif self.auto_trade:
            bot_state = "ACTIVE_LIVE" if self.instance_tag == "AWS" else "ACTIVE_PAPER"
        else:
            bot_state = "READY_STANDBY"

        # Read Darwin's live regime badges WITHOUT churning the watchlist every 5s poll!
        # The watchlist is pinned per scan cycle so Darwin's fast 1s WS board never
        # swaps out symbols while Kronos AI is still thinking or displaying fresh cones.
        darwin_res = self.resolve_darwin_watchlist()
        darwin_meta = darwin_res["darwin_meta_by_symbol"]
        active_pins = self._prune_qualified_pins(now_ms=now_ms)

        watchlist_rows = []
        if self.pinned_watchlist_at_ms > 0 and self.pinned_watchlist:
            # Keep the exact pinned cycle watchlist (ranked order if already evaluated)
            pinned_set = set(self.pinned_watchlist) | set(active_pins.keys())
            ordered: List[str] = []
            seen_wl: set = set()
            for sym in self.latest_ranked_symbols:
                if sym in pinned_set and sym not in seen_wl:
                    ordered.append(sym)
                    seen_wl.add(sym)
            for sym in list(active_pins.keys()) + list(self.pinned_watchlist):
                if sym not in seen_wl:
                    ordered.append(sym)
                    seen_wl.add(sym)
        elif darwin_res["source"] == "DARWIN_DYNAMIC":
            ordered = list(darwin_res["selected_symbols"])
        else:
            ordered = self.latest_ranked_symbols or darwin_res["selected_symbols"] or list(self.cfg.watchlist)

        # Guarantee all 13h #QUALIFIED tracking pins remain on the watchlist
        for pin_sym in active_pins.keys():
            if pin_sym not in ordered:
                ordered.append(pin_sym)

        for sym in ordered:
            ev = self.latest_evaluations.get(sym)
            if ev is not None:
                row = ev.to_summary_dict(now_ms=now_ms)
            else:
                row = {
                    "symbol": sym,
                    "provenance": "UNLOADED" if not model_status["any_loaded"] else "IDLE",
                    "model_ids": [],
                    "spot_price": "0",
                    "direction": "FLAT",
                    "p_up": "0",
                    "p_down": "0",
                    "p_dir": "0",
                    "p_tp": "0",
                    "p_sl": "0",
                    "ev_net_pct": "0",
                    "rr_ratio": "0",
                    "median_drift_pct": "0",
                    "dispersion_ratio": "0",
                    "qualified": False,
                    "veto_reason": "AWAITING_CYCLE",
                    "rank_score": "0",
                    "age_sec": 0,
                    "stale": True,
                    "latency_ms": 0,
                }
            row["in_position"] = sym in self.active_positions
            row["darwin_regime"] = darwin_meta.get(sym)
            pin = active_pins.get(sym)
            if pin is not None:
                rem_sec = max(0, (int(pin["expires_at_ms"]) - now_ms) // 1000)
                row["qualified_pin"] = {
                    "pinned_at_ms": pin["pinned_at_ms"],
                    "expires_at_ms": pin["expires_at_ms"],
                    "remaining_sec": rem_sec,
                    "direction": pin["direction"],
                    "spot_price": pin["spot_price"],
                }
            else:
                row["qualified_pin"] = None
            watchlist_rows.append(row)

        dd_pct = ZERO
        if self.peak_equity_usd > ZERO:
            dd_pct = q_dec(((self.peak_equity_usd - self.equity_usd) / self.peak_equity_usd) * Decimal("100"), Decimal("0.01"))

        return {
            "bot_state": bot_state,
            "instance_tag": self.instance_tag,
            "execution_mode": "AWS_LIVE" if self.instance_tag == "AWS" else "PC_PAPER",
            "auto_trade": self.auto_trade,
            "cycle_running": self._cycle_running,
            "warmup_in_progress": self._warmup_in_progress,
            "last_cycle_at_ms": self.last_cycle_at_ms,
            "last_cycle_ms": self.last_cycle_ms,
            "last_cycle_error": self.last_cycle_error,
            "next_candle_close_sec": next_close_sec,
            "next_forecast_refresh_sec": next_refresh_sec,
            "forecast_refresh_sec": refresh_sec,
            "server_utc_ms": now_ms,
            "model_status": model_status,
            "darwin_defense": {
                "enabled": self.cfg.use_darwin_selection,
                "block_toxic_chop": self.cfg.darwin_block_toxic_chop,
                "source": darwin_res["source"],
                "selected_count": len(darwin_res["selected_symbols"]),
                "selected_symbols": list(darwin_res["selected_symbols"]),
                "blocked_count": len(darwin_res["blocked_symbols"]),
                "blocked_symbols": darwin_res["blocked_symbols"][:12],
            },
            "config": {
                "watchlist": list(darwin_res["selected_symbols"]),
                "timeframe": self.cfg.timeframe,
                "model_mode": self.cfg.model_mode,
                "horizon_bars": self.cfg.horizon_bars,
                "stage_a_samples": self.cfg.stage_a_samples,
                "stage_b_samples": self.cfg.stage_b_samples,
                "temperature": self.cfg.temperature,
                "top_p": self.cfg.top_p,
                "min_consensus": str(self.cfg.min_consensus),
                "min_net_ev_pct": str(self.cfg.min_net_ev_pct),
                "min_rr_ratio": str(self.cfg.min_rr_ratio),
                "max_concurrent_slots": self.cfg.max_concurrent_slots,
                "signal_ttl_sec": self.cfg.signal_ttl_sec,
                "use_darwin_selection": self.cfg.use_darwin_selection,
                "darwin_block_toxic_chop": self.cfg.darwin_block_toxic_chop,
            },
            "account": {
                "initial_equity_usd": str(self.initial_equity),
                "equity_usd": str(self.equity_usd),
                "peak_equity_usd": str(self.peak_equity_usd),
                "drawdown_pct": str(dd_pct),
                "daily_halted": self.daily_halted,
                "open_slots": len(self.active_positions),
                "max_slots": self.cfg.max_concurrent_slots,
            },
            "watchlist": watchlist_rows,
            "active_positions": [asdict(p) for p in self.active_positions.values()],
            "closed_trades": [asdict(t) for t in self.closed_trades[-100:][::-1]],
            "calibration": (cal := self._compute_calibration_metrics()),
            "scoreboard": cal,
            "latest_packet": self.latest_packet.to_dict() if self.latest_packet else None,
            "audit_log": self.audit_events[:60],
        }

    def get_symbol_detail(self, symbol: str, chart_tf: Optional[str] = None) -> Dict[str, Any]:
        sym = symbol.upper().strip()
        tf = str(chart_tf or self.cfg.timeframe).strip().lower()
        if tf not in ("1m", "5m", "15m", "1h", "4h"):
            tf = self.cfg.timeframe
        now_ms = int(time.time() * 1000)
        ev = self.latest_evaluations.get(sym)
        forming_candle: Optional[Dict[str, Any]] = None
        data_source = "SHARED_CACHE_HIT"
        df: Optional[pd.DataFrame] = None

        # Always fetch live true Binance data via shared cross-bot cache (zero redundant REST calls
        # when another bot already fetched this symbol within TTL). For 1m charts, 60s TTL +
        # browser @kline_1m WebSocket keeps Binance REST API strain at ZERO.
        cache_ttl = 60 if tf == "1m" else 15
        try:
            df, forming_candle, data_source = self.feed.fetch_live_klines_for_chart(
                sym,
                interval=tf,
                total_bars=240 if tf == "1m" else 140,
                ttl_seconds=cache_ttl,
                save_cache=(tf == self.cfg.timeframe),
            )
            if tf == self.cfg.timeframe:
                self.latest_candles[sym] = df
        except Exception as err:
            logger.debug("Live shared chart fetch fallback for %s (%s): %s", sym, tf, err)
            df = self.latest_candles.get(sym) if tf == self.cfg.timeframe else None
            if df is None:
                df = self.feed.load_cached_klines(sym, interval=tf)
            if df is None:
                return {
                    "success": False,
                    "symbol": sym,
                    "timeframe": tf,
                    "error": f"Unable to load live Binance Futures candles for {sym} ({tf}): {err}",
                    "candles": [],
                    "evaluation": ev.to_detail_dict(now_ms=now_ms) if ev else None,
                }
            data_source = "DISK_FALLBACK"

        tail = df.iloc[-140:]
        candles = [
            {
                "time": int(pd.to_datetime(r["timestamps"]).timestamp()),
                "open": float(r["open"]),
                "high": float(r["high"]),
                "low": float(r["low"]),
                "close": float(r["close"]),
                "volume": float(r["volume"]),
            }
            for _, r in tail.iterrows()
        ]
        last_bar_iso = str(tail["timestamps"].iloc[-1]) if len(tail) > 0 else ""

        # Live mark price (Darwin 0-weight WS first -> shared premiumIndex -> forming candle close)
        live_mark_dec = self.feed.get_live_mark_price(sym)
        if live_mark_dec is None and forming_candle and forming_candle.get("close"):
            live_mark_dec = d(forming_candle["close"])
        elif live_mark_dec is None and candles:
            live_mark_dec = d(candles[-1]["close"])

        # Attach live Darwin condition badge for this symbol
        darwin_meta = self.latest_darwin_meta.get(sym)
        if darwin_meta is None:
            darwin_meta = self.resolve_darwin_watchlist()["darwin_meta_by_symbol"].get(sym)

        # Auto-adaptive independent visual-only Volume Profile POC (zero extra REST calls):
        # 1h -> 24h Session POC (24 bars), 15m -> 12h Tactical POC (48 bars), 1m -> 4h Micro POC (240 bars)
        if tf == "1h":
            poc_lookback = 24
            poc_label = "24H (1H)"
        elif tf == "15m":
            poc_lookback = 48
            poc_label = "12H (15M)"
        elif tf == "1m":
            poc_lookback = 240
            poc_label = "4H (1M)"
        else:
            poc_lookback = 48
            poc_label = f"{min(48, len(df))}x{tf.upper()}"

        independent_poc = self._compute_independent_poc(
            symbol=sym,
            df=df,
            spot_price=live_mark_dec,
            ev=ev,
            window_label=poc_label,
            lookback_bars=poc_lookback,
        )

        active_pins = self._prune_qualified_pins(now_ms=now_ms)
        pin_raw = active_pins.get(sym)
        qualified_pin_out = None
        if pin_raw is not None:
            qualified_pin_out = {
                **pin_raw,
                "remaining_sec": max(0, (int(pin_raw["expires_at_ms"]) - now_ms) // 1000),
            }

        return {
            "success": True,
            "symbol": sym,
            "timeframe": tf,
            "model_timeframe": self.cfg.timeframe,
            "last_closed_bar_utc": last_bar_iso,
            "data_source": data_source,
            "live_mark_price": str(live_mark_dec) if live_mark_dec is not None else None,
            "forming_candle": forming_candle,
            "darwin_regime": darwin_meta,
            "independent_poc": independent_poc,
            "qualified_pin": qualified_pin_out,
            "candles": candles,
            "evaluation": ev.to_detail_dict(now_ms=now_ms) if ev else None,
            "active_position": asdict(self.active_positions[sym]) if sym in self.active_positions else None,
        }
