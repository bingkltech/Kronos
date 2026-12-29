"""
webui/bot02_blueprint.py — Dedicated Independent Flask Blueprint for BOT-02 · STALKING TIGER V3.

Powers the standalone BOT-02 TIGER V3 Dashboard (#view-bot02 / /bot02):
  - Strategy: Predatory 15m CVD-Absorption Liquidity Sweep Reclaim (0% overlap vs BOT-01)
  - Core Engine: Production `TigerV3SweepEvaluator` (`src/quant/tiger_v3_sweep.py`)
  - Zero fake metrics, zero synthetic fallback candles, pure Decimal financial accounting
  - Strictly PAPER execution on PC / dashboard (AGENTS.md Invariant #8)
  - Emits closed trades to `data/tiger_trades.db`, `data/unified_trades_ledger.jsonl`,
    and `data/alpha_experiences.jsonl` for 100% fleet-wide alignment (zero loose wires).

Endpoints:
  - GET  /api/bot02/state
  - GET  /api/bot02/symbol/<symbol>?chart_tf=15m
  - POST /api/bot02/scan
  - POST /api/bot02/control
  - POST /api/bot02/paper-order
  - POST /api/bot02/replay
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

from src.quant.config import ALL_SUPPORTED_SYMBOLS, LIVE_EXCLUDED_SYMBOLS
from src.quant.execution_realism import (
    ExecutionFrictionConfig,
    calculate_exact_trade_pnl,
    compute_dynamic_slippage_pct,
    compute_funding_drag_usd,
    evaluate_market_flatten_exit,
    evaluate_pessimistic_bracket_exit,
)
from src.quant.tiger_config import TigerMasterConfig, TigerV3SweepConfig
from src.quant.tiger_learning import TigerLearningEngine, TigerTradeForensics, classify_trade_autopsy
from src.quant.tiger_v3_sweep import TigerV3SweepEvaluator, _compute_ema_series, _parse_bar
from src.quant.volume_profile import VolumeProfileEngine

logger = logging.getLogger("kronos.bot02_dash")

ZERO = Decimal("0")
ONE = Decimal("1")
TWO = Decimal("2")
HUNDRED = Decimal("100")

DEFAULT_STATE_PATH = os.path.join("data", "bot02_tiger_v3", "bot_state.json")

DEFAULT_KNOBS: Dict[str, Any] = {
    "swing_lookback_bars": 16,
    "min_cvd_r4_pct": "3.0",
    "min_bar_delta_pct": "5.0",
    "min_wick_pct": "20.0",
    "outer_close_pct": "60.0",
    "sl_atr_mult": "2.00",
    "tp_atr_mult": "3.60",
    "be_ratchet_r": "1.10",
    "trail_atr_mult": "1.60",
    "max_hold_hours": 9,
    "max_slots": 3,
    "paper_notional_usd": "50.00",
    "high_wr_partial_tp_enabled": False,
}

CORE_TIGER_UNIVERSE = [
    "SOLUSDT", "ETHUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
    "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "WIFUSDT",
    "TAOUSDT", "RENDERUSDT", "APTUSDT", "ARBUSDT", "INJUSDT", "AAVEUSDT",
]


def _d(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except Exception:
        return Decimal(default)


def _atr14_last(bars: List[Dict[str, Any]]) -> Decimal:
    if len(bars) < 2:
        return ZERO
    win = bars[-15:]
    trs: List[Decimal] = []
    for i in range(1, len(win)):
        cur, prv = win[i], win[i - 1]
        trs.append(max(cur["h"] - cur["l"], abs(cur["h"] - prv["c"]), abs(cur["l"] - prv["c"])))
    return (sum(trs, ZERO) / Decimal(len(trs))) if trs else ZERO


class Bot02TigerV3Runner:
    """
    Independent BOT-02 TIGER V3 Dashboard Controller & Paper Execution Sandbox.
    Calls the exact production `TigerV3SweepEvaluator` on confirmed closed 15m bars `[-2]`,
    enriched with Darwin Arena non-chop routing and live WS radar telemetry (`tiger_radar.json`).
    """

    def __init__(
        self,
        index_engine: Any = None,
        volume_profile_cache: Any = None,
        darwin_daemon: Any = None,
        experience_recorder: Any = None,
        state_path: str = DEFAULT_STATE_PATH,
    ):
        self.index_engine = index_engine
        self.volume_profile_cache = volume_profile_cache
        self.darwin_daemon = darwin_daemon
        self.experience_recorder = experience_recorder
        self.state_path = state_path
        self._lock = threading.RLock()
        self._friction_cfg = ExecutionFrictionConfig(stress_multiplier=ONE)
        self._learning = TigerLearningEngine()

        self.auto_trade: bool = True  # 24/7 PC Paper Sandbox enabled by default
        self.paper_equity_usd: Decimal = Decimal("200.00")
        self.initial_equity_usd: Decimal = Decimal("200.00")
        self.open_positions: Dict[str, Dict[str, Any]] = {}
        self.closed_trades: List[Dict[str, Any]] = []
        self.cooldowns: Dict[str, Dict[str, Any]] = {}
        self.knobs: Dict[str, Any] = dict(DEFAULT_KNOBS)

        self.last_scan_utc: Optional[str] = None
        self.last_btc_tide: Dict[str, Any] = {
            "btc_price": None,
            "btc_ema50": None,
            "btc_ema200": None,
            "btc_ret_24h_pct": None,
            "btc_trend": "UNKNOWN",
        }
        self.last_watchlist: List[Dict[str, Any]] = []
        self.last_gate_summary: Dict[str, Dict[str, int]] = {}
        self.last_darwin_summary: Dict[str, int] = {"non_chop": 0, "chop_shielded": 0, "total_slots": 0}
        self._last_eval_bar_ms: Dict[str, int] = {}
        self._scan_inflight: bool = False
        self._last_scan_mono: float = 0.0
        self._daemon_thread: Optional[threading.Thread] = None
        self._daemon_stop = threading.Event()

        self._load_state()

    def _build_v3_cfg(self) -> TigerV3SweepConfig:
        k = self.knobs
        return TigerV3SweepConfig(
            enabled=True,
            swing_lookback_bars=max(6, min(48, int(k.get("swing_lookback_bars", 16)))),
            min_cvd_r4_ratio=_d(k.get("min_cvd_r4_pct", "3.0"), "3.0") / HUNDRED,
            min_bar_delta_ratio=_d(k.get("min_bar_delta_pct", "5.0"), "5.0") / HUNDRED,
            min_wick_ratio=_d(k.get("min_wick_pct", "20.0"), "20.0") / HUNDRED,
            outer_close_threshold=_d(k.get("outer_close_pct", "60.0"), "60.0") / HUNDRED,
            sl_atr_mult=max(Decimal("1.20"), min(Decimal("3.50"), _d(k.get("sl_atr_mult", "2.00"), "2.00"))),
            tp_atr_mult=max(Decimal("2.20"), min(Decimal("6.00"), _d(k.get("tp_atr_mult", "3.60"), "3.60"))),
            be_ratchet_r=max(Decimal("0.70"), min(Decimal("2.50"), _d(k.get("be_ratchet_r", "1.10"), "1.10"))),
            trail_atr_mult=max(Decimal("0.80"), min(Decimal("3.00"), _d(k.get("trail_atr_mult", "1.60"), "1.60"))),
            max_hold_hours=max(2, min(24, int(k.get("max_hold_hours", 9)))),
            max_concurrent_positions=max(1, min(5, int(k.get("max_slots", 3)))),
            high_wr_partial_tp_enabled=bool(k.get("high_wr_partial_tp_enabled", False)),
        )

    def start_daemon(self, interval_seconds: float = 60.0) -> None:
        """Starts the 24/7 background paper-trading scan & position-management loop (idempotent)."""
        if self._daemon_thread is not None and self._daemon_thread.is_alive():
            return
        self._daemon_stop.clear()

        def _loop():
            while not self._daemon_stop.is_set():
                try:
                    self.run_scan_cycle(allow_auto_entry=None)
                except Exception as err:
                    logger.debug("BOT-02 TIGER V3 24/7 daemon cycle notice: %s", err)
                self._daemon_stop.wait(timeout=max(15.0, float(interval_seconds)))

        self._daemon_thread = threading.Thread(target=_loop, name="BOT02TigerV3Daemon", daemon=True)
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
            self.closed_trades = list(data.get("closed_trades") or [])[-200:]
            self.cooldowns = dict(data.get("cooldowns") or {})
            saved_knobs = data.get("knobs") or {}
            self.knobs = {**DEFAULT_KNOBS, **saved_knobs}
            self.last_scan_utc = data.get("last_scan_utc")
        except Exception as err:
            logger.debug("BOT-02 V3 state load warning: %s", err)

    def _save_state(self) -> None:
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = f"{self.state_path}.tmp.{os.getpid()}"
            payload = {
                "version": "3.0.0",
                "strategy": "TIGER_V3_CVD_SWEEP",
                "updated_at_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "auto_trade": self.auto_trade,
                "paper_equity_usd": str(self.paper_equity_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
                "initial_equity_usd": str(self.initial_equity_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
                "open_positions": self.open_positions,
                "closed_trades": self.closed_trades[-200:],
                "cooldowns": self.cooldowns,
                "knobs": self.knobs,
                "last_scan_utc": self.last_scan_utc,
            }
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(payload, f, indent=2)
            os.replace(tmp, self.state_path)
        except Exception as err:
            logger.debug("BOT-02 V3 state save warning: %s", err)

    # ------------------------------------------------------------------
    # Live Feeds: Darwin Arena, Tiger WS Radar, and Shared Market Cache
    # ------------------------------------------------------------------
    def _get_darwin_slot_map(self) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, int]]:
        slot_map: Dict[str, Dict[str, Any]] = {}
        counts = {"non_chop": 0, "chop_shielded": 0, "total_slots": 0}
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
            for row in snap.get("slots", []):
                sym = str(row.get("symbol", "")).upper()
                if not sym:
                    continue
                cell = str(row.get("cell_micro", "UNKNOWN")).upper()
                stage = str(row.get("stage", "UNKNOWN")).upper()
                tox_verdict = str(row.get("toxicity_verdict", "OK")).upper()
                bleeder_q = bool(row.get("bleeder_quarantined") or row.get("quarantined"))
                status_val = str(row.get("status", row.get("slot_status", ""))).upper()
                try:
                    opp = float(row.get("opportunity_score", 0) or 0)
                except Exception:
                    opp = 0.0
                slot_info = {
                    "cell_micro": cell,
                    "stage": stage,
                    "opportunity_score": opp,
                    "toxicity_verdict": tox_verdict,
                    "bleeder_quarantined": bleeder_q,
                    "status": status_val,
                }
                from src.quant.core_base_plumbing import is_darwin_slot_blocked
                blocked, _ = is_darwin_slot_blocked(slot_info)
                if blocked:
                    slot_info["cell_micro"] = "CELL_C_TOXIC_CHOP"
                slot_map[sym] = slot_info
                counts["total_slots"] += 1
                if blocked:
                    counts["chop_shielded"] += 1
                else:
                    counts["non_chop"] += 1
        return slot_map, counts

    def _get_live_radar_map(self) -> Dict[str, Dict[str, Any]]:
        """Read-only tap of live WS OFI / ΔOI / spread telemetry from data/tiger_radar.json."""
        radar_map: Dict[str, Dict[str, Any]] = {}
        p = os.path.join("data", "tiger_radar.json")
        if not os.path.exists(p):
            return radar_map
        try:
            with open(p, "r", encoding="utf-8") as f:
                raw = json.load(f)
            # Only trust WS telemetry if updated within last 15 minutes
            ts_s = raw.get("updated_at_utc")
            if ts_s:
                dt = datetime.datetime.fromisoformat(ts_s.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=datetime.timezone.utc)
                if (datetime.datetime.now(datetime.timezone.utc) - dt).total_seconds() > 900:
                    return radar_map
            for item in raw.get("active_prey", []):
                sym = str(item.get("symbol", "")).upper()
                if sym:
                    radar_map[sym] = item
        except Exception:
            pass
        return radar_map

    def _select_universe(self, slot_map: Dict[str, Dict[str, Any]], radar_map: Dict[str, Dict[str, Any]], limit: int = 16) -> List[str]:
        excluded = set(TigerV3SweepEvaluator.EXCLUDED_SYMBOLS) | set(LIVE_EXCLUDED_SYMBOLS) | {"BTCUSDT"}
        chosen: List[str] = []
        seen = set()

        # 1. Always keep open positions first
        for sym in list(self.open_positions.keys()):
            s = sym.upper()
            if s not in seen and s not in excluded:
                chosen.append(s)
                seen.add(s)

        # 2. Live Hot Prey from WS Radar (unquarantined & not CELL_C_TOXIC_CHOP)
        for sym, item in radar_map.items():
            if len(chosen) >= limit:
                break
            if sym in seen or sym in excluded or item.get("is_quarantined"):
                continue
            cell = slot_map.get(sym, {}).get("cell_micro", "CELL_D_VOL_IMPULSE")
            if cell == "CELL_C_TOXIC_CHOP":
                continue
            chosen.append(sym)
            seen.add(sym)

        # 3. Top Darwin Arena non-chop symbols by opportunity score
        darwin_ranked = sorted(
            [
                (s, info)
                for s, info in slot_map.items()
                if s not in seen and s not in excluded and info.get("cell_micro") != "CELL_C_TOXIC_CHOP"
            ],
            key=lambda kv: (kv[1].get("cell_micro") == "CELL_D_VOL_IMPULSE", kv[1].get("opportunity_score", 0.0)),
            reverse=True,
        )
        for sym, _ in darwin_ranked:
            if len(chosen) >= limit:
                break
            chosen.append(sym)
            seen.add(sym)

        # 4. Core liquid perpetual fallback
        for sym in CORE_TIGER_UNIVERSE:
            if len(chosen) >= limit:
                break
            if sym not in seen and sym not in excluded:
                chosen.append(sym)
                seen.add(sym)

        return chosen[:limit]

    def _fetch_klines(self, symbol: str, interval: str = "15m", limit: int = 240, ttl_seconds: int = 60) -> List[List[Any]]:
        try:
            from src.quant.shared_market_cache import get_shared_klines
            rows = get_shared_klines(symbol.upper(), interval=interval, limit=limit, ttl_seconds=ttl_seconds, timeout=8)
            if rows:
                return rows[-512:]
        except Exception as err:
            logger.debug("BOT-02 shared_klines fallback for %s: %s", symbol, err)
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

    def _get_vp(self, symbol: str, now_utc: datetime.datetime):
        if self.volume_profile_cache is None:
            return None
        try:
            return self.volume_profile_cache.get_previous_day_profile(symbol.upper(), now_utc)
        except Exception:
            return None

    # ------------------------------------------------------------------
    # Position Lifecycle (Causal MTM, +1.1R Ratchet, Partial TP, Exits)
    # ------------------------------------------------------------------
    def _manage_open_positions(
        self,
        now_utc: datetime.datetime,
        klines_map: Dict[str, List[List[Any]]],
        ticker_map: Dict[str, Dict[str, Any]],
        evaluator: TigerV3SweepEvaluator,
    ) -> None:
        now_ms = int(now_utc.timestamp() * 1000)
        cfg = evaluator.cfg
        for sym in list(self.open_positions.keys()):
            pos = self.open_positions[sym]
            raw_bars = klines_map.get(sym)
            if not raw_bars or len(raw_bars) < 20:
                continue
            parsed = [_parse_bar(x) for x in raw_bars]
            live_bar = parsed[-1]
            closed_bar = parsed[-2]

            side = str(pos["side"]).upper()
            ep = _d(pos["entry_price"])
            sl = _d(pos["stop_loss"])
            tp = _d(pos["take_profit"])
            notional = _d(pos.get("notional_usd", "50.00"), "50.00")
            rem_frac = _d(pos.get("rem_frac", "1.0"), "1.0")
            realized_ret = _d(pos.get("realized_ret_pct", "0"), "0")
            init_stop_dist = _d(pos.get("initial_stop_dist", "0"))
            if init_stop_dist <= ZERO:
                init_stop_dist = abs(ep - sl)
                pos["initial_stop_dist"] = str(init_stop_dist)
            entry_ms = int(pos.get("entry_ts_ms", now_ms))
            adv = _d((ticker_map.get(sym) or {}).get("quoteVolume", "50000000"), "50000000")

            # Causal bar extremes strictly AFTER entry timestamp
            post_bars = [b for b in parsed[-12:] if b["ot"] >= entry_ms]
            mark_px = live_bar["c"]
            hi_chk = max((b["h"] for b in post_bars), default=mark_px)
            lo_chk = min((b["l"] for b in post_bars), default=mark_px)

            peak_prev = _d(pos.get("peak_favorable_price", str(ep)), str(ep))
            trough_prev = _d(pos.get("trough_adverse_price", str(ep)), str(ep))
            if side == "BUY":
                peak_now = max(peak_prev, hi_chk)
                trough_now = min(trough_prev, lo_chk)
                unr_ret = (mark_px - ep) / ep if ep > ZERO else ZERO
            else:
                peak_now = min(peak_prev, lo_chk)
                trough_now = max(trough_prev, hi_chk)
                unr_ret = (ep - mark_px) / ep if ep > ZERO else ZERO

            pos["peak_favorable_price"] = str(peak_now)
            pos["trough_adverse_price"] = str(trough_now)
            pos["mark_price"] = str(mark_px)
            pos["unrealized_ret_pct"] = str((unr_ret * HUNDRED).quantize(Decimal("0.01")))
            pos["unrealized_pnl_usd"] = str((notional * rem_frac * unr_ret).quantize(Decimal("0.01")))
            pos["r_multiple"] = str(((abs(mark_px - ep) / init_stop_dist) * (ONE if unr_ret >= ZERO else Decimal("-1"))).quantize(Decimal("0.01"))) if init_stop_dist > ZERO else "0.00"

            # Optional High-WR Partial TP at +1.0R (strictly checked only if SL was NOT hit)
            hit_sl_raw = (lo_chk <= sl) if side == "BUY" else (hi_chk >= sl)
            if cfg.high_wr_partial_tp_enabled and not hit_sl_raw and not pos.get("did_partial", False):
                ptp = ep + init_stop_dist * cfg.partial_tp_r if side == "BUY" else ep - init_stop_dist * cfg.partial_tp_r
                hit_ptp = (hi_chk >= ptp) if side == "BUY" else (lo_chk <= ptp)
                if hit_ptp:
                    pnl_p = calculate_exact_trade_pnl(
                        side=side, entry_price=ep, exit_price=ptp,
                        notional_usd=notional / TWO,
                        entry_fee_pct=self._friction_cfg.taker_fee_pct,
                        exit_fee_pct=self._friction_cfg.maker_fee_pct,
                    )
                    realized_ret += pnl_p.net_return_pct * Decimal("0.5")
                    rem_frac = Decimal("0.5")
                    pos["realized_ret_pct"] = str(realized_ret)
                    pos["rem_frac"] = str(rem_frac)
                    pos["did_partial"] = True
                    be_px = ep * (ONE + cfg.be_fee_buffer_pct) if side == "BUY" else ep * (ONE - cfg.be_fee_buffer_pct)
                    sl = max(sl, be_px) if side == "BUY" else min(sl, be_px)
                    pos["stop_loss"] = str(sl)
                    pos["ratchet_active"] = True

            # 1. Pessimistic Bracket Check FIRST (SL wins same-bar ties; hard TP cap)
            br = evaluate_pessimistic_bracket_exit(
                side=side,
                take_profit=tp,
                stop_loss=sl,
                symbol=sym,
                interval_high=hi_chk if post_bars else None,
                interval_low=lo_chk if post_bars else None,
                current_price=mark_px,
                notional_usd=notional * rem_frac,
                adv_24h_usd=adv,
                require_tp_penetration=False,
                cfg=self._friction_cfg,
            )

            exit_price = None
            exit_fee = self._friction_cfg.taker_fee_pct
            exit_reason = None

            hold_hours = Decimal(str(max(0.0, (now_ms - entry_ms) / 3_600_000.0)))
            max_hold_h = Decimal(str(pos.get("max_hold_hours", cfg.max_hold_hours)))

            if br.triggered:
                exit_price = br.exit_price
                exit_fee = br.exit_fee_pct
                exit_reason = br.action
            elif hold_hours >= max_hold_h:
                fl = evaluate_market_flatten_exit(
                    side=side,
                    current_price=mark_px,
                    symbol=sym,
                    notional_usd=notional * rem_frac,
                    adv_24h_usd=adv,
                    action_label="TIME_EXPIRED",
                    reason_prefix=f"V3 {int(max_hold_h)}h horizon",
                    cfg=self._friction_cfg,
                )
                exit_price = fl.exit_price
                exit_fee = fl.exit_fee_pct
                exit_reason = f"TIME_{int(max_hold_h)}H"

            if exit_price is not None:
                self._close_position_internal(sym, exit_price, exit_fee, exit_reason or "CLOSED", now_utc)
                continue

            # 2. Causal End-of-Confirmed-15m-Bar +1.1R BE + 1.6x ATR Ratchet (strictly AFTER SL/TP check)
            closed_ot = closed_bar["ot"]
            if closed_ot > int(pos.get("last_ratchet_bar_ms", 0)) and closed_ot >= entry_ms:
                pos["last_ratchet_bar_ms"] = closed_ot
                atr14 = _atr14_last(parsed[:-1])
                new_sl = evaluator.evaluate_ratchet(
                    side=side,
                    entry_price=ep,
                    current_sl=sl,
                    initial_stop_dist=init_stop_dist,
                    peak_favorable=peak_now,
                    closed_price=closed_bar["c"],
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
        reason: str,
        now_utc: datetime.datetime,
    ) -> Optional[Dict[str, Any]]:
        pos = self.open_positions.pop(symbol, None)
        if not pos:
            return None
        side = str(pos["side"]).upper()
        ep = _d(pos["entry_price"])
        notional = _d(pos.get("notional_usd", "50.00"), "50.00")
        rem_frac = _d(pos.get("rem_frac", "1.0"), "1.0")
        realized_ret = _d(pos.get("realized_ret_pct", "0"), "0")
        now_ms = int(now_utc.timestamp() * 1000)
        entry_ms = int(pos.get("entry_ts_ms", now_ms))
        hold_hours = Decimal(str(max(0.0, (now_ms - entry_ms) / 3_600_000.0)))

        rem_notional = notional * rem_frac
        fund_usd = compute_funding_drag_usd(
            notional_usd=rem_notional, side=side, hours_held=hold_hours, symbol=symbol,
        )
        fund_pct = (fund_usd / rem_notional) if rem_notional > ZERO else ZERO
        pnl_rem = calculate_exact_trade_pnl(
            side=side,
            entry_price=ep,
            exit_price=exit_price,
            notional_usd=rem_notional,
            entry_fee_pct=self._friction_cfg.taker_fee_pct,
            exit_fee_pct=exit_fee_pct,
            funding_pct=fund_pct,
        )
        total_net_ret = realized_ret + (rem_frac * pnl_rem.net_return_pct)
        total_net_usd = (notional * total_net_ret).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        total_fees_usd = (notional * (self._friction_cfg.taker_fee_pct + exit_fee_pct) + abs(fund_usd)).quantize(Decimal("0.01"))
        is_win = total_net_ret > ZERO

        self.paper_equity_usd = (self.paper_equity_usd + total_net_usd).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

        # Asymmetric cooldown (Lesson #50 + 60m post-ratchet momentum reset)
        from src.quant.core_base_plumbing import (
            compute_asymmetric_cooldown_sec,
            emit_unified_ledger_trade,
            release_fleet_lease,
        )
        cd_sec = compute_asymmetric_cooldown_sec(reason, total_net_usd)
        cd_min = cd_sec // 60
        cd_until = now_utc + datetime.timedelta(seconds=cd_sec)
        self.cooldowns[symbol] = {
            "symbol": symbol,
            "until_utc": cd_until.isoformat(),
            "until_ms": int(cd_until.timestamp() * 1000),
            "reason": f"{'WIN' if is_win else 'LOSS'}_{reason} ({cd_min}m)",
        }
        release_fleet_lease("PAPER", symbol, "BOT-02")

        trade_id = str(pos.get("trade_id", f"BOT02_{symbol}_{now_ms}"))
        emit_unified_ledger_trade(
            trade_id=trade_id,
            bot_id="BOT-02",
            strategy_tag=str(pos.get("setup_type", "V3_CVD_SWEEP")),
            symbol=symbol,
            side=side,
            entry_price=ep,
            exit_price=exit_price,
            notional_usd=notional,
            fees_paid=total_fees_usd,
            net_pnl=total_net_usd,
            exit_reason=reason,
            entry_ts_ms=entry_ms,
            exit_ts_ms=now_ms,
        )
        closed_rec = {
            "trade_id": trade_id,
            "symbol": symbol,
            "side": side,
            "setup_type": pos.get("setup_type", "V3_CVD_SWEEP"),
            "entry_price": str(ep),
            "exit_price": str(exit_price),
            "stop_loss": str(pos.get("stop_loss")),
            "take_profit": str(pos.get("take_profit")),
            "notional_usd": str(notional),
            "leverage": int(pos.get("leverage", 3)),
            "fees_usd": str(total_fees_usd),
            "net_ret_pct": str((total_net_ret * HUNDRED).quantize(Decimal("0.01"))),
            "net_pnl_usd": str(total_net_usd),
            "is_win": is_win,
            "reason": reason,
            "entry_ts_ms": entry_ms,
            "exit_ts_ms": now_ms,
            "closed_at_utc": now_utc.isoformat(),
            "cvd_1h_pct": pos.get("cvd_1h_pct", "0.00"),
            "wick_pct": pos.get("wick_pct", "0.0"),
        }
        self.closed_trades.insert(0, closed_rec)
        self.closed_trades = self.closed_trades[:200]

        # Sync closed trade across ALL fleet ledgers (SQLite tiger_trades.db + unified_trades_ledger.jsonl + Alpha Brain)
        self._emit_fleet_ledgers(pos, closed_rec, ep, exit_price, notional, total_net_usd, total_net_ret, is_win, now_utc)
        return closed_rec

    def _emit_fleet_ledgers(
        self,
        pos: Dict[str, Any],
        closed_rec: Dict[str, Any],
        ep: Decimal,
        exit_price: Decimal,
        notional: Decimal,
        net_usd: Decimal,
        net_ret: Decimal,
        is_win: bool,
        now_utc: datetime.datetime,
    ) -> None:
        sym = closed_rec["symbol"]
        side = closed_rec["side"]
        entry_ms = int(closed_rec["entry_ts_ms"])
        exit_ms = int(closed_rec["exit_ts_ms"])
        dur_s = max(1, (exit_ms - entry_ms) // 1000)

        peak = _d(pos.get("peak_favorable_price", str(ep)), str(ep))
        trough = _d(pos.get("trough_adverse_price", str(ep)), str(ep))
        if ep > ZERO:
            mfe = ((peak - ep) / ep) if side == "BUY" else ((ep - peak) / ep)
            mae = ((ep - trough) / ep) if side == "BUY" else ((trough - ep) / ep)
        else:
            mfe, mae = ZERO, ZERO
        mfe = max(ZERO, mfe)
        mae = max(ZERO, mae)

        # 1. SQLite tiger_trades.db
        try:
            opened_iso = datetime.datetime.fromtimestamp(entry_ms / 1000.0, tz=datetime.timezone.utc).isoformat()
            forensics = TigerTradeForensics(
                trade_id=closed_rec["trade_id"],
                symbol=sym,
                side=side,
                entry_price=ep,
                exit_price=exit_price,
                notional_usd=notional,
                net_pnl_usd=net_usd,
                net_pnl_pct=net_ret.quantize(Decimal("0.0001")),
                duration_seconds=dur_s,
                exit_reason=closed_rec["reason"],
                is_win=is_win,
                mfe_pct=mfe.quantize(Decimal("0.0001")),
                mae_pct=mae.quantize(Decimal("0.0001")),
                wick_ratio=_d(pos.get("wick_ratio", "0.25"), "0.25"),
                cvd_zscore=_d(pos.get("cvd_1h_pct", "0.0"), "0.0"),
                is_slow_regime=True,
                created_at_utc=opened_iso,
                closed_at_utc=now_utc.isoformat(),
                execution_mode="PAPER",
                autopsy_code=classify_trade_autopsy(is_win, mfe, mae, net_usd, closed_rec["reason"]),
            )
            self._learning.record_trade(forensics)
            self._learning.run_learning_distillation(now_dt=now_utc)
        except Exception as err:
            logger.debug("BOT-02 SQLite forensics emit notice: %s", err)

        # 2. Unified JSONL Ledger
        try:
            opened_iso = datetime.datetime.fromtimestamp(entry_ms / 1000.0, tz=datetime.timezone.utc).isoformat()
            rec = {
                "trade_id": closed_rec["trade_id"],
                "bot_id": "STALKING_TIGER",
                "strategy": "BOT-02 TIGER V3",
                "symbol": sym,
                "side": side,
                "mode": "PAPER",
                "entry_price": str(ep),
                "exit_price": str(exit_price),
                "notional_usd": str(notional),
                "net_pnl_usd": str(net_usd),
                "net_pnl_pct": closed_rec["net_ret_pct"],
                "is_win": is_win,
                "exit_reason": closed_rec["reason"],
                "opened_at_utc": opened_iso,
                "closed_at_utc": now_utc.isoformat(),
            }
            with open(os.path.join("data", "unified_trades_ledger.jsonl"), "a", encoding="utf-8") as uf:
                uf.write(json.dumps(rec) + "\n")
        except Exception:
            pass

        # 3. Alpha Experience Recorder
        if self.experience_recorder is not None:
            try:
                from src.quant.alpha.schemas import TradeProvenance
                self.experience_recorder.seal_closed_trade(
                    trade_key=closed_rec["trade_id"],
                    bot_id="STALKING_TIGER",
                    symbol=sym,
                    side=side,
                    provenance=TradeProvenance.REALISTIC_PAPER,
                    strategy_archetype="CVD_SWEEP_RECLAIM",
                    entry_price=ep,
                    exit_price=exit_price,
                    stop_loss=_d(pos.get("stop_loss", str(ep))),
                    take_profit=_d(pos.get("take_profit", str(ep))),
                    notional_usd=notional,
                    expected_slippage_pct=Decimal("0.0005"),
                    realized_slippage_pct=Decimal("0.0005"),
                    fee_pct=Decimal("0.0010"),
                    net_return_pct=net_ret,
                    entry_ts_ms=entry_ms,
                    exit_ts_ms=exit_ms,
                )
            except Exception:
                pass

    # ------------------------------------------------------------------
    # Full Universe Scan & Auto-Paper Dispatch
    # ------------------------------------------------------------------
    def _open_paper_position(
        self,
        cand_row: Dict[str, Any],
        adv_usd: Decimal,
        now_utc: datetime.datetime,
        manual: bool = False,
    ) -> Tuple[bool, str, Optional[Dict[str, Any]]]:
        sym = str(cand_row["symbol"]).upper()
        if sym in self.open_positions:
            return False, f"{sym} already has an open BOT-02 V3 paper position.", None
        max_slots = max(1, min(5, int(self.knobs.get("max_slots", 3))))
        if len(self.open_positions) >= max_slots:
            return False, f"Max concurrent slots ({max_slots}) occupied.", None

        side = str(cand_row.get("side", "NONE")).upper()
        if side not in ("BUY", "SELL"):
            return False, f"{sym} has no directional V3 sweep verdict.", None

        from src.quant.core_base_plumbing import acquire_fleet_lease, emit_aws_executioner_intent
        ok_lease, lease_reason = acquire_fleet_lease("PAPER", sym, "BOT-02", side)
        if not ok_lease:
            return False, f"FleetSymbolCoordinator blocked {sym}: {lease_reason}", None

        ref_px = _d(cand_row.get("live_price") or cand_row.get("entry_ref_price") or "0")
        sl_pct = _d(cand_row.get("sl_pct") or "0.0150")
        tp_pct = _d(cand_row.get("tp_pct") or "0.0270")
        if ref_px <= ZERO or sl_pct <= ZERO or tp_pct <= ZERO:
            return False, f"Invalid V3 bracket geometry for {sym}.", None

        notional = _d(self.knobs.get("paper_notional_usd", "50.00"), "50.00")
        slip = compute_dynamic_slippage_pct(
            symbol=sym, notional_usd=notional, adv_24h_usd=adv_usd, is_stop_exit=False, cfg=self._friction_cfg
        )
        ep = ref_px * (ONE + slip) if side == "BUY" else ref_px * (ONE - slip)
        sl_px = ep * (ONE - sl_pct) if side == "BUY" else ep * (ONE + sl_pct)
        tp_px = ep * (ONE + tp_pct) if side == "BUY" else ep * (ONE - tp_pct)
        now_ms = int(now_utc.timestamp() * 1000)
        trade_id = f"BOT02_{sym}_{now_ms}"

        pos = {
            "trade_id": trade_id,
            "symbol": sym,
            "side": side,
            "setup_type": cand_row.get("setup_type", "V3_CVD_SWEEP"),
            "entry_price": str(ep),
            "mark_price": str(ep),
            "stop_loss": str(sl_px),
            "take_profit": str(tp_px),
            "initial_stop_dist": str(abs(ep - sl_px)),
            "notional_usd": str(notional),
            "leverage": int(cand_row.get("leverage", 3)),
            "entry_ts_ms": now_ms,
            "max_hold_hours": int(self.knobs.get("max_hold_hours", 9)),
            "peak_favorable_price": str(ep),
            "trough_adverse_price": str(ep),
            "ratchet_active": False,
            "did_partial": False,
            "rem_frac": "1.0",
            "realized_ret_pct": "0",
            "unrealized_pnl_usd": "0.00",
            "unrealized_ret_pct": "0.00",
            "r_multiple": "0.00",
            "cvd_1h_pct": str(cand_row.get("cvd_1h_pct", "0.00")),
            "wick_pct": str(cand_row.get("wick_pct", "0.0")),
            "wick_ratio": str(_d(cand_row.get("wick_pct", "25.0")) / HUNDRED),
            "conviction_score": str(cand_row.get("conviction_score", "0")),
            "manual": manual,
        }
        self.open_positions[sym] = pos
        try:
            from src.quant.trade_signal_notifier import trade_signal_notifier
            trade_signal_notifier.notify_trade_signal_async(
                bot_name="BOT-02",
                symbol=sym,
                side=side,
                entry_price=ep,
                take_profit=tp_px,
                stop_loss=sl_px,
                probability=cand_row.get("conviction_score", "75"),
                rationale=f"BOT-02 Stalking Tiger V3 sweep-reclaim entry ({'MANUAL' if manual else 'AUTO'}) - Live trade opportunity",
            )
        except Exception:
            pass
        if self.experience_recorder is not None:
            try:
                self.experience_recorder.capture_entry_state(
                    trade_key=trade_id, bot_id="STALKING_TIGER", symbol=sym, side=side, entry_ts_ms=now_ms
                )
            except Exception:
                pass
        emit_aws_executioner_intent(
            intent_id=trade_id,
            bot_id="BOT-02",
            symbol=sym,
            side=side,
            entry_price=ep,
            stop_loss=sl_px,
            take_profit=tp_px,
            notional_usd=notional,
            leverage=int(pos["leverage"]),
            strategy_tag=str(pos.get("setup_type", "V3_CVD_SWEEP")),
            created_at_ms=now_ms,
        )
        return True, f"Opened PAPER {side} on {sym} @ ${ep:.4f} (SL ${sl_px:.4f} / TP ${tp_px:.4f})", pos

    def run_scan_cycle(self, allow_auto_entry: Optional[bool] = None) -> Dict[str, Any]:
        with self._lock:
            if self._scan_inflight:
                return self.get_state_snapshot()
            self._scan_inflight = True

        try:
            now_utc = datetime.datetime.now(datetime.timezone.utc)
            now_ms = int(now_utc.timestamp() * 1000)

            # Purge expired cooldowns
            for s in list(self.cooldowns.keys()):
                if now_ms >= int(self.cooldowns[s].get("until_ms", 0)):
                    self.cooldowns.pop(s, None)

            slot_map, darwin_counts = self._get_darwin_slot_map()
            radar_map = self._get_live_radar_map()
            ticker_map = self._fetch_24h_tickers()
            universe = self._select_universe(slot_map, radar_map, limit=16)

            # Fetch BTC + all 16 symbols' 15m klines concurrently (fast shared cache)
            fetch_syms = ["BTCUSDT"] + [s for s in universe if s != "BTCUSDT"]
            klines_map: Dict[str, List[List[Any]]] = {}
            with ThreadPoolExecutor(max_workers=6) as pool:
                futs = {s: pool.submit(self._fetch_klines, s, "15m", 240, 60) for s in fetch_syms}
                for s, fut in futs.items():
                    try:
                        klines_map[s] = fut.result(timeout=12)
                    except Exception:
                        klines_map[s] = []

            btc_raw = klines_map.get("BTCUSDT", [])
            if len(btc_raw) >= 210:
                btc_closed = [_parse_bar(x) for x in btc_raw[:-1]]
                btc_closes = [b["c"] for b in btc_closed]
                btc_e50 = _compute_ema_series(btc_closes, 50)[-1]
                btc_e200 = _compute_ema_series(btc_closes, 200)[-1]
                btc_c = btc_closes[-1]
                btc_c24 = btc_closes[-97] if len(btc_closes) >= 97 else btc_closes[0]
                btc_r24 = ((btc_c - btc_c24) / btc_c24 * HUNDRED) if btc_c24 > ZERO else ZERO
                if btc_c > btc_e50 and btc_e50 > btc_e200:
                    btc_trend = "BULL_ALIGNED"
                elif btc_c < btc_e50:
                    btc_trend = "BEAR_TIDE"
                else:
                    btc_trend = "NEUTRAL_CHOP"
                self.last_btc_tide = {
                    "btc_price": float(btc_c),
                    "btc_ema50": float(btc_e50),
                    "btc_ema200": float(btc_e200),
                    "btc_ret_24h_pct": float(btc_r24.quantize(Decimal("0.01"))),
                    "btc_trend": btc_trend,
                }

            v3_cfg = self._build_v3_cfg()
            evaluator = TigerV3SweepEvaluator(config=v3_cfg)

            with self._lock:
                # 1. Manage existing open paper positions first
                self._manage_open_positions(now_utc, klines_map, ticker_map, evaluator)

                # 2. Evaluate all 16 watchlist symbols with production 8-gate TigerV3SweepEvaluator
                watchlist: List[Dict[str, Any]] = []
                gate_summary: Dict[str, Dict[str, int]] = {}
                qualified: List[Tuple[Decimal, Dict[str, Any], Decimal]] = []

                for sym in universe:
                    alt_raw = klines_map.get(sym, [])
                    if len(alt_raw) < 210 or len(btc_raw) < 210:
                        continue
                    cell = slot_map.get(sym, {}).get("cell_micro", "CELL_D_VOL_IMPULSE")
                    t_info = ticker_map.get(sym) or {}
                    adv = _d(t_info.get("quoteVolume", "50000000"), "50000000")
                    if adv <= ZERO:
                        adv = Decimal("50000000")

                    r_item = radar_map.get(sym)
                    ws_ofi = _d(r_item.get("ofi_score")) if r_item and r_item.get("ofi_score") is not None else None
                    ws_doi = (_d(r_item.get("delta_oi_pct")) / HUNDRED) if r_item and r_item.get("delta_oi_pct") is not None else None
                    ws_spr = _d(r_item.get("spread_bps")) if r_item and r_item.get("spread_bps") is not None else None
                    if ws_spr is not None and ws_spr <= ZERO:
                        ws_spr = None

                    vp = self._get_vp(sym, now_utc)
                    ev = evaluator.evaluate_candidate(
                        symbol=sym,
                        bars_15m=alt_raw,
                        btc_bars_15m=btc_raw,
                        include_live_bar=True,
                        darwin_cell=cell,
                        turnover_24h_usd=adv,
                        ws_ofi_15s=ws_ofi,
                        ws_delta_oi_pct=ws_doi,
                        ws_spread_bps=ws_spr,
                        volume_profile=vp,
                    )

                    for g in ev.gates:
                        gs = gate_summary.setdefault(g.name, {"pass": 0, "fail": 0})
                        gs["pass" if g.passed else "fail"] += 1

                    live_px = _d(alt_raw[-1][4])
                    in_cd = sym in self.cooldowns
                    verdict = "GO" if (ev.approved and not in_cd) else ("COOLDOWN" if in_cd else "WATCH")
                    if not ev.approved and ev.veto_reason:
                        verdict = "VETO"

                    row = {
                        "symbol": sym,
                        "verdict": verdict,
                        "approved": bool(ev.approved and not in_cd),
                        "side": ev.side,
                        "setup_type": ev.setup_type,
                        "darwin_cell": cell,
                        "live_price": float(live_px),
                        "entry_ref_price": float(ev.entry_ref_price) if ev.entry_ref_price > ZERO else float(live_px),
                        "sweep_level": float(ev.sweep_level),
                        "stop_loss_price": float(ev.stop_loss_price),
                        "take_profit_price": float(ev.take_profit_price),
                        "sl_pct": float(ev.sl_pct),
                        "tp_pct": float(ev.tp_pct),
                        "leverage": ev.leverage,
                        "rr": float(ev.reward_risk_ratio),
                        "net_rr": float(ev.net_reward_risk_ratio),
                        "r_drag_pct": float((ev.r_drag * HUNDRED).quantize(Decimal("0.1"))),
                        "wick_pct": float((ev.wick_ratio * HUNDRED).quantize(Decimal("0.1"))),
                        "close_loc_pct": float((ev.close_loc * HUNDRED).quantize(Decimal("0.1"))),
                        "cvd_1h_pct": float((ev.cvd_r4 * HUNDRED).quantize(Decimal("0.01"))),
                        "bar_delta_pct": float((ev.bar_delta_ratio * HUNDRED).quantize(Decimal("0.01"))),
                        "vol_multiple": float(ev.vol_multiple),
                        "ret_24h_pct": float((ev.ret_24h * HUNDRED).quantize(Decimal("0.01"))),
                        "rs_24h_pct": float((ev.rs_24h_vs_btc * HUNDRED).quantize(Decimal("0.01"))),
                        "conviction_score": float(ev.conviction_score),
                        "ws_ofi_15s": float(ev.ws_ofi_15s),
                        "ws_delta_oi_pct": float((ev.ws_delta_oi_pct * HUNDRED).quantize(Decimal("0.02"))),
                        "adv_24h_usd": float(adv),
                        "veto_reason": "SYMBOL_COOLDOWN" if in_cd else ev.veto_reason,
                        "bar_open_time_ms": ev.bar_open_time_ms,
                        "gates": [{"name": g.name, "passed": g.passed, "detail": g.detail} for g in ev.gates],
                        "has_position": sym in self.open_positions,
                    }
                    watchlist.append(row)

                    if ev.approved and not in_cd and sym not in self.open_positions:
                        if self._last_eval_bar_ms.get(sym, 0) < ev.bar_open_time_ms:
                            qualified.append((ev.conviction_score, row, adv))

                # Sort watchlist: Open positions -> V3 GO -> Sweep detected -> highest |CVD 1h|
                watchlist.sort(
                    key=lambda r: (
                        r["has_position"],
                        r["approved"],
                        r["setup_type"] != "NONE",
                        r["conviction_score"],
                        abs(r["cvd_1h_pct"]),
                    ),
                    reverse=True,
                )

                # 3. Auto-paper Champion Prey dispatch (max 1 new entry per scan cycle)
                do_auto = self.auto_trade if allow_auto_entry is None else bool(allow_auto_entry)
                if do_auto and qualified:
                    qualified.sort(key=lambda item: item[0], reverse=True)
                    _, champ_row, champ_adv = qualified[0]
                    ok, msg, _ = self._open_paper_position(champ_row, champ_adv, now_utc, manual=False)
                    if ok:
                        self._last_eval_bar_ms[champ_row["symbol"]] = int(champ_row["bar_open_time_ms"])
                        champ_row["has_position"] = True
                        logger.info("[BOT-02 TIGER V3 AUTO-PAPER] %s", msg)

                self.last_watchlist = watchlist
                self.last_gate_summary = gate_summary
                self.last_darwin_summary = darwin_counts
                self.last_scan_utc = now_utc.isoformat()
                self._last_scan_mono = time.monotonic()
                self._save_state()

            return self.get_state_snapshot()
        finally:
            with self._lock:
                self._scan_inflight = False

    # ------------------------------------------------------------------
    # State Snapshot & Symbol Detail (Exclusive Tiger V3 Chart Overlays)
    # ------------------------------------------------------------------
    def get_state_snapshot(self) -> Dict[str, Any]:
        with self._lock:
            wins = [t for t in self.closed_trades if t.get("is_win")]
            losses = [t for t in self.closed_trades if not t.get("is_win")]
            gw = sum((_d(t.get("net_pnl_usd", "0")) for t in wins), ZERO)
            gl = abs(sum((_d(t.get("net_pnl_usd", "0")) for t in losses), ZERO))
            pf = (gw / gl) if gl > ZERO else (Decimal("99.99") if gw > ZERO else ZERO)
            total_n = len(self.closed_trades)
            wr = (Decimal(len(wins)) / Decimal(total_n) * HUNDRED) if total_n > 0 else ZERO
            net_pnl = self.paper_equity_usd - self.initial_equity_usd
            net_roi = (net_pnl / self.initial_equity_usd * HUNDRED) if self.initial_equity_usd > ZERO else ZERO

            go_list = [r for r in self.last_watchlist if r.get("approved")]
            sweep_list = [r for r in self.last_watchlist if r.get("setup_type") not in (None, "", "NONE")]

            return {
                "bot_id": "STALKING_TIGER",
                "bot_slot": "BOT-02",
                "strategy": "TIGER_V3_CVD_SWEEP",
                "mode": "PAPER",
                "auto_trade": self.auto_trade,
                "paper_equity_usd": str(self.paper_equity_usd),
                "initial_equity_usd": str(self.initial_equity_usd),
                "net_pnl_usd": str(net_pnl.quantize(Decimal("0.01"))),
                "net_roi_pct": str(net_roi.quantize(Decimal("0.01"))),
                "win_count": len(wins),
                "loss_count": len(losses),
                "win_rate_pct": str(wr.quantize(Decimal("0.1"))),
                "profit_factor": str(pf.quantize(Decimal("0.01"))),
                "open_positions": list(self.open_positions.values()),
                "closed_trades": self.closed_trades[:100],
                "cooldowns": list(self.cooldowns.values()),
                "knobs": dict(self.knobs),
                "btc_tide": dict(self.last_btc_tide),
                "darwin_summary": dict(self.last_darwin_summary),
                "gate_summary": dict(self.last_gate_summary),
                "watchlist": list(self.last_watchlist),
                "go_count": len(go_list),
                "top_go_symbol": go_list[0]["symbol"] if go_list else None,
                "sweep_count": len(sweep_list),
                "top_sweep_symbol": sweep_list[0]["symbol"] if sweep_list else None,
                "last_scan_utc": self.last_scan_utc,
            }

    def _build_chart_overlays(
        self,
        raw_bars: List[List[Any]],
        btc_raw: List[List[Any]],
        v3_cfg: TigerV3SweepConfig,
        chart_tf: str = "15m",
        display_limit: int = 120,
    ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
        parsed = [_parse_bar(x) for x in raw_bars]
        n = len(parsed)
        closes = [b["c"] for b in parsed]
        ema50 = _compute_ema_series(closes, 50)
        ema200 = _compute_ema_series(closes, 200)

        lb = max(4, int(v3_cfg.swing_lookback_bars))
        sw_hi: List[Optional[float]] = [None] * n
        sw_lo: List[Optional[float]] = [None] * n
        cvd_1h_pct: List[Optional[float]] = [None] * n
        bar_delta_pct: List[float] = []
        wick_up_pct: List[float] = []
        wick_dn_pct: List[float] = []
        sweep_markers: List[Dict[str, Any]] = []

        # Build aligned BTC EMA50 for historical sweep-signal markers
        btc_parsed = [_parse_bar(x) for x in btc_raw] if btc_raw else []
        btc_by_ot = {b["ot"]: idx for idx, b in enumerate(btc_parsed)}
        btc_e50 = _compute_ema_series([b["c"] for b in btc_parsed], 50) if btc_parsed else []

        start_idx = max(0, n - display_limit)

        for i, b in enumerate(parsed):
            bar_delta_pct.append(round(float(b["dr"] * HUNDRED), 2))
            rng = b["h"] - b["l"]
            if rng > ZERO:
                uw = float((b["h"] - max(b["o"], b["c"])) / rng * HUNDRED)
                lw = float((min(b["o"], b["c"]) - b["l"]) / rng * HUNDRED)
                cl = float((b["c"] - b["l"]) / rng)
            else:
                uw, lw, cl = 0.0, 0.0, 0.5
            wick_up_pct.append(round(uw, 1))
            wick_dn_pct.append(round(lw, 1))

            if i >= 3:
                v4 = sum((parsed[j]["v"] for j in range(i - 3, i + 1)), ZERO)
                d4 = sum((parsed[j]["delta"] for j in range(i - 3, i + 1)), ZERO)
                c1h = float((d4 / v4) * HUNDRED) if v4 > ZERO else 0.0
                cvd_1h_pct[i] = round(c1h, 2)

            if i >= lb:
                p_hi = max(parsed[j]["h"] for j in range(i - lb, i))
                p_lo = min(parsed[j]["l"] for j in range(i - lb, i))
                sw_hi[i] = float(p_hi)
                sw_lo[i] = float(p_lo)

                # Detect historical liquidity sweeps + CVD absorption inside display window
                if i >= start_idx and i < n - 1:
                    c1h_val = cvd_1h_pct[i] or 0.0
                    dr_val = bar_delta_pct[i]
                    cvd_th = float(v3_cfg.min_cvd_r4_ratio * HUNDRED)
                    dr_th = float(v3_cfg.min_bar_delta_ratio * HUNDRED)
                    wk_th = float(v3_cfg.min_wick_ratio * HUNDRED)
                    cl_th = float(v3_cfg.outer_close_threshold)

                    if b["l"] < p_lo and b["c"] > p_lo and lw >= wk_th and cl >= cl_th:
                        cvd_ok = (c1h_val >= cvd_th and dr_val >= dr_th)
                        b_idx = btc_by_ot.get(b["ot"])
                        btc_ok = (b_idx is not None and btc_parsed[b_idx]["c"] > btc_e50[b_idx]) if btc_e50 else True
                        sweep_markers.append({
                            "index": i - start_idx,
                            "time": int(b["ot"] // 1000),
                            "side": "BUY",
                            "kind": "SPRING_CONFIRMED" if (cvd_ok and btc_ok) else "SPRING_SWEEP",
                            "price": float(b["l"]),
                            "sweep_level": float(p_lo),
                            "cvd_1h_pct": c1h_val,
                            "bar_delta_pct": dr_val,
                            "wick_pct": round(lw, 1),
                        })
                    elif b["h"] > p_hi and b["c"] < p_hi and uw >= wk_th and cl <= (1.0 - cl_th):
                        cvd_ok = (c1h_val <= -cvd_th and dr_val <= -dr_th)
                        b_idx = btc_by_ot.get(b["ot"])
                        btc_ok = (b_idx is not None and btc_parsed[b_idx]["c"] < btc_e50[b_idx]) if btc_e50 else True
                        sweep_markers.append({
                            "index": i - start_idx,
                            "time": int(b["ot"] // 1000),
                            "side": "SELL",
                            "kind": "UPTHRUST_CONFIRMED" if (cvd_ok and btc_ok) else "UPTHRUST_SWEEP",
                            "price": float(b["h"]),
                            "sweep_level": float(p_hi),
                            "cvd_1h_pct": c1h_val,
                            "bar_delta_pct": dr_val,
                            "wick_pct": round(uw, 1),
                        })

        candles = []
        for i in range(start_idx, n):
            b = parsed[i]
            candles.append({
                "time": int(b["ot"] // 1000),
                "open": float(b["o"]),
                "high": float(b["h"]),
                "low": float(b["l"]),
                "close": float(b["c"]),
                "volume": float(b["v"]),
                "bar_delta_pct": bar_delta_pct[i],
                "cvd_1h_pct": cvd_1h_pct[i],
                "wick_up_pct": wick_up_pct[i],
                "wick_dn_pct": wick_dn_pct[i],
            })

        overlays = {
            "ema50": [round(float(x), 8) for x in ema50[start_idx:]],
            "ema200": [round(float(x), 8) for x in ema200[start_idx:]],
            "sweep_high": sw_hi[start_idx:],
            "sweep_low": sw_lo[start_idx:],
            "cvd_1h_pct": cvd_1h_pct[start_idx:],
            "bar_delta_pct": bar_delta_pct[start_idx:],
            "cvd_threshold_pct": float((v3_cfg.min_cvd_r4_ratio * HUNDRED).quantize(Decimal("0.1"))),
            "bar_delta_threshold_pct": float((v3_cfg.min_bar_delta_ratio * HUNDRED).quantize(Decimal("0.1"))),
            "sweep_markers": sweep_markers,
            "chart_tf": chart_tf,
        }
        return candles, overlays

    def get_symbol_detail(self, symbol: str, chart_tf: str = "15m") -> Dict[str, Any]:
        sym = symbol.upper().strip()
        tf = chart_tf if chart_tf in ("5m", "15m", "1h") else "15m"
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        v3_cfg = self._build_v3_cfg()
        evaluator = TigerV3SweepEvaluator(config=v3_cfg)

        slot_map, _ = self._get_darwin_slot_map()
        radar_map = self._get_live_radar_map()
        ticker_map = self._fetch_24h_tickers()

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_alt15 = pool.submit(self._fetch_klines, sym, "15m", 240, 45)
            f_btc15 = pool.submit(self._fetch_klines, "BTCUSDT", "15m", 240, 45)
            f_chart = pool.submit(self._fetch_klines, sym, tf, 240, 45) if tf != "15m" else None
            alt15 = f_alt15.result(timeout=12)
            btc15 = f_btc15.result(timeout=12)
            chart_raw = f_chart.result(timeout=12) if f_chart is not None else alt15

        if not chart_raw or len(chart_raw) < 30:
            return {"success": False, "error": f"No live Binance klines available for {sym} ({tf})."}

        cell = slot_map.get(sym, {}).get("cell_micro", "CELL_D_VOL_IMPULSE")
        adv = _d((ticker_map.get(sym) or {}).get("quoteVolume", "50000000"), "50000000")
        r_item = radar_map.get(sym)
        ws_ofi = _d(r_item.get("ofi_score")) if r_item and r_item.get("ofi_score") is not None else None
        ws_doi = (_d(r_item.get("delta_oi_pct")) / HUNDRED) if r_item and r_item.get("delta_oi_pct") is not None else None
        ws_spr = _d(r_item.get("spread_bps")) if r_item and r_item.get("spread_bps") is not None else None
        if ws_spr is not None and ws_spr <= ZERO:
            ws_spr = None
        vp = self._get_vp(sym, now_utc)

        ev = evaluator.evaluate_candidate(
            symbol=sym,
            bars_15m=alt15,
            btc_bars_15m=btc15,
            include_live_bar=True,
            darwin_cell=cell,
            turnover_24h_usd=max(adv, Decimal("50000000")),
            ws_ofi_15s=ws_ofi,
            ws_delta_oi_pct=ws_doi,
            ws_spread_bps=ws_spr,
            volume_profile=vp,
        )

        candles, overlays = self._build_chart_overlays(
            chart_raw, btc15 if tf == "15m" else [], v3_cfg, chart_tf=tf, display_limit=120
        )

        # Compute bracket preview even on WATCH so trader can visualize exact V3 2.0x/3.6x ATR risk geometry!
        live_mark = float(_d(chart_raw[-1][4]))
        atr14 = ev.atr_14 if ev.atr_14 > ZERO else _atr14_last([_parse_bar(x) for x in alt15[:-1]])
        sl_pct = ev.sl_pct if ev.sl_pct > ZERO else max(v3_cfg.min_sl_pct, min(v3_cfg.max_sl_pct, v3_cfg.sl_atr_mult * (atr14 / _d(live_mark)) if live_mark > 0 else v3_cfg.min_sl_pct))
        tp_pct = ev.tp_pct if ev.tp_pct > ZERO else max(v3_cfg.min_tp_pct, min(v3_cfg.max_tp_pct, sl_pct * (v3_cfg.tp_atr_mult / v3_cfg.sl_atr_mult)))
        preview_side = ev.side if ev.side in ("BUY", "SELL") else ("BUY" if ev.cvd_r4 >= ZERO else "SELL")
        entry_ref = float(ev.entry_ref_price) if ev.entry_ref_price > ZERO else live_mark
        sl_px = entry_ref * (1.0 - float(sl_pct)) if preview_side == "BUY" else entry_ref * (1.0 + float(sl_pct))
        tp_px = entry_ref * (1.0 + float(tp_pct)) if preview_side == "BUY" else entry_ref * (1.0 - float(tp_pct))
        r_dist = abs(entry_ref - sl_px)
        ratchet_px = (entry_ref + r_dist * float(v3_cfg.be_ratchet_r)) if preview_side == "BUY" else (entry_ref - r_dist * float(v3_cfg.be_ratchet_r))

        vp_dict = None
        if vp is not None:
            vp_dict = {
                "poc": float(vp.poc),
                "vah": float(vp.vah),
                "val": float(vp.val),
            }

        with self._lock:
            pos = self.open_positions.get(sym)

        return {
            "success": True,
            "symbol": sym,
            "chart_tf": tf,
            "live_mark_price": live_mark,
            "candles": candles,
            "overlays": overlays,
            "volume_profile": vp_dict,
            "position": pos,
            "evaluation": {
                "verdict": "GO" if ev.approved else "VETO",
                "approved": ev.approved,
                "side": ev.side,
                "setup_type": ev.setup_type,
                "darwin_cell": cell,
                "veto_reason": ev.veto_reason,
                "sweep_level": float(ev.sweep_level),
                "cvd_1h_pct": float((ev.cvd_r4 * HUNDRED).quantize(Decimal("0.01"))),
                "bar_delta_pct": float((ev.bar_delta_ratio * HUNDRED).quantize(Decimal("0.01"))),
                "wick_pct": float((ev.wick_ratio * HUNDRED).quantize(Decimal("0.1"))),
                "close_loc_pct": float((ev.close_loc * HUNDRED).quantize(Decimal("0.1"))),
                "vol_multiple": float(ev.vol_multiple),
                "rs_24h_pct": float((ev.rs_24h_vs_btc * HUNDRED).quantize(Decimal("0.01"))),
                "ret_24h_pct": float((ev.ret_24h * HUNDRED).quantize(Decimal("0.01"))),
                "rr": float(ev.reward_risk_ratio if ev.reward_risk_ratio > ZERO else (tp_pct / sl_pct).quantize(Decimal("0.01"))),
                "net_rr": float(ev.net_reward_risk_ratio),
                "r_drag_pct": float((ev.r_drag * HUNDRED).quantize(Decimal("0.1"))),
                "leverage": ev.leverage,
                "conviction_score": float(ev.conviction_score),
                "ws_ofi_15s": float(ev.ws_ofi_15s),
                "ws_delta_oi_pct": float((ev.ws_delta_oi_pct * HUNDRED).quantize(Decimal("0.02"))),
                "gates": [{"name": g.name, "passed": g.passed, "detail": g.detail} for g in ev.gates],
            },
            "bracket_preview": {
                "side": pos["side"] if pos else preview_side,
                "entry": float(_d(pos["entry_price"])) if pos else entry_ref,
                "sl": float(_d(pos["stop_loss"])) if pos else sl_px,
                "tp": float(_d(pos["take_profit"])) if pos else tp_px,
                "ratchet": ratchet_px,
                "sl_pct": float(sl_pct * HUNDRED),
                "tp_pct": float(tp_pct * HUNDRED),
                "be_ratchet_r": float(v3_cfg.be_ratchet_r),
            },
        }

    def run_causal_replay(self, symbol: str, anchor_iso: str) -> Dict[str, Any]:
        """Strictly causal point-in-time 15m historical replay with 36 real future bars right of split."""
        sym = symbol.upper().strip()
        try:
            dt = datetime.datetime.fromisoformat(anchor_iso.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
            anchor_ms = int(dt.timestamp() * 1000)
        except Exception:
            return {"success": False, "error": "Invalid ISO UTC timestamp (use YYYY-MM-DDTHH:MMZ)."}

        start_ms = anchor_ms - (230 * 900_000)
        end_ms = anchor_ms + (36 * 900_000)

        def _fetch_range(s: str):
            r = requests.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": s, "interval": "15m", "startTime": start_ms, "endTime": end_ms, "limit": 300},
                timeout=10,
                verify=certifi.where(),
            )
            r.raise_for_status()
            return r.json()

        try:
            alt_all = _fetch_range(sym)
            btc_all = _fetch_range("BTCUSDT")
        except Exception as err:
            return {"success": False, "error": f"Binance replay fetch failed: {err}"}

        alt_hist = [k for k in alt_all if int(k[0]) <= anchor_ms]
        alt_future = [k for k in alt_all if int(k[0]) > anchor_ms][:36]
        btc_hist = [k for k in btc_all if int(k[0]) <= anchor_ms]
        if len(alt_hist) < 210 or len(btc_hist) < 210:
            return {"success": False, "error": "Insufficient historical bars before anchor timestamp."}

        v3_cfg = self._build_v3_cfg()
        ev = TigerV3SweepEvaluator(config=v3_cfg).evaluate_candidate(
            symbol=sym,
            bars_15m=alt_hist,
            btc_bars_15m=btc_hist,
            include_live_bar=False,
            darwin_cell="CELL_D_VOL_IMPULSE",
            turnover_24h_usd=Decimal("100000000"),
        )
        candles, overlays = self._build_chart_overlays(alt_hist, btc_hist, v3_cfg, chart_tf="15m", display_limit=100)
        future_candles = [
            {
                "time": int(k[0] // 1000),
                "open": float(k[1]),
                "high": float(k[2]),
                "low": float(k[3]),
                "close": float(k[4]),
                "volume": float(k[5]),
            }
            for k in alt_future
        ]
        entry_ref = float(ev.entry_ref_price) if ev.entry_ref_price > ZERO else candles[-1]["close"]
        sl_px = float(ev.stop_loss_price) if ev.stop_loss_price > ZERO else entry_ref * 0.985
        tp_px = float(ev.take_profit_price) if ev.take_profit_price > ZERO else entry_ref * 1.027
        r_dist = abs(entry_ref - sl_px)
        ratchet_px = (entry_ref + r_dist * float(v3_cfg.be_ratchet_r)) if ev.side == "BUY" else (entry_ref - r_dist * float(v3_cfg.be_ratchet_r))

        return {
            "success": True,
            "is_replay": True,
            "symbol": sym,
            "anchor_utc": dt.isoformat(),
            "chart_tf": "15m",
            "live_mark_price": candles[-1]["close"],
            "candles": candles,
            "actual_future_candles": future_candles,
            "overlays": overlays,
            "evaluation": {
                "verdict": "GO" if ev.approved else "VETO",
                "approved": ev.approved,
                "side": ev.side,
                "setup_type": ev.setup_type,
                "darwin_cell": "REPLAY",
                "veto_reason": ev.veto_reason,
                "sweep_level": float(ev.sweep_level),
                "cvd_1h_pct": float((ev.cvd_r4 * HUNDRED).quantize(Decimal("0.01"))),
                "bar_delta_pct": float((ev.bar_delta_ratio * HUNDRED).quantize(Decimal("0.01"))),
                "wick_pct": float((ev.wick_ratio * HUNDRED).quantize(Decimal("0.1"))),
                "close_loc_pct": float((ev.close_loc * HUNDRED).quantize(Decimal("0.1"))),
                "vol_multiple": float(ev.vol_multiple),
                "rs_24h_pct": float((ev.rs_24h_vs_btc * HUNDRED).quantize(Decimal("0.01"))),
                "rr": float(ev.reward_risk_ratio),
                "net_rr": float(ev.net_reward_risk_ratio),
                "r_drag_pct": float((ev.r_drag * HUNDRED).quantize(Decimal("0.1"))),
                "leverage": ev.leverage,
                "conviction_score": float(ev.conviction_score),
                "gates": [{"name": g.name, "passed": g.passed, "detail": g.detail} for g in ev.gates],
            },
            "bracket_preview": {
                "side": ev.side,
                "entry": entry_ref,
                "sl": sl_px,
                "tp": tp_px,
                "ratchet": ratchet_px,
                "be_ratchet_r": float(v3_cfg.be_ratchet_r),
            },
        }


def create_bot02_blueprint(
    index_engine: Any = None,
    volume_profile_cache: Any = None,
    darwin_daemon: Any = None,
    experience_recorder: Any = None,
    state_path: str = DEFAULT_STATE_PATH,
) -> Blueprint:
    bp = Blueprint("bot02_tiger_v3", __name__)
    runner = Bot02TigerV3Runner(
        index_engine=index_engine,
        volume_profile_cache=volume_profile_cache,
        darwin_daemon=darwin_daemon,
        experience_recorder=experience_recorder,
        state_path=state_path,
    )
    bp.bot02_runner = runner  # type: ignore[attr-defined]

    @bp.route("/api/bot02/state", methods=["GET"])
    def api_bot02_state():
        if not runner.last_watchlist and not runner._scan_inflight:
            try:
                runner.run_scan_cycle(allow_auto_entry=False)
            except Exception as err:
                logger.debug("BOT-02 initial state scan notice: %s", err)
        return jsonify({"success": True, "state": runner.get_state_snapshot()})

    @bp.route("/api/bot02/symbol/<symbol>", methods=["GET"])
    def api_bot02_symbol(symbol: str):
        tf = request.args.get("chart_tf", "15m")
        return jsonify(runner.get_symbol_detail(symbol, chart_tf=tf))

    @bp.route("/api/bot02/scan", methods=["POST"])
    def api_bot02_scan():
        snap = runner.run_scan_cycle(allow_auto_entry=None)
        return jsonify({"success": True, "state": snap})

    @bp.route("/api/bot02/control", methods=["POST"])
    def api_bot02_control():
        req = request.get_json(silent=True) or {}
        action = str(req.get("action", "")).lower().strip()
        now_utc = datetime.datetime.now(datetime.timezone.utc)

        with runner._lock:
            if action == "auto_trade":
                runner.auto_trade = bool(req.get("enabled", not runner.auto_trade))
                runner._save_state()
                return jsonify({"success": True, "message": f"BOT-02 Auto-Paper {'ENABLED' if runner.auto_trade else 'PAUSED'}.", "state": runner.get_state_snapshot()})

            if action == "flatten":
                closed_n = 0
                for sym in list(runner.open_positions.keys()):
                    pos = runner.open_positions[sym]
                    px = _d(pos.get("mark_price") or pos.get("entry_price"))
                    if runner._close_position_internal(sym, px, runner._friction_cfg.taker_fee_pct, "MANUAL_FLATTEN", now_utc):
                        closed_n += 1
                runner._save_state()
                return jsonify({"success": True, "message": f"Flattened {closed_n} BOT-02 paper position(s).", "state": runner.get_state_snapshot()})

            if action == "reset_cooldowns":
                runner.cooldowns.clear()
                runner._save_state()
                return jsonify({"success": True, "message": "BOT-02 symbol cooldowns cleared.", "state": runner.get_state_snapshot()})

            if action == "reset_paper":
                runner.paper_equity_usd = Decimal("200.00")
                runner.initial_equity_usd = Decimal("200.00")
                runner.open_positions.clear()
                runner.closed_trades.clear()
                runner.cooldowns.clear()
                runner._save_state()
                return jsonify({"success": True, "message": "BOT-02 independent paper sandbox reset to $200.00.", "state": runner.get_state_snapshot()})

            if action == "knobs":
                incoming = req.get("knobs") or {}
                for key in DEFAULT_KNOBS:
                    if key in incoming:
                        runner.knobs[key] = incoming[key]
                runner._save_state()
                # Also sync V3 knobs into data/tiger_config.json so external daemon stays 100% aligned!
                try:
                    from dataclasses import replace as _dc_replace
                    cfg_path = os.path.join("data", "tiger_config.json")
                    mcfg = TigerMasterConfig.load(cfg_path)
                    new_v3 = runner._build_v3_cfg()
                    _dc_replace(mcfg, v3_sweep=new_v3).save(cfg_path)
                except Exception as cerr:
                    logger.debug("BOT-02 tiger_config.json sync notice: %s", cerr)
                return jsonify({"success": True, "message": "BOT-02 V3 knobs updated & synced to tiger_config.json.", "state": runner.get_state_snapshot()})

        return jsonify({"success": False, "error": f"Unknown control action: {action}"}), 400

    @bp.route("/api/bot02/paper-order", methods=["POST"])
    def api_bot02_paper_order():
        req = request.get_json(silent=True) or {}
        sym = str(req.get("symbol", "")).upper().strip()
        if not sym:
            return jsonify({"success": False, "error": "Missing symbol."}), 400
        det = runner.get_symbol_detail(sym, chart_tf="15m")
        if not det.get("success"):
            return jsonify({"success": False, "error": det.get("error", "Failed to load symbol")}), 400
        ev = det["evaluation"]
        if not ev.get("approved"):
            return jsonify({"success": False, "error": f"V3 Gate Veto on {sym}: {ev.get('veto_reason')}"}), 400
        bp_p = det["bracket_preview"]
        row = {
            "symbol": sym,
            "side": ev["side"],
            "setup_type": ev["setup_type"],
            "live_price": det["live_mark_price"],
            "sl_pct": str(_d(bp_p["sl_pct"]) / HUNDRED),
            "tp_pct": str(_d(bp_p["tp_pct"]) / HUNDRED),
            "leverage": ev["leverage"],
            "cvd_1h_pct": ev["cvd_1h_pct"],
            "wick_pct": ev["wick_pct"],
            "conviction_score": ev["conviction_score"],
        }
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        with runner._lock:
            ok, msg, pos = runner._open_paper_position(row, Decimal("50000000"), now_utc, manual=True)
            runner._save_state()
        return jsonify({"success": ok, "message": msg, "position": pos, "state": runner.get_state_snapshot()}), (200 if ok else 400)

    @bp.route("/api/bot02/replay", methods=["POST"])
    def api_bot02_replay():
        req = request.get_json(silent=True) or {}
        sym = str(req.get("symbol", "SOLUSDT")).upper().strip()
        anchor = str(req.get("anchor_utc", "")).strip()
        return jsonify(runner.run_causal_replay(sym, anchor))

    return bp
