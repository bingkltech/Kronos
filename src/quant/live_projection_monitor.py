"""
src/quant/live_projection_monitor.py — Owner-Bot-Only Live Flip Monitor
=======================================================================
Strict Rule:
  - If BOT-01 committed BNBUSDT SHORT on AWS, we ONLY alert when BOT-01 ITSELF
    changes its projection to LONG (whether in 10 mins, 2 hrs, or more).
  - Opposite signals from OTHER bots (e.g., BOT-07 saying LONG) are IGNORED.
  - When the owner bot flips:
      1. Raises a blinking-red alert on the PC Live Trading page.
      2. Dispatches an SMTP email alert (30-min per-symbol cooldown).
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import smtplib
import threading
import time
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Dict

logger = logging.getLogger("kronos.live_projection_monitor")

WORKSPACE_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
AWS_STATE_PATH = os.path.join(WORKSPACE_ROOT, "data", "aws_executioner_state.json")
ALERTS_PATH = os.path.join(WORKSPACE_ROOT, "data", "live_projection_alerts.json")


def _send_owner_flip_email(symbol: str, bot_id: str, live_side: str, new_proj: str) -> bool:
    """Dispatch an SMTP email alert when the owner bot flips its own projection."""
    smtp_host = os.getenv("SMTP_HOST", "smtp.gmail.com").strip()
    smtp_port = int(os.getenv("SMTP_PORT", "587"))
    smtp_user = os.getenv("SMTP_USER", "").strip()
    smtp_pass = os.getenv("SMTP_PASS", "").strip()
    to_addr = os.getenv("ALERT_EMAIL_TO", smtp_user).strip()
    if not (smtp_user and smtp_pass and to_addr):
        logger.info("[OwnerFlipMonitor] SMTP not configured; UI blinking red alert active for %s (%s).", symbol, bot_id)
        return False
    try:
        subject = f"[KRONOS ALERT] {bot_id} Flipped {symbol}: Live {live_side} -> Now {new_proj}"
        body = (
            f"Kronos Owner-Bot Projection Flip Alert\n"
            f"======================================\n"
            f"Owner Bot:         {bot_id}\n"
            f"Symbol:            {symbol}\n"
            f"Committed on AWS:  {live_side}\n"
            f"New {bot_id} View: {new_proj}\n"
            f"Time (UTC):        {datetime.datetime.now(datetime.timezone.utc).isoformat()}\n\n"
            f"Note: Opposite signals from other bots are ignored. This alert fired because\n"
            f"{bot_id} itself reversed its projection on {symbol}.\n"
        )
        msg = MIMEMultipart()
        msg["From"] = smtp_user
        msg["To"] = to_addr
        msg["Subject"] = subject
        msg.attach(MIMEText(body, "plain"))
        with smtplib.SMTP(smtp_host, smtp_port, timeout=10) as server:
            server.starttls()
            server.login(smtp_user, smtp_pass)
            server.sendmail(smtp_user, [to_addr], msg.as_string())
        logger.info("[OwnerFlipMonitor] Flip email sent to %s for %s (%s %s -> %s)", to_addr, symbol, bot_id, live_side, new_proj)
        return True
    except Exception as exc:
        logger.warning("[OwnerFlipMonitor] Email dispatch failed for %s: %s", symbol, exc)
        return False


class LiveProjectionMonitor:
    """Tracks owner-bot-only projection flips on active AWS live leases."""

    def __init__(self, interval_sec: float = 30.0, email_cooldown_sec: float = 1800.0):
        self.interval_sec = max(10.0, float(interval_sec))
        self.email_cooldown_sec = float(email_cooldown_sec)
        self._lock = threading.Lock()
        self._running = False
        self._alerts: Dict[str, Dict[str, Any]] = {}
        self._last_email_ts: Dict[str, float] = {}
        self._acked_keys: set = set()

    def _persist(self) -> None:
        try:
            with self._lock:
                snap = dict(self._alerts)
            tmp = ALERTS_PATH + f".tmp.{os.getpid()}"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(snap, f, indent=2)
            os.replace(tmp, ALERTS_PATH)
        except Exception:
            pass

    def record_owner_flip(self, symbol: str, bot_id: str, live_side: str, new_proj: str) -> Dict[str, Any]:
        """Called immediately when AWS reports `OWNER_BOT_FLIPPED` (same bot reversed its own live bet)."""
        sym = symbol.upper().strip()
        b_id = bot_id.upper().strip()
        l_side = live_side.upper().strip()
        n_proj = new_proj.upper().strip()
        now_s = time.time()
        flip_key = f"{sym}:{b_id}:{l_side}->{n_proj}"

        email_sent = False
        last_e = self._last_email_ts.get(flip_key, 0.0)
        if (now_s - last_e) >= self.email_cooldown_sec:
            email_sent = _send_owner_flip_email(sym, b_id, l_side, n_proj)
            if email_sent:
                self._last_email_ts[flip_key] = now_s

        entry = {
            "symbol": sym,
            "bot_id": b_id,
            "live_side": l_side,
            "projection": n_proj,
            "flipped": True,
            "acknowledged": flip_key in self._acked_keys,
            "email_sent": email_sent or (flip_key in self._last_email_ts),
            "reason": f"{b_id} flipped {l_side} -> {n_proj}",
            "updated_utc": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
        with self._lock:
            self._alerts[sym] = entry
        self._persist()
        return entry

    def evaluate_once(self) -> Dict[str, Dict[str, Any]]:
        """Prune alerts for symbols that are no longer open on AWS; keep active owner-bot alerts."""
        active_syms: Dict[str, Dict[str, Any]] = {}
        if os.path.exists(AWS_STATE_PATH):
            try:
                with open(AWS_STATE_PATH, "r", encoding="utf-8") as f:
                    st = json.load(f)
                for sym, lease in (st.get("active_leases") or {}).items():
                    if sym:
                        active_syms[sym.upper()] = lease or {}
            except Exception:
                pass

        with self._lock:
            for sym in list(self._alerts.keys()):
                if sym not in active_syms:
                    self._alerts.pop(sym, None)
            snap = dict(self._alerts)
        self._persist()
        return snap

    def get_alerts(self) -> Dict[str, Dict[str, Any]]:
        with self._lock:
            return dict(self._alerts)

    def acknowledge(self, symbol: str) -> bool:
        sym = symbol.upper().strip()
        with self._lock:
            cur = self._alerts.get(sym)
            if not cur:
                return False
            flip_key = f"{sym}:{cur.get('bot_id')}:{cur.get('live_side')}->{cur.get('projection')}"
            self._acked_keys.add(flip_key)
            cur["acknowledged"] = True
        self._persist()
        return True

    def start(self) -> None:
        if self._running:
            return
        self._running = True

        def _loop():
            while self._running:
                try:
                    self.evaluate_once()
                except Exception:
                    pass
                time.sleep(self.interval_sec)

        t = threading.Thread(target=_loop, daemon=True, name="OwnerFlipMonitor")
        t.start()
        logger.info("[OwnerFlipMonitor] Owner-bot-only live flip monitor started.")


live_projection_monitor = LiveProjectionMonitor(interval_sec=30.0)
