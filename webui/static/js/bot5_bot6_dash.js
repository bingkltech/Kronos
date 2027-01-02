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

    // Dispose prior chart cleanly to refresh price lines cleanly
    const prev = chartRegistry.get(containerId);
    if (prev && prev.chart) {
      try {
        prev.chart.remove();
      } catch (_) {}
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
      rightPriceScale: {
        borderColor: 'rgba(71, 85, 105, 0.5)',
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
    chartRegistry.set(containerId, { chart, candleSeries });
  }

  function resizeRegisteredChart(containerId) {
    const rec = chartRegistry.get(containerId);
    const el = document.getElementById(containerId);
    if (!rec || !rec.chart || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width > 120) {
      rec.chart.applyOptions({ width: Math.floor(rect.width) });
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

  window.renderTwinLightweightChart = renderLightweightCandleChart;
  window.resizeTwinLightweightChart = resizeRegisteredChart;

  window.resizeNeonCandlestickChart = function () {
    resizeRegisteredChart('neon-cs-chart-container');
    resizeRegisteredChart('bot5-candle-chart');
    resizeRegisteredChart('bot6-candle-chart');
    resizeRegisteredChart('ta-b5-chart');
    resizeRegisteredChart('ta-b6-chart');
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

  // ==========================================================================
  // BOT 5 (BOT-05 · NEON-5): CONFIRMED-CLOSE TREND RUNNER DASHBOARD
  // ==========================================================================
  const b5 = {
    symbol: 'BTCUSDT',
    interval: '1h',
    snapshot: null,
  };

  async function loadBot5Dashboard(symbolOverride) {
    if (symbolOverride) b5.symbol = String(symbolOverride).toUpperCase();
    try {
      const reqs = [
        axios.get('/api/bot5/state', { params: { symbol: b5.symbol }, timeout: 12000 }),
      ];
      if (b5.interval && b5.interval !== '1h') {
        reqs.push(
          axios.get(`/api/bot5/chart/${encodeURIComponent(b5.symbol)}`, {
            params: { interval: b5.interval },
            timeout: 12000,
          }).catch(() => null)
        );
      }
      const [resp, chartResp] = await Promise.all(reqs);
      if (!resp.data || !resp.data.success) return;
      b5.snapshot = resp.data.state;
      if (chartResp && chartResp.data && chartResp.data.success && chartResp.data.chart) {
        b5.snapshot.chart = chartResp.data.chart;
      }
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

    const symSel = document.getElementById('bot5-symbol-select');
    if (symSel) symSel.value = b5.symbol;

    setText('bot5-status-chip', cfg.enabled ? 'ACTIVE · CONFIRMED 1H CLOSE' : 'STANDBY');
    setText('bot5-session-chip', `${scan.session_window || '--'} · ${scan.macro_regime || '--'} (${scan.macro_breadth_pct ?? 0}%)`);
    setText('bot5-slots-chip', `Slots ${acct.open_slots ?? 0}/${acct.max_slots ?? 2}`);

    const toggleBtn = document.getElementById('bot5-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = cfg.enabled ? 'Pause BOT-05' : 'Activate BOT-05';
      toggleBtn.className = cfg.enabled ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    }
    const autoBtn = document.getElementById('bot5-autotrade-btn');
    if (autoBtn) {
      autoBtn.textContent = cfg.auto_trade ? 'Auto-Trade: ON' : 'Auto-Trade: OFF';
      autoBtn.className = cfg.auto_trade ? 'btn-primary btn-sm' : 'btn-secondary btn-sm';
    }

    // Friction, W/L & Scan Strip
    setText('bot5-wl-chip', `${acct.wins ?? 0}W / ${acct.losses ?? 0}L (${acct.win_rate_pct ?? 0}%)`);
    setText('bot5-dd-chip', `${acct.drawdown_pct ?? 0}%`);
    setText('bot5-fees-chip', `$${acct.total_fees_usd ?? '0.0000'}`);
    setText('bot5-slip-chip', `$${acct.total_slippage_usd ?? '0.0000'}`);
    setText('bot5-fund-chip', `$${acct.total_funding_usd ?? '0.0000'}`);
    setText('bot5-last-scan-chip', `Last Scan: ${acct.last_scan_utc ? String(acct.last_scan_utc).replace('T', ' ').slice(0, 19) + ' UTC' : 'Live Sync'}`);

    // 5 KPI Cards
    setText('bot5-kpi-eq', `$${acct.equity_usd || '200.00'}`);
    setText('bot5-kpi-eq-sub', `Net ${fmtUsd(acct.realized_pnl_usd, true)} (${Number(acct.return_pct ?? 0) >= 0 ? '+' : ''}${acct.return_pct ?? 0}%)`);
    setText('bot5-kpi-live-wr', `${fnd.win_rate_pct ?? 0}% WR (${fnd.profit_factor ?? 0}x PF)`);
    setText('bot5-kpi-live-sub', `293-Trade Live Cohort (1h–10h): ${fmtUsd(fnd.net_pnl_usd, true)} across ${fnd.trades ?? 0} live trades`);
    setText('bot5-kpi-bt', `${fmtUsd(bt.net_pnl_usd, true)} (${bt.win_rate_pct ?? 0}% WR)`);
    setText('bot5-kpi-bt-sub', `${bt.symbol || b5.symbol} 512h · ${bt.profit_factor ?? 0}x PF · ${bt.ratchet_saves ?? 0} Ratchet Saves`);
    setText('bot5-kpi-ratchet', `${(acct.ratchet_saves_count ?? 0) + (bt.ratchet_saves ?? 0)} Saves`);
    setText('bot5-kpi-ratchet-sub', `0.85R -> +${cfg.be_fee_buffer_pct}% BE · 1.30R -> 1.0x ATR Trail`);
    setText('bot5-kpi-guard', `${cfg.sl_cooldown_minutes}m SL / Closed-Bar`);
    setText('bot5-kpi-guard-sub', `Drops unclosed 1h wick · Top-25 Anti-Knife Veto ON`);

    // Backtest Summary Pills
    setText('bot5-bt-bars', String(bt.bars_analyzed ?? 512));
    setText('bot5-bt-trades', `${bt.trades_count ?? 0} (${bt.wins ?? 0}W/${bt.losses ?? 0}L)`);
    setText('bot5-bt-pf', `${bt.profit_factor ?? 0}x`);
    setText('bot5-bt-dd', `${bt.max_drawdown_pct ?? 0}%`);
    setText('bot5-bt-friction', `$${bt.fees_and_friction_usd ?? '0.00'}`);

    // Primary Candlestick Chart + Bracket Strip
    renderLightweightCandleChart('bot5-candle-chart', chart, { upColor: '#22d3ee', showTrail: true });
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

    // Live Tier-1 Scanner Table
    const scanTbody = document.getElementById('bot5-scanner-tbody');
    if (scanTbody) {
      const rows = scan.evaluations || [];
      scanTbody.innerHTML = rows
        .map((r) => {
          const dirCls = r.direction === 'LONG' ? 'regime-bull' : r.direction === 'SHORT' ? 'regime-bear' : 'regime-chop';
          const tk = r.ticket;
          const btn = tk
            ? `<button type="button" class="${r.approved ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="window.dispatchBot5OrderUI('${esc(r.symbol)}', ${!r.approved})">${r.approved ? 'Execute Runner' : 'Stage Paper'}</button>`
            : '--';
          return `<tr onclick="window.selectBot5Symbol('${esc(r.symbol)}')" style="cursor:pointer;">
            <td><strong>${esc(r.symbol)}</strong><div class="text-muted" style="font-size:10px;">${r.dropped_unclosed_bar ? 'Closed 1h Bar' : 'Confirmed'}</div></td>
            <td class="mono">${fmtPrice(r.mark_price)}</td>
            <td><span class="badge-regime ${dirCls}">${esc(r.direction)}</span></td>
            <td class="mono">${esc(r.adx_14)} / ${esc(r.extension_atr)}x</td>
            <td class="mono">${esc(r.candle_gate_action)} (${r.candle_composite_score})</td>
            <td class="mono"><strong>${r.conviction_pct}%</strong></td>
            <td style="font-size:11px;">${esc(r.veto_reason || 'All 6 Runner Gates Passed')}</td>
            <td class="mono">${tk ? `SL ${fmtPrice(tk.stop_loss)} · TP ${fmtPrice(tk.take_profit)}` : '--'}</td>
            <td onclick="event.stopPropagation()">${btn}</td>
          </tr>`;
        })
        .join('');
    }

    // Open Positions, Closed Trades, Audit Log & Backtest Trades Workbench
    const open = Array.isArray(s.open_positions) ? s.open_positions : [];
    const closed = Array.isArray(s.closed_trades) ? s.closed_trades : [];
    const audits = Array.isArray(s.audit_log) ? s.audit_log : [];
    const btTrades = Array.isArray(bt.trades) ? bt.trades : [];

    setText('bot5-tab-cnt-pos', String(open.length));
    setText('bot5-tab-cnt-closed', String(closed.length));
    setText('bot5-tab-cnt-audit', String(audits.length));
    setText('bot5-tab-cnt-bt', String(btTrades.length));

    const posTbody = document.getElementById('bot5-positions-tbody');
    if (posTbody) {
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

    const closedTbody = document.getElementById('bot5-closed-tbody');
    if (closedTbody) {
      if (!closed.length) {
        closedTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No closed BOT-05 trades yet.</td></tr>';
      } else {
        closedTbody.innerHTML = closed
          .map((tRow) => {
            const isPos = !String(tRow.net_pnl_usd || '0').startsWith('-');
            return `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(tRow.closed_at_utc || '--').replace('T', ' ').slice(0, 19))}</td>
              <td><strong>${esc(tRow.symbol)}</strong></td>
              <td><span class="badge-regime ${tRow.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(tRow.direction)}</span></td>
              <td class="mono">$${esc(tRow.entry_price)} &rarr; $${esc(tRow.exit_price)}</td>
              <td class="mono text-muted">-$${esc(tRow.fee_usd || '0.00')}</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${isPos ? '+' : ''}$${esc(tRow.net_pnl_usd)}</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${esc(tRow.return_pct)}%</td>
              <td class="mono">+${esc(tRow.mfe_pct)}% / -${esc(tRow.mae_pct)}%</td>
              <td style="font-size:11px;">${esc(tRow.exit_reason)}</td>
            </tr>`;
          })
          .join('');
      }
    }

    const auditTbody = document.getElementById('bot5-audit-tbody');
    if (auditTbody) {
      if (!audits.length) {
        auditTbody.innerHTML = '<tr><td colspan="3" class="empty-cell">No BOT-05 audit log events yet.</td></tr>';
      } else {
        auditTbody.innerHTML = audits
          .map(
            (a) => `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(a.ts_utc || '--').replace('T', ' ').slice(0, 19))}</td>
              <td><span class="twin-chip">${esc(a.event)}</span></td>
              <td style="font-size:11.5px;">${esc(a.detail)}</td>
            </tr>`
          )
          .join('');
      }
    }

    const btTbody = document.getElementById('bot5-bt-trades-tbody');
    if (btTbody) {
      if (!btTrades.length) {
        btTbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No simulated trades in this 512h window.</td></tr>';
      } else {
        btTbody.innerHTML = btTrades
          .map((tr) => {
            const isPos = !String(tr.net_pnl_usd ?? '0').startsWith('-');
            return `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(tr.exit_time || '--').replace('T', ' ').slice(0, 16))}</td>
              <td><span class="badge-regime ${tr.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(tr.direction)}</span></td>
              <td class="mono">${esc(tr.entry_price)} &rarr; ${esc(tr.exit_price)}</td>
              <td class="mono">${esc(tr.r_multiple)}R</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${isPos ? '+' : ''}$${esc(tr.net_pnl_usd)}</td>
              <td class="mono">${esc(tr.bars_held)}h</td>
              <td style="font-size:11px;">${esc(tr.exit_reason)}</td>
            </tr>`;
          })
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
    interval: '1h',
    snapshot: null,
  };

  async function loadBot6Dashboard(symbolOverride) {
    if (symbolOverride) b6.symbol = String(symbolOverride).toUpperCase();
    try {
      const reqs = [
        axios.get('/api/bot6/state', { params: { symbol: b6.symbol }, timeout: 12000 }),
      ];
      if (b6.interval && b6.interval !== '1h') {
        reqs.push(
          axios.get(`/api/bot6/chart/${encodeURIComponent(b6.symbol)}`, {
            params: { interval: b6.interval },
            timeout: 12000,
          }).catch(() => null)
        );
      }
      const [resp, chartResp] = await Promise.all(reqs);
      if (!resp.data || !resp.data.success) return;
      b6.snapshot = resp.data.state;
      if (chartResp && chartResp.data && chartResp.data.success && chartResp.data.chart) {
        b6.snapshot.chart = chartResp.data.chart;
      }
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

    const symSel = document.getElementById('bot6-symbol-select');
    if (symSel) symSel.value = b6.symbol;

    setText('bot6-status-chip', cfg.enabled ? 'ACTIVE · GTX POST-ONLY 2BPS' : 'STANDBY');
    setText('bot6-session-chip', `${scan.session_window || '--'} · Watchdog ${cfg.limit_cancel_timeout_minutes}m`);
    setText('bot6-slots-chip', `Slots ${acct.open_slots ?? 0}/${acct.max_slots ?? 2}`);

    const toggleBtn = document.getElementById('bot6-toggle-btn');
    if (toggleBtn) {
      toggleBtn.textContent = cfg.enabled ? 'Pause BOT-06' : 'Activate BOT-06';
      toggleBtn.className = cfg.enabled ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    }
    const autoBtn = document.getElementById('bot6-autotrade-btn');
    if (autoBtn) {
      autoBtn.textContent = cfg.auto_trade ? 'Auto-Trade: ON' : 'Auto-Trade: OFF';
      autoBtn.className = cfg.auto_trade ? 'btn-primary btn-sm' : 'btn-secondary btn-sm';
    }

    // Maker Savings, Friction & Watchdog Strip
    setText('bot6-wl-chip', `${acct.wins ?? 0}W / ${acct.losses ?? 0}L (${acct.win_rate_pct ?? 0}%)`);
    setText('bot6-fills-chip', String(acct.maker_fills_count ?? 0));
    setText('bot6-exp-chip', String(acct.expired_unfilled_limits_count ?? 0));
    setText('bot6-savings-chip', `$${acct.maker_fee_savings_usd ?? '0.0000'}`);
    setText('bot6-fees-chip', `$${acct.total_fees_usd ?? '0.0000'}`);
    setText('bot6-last-scan-chip', `Last Scan: ${acct.last_scan_utc ? String(acct.last_scan_utc).replace('T', ' ').slice(0, 19) + ' UTC' : 'Live Sync'}`);

    // 5 KPI Cards
    setText('bot6-kpi-eq', `$${acct.equity_usd || '200.00'}`);
    setText('bot6-kpi-eq-sub', `Net ${fmtUsd(acct.realized_pnl_usd, true)} · Saved $${acct.maker_fee_savings_usd ?? '0.00'} fees`);
    setText('bot6-kpi-live-wr', `${fnd.win_rate_pct ?? 0}% WR (${fnd.profit_factor ?? 0}x PF)`);
    setText('bot6-kpi-live-sub', `293-Trade Maker Cohort: ${fmtUsd(fnd.net_pnl_usd, true)} (+$${fnd.maker_fee_savings_usd ?? 0} fee saved)`);
    setText('bot6-kpi-bt', `${fmtUsd(bt.net_pnl_usd, true)} (${bt.win_rate_pct ?? 0}% WR)`);
    setText('bot6-kpi-bt-sub', `${bt.symbol || b6.symbol} 512h · Fill Rate ${bt.maker_fill_rate_pct ?? 0}% · Saved $${bt.maker_fee_savings_usd ?? 0}`);
    setText('bot6-kpi-fee', `2.0 bps GTX Maker`);
    setText('bot6-kpi-fee-sub', `4 bps RT vs 10 bps Taker (-60% exchange fee cut)`);
    setText('bot6-kpi-watchdog', `${cfg.limit_cancel_timeout_minutes}m Auto-Cancel`);
    setText('bot6-kpi-watchdog-sub', `${(acct.expired_unfilled_limits_count ?? 0) + (bt.unfilled_expired_limits ?? 0)} stale limits canceled ($0 fee)`);

    // Backtest Summary Pills
    setText('bot6-bt-fill', `${bt.maker_fill_rate_pct ?? 0}%`);
    setText('bot6-bt-trades', `${bt.trades_count ?? 0} (${bt.wins ?? 0}W/${bt.losses ?? 0}L)`);
    setText('bot6-bt-pf', `${bt.profit_factor ?? 0}x`);
    setText('bot6-bt-dd', `${bt.max_drawdown_pct ?? 0}%`);
    setText('bot6-bt-saved', `$${bt.maker_fee_savings_usd ?? '0.00'}`);

    // Primary Candlestick Chart + Passive Limit Bracket Strip
    renderLightweightCandleChart('bot6-candle-chart', chart, { upColor: '#2dd4bf', showTrail: false });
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

    // Live Maker Queue Scanner Table
    const scanTbody = document.getElementById('bot6-scanner-tbody');
    if (scanTbody) {
      const rows = scan.evaluations || [];
      scanTbody.innerHTML = rows
        .map((r) => {
          const dirCls = r.direction === 'LONG' ? 'regime-bull' : r.direction === 'SHORT' ? 'regime-bear' : 'regime-chop';
          const tk = r.ticket;
          const btn = tk
            ? `<button type="button" class="${r.approved ? 'btn-primary' : 'btn-secondary'} btn-sm" onclick="window.dispatchBot6OrderUI('${esc(r.symbol)}', ${!r.approved})">${r.approved ? 'Post GTX Limit' : 'Stage GTX'}</button>`
            : '--';
          return `<tr onclick="window.selectBot6Symbol('${esc(r.symbol)}')" style="cursor:pointer;">
            <td><strong>${esc(r.symbol)}</strong><div class="text-muted" style="font-size:10px;">GTX Post-Only</div></td>
            <td class="mono">${fmtPrice(r.mark_price)}</td>
            <td class="mono text-cyan">${fmtPrice(r.passive_limit_price)} (-${esc(r.limit_discount_bps)}bps)</td>
            <td><span class="badge-regime ${dirCls}">${esc(r.direction)}</span></td>
            <td class="mono">${esc(r.adx_14)} / RSI ${esc(r.rsi_14)}</td>
            <td class="mono"><strong>${r.conviction_pct}%</strong></td>
            <td style="font-size:11px;">${esc(r.veto_reason || 'All 6 GTX Maker Gates Passed')}</td>
            <td class="mono">${tk ? `SL ${fmtPrice(tk.stop_loss)} · TP ${fmtPrice(tk.take_profit)}` : '--'}</td>
            <td onclick="event.stopPropagation()">${btn}</td>
          </tr>`;
        })
        .join('');
    }

    // Resting Limits, Active Maker Positions, Closed Trades, Audit Log & Backtest Trades Workbench
    const open = Array.isArray(s.open_positions) ? s.open_positions : [];
    const closed = Array.isArray(s.closed_trades) ? s.closed_trades : [];
    const audits = Array.isArray(s.audit_log) ? s.audit_log : [];
    const btTrades = Array.isArray(bt.trades) ? bt.trades : [];

    setText('bot6-tab-cnt-pos', String(open.length));
    setText('bot6-tab-cnt-closed', String(closed.length));
    setText('bot6-tab-cnt-audit', String(audits.length));
    setText('bot6-tab-cnt-bt', String(btTrades.length));

    const posTbody = document.getElementById('bot6-positions-tbody');
    if (posTbody) {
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

    const closedTbody = document.getElementById('bot6-closed-tbody');
    if (closedTbody) {
      if (!closed.length) {
        closedTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No closed BOT-06 trades yet.</td></tr>';
      } else {
        closedTbody.innerHTML = closed
          .map((tRow) => {
            const isPos = !String(tRow.net_pnl_usd || '0').startsWith('-');
            return `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(tRow.closed_at_utc || '--').replace('T', ' ').slice(0, 19))}</td>
              <td><strong>${esc(tRow.symbol)}</strong></td>
              <td><span class="badge-regime ${tRow.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(tRow.direction)}</span></td>
              <td class="mono">$${esc(tRow.entry_price)} &rarr; $${esc(tRow.exit_price)}</td>
              <td class="mono text-muted">-$${esc(tRow.fee_usd || '0.00')}</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${isPos ? '+' : ''}$${esc(tRow.net_pnl_usd)}</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${esc(tRow.return_pct)}%</td>
              <td class="mono">+${esc(tRow.mfe_pct)}% / -${esc(tRow.mae_pct)}%</td>
              <td style="font-size:11px;">${esc(tRow.exit_reason)}</td>
            </tr>`;
          })
          .join('');
      }
    }

    const auditTbody = document.getElementById('bot6-audit-tbody');
    if (auditTbody) {
      if (!audits.length) {
        auditTbody.innerHTML = '<tr><td colspan="3" class="empty-cell">No BOT-06 audit log events yet.</td></tr>';
      } else {
        auditTbody.innerHTML = audits
          .map(
            (a) => `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(a.ts_utc || '--').replace('T', ' ').slice(0, 19))}</td>
              <td><span class="twin-chip">${esc(a.event)}</span></td>
              <td style="font-size:11.5px;">${esc(a.detail)}</td>
            </tr>`
          )
          .join('');
      }
    }

    const btTbody = document.getElementById('bot6-bt-trades-tbody');
    if (btTbody) {
      if (!btTrades.length) {
        btTbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No simulated maker trades in this 512h window.</td></tr>';
      } else {
        btTbody.innerHTML = btTrades
          .map((tr) => {
            const isPos = !String(tr.net_pnl_usd ?? '0').startsWith('-');
            return `<tr>
              <td class="mono" style="white-space:nowrap;">${esc(String(tr.exit_time || '--').replace('T', ' ').slice(0, 16))}</td>
              <td><span class="badge-regime ${tr.direction === 'LONG' ? 'regime-bull' : 'regime-bear'}">${esc(tr.direction)}</span></td>
              <td class="mono">${esc(tr.entry_price)} &rarr; ${esc(tr.exit_price)}</td>
              <td class="mono">${esc(tr.r_multiple)}R</td>
              <td class="mono text-pos">+$${esc(tr.fee_saved_usd ?? '0.000')}</td>
              <td class="mono ${isPos ? 'text-pos' : 'text-neg'}">${isPos ? '+' : ''}$${esc(tr.net_pnl_usd)}</td>
              <td style="font-size:11px;">${esc(tr.exit_reason)}</td>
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

  window.setBot5ChartInterval = async function (interval) {
    const iv = String(interval || '1h').toLowerCase();
    b5.interval = iv;
    document.querySelectorAll('[data-bot5-tf]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-bot5-tf') === iv);
    });
    try {
      const resp = await axios.get(`/api/bot5/chart/${encodeURIComponent(b5.symbol)}`, {
        params: { interval: iv },
        timeout: 12000,
      });
      if (resp.data && resp.data.success && resp.data.chart) {
        if (b5.snapshot) b5.snapshot.chart = resp.data.chart;
        renderLightweightCandleChart('bot5-candle-chart', resp.data.chart, { upColor: '#22d3ee', showTrail: true });
        notify(`BOT-05 ${b5.symbol} chart switched to ${iv}`, 'info');
      }
    } catch (err) {
      notify(`BOT-05 chart interval error: ${err.message}`, 'error');
    }
  };

  window.setBot6ChartInterval = async function (interval) {
    const iv = String(interval || '1h').toLowerCase();
    b6.interval = iv;
    document.querySelectorAll('[data-bot6-tf]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-bot6-tf') === iv);
    });
    try {
      const resp = await axios.get(`/api/bot6/chart/${encodeURIComponent(b6.symbol)}`, {
        params: { interval: iv },
        timeout: 12000,
      });
      if (resp.data && resp.data.success && resp.data.chart) {
        if (b6.snapshot) b6.snapshot.chart = resp.data.chart;
        renderLightweightCandleChart('bot6-candle-chart', resp.data.chart, { upColor: '#2dd4bf', showTrail: false });
        notify(`BOT-06 ${b6.symbol} chart switched to ${iv}`, 'info');
      }
    } catch (err) {
      notify(`BOT-06 chart interval error: ${err.message}`, 'error');
    }
  };

  window.fastScanBot5 = async function () {
    try {
      const resp = await axios.get('/api/bot5/scan', { timeout: 12000 });
      if (resp.data && resp.data.success && resp.data.scanner) {
        if (!b5.snapshot) b5.snapshot = {};
        b5.snapshot.scanner = resp.data.scanner;
        renderBot5(b5.snapshot);
        const cnt = (resp.data.scanner.evaluations || []).length;
        setText('bot5-scan-badge', `Fast Scan · ${cnt} pairs`);
        notify(`BOT-05 fast universe scan complete (${cnt} symbols)`, 'success');
      }
    } catch (err) {
      notify(`BOT-05 fast scan failed: ${err.message}`, 'error');
    }
  };

  window.fastScanBot6 = async function () {
    try {
      const resp = await axios.get('/api/bot6/scan', { timeout: 12000 });
      if (resp.data && resp.data.success && resp.data.scanner) {
        if (!b6.snapshot) b6.snapshot = {};
        b6.snapshot.scanner = resp.data.scanner;
        renderBot6(b6.snapshot);
        const cnt = (resp.data.scanner.evaluations || []).length;
        setText('bot6-scan-badge', `Fast Scan · ${cnt} pairs`);
        notify(`BOT-06 fast maker queue scan complete (${cnt} symbols)`, 'success');
      }
    } catch (err) {
      notify(`BOT-06 fast scan failed: ${err.message}`, 'error');
    }
  };

  const TWIN_TAB_PREFS_KEY = 'kronos_twin_tabs_v1';

  function switchTwinTab(botKey, tabName, persist = true) {
    const valid = ['positions', 'closed', 'audit', 'bt'];
    const tab = valid.includes(tabName) ? tabName : 'positions';
    valid.forEach((t) => {
      const btn = document.getElementById(`${botKey}-tab-${t}`);
      const panel = document.getElementById(`${botKey}-panel-${t}`);
      const isAct = t === tab;
      if (btn) {
        btn.classList.toggle('active', isAct);
        btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
        btn.setAttribute('tabindex', isAct ? '0' : '-1');
      }
      if (panel) {
        panel.classList.toggle('active', isAct);
      }
    });
    if (persist) {
      try {
        const raw = localStorage.getItem(TWIN_TAB_PREFS_KEY);
        const prefs = raw ? JSON.parse(raw) : {};
        prefs[botKey] = tab;
        localStorage.setItem(TWIN_TAB_PREFS_KEY, JSON.stringify(prefs));
      } catch (_) {}
    }
  }

  window.switchBot5Tab = function (tabName) {
    switchTwinTab('bot5', tabName, true);
  };
  window.switchBot6Tab = function (tabName) {
    switchTwinTab('bot6', tabName, true);
  };

  window.toggleBot5AutoTrade = async function () {
    const autoTrade = !(b5.snapshot && b5.snapshot.config && b5.snapshot.config.auto_trade);
    try {
      const resp = await axios.post('/api/bot5/config', { auto_trade: autoTrade });
      if (resp.data && resp.data.success) {
        notify(`BOT-05 Auto-Trade ${autoTrade ? 'ENABLED' : 'PAUSED'}`, 'success');
        loadBot5Dashboard();
      }
    } catch (err) {
      notify(`BOT-05 Auto-Trade toggle failed: ${err.message}`, 'error');
    }
  };

  window.toggleBot6AutoTrade = async function () {
    const autoTrade = !(b6.snapshot && b6.snapshot.config && b6.snapshot.config.auto_trade);
    try {
      const resp = await axios.post('/api/bot6/config', { auto_trade: autoTrade });
      if (resp.data && resp.data.success) {
        notify(`BOT-06 Auto-Trade ${autoTrade ? 'ENABLED' : 'PAUSED'}`, 'success');
        loadBot6Dashboard();
      }
    } catch (err) {
      notify(`BOT-06 Auto-Trade toggle failed: ${err.message}`, 'error');
    }
  };

  window.runBot5BacktestUI = async function () {
    const btn = document.getElementById('bot5-bt-run-btn');
    const eqInput = document.getElementById('bot5-bt-eq');
    const initialEquity = Math.max(25, Number((eqInput && eqInput.value) || 200));
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Running 512h...';
    }
    try {
      const resp = await axios.post('/api/bot5/backtest', { symbol: b5.symbol, initial_equity: initialEquity }, { timeout: 20000 });
      if (resp.data && resp.data.success && resp.data.backtest) {
        if (!b5.snapshot) b5.snapshot = {};
        b5.snapshot.backtest = resp.data.backtest;
        renderBot5(b5.snapshot);
        notify(`BOT-05 512h backtest (${b5.symbol} @ $${initialEquity}): ${resp.data.backtest.trades_count} trades, PF ${resp.data.backtest.profit_factor}x`, 'success');
      }
    } catch (err) {
      notify(`BOT-05 backtest failed: ${err.message}`, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Run 512h Backtest';
      }
    }
  };

  window.runBot6BacktestUI = async function () {
    const btn = document.getElementById('bot6-bt-run-btn');
    const eqInput = document.getElementById('bot6-bt-eq');
    const initialEquity = Math.max(25, Number((eqInput && eqInput.value) || 200));
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Running 512h...';
    }
    try {
      const resp = await axios.post('/api/bot6/backtest', { symbol: b6.symbol, initial_equity: initialEquity }, { timeout: 20000 });
      if (resp.data && resp.data.success && resp.data.backtest) {
        if (!b6.snapshot) b6.snapshot = {};
        b6.snapshot.backtest = resp.data.backtest;
        renderBot6(b6.snapshot);
        notify(`BOT-06 512h backtest (${b6.symbol} @ $${initialEquity}): ${resp.data.backtest.trades_count} fills, Fill Rate ${resp.data.backtest.maker_fill_rate_pct}%`, 'success');
      }
    } catch (err) {
      notify(`BOT-06 backtest failed: ${err.message}`, 'error');
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Run 512h Backtest';
      }
    }
  };

  function initTwinTablists() {
    try {
      const raw = localStorage.getItem(TWIN_TAB_PREFS_KEY);
      const prefs = raw ? JSON.parse(raw) : {};
      if (prefs.bot5) switchTwinTab('bot5', prefs.bot5, false);
      if (prefs.bot6) switchTwinTab('bot6', prefs.bot6, false);
    } catch (_) {}

    document.querySelectorAll('[data-twin-tablist]').forEach((bar) => {
      if (bar.dataset.kbTabsBound === 'true') return;
      bar.dataset.kbTabsBound = 'true';
      bar.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        const tabs = Array.from(bar.querySelectorAll('[role="tab"]'));
        const curIdx = tabs.indexOf(document.activeElement);
        if (curIdx < 0) return;
        e.preventDefault();
        const nextIdx = e.key === 'ArrowRight' ? (curIdx + 1) % tabs.length : (curIdx - 1 + tabs.length) % tabs.length;
        tabs[nextIdx].focus();
        tabs[nextIdx].click();
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initTwinTablists);
  } else {
    initTwinTablists();
  }
})();
