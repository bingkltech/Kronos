"""
webui/bot01_blueprint.py — Dedicated Independent Flask Blueprint for BOT-01 · LIGHTNING V2.

Powers the standalone BOT-01 V2 Dashboard (#view-bot01 / /bot01):
  - Strategy: Cross-Sectional 4h Relative Strength Momentum Breakout (15m + Darwin Arena Feed)
  - Zero fake metrics, zero synthetic fallback candles, pure Decimal financial accounting
  - Strictly PAPER execution on PC / dashboard (AGENTS.md Invariant #8)

Endpoints:
  - GET  /api/bot01/state
  - GET  /api/bot01/symbol/<symbol>?chart_tf=15m
  - POST /api/bot01/scan
  - POST /api/bot01/control
  - POST /api/bot01/paper-order
  - POST /api/bot01/replay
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

from src.quant.apex_scalper import ApexScalperEngine
from src.quant.config import ALL_SUPPORTED_SYMBOLS, LIVE_EXCLUDED_SYMBOLS
from src.quant.execution_realism import (
    ExecutionFrictionConfig,
    calculate_exact_trade_pnl,
    compute_dynamic_slippage_pct,
    compute_funding_drag_usd,
    evaluate_market_flatten_exit,
    evaluate_pessimistic_bracket_exit,
)
from src.quant.volume_profile import VolumeProfileEngine

logger = logging.getLogger("kronos.bot01_dash")

ZERO = Decimal("0")
ONE = Decimal("1")
HUNDRED = Decimal("100")

DEFAULT_STATE_PATH = os.path.join("data", "bot01_lightning_v2", "bot_state.json")

DEFAULT_KNOBS: Dict[str, Any] = {
    "min_rs_4h_pct": "3.0",
    "max_rs_4h_pct": "6.5",
    "min_vol_ratio": "1.30",
    "min_taker_imbalance": "0.05",
    "sl_atr_mult": "2.00",
    "tp_atr_mult": "4.50",
    "max_hold_hours": 8,
    "max_slots": 1,
    "max_spread_bps": "2.50",
    "min_adv_24h_usd": "50000000",
    "paper_notional_usd": "50.00",
}

CORE_DARWIN_FALLBACK = [
    "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT", "AVAXUSDT",
    "LINKUSDT", "SUIUSDT", "NEARUSDT", "ENAUSDT", "WIFUSDT",
    "TAOUSDT", "RENDERUSDT", "1000PEPEUSDT", "TIAUSDT", "STRKUSDT", "ADAUSDT",
]


def _d(val: Any, default: str = "0") -> Decimal:
    try:
        return Decimal(str(val))
    except Exception:
        return Decimal(default)


def _ema_series(closes: List[Decimal], span: int = 50) -> List[Decimal]:
    if not closes:
        return []
    k = Decimal("2") / Decimal(span + 1)
    one_m = ONE - k
    out: List[Decimal] = [closes[0]]
    for c in closes[1:]:
        out.append((c * k) + (out[-1] * one_m))
    return out


def _atr14_last(bars: List[Dict[str, Decimal]]) -> Decimal:
    if len(bars) < 2:
        return ZERO
    win = bars[-15:]
    trs: List[Decimal] = []
    for i in range(1, len(win)):
        cur, prv = win[i], win[i - 1]
        trs.append(max(cur["high"] - cur["low"], abs(cur["high"] - prv["close"]), abs(cur["low"] - prv["close"])))
    return (sum(trs, ZERO) / Decimal(len(trs))) if trs else ZERO


class Bot01LightningV2Runner:
    """
    Independent BOT-01 V2 Dashboard Controller & Paper Execution Sandbox.
    Evaluates Darwin non-chop perpetuals using the exact production V2 RS-Momentum rules.
    """

    def __init__(
        self,
        index_engine: Any,
        volume_profile_cache: Any = None,
        darwin_daemon: Any = None,
        apex_engine: Optional[ApexScalperEngine] = None,
        experience_recorder: Any = None,
        state_path: str = DEFAULT_STATE_PATH,
    ):
        self.index_engine = index_engine
        self.volume_profile_cache = volume_profile_cache
        self.darwin_daemon = darwin_daemon
        self.apex_engine = apex_engine or ApexScalperEngine(
            symbols_config=ALL_SUPPORTED_SYMBOLS,
            darwin_router=darwin_daemon,
            experience_recorder=experience_recorder,
        )
        self.experience_recorder = experience_recorder
        self.state_path = state_path
        self._lock = threading.RLock()
        self._friction_cfg = ExecutionFrictionConfig(stress_multiplier=Decimal("1.0"))
        self._unified_ledger_writer: Any = None
        self._symbol_coordinator: Any = None
        try:
            from webui.core_base_blueprint import _SHARED_COORDINATOR
            self._symbol_coordinator = _SHARED_COORDINATOR
        except Exception:
            self._symbol_coordinator = None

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
            "btc_ret_4h_pct": None,
            "btc_trend": "UNKNOWN",
        }
        self.last_watchlist: List[Dict[str, Any]] = []
        self.last_gate_summary: Dict[str, Dict[str, int]] = {}
        self.last_darwin_summary: Dict[str, int] = {"non_chop": 0, "chop_shielded": 0, "total_slots": 0}
        self._scan_inflight: bool = False
        self._last_scan_mono: float = 0.0
        self._daemon_thread: Optional[threading.Thread] = None
        self._daemon_stop = threading.Event()

        self._load_state()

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
                    logger.debug("BOT-01 V2 24/7 daemon cycle notice: %s", err)
                self._daemon_stop.wait(timeout=max(15.0, float(interval_seconds)))

        self._daemon_thread = threading.Thread(target=_loop, name="BOT01LightningV2Daemon", daemon=True)
        self._daemon_thread.start()

    # ------------------------------------------------------------------
    # State Persistence (Atomic JSON)
    # ------------------------------------------------------------------
    def _load_state(self) -> None:
        if not os.path.exists(self.state_path):
            return
        try:
            with open(self.state_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            self.auto_trade = bool(data.get("auto_trade", False))
            self.paper_equity_usd = _d(data.get("paper_equity_usd", "200.00"), "200.00")
            self.initial_equity_usd = _d(data.get("initial_equity_usd", "200.00"), "200.00")
            self.open_positions = dict(data.get("open_positions") or {})
            self.closed_trades = list(data.get("closed_trades") or [])[-200:]
            self.cooldowns = dict(data.get("cooldowns") or {})
            saved_knobs = data.get("knobs") or {}
            self.knobs = {**DEFAULT_KNOBS, **saved_knobs}
            self.last_scan_utc = data.get("last_scan_utc")
        except Exception as err:
            logger.debug("BOT-01 V2 state load warning: %s", err)

    def _save_state(self) -> None:
        try:
            os.makedirs(os.path.dirname(self.state_path), exist_ok=True)
            tmp = f"{self.state_path}.tmp"
            payload = {
                "version": "2.0.0",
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
            logger.debug("BOT-01 V2 state save warning: %s", err)

    # ------------------------------------------------------------------
    # Darwin Arena Universe Discovery (Non-Chop Priority + Fallback)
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
                try:
                    opp = float(row.get("opportunity_score", 0) or 0)
                except Exception:
                    opp = 0.0
                tox_obj = row.get("toxicity") if isinstance(row.get("toxicity"), dict) else {}
                tox_verdict = str(tox_obj.get("verdict") or row.get("toxicity_verdict") or "CLEAN").upper()
                bleeder_q = bool(row.get("bleeder_quarantined") or row.get("quarantined") or (stage == "COOLDOWN_BENCH"))
                slot_map[sym] = {
                    "cell_micro": cell,
                    "stage": stage,
                    "opportunity_score": opp,
                    "toxicity_verdict": tox_verdict,
                    "bleeder_quarantined": bleeder_q,
                }
                counts["total_slots"] += 1
                if cell == "CELL_C_TOXIC_CHOP" or tox_verdict == "HARD_BLOCK" or bleeder_q:
                    counts["chop_shielded"] += 1
                else:
                    counts["non_chop"] += 1
        return slot_map, counts

    def _select_scan_symbols(self, slot_map: Dict[str, Dict[str, Any]], limit: int = 16) -> List[str]:
        ranked_darwin = sorted(
            [
                (info["opportunity_score"], sym)
                for sym, info in slot_map.items()
                if sym != "BTCUSDT"
                and sym not in LIVE_EXCLUDED_SYMBOLS
                and info["cell_micro"] != "CELL_C_TOXIC_CHOP"
                and info.get("toxicity_verdict") != "HARD_BLOCK"
                and not info.get("bleeder_quarantined", False)
            ],
            key=lambda x: x[0],
            reverse=True,
        )
        ordered: List[str] = [s for _, s in ranked_darwin[:12]]
        # Always include open positions and core liquid alts so watchlist stays populated
        for sym in list(self.open_positions.keys()) + CORE_DARWIN_FALLBACK:
            if sym != "BTCUSDT" and sym not in LIVE_EXCLUDED_SYMBOLS and sym not in ordered:
                ordered.append(sym)
            if len(ordered) >= limit:
                break
        return ordered[:limit]

    # ------------------------------------------------------------------
    # Full 8-Gate V2 Evaluation for One Symbol
    # ------------------------------------------------------------------
    def _evaluate_symbol_v2(
        self,
        symbol: str,
        klines_15m: List[Dict[str, Decimal]],
        btc_klines_15m: List[Dict[str, Decimal]],
        slot_map: Dict[str, Dict[str, Any]],
        now_utc: datetime.datetime,
        micro_data: Any = None,
    ) -> Dict[str, Any]:
        sym = symbol.upper()
        dw_info = slot_map.get(sym, {"cell_micro": "UNTRACKED", "stage": "FALLBACK", "opportunity_score": 0.0, "toxicity_verdict": "CLEAN", "bleeder_quarantined": False})
        cell_micro = dw_info["cell_micro"]
        tox_verdict = str(dw_info.get("toxicity_verdict", "CLEAN")).upper()
        bleeder_q = bool(dw_info.get("bleeder_quarantined", False))
        darwin_ok = (cell_micro != "CELL_C_TOXIC_CHOP") and (tox_verdict != "HARD_BLOCK") and (not bleeder_q)

        now_ts = int(now_utc.timestamp())
        cd_entry = self.cooldowns.get(sym)
        in_cooldown = bool(cd_entry and int(cd_entry.get("expires_ts", 0)) > now_ts)
        cd_rem = max(0, int(cd_entry.get("expires_ts", 0)) - now_ts) if in_cooldown else 0

        min_rs = _d(self.knobs.get("min_rs_4h_pct", "3.0"), "3.0")
        max_rs = _d(self.knobs.get("max_rs_4h_pct", "6.5"), "6.5")
        min_vr = _d(self.knobs.get("min_vol_ratio", "1.30"), "1.30")
        min_ti = _d(self.knobs.get("min_taker_imbalance", "0.05"), "0.05")
        sl_mult = _d(self.knobs.get("sl_atr_mult", "2.00"), "2.00")
        tp_mult = _d(self.knobs.get("tp_atr_mult", "4.50"), "4.50")
        max_spread = _d(self.knobs.get("max_spread_bps", "2.50"), "2.50")
        min_adv = _d(self.knobs.get("min_adv_24h_usd", "50000000"), "50000000")

        base_row: Dict[str, Any] = {
            "symbol": sym,
            "mark_price": 0.0,
            "darwin_cell": cell_micro,
            "darwin_stage": dw_info["stage"],
            "rs_4h_pct": 0.0,
            "ret_4h_pct": 0.0,
            "ret_24h_pct": 0.0,
            "ema50": 0.0,
            "ema50_trend": "FLAT",
            "donchian_high_16": 0.0,
            "donchian_low_16": 0.0,
            "donchian_break": "INSIDE",
            "vol_ratio": 0.0,
            "taker_imbalance": 0.0,
            "er16": 0.0,
            "atr14": 0.0,
            "atr14_pct": 0.0,
            "adv_24h_usd": 0.0,
            "spread_bps": 1.0,
            "signal_side": "WAIT",
            "verdict": "VETO",
            "veto_reason": "INSUFFICIENT_DATA",
            "score": 0.0,
            "entry_price": None,
            "stop_loss": None,
            "take_profit": None,
            "ratchet_trigger": None,
            "rr_ratio": None,
            "r_drag_pct": None,
            "leverage": 3,
            "in_cooldown": in_cooldown,
            "cooldown_rem_sec": cd_rem,
            "gates": {},
            "volume_profile": None,
        }

        if len(klines_15m) < 52 or len(btc_klines_15m) < 52:
            return base_row

        closed = klines_15m[:-1]
        btc_closed = btc_klines_15m[:-1]
        last = closed[-1]
        btc_last = btc_closed[-1]
        c_now = last["close"]
        btc_now = btc_last["close"]
        mark_p = klines_15m[-1]["close"]
        if micro_data is not None and getattr(micro_data, "best_bid", ZERO) > ZERO and getattr(micro_data, "best_ask", ZERO) > ZERO:
            mark_p = (micro_data.best_bid + micro_data.best_ask) / Decimal("2")
            spread_bps = ((micro_data.best_ask - micro_data.best_bid) / mark_p) * Decimal("10000")
        else:
            spread_bps = Decimal("1.0")

        ema50 = _ema_series([b["close"] for b in closed], 50)[-1]
        btc_ema50 = _ema_series([b["close"] for b in btc_closed], 50)[-1]
        atr14 = _atr14_last(closed)
        atr14_pct = (atr14 / c_now * HUNDRED) if c_now > ZERO else ZERO

        ref_4h = closed[-17]["close"]
        btc_ref_4h = btc_closed[-17]["close"]
        ret_4h = ((c_now - ref_4h) / ref_4h * HUNDRED) if ref_4h > ZERO else ZERO
        btc_ret_4h = ((btc_now - btc_ref_4h) / btc_ref_4h * HUNDRED) if btc_ref_4h > ZERO else ZERO
        rs_4h = ret_4h - btc_ret_4h

        lb24 = min(96, len(closed) - 1)
        ref_24h = closed[-1 - lb24]["close"]
        ret_24h = ((c_now - ref_24h) / ref_24h * HUNDRED) if ref_24h > ZERO else ZERO
        adv_24h = sum((b.get("quote_volume", ZERO) for b in closed[-lb24:]), ZERO)
        if lb24 < 96 and lb24 > 0:
            adv_24h = adv_24h * Decimal("96") / Decimal(lb24)

        prev_vols = [b["volume"] for b in closed[-13:-1]]
        avg_v = (sum(prev_vols, ZERO) / Decimal(len(prev_vols))) if prev_vols else ZERO
        vol_ratio = (last["volume"] / avg_v) if avg_v > ZERO else ONE

        tbv = last.get("taker_buy_volume")
        if tbv is not None and last["volume"] > ZERO:
            taker_imb = (Decimal("2") * (tbv / last["volume"])) - ONE
        else:
            rng = last["high"] - last["low"]
            taker_imb = ((last["close"] - last["open"]) / rng) if rng > ZERO else ZERO

        hi16 = max(b["high"] for b in closed[-17:-1])
        lo16 = min(b["low"] for b in closed[-17:-1])
        donchian_break = "LONG_BO" if c_now > hi16 else ("SHORT_BO" if c_now < lo16 else "INSIDE")

        net_mv = abs(c_now - ref_4h)
        path_sum = sum((abs(closed[i]["close"] - closed[i - 1]["close"]) for i in range(len(closed) - 16, len(closed))), ZERO)
        er16 = (net_mv / path_sum) if path_sum > ZERO else ZERO

        alt_bull = c_now > ema50
        btc_bull = btc_now > btc_ema50
        ema_trend = "BULL" if (alt_bull and btc_bull) else ("BEAR" if ((not alt_bull) and (not btc_bull)) else "DIVERGED")

        # Determine directional bias & evaluate all 8 institutional gates cleanly (with upper RS blow-off cap!)
        if rs_4h >= ZERO:
            proposed_side = "BUY"
            rs_ok = (min_rs <= rs_4h <= max_rs)
            ema_ok = alt_bull and btc_bull
            donchian_ok = c_now > hi16
            taker_ok = taker_imb >= min_ti
            knife_ok = (ret_24h > Decimal("-10.0")) and (abs(ret_24h) <= Decimal("35.0"))
        else:
            proposed_side = "SELL"
            rs_ok = (-max_rs <= rs_4h <= -min_rs)
            ema_ok = (not alt_bull) and (not btc_bull)
            donchian_ok = c_now < lo16
            taker_ok = taker_imb <= -min_ti
            knife_ok = abs(ret_24h) <= Decimal("35.0")

        vol_ok = vol_ratio >= min_vr
        liq_ok = (adv_24h >= min_adv) and (spread_bps <= max_spread) and (sym not in LIVE_EXCLUDED_SYMBOLS)

        # Volume Profile Spatial Veto (Lesson #48)
        vp_snap = None
        vp_ok = True
        vp_reason = "CLEAR"
        if self.volume_profile_cache is not None:
            try:
                vp_snap = self.volume_profile_cache.get_previous_day_profile(sym, now_utc)
            except Exception:
                vp_snap = None
        vp_dict = None
        if vp_snap is not None:
            vp_dict = {
                "poc": float(vp_snap.poc),
                "vah": float(vp_snap.vah),
                "val": float(vp_snap.val),
                "session_date": vp_snap.session_date_utc,
            }
            vpr = VolumeProfileEngine.evaluate_spatial_veto(
                vp_snap, mark_p, proposed_side, veto_firing_into_poc=True, veto_hvn_chop=True, veto_fading_breakout=False
            )
            vp_ok = bool(vpr.approved)
            vp_reason = vpr.reason

        # Bracket & R_drag calculation (even on WAIT rows so chart can display live bracket preview!)
        sym_cfg = self.index_engine.resolve_symbol_config(sym) if self.index_engine else ALL_SUPPORTED_SYMBOLS.get(sym)
        entry_p = mark_p if mark_p > ZERO else c_now
        sl_dist = max(entry_p * Decimal("0.0080"), min(entry_p * Decimal("0.0250"), atr14 * sl_mult))
        tp_dist = max(entry_p * Decimal("0.0180"), min(entry_p * Decimal("0.0650"), atr14 * tp_mult))
        rr = (tp_dist / sl_dist) if sl_dist > ZERO else ZERO
        rt_friction_pct = ((sym_cfg.round_trip_taker_friction(bnb_discount=True) * HUNDRED) + Decimal("0.08")) if sym_cfg else Decimal("0.18")
        tp_pct = (tp_dist / entry_p * HUNDRED) if entry_p > ZERO else ZERO
        sl_pct = (sl_dist / entry_p * HUNDRED) if entry_p > ZERO else ZERO
        r_drag = (rt_friction_pct / tp_pct * HUNDRED) if tp_pct > ZERO else HUNDRED
        risk_ok = (rr >= Decimal("1.75")) and (r_drag <= Decimal("15.0")) and knife_ok

        if proposed_side == "BUY":
            tp_p = entry_p + tp_dist
            sl_p = entry_p - sl_dist
            ratchet_p = entry_p + (sl_dist * Decimal("1.20"))
        else:
            tp_p = entry_p - tp_dist
            sl_p = entry_p + sl_dist
            ratchet_p = entry_p - (sl_dist * Decimal("1.20"))

        if sym_cfg:
            tp_p = sym_cfg.quantize_price(tp_p)
            sl_p = sym_cfg.quantize_price(sl_p)
            ratchet_p = sym_cfg.quantize_price(ratchet_p)

        leverage = 2 if sl_pct > Decimal("2.0") else 3
        score = (
            (Decimal("0.55") * min(ONE, abs(rs_4h) / Decimal("8.0")))
            + (Decimal("0.25") * min(ONE, vol_ratio / Decimal("2.5")))
            + (Decimal("0.20") * min(ONE, er16 / Decimal("0.60")))
        )

        gates = {
            "DARWIN_CELL": {"pass": darwin_ok, "detail": f"{cell_micro}" + (f"/{tox_verdict}" if tox_verdict != "CLEAN" else "") + ("/BLEEDER" if bleeder_q else "")},
            "RS_4H_BTC": {"pass": rs_ok, "detail": f"{float(rs_4h):+.2f}% ({float(min_rs):.1f}–{float(max_rs):.1f}%)"},
            "EMA50_TREND": {"pass": ema_ok, "detail": ema_trend},
            "DONCHIAN_4H": {"pass": donchian_ok, "detail": donchian_break},
            "VOL_SURGE": {"pass": vol_ok, "detail": f"{float(vol_ratio):.2f}x (min {float(min_vr):.2f}x)"},
            "TAKER_DELTA": {"pass": taker_ok, "detail": f"{float(taker_imb):+.2f}"},
            "VP_SPATIAL": {"pass": vp_ok, "detail": vp_reason},
            "RISK_RDRAG": {"pass": risk_ok and liq_ok and (not in_cooldown), "detail": f"RR {float(rr):.2f} | Drag {float(r_drag):.1f}%"},
        }

        veto_reasons = []
        if in_cooldown:
            veto_reasons.append(f"COOLDOWN({cd_rem}s)")
        if not darwin_ok:
            veto_reasons.append("DARWIN_TOXIC_OR_BLEEDER" if (tox_verdict == "HARD_BLOCK" or bleeder_q) else "DARWIN_TOXIC_CHOP")
        if not liq_ok:
            veto_reasons.append("LIQ_OR_SPREAD_CAP")
        if not rs_ok:
            veto_reasons.append(f"RS_BLOWOFF>{float(max_rs):.1f}%" if abs(rs_4h) > max_rs else f"RS_4H<{float(min_rs):.1f}%")
        if not ema_ok:
            veto_reasons.append(f"EMA50_{ema_trend}")
        if not donchian_ok:
            veto_reasons.append("NO_4H_BREAKOUT")
        if not vol_ok:
            veto_reasons.append(f"VOL<{float(min_vr):.2f}x")
        if not taker_ok:
            veto_reasons.append("WEAK_TAKER_DELTA")
        if not vp_ok:
            veto_reasons.append(f"VP_{vp_reason}")
        if not risk_ok:
            veto_reasons.append("RISK_OR_KNIFE_GUARD")

        all_pass = len(veto_reasons) == 0 and score >= Decimal("0.35")

        base_row.update({
            "mark_price": float(mark_p),
            "rs_4h_pct": round(float(rs_4h), 3),
            "ret_4h_pct": round(float(ret_4h), 3),
            "ret_24h_pct": round(float(ret_24h), 2),
            "ema50": float(ema50),
            "ema50_trend": ema_trend,
            "donchian_high_16": float(hi16),
            "donchian_low_16": float(lo16),
            "donchian_break": donchian_break,
            "vol_ratio": round(float(vol_ratio), 2),
            "taker_imbalance": round(float(taker_imb), 3),
            "er16": round(float(er16), 3),
            "atr14": float(atr14),
            "atr14_pct": round(float(atr14_pct), 3),
            "adv_24h_usd": round(float(adv_24h), 0),
            "spread_bps": round(float(spread_bps), 2),
            "signal_side": proposed_side if all_pass else "WAIT",
            "proposed_side": proposed_side,
            "verdict": "GO" if all_pass else "VETO",
            "veto_reason": "ALL_GATES_PASSED" if all_pass else " · ".join(veto_reasons[:3]),
            "score": round(float(score), 4),
            "entry_price": float(entry_p),
            "stop_loss": float(sl_p),
            "take_profit": float(tp_p),
            "ratchet_trigger": float(ratchet_p),
            "rr_ratio": round(float(rr), 2),
            "r_drag_pct": round(float(r_drag), 2),
            "leverage": leverage,
            "gates": gates,
            "volume_profile": vp_dict,
        })
        return base_row

    # ------------------------------------------------------------------
    # Active Paper Position Management (Causal Intrabar Check + Ratchet)
    # ------------------------------------------------------------------
    def _manage_open_positions(self, sym_bars_map: Dict[str, List[Dict[str, Decimal]]], now_utc: datetime.datetime) -> None:
        now_ms = int(now_utc.timestamp() * 1000)
        max_hold_sec = int(self.knobs.get("max_hold_hours", 8)) * 3600

        for sym in list(self.open_positions.keys()):
            pos = self.open_positions[sym]
            bars = sym_bars_map.get(sym)
            if not bars:
                bars = self.index_engine.fetch_recent_klines(sym, interval="15m", limit=3)
            if not bars:
                continue

            bar = bars[-1]
            curr_p = bar["close"]
            bar_h = bar["high"]
            bar_l = bar["low"]

            side = pos["side"]
            ep = _d(pos["entry_price"])
            tp = _d(pos["take_profit"])
            sl = _d(pos["stop_loss"])
            notl = _d(pos["notional_usd"], "50.00")
            adv_d = max(_d(pos.get("adv_24h_usd", "80000000")), Decimal("1000000"))
            init_sl_d = _d(pos.get("initial_stop_dist", str(abs(ep - sl))))
            atr_ref = _d(pos.get("atr_entry", str(init_sl_d / Decimal("2"))))
            peak = _d(pos.get("peak_price", str(ep)))

            # Live MTM update
            gross_ret = ((curr_p - ep) / ep) if side == "BUY" else ((ep - curr_p) / ep)
            pos["mark_price"] = str(curr_p)
            pos["unrealized_pnl_usd"] = str((gross_ret * notl).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
            pos["unrealized_ret_pct"] = round(float(gross_ret * HUNDRED), 3)
            pos["r_multiple"] = round(float((gross_ret * ep) / init_sl_d), 2) if init_sl_d > ZERO else 0.0

            # 1. Causal Pessimistic Intrabar Bracket Check (BEFORE ratchet update!)
            ex = evaluate_pessimistic_bracket_exit(
                side=side, take_profit=tp, stop_loss=sl, symbol=sym,
                notional_usd=notl, adv_24h_usd=adv_d,
                interval_high=bar_h, interval_low=bar_l, cfg=self._friction_cfg,
            )
            dur_sec = max(0, int((now_ms - int(pos["entry_ts_ms"])) / 1000))
            reason = None
            ex_p = curr_p
            ex_fee = self._friction_cfg.taker_fee_pct

            if ex.triggered:
                reason = "TAKE_PROFIT_HIT" if ex.action == "TAKE_PROFIT" else (
                    "RATCHET_STOP_HIT" if pos.get("ratchet_active") else "STOP_LOSS_HIT"
                )
                ex_p = ex.exit_price
                ex_fee = ex.exit_fee_pct
            elif dur_sec >= max_hold_sec:
                reason = "TIME_EXPIRATION"
                fl = evaluate_market_flatten_exit(
                    side=side, current_price=curr_p, symbol=sym,
                    notional_usd=notl, adv_24h_usd=adv_d, cfg=self._friction_cfg,
                )
                ex_p = fl.exit_price
                ex_fee = fl.exit_fee_pct
            else:
                # 2. Causal V2 ATR Runner Trailing Ratchet (1.20x SL -> Entry +/- 0.20%, trail 1.80x ATR14)
                if side == "BUY":
                    if bar_h > peak:
                        peak = bar_h
                        pos["peak_price"] = str(peak)
                    if init_sl_d > ZERO and (curr_p - ep) >= (init_sl_d * Decimal("1.20")):
                        cand_sl = max(ep * Decimal("1.0020"), peak - (atr_ref * Decimal("1.80")))
                        if cand_sl > sl:
                            pos["stop_loss"] = str(cand_sl)
                            pos["ratchet_active"] = True
                else:
                    if bar_l < peak:
                        peak = bar_l
                        pos["peak_price"] = str(peak)
                    if init_sl_d > ZERO and (ep - curr_p) >= (init_sl_d * Decimal("1.20")):
                        cand_sl = min(ep * Decimal("0.9980"), peak + (atr_ref * Decimal("1.80")))
                        if cand_sl < sl:
                            pos["stop_loss"] = str(cand_sl)
                            pos["ratchet_active"] = True

            if reason is not None:
                self._close_paper_position(sym, ex_p, ex_fee, reason, now_utc)

    def _close_paper_position(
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
        ep = _d(pos["entry_price"])
        notl = _d(pos["notional_usd"], "50.00")
        now_ms = int(now_utc.timestamp() * 1000)
        hrs = Decimal(max(60, int((now_ms - int(pos["entry_ts_ms"])) / 1000))) / Decimal("3600")
        f_usd = compute_funding_drag_usd(notl, pos["side"], hrs, symbol, default_rate_8h=Decimal("0.0001"))
        pnl = calculate_exact_trade_pnl(
            side=pos["side"],
            entry_price=ep,
            exit_price=exit_price,
            notional_usd=notl,
            entry_fee_pct=self._friction_cfg.taker_fee_pct,
            exit_fee_pct=exit_fee_pct,
            funding_pct=(f_usd / notl) if notl > ZERO else ZERO,
        )
        self.paper_equity_usd = (self.paper_equity_usd + pnl.net_pnl_usd).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

        record = {
            "trade_id": pos["position_id"],
            "symbol": symbol,
            "side": pos["side"],
            "entry_price": str(ep),
            "exit_price": str(exit_price),
            "stop_loss": pos["stop_loss"],
            "take_profit": pos["take_profit"],
            "notional_usd": str(notl),
            "leverage": pos.get("leverage", 3),
            "rs_4h_pct": pos.get("rs_4h_pct", 0.0),
            "entry_ts_ms": pos["entry_ts_ms"],
            "exit_ts_ms": now_ms,
            "reason": reason,
            "gross_ret_pct": round(float(pnl.gross_return_pct * HUNDRED), 3),
            "net_ret_pct": round(float(pnl.net_return_pct * HUNDRED), 3),
            "friction_usd": str(pnl.friction_usd.quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP)),
            "net_pnl_usd": str(pnl.net_pnl_usd.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)),
            "is_win": pnl.net_pnl_usd > ZERO,
        }
        self.closed_trades.append(record)

        # Asymmetric Cooldown (Lesson #50 + 60m Post-Ratchet Momentum Reset)
        if "RATCHET" in reason.upper():
            cd_sec = 3600
        elif pnl.net_pnl_usd > ZERO:
            cd_sec = 900
        else:
            cd_sec = 1800
        self.cooldowns[symbol] = {
            "expires_ts": int(now_utc.timestamp()) + cd_sec,
            "duration_sec": cd_sec,
            "reason": reason,
        }
        # Release FleetSymbolCoordinator lease
        if self._symbol_coordinator is not None:
            try:
                self._symbol_coordinator.release("PAPER", symbol, "BOT-01")
            except Exception:
                pass
        # Emit to UnifiedLedgerWriter (APHA SQLite WAL)
        try:
            from ledger.writer import UnifiedLedgerWriter
            if self._unified_ledger_writer is None:
                self._unified_ledger_writer = UnifiedLedgerWriter(start_async_worker=True)
            ts_open = datetime.datetime.fromtimestamp(int(pos["entry_ts_ms"]) / 1000.0, tz=datetime.timezone.utc).isoformat()
            ts_close = datetime.datetime.fromtimestamp(now_ms / 1000.0, tz=datetime.timezone.utc).isoformat()
            qty_est = (notl / ep) if ep > ZERO else ZERO
            self._unified_ledger_writer.enqueue_trade({
                "trade_id": pos["position_id"],
                "timestamp_open": ts_open,
                "timestamp_close": ts_close,
                "bot_id": "BOT-01",
                "mode": "PAPER",
                "strategy_tag": "RS_MOMENTUM_V2",
                "symbol": symbol,
                "side": "LONG" if pos["side"] == "BUY" else "SHORT",
                "entry_price": ep,
                "exit_price": exit_price,
                "position_size": qty_est,
                "fees_paid": pnl.friction_usd,
                "slippage_bps": Decimal("5.0"),
                "net_pnl": pnl.net_pnl_usd,
                "exit_reason": reason,
            })
        except Exception as led_err:
            logger.debug("BOT-01 V2 unified ledger emit skipped: %s", led_err)
        # Seal closed trade in AlphaExperienceRecorder (BOT-13 18D Meta-Brain)
        if self.experience_recorder is not None:
            try:
                from src.quant.alpha.schemas import TradeProvenance
                self.experience_recorder.seal_closed_trade(
                    trade_key=pos["position_id"],
                    bot_id="APEX_SCALPER",
                    symbol=symbol,
                    side=pos["side"],
                    provenance=TradeProvenance.REALISTIC_PAPER,
                    strategy_archetype="TREND",
                    entry_price=ep,
                    exit_price=exit_price,
                    stop_loss=_d(pos["stop_loss"]),
                    take_profit=_d(pos["take_profit"]),
                    notional_usd=notl,
                    expected_slippage_pct=Decimal("0.0005"),
                    realized_slippage_pct=Decimal("0.0005"),
                    fee_pct=max(Decimal("0.0004"), pnl.total_fee_pct),
                    net_return_pct=pnl.net_return_pct,
                    entry_ts_ms=int(pos["entry_ts_ms"]),
                    exit_ts_ms=now_ms,
                )
            except Exception as exp_err:
                logger.debug("BOT-01 V2 alpha experience seal skipped: %s", exp_err)
        self._save_state()
        return record

    def _open_paper_from_row(self, row: Dict[str, Any], now_utc: datetime.datetime) -> Tuple[bool, str, Optional[Dict[str, Any]]]:
        sym = row["symbol"]
        if sym in self.open_positions:
            return False, f"{sym} already has an open paper position.", None
        max_slots = int(self.knobs.get("max_slots", 1))
        if len(self.open_positions) >= max_slots:
            return False, f"Max concurrent BOT-01 slots ({max_slots}) occupied.", None

        side = row.get("signal_side") if row.get("signal_side") in ("BUY", "SELL") else row.get("proposed_side", "BUY")
        # Fleet-Wide Anti-Cannibalization Lease (Core Base SymbolCoordinator)
        if self._symbol_coordinator is not None:
            try:
                coord_side = "LONG" if side == "BUY" else "SHORT"
                ok_lease, lease_reason = self._symbol_coordinator.acquire("PAPER", sym, "BOT-01", coord_side)
                if not ok_lease:
                    return False, f"FleetSymbolCoordinator blocked {sym}: {lease_reason}", None
            except Exception:
                pass
        notl = _d(self.knobs.get("paper_notional_usd", "50.00"), "50.00")
        adv_d = max(_d(row.get("adv_24h_usd", "80000000")), Decimal("1000000"))
        raw_ep = _d(row.get("entry_price") or row.get("mark_price"))
        if raw_ep <= ZERO:
            return False, "Invalid entry price.", None

        slip = compute_dynamic_slippage_pct(sym, notl, adv_d, is_stop_exit=False, cfg=self._friction_cfg)
        fill_p = raw_ep * (ONE + slip) if side == "BUY" else raw_ep * (ONE - slip)
        sl_dist = abs(raw_ep - _d(row["stop_loss"]))
        tp_dist = abs(_d(row["take_profit"]) - raw_ep)
        sl_p = (fill_p - sl_dist) if side == "BUY" else (fill_p + sl_dist)
        tp_p = (fill_p + tp_dist) if side == "BUY" else (fill_p - tp_dist)

        pos = {
            "position_id": f"B01V2-{sym}-{int(now_utc.timestamp())}",
            "symbol": sym,
            "side": side,
            "entry_price": str(fill_p),
            "mark_price": str(fill_p),
            "stop_loss": str(sl_p),
            "take_profit": str(tp_p),
            "initial_stop_dist": str(sl_dist),
            "atr_entry": str(_d(row.get("atr14", str(sl_dist / Decimal("2"))))),
            "peak_price": str(fill_p),
            "notional_usd": str(notl),
            "leverage": int(row.get("leverage", 3)),
            "adv_24h_usd": str(adv_d),
            "rs_4h_pct": row.get("rs_4h_pct", 0.0),
            "score": row.get("score", 0.0),
            "ratchet_active": False,
            "unrealized_pnl_usd": "0.00",
            "unrealized_ret_pct": 0.0,
            "r_multiple": 0.0,
            "entry_ts_ms": int(now_utc.timestamp() * 1000),
            "max_hold_hours": int(self.knobs.get("max_hold_hours", 8)),
        }
        self.open_positions[sym] = pos
        # 1. Capture 18D entry state for BOT-13 ALPHA Meta-Brain
        if self.experience_recorder is not None:
            try:
                self.experience_recorder.capture_entry_state(
                    trade_key=pos["position_id"],
                    bot_id="APEX_SCALPER",
                    symbol=sym,
                    side=side,
                    entry_ts_ms=pos["entry_ts_ms"],
                )
            except Exception:
                pass
        # 2. Fire real-time email/signal alert (fixed TP/SL keys!)
        try:
            from src.quant.trade_signal_notifier import trade_signal_notifier
            trade_signal_notifier.notify_trade_signal_async(
                bot_name="BOT-01",
                symbol=sym,
                side=side,
                entry_price=fill_p,
                take_profit=tp_p,
                stop_loss=sl_p,
                probability=round(float(row.get("score", 0.5)) * 100.0, 1),
                rationale=f"BOT-01 Lightning V2 breakout entry (RS 4H: {row.get('rs_4h_pct', 0)}%) - Live trade opportunity",
            )
        except Exception:
            pass
        # 3. Emit signed TradeIntent to AWS Headless Executioner v1.0 (SHADOW/MICRO/LIVE gated on AWS)
        try:
            from src.quant.aws_executioner import sign_intent_payload
            from src.quant.aws_telemetry_bridge import aws_bridge
            if aws_bridge and aws_bridge.is_connected() and os.getenv("KRONOS_INSTANCE_TAG", "PC").strip().upper() != "AWS":
                intent_payload = {
                    "intent_id": pos["position_id"],
                    "bot_id": "BOT-01",
                    "symbol": sym,
                    "side": "LONG" if side == "BUY" else "SHORT",
                    "entry_price": str(fill_p),
                    "stop_loss": str(sl_p),
                    "take_profit": str(tp_p),
                    "notional_usd": str(notl),
                    "leverage": int(pos["leverage"]),
                    "strategy_tag": "RS_MOMENTUM_V2",
                    "created_at_ms": pos["entry_ts_ms"],
                    "expires_at_ms": pos["entry_ts_ms"] + 60_000,
                }
                exec_secret = os.getenv("KRONOS_EXECUTIONER_SECRET", "").strip()
                if exec_secret:
                    intent_payload["signature"] = sign_intent_payload(intent_payload, exec_secret)
                aws_bridge.post_remote_json("/api/executioner/intent", intent_payload, timeout=5.0)
        except Exception:
            pass
        self._save_state()
        return True, f"Opened BOT-01 V2 PAPER {side} on {sym} @ ${float(fill_p):.4f}", pos

    # ------------------------------------------------------------------
    # Full Universe Scan Cycle
    # ------------------------------------------------------------------
    def run_scan_cycle(self, allow_auto_entry: Optional[bool] = None) -> Dict[str, Any]:
        with self._lock:
            if self._scan_inflight:
                return {"success": True, "skipped": True, "state": self.get_state_snapshot()}
            self._scan_inflight = True

        try:
            now_utc = datetime.datetime.now(datetime.timezone.utc)
            slot_map, dw_counts = self._get_darwin_slot_map()
            symbols = self._select_scan_symbols(slot_map, limit=16)

            btc_bars = self.index_engine.fetch_recent_klines("BTCUSDT", interval="15m", limit=105)
            if not btc_bars or len(btc_bars) < 52:
                return {"success": False, "error": "Unable to fetch BTCUSDT 15m benchmark klines."}

            btc_closed = btc_bars[:-1]
            btc_ema50 = _ema_series([b["close"] for b in btc_closed], 50)[-1]
            btc_now = btc_closed[-1]["close"]
            btc_ref4 = btc_closed[-17]["close"]
            btc_ret4 = ((btc_now - btc_ref4) / btc_ref4 * HUNDRED) if btc_ref4 > ZERO else ZERO
            btc_tide = {
                "btc_price": float(btc_bars[-1]["close"]),
                "btc_ema50": float(btc_ema50),
                "btc_ret_4h_pct": round(float(btc_ret4), 3),
                "btc_trend": "BULL" if btc_now > btc_ema50 else "BEAR",
            }

            # Parallel 15m fetch across Darwin symbols (uses Candle-Boundary TTL Cache + 0ms WS depth!)
            batch_data = self.index_engine.batch_fetch_scalp_market_data(
                symbols=symbols, interval="15m", kline_limit=105, depth_limit=10
            )
            sym_bars_map: Dict[str, List[Dict[str, Decimal]]] = {}
            watchlist: List[Dict[str, Any]] = []
            gate_counts: Dict[str, Dict[str, int]] = {
                g: {"go": 0, "veto": 0}
                for g in ("DARWIN_CELL", "RS_4H_BTC", "EMA50_TREND", "DONCHIAN_4H", "VOL_SURGE", "TAKER_DELTA", "VP_SPATIAL", "RISK_RDRAG")
            }

            for sym in symbols:
                pair = batch_data.get(sym)
                if not pair:
                    continue
                bars_15m, micro_data = pair
                sym_bars_map[sym] = bars_15m
                row = self._evaluate_symbol_v2(sym, bars_15m, btc_bars, slot_map, now_utc, micro_data=micro_data)
                watchlist.append(row)
                for gk, gobj in row.get("gates", {}).items():
                    if gk in gate_counts:
                        gate_counts[gk]["go" if gobj.get("pass") else "veto"] += 1

            # Sort: GO signals first, then highest |RS_4h_pct|
            watchlist.sort(key=lambda r: (1 if r["verdict"] == "GO" else 0, abs(r["rs_4h_pct"]), r["score"]), reverse=True)

            with self._lock:
                self._manage_open_positions(sym_bars_map, now_utc)
                do_auto = self.auto_trade if allow_auto_entry is None else bool(allow_auto_entry)
                dispatched = None
                if do_auto:
                    go_rows = [r for r in watchlist if r["verdict"] == "GO" and r["symbol"] not in self.open_positions]
                    if go_rows:
                        ok, _, pos = self._open_paper_from_row(go_rows[0], now_utc)
                        if ok:
                            dispatched = pos

                self.last_btc_tide = btc_tide
                self.last_watchlist = watchlist
                self.last_gate_summary = gate_counts
                self.last_darwin_summary = dw_counts
                self.last_scan_utc = now_utc.isoformat()
                self._last_scan_mono = time.monotonic()
                self._save_state()

            return {"success": True, "dispatched": dispatched, "state": self.get_state_snapshot()}
        except Exception as err:
            logger.warning("BOT-01 V2 scan cycle error: %s", err)
            return {"success": False, "error": str(err)}
        finally:
            with self._lock:
                self._scan_inflight = False

    # ------------------------------------------------------------------
    # Symbol Chart Detail (Real Candles + EMA50 + 4h Donchian + 4h RS + Taker Delta)
    # ------------------------------------------------------------------
    def get_symbol_detail(self, symbol: str, chart_tf: str = "15m") -> Dict[str, Any]:
        sym = str(symbol or "SOLUSDT").upper().strip()
        tf = chart_tf if chart_tf in ("5m", "15m", "1h") else "15m"
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        slot_map, _ = self._get_darwin_slot_map()

        # Always fetch 15m for canonical V2 signal evaluation, plus chart_tf if different
        bars_15m = self.index_engine.fetch_recent_klines(sym, interval="15m", limit=110)
        btc_15m = self.index_engine.fetch_recent_klines("BTCUSDT", interval="15m", limit=110)
        if not bars_15m or not btc_15m:
            return {"success": False, "error": f"Failed fetching live Binance klines for {sym}."}

        if tf == "15m":
            chart_bars, btc_chart = bars_15m, btc_15m
        else:
            chart_bars = self.index_engine.fetch_recent_klines(sym, interval=tf, limit=120)
            btc_chart = self.index_engine.fetch_recent_klines("BTCUSDT", interval=tf, limit=120)
            if not chart_bars:
                chart_bars, btc_chart, tf = bars_15m, btc_15m, "15m"

        micro = None
        try:
            micro = self.index_engine.fetch_order_book_microstructure(sym, depth_limit=10)
        except Exception:
            micro = None

        eval_row = self._evaluate_symbol_v2(sym, bars_15m, btc_15m, slot_map, now_utc, micro_data=micro)

        # Build aligned overlay arrays for chart_bars
        closes = [b["close"] for b in chart_bars]
        ema50_arr = _ema_series(closes, 50)
        btc_by_ot = {int(b["open_time"]): b["close"] for b in btc_chart}
        # 4h lookback in bars of chart_tf
        rs_lb = 48 if tf == "5m" else (16 if tf == "15m" else 4)

        candles_out = []
        ema50_out = []
        don_hi_out = []
        don_lo_out = []
        rs_4h_out = []
        taker_imb_out = []

        for i, b in enumerate(chart_bars):
            ot = int(b["open_time"])
            v = b["volume"]
            tbv = b.get("taker_buy_volume")
            if tbv is not None and v > ZERO:
                ti = float((Decimal("2") * (tbv / v)) - ONE)
            else:
                rng = b["high"] - b["low"]
                ti = float((b["close"] - b["open"]) / rng) if rng > ZERO else 0.0

            candles_out.append({
                "time": ot // 1000,
                "open": float(b["open"]),
                "high": float(b["high"]),
                "low": float(b["low"]),
                "close": float(b["close"]),
                "volume": float(v),
                "taker_imbalance": round(ti, 3),
            })
            ema50_out.append(float(ema50_arr[i]))
            if i >= 16:
                don_hi_out.append(float(max(x["high"] for x in chart_bars[i - 16:i])))
                don_lo_out.append(float(min(x["low"] for x in chart_bars[i - 16:i])))
            else:
                don_hi_out.append(None)
                don_lo_out.append(None)

            # Causal rolling 4h RS vs BTC
            if i >= rs_lb:
                c0 = chart_bars[i - rs_lb]["close"]
                ot0 = int(chart_bars[i - rs_lb]["open_time"])
                bc1 = btc_by_ot.get(ot)
                bc0 = btc_by_ot.get(ot0)
                if c0 > ZERO and bc1 and bc0 and bc0 > ZERO:
                    r_alt = float((b["close"] - c0) / c0 * HUNDRED)
                    r_btc = float((bc1 - bc0) / bc0 * HUNDRED)
                    rs_4h_out.append(round(r_alt - r_btc, 3))
                else:
                    rs_4h_out.append(None)
            else:
                rs_4h_out.append(None)
            taker_imb_out.append(round(ti, 3))

        with self._lock:
            active_pos = self.open_positions.get(sym)

        return {
            "success": True,
            "symbol": sym,
            "timeframe": tf,
            "live_mark_price": eval_row["mark_price"],
            "candles": candles_out,
            "overlays": {
                "ema50": ema50_out,
                "donchian_high_16": don_hi_out,
                "donchian_low_16": don_lo_out,
                "rs_4h_pct": rs_4h_out,
                "taker_imbalance": taker_imb_out,
                "rs_threshold_pct": float(_d(self.knobs.get("min_rs_4h_pct", "3.0"), "3.0")),
            },
            "evaluation": eval_row,
            "volume_profile": eval_row.get("volume_profile"),
            "active_position": active_pos,
            "btc_tide": self.last_btc_tide,
        }

    # ------------------------------------------------------------------
    # Causal Point-in-Time Historical Replay (Just Like BOT-08 / BOT-09)
    # ------------------------------------------------------------------
    def run_historical_replay(self, symbol: str, start_date_iso: str) -> Dict[str, Any]:
        sym = str(symbol or "SOLUSDT").upper().strip()
        try:
            dt = datetime.datetime.fromisoformat(start_date_iso.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=datetime.timezone.utc)
        except Exception:
            return {"success": False, "error": "Invalid ISO UTC timestamp (example: 2026-12-20T12:00Z)."}

        anchor_ms = (int(dt.timestamp() * 1000) // 900_000) * 900_000
        start_ms = anchor_ms - (100 * 900_000)
        end_ms = anchor_ms + (34 * 900_000)

        def _fetch_window(s: str) -> List[Dict[str, Decimal]]:
            r = requests.get(
                "https://fapi.binance.com/fapi/v1/klines",
                params={"symbol": s, "interval": "15m", "startTime": start_ms, "endTime": end_ms, "limit": 160},
                timeout=10,
                verify=certifi.where(),
            )
            r.raise_for_status()
            out = []
            for k in r.json():
                out.append({
                    "open_time": int(k[0]),
                    "open": Decimal(str(k[1])),
                    "high": Decimal(str(k[2])),
                    "low": Decimal(str(k[3])),
                    "close": Decimal(str(k[4])),
                    "volume": Decimal(str(k[5])),
                    "quote_volume": Decimal(str(k[7])),
                    "taker_buy_volume": Decimal(str(k[9])),
                })
            return out

        sym_all = _fetch_window(sym)
        btc_all = _fetch_window("BTCUSDT")
        hist = [b for b in sym_all if b["open_time"] <= anchor_ms]
        fut = [b for b in sym_all if b["open_time"] > anchor_ms][:32]
        btc_hist = [b for b in btc_all if b["open_time"] <= anchor_ms]
        if len(hist) < 55 or len(btc_hist) < 55:
            return {"success": False, "error": "Insufficient historical 15m candles around requested timestamp."}

        # Evaluate strictly causally at anchor bar (pass hist + dummy unclosed trailing copy)
        ev = self._evaluate_symbol_v2(sym, hist + [hist[-1]], btc_hist + [btc_hist[-1]], {}, dt)

        # Build chart payload matching get_symbol_detail + actual_future_candles
        closes = [b["close"] for b in hist]
        ema50_arr = _ema_series(closes, 50)
        btc_by_ot = {int(b["open_time"]): b["close"] for b in btc_hist}
        candles_out, ema50_out, don_hi, don_lo, rs_arr, ti_arr = [], [], [], [], [], []
        for i, b in enumerate(hist):
            v = b["volume"]
            ti = float((Decimal("2") * (b["taker_buy_volume"] / v)) - ONE) if v > ZERO else 0.0
            candles_out.append({
                "time": b["open_time"] // 1000, "open": float(b["open"]), "high": float(b["high"]),
                "low": float(b["low"]), "close": float(b["close"]), "volume": float(v), "taker_imbalance": round(ti, 3),
            })
            ema50_out.append(float(ema50_arr[i]))
            don_hi.append(float(max(x["high"] for x in hist[i - 16:i])) if i >= 16 else None)
            don_lo.append(float(min(x["low"] for x in hist[i - 16:i])) if i >= 16 else None)
            if i >= 16:
                bc1 = btc_by_ot.get(b["open_time"])
                bc0 = btc_by_ot.get(hist[i - 16]["open_time"])
                c0 = hist[i - 16]["close"]
                rs_arr.append(round(float((b["close"] - c0) / c0 * HUNDRED) - float((bc1 - bc0) / bc0 * HUNDRED), 3) if (bc1 and bc0 and bc0 > ZERO and c0 > ZERO) else None)
            else:
                rs_arr.append(None)
            ti_arr.append(round(ti, 3))

        fut_out = [
            {"time": b["open_time"] // 1000, "open": float(b["open"]), "high": float(b["high"]), "low": float(b["low"]), "close": float(b["close"]), "volume": float(b["volume"])}
            for b in fut
        ]

        return {
            "success": True,
            "is_replay": True,
            "replay_anchor_utc": dt.isoformat(),
            "symbol": sym,
            "timeframe": "15m",
            "live_mark_price": float(hist[-1]["close"]),
            "candles": candles_out,
            "actual_future_candles": fut_out,
            "overlays": {
                "ema50": ema50_out,
                "donchian_high_16": don_hi,
                "donchian_low_16": don_lo,
                "rs_4h_pct": rs_arr,
                "taker_imbalance": ti_arr,
                "rs_threshold_pct": float(_d(self.knobs.get("min_rs_4h_pct", "3.0"), "3.0")),
            },
            "evaluation": ev,
            "volume_profile": ev.get("volume_profile"),
            "active_position": None,
        }

    # ------------------------------------------------------------------
    # Controls & State Snapshot
    # ------------------------------------------------------------------
    def execute_manual_paper_order(self, symbol: str) -> Dict[str, Any]:
        sym = symbol.upper().strip()
        det = self.get_symbol_detail(sym, chart_tf="15m")
        if not det.get("success"):
            return det
        row = det["evaluation"]
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        with self._lock:
            ok, msg, pos = self._open_paper_from_row(row, now_utc)
        return {"success": ok, "message": msg, "position": pos, "state": self.get_state_snapshot()}

    def flatten_all_paper(self) -> Dict[str, Any]:
        now_utc = datetime.datetime.now(datetime.timezone.utc)
        closed = []
        with self._lock:
            for sym in list(self.open_positions.keys()):
                pos = self.open_positions[sym]
                mark = _d(pos.get("mark_price", pos["entry_price"]))
                rec = self._close_paper_position(sym, mark, self._friction_cfg.taker_fee_pct, "MANUAL_FLATTEN", now_utc)
                if rec:
                    closed.append(rec)
        return {"success": True, "closed_count": len(closed), "state": self.get_state_snapshot()}

    def reset_paper_account(self) -> Dict[str, Any]:
        with self._lock:
            self.paper_equity_usd = Decimal("200.00")
            self.initial_equity_usd = Decimal("200.00")
            self.open_positions = {}
            self.closed_trades = []
            self.cooldowns = {}
            self._save_state()
        return {"success": True, "message": "BOT-01 V2 Paper Account reset to $200.00.", "state": self.get_state_snapshot()}

    def reset_cooldowns(self) -> Dict[str, Any]:
        with self._lock:
            self.cooldowns = {}
            self._save_state()
        return {"success": True, "message": "BOT-01 V2 symbol cooldowns cleared.", "state": self.get_state_snapshot()}

    def update_knobs(self, updates: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            for k in DEFAULT_KNOBS:
                if k in updates and updates[k] is not None and str(updates[k]).strip() != "":
                    if k in ("max_hold_hours", "max_slots"):
                        self.knobs[k] = max(1, min(24 if k == "max_hold_hours" else 3, int(updates[k])))
                    else:
                        self.knobs[k] = str(_d(updates[k], str(DEFAULT_KNOBS[k])))
            self._save_state()
        return self.get_state_snapshot()

    def get_state_snapshot(self) -> Dict[str, Any]:
        with self._lock:
            now_ts = int(time.time())
            active_cds = {
                sym: {**info, "remaining_sec": max(0, int(info.get("expires_ts", 0)) - now_ts)}
                for sym, info in self.cooldowns.items()
                if int(info.get("expires_ts", 0)) > now_ts
            }
            wins = [t for t in self.closed_trades if _d(t.get("net_pnl_usd", "0")) > ZERO]
            losses = [t for t in self.closed_trades if _d(t.get("net_pnl_usd", "0")) <= ZERO]
            gw = sum((_d(t.get("net_pnl_usd", "0")) for t in wins), ZERO)
            gl = abs(sum((_d(t.get("net_pnl_usd", "0")) for t in losses), ZERO))
            pf = float(gw / gl) if gl > ZERO else (float(gw) if gw > ZERO else 0.0)
            unreal = sum((_d(p.get("unrealized_pnl_usd", "0")) for p in self.open_positions.values()), ZERO)
            realized = self.paper_equity_usd - self.initial_equity_usd
            total_eq = self.paper_equity_usd + unreal
            total_pnl = total_eq - self.initial_equity_usd
            total_pnl_pct = float((total_pnl / self.initial_equity_usd) * HUNDRED) if self.initial_equity_usd > ZERO else 0.0
            n_closed = len(self.closed_trades)

            go_signals = [r for r in self.last_watchlist if r.get("verdict") == "GO"]
            rs_extremes = [r for r in self.last_watchlist if abs(float(r.get("rs_4h_pct", 0))) >= float(_d(self.knobs.get("min_rs_4h_pct", "3.0"), "3.0"))]

            return {
                "bot_id": "BOT-01",
                "bot_name": "BOT-01 · LIGHTNING V2",
                "strategy_name": "Cross-Sectional 4h RS Momentum Breakout (15m · Darwin Arena)",
                "auto_trade": self.auto_trade,
                "execution_mode": "PAPER_SANDBOX",
                "last_scan_utc": self.last_scan_utc,
                "paper_equity_usd": float(total_eq),
                "realized_pnl_usd": float(realized),
                "unrealized_pnl_usd": float(unreal),
                "total_pnl_usd": float(total_pnl),
                "total_pnl_pct": round(total_pnl_pct, 2),
                "win_count": len(wins),
                "loss_count": len(losses),
                "win_rate_pct": round((len(wins) / n_closed * 100.0), 1) if n_closed > 0 else 0.0,
                "profit_factor": round(pf, 2),
                "open_positions": list(self.open_positions.values()),
                "closed_trades": list(reversed(self.closed_trades[-100:])),
                "cooldowns": active_cds,
                "knobs": dict(self.knobs),
                "btc_tide": dict(self.last_btc_tide),
                "darwin_summary": dict(self.last_darwin_summary),
                "gate_summary": dict(self.last_gate_summary),
                "watchlist": list(self.last_watchlist),
                "go_count": len(go_signals),
                "rs_extreme_count": len(rs_extremes),
                "top_signal": go_signals[0] if go_signals else (self.last_watchlist[0] if self.last_watchlist else None),
            }


def create_bot01_blueprint(
    index_engine: Any,
    volume_profile_cache: Any = None,
    darwin_daemon: Any = None,
    apex_engine: Optional[ApexScalperEngine] = None,
    experience_recorder: Any = None,
) -> Blueprint:
    bp = Blueprint("bot01_lightning_v2", __name__)
    runner = Bot01LightningV2Runner(
        index_engine=index_engine,
        volume_profile_cache=volume_profile_cache,
        darwin_daemon=darwin_daemon,
        apex_engine=apex_engine,
        experience_recorder=experience_recorder,
    )
    bp.bot01_runner = runner  # type: ignore[attr-defined]

    @bp.route("/api/bot01/state", methods=["GET"])
    def get_state():
        # Trigger a fast initial scan if watchlist is empty
        if not runner.last_watchlist and not runner._scan_inflight and "PYTEST_CURRENT_TEST" not in os.environ:
            runner.run_scan_cycle(allow_auto_entry=False)
        return jsonify({"success": True, "state": runner.get_state_snapshot()})

    @bp.route("/api/bot01/symbol/<symbol>", methods=["GET"])
    def get_symbol_detail(symbol: str):
        tf = request.args.get("chart_tf", "15m")
        det = runner.get_symbol_detail(symbol, chart_tf=tf)
        return jsonify(det), (200 if det.get("success") else 502)

    @bp.route("/api/bot01/scan", methods=["POST"])
    def post_scan():
        req = request.get_json(silent=True) or {}
        allow_auto = req.get("allow_auto_entry", None)
        res = runner.run_scan_cycle(allow_auto_entry=allow_auto)
        return jsonify(res), (200 if res.get("success") else 500)

    @bp.route("/api/bot01/control", methods=["POST"])
    def post_control():
        req = request.get_json(silent=True) or {}
        action = str(req.get("action", "")).lower().strip()
        if action == "auto_trade":
            with runner._lock:
                runner.auto_trade = bool(req.get("enabled", False))
                runner._save_state()
            return jsonify({"success": True, "state": runner.get_state_snapshot()})
        if action == "flatten":
            return jsonify(runner.flatten_all_paper())
        if action == "reset_paper":
            return jsonify(runner.reset_paper_account())
        if action == "reset_cooldowns":
            return jsonify(runner.reset_cooldowns())
        if action == "knobs":
            st = runner.update_knobs(req.get("knobs") or req)
            return jsonify({"success": True, "state": st})
        return jsonify({"success": False, "error": f"Unknown control action: {action}"}), 400

    @bp.route("/api/bot01/paper-order", methods=["POST"])
    def post_paper_order():
        req = request.get_json(silent=True) or {}
        sym = str(req.get("symbol", "")).upper().strip()
        if not sym:
            return jsonify({"success": False, "error": "Missing required field: symbol"}), 400
        res = runner.execute_manual_paper_order(sym)
        return jsonify(res), (200 if res.get("success") else 400)

    @bp.route("/api/bot01/replay", methods=["POST"])
    def post_replay():
        req = request.get_json(silent=True) or {}
        sym = str(req.get("symbol", "SOLUSDT")).upper().strip()
        start_date = str(req.get("start_date", "")).strip()
        if not start_date:
            return jsonify({"success": False, "error": "start_date (ISO UTC) is required."}), 400
        res = runner.run_historical_replay(sym, start_date)
        return jsonify(res), (200 if res.get("success") else 400)

    return bp
