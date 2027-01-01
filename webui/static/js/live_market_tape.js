/* ============================================================================
   KRONOS LIVE SUB-SECOND FUTURES MARKET TAPE & WATCHLIST
   - Consumes shared Binance !miniTicker@arr stream via 'kronos:tickers' event
   - Falls back to /api/macro/overview & /api/binance/symbols for instant boot
   - Displays live bot ownership tags, tick flashes, sort modes & quick-inspect
   ============================================================================ */

(function (global) {
  'use strict';

  const PINNED_KEY = 'kronos_pinned_symbols_v1';
  const TAPE_PREFS_KEY = 'kronos_tape_prefs_v1';
  const DEFAULT_PINNED = [
    'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'LINKUSDT',
    'XRPUSDT', 'SUIUSDT', 'DOGEUSDT', 'AVAXUSDT', 'RENDERUSDT', '1000PEPEUSDT',
  ];

  const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));

  const tapeState = {
    tickers: new Map(), // symbol -> { symbol, price, open, high, low, quoteVol, chgPct, lastDir, updatedMs }
    owners: new Map(),  // symbol -> label
    availableSymbols: [...DEFAULT_PINNED],
    pinned: [],
    sortMode: 'PINNED', // 'PINNED' | 'GAINERS' | 'LOSERS' | 'VOLUME'
    collapsed: false,
    renderScheduled: false,
  };

  function loadPinned() {
    try {
      const raw = localStorage.getItem(PINNED_KEY);
      const arr = raw ? JSON.parse(raw) : null;
      if (Array.isArray(arr) && arr.length) return arr.map((s) => String(s).toUpperCase());
    } catch (_) {}
    return [...DEFAULT_PINNED];
  }

  function savePinned() {
    try {
      localStorage.setItem(PINNED_KEY, JSON.stringify(tapeState.pinned));
    } catch (_) {}
  }

  function loadTapePrefs() {
    try {
      const raw = localStorage.getItem(TAPE_PREFS_KEY);
      if (raw) {
        const p = JSON.parse(raw);
        if (p.sortMode) tapeState.sortMode = p.sortMode;
        if (typeof p.collapsed === 'boolean') tapeState.collapsed = p.collapsed;
      }
    } catch (_) {}
  }

  function saveTapePrefs() {
    try {
      localStorage.setItem(
        TAPE_PREFS_KEY,
        JSON.stringify({ sortMode: tapeState.sortMode, collapsed: tapeState.collapsed })
      );
    } catch (_) {}
  }

  function fmtCompactVol(v) {
    const n = Number(v || 0);
    if (!Number.isFinite(n) || n <= 0) return '--';
    if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${n.toFixed(0)}`;
  }

  function fmtPriceSafe(price) {
    if (global.KronosUI && typeof global.KronosUI.formatAssetPrice === 'function') {
      const prec = global.KronosUI.getAssetPrecisionConfig(price).precision;
      return `$${global.KronosUI.formatAssetPrice(price, prec)}`;
    }
    return `$${Number(price || 0).toFixed(2)}`;
  }

  function upsertTicker(sym, price, open, high, low, quoteVol, chgOverride) {
    const s = String(sym || '').toUpperCase();
    if (!s || !Number.isFinite(price) || price <= 0) return;
    const prev = tapeState.tickers.get(s);
    const chgPct = typeof chgOverride === 'number'
      ? chgOverride
      : (open > 0 ? ((price - open) / open) * 100 : (prev ? prev.chgPct : 0));

    let lastDir = '';
    if (prev && prev.price !== price) {
      lastDir = price > prev.price ? 'up' : 'down';
    }

    tapeState.tickers.set(s, {
      symbol: s,
      price,
      open: open || (prev ? prev.open : price),
      high: high || (prev ? prev.high : price),
      low: low || (prev ? prev.low : price),
      quoteVol: quoteVol || (prev ? prev.quoteVol : 0),
      chgPct,
      lastDir,
      updatedMs: Date.now(),
    });
  }

  function scheduleRender() {
    if (tapeState.renderScheduled) return;
    tapeState.renderScheduled = true;
    requestAnimationFrame(() => {
      tapeState.renderScheduled = false;
      renderTape();
    });
  }

  function renderPinSelect() {
    const sel = document.getElementById('k-tape-pin-select');
    if (!sel) return;
    const pinnedSet = new Set(tapeState.pinned);
    const options = tapeState.availableSymbols.filter((s) => !pinnedSet.has(s));
    sel.innerHTML = `<option value="">+ Pin Symbol</option>` +
      options.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
  }

  function renderTape() {
    const root = document.getElementById('kronos-market-tape');
    const strip = document.getElementById('k-tape-strip');
    const metaEl = document.getElementById('k-tape-meta');
    if (!root || !strip) return;

    root.classList.toggle('is-collapsed', tapeState.collapsed);
    const togBtn = document.getElementById('k-tape-collapse-btn');
    if (togBtn) togBtn.textContent = tapeState.collapsed ? 'Expand' : 'Collapse';

    root.querySelectorAll('[data-tape-sort]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-tape-sort') === tapeState.sortMode);
    });

    let list = tapeState.pinned.map((sym) => {
      return tapeState.tickers.get(sym) || {
        symbol: sym,
        price: 0,
        open: 0,
        high: 0,
        low: 0,
        quoteVol: 0,
        chgPct: 0,
        lastDir: '',
        updatedMs: 0,
      };
    });

    if (tapeState.sortMode === 'GAINERS') {
      list = [...list].sort((a, b) => b.chgPct - a.chgPct);
    } else if (tapeState.sortMode === 'LOSERS') {
      list = [...list].sort((a, b) => a.chgPct - b.chgPct);
    } else if (tapeState.sortMode === 'VOLUME') {
      list = [...list].sort((a, b) => b.quoteVol - a.quoteVol);
    }

    const activeCount = list.filter((x) => x.price > 0).length;
    if (metaEl) {
      metaEl.textContent = `${activeCount}/${list.length} live feeds · Click any tile to inspect or open chart`;
    }

    if (tapeState.collapsed) return;

    const now = Date.now();
    strip.innerHTML = list
      .map((t) => {
        const isPos = t.chgPct >= 0;
        const flashCls = now - t.updatedMs < 900 && t.lastDir ? (t.lastDir === 'up' ? 'tick-up' : 'tick-down') : '';
        const owner = tapeState.owners.get(t.symbol) || '';
        const shortSym = t.symbol.replace('USDT', '');
        const priceTxt = t.price > 0 ? fmtPriceSafe(t.price) : '--';
        const chgTxt = t.price > 0 ? `${isPos ? '+' : ''}${t.chgPct.toFixed(2)}%` : '--';

        return `
          <button type="button" class="k-ticker-chip ${flashCls}" data-tape-sym="${esc(t.symbol)}" title="Inspect ${esc(t.symbol)} or jump to chart">
            <div class="k-ticker-top">
              <span class="k-ticker-sym">${esc(shortSym)}<span style="color:var(--text-muted);font-weight:500;">/USDT</span></span>
              <span class="k-ticker-chg ${isPos ? 'pos' : 'neg'}">${esc(chgTxt)}</span>
            </div>
            <div class="k-ticker-mid">
              <span class="k-ticker-price">${esc(priceTxt)}</span>
              <span class="k-ticker-vol">${esc(fmtCompactVol(t.quoteVol))}</span>
            </div>
            ${owner ? `<span class="k-ticker-owner">${esc(owner)}</span>` : ''}
          </button>
        `;
      })
      .join('');
  }

  function inspectTicker(sym) {
    const t = tapeState.tickers.get(sym) || { symbol: sym, price: 0, open: 0, high: 0, low: 0, quoteVol: 0, chgPct: 0 };
    const owner = tapeState.owners.get(sym) || 'Unassigned';

    if (typeof global.openKronosInspector === 'function') {
      global.openKronosInspector({
        eyebrow: 'LIVE FUTURES MARKET TAPE',
        title: `${sym} · Real-Time Telemetry`,
        fields: [
          { label: 'Symbol', value: sym },
          { label: 'Mark Price', value: t.price > 0 ? fmtPriceSafe(t.price) : '--' },
          { label: '24h Change', value: `${t.chgPct >= 0 ? '+' : ''}${t.chgPct.toFixed(2)}%` },
          { label: '24h High / Low', value: t.high > 0 ? `${fmtPriceSafe(t.high)} / ${fmtPriceSafe(t.low)}` : '--' },
          { label: '24h Quote Volume', value: fmtCompactVol(t.quoteVol) },
          { label: 'Active Bot Owner', value: owner },
        ],
        raw: t,
        actions: [
          {
            label: 'Open Candlesticks',
            className: 'btn-primary btn-sm',
            onClick: () => global.openNeonCandlesticks?.(sym),
          },
          {
            label: 'Open BOT-05',
            className: 'btn-secondary btn-sm',
            onClick: () => global.openBot5Symbol?.(sym),
          },
          {
            label: 'Open BOT-06',
            className: 'btn-secondary btn-sm',
            onClick: () => global.openBot6Symbol?.(sym),
          },
          {
            label: tapeState.pinned.includes(sym) ? 'Unpin from Tape' : 'Pin to Tape',
            className: 'btn-danger btn-sm',
            onClick: () => {
              if (tapeState.pinned.includes(sym)) {
                if (tapeState.pinned.length > 1) {
                  tapeState.pinned = tapeState.pinned.filter((x) => x !== sym);
                }
              } else {
                tapeState.pinned.push(sym);
              }
              savePinned();
              renderPinSelect();
              scheduleRender();
            },
          },
        ],
      });
    } else if (typeof global.openNeonCandlesticks === 'function') {
      global.openNeonCandlesticks(sym);
    }
  }

  async function hydrateTapeFallbackAndOwners() {
    const fetchSafe = async (url) => {
      try {
        const r = await fetch(url, { cache: 'no-store' });
        return r.ok ? await r.json() : null;
      } catch (_) {
        return null;
      }
    };

    const [symRes, macroRes, b5Res, b6Res, krRes, hvnRes] = await Promise.all([
      fetchSafe('/api/binance/symbols'),
      fetchSafe('/api/macro/overview'),
      fetchSafe('/api/bot5/state'),
      fetchSafe('/api/bot6/state'),
      fetchSafe('/api/kronos-bot/state'),
      fetchSafe('/api/hvn-absorption/status'),
    ]);

    if (symRes && Array.isArray(symRes.symbols)) {
      tapeState.availableSymbols = Array.from(
        new Set([...DEFAULT_PINNED, ...symRes.symbols.map((s) => String(s).toUpperCase())])
      );
      renderPinSelect();
    }

    if (macroRes && Array.isArray(macroRes.assets)) {
      macroRes.assets.forEach((a) => {
        const sym = String(a.symbol || '').toUpperCase();
        const price = Number(a.price || a.last_price || 0);
        const chg = Number(a.change_24h_pct || a.price_change_pct || 0);
        const vol = Number(a.quote_volume || a.volume_usd || 0);
        if (sym && price > 0 && !tapeState.tickers.has(sym)) {
          upsertTicker(sym, price, 0, 0, 0, vol, chg);
        }
      });
    }

    tapeState.owners.clear();
    (b5Res?.state?.open_positions || []).forEach((p) => tapeState.owners.set(String(p.symbol).toUpperCase(), 'BOT-05'));
    (b6Res?.state?.open_positions || []).forEach((p) => tapeState.owners.set(String(p.symbol).toUpperCase(), 'BOT-06'));
    Object.values(krRes?.state?.active_positions || {}).forEach((p) => tapeState.owners.set(String(p.symbol).toUpperCase(), 'BOT-08'));
    if (hvnRes?.telemetry?.symbol) {
      const hs = String(hvnRes.telemetry.symbol).toUpperCase();
      if (!tapeState.owners.has(hs)) tapeState.owners.set(hs, 'BOT-07 WATCH');
    }

    scheduleRender();
  }

  function initLiveMarketTape() {
    loadTapePrefs();
    tapeState.pinned = loadPinned();

    const root = document.getElementById('kronos-market-tape');
    if (!root) return;

    renderPinSelect();

    root.querySelectorAll('[data-tape-sort]').forEach((btn) => {
      btn.addEventListener('click', () => {
        tapeState.sortMode = btn.getAttribute('data-tape-sort');
        saveTapePrefs();
        scheduleRender();
      });
    });

    document.getElementById('k-tape-collapse-btn')?.addEventListener('click', () => {
      tapeState.collapsed = !tapeState.collapsed;
      saveTapePrefs();
      renderTape();
    });

    document.getElementById('k-tape-pin-select')?.addEventListener('change', (e) => {
      const sym = String(e.target.value || '').toUpperCase();
      if (sym && !tapeState.pinned.includes(sym)) {
        tapeState.pinned.push(sym);
        savePinned();
        renderPinSelect();
        scheduleRender();
      }
      e.target.value = '';
    });

    document.getElementById('k-tape-strip')?.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-tape-sym]');
      if (!chip) return;
      inspectTicker(chip.getAttribute('data-tape-sym'));
    });

    window.addEventListener('kronos:tickers', (e) => {
      const list = Array.isArray(e.detail) ? e.detail : [];
      const pinnedSet = new Set(tapeState.pinned);
      let hit = false;
      for (let i = 0; i < list.length; i += 1) {
        const t = list[i];
        const s = String(t.s || '').toUpperCase();
        if (!pinnedSet.has(s)) continue;
        upsertTicker(s, parseFloat(t.c), parseFloat(t.o), parseFloat(t.h), parseFloat(t.l), parseFloat(t.q));
        hit = true;
      }
      if (hit) scheduleRender();
    });

    hydrateTapeFallbackAndOwners();
    if (global.KronosUI && typeof global.KronosUI.registerPollTask === 'function') {
      global.KronosUI.registerPollTask('live-market-tape-owners', hydrateTapeFallbackAndOwners, 15000);
    }
  }

  global.KronosMarketTape = {
    toggle: () => {
      tapeState.collapsed = !tapeState.collapsed;
      saveTapePrefs();
      renderTape();
    },
    refresh: hydrateTapeFallbackAndOwners,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initLiveMarketTape);
  } else {
    initLiveMarketTape();
  }
})(window);
