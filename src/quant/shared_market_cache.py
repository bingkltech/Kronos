"""
src/quant/shared_market_cache.py — Consolidated Multi-Bot Binance Market Data Cache
===================================================================================
Eliminates redundant Binance REST calls across concurrent bots (Stalking Tiger,
Continuous Universe Paper Search, HVN v3.0 Tri-Lens, and Kronos Web UI / Macro) by sharing:
  1. Global Binance 418/429 IP Backoff Circuit Breaker (`data/binance_ip_backoff.json`)
  2. Bulk 24hr tickers (`data/shared_binance_tickers.json`, default 15s TTL)
  3. Bulk funding rates (`data/shared_binance_funding.json`, default 60s TTL)
  4. Per-symbol klines (`data/shared_klines_cache/<SYMBOL>_<INTERVAL>_<LIMIT>.json`, default 30s TTL)

Uses atomic write-and-replace (`os.replace`) so multiple processes can safely
read/write without race corruption, cutting Binance API weight and PC CPU/network load.
"""

import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Dict, List, Optional, Tuple

try:
    import requests as _requests
except ImportError:
    _requests = None  # type: ignore

logger = logging.getLogger("kronos.shared_cache")

DATA_DIR = os.path.join(os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")), "data")
SHARED_TICKERS_PATH = os.path.join(DATA_DIR, "shared_binance_tickers.json")
SHARED_BOOK_TICKERS_PATH = os.path.join(DATA_DIR, "shared_binance_book_tickers.json")
SHARED_FUNDING_PATH = os.path.join(DATA_DIR, "shared_binance_funding.json")
SHARED_BACKOFF_PATH = os.path.join(DATA_DIR, "binance_ip_backoff.json")
SHARED_KLINES_DIR = os.path.join(DATA_DIR, "shared_klines_cache")

BINANCE_FAPI_BASE = "https://fapi.binance.com"

_MEM_BACKOFF_UNTIL: float = 0.0
_MEM_BACKOFF_REASON: str = ""
_MEM_BACKOFF_STRIKES: int = 0
_INFLIGHT_GUARD = threading.Lock()
_INFLIGHT_KEYS: Dict[str, threading.Lock] = {}


def _key_lock(key: str) -> threading.Lock:
    with _INFLIGHT_GUARD:
        lk = _INFLIGHT_KEYS.get(key)
        if lk is None:
            lk = threading.Lock()
            _INFLIGHT_KEYS[key] = lk
        return lk


def _atomic_write_json(path: str, payload: Any) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp_path = f"{path}.{os.getpid()}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(payload, f)
    os.replace(tmp_path, path)


def _read_json_any(path: str) -> Any:
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def _read_fresh_json(path: str, ttl_seconds: int) -> Any:
    if not os.path.exists(path):
        return None
    try:
        age = time.time() - os.path.getmtime(path)
        if age > ttl_seconds:
            return None
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None


def get_binance_backoff_status() -> Dict[str, Any]:
    """Return process + disk-shared Binance 418/429 IP backoff status."""
    global _MEM_BACKOFF_UNTIL, _MEM_BACKOFF_REASON, _MEM_BACKOFF_STRIKES
    now = time.time()
    disk = _read_json_any(SHARED_BACKOFF_PATH)
    if isinstance(disk, dict):
        disk_until = float(disk.get("ban_until_epoch", 0.0) or 0.0)
        if disk_until > _MEM_BACKOFF_UNTIL:
            _MEM_BACKOFF_UNTIL = disk_until
            _MEM_BACKOFF_REASON = str(disk.get("reason", ""))
            _MEM_BACKOFF_STRIKES = int(disk.get("strikes", _MEM_BACKOFF_STRIKES))
    remaining = max(0, int(_MEM_BACKOFF_UNTIL - now))
    if remaining <= 0 and _MEM_BACKOFF_STRIKES > 0:
        _MEM_BACKOFF_STRIKES = 0
    return {
        "active": remaining > 0,
        "remaining_sec": remaining,
        "ban_until_epoch": _MEM_BACKOFF_UNTIL if remaining > 0 else 0.0,
        "reason": _MEM_BACKOFF_REASON if remaining > 0 else "",
        "strikes": _MEM_BACKOFF_STRIKES if remaining > 0 else 0,
    }


def is_binance_ip_backed_off() -> bool:
    return bool(get_binance_backoff_status()["active"])


def record_binance_rate_limit_ban(
    status_code: int = 418,
    error_body: str = "",
    retry_after_sec: Optional[float] = None,
    ban_until_epoch: Optional[float] = None,
) -> float:
    """Arm shared disk + in-memory Binance 418/429 IP backoff across all Kronos modules."""
    global _MEM_BACKOFF_UNTIL, _MEM_BACKOFF_REASON, _MEM_BACKOFF_STRIKES
    now = time.time()
    _MEM_BACKOFF_STRIKES = min(6, _MEM_BACKOFF_STRIKES + 1)

    target_until = 0.0
    if ban_until_epoch is not None and ban_until_epoch > now:
        target_until = float(ban_until_epoch)
    else:
        m = re.search(r"banned until (\d+)", str(error_body or ""))
        if m:
            target_until = (int(m.group(1)) / 1000.0) + 5.0
        elif retry_after_sec is not None and retry_after_sec > 0:
            target_until = now + float(retry_after_sec) + 5.0
        else:
            # Exponential backoff: 120s, 240s, 480s, capped at 1800s (30m)
            base = 120.0 if status_code == 418 else 60.0
            target_until = now + min(1800.0, base * (2 ** (_MEM_BACKOFF_STRIKES - 1)))

    _MEM_BACKOFF_UNTIL = max(_MEM_BACKOFF_UNTIL, target_until)
    rem = max(1, int(_MEM_BACKOFF_UNTIL - now))
    _MEM_BACKOFF_REASON = f"HTTP {status_code} IP backoff ({rem}s remaining)"
    try:
        _atomic_write_json(
            SHARED_BACKOFF_PATH,
            {
                "ban_until_epoch": _MEM_BACKOFF_UNTIL,
                "status_code": int(status_code),
                "reason": _MEM_BACKOFF_REASON,
                "strikes": _MEM_BACKOFF_STRIKES,
                "updated_at_epoch": now,
            },
        )
    except Exception as err:
        logger.debug("Could not persist shared backoff state: %s", err)
    logger.warning("[SHARED_CACHE] Armed global Binance %s backoff for %ds.", status_code, rem)
    return _MEM_BACKOFF_UNTIL


def reset_binance_backoff() -> None:
    """Clear shared backoff state (used in tests or manual operator override)."""
    global _MEM_BACKOFF_UNTIL, _MEM_BACKOFF_REASON, _MEM_BACKOFF_STRIKES
    _MEM_BACKOFF_UNTIL = 0.0
    _MEM_BACKOFF_REASON = ""
    _MEM_BACKOFF_STRIKES = 0
    try:
        if os.path.exists(SHARED_BACKOFF_PATH):
            os.remove(SHARED_BACKOFF_PATH)
    except Exception:
        pass


def _fetch_json(url: str, timeout: int = 15) -> Any:
    st = get_binance_backoff_status()
    if st["active"]:
        raise RuntimeError(f"Binance IP backoff active ({st['remaining_sec']}s remaining)")
    headers = {"User-Agent": "KronosSharedCache/2.0", "Accept-Encoding": "gzip, deflate"}
    if _requests is not None:
        resp = _requests.get(url, headers=headers, timeout=timeout)
        if resp.status_code in (418, 429):
            retry_hdr = resp.headers.get("Retry-After")
            retry_val = float(retry_hdr) if (retry_hdr and str(retry_hdr).isdigit()) else None
            record_binance_rate_limit_ban(status_code=resp.status_code, error_body=resp.text, retry_after_sec=retry_val)
            resp.raise_for_status()
        resp.raise_for_status()
        return resp.json()

    req = urllib.request.Request(url, headers={"User-Agent": "KronosSharedCache/2.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as http_err:
        code = int(getattr(http_err, "code", 0) or 0)
        if code in (418, 429):
            body = ""
            try:
                body = http_err.read().decode("utf-8", errors="replace")
            except Exception:
                pass
            retry_hdr = http_err.headers.get("Retry-After") if http_err.headers else None
            retry_val = float(retry_hdr) if (retry_hdr and str(retry_hdr).isdigit()) else None
            record_binance_rate_limit_ban(status_code=code, error_body=body, retry_after_sec=retry_val)
        raise


def get_shared_24h_tickers(ttl_seconds: int = 15, timeout: int = 10) -> List[Dict[str, Any]]:
    """Return Binance USD-M 24hr tickers, serving from shared disk cache if fresh or backed off."""
    cached = _read_fresh_json(SHARED_TICKERS_PATH, ttl_seconds)
    if isinstance(cached, list) and cached:
        return cached
    if is_binance_ip_backed_off():
        stale = _read_json_any(SHARED_TICKERS_PATH)
        return stale if isinstance(stale, list) else []

    with _key_lock("tickers_24hr"):
        cached = _read_fresh_json(SHARED_TICKERS_PATH, ttl_seconds)
        if isinstance(cached, list) and cached:
            return cached
        try:
            data = _fetch_json(f"{BINANCE_FAPI_BASE}/fapi/v1/ticker/24hr", timeout=timeout)
            if isinstance(data, list) and data:
                _atomic_write_json(SHARED_TICKERS_PATH, data)
            return data if isinstance(data, list) else []
        except Exception:
            stale = _read_json_any(SHARED_TICKERS_PATH)
            if isinstance(stale, list) and stale:
                return stale
            raise


def get_shared_book_tickers(ttl_seconds: int = 10, timeout: int = 10) -> List[Dict[str, Any]]:
    """Return Binance USD-M bookTicker list cached across all bots (10s TTL, single-flight)."""
    cached = _read_fresh_json(SHARED_BOOK_TICKERS_PATH, ttl_seconds)
    if isinstance(cached, list) and cached:
        return cached
    if is_binance_ip_backed_off():
        stale = _read_json_any(SHARED_BOOK_TICKERS_PATH)
        return stale if isinstance(stale, list) else []

    with _key_lock("book_tickers"):
        cached = _read_fresh_json(SHARED_BOOK_TICKERS_PATH, ttl_seconds)
        if isinstance(cached, list) and cached:
            return cached
        try:
            data = _fetch_json(f"{BINANCE_FAPI_BASE}/fapi/v1/ticker/bookTicker", timeout=timeout)
            if isinstance(data, list) and data:
                _atomic_write_json(SHARED_BOOK_TICKERS_PATH, data)
            return data if isinstance(data, list) else []
        except Exception:
            stale = _read_json_any(SHARED_BOOK_TICKERS_PATH)
            if isinstance(stale, list) and stale:
                return stale
            raise


def get_shared_funding_rates(ttl_seconds: int = 60, timeout: int = 10) -> List[Dict[str, Any]]:
    """
    Return full Binance USD-M /fapi/v1/premiumIndex list cached across all bots (60s TTL).
    Prevents per-symbol uncached /premiumIndex polling storms that trigger HTTP 418 bans.
    """
    cached = _read_fresh_json(SHARED_FUNDING_PATH, ttl_seconds)
    if isinstance(cached, list) and cached:
        return cached
    if is_binance_ip_backed_off():
        stale = _read_json_any(SHARED_FUNDING_PATH)
        return stale if isinstance(stale, list) else []

    with _key_lock("funding_rates"):
        cached = _read_fresh_json(SHARED_FUNDING_PATH, ttl_seconds)
        if isinstance(cached, list) and cached:
            return cached
        try:
            data = _fetch_json(f"{BINANCE_FAPI_BASE}/fapi/v1/premiumIndex", timeout=timeout)
            if isinstance(data, dict):
                data = [data]
            if isinstance(data, list) and data:
                _atomic_write_json(SHARED_FUNDING_PATH, data)
            return data if isinstance(data, list) else []
        except Exception:
            stale = _read_json_any(SHARED_FUNDING_PATH)
            if isinstance(stale, list) and stale:
                return stale
            raise


def _find_fresh_superset_klines(
    sym: str,
    interval: str,
    min_limit: int,
    ttl_seconds: int,
) -> Optional[List[Any]]:
    """
    Reuse a fresh cached klines file fetched by ANY other bot for the same (symbol, interval)
    whose cached bar count >= min_limit (e.g., HVN fetched AVAXUSDT_1h_500.json -> Neural Forecaster
    needing 264 bars gets instant tail slice with ZERO redundant Binance REST calls).
    """
    if not os.path.isdir(SHARED_KLINES_DIR):
        return None
    prefix = f"{sym}_{interval}_"
    now = time.time()
    best_path: Optional[str] = None
    best_mtime: float = -1.0
    try:
        for fname in os.listdir(SHARED_KLINES_DIR):
            if not (fname.startswith(prefix) and fname.endswith(".json")):
                continue
            limit_part = fname[len(prefix) : -5]
            if not limit_part.isdigit():
                continue
            cached_lim = int(limit_part)
            if cached_lim < min_limit:
                continue
            fpath = os.path.join(SHARED_KLINES_DIR, fname)
            mtime = os.path.getmtime(fpath)
            if (now - mtime) <= ttl_seconds and mtime > best_mtime:
                best_mtime = mtime
                best_path = fpath
    except Exception:
        return None
    if best_path is None:
        return None
    data = _read_json_any(best_path)
    if isinstance(data, list) and len(data) >= min_limit:
        return data[-min_limit:]
    return None


def get_shared_klines_with_meta(
    symbol: str,
    interval: str = "1m",
    limit: int = 100,
    ttl_seconds: int = 30,
    timeout: int = 10,
) -> Tuple[List[Any], str]:
    """
    Return `(klines, source_tag)` sharing across ALL bots with exact + superset reuse,
    single-flight per `(symbol, interval)` lock, and global 418/429 IP backoff.
    """
    sym = symbol.upper().strip()
    lim = max(1, min(1500, int(limit)))
    cache_path = os.path.join(SHARED_KLINES_DIR, f"{sym}_{interval}_{lim}.json")

    cached = _read_fresh_json(cache_path, ttl_seconds)
    if isinstance(cached, list) and cached:
        return cached, "SHARED_CACHE_HIT"

    superset = _find_fresh_superset_klines(sym, interval, lim, ttl_seconds)
    if superset is not None:
        return superset, "SHARED_SUPERSET_HIT"

    if is_binance_ip_backed_off():
        stale = _read_json_any(cache_path)
        return (stale if isinstance(stale, list) else []), "BACKOFF_STALE_CACHE"

    with _key_lock(f"klines:{sym}:{interval}"):
        cached = _read_fresh_json(cache_path, ttl_seconds)
        if isinstance(cached, list) and cached:
            return cached, "SHARED_CACHE_HIT"
        superset = _find_fresh_superset_klines(sym, interval, lim, ttl_seconds)
        if superset is not None:
            return superset, "SHARED_SUPERSET_HIT"

        url = f"{BINANCE_FAPI_BASE}/fapi/v1/klines?symbol={sym}&interval={interval}&limit={lim}"
        try:
            data = _fetch_json(url, timeout=timeout)
            if isinstance(data, list) and data:
                _atomic_write_json(cache_path, data)
            return (data if isinstance(data, list) else []), "LIVE_BINANCE_FETCH"
        except Exception:
            stale = _read_json_any(cache_path)
            if isinstance(stale, list) and stale:
                return stale, "STALE_CACHE_FALLBACK"
            raise


def get_shared_klines(
    symbol: str,
    interval: str = "1m",
    limit: int = 100,
    ttl_seconds: int = 30,
    timeout: int = 10,
) -> List[Any]:
    """Return Binance USD-M klines for (symbol, interval), sharing across all bots with 418 backoff."""
    data, _source = get_shared_klines_with_meta(
        symbol=symbol,
        interval=interval,
        limit=limit,
        ttl_seconds=ttl_seconds,
        timeout=timeout,
    )
    return data
