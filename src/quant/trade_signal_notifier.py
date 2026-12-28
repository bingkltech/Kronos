"""
src/quant/trade_signal_notifier.py — High-Probability Trade Signal Email Notifier.

Dispatches HTML + plain-text email alerts whenever any Kronos bot detects a
high-probability trade setup, including:
- Bot name (e.g., NEON, APEX_SCALPER, STALKING_TIGER, BINANCE_FUTURES_KRONOS)
- Symbol & Side (BUY/LONG or SELL/SHORT)
- Probability / Confidence (%)
- Entry Price, Take Profit (TP), Stop Loss (SL), and Risk/Reward ratio
- Exact signal timestamp (UTC)

Invariants:
- Zero Float Financial Math: all monetary prices, distances, and percentages use Decimal.
- Cooldown deduplication: prevents alert storms on repeated scans of the same setup.
- Fail-safe audit logging: records every alert to data/trade_signal_alerts.json.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import smtplib
import threading
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from typing import Any, Dict, Optional, Tuple, Union

logger = logging.getLogger("Kronos.TradeSignalNotifier")
if not logger.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(
        logging.Formatter(
            "[%(asctime)s UTC] [%(levelname)s] [TradeSignalNotifier] %(message)s",
            datefmt="%Y-%m-%d %H:%M:%S",
        )
    )
    logger.addHandler(_h)
    logger.setLevel(logging.INFO)

WORKSPACE_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ALERT_LOG_PATH = os.path.join(WORKSPACE_ROOT, "data", "trade_signal_alerts.json")
DEFAULT_RECIPIENT = "benjohncarino@gmail.com"

BOT_DISPLAY_NAMES: Dict[str, str] = {
    "BOT-01": "BOT-01 - LIGHTNING",
    "BOT01": "BOT-01 - LIGHTNING",
    "LIGHTNING": "BOT-01 - LIGHTNING",
    "APEX_SCALPER": "BOT-01 - LIGHTNING (APEX_SCALPER)",
    "BOT-02": "BOT-02 - STALKING_TIGER",
    "BOT02": "BOT-02 - STALKING_TIGER",
    "STALKING_TIGER": "BOT-02 - STALKING_TIGER",
    "TIGER": "BOT-02 - STALKING_TIGER",
    "BOT-03": "BOT-03 - MACRO (NEON)",
    "BOT03": "BOT-03 - MACRO (NEON)",
    "MACRO": "BOT-03 - MACRO",
    "NEON": "BOT-03 - MACRO (NEON)",
    "BOT-04": "BOT-04 - STORM",
    "BOT04": "BOT-04 - STORM",
    "STORM": "BOT-04 - STORM",
    "BOT-07": "BOT-07 - HVN-ABS",
    "BOT07": "BOT-07 - HVN-ABS",
    "HVN_ABSORPTION": "BOT-07 - HVN-ABS",
    "BOT-08": "BOT-08 - KRONOS_AI",
    "BOT08": "BOT-08 - KRONOS_AI",
    "BINANCE_FUTURES_KRONOS": "BOT-08 - KRONOS_AI (BINANCE_FUTURES_KRONOS)",
    "BOT-09": "BOT-09 - SIGMA_STAT",
    "BOT09": "BOT-09 - SIGMA_STAT",
    "BOT09_SIGMA": "BOT-09 - SIGMA_STAT",
    "BOT-10": "BOT-10 - WHALE_FLOW",
    "BOT10": "BOT-10 - WHALE_FLOW",
    "BOT10_WHALE": "BOT-10 - WHALE_FLOW",
    "BOT-11": "BOT-11 - ONE-MODEL_V2",
    "BOT11": "BOT-11 - ONE-MODEL_V2",
    "ONE_MODEL_MTF_FVG": "BOT-11 - ONE-MODEL_V2",
}


def format_bot_display_name(raw_name: str) -> str:
    """Normalizes bot identifiers so every email bears the official BOT-XX # and name."""
    cleaned = (raw_name or "UNKNOWN_BOT").strip()
    return BOT_DISPLAY_NAMES.get(cleaned.upper(), cleaned)


def _to_decimal(val: Union[Decimal, int, float, str, None], default: Decimal = Decimal("0")) -> Decimal:
    """Safely converts numeric values to Decimal via string casting (Zero Float Financial Math)."""
    if val is None:
        return default
    if isinstance(val, Decimal):
        return val
    try:
        return Decimal(str(val))
    except Exception:
        return default


def _normalize_probability_pct(raw_prob: Union[Decimal, int, float, str]) -> Decimal:
    """Normalizes probability to 0..100 percentage scale (accepts either 0..1 or 0..100)."""
    p = _to_decimal(raw_prob, Decimal("0"))
    if Decimal("0") < p <= Decimal("1"):
        p = p * Decimal("100")
    return p.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)


@dataclass(frozen=True)
class TradeSignalAlert:
    bot_name: str
    symbol: str
    side: str
    entry_price: Decimal
    take_profit: Decimal
    stop_loss: Decimal
    probability_pct: Decimal
    timestamp_utc: datetime.datetime
    rationale: str = ""
    risk_reward_ratio: Optional[Decimal] = None

    @property
    def tp_distance_pct(self) -> Decimal:
        if self.entry_price <= Decimal("0"):
            return Decimal("0.00")
        return ((abs(self.take_profit - self.entry_price) / self.entry_price) * Decimal("100")).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )

    @property
    def sl_distance_pct(self) -> Decimal:
        if self.entry_price <= Decimal("0"):
            return Decimal("0.00")
        return ((abs(self.entry_price - self.stop_loss) / self.entry_price) * Decimal("100")).quantize(
            Decimal("0.01"), rounding=ROUND_HALF_UP
        )

    @property
    def computed_rr(self) -> Decimal:
        if self.risk_reward_ratio is not None and self.risk_reward_ratio > Decimal("0"):
            return self.risk_reward_ratio.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
        risk = abs(self.entry_price - self.stop_loss)
        if risk <= Decimal("0"):
            return Decimal("0.00")
        reward = abs(self.take_profit - self.entry_price)
        return (reward / risk).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


class TradeSignalNotifier:
    """Thread-safe SMTP email notifier for high-probability trade signals across all Kronos bots."""

    def __init__(
        self,
        log_path: str = ALERT_LOG_PATH,
        min_probability_pct: Optional[Decimal] = None,
        cooldown_seconds: Optional[int] = None,
        default_recipient: str = DEFAULT_RECIPIENT,
    ) -> None:
        self.log_path = log_path
        self.default_recipient = default_recipient
        self.min_probability_pct = (
            _to_decimal(min_probability_pct)
            if min_probability_pct is not None
            else _to_decimal(os.getenv("TRADE_ALERT_MIN_PROBABILITY", "60"), Decimal("60"))
        )
        self.cooldown_seconds = (
            int(cooldown_seconds)
            if cooldown_seconds is not None
            else int(os.getenv("TRADE_ALERT_COOLDOWN_SEC", "900"))
        )
        self._lock = threading.Lock()
        self._last_sent: Dict[Tuple[str, str, str], datetime.datetime] = {}

    def _is_in_cooldown(self, key: Tuple[str, str, str], now_utc: datetime.datetime) -> bool:
        last = self._last_sent.get(key)
        if last is None:
            return False
        elapsed = (now_utc - last).total_seconds()
        return elapsed < self.cooldown_seconds

    def notify_trade_signal(
        self,
        *,
        bot_name: str,
        symbol: str,
        side: str,
        entry_price: Union[Decimal, int, float, str],
        take_profit: Union[Decimal, int, float, str],
        stop_loss: Union[Decimal, int, float, str],
        probability: Union[Decimal, int, float, str],
        timestamp_utc: Optional[datetime.datetime] = None,
        rationale: str = "",
        risk_reward_ratio: Optional[Union[Decimal, int, float, str]] = None,
        recipient_override: Optional[str] = None,
        bypass_cooldown: bool = False,
    ) -> bool:
        """
        Evaluates probability threshold + cooldown and dispatches an email alert if qualified.
        Returns True if an email was sent live via SMTP, False otherwise (skipped or logged).
        """
        now_utc = timestamp_utc or datetime.datetime.now(datetime.timezone.utc)
        if now_utc.tzinfo is None:
            now_utc = now_utc.replace(tzinfo=datetime.timezone.utc)

        prob_pct = _normalize_probability_pct(probability)
        if prob_pct < self.min_probability_pct:
            logger.debug(
                "[SKIP] %s %s %s probability %s%% < threshold %s%%",
                bot_name,
                symbol,
                side,
                prob_pct,
                self.min_probability_pct,
            )
            return False

        norm_side = side.upper().strip()
        key = (bot_name.upper().strip(), symbol.upper().strip(), norm_side)
        with self._lock:
            if not bypass_cooldown and self._is_in_cooldown(key, now_utc):
                logger.debug("[COOLDOWN] Skipping duplicate alert for %s", key)
                return False
            self._last_sent[key] = now_utc

        alert = TradeSignalAlert(
            bot_name=bot_name.strip(),
            symbol=symbol.upper().strip(),
            side=norm_side,
            entry_price=_to_decimal(entry_price),
            take_profit=_to_decimal(take_profit),
            stop_loss=_to_decimal(stop_loss),
            probability_pct=prob_pct,
            timestamp_utc=now_utc,
            rationale=rationale.strip(),
            risk_reward_ratio=_to_decimal(risk_reward_ratio) if risk_reward_ratio is not None else None,
        )
        return self._dispatch_email(alert, recipient_override=recipient_override)

    def _dispatch_email(
        self,
        alert: TradeSignalAlert,
        recipient_override: Optional[str] = None,
    ) -> bool:
        to_email = (recipient_override or os.getenv("ALERT_EMAIL_TO", "") or self.default_recipient).strip()
        smtp_host = os.getenv("SMTP_HOST", "").strip()
        smtp_port = int(os.getenv("SMTP_PORT", "587"))
        smtp_user = os.getenv("SMTP_USER", "").strip()
        smtp_pass = os.getenv("SMTP_PASS", "").strip()
        use_tls = os.getenv("SMTP_USE_TLS", "true").lower() in ("true", "1", "yes")
        inst_tag = os.getenv("KRONOS_INSTANCE_TAG", "CLOUD")

        ts_str = alert.timestamp_utc.strftime("%Y-%m-%d %H:%M:%S UTC")
        side_color = "#00E676" if alert.side in ("BUY", "LONG") else "#FF5252"

        bot_label = format_bot_display_name(alert.bot_name)
        subject = (
            f"[Kronos Trade Signal] {bot_label} | {alert.symbol} {alert.side} "
            f"({alert.probability_pct}% High Prob) - TP {alert.take_profit} / SL {alert.stop_loss}"
        )

        text_body = (
            f"Kronos High-Probability Trade Signal\n"
            f"====================================\n"
            f"Bot             : {bot_label}\n"
            f"Symbol          : {alert.symbol}\n"
            f"Direction       : {alert.side}\n"
            f"Probability     : {alert.probability_pct}%\n"
            f"Time (UTC)      : {ts_str}\n"
            f"Entry Price     : {alert.entry_price}\n"
            f"Take Profit (TP): {alert.take_profit} (+{alert.tp_distance_pct}%)\n"
            f"Stop Loss (SL)  : {alert.stop_loss} (-{alert.sl_distance_pct}%)\n"
            f"Risk / Reward   : {alert.computed_rr}:1\n"
            f"Instance        : {inst_tag}\n"
        )
        if alert.rationale:
            text_body += f"Rationale       : {alert.rationale}\n"

        rationale_html = ""
        if alert.rationale:
            rationale_html = (
                f'<div style="margin-top:16px;padding:12px;background:#0d1117;border:1px solid #30363d;'
                f'border-radius:6px;font-size:12px;color:#8b949e;">'
                f'<strong style="color:#c9d1d9;">Rationale:</strong> {alert.rationale}</div>'
            )

        html_body = f"""
        <html>
        <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;background:#0d1117;color:#c9d1d9;padding:24px;">
          <div style="max-width:600px;margin:0 auto;background:#161b22;border:1px solid #30363d;border-radius:8px;padding:24px;">
            <h2 style="color:#58a6ff;margin-top:0;border-bottom:1px solid #30363d;padding-bottom:12px;">
              Kronos Trade Signal &mdash; {bot_label}
            </h2>
            <div style="background:rgba(56,139,253,0.1);border-left:4px solid {side_color};padding:12px 16px;margin:16px 0;border-radius:4px;">
              <strong style="color:{side_color};font-size:16px;">{alert.symbol} &bull; {alert.side}</strong>
              <span style="float:right;color:#f0f6fc;font-weight:700;">{alert.probability_pct}% Probability</span>
            </div>
            <table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:13px;">
              <tr style="border-bottom:1px solid #21262d;">
                <td style="padding:8px 0;color:#8b949e;">Bot</td>
                <td style="padding:8px 0;color:#f0f6fc;font-weight:600;text-align:right;">{alert.bot_name}</td>
              </tr>
              <tr style="border-bottom:1px solid #21262d;">
                <td style="padding:8px 0;color:#8b949e;">Signal Time (UTC)</td>
                <td style="padding:8px 0;color:#f0f6fc;font-weight:600;text-align:right;">{ts_str}</td>
              </tr>
              <tr style="border-bottom:1px solid #21262d;">
                <td style="padding:8px 0;color:#8b949e;">Entry Price</td>
                <td style="padding:8px 0;color:#f0f6fc;font-weight:600;text-align:right;">{alert.entry_price}</td>
              </tr>
              <tr style="border-bottom:1px solid #21262d;">
                <td style="padding:8px 0;color:#8b949e;">Take Profit (TP)</td>
                <td style="padding:8px 0;color:#00E676;font-weight:700;text-align:right;">{alert.take_profit} (+{alert.tp_distance_pct}%)</td>
              </tr>
              <tr style="border-bottom:1px solid #21262d;">
                <td style="padding:8px 0;color:#8b949e;">Stop Loss (SL)</td>
                <td style="padding:8px 0;color:#FF5252;font-weight:700;text-align:right;">{alert.stop_loss} (-{alert.sl_distance_pct}%)</td>
              </tr>
              <tr>
                <td style="padding:8px 0;color:#8b949e;">Risk / Reward</td>
                <td style="padding:8px 0;color:#58a6ff;font-weight:600;text-align:right;">{alert.computed_rr}:1</td>
              </tr>
            </table>
            {rationale_html}
            <div style="margin-top:20px;padding-top:12px;border-top:1px solid #30363d;font-size:11px;color:#8b949e;text-align:center;">
              Instance: {inst_tag} &bull; Kronos Autonomous Trade Signal Notifier
            </div>
          </div>
        </body>
        </html>
        """

        record: Dict[str, Any] = {
            "timestamp_utc": ts_str,
            "bot_name": alert.bot_name,
            "symbol": alert.symbol,
            "side": alert.side,
            "probability_pct": str(alert.probability_pct),
            "entry_price": str(alert.entry_price),
            "take_profit": str(alert.take_profit),
            "stop_loss": str(alert.stop_loss),
            "risk_reward_ratio": str(alert.computed_rr),
            "recipient": to_email,
            "status": "QUEUED",
        }

        if to_email and smtp_host and smtp_user and smtp_pass:
            try:
                msg = MIMEMultipart("alternative")
                msg["Subject"] = subject
                msg["From"] = smtp_user
                recipients = [addr.strip() for addr in to_email.split(",") if addr.strip()]
                msg["To"] = ", ".join(recipients)
                msg.attach(MIMEText(text_body, "plain"))
                msg.attach(MIMEText(html_body, "html"))

                if use_tls:
                    with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as server:
                        server.starttls()
                        server.login(smtp_user, smtp_pass)
                        server.sendmail(smtp_user, recipients, msg.as_string())
                else:
                    with smtplib.SMTP(smtp_host, smtp_port, timeout=15) as server:
                        server.login(smtp_user, smtp_pass)
                        server.sendmail(smtp_user, recipients, msg.as_string())

                logger.info(
                    "[TRADE ALERT SENT] %s %s %s (%s%%) TP=%s SL=%s -> %s",
                    alert.bot_name,
                    alert.symbol,
                    alert.side,
                    alert.probability_pct,
                    alert.take_profit,
                    alert.stop_loss,
                    to_email,
                )
                record["status"] = "SENT"
            except Exception as exc:
                logger.error("[TRADE ALERT ERROR] Failed sending email to %s: %s", to_email, exc)
                record["status"] = f"FAILED: {exc}"
        else:
            logger.info(
                "[TRADE ALERT LOGGED] %s %s %s (%s%%) TP=%s SL=%s -> %s (SMTP not configured; saved to %s)",
                alert.bot_name,
                alert.symbol,
                alert.side,
                alert.probability_pct,
                alert.take_profit,
                alert.stop_loss,
                to_email,
                self.log_path,
            )
            record["status"] = "RECORDED_NO_SMTP_CREDENTIALS"

        self._persist_record(record)
        return record["status"] == "SENT"

    def _persist_record(self, record: Dict[str, Any]) -> None:
        try:
            os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
            records = []
            if os.path.exists(self.log_path):
                with open(self.log_path, "r", encoding="utf-8") as f:
                    records = json.load(f)
            records.append(record)
            tmp = self.log_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(records[-100:], f, indent=2)
            os.replace(tmp, self.log_path)
        except Exception as exc:
            logger.debug("Failed saving trade signal alert audit: %s", exc)


# Module-level singleton for all Kronos bots
trade_signal_notifier = TradeSignalNotifier()
