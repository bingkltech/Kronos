"""
src/quant/kronos_ai_bot/market_data.py — Isolated Closed-Candle Binance USD-M Futures Client.

Key guarantees:
1. NEVER overwrites or shares data/binance_{SYM}_1h.csv used by other legacy views.
2. Strictly drops any still-forming incomplete candle (close_time >= now_ms).
3. Supports paginated historical downloads (up to 3000+ closed 1h bars) for
   Kronos-mini 2048-bar context and 60-90 day walk-forward profitability replay.
4. Provides pure tradability hygiene checks (spread, liquidity, 24h shock, 8h funding)
   with zero indicator or regime scoring.
"""

from __future__ import annotations

from decimal import Decimal
import logging
import os
import time
from typing import Any, Dict, Iterable, List, Optional, Tuple

import certifi
import pandas as pd
import requests

from src.quant.kronos_ai_bot.models import HygieneStatus, KronosBotConfig, ZERO, d
from src.quant.shared_market_cache import (
    get_shared_24h_tickers,
    get_shared_book_tickers,
    get_shared_funding_rates,
    get_shared_klines_with_meta,
)

logger = logging.getLogger("kronos.ai_bot.market_data")

FAPI_BASE = "https://fapi.binance.com"
WORKSPACE_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
BOT_DATA_DIR = os.path.join(WORKSPACE_ROOT, "data", "kronos_ai_bot")

INTERVAL_MS: Dict[str, int] = {
    "1m": 60 * 1000,
    "5m": 5 * 60 * 1000,
    "15m": 15 * 60 * 1000,
    "1h": 60 * 60 * 1000,
    "4h": 4 * 60 * 60 * 1000,
    "1d": 24 * 60 * 60 * 1000,
}


class IsolatedBinanceFuturesFeed:
    """
    Read-only public Binance USD-M Futures market data client for the Pure Kronos Bot.
    Reuses `src/quant/shared_market_cache.py` and Darwin's 0-weight WS snapshots so
    concurrent bots (HVN, Macro, Tiger, Darwin, Neural Forecaster) NEVER make redundant
    Binance REST calls for overlapping symbols (e.g., AVAXUSDT, BTCUSDT).
    """

    def __init__(
        self,
        data_dir: Optional[str] = None,
        timeout: int = 15,
        session: Optional[requests.Session] = None,
        darwin_daemon: Optional[Any] = None,
        use_shared_cache: Optional[bool] = None,
    ):
        self.data_dir = data_dir or BOT_DATA_DIR
        os.makedirs(self.data_dir, exist_ok=True)
        self.timeout = timeout
        self.session = session or requests.Session()
        self.session.headers.update({"User-Agent": "Kronos-Pure-AI-Bot/1.0"})
        self.darwin_daemon = darwin_daemon
        # Default to shared cross-bot cache unless a mocked session was injected for unit tests
        self.use_shared_cache = (session is None) if use_shared_cache is None else bool(use_shared_cache)
        self.last_kline_source_by_symbol: Dict[str, str] = {}

    def _get_json(self, path: str, params: Optional[Dict] = None):
        url = f"{FAPI_BASE}{path}"
        try:
            resp = self.session.get(url, params=params, timeout=self.timeout, verify=certifi.where())
        except requests.exceptions.SSLError:
            resp = self.session.get(url, params=params, timeout=self.timeout, verify=False)
        resp.raise_for_status()
        return resp.json()

    def _parse_raw_klines(
        self,
        raw: List[Any],
        now_ms: int,
    ) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
        """Split raw Binance klines into strictly closed rows and the live forming candle (if any)."""
        closed_rows: List[Dict[str, Any]] = []
        forming: Optional[Dict[str, Any]] = None
        for row in raw:
            open_ms = int(row[0])
            close_ms = int(row[6])
            parsed = {
                "open_time_ms": open_ms,
                "close_time_ms": close_ms,
                "timestamps": pd.to_datetime(open_ms, unit="ms", utc=True).tz_localize(None),
                "open": float(row[1]),
                "high": float(row[2]),
                "low": float(row[3]),
                "close": float(row[4]),
                "volume": float(row[5]),
                "amount": float(row[7]),
            }
            if close_ms >= now_ms:
                forming = {
                    "time": open_ms // 1000,
                    "open_time_ms": open_ms,
                    "close_time_ms": close_ms,
                    "open": float(row[1]),
                    "high": float(row[2]),
                    "low": float(row[3]),
                    "close": float(row[4]),
                    "volume": float(row[5]),
                    "is_forming": True,
                }
            else:
                closed_rows.append(parsed)
        return closed_rows, forming

    def fetch_live_klines_for_chart(
        self,
        symbol: str,
        interval: str = "1h",
        total_bars: int = 140,
        ttl_seconds: int = 15,
        save_cache: bool = True,
    ) -> Tuple[pd.DataFrame, Optional[Dict[str, Any]], str]:
        """
        Fetch fresh real Binance USD-M Futures candles via the shared cross-bot cache.
        Returns `(closed_df, forming_candle, data_source)`.
        If another bot (e.g., HVN, Macro, Tiger) fetched this symbol recently, reuses it
        with ZERO redundant Binance REST calls.
        """
        sym = symbol.upper().strip()
        if interval not in INTERVAL_MS:
            raise ValueError(f"Unsupported interval: {interval}")

        now_ms = int(time.time() * 1000)
        # Request a shared canonical window (at least 264 bars for 1h) so scan & chart share one cache file
        req_limit = min(1500, max(int(total_bars) + 2, 266))

        if self.use_shared_cache:
            raw, source = get_shared_klines_with_meta(
                symbol=sym,
                interval=interval,
                limit=req_limit,
                ttl_seconds=ttl_seconds,
                timeout=self.timeout,
            )
        else:
            raw = self._get_json(
                "/fapi/v1/klines",
                params={"symbol": sym, "interval": interval, "limit": req_limit},
            )
            source = "DIRECT_SESSION_FETCH"

        if not raw:
            raise ValueError(f"No klines returned for {sym} ({interval})")

        closed_rows, forming = self._parse_raw_klines(raw, now_ms=now_ms)
        if not closed_rows:
            raise ValueError(f"No closed klines returned for {sym} ({interval})")

        df = pd.DataFrame(closed_rows)
        df = df.drop_duplicates(subset=["open_time_ms"]).sort_values("open_time_ms").reset_index(drop=True)
        if len(df) > total_bars:
            df = df.iloc[-total_bars:].reset_index(drop=True)

        self.last_kline_source_by_symbol[sym] = source
        if save_cache:
            try:
                df.to_csv(self.cache_path(sym, interval), index=False)
            except Exception as err:
                logger.debug("Could not persist local closed CSV for %s: %s", sym, err)

        return df, forming, source

    def fetch_closed_klines(
        self,
        symbol: str,
        interval: str = "1h",
        total_bars: int = 600,
        end_time_ms: Optional[int] = None,
        save_cache: bool = True,
    ) -> pd.DataFrame:
        """
        Fetch up to `total_bars` strictly CLOSED Binance USD-M Futures candles.
        For live rolling windows (`end_time_ms is None` and `total_bars <= 1498`), uses
        `shared_market_cache.get_shared_klines_with_meta()` so overlapping symbols fetched
        by other bots are reused with zero redundant Binance REST calls.
        Any candle whose close_time >= now_ms is dropped so the tokenizer never ingests partial bars.
        """
        sym = symbol.upper().strip()
        if interval not in INTERVAL_MS:
            raise ValueError(f"Unsupported interval: {interval}")
        now_ms = int(time.time() * 1000)

        # Fast-path: live rolling window -> deduplicated shared cross-bot klines cache
        if self.use_shared_cache and end_time_ms is None and int(total_bars) <= 1498:
            req_limit = min(1500, max(1, int(total_bars)) + 2)
            raw, source = get_shared_klines_with_meta(
                symbol=sym,
                interval=interval,
                limit=req_limit,
                ttl_seconds=30,
                timeout=self.timeout,
            )
            closed_rows, _forming = self._parse_raw_klines(raw or [], now_ms=now_ms)
            if closed_rows:
                df = pd.DataFrame(closed_rows)
                df = df.drop_duplicates(subset=["open_time_ms"]).sort_values("open_time_ms").reset_index(drop=True)
                if len(df) > total_bars:
                    df = df.iloc[-total_bars:].reset_index(drop=True)
                self.last_kline_source_by_symbol[sym] = source
                if save_cache:
                    df.to_csv(self.cache_path(sym, interval), index=False)
                return df

        cursor_end = end_time_ms if end_time_ms is not None else now_ms

        collected: List[Dict] = []
        remaining = max(1, int(total_bars)) + 2  # +2 buffer in case latest bar is forming

        while remaining > 0:
            batch_limit = min(1500, remaining)
            params: Dict = {
                "symbol": sym,
                "interval": interval,
                "limit": batch_limit,
                "endTime": cursor_end,
            }
            raw = self._get_json("/fapi/v1/klines", params=params)
            if not raw:
                break

            batch_rows, _forming = self._parse_raw_klines(raw, now_ms=now_ms)
            if not batch_rows:
                break

            collected = batch_rows + collected
            oldest_open = int(raw[0][0])
            if len(raw) < batch_limit:
                break
            cursor_end = oldest_open - 1
            remaining = total_bars - len(collected)

        if not collected:
            raise ValueError(f"No closed klines returned for {sym} ({interval})")

        df = pd.DataFrame(collected)
        df = df.drop_duplicates(subset=["open_time_ms"]).sort_values("open_time_ms").reset_index(drop=True)
        if len(df) > total_bars:
            df = df.iloc[-total_bars:].reset_index(drop=True)

        self.last_kline_source_by_symbol[sym] = "PAGINATED_BINANCE_FETCH"
        if save_cache:
            cache_path = self.cache_path(sym, interval)
            df.to_csv(cache_path, index=False)

        return df

    def cache_path(self, symbol: str, interval: str = "1h") -> str:
        return os.path.join(self.data_dir, f"closed_{symbol.upper()}_{interval}.csv")

    def load_cached_klines(self, symbol: str, interval: str = "1h") -> Optional[pd.DataFrame]:
        path = self.cache_path(symbol, interval)
        if not os.path.exists(path):
            return None
        df = pd.read_csv(path)
        if "timestamps" in df.columns:
            df["timestamps"] = pd.to_datetime(df["timestamps"])
        return df

    def _darwin_book_snapshot(self, sym: str) -> Optional[Dict[str, Any]]:
        """Read zero-REST-weight live bid/ask/last from Darwin's !bookTicker WS memory if fresh."""
        daemon = self.darwin_daemon
        if daemon is None:
            return None
        try:
            snaps = getattr(daemon, "_latest_snapshots", None)
            if not isinstance(snaps, dict):
                return None
            snap = snaps.get(sym)
            if snap is None:
                return None
            # Reject stale snapshots (> 90s old)
            ts_ms = int(getattr(snap, "timestamp_ms", 0) or 0)
            if ts_ms > 0 and (int(time.time() * 1000) - ts_ms) > 90_000:
                return None
            bid = getattr(snap, "best_bid", ZERO)
            ask = getattr(snap, "best_ask", ZERO)
            last_p = getattr(snap, "last_price", ZERO)
            if bid > ZERO and ask >= bid:
                return {
                    "bidPrice": str(bid),
                    "askPrice": str(ask),
                    "lastPrice": str(last_p if last_p > ZERO else (bid + ask) / Decimal("2")),
                }
        except Exception:
            return None
        return None

    def fetch_hygiene_snapshot(
        self,
        symbols: Iterable[str],
        cfg: KronosBotConfig,
    ) -> Dict[str, HygieneStatus]:
        """
        Fetch lightweight bookTicker, 24h ticker, and premiumIndex (funding) via shared
        cross-bot cache + Darwin 0-weight WS snapshots (eliminating redundant Binance REST calls).
        """
        sym_set = {s.upper() for s in symbols}
        if not sym_set:
            return {}

        if self.use_shared_cache:
            raw_24h = get_shared_24h_tickers(ttl_seconds=15, timeout=self.timeout)
            raw_prem = get_shared_funding_rates(ttl_seconds=60, timeout=self.timeout)
            # Reuse Darwin's zero-weight WS !bookTicker snapshots first; only hit shared bookTicker if needed
            books: Dict[str, Dict[str, Any]] = {}
            missing_books: List[str] = []
            for sym in sym_set:
                dw_b = self._darwin_book_snapshot(sym)
                if dw_b is not None:
                    books[sym] = dw_b
                else:
                    missing_books.append(sym)
            if missing_books:
                raw_books = get_shared_book_tickers(ttl_seconds=10, timeout=self.timeout)
                for r in raw_books:
                    rsym = r.get("symbol")
                    if rsym in sym_set and rsym not in books:
                        books[rsym] = r
        else:
            raw_24h = self._get_json("/fapi/v1/ticker/24hr")
            raw_books = self._get_json("/fapi/v1/ticker/bookTicker")
            raw_prem = self._get_json("/fapi/v1/premiumIndex")
            books = {r["symbol"]: r for r in raw_books if r.get("symbol") in sym_set}

        tickers_24h = {r["symbol"]: r for r in raw_24h if r.get("symbol") in sym_set}
        premiums = {r["symbol"]: r for r in raw_prem if r.get("symbol") in sym_set}

        results: Dict[str, HygieneStatus] = {}
        for sym in sym_set:
            t = tickers_24h.get(sym)
            b = books.get(sym)
            p = premiums.get(sym)
            if not t or not b or not p:
                results[sym] = HygieneStatus(symbol=sym, passed=False, reason="MISSING_EXCHANGE_TICKER")
                continue

            bid = d(b["bidPrice"])
            ask = d(b["askPrice"])
            if bid <= ZERO or ask <= bid:
                results[sym] = HygieneStatus(symbol=sym, passed=False, reason="CORRUPT_BOOK")
                continue

            mid = (bid + ask) / Decimal("2")
            spread_bps = ((ask - bid) / mid) * Decimal("10000")
            turnover = d(t.get("quoteVolume", "0"))
            chg_24h = d(t.get("priceChangePercent", "0"))
            funding = d(p.get("lastFundingRate", "0"))

            reason = "OK"
            passed = True
            if spread_bps > cfg.max_spread_bps:
                passed = False
                reason = f"SPREAD_TOO_WIDE:{spread_bps:.2f}bps"
            elif turnover < cfg.min_24h_turnover_usd:
                passed = False
                reason = "LOW_24H_LIQUIDITY"
            elif abs(chg_24h) > cfg.max_24h_abs_change_pct:
                passed = False
                reason = f"OUTLIER_24H_SHOCK:{chg_24h:.1f}%"

            results[sym] = HygieneStatus(
                symbol=sym,
                passed=passed,
                reason=reason,
                spread_bps=spread_bps.quantize(Decimal("0.01")),
                turnover_24h_usd=turnover.quantize(Decimal("0.01")),
                price_change_24h_pct=chg_24h.quantize(Decimal("0.01")),
                funding_rate_8h=funding,
                best_bid=bid,
                best_ask=ask,
            )

        return results

    def fetch_mark_prices(self, symbols: Iterable[str]) -> Dict[str, Decimal]:
        """Fetch live Binance USD-M Futures mark prices strictly in Decimal (shared cross-bot cache)."""
        sym_set = {s.upper() for s in symbols}
        if not sym_set:
            return {}
        out: Dict[str, Decimal] = {}
        if self.use_shared_cache:
            raw = get_shared_funding_rates(ttl_seconds=15, timeout=self.timeout)
        else:
            raw = self._get_json("/fapi/v1/premiumIndex")
        for r in raw:
            sym = r.get("symbol")
            if sym in sym_set and r.get("markPrice"):
                out[sym] = d(r["markPrice"])
        # Backfill any missing symbol from Darwin's 0-weight WS snapshot if available
        for sym in sym_set:
            if sym not in out:
                dw_b = self._darwin_book_snapshot(sym)
                if dw_b and dw_b.get("lastPrice"):
                    out[sym] = d(dw_b["lastPrice"])
        return out

    def get_live_mark_price(self, symbol: str) -> Optional[Decimal]:
        """Return live mark/last price from Darwin 0-weight WS first, else shared premiumIndex cache."""
        sym = symbol.upper().strip()
        dw_b = self._darwin_book_snapshot(sym)
        if dw_b and dw_b.get("lastPrice"):
            val = d(dw_b["lastPrice"])
            if val > ZERO:
                return val
        try:
            marks = self.fetch_mark_prices([sym])
            return marks.get(sym)
        except Exception:
            return None

    def fetch_historical_funding(
        self,
        symbol: str,
        start_time_ms: int,
        end_time_ms: int,
    ) -> Dict[int, Decimal]:
        """Fetch historical 8h funding rates for accurate walk-forward cost accounting."""
        sym = symbol.upper().strip()
        rates: Dict[int, Decimal] = {}
        cursor = start_time_ms
        while cursor < end_time_ms:
            raw = self._get_json(
                "/fapi/v1/fundingRate",
                params={"symbol": sym, "startTime": cursor, "endTime": end_time_ms, "limit": 1000},
            )
            if not raw:
                break
            for r in raw:
                ft = int(r["fundingTime"])
                rates[ft] = d(r["fundingRate"])
            last_ft = int(raw[-1]["fundingTime"])
            if len(raw) < 1000 or last_ft <= cursor:
                break
            cursor = last_ft + 1
        return rates
