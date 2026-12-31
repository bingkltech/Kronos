/* ============================================================================
   DEDICATED BOT-05 (NEON-5) & BOT-06 (NEON-6) INDEPENDENT DASHBOARDS & CHARTS
   - Completely separate state, endpoints (/api/bot5/* vs /api/bot6/*),
     TradingView Lightweight Candlestick + Bracket Overlays, and D3 Equity Attribution.
   - Also hydrates the #neon-cs-chart-container Lightweight Chart on #view-neon.
   ============================================================================ */

(function () {
  'use strict';

  const esc = (v) => (window.KronosUI ? window.KronosUI.escapeHtml(v) : String(v ?? ''));
  const fmtUsd = (v, sign) => (window.KronosUI ? window.KronosUI.fmtUsd(v, sign) : `$${Number(v || 0).toFixed(2)}`);
  const fmtPrice = (v) => (window.KronosUI ? window.KronosUI.fmtPrice(v) : `$${Number(v || 0).toFixed(4)}`);

  function notify(msg, type) {
    if (window.KronosUI && typeof window.KronosUI.notifyUser === 'function') {
      window.KronosUI.notifyUser(msg, type || 'info');
    } else if (typeof window.showStatus === 'function') {
      window.showStatus(type || 'info', msg);
    }
  }

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = val;
  }

  // ==========================================================================
  // UNIFIED KRONOS BASE CHART + SYNCED SUB-CHART + 1-CLICK AWS QUICK TRADE
  // ==========================================================================
  const baseChartRegistry = new Map();

  function openTwinAwsContextMenu(ev, botId, sym, snapshot) {
    if (!window.KronosAwsQuickTrade) return;
    const targetSym = String(sym || 'BTCUSDT').toUpperCase();
    const evals = (snapshot && snapshot.scanner && snapshot.scanner.evaluations) || [];
    const row = evals.find((r) => r.symbol === targetSym) || {};
    const tk = row.ticket || {};
    const isBot6 = botId === 'BOT-06';
    window.KronosAwsQuickTrade.openMenu(ev, {
      symbol: targetSym,
      bot_id: botId,
      side: tk.side || (row.direction === 'SHORT' ? 'SELL' : 'BUY'),
      entry_price: Number(tk.entry_price || row.passive_limit_price || row.mark_price || 0),
      mark_price: Number(row.mark_price || 0),
      stop_loss: Number(tk.stop_loss || 0),
      take_profit: Number(tk.take_profit || 0),
      leverage: Number((snapshot && snapshot.config && snapshot.config.max_leverage) || (isBot6 ? 3 : 3.5)),
      verdict: row.approved ? 'GO' : (row.veto_reason || 'WAIT'),
      onInspect: (s) => (isBot6 ? window.selectBot6Symbol(s) : window.selectBot5Symbol(s)),
      onPaperOrder: (s) => (isBot6 ? window.dispatchBot6OrderUI(s, !row.approved) : window.dispatchBot5OrderUI(s, !row.approved)),
    });
  }

  function renderUnifiedKronosTwinChart(containerId, subContainerId, chartPayload, opts) {
    const container = document.getElementById(containerId);
    const subContainer = document.getElementById(subContainerId);
    if (!container) return;
    if (!window.KronosBaseChart) {
      renderLightweightCandleChart(containerId, chartPayload, opts);
      renderStrategyGateSubchart(subContainerId, (chartPayload && chartPayload.overlay) || chartPayload, opts && opts.mode);
      return;
    }

    const overlay = (chartPayload && chartPayload.overlay) || chartPayload || {};
    const candles = Array.isArray(overlay.candles) ? overlay.candles : [];
    const activePos = chartPayload && chartPayload.active_position;
    const ev = chartPayload && chartPayload.evaluation;
    const ticket = (ev && ev.ticket) || null;
    const bracketSrc = activePos || ticket;
    const mode = (opts && opts.mode) || 'bot5';
    const botId = mode === 'bot6' ? 'BOT-06' : 'BOT-05';

    let rec = baseChartRegistry.get(containerId);
    if (!rec) {
      container.innerHTML = `<canvas id="${containerId}-canvas" style="display:block;width:100%;height:100%;"></canvas>`;
      const mainCanvas = document.getElementById(`${containerId}-canvas`);
      const mainChart = window.KronosBaseChart.create(mainCanvas, {
        height: Math.max(260, container.clientHeight || 350),
        showPoc: false,
        showVolume: true,
        showBracket: true,
        onContextMenu: (e) => {
          const snap = mode === 'bot6' ? b6.snapshot : b5.snapshot;
          const sym = mode === 'bot6' ? b6.symbol : b5.symbol;
          openTwinAwsContextMenu(e, botId, sym, snap);
        },
      });
      let subChart = null;
      if (subContainer) {
        subContainer.innerHTML = `<canvas id="${subContainerId}-canvas" style="display:block;width:100%;height:100%;"></canvas>`;
        const subCanvas = document.getElementById(`${subContainerId}-canvas`);
        subChart = window.KronosBaseChart.createSubChart(subCanvas, {
          height: Math.max(110, subContainer.clientHeight || 150),
          mainChart,
        });
      }
      if (typeof window.ResizeObserver !== 'undefined') {
        const roMain = new window.ResizeObserver((entries) => {
          for (const e of entries) {
            const h = Math.floor(e.contentRect.height);
            if (h >= 180) mainChart.setOptions({ height: h });
          }
        });
        roMain.observe(container);
        if (subContainer && subChart) {
          const roSub = new window.ResizeObserver((entries) => {
            for (const e of entries) {
              const h = Math.floor(e.contentRect.height);
              if (h >= 90) subChart.setOptions({ height: h });
            }
          });
          roSub.observe(subContainer);
        }
      }
      rec = { mainChart, subChart };
      baseChartRegistry.set(containerId, rec);
    }

    const chartOverlays = [];
    if (mode === 'bot6' && Array.isArray(overlay.maker_pocket_high) && Array.isArray(overlay.maker_pocket_low)) {
      chartOverlays.push({
        type: 'band',
        upper: overlay.maker_pocket_high.map((p) => Number(p.value)),
        lower: overlay.maker_pocket_low.map((p) => Number(p.value)),
        fillColor: 'rgba(45, 212, 191, 0.08)',
        strokeColor: 'rgba(45, 212, 191, 0.65)',
        dashed: true,
      });
    }
    if (Array.isArray(overlay.ema_9) && overlay.ema_9.length) {
      chartOverlays.push({ type: 'line', values: overlay.ema_9.map((p) => Number(p.value)), color: '#38bdf8', width: 1.2 });
    }
    if (Array.isArray(overlay.ema_21) && overlay.ema_21.length) {
      chartOverlays.push({ type: 'line', values: overlay.ema_21.map((p) => Number(p.value)), color: '#a855f7', width: 1.8 });
    }
    if (Array.isArray(overlay.ema_55) && overlay.ema_55.length) {
      chartOverlays.push({ type: 'line', values: overlay.ema_55.map((p) => Number(p.value)), color: '#f59e0b', width: 1.2 });
    }
    if (Array.isArray(overlay.vwap_24h) && overlay.vwap_24h.length) {
      chartOverlays.push({ type: 'line', values: overlay.vwap_24h.map((p) => Number(p.value)), color: '#94a3b8', width: 1.0 });
    }

    const bracket = bracketSrc ? {
      side: bracketSrc.side || (bracketSrc.direction === 'SHORT' ? 'SELL' : 'BUY'),
      entry: Number(bracketSrc.entry_price) || null,
      sl: Number(bracketSrc.stop_loss) || null,
      tp: Number(bracketSrc.take_profit) || null,
      ratchet: Number(bracketSrc.be_lock_trigger || bracketSrc.trail_start_trigger) || null,
      ratchetActive: Boolean(bracketSrc.be_locked || bracketSrc.trail_active),
      active: Boolean(activePos || (ev && ev.approved)),
    } : null;

    rec.mainChart.setData({
      candles: candles.map((c) => ({
        time: Number(c.time),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
        volume: Number(c.volume || 0),
      })),
      live_mark_price: ev ? Number(ev.mark_price) : (candles.length ? Number(candles[candles.length - 1].close) : null),
      overlays: chartOverlays,
      bracket,
    });

    if (rec.subChart && Array.isArray(overlay.adx_14_series) && overlay.adx_14_series.length) {
      const adxVals = overlay.adx_14_series.map((p) => Number(p.value));
      rec.subChart.setData({
        title: mode === 'bot6' ? 'Wilder ADX(14) [15–34 Maker Band]' : 'Wilder ADX(14) [22–55 Trend Band]',
        series: [{ values: adxVals, color: mode === 'bot6' ? '#2dd4bf' : '#22d3ee', width: 1.8 }],
        hlines: mode === 'bot6'
          ? [{ value: 15, color: '#2dd4bf', label: '15' }, { value: 34, color: '#f43f5e', label: '34 Veto' }]
          : [{ value: 22, color: '#22d3ee', label: '22' }, { value: 55, color: '#f59e0b', label: '55' }],
      });
    }
  }

  const twinTableWrapCache = new Map();

  function renderUnifiedTwinScannerTable(tbodyId, rows, botId, onSelectSym, onOrderSym, snapshot) {
    let wrap = twinTableWrapCache.get(tbodyId);
    if (!wrap || !document.body.contains(wrap)) {
      const tbody = document.getElementById(tbodyId);
      if (!tbody) return;
      wrap = tbody.closest('.table-scroll-wrap') || tbody.parentElement;
      if (wrap) twinTableWrapCache.set(tbodyId, wrap);
    }
    if (window.KronosTable && wrap) {
      const isBot6 = botId === 'BOT-06';
      const gatesPassed = (r) => (Array.isArray(r.gates) ? r.gates.filter((g) => g && g.passed).length : 0);
      const gatesTotal = (r) => (Array.isArray(r.gates) && r.gates.length ? r.gates.length : 6);
      const approvalRank = (r) => (r.approved ? 10000 : 0) + gatesPassed(r) * 1000 + Number(r.conviction_pct || 0);
      window.KronosTable.render(wrap, {
        rows: rows || [],
        searchable: true,
        defaultSort: { key: 'conviction_pct', dir: 'desc' },
        emptyText: `No ${botId} Darwin candidates evaluated yet.`,
        rowTitle: 'Left-click to inspect · Right-click for 1-Click AWS Live Order',
        onRowClick: (r) => onSelectSym(r.symbol),
        onRowContextMenu: (r, ev) => openTwinAwsContextMenu(ev, botId, r.symbol, snapshot),
        columns: [
          { key: 'symbol', label: 'Symbol', render: (r) => `<strong>${esc(r.symbol)}</strong><div class="text-muted" style="font-size:10px;">${esc(r.darwin_cell || 'DARWIN')} · ${esc(r.adaptive_risk_scale || '1')}x</div>` },
          { key: 'mark_price', label: 'Mark', mono: true, sortValue: (r) => Number(r.mark_price || 0), render: (r) => fmtPrice(r.mark_price) },
          ...(isBot6 ? [{ key: 'passive_limit_price', label: 'GTX Limit', mono: true, sortValue: (r) => Number(r.limit_discount_bps || 0), render: (r) => `<span class="text-cyan">${fmtPrice(r.passive_limit_price)} (-${esc(r.limit_discount_bps)}bps)</span>` }] : []),
          { key: 'direction', label: 'Dir', render: (r) => `<span class="badge-regime ${r.direction === 'LONG' ? 'regime-bull' : r.direction === 'SHORT' ? 'regime-bear' : 'regime-chop'}">${esc(r.direction)}</span>` },
          { key: 'adx_14', label: isBot6 ? 'ADX / RSI' : 'ADX / Ext', mono: true, sortValue: (r) => Number(r.adx_14 || 0), render: (r) => isBot6 ? `${esc(r.adx_14)} / ${esc(r.rsi_14)}` : `${esc(r.adx_14)} / ${esc(r.extension_atr)}x` },
          { key: 'conviction_pct', label: 'Gates / Score', mono: true, sortValue: approvalRank, render: (r) => `<strong class="${r.approved ? 'text-pos' : ''}">${gatesPassed(r)}/${gatesTotal(r)}</strong> <span class="text-muted">${r.conviction_pct}%</span>` },
          { key: 'veto_reason', label: 'Gate Status', render: (r) => `<span style="font-size:11px;">${esc(r.veto_reason || 'All 6 Gates Passed')}</span>` },
          { key: 'action', label: 'Action', sortable: false, render: (r) => r.ticket ? `<button type="button" class="${r.approved ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="event.stopPropagation();${onOrderSym}('${esc(r.symbol)}', ${!r.approved})">${r.approved ? (isBot6 ? 'Post GTX' : 'Execute') : 'Stage'}</button>` : '--' },
        ],
      });
      return;
    }
  }

  // ==========================================================================
  // SHARED TRADINGVIEW LIGHTWEIGHT CHART RENDERER WITH BRACKET PRICE LINES
  // ==========================================================================
  const chartRegistry = new Map();

  function renderLightweightCandleChart(containerId, chartPayload, opts) {
    const container = document.getElementById(containerId);
    if (!container) return;
    if (typeof window.LightweightCharts === 'undefined') {
      container.innerHTML =
        '<div style="padding:24px;color:#94a3b8;font-size:12px;">TradingView Lightweight Charts library unavailable.</div>';
      return;
    }

    const overlay = (chartPayload && chartPayload.overlay) || chartPayload || {};
    const candles = Array.isArray(overlay.candles) ? overlay.candles : [];
    if (!candles.length) {
      container.innerHTML =
        '<div style="padding:24px;color:#94a3b8;font-size:12px;">Awaiting confirmed OHLCV candles...</div>';
      return;
    }

    // Dispose prior chart & observer cleanly to refresh price lines
    const prev = chartRegistry.get(containerId);
    if (prev) {
      if (prev.ro) {
        try { prev.ro.disconnect(); } catch (_) {}
      }
      if (prev.chart) {
        try { prev.chart.remove(); } catch (_) {}
      }
      chartRegistry.delete(containerId);
    }
    container.innerHTML = '';

    const rect = container.getBoundingClientRect();
    const width = Math.max(320, Math.floor(rect.width || container.clientWidth || 720));
    const height = Math.max(260, Math.floor(rect.height || 330));

    const LWC = window.LightweightCharts;
    const chart = LWC.createChart(container, {
      width,
      height,
      layout: {
        background: { type: 'solid', color: '#0b0f19' },
        textColor: '#94a3b8',
        fontFamily: "'JetBrains Mono', monospace",
        fontSize: 11,
      },
      grid: {
        vertLines: { color: 'rgba(51, 65, 85, 0.25)' },
        horzLines: { color: 'rgba(51, 65, 85, 0.25)' },
      },
      crosshair: {
        mode: LWC.CrosshairMode ? LWC.CrosshairMode.Normal : 0,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        axisPressedMouseMove: { time: true, price: true },
        axisDoubleClickReset: { time: true, price: true },
        mouseWheel: true,
        pinch: true,
      },
      rightPriceScale: {
        borderColor: 'rgba(71, 85, 105, 0.5)',
        autoScale: true,
        scaleMargins: { top: 0.08, bottom: 0.08 },
      },
      timeScale: {
        borderColor: 'rgba(71, 85, 105, 0.5)',
        timeVisible: true,
        secondsVisible: false,
      },
    });

    const accentUp = (opts && opts.upColor) || '#22d3ee';
    const candleSeries = chart.addCandlestickSeries({
      upColor: accentUp,
      downColor: '#f43f5e',
      borderUpColor: accentUp,
      borderDownColor: '#f43f5e',
      wickUpColor: accentUp,
      wickDownColor: '#f43f5e',
    });
    candleSeries.setData(
      candles.map((c) => ({
        time: Number(c.time),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
      }))
    );

    if (Array.isArray(overlay.pattern_markers) && overlay.pattern_markers.length && typeof candleSeries.setMarkers === 'function') {
      const sortedMarkers = [...overlay.pattern_markers].sort((a, b) => Number(a.time) - Number(b.time));
      candleSeries.setMarkers(sortedMarkers);
    }

    if (Array.isArray(overlay.ema_9) && overlay.ema_9.length) {
      const ema9 = chart.addLineSeries({
        color: '#38bdf8',
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      ema9.setData(overlay.ema_9);
    }

    if (Array.isArray(overlay.ema_21) && overlay.ema_21.length) {
      const ema21 = chart.addLineSeries({
        color: '#a855f7',
        lineWidth: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      ema21.setData(overlay.ema_21);
    }

    if (Array.isArray(overlay.ema_55) && overlay.ema_55.length) {
      const ema55 = chart.addLineSeries({
        color: '#f59e0b',
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      ema55.setData(overlay.ema_55);
    }

    if (Array.isArray(overlay.vwap_24h) && overlay.vwap_24h.length) {
      const vwap = chart.addLineSeries({
        color: '#94a3b8',
        lineWidth: 1,
        lineStyle: 1,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      vwap.setData(overlay.vwap_24h);
    }

    if (opts && opts.showMakerPocket && Array.isArray(overlay.maker_pocket_low) && overlay.maker_pocket_low.length) {
      const pocketLo = chart.addLineSeries({
        color: 'rgba(45, 212, 191, 0.72)',
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      pocketLo.setData(overlay.maker_pocket_low);
    }
    if (opts && opts.showMakerPocket && Array.isArray(overlay.maker_pocket_high) && overlay.maker_pocket_high.length) {
      const pocketHi = chart.addLineSeries({
        color: 'rgba(45, 212, 191, 0.45)',
        lineWidth: 1,
        lineStyle: 2,
        priceLineVisible: false,
        lastValueVisible: false,
      });
      pocketHi.setData(overlay.maker_pocket_high);
    }

    // Draw Active Position OR Staged Ticket Exact-Decimal Price Lines
    const activePos = chartPayload && chartPayload.active_position;
    const evalTicket = chartPayload && chartPayload.evaluation && chartPayload.evaluation.ticket;
    const bracket = activePos || evalTicket;

    if (bracket && typeof candleSeries.createPriceLine === 'function') {
      const entryNum = Number(bracket.entry_price);
      const slNum = Number(bracket.stop_loss);
      const tpNum = Number(bracket.take_profit);
      const beTrigNum = Number(bracket.be_lock_trigger || bracket.be_lock_price || 0);
      const trailTrigNum = Number(bracket.trail_start_trigger || bracket.trail_start_price || 0);
      const isRestingLimit =
        bracket.order_state === 'RESTING_POST_ONLY' || bracket.order_type === 'POST_ONLY_MAKER_LIMIT';

      if (entryNum > 0) {
        candleSeries.createPriceLine({
          price: entryNum,
          color: isRestingLimit ? '#2dd4bf' : '#38bdf8',
          lineWidth: 2,
          lineStyle: isRestingLimit ? 2 : 0,
          axisLabelVisible: true,
          title: activePos
            ? isRestingLimit
              ? 'GTX MAKER LIMIT'
              : 'ACTIVE ENTRY'
            : isRestingLimit
            ? 'STAGED GTX LIMIT (2bps)'
            : 'CONFIRMED ENTRY',
        });
      }
      if (slNum > 0) {
        candleSeries.createPriceLine({
          price: slNum,
          color: '#f43f5e',
          lineWidth: 2,
          lineStyle: 0,
          axisLabelVisible: true,
          title: activePos && activePos.be_locked ? 'RATCHETED SL' : 'STOP LOSS',
        });
      }
      if (beTrigNum > 0) {
        candleSeries.createPriceLine({
          price: beTrigNum,
          color: '#fbbf24',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: 'BE+FEE RATCHET',
        });
      }
      if (trailTrigNum > 0 && opts && opts.showTrail) {
        candleSeries.createPriceLine({
          price: trailTrigNum,
          color: '#c084fc',
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: '1.30R ATR TRAIL',
        });
      }
      if (tpNum > 0) {
        candleSeries.createPriceLine({
          price: tpNum,
          color: '#34d399',
          lineWidth: 2,
          lineStyle: 0,
          axisLabelVisible: true,
          title: isRestingLimit ? 'MAKER TP (1.55R)' : 'RUNNER TP (2.30R)',
        });
      }
    }

    chart.timeScale().fitContent();

    // Dynamic vertical price zoom via Shift+Wheel or Wheel on right price axis + Double-click auto-fit
    let vMargin = 0.08;
    const onWheelVerticalZoom = (e) => {
      const cRect = container.getBoundingClientRect();
      const onRightAxis = (cRect.right - e.clientX) <= 76;
      if (!e.shiftKey && !onRightAxis) return;
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaY > 0 ? 0.025 : -0.025;
      vMargin = Math.max(0.01, Math.min(0.42, vMargin + delta));
      chart.priceScale('right').applyOptions({
        autoScale: true,
        scaleMargins: { top: vMargin, bottom: vMargin },
      });
    };
    const onDblClickReset = () => {
      vMargin = 0.08;
      chart.priceScale('right').applyOptions({
        autoScale: true,
        scaleMargins: { top: 0.08, bottom: 0.08 },
      });
      chart.timeScale().fitContent();
    };
    if (container._vZoomHandler) container.removeEventListener('wheel', container._vZoomHandler, { capture: true });
    if (container._vResetHandler) container.removeEventListener('dblclick', container._vResetHandler);
    container._vZoomHandler = onWheelVerticalZoom;
    container._vResetHandler = onDblClickReset;
    container.addEventListener('wheel', onWheelVerticalZoom, { passive: false, capture: true });
    container.addEventListener('dblclick', onDblClickReset);

    // Dynamic ResizeObserver so dragging the chart frame vertically/horizontally resizes smoothly
    let ro = null;
    if (typeof window.ResizeObserver !== 'undefined') {
      ro = new window.ResizeObserver((entries) => {
        for (const entry of entries) {
          const w = Math.floor(entry.contentRect.width);
          const h = Math.floor(entry.contentRect.height);
          if (w > 120 && h > 120) {
            chart.applyOptions({ width: w, height: h });
          }
        }
      });
      ro.observe(container);
    }

    chartRegistry.set(containerId, { chart, candleSeries, ro });
  }

  function resizeRegisteredChart(containerId) {
    const rec = chartRegistry.get(containerId);
    const el = document.getElementById(containerId);
    if (!rec || !rec.chart || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 120 && rect.height > 120) {
      rec.chart.applyOptions({ width: Math.floor(rect.width), height: Math.floor(rect.height) });
    }
  }

  window.renderNeonLightweightCandles = function (payload) {
    if (!payload || !Array.isArray(payload.candles)) return;
    renderLightweightCandleChart(
      'neon-cs-chart-container',
      { overlay: payload, evaluation: null, active_position: null },
      { upColor: '#34d399', showTrail: false }
    );
  };

  window.resizeNeonCandlestickChart = function () {
    resizeRegisteredChart('neon-cs-chart-container');
    resizeRegisteredChart('bot5-candle-chart');
    resizeRegisteredChart('bot6-candle-chart');
  };

  // ==========================================================================
  // SHARED D3 COUNTERFACTUAL EQUITY ATTRIBUTION RENDERER
  // ==========================================================================
  function renderD3ComparisonCurve(hostId, series, primaryKey, secondaryKey, primaryColor, secondaryLabel) {
    const host = document.getElementById(hostId);
    if (!host || typeof window.d3 === 'undefined') return;
    if (!Array.isArray(series) || series.length < 3) {
      host.innerHTML = '<div style="padding:20px;color:#64748b;font-size:12px;">Insufficient historical bars for attribution curve.</div>';
      return;
    }

    const rect = host.getBoundingClientRect();
    const width = Math.max(300, Math.floor(rect.width || 480));
    const height = 230;
    const margin = { top: 16, right: 16, bottom: 26, left: 56 };
    const plotW = Math.max(120, width - margin.left - margin.right);
    const plotH = Math.max(100, height - margin.top - margin.bottom);

    const d3 = window.d3;
    host.innerHTML = '';

    const svg = d3
      .select(host)
      .append('svg')
      .attr('width', width)
      .attr('height', height)
      .attr('viewBox', `0 0 ${width} ${height}`);

    const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);
    const x = d3
      .scaleLinear()
      .domain([0, series.length - 1])
      .range([0, plotW]);

    const vals = [];
    series.forEach((pt) => {
      vals.push(Number(pt[primaryKey] || 200), Number(pt[secondaryKey] || 200), Number(pt.buy_hold_equity || 200));
    });
    const yMin = (d3.min(vals) ?? 190) - 2;
    const yMax = (d3.max(vals) ?? 215) + 2;
    const y = d3.scaleLinear().domain([yMin, yMax]).range([plotH, 0]);

    g.selectAll('.grid-h')
      .data(y.ticks(4))
      .enter()
      .append('line')
      .attr('x1', 0)
      .attr('x2', plotW)
      .attr('y1', (d) => y(d))
      .attr('y2', (d) => y(d))
      .attr('stroke', 'rgba(51,65,85,0.35)')
      .attr('stroke-dasharray', '3,3');

    const lineFn = (key) =>
      d3
        .line()
        .x((_, i) => x(i))
        .y((d) => y(Number(d[key] || 200)));

    // Buy & Hold reference
    g.append('path')
      .datum(series)
      .attr('fill', 'none')
      .attr('stroke', '#64748b')
      .attr('stroke-width', 1.2)
      .attr('stroke-dasharray', '4,4')
      .attr('d', lineFn('buy_hold_equity'));

    // Secondary counterfactual (Unratcheted OR Taker Chase)
    g.append('path')
      .datum(series)
      .attr('fill', 'none')
      .attr('stroke', '#f43f5e')
      .attr('stroke-width', 1.6)
      .attr('opacity', 0.85)
      .attr('d', lineFn(secondaryKey));

    // Primary Bot Equity Curve
    g.append('path')
      .datum(series)
      .attr('fill', 'none')
      .attr('stroke', primaryColor)
      .attr('stroke-width', 2.4)
      .attr('d', lineFn(primaryKey));

    const yAxis = d3.axisLeft(y).ticks(4).tickFormat((d) => `$${Number(d).toFixed(0)}`);
    g.append('g').call(yAxis).attr('color', '#64748b').style('font-size', '10px');

    const last = series[series.length - 1];
    const diff = Number(last[primaryKey] || 200) - Number(last[secondaryKey] || 200);
    svg
      .append('text')
      .attr('x', margin.left + 6)
      .attr('y', 13)
      .attr('fill', '#cbd5e1')
      .style('font-size', '10.5px')
      .style('font-family', "'JetBrains Mono', monospace")
      .text(`Edge vs ${secondaryLabel}: ${diff >= 0 ? '+' : ''}$${diff.toFixed(2)} (512 x 1h bars)`);
  }

  function hydrateDarwinSymbolSelect(selectId, evaluations, selectedSym) {
    const sel = document.getElementById(selectId);
    if (!sel || !Array.isArray(evaluations) || !evaluations.length) return;
    const html = evaluations
      .map((r) => {
        const cell = r.darwin_cell ? r.darwin_cell.replace('CELL_', '') : 'CORE';
        const scale = r.adaptive_risk_scale !== undefined ? `${r.adaptive_risk_scale}x` : '1x';
        const tag = r.adaptive_status === 'PROVEN_LIVE_WINNER' ? '★' : (r.adaptive_risk_scale === '0' ? '⛔' : '●');
        return `<option value="${esc(r.symbol)}">${tag} ${esc(r.symbol)} · ${esc(cell)} (${esc(scale)})</option>`;
      })
      .join('');
    sel.innerHTML = html;
    if (evaluations.some((r) => r.symbol === selectedSym)) {
      sel.value = selectedSym;
    }
  }

  function renderStrategyGateSubchart(containerId, overlay, mode) {
    const host = document.getElementById(containerId);
    if (!host || typeof window.d3 === 'undefined') return;
    host.innerHTML = '';
    const adx = Array.isArray(overlay && overlay.adx_14_series) ? overlay.adx_14_series.slice(-96) : [];
    const rsi = Array.isArray(overlay && overlay.rsi_14_series) ? overlay.rsi_14_series.slice(-96) : [];
    const ext = Array.isArray(overlay && overlay.ext_atr_series) ? overlay.ext_atr_series.slice(-96) : [];
    if (adx.length < 2) {
      host.innerHTML = '<div style="padding:12px;color:#94a3b8;font-size:11px;">Awaiting strategy gate telemetry...</div>';
      return;
    }

    const d3 = window.d3;
    const width = Math.max(300, host.clientWidth || 680);
    const height = Math.max(106, host.clientHeight || 118);
    const m = { top: 18, right: 12, bottom: 16, left: 36 };
    const iw = width - m.left - m.right;
    const ih = height - m.top - m.bottom;

    const svg = d3.select(host).append('svg').attr('width', width).attr('height', height);
    const g = svg.append('g').attr('transform', `translate(${m.left},${m.top})`);
    const x = d3.scaleLinear().domain([0, adx.length - 1]).range([0, iw]);
    const y = d3.scaleLinear().domain([0, 80]).range([ih, 0]);

    const bandLo = mode === 'bot5' ? 22 : 15;
    const bandHi = mode === 'bot5' ? 55 : 34;
    const bandColor = mode === 'bot5' ? 'rgba(34, 211, 238, 0.14)' : 'rgba(45, 212, 191, 0.16)';
    const lineColor = mode === 'bot5' ? '#22d3ee' : '#2dd4bf';

    // Shaded valid ADX regime sweet-spot band
    g.append('rect')
      .attr('x', 0)
      .attr('y', y(bandHi))
      .attr('width', iw)
      .attr('height', Math.max(1, y(bandLo) - y(bandHi)))
      .attr('fill', bandColor);

    if (mode === 'bot6') {
      // Red runaway-train veto zone (ADX > 34)
      g.append('rect')
        .attr('x', 0)
        .attr('y', y(80))
        .attr('width', iw)
        .attr('height', Math.max(1, y(34) - y(80)))
        .attr('fill', 'rgba(244, 63, 94, 0.10)');
    }

    const adxLine = d3.line().x((_, i) => x(i)).y((d) => y(Math.min(80, Math.max(0, Number(d.value || 0)))));
    g.append('path').datum(adx).attr('fill', 'none').attr('stroke', lineColor).attr('stroke-width', 2).attr('d', adxLine);

    if (mode === 'bot6' && rsi.length === adx.length) {
      const rsiLine = d3.line().x((_, i) => x(i)).y((d) => y(Math.min(80, Math.max(0, Number(d.value || 50)))));
      g.append('path').datum(rsi).attr('fill', 'none').attr('stroke', '#a855f7').attr('stroke-width', 1.3).attr('stroke-dasharray', '3,3').attr('d', rsiLine);
    }

    g.append('g').call(d3.axisLeft(y).tickValues([15, 34, 55])).attr('color', '#64748b').style('font-size', '9px');

    const lastAdx = Number(adx[adx.length - 1].value || 0).toFixed(1);
    const lastRsi = rsi.length ? Number(rsi[rsi.length - 1].value || 50).toFixed(1) : '--';
    const lastExt = ext.length ? Number(ext[ext.length - 1].value || 0).toFixed(2) : '--';
    const title =
      mode === 'bot5'
        ? `BOT-05 Gate Telemetry: Wilder ADX ${lastAdx} (Band [22–55]) · EMA21 Ext ${lastExt}x ATR (<=2.0x)`
        : `BOT-06 Maker Telemetry: Bounded ADX ${lastAdx} (Band [15–34], >34 Veto) · RSI ${lastRsi} (Pullback Zone)`;
    svg
      .append('text')
      .attr('x', m.left + 4)
      .attr('y', 12)
      .attr('fill', '#cbd5e1')
      .style('font-size', '10px')
      .style('font-family', "'JetBrains Mono', monospace")
      .text(title);
  }

  // ==========================================================================
  // BOT 5 (BOT-05 · NEON-5): CONFIRMED-CLOSE TREND RUNNER DASHBOARD
  // ==========================================================================
  const b5 = {
    symbol: 'BTCUSDT',
    snapshot: null,
  };

  async function loadBot5Dashboard(symbolOverride) {
    if (symbolOverride) b5.symbol = String(symbolOverride).toUpperCase();
    try {
      const resp = await axios.get('/api/bot5/state', {
        params: { symbol: b5.symbol },
        timeout: 12000,
      });
      if (!resp.data || !resp.data.success) return;
      b5.snapshot = resp.data.state;
      renderBot5(b5.snapshot);
    } catch (err) {
      console.warn('BOT-05 dashboard load error:', err);
    }
  }

  function renderBot5(s) {
    if (!s) return;
    const cfg = s.config || {};
    const acct = s.account || {};
    const scan = s.scanner || {};
    const bt = s.backtest || {};
    const fnd = (s.live_foundation && s.live_foundation.bot5_cohort) || {};
    const chart = s.chart || {};

    hydrateDarwinSymbolSelect('bot5-symbol-select', scan.evaluations || [], b5.symbol);
    const symSel = document.getElementById('bot5-symbol-select');
    if (symSel && b5.symbol) symSel.value = b5.symbol;

    setText('bot5-status-chip', cfg.enabled ? 'ACTIVE · CONFIRMED 1H CLOSE' : 'STANDBY');
    setText('bot5-session-chip', `${scan.session_window || '--'} · ${scan.macro_regime || '--'} (${scan.macro_breadth_pct ?? 0}%)`);
    setText('bot5-slots-chip', `Slots ${acct.open_slots ?? 0}/${acct.max_slots ?? 2}`);

    const toggleBtn = document.getElementById('bot5-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = cfg.enabled ? 'Pause BOT-05' : 'Activate BOT-05';
      toggleBtn.className = cfg.enabled ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    }

    // 5 KPI Cards
    setText('bot5-kpi-eq', `$${acct.equity_usd || '200.00'}`);
    setText('bot5-kpi-eq-sub', `Net ${fmtUsd(acct.realized_pnl_usd, true)} (${acct.return_pct >= 0 ? '+' : ''}${acct.return_pct ?? 0}%)`);
    setText('bot5-kpi-live-wr', `${fnd.win_rate_pct ?? 0}% WR (${fnd.profit_factor ?? 0}x PF)`);
    setText('bot5-kpi-live-sub', `293-Trade Live Cohort (1h–10h): ${fmtUsd(fnd.net_pnl_usd, true)} across ${fnd.trades ?? 0} live trades`);
    setText('bot5-kpi-bt', `${fmtUsd(bt.net_pnl_usd, true)} (${bt.win_rate_pct ?? 0}% WR)`);
    setText('bot5-kpi-bt-sub', `${bt.symbol || b5.symbol} 512h · ${bt.profit_factor ?? 0}x PF · ${bt.ratchet_saves ?? 0} Ratchet Saves`);
    setText('bot5-kpi-ratchet', `${(acct.ratchet_saves_count ?? 0) + (bt.ratchet_saves ?? 0)} Saves`);
    setText('bot5-kpi-ratchet-sub', `0.85R -> +${cfg.be_fee_buffer_pct}% BE · 1.30R -> 1.0x ATR Trail`);
    setText('bot5-kpi-guard', `${cfg.sl_cooldown_minutes}m SL / Closed-Bar`);
    setText('bot5-kpi-guard-sub', `Drops unclosed 1h wick · Top-25 Anti-Knife Veto ON`);

    // Unified KronosBaseChart + Synced Strategy Sub-Chart + 1-Click AWS Right-Click
    renderUnifiedKronosTwinChart('bot5-candle-chart', 'bot5-strategy-subchart', chart, { upColor: '#22d3ee', showTrail: true, mode: 'bot5' });
    const ev = chart.evaluation || (scan.evaluations || []).find((x) => x.symbol === b5.symbol);
    const t = (chart.active_position || (ev && ev.ticket)) || null;
    setText('bot5-brk-entry', t ? fmtPrice(t.entry_price) : '--');
    setText('bot5-brk-sl', t ? fmtPrice(t.stop_loss) : '--');
    setText('bot5-brk-be', t ? fmtPrice(t.be_lock_trigger) : '--');
    setText('bot5-brk-trail', t ? fmtPrice(t.trail_start_trigger) : '--');
    setText('bot5-brk-tp', t ? fmtPrice(t.take_profit) : '--');

    // D3 Ratchet vs Unratcheted Attribution Curve
    renderD3ComparisonCurve(
      'bot5-d3-curve',
      bt.equity_curve || [],
      'bot5_equity',
      'unratcheted_equity',
      '#22d3ee',
      'No-Ratchet'
    );

    // 6-Gate Cards for Selected Symbol
    const gatesHost = document.getElementById('bot5-gates-grid');
    if (gatesHost && ev && Array.isArray(ev.gates)) {
      gatesHost.innerHTML = ev.gates
        .map(
          (g) => `<div class="twin-gate-card ${g.passed ? 'is-pass' : 'is-fail'}">
            <div class="twin-gate-head">
              <span>${esc(g.gate.split('_')[0])}</span>
              <span class="${g.passed ? 'text-pos' : 'text-neg'}">${g.passed ? 'PASS' : 'VETO'}</span>
            </div>
            <div class="twin-gate-name">${esc(g.label)}</div>
            <div class="twin-gate-detail">${esc(g.detail)}</div>
          </div>`
        )
        .join('');
    }

    // Unified KronosTable Scanner (sortable + right-click 1-click AWS live dispatch)
    if (window.KronosTable) {
      renderUnifiedTwinScannerTable('bot5-scanner-tbody', scan.evaluations || [], 'BOT-05', window.selectBot5Symbol, 'window.dispatchBot5OrderUI', s);
    } else {
      const scanTbody = document.getElementById('bot5-scanner-tbody');
      if (scanTbody) {
        const rows = scan.evaluations || [];
        scanTbody.innerHTML = rows
          .map((r) => `<tr onclick="window.selectBot5Symbol('${esc(r.symbol)}')" style="cursor:pointer;"><td><strong>${esc(r.symbol)}</strong></td><td class="mono">${fmtPrice(r.mark_price)}</td><td>${esc(r.direction)}</td><td class="mono">${esc(r.adx_14)}</td><td>--</td><td class="mono">${r.conviction_pct}%</td><td>${esc(r.veto_reason || 'OK')}</td><td>--</td><td>--</td></tr>`)
          .join('');
      }
    }

    // Open Positions & Closed Trades Table
    const posTbody = document.getElementById('bot5-positions-tbody');
    if (posTbody) {
      const open = s.open_positions || [];
      if (!open.length) {
        posTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No open BOT-05 positions. Monitoring confirmed 1h trend continuations.</td></tr>';
      } else {
        posTbody.innerHTML = open
          .map(
            (p) => `<tr>
              <td><strong>${esc(p.symbol)}</strong></td>
              <td><span class="badge-regime ${p.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(p.direction)}</span></td>
              <td class="mono">${fmtPrice(p.entry_price)}</td>
              <td class="mono text-neg">${fmtPrice(p.stop_loss)}</td>
              <td class="mono text-pos">${fmtPrice(p.take_profit)}</td>
              <td class="mono">${p.trail_active ? 'STAGE-2 TRAIL' : p.be_locked ? 'STAGE-1 BE+FEE' : 'ARMED 0.85R'}</td>
              <td class="mono">+${esc(p.mfe_pct)}% / -${esc(p.mae_pct)}%</td>
              <td class="mono ${Number(p.unrealized_pnl_usd) >= 0 ? 'text-pos' : 'text-neg'}">${fmtUsd(p.unrealized_pnl_usd, true)}</td>
              <td><button type="button" class="btn-danger btn-sm" onclick="window.closeBot5PosUI('${esc(p.position_id)}')">Flatten</button></td>
            </tr>`
          )
          .join('');
      }
    }

    // Lessons Learned from 293 Live Trades
    const lessonsHost = document.getElementById('bot5-lessons-host');
    if (lessonsHost && Array.isArray(fnd.lessons_applied)) {
      lessonsHost.innerHTML = fnd.lessons_applied
        .map(
          (l) => `<div class="twin-lesson-card">
            <div class="twin-lesson-title">${esc(l.lesson_id)}</div>
            <div class="twin-lesson-row"><strong>Past Live Mistake:</strong> ${esc(l.mistake_observed)}</div>
            <div class="twin-lesson-row"><strong>293-Trade Proof:</strong> ${esc(l.empirical_evidence)}</div>
            <div class="twin-lesson-row text-pos"><strong>BOT-05 Fix:</strong> ${esc(l.remediation_enforced)}</div>
          </div>`
        )
        .join('');
    }

    // Config Inputs
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = String(v ?? '');
    };
    setVal('bot5-cfg-risk', cfg.risk_per_trade_pct);
    setVal('bot5-cfg-adx', cfg.min_adx_14);
    setVal('bot5-cfg-tp', cfg.tp_r_multiple);
    setVal('bot5-cfg-sl-atr', cfg.sl_atr_multiplier);
    setVal('bot5-cfg-cd', cfg.sl_cooldown_minutes);
    setVal('bot5-cfg-hold', cfg.max_hold_hours);
  }

  // ==========================================================================
  // BOT 6 (BOT-06 · NEON-6): POST-ONLY MAKER ARBITER DASHBOARD
  // ==========================================================================
  const b6 = {
    symbol: 'LINKUSDT',
    snapshot: null,
  };

  async function loadBot6Dashboard(symbolOverride) {
    if (symbolOverride) b6.symbol = String(symbolOverride).toUpperCase();
    try {
      const resp = await axios.get('/api/bot6/state', {
        params: { symbol: b6.symbol },
        timeout: 12000,
      });
      if (!resp.data || !resp.data.success) return;
      b6.snapshot = resp.data.state;
      renderBot6(b6.snapshot);
    } catch (err) {
      console.warn('BOT-06 dashboard load error:', err);
    }
  }

  function renderBot6(s) {
    if (!s) return;
    const cfg = s.config || {};
    const acct = s.account || {};
    const scan = s.scanner || {};
    const bt = s.backtest || {};
    const fnd = (s.live_foundation && s.live_foundation.bot6_cohort) || {};
    const chart = s.chart || {};

    hydrateDarwinSymbolSelect('bot6-symbol-select', scan.evaluations || [], b6.symbol);
    const symSel = document.getElementById('bot6-symbol-select');
    if (symSel && b6.symbol) symSel.value = b6.symbol;

    setText('bot6-status-chip', cfg.enabled ? 'ACTIVE · GTX POST-ONLY 2BPS' : 'STANDBY');
    setText('bot6-session-chip', `${scan.session_window || '--'} · Watchdog ${cfg.limit_cancel_timeout_minutes}m`);
    setText('bot6-slots-chip', `Slots ${acct.open_slots ?? 0}/${acct.max_slots ?? 2}`);

    const toggleBtn = document.getElementById('bot6-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = cfg.enabled ? 'Pause BOT-06' : 'Activate BOT-06';
      toggleBtn.className = cfg.enabled ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    }

    // 5 KPI Cards
    setText('bot6-kpi-eq', `$${acct.equity_usd || '200.00'}`);
    setText('bot6-kpi-eq-sub', `Net ${fmtUsd(acct.realized_pnl_usd, true)} · Saved $${Number(acct.maker_fee_savings_usd || 0).toFixed(2)} fees`);
    setText('bot6-kpi-live-wr', `${fnd.win_rate_pct ?? 0}% WR (${fnd.profit_factor ?? 0}x PF)`);
    setText('bot6-kpi-live-sub', `293-Trade Maker Cohort: ${fmtUsd(fnd.net_pnl_usd, true)} (+$${fnd.maker_fee_savings_usd ?? 0} fee saved)`);
    setText('bot6-kpi-bt', `${fmtUsd(bt.net_pnl_usd, true)} (${bt.win_rate_pct ?? 0}% WR)`);
    setText('bot6-kpi-bt-sub', `${bt.symbol || b6.symbol} 512h · Fill Rate ${bt.maker_fill_rate_pct ?? 0}% · Saved $${bt.maker_fee_savings_usd ?? 0}`);
    setText('bot6-kpi-fee', `2.0 bps GTX Maker`);
    setText('bot6-kpi-fee-sub', `4 bps RT vs 10 bps Taker (-60% exchange fee cut)`);
    setText('bot6-kpi-watchdog', `${cfg.limit_cancel_timeout_minutes}m Auto-Cancel`);
    setText('bot6-kpi-watchdog-sub', `${(acct.expired_unfilled_limits_count ?? 0) + (bt.unfilled_expired_limits ?? 0)} stale limits canceled ($0 fee)`);

    // Unified KronosBaseChart (with EMA-21 ± 0.25x ATR Maker Pocket) + Synced Sub-Chart + 1-Click AWS Right-Click
    renderUnifiedKronosTwinChart('bot6-candle-chart', 'bot6-strategy-subchart', chart, { upColor: '#2dd4bf', showTrail: false, showMakerPocket: true, mode: 'bot6' });
    const ev = chart.evaluation || (scan.evaluations || []).find((x) => x.symbol === b6.symbol);
    const t = (chart.active_position || (ev && ev.ticket)) || null;
    setText('bot6-brk-mark', ev ? fmtPrice(ev.mark_price) : '--');
    setText('bot6-brk-limit', t ? `${fmtPrice(t.entry_price)} (-${ev ? ev.limit_discount_bps : 0}bps)` : '--');
    setText('bot6-brk-sl', t ? fmtPrice(t.stop_loss) : '--');
    setText('bot6-brk-be', t ? fmtPrice(t.be_lock_trigger) : '--');
    setText('bot6-brk-tp', t ? fmtPrice(t.take_profit) : '--');

    // D3 GTX Maker vs Market Taker Chasing Curve
    renderD3ComparisonCurve(
      'bot6-d3-curve',
      bt.equity_curve || [],
      'bot6_maker_equity',
      'taker_chase_equity',
      '#2dd4bf',
      'Taker-Chase'
    );

    // 6-Gate Cards
    const gatesHost = document.getElementById('bot6-gates-grid');
    if (gatesHost && ev && Array.isArray(ev.gates)) {
      gatesHost.innerHTML = ev.gates
        .map(
          (g) => `<div class="twin-gate-card ${g.passed ? 'is-pass' : 'is-fail'}">
            <div class="twin-gate-head">
              <span>${esc(g.gate.split('_')[0])}</span>
              <span class="${g.passed ? 'text-pos' : 'text-neg'}">${g.passed ? 'PASS' : 'VETO'}</span>
            </div>
            <div class="twin-gate-name">${esc(g.label)}</div>
            <div class="twin-gate-detail">${esc(g.detail)}</div>
          </div>`
        )
        .join('');
    }

    // Unified KronosTable Maker Scanner (sortable + right-click 1-click AWS live dispatch)
    if (window.KronosTable) {
      renderUnifiedTwinScannerTable('bot6-scanner-tbody', scan.evaluations || [], 'BOT-06', window.selectBot6Symbol, 'window.dispatchBot6OrderUI', s);
    } else {
      const scanTbody = document.getElementById('bot6-scanner-tbody');
      if (scanTbody) {
        const rows = scan.evaluations || [];
        scanTbody.innerHTML = rows
          .map((r) => `<tr onclick="window.selectBot6Symbol('${esc(r.symbol)}')" style="cursor:pointer;"><td><strong>${esc(r.symbol)}</strong></td><td class="mono">${fmtPrice(r.mark_price)}</td><td class="mono">${fmtPrice(r.passive_limit_price)}</td><td>${esc(r.direction)}</td><td class="mono">${esc(r.adx_14)}</td><td class="mono">${r.conviction_pct}%</td><td>${esc(r.veto_reason || 'OK')}</td><td>--</td><td>--</td></tr>`)
          .join('');
      }
    }

    // Resting Limits & Active Maker Positions Table
    const posTbody = document.getElementById('bot6-positions-tbody');
    if (posTbody) {
      const open = s.open_positions || [];
      if (!open.length) {
        posTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No resting GTX limits or open Maker positions in BOT-06.</td></tr>';
      } else {
        const nowMs = Date.now();
        posTbody.innerHTML = open
          .map((p) => {
            const isResting = p.order_state === 'RESTING_POST_ONLY';
            const remMin =
              isResting && p.limit_expires_at_ms
                ? Math.max(0, Math.ceil((p.limit_expires_at_ms - nowMs) / 60000))
                : 0;
            return `<tr>
              <td><strong>${esc(p.symbol)}</strong></td>
              <td><span class="badge-regime ${isResting ? 'badge-info' : 'regime-bull'}">${isResting ? `RESTING GTX (${remMin}m)` : 'MAKER FILLED'}</span></td>
              <td><span class="badge-regime ${p.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(p.direction)}</span></td>
              <td class="mono text-cyan">${fmtPrice(p.entry_price)}</td>
              <td class="mono text-neg">${fmtPrice(p.stop_loss)}</td>
              <td class="mono text-pos">${fmtPrice(p.take_profit)}</td>
              <td class="mono">${fmtPrice(p.last_mark_price)}</td>
              <td class="mono ${Number(p.unrealized_pnl_usd) >= 0 ? 'text-pos' : 'text-neg'}">${isResting ? '$0.00 (Queue)' : fmtUsd(p.unrealized_pnl_usd, true)}</td>
              <td><button type="button" class="btn-danger btn-sm" onclick="window.closeBot6PosUI('${esc(p.position_id)}')">${isResting ? 'Cancel GTX' : 'Flatten'}</button></td>
            </tr>`;
          })
          .join('');
      }
    }

    // Lessons Learned
    const lessonsHost = document.getElementById('bot6-lessons-host');
    if (lessonsHost && Array.isArray(fnd.lessons_applied)) {
      lessonsHost.innerHTML = fnd.lessons_applied
        .map(
          (l) => `<div class="twin-lesson-card">
            <div class="twin-lesson-title">${esc(l.lesson_id)}</div>
            <div class="twin-lesson-row"><strong>Past Live Mistake:</strong> ${esc(l.mistake_observed)}</div>
            <div class="twin-lesson-row"><strong>293-Trade Proof:</strong> ${esc(l.empirical_evidence)}</div>
            <div class="twin-lesson-row text-pos"><strong>BOT-06 Fix:</strong> ${esc(l.remediation_enforced)}</div>
          </div>`
        )
        .join('');
    }

    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = String(v ?? '');
    };
    setVal('bot6-cfg-risk', cfg.risk_per_trade_pct);
    setVal('bot6-cfg-offset', cfg.limit_pullback_atr_offset);
    setVal('bot6-cfg-watchdog', cfg.limit_cancel_timeout_minutes);
    setVal('bot6-cfg-max-adx', cfg.max_adx_14);
    setVal('bot6-cfg-tp', cfg.tp_r_multiple);
    setVal('bot6-cfg-hold', cfg.max_hold_hours);
  }

  // ==========================================================================
  // INTERACTIVE CONTROLS FOR BOT-05 & BOT-06
  // ==========================================================================
  window.loadBot5Dashboard = loadBot5Dashboard;
  window.loadBot6Dashboard = loadBot6Dashboard;

  window.selectBot5Symbol = function (sym) {
    loadBot5Dashboard(sym);
  };
  window.selectBot6Symbol = function (sym) {
    loadBot6Dashboard(sym);
  };

  window.openBot5Symbol = function (sym) {
    if (typeof window.switchAppView === 'function') window.switchAppView('bot5');
    loadBot5Dashboard(sym);
  };
  window.openBot6Symbol = function (sym) {
    if (typeof window.switchAppView === 'function') window.switchAppView('bot6');
    loadBot6Dashboard(sym);
  };

  window.toggleBot5Engine = async function () {
    const enabled = !(b5.snapshot && b5.snapshot.config && b5.snapshot.config.enabled);
    const resp = await axios.post('/api/bot5/config', { enabled });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'success');
      loadBot5Dashboard();
    }
  };

  window.saveBot5ConfigUI = async function () {
    const payload = {
      risk_per_trade_pct: document.getElementById('bot5-cfg-risk')?.value,
      min_adx_14: document.getElementById('bot5-cfg-adx')?.value,
      tp_r_multiple: document.getElementById('bot5-cfg-tp')?.value,
      sl_atr_multiplier: document.getElementById('bot5-cfg-sl-atr')?.value,
      sl_cooldown_minutes: Number(document.getElementById('bot5-cfg-cd')?.value || 45),
      max_hold_hours: Number(document.getElementById('bot5-cfg-hold')?.value || 10),
    };
    const resp = await axios.post('/api/bot5/config', payload);
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'success');
      loadBot5Dashboard();
    }
  };

  window.dispatchBot5OrderUI = async function (sym, forceStage) {
    try {
      const resp = await axios.post('/api/bot5/order', { symbol: sym, force_stage: Boolean(forceStage) });
      if (resp.data && resp.data.success) {
        notify(resp.data.message, 'success');
        loadBot5Dashboard(sym);
      }
    } catch (err) {
      notify((err.response && err.response.data && err.response.data.message) || 'BOT-05 dispatch blocked', 'error');
    }
  };

  window.closeBot5PosUI = async function (posId) {
    const resp = await axios.post('/api/bot5/close', { position_id: posId });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'info');
      loadBot5Dashboard();
    }
  };

  window.resetBot5PaperUI = async function () {
    const resp = await axios.post('/api/bot5/reset', { equity: 200 });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'info');
      loadBot5Dashboard();
    }
  };

  window.toggleBot6Engine = async function () {
    const enabled = !(b6.snapshot && b6.snapshot.config && b6.snapshot.config.enabled);
    const resp = await axios.post('/api/bot6/config', { enabled });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'success');
      loadBot6Dashboard();
    }
  };

  window.saveBot6ConfigUI = async function () {
    const payload = {
      risk_per_trade_pct: document.getElementById('bot6-cfg-risk')?.value,
      limit_pullback_atr_offset: document.getElementById('bot6-cfg-offset')?.value,
      limit_cancel_timeout_minutes: Number(document.getElementById('bot6-cfg-watchdog')?.value || 45),
      max_adx_14: document.getElementById('bot6-cfg-max-adx')?.value,
      tp_r_multiple: document.getElementById('bot6-cfg-tp')?.value,
      max_hold_hours: Number(document.getElementById('bot6-cfg-hold')?.value || 6),
    };
    const resp = await axios.post('/api/bot6/config', payload);
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'success');
      loadBot6Dashboard();
    }
  };

  window.dispatchBot6OrderUI = async function (sym, forceStage) {
    try {
      const resp = await axios.post('/api/bot6/order', { symbol: sym, force_stage: Boolean(forceStage) });
      if (resp.data && resp.data.success) {
        notify(resp.data.message, 'success');
        loadBot6Dashboard(sym);
      }
    } catch (err) {
      notify((err.response && err.response.data && err.response.data.message) || 'BOT-06 GTX post blocked', 'error');
    }
  };

  window.closeBot6PosUI = async function (posId) {
    const resp = await axios.post('/api/bot6/close', { position_id: posId });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'info');
      loadBot6Dashboard();
    }
  };

  window.resetBot6PaperUI = async function () {
    const resp = await axios.post('/api/bot6/reset', { equity: 200 });
    if (resp.data && resp.data.success) {
      notify(resp.data.message, 'info');
      loadBot6Dashboard();
    }
  };

  // ==========================================================================
  // AUTO-LOAD & LIVE AUTO-SCAN (No manual "Scan" button required)
  // ==========================================================================
  function _isViewVisible(id) {
    const el = document.getElementById(id);
    return Boolean(el && el.style.display !== 'none' && el.offsetParent !== null);
  }

  function _bindAutoLoad(viewId, loaderFn) {
    const el = document.getElementById(viewId);
    if (!el) return;
    let wasVisible = _isViewVisible(viewId);
    if (wasVisible) loaderFn();
    if (typeof window.MutationObserver !== 'undefined') {
      const mo = new window.MutationObserver(() => {
        const nowVisible = _isViewVisible(viewId);
        if (nowVisible && !wasVisible) {
          loaderFn();
        }
        wasVisible = nowVisible;
      });
      mo.observe(el, { attributes: true, attributeFilter: ['style', 'class'] });
    }
  }

  function _initTwinSplitResizers() {
    const saved = Number(localStorage.getItem('kronos_twin_split_pct') || 35);
    const initPct = Number.isFinite(saved) && saved >= 18 && saved <= 65 ? saved : 35;
    document.querySelectorAll('.twin-main-grid').forEach((grid) => {
      if (grid.dataset.resizerBound) return;
      const panels = Array.from(grid.children).filter((el) => el.classList && el.classList.contains('twin-panel'));
      if (panels.length < 2) return;
      grid.dataset.resizerBound = '1';
      grid.style.setProperty('--twin-left-w', `${initPct}%`);
      const handle = document.createElement('div');
      handle.className = 'twin-col-resizer';
      handle.title = 'Drag left/right to resize Darwin Assets table vs. Charts';
      grid.insertBefore(handle, panels[1]);

      let dragging = false;
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        dragging = true;
        handle.classList.add('is-dragging');
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      });
      window.addEventListener('mousemove', (e) => {
        if (!dragging) return;
        const rect = grid.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = Math.max(18, Math.min(65, ((e.clientX - rect.left) / rect.width) * 100));
        grid.style.setProperty('--twin-left-w', `${pct.toFixed(1)}%`);
        try { localStorage.setItem('kronos_twin_split_pct', pct.toFixed(1)); } catch (_) {}
        window.dispatchEvent(new Event('resize'));
      });
      window.addEventListener('mouseup', () => {
        if (!dragging) return;
        dragging = false;
        handle.classList.remove('is-dragging');
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        window.dispatchEvent(new Event('resize'));
      });
    });
  }

  function _initBot56AutoScan() {
    _initTwinSplitResizers();
    _bindAutoLoad('view-bot5', () => window.loadBot5Dashboard());
    _bindAutoLoad('view-bot6', () => window.loadBot6Dashboard());
    window.setInterval(() => {
      if (_isViewVisible('view-bot5')) window.loadBot5Dashboard();
      if (_isViewVisible('view-bot6')) window.loadBot6Dashboard();
    }, 30000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _initBot56AutoScan);
  } else {
    _initBot56AutoScan();
  }
})();
