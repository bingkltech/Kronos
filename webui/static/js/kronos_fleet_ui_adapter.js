/* =====================================================================
 * KronosFleetUiAdapter (kronos_fleet_ui_adapter.js)
 * Customizable per-bot bridge plugging BOT-02, 03, 04, 07, 08, 09, 10, 11
 * into ONE KronosBaseChart + ONE KronosTable + ONE KronosAwsQuickTrade,
 * while preserving each bot's unique strategy overlays, sub-charts, and columns.
 * ===================================================================== */
(function () {
    'use strict';

    const chartInstances = new Map();
    const subChartInstances = new Map();
    const toolbarMounted = new Set();

    function esc(s) {
        return window.KronosTable ? window.KronosTable.esc(s) : String(s ?? '');
    }

    function fmtPx(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n === 0) return '--';
        const a = Math.abs(n);
        if (a >= 1000) return n.toFixed(2);
        if (a >= 1) return n.toFixed(4);
        return n.toFixed(6);
    }

    function fmtPnl(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '--';
        const col = n > 0 ? '#34d399' : (n < 0 ? '#fb7185' : '#94a3b8');
        return `<span style="color:${col};font-weight:700;">${n >= 0 ? '+' : ''}$${n.toFixed(2)}</span>`;
    }

    function fmtSide(s) {
        const u = String(s || '').toUpperCase();
        const isLong = u === 'BUY' || u === 'LONG';
        const col = isLong ? '#34d399' : (u === 'SELL' || u === 'SHORT' ? '#fb7185' : '#94a3b8');
        return `<span style="color:${col};font-weight:800;">${esc(u || '--')}</span>`;
    }

    /**
     * Per-bot customizable chart layer profiles.
     * Each bot defines its own overlay groups and sub-chart diagnostic configuration.
     */
    const BOT_PROFILES = {
        'BOT-02': {
            name: 'TIGER V3',
            layers: [
                { key: 'sweep', label: 'Sweep Levels' },
                { key: 'ema', label: 'EMA/Trend' },
            ],
            subLabel: 'CVD 1H & Bar Delta',
            buildOverlays(detail) {
                const ovs = [];
                const lv = (detail && (detail.levels || detail.sweep || detail.overlay)) || {};
                if (Number(lv.swing_high) > 0) ovs.push({ type: 'hline', group: 'sweep', value: Number(lv.swing_high), color: '#fb7185', dash: [4, 3], label: 'SWEEP HI' });
                if (Number(lv.swing_low) > 0) ovs.push({ type: 'hline', group: 'sweep', value: Number(lv.swing_low), color: '#34d399', dash: [4, 3], label: 'SWEEP LO' });
                if (Array.isArray(detail && detail.ema50)) ovs.push({ type: 'line', group: 'ema', values: detail.ema50, color: '#38bdf8', width: 1.5, label: 'EMA50' });
                return ovs;
            },
            buildSubData(detail) {
                const candles = (detail && detail.candles) || [];
                const cvd = (detail && (detail.cvd_series || detail.cvd_1h_series)) || candles.map((c) => Number(c.cvd_1h_pct || c.cvd || 0));
                const delta = (detail && detail.delta_series) || candles.map((c) => Number(c.bar_delta_pct || c.delta || 0) / 10);
                return {
                    line: cvd,
                    lineColor: '#38bdf8',
                    histogram: delta,
                    hlines: [
                        { value: 3.0, color: '#34d399', label: '+3%' },
                        { value: -3.0, color: '#fb7185', label: '-3%' },
                    ],
                };
            },
        },
        'BOT-03': {
            name: 'MACRO V2',
            layers: [
                { key: 'box', label: '12H Squeeze Box' },
                { key: 'ema', label: 'Trend EMA' },
            ],
            subLabel: 'VC Ratio & KER-12',
            buildOverlays(detail) {
                const ovs = [];
                const bx = (detail && (detail.squeeze_box || detail.box || detail.overlay)) || {};
                const candles = (detail && detail.candles) || [];
                if (Number(bx.box_high) > 0 && Number(bx.box_low) > 0) {
                    ovs.push({
                        type: 'box', group: 'box',
                        startIdx: Math.max(0, candles.length - Number(bx.bars || 12)),
                        endIdx: Math.max(0, candles.length - 1),
                        high: Number(bx.box_high), low: Number(bx.box_low),
                        fill: 'rgba(56,189,248,0.10)', stroke: '#38bdf8', label: '12H COIL',
                    });
                }
                if (Array.isArray(detail && detail.ema50)) ovs.push({ type: 'line', group: 'ema', values: detail.ema50, color: '#f5c869', width: 1.5, label: 'EMA' });
                return ovs;
            },
            buildSubData(detail) {
                const candles = (detail && detail.candles) || [];
                const vc = (detail && detail.vc_series) || candles.map((c) => Number(c.vc_ratio || 1));
                const ker = (detail && detail.ker_series) || candles.map((c) => Number(c.ker_12 || 0));
                return {
                    minVal: 0, maxVal: 1.4,
                    series: [
                        { values: vc, color: '#38bdf8', width: 1.8, label: 'VC' },
                        { values: ker, color: '#f5c869', width: 1.5, label: 'KER' },
                    ],
                    hlines: [
                        { value: 0.98, color: '#34d399', label: 'VC 0.98' },
                        { value: 0.22, color: '#f5c869', label: 'KER 0.22' },
                    ],
                };
            },
        },
        'BOT-04': {
            name: 'STORM V2',
            layers: [
                { key: 'supertrend', label: 'Supertrend' },
                { key: 'trail', label: 'ATR Trail' },
            ],
            subLabel: 'Chop-14 & ADX-14',
            buildOverlays(detail) {
                const ovs = [];
                if (Array.isArray(detail && detail.supertrend)) {
                    ovs.push({ type: 'line', group: 'supertrend', values: detail.supertrend, color: '#a78bfa', width: 2.0, label: 'SUPERTREND' });
                }
                if (Number(detail && detail.atr_trail) > 0) {
                    ovs.push({ type: 'hline', group: 'trail', value: Number(detail.atr_trail), color: '#f59e0b', dash: [4, 3], label: 'ATR TRAIL' });
                }
                return ovs;
            },
            buildSubData(detail) {
                const candles = (detail && detail.candles) || [];
                const chop = (detail && detail.chop_series) || candles.map((c) => Number(c.chop_14 || 50));
                const adx = (detail && detail.adx_series) || candles.map((c) => Number(c.adx_14 || 20));
                return {
                    minVal: 0, maxVal: 100,
                    series: [
                        { values: chop, color: '#fb7185', width: 1.7, label: 'CHOP' },
                        { values: adx, color: '#34d399', width: 1.7, label: 'ADX' },
                    ],
                    hlines: [
                        { value: 52, color: '#fb7185', label: 'CHOP 52' },
                        { value: 17.5, color: '#34d399', label: 'ADX 17.5' },
                    ],
                };
            },
        },
        'BOT-07': {
            name: 'HVN-DOM',
            layers: [{ key: 'hvn', label: 'HVN / Absorption' }],
            subLabel: 'DOM Absorption Score',
            buildOverlays(detail) {
                const ovs = [];
                const lv = (detail && (detail.levels || detail.overlay)) || {};
                if (Number(lv.poc) > 0) ovs.push({ type: 'hline', group: 'hvn', value: Number(lv.poc), color: '#f5c869', label: 'HVN POC' });
                if (Number(lv.vah) > 0 && Number(lv.val) > 0) {
                    ovs.push({ type: 'band', group: 'hvn', upper: Number(lv.vah), lower: Number(lv.val), fill: 'rgba(245,200,105,0.08)', stroke: '#f5c869', label: 'VA 70%' });
                }
                return ovs;
            },
            buildSubData(detail) {
                return { line: (detail && detail.absorption_series) || [], lineColor: '#f5c869', hlines: [{ value: 0, color: '#94a3b8', label: '0' }] };
            },
        },
        'BOT-08': {
            name: 'KRONOS AI',
            layers: [{ key: 'forecast', label: 'Neural Fan' }],
            subLabel: 'P(Dir) & EV Net %',
            buildOverlays(detail) {
                const ovs = [];
                if (Array.isArray(detail && detail.forecast_median)) {
                    ovs.push({ type: 'line', group: 'forecast', values: detail.forecast_median, color: '#38bdf8', width: 2.0, label: 'KRONOS MED' });
                }
                return ovs;
            },
            buildSubData(detail) {
                return { minVal: 0, maxVal: 100, line: (detail && detail.prob_series) || [], lineColor: '#38bdf8', hlines: [{ value: 60, color: '#34d399', label: '60%' }] };
            },
        },
        'BOT-09': {
            name: 'SIGMA-STAT',
            layers: [{ key: 'sigma', label: 'Sigma Bands' }],
            subLabel: 'Z-Score (±2σ)',
            buildOverlays(detail) {
                const ovs = [];
                if (Array.isArray(detail && detail.mean_line)) ovs.push({ type: 'line', group: 'sigma', values: detail.mean_line, color: '#f5c869', width: 1.4, label: 'MEAN' });
                if (Array.isArray(detail && detail.upper_band) && Array.isArray(detail && detail.lower_band)) {
                    ovs.push({ type: 'band', group: 'sigma', upper: detail.upper_band, lower: detail.lower_band, fill: 'rgba(167,139,250,0.09)', stroke: '#a78bfa', label: '±2σ' });
                }
                return ovs;
            },
            buildSubData(detail) {
                return {
                    minRange: 3.0,
                    line: (detail && detail.zscore_series) || [],
                    lineColor: '#a78bfa',
                    hlines: [
                        { value: 2.0, color: '#fb7185', label: '+2σ' },
                        { value: -2.0, color: '#34d399', label: '-2σ' },
                    ],
                };
            },
        },
        'BOT-10': {
            name: 'WHALE-FLOW',
            layers: [{ key: 'whale', label: 'Whale Levels' }],
            subLabel: 'Whale Net Flow & OI',
            buildOverlays(detail) {
                const ovs = [];
                const lv = (detail && detail.whale_levels) || [];
                lv.forEach((l) => {
                    if (Number(l.price) > 0) ovs.push({ type: 'hline', group: 'whale', value: Number(l.price), color: l.side === 'BUY' ? '#34d399' : '#fb7185', dash: [3, 3], label: l.label || 'WHALE' });
                });
                return ovs;
            },
            buildSubData(detail) {
                return { line: (detail && detail.whale_flow_series) || [], lineColor: '#34d399', histogram: (detail && detail.oi_delta_series) || [] };
            },
        },
        'BOT-11': {
            name: 'ONE-MODEL V2',
            layers: [{ key: 'fvg', label: 'HTF/MTF FVG' }],
            subLabel: 'FVG Displacement',
            buildOverlays(detail) {
                const ovs = [];
                const fvgs = (detail && detail.fvgs) || [];
                fvgs.forEach((f) => {
                    if (Number(f.high) > 0 && Number(f.low) > 0) {
                        ovs.push({
                            type: 'box', group: 'fvg',
                            startIdx: Number(f.start_idx || 0), endIdx: Number(f.end_idx || 50),
                            high: Number(f.high), low: Number(f.low),
                            fill: f.side === 'LONG' ? 'rgba(52,211,153,0.12)' : 'rgba(251,113,133,0.12)',
                            stroke: f.side === 'LONG' ? '#34d399' : '#fb7185',
                            label: f.label || 'FVG',
                        });
                    }
                });
                return ovs;
            },
            buildSubData() { return { line: [], histogram: [] }; },
        },
    };

    /**
     * Render or update a bot's main chart + optional sub-chart via KronosBaseChart,
     * automatically mounting a customizable overlay toggle toolbar above the chart.
     */
    function renderBotChart(botId, opts) {
        if (!window.KronosBaseChart || !opts || !opts.mainCanvas) return null;
        const profile = BOT_PROFILES[botId] || { layers: [], buildOverlays: () => [], buildSubData: () => ({}) };
        const key = `${botId}:${opts.mainCanvas.id || 'main'}`;

        let mainChart = chartInstances.get(key);
        if (!mainChart) {
            mainChart = window.KronosBaseChart.create(opts.mainCanvas, {
                height: opts.height || 340,
                tooltipEl: opts.tooltipEl || null,
                formatTooltip: opts.formatTooltip || null,
                onAfterDraw: opts.onAfterDraw || null,
                onContextMenu: (ev) => {
                    if (window.KronosAwsQuickTrade && opts.symbol) {
                        window.KronosAwsQuickTrade.openMenu(ev, {
                            bot_id: botId,
                            symbol: opts.symbol,
                            entry_price: Number(opts.liveMark || 0),
                            stop_loss: Number((opts.bracket && opts.bracket.sl) || 0),
                            take_profit: Number((opts.bracket && opts.bracket.tp) || 0),
                            leverage: Number(opts.leverage || 3),
                        });
                    }
                },
            });
            chartInstances.set(key, mainChart);
        }

        // Mount customizable layer toolbar once if toolbarContainer provided
        if (opts.toolbarContainer && !toolbarMounted.has(key) && window.KronosBaseChart.createToolbar) {
            toolbarMounted.add(key);
            window.KronosBaseChart.createToolbar(opts.toolbarContainer, mainChart, {
                layers: opts.customLayers || profile.layers || [],
                showDefaults: true,
            });
        }

        const customOverlays = Array.isArray(opts.overlays) ? opts.overlays : profile.buildOverlays(opts.detail || {});
        mainChart.setData({
            candles: opts.candles || [],
            actual_future_candles: opts.actual_future_candles || [],
            live_mark_price: opts.liveMark || null,
            volume_profile: opts.volumeProfile || null,
            bracket: opts.bracket || null,
            overlays: customOverlays,
        });

        if (opts.subCanvas) {
            const subKey = `${botId}:${opts.subCanvas.id || 'sub'}`;
            let subChart = subChartInstances.get(subKey);
            if (!subChart) {
                subChart = window.KronosBaseChart.createSubChart(opts.subCanvas, {
                    mainChart,
                    height: opts.subHeight || 110,
                    onAfterDraw: opts.onSubAfterDraw || null,
                });
                subChartInstances.set(subKey, subChart);
            }
            const subData = opts.subData || profile.buildSubData(opts.detail || {});
            subChart.setData({ ...subData, totalSlots: (opts.candles || []).length + 10 });
        }
        return mainChart;
    }

    /**
     * Render standardized, sortable, searchable, right-click-enabled KronosTable
     * for Open Positions, Closed Trades, or Watchlist/Scanner across any bot.
     */
    function renderStandardTable(container, kind, rows, opts) {
        if (!container || !window.KronosTable) return;
        const cfg = opts || {};
        const botId = cfg.botId || 'BOT';
        const onContext = (r, ev) => {
            if (!window.KronosAwsQuickTrade || !r) return;
            const sym = String(r.symbol || r.sym || '').toUpperCase();
            if (!sym) return;
            window.KronosAwsQuickTrade.openMenu(ev, {
                bot_id: botId,
                symbol: sym,
                side: String(r.side || r.direction || 'BUY').toUpperCase() === 'SHORT' ? 'SELL' : String(r.side || 'BUY').toUpperCase(),
                entry_price: Number(r.live_price || r.mark_price || r.entry_price || r.entry_ref_price || r.price || 0),
                stop_loss: Number(r.stop_loss || r.sl_price || 0),
                take_profit: Number(r.take_profit || r.tp_price || 0),
                leverage: Number(r.leverage || cfg.leverage || 3),
                verdict: r.verdict || (r.approved ? 'GO' : ''),
                onInspect: cfg.onRowClick ? () => cfg.onRowClick(r) : undefined,
            });
        };

        let columns = cfg.columns;
        if (!columns) {
            if (kind === 'open') {
                columns = [
                    { key: 'symbol', label: 'Symbol', mono: true, render: (r) => `<b>${esc(r.symbol)}</b>` },
                    { key: 'side', label: 'Side', render: (r) => fmtSide(r.side || r.direction) },
                    { key: 'entry_price', label: 'Entry', mono: true, render: (r) => `$${fmtPx(r.entry_price)}` },
                    { key: 'mark_price', label: 'Mark', mono: true, render: (r) => `$${fmtPx(r.mark_price || r.last_mark_price)}` },
                    { key: 'stop_loss', label: 'SL', mono: true, render: (r) => `<span style="color:#fb7185;">$${fmtPx(r.stop_loss)}</span>` },
                    { key: 'take_profit', label: 'TP', mono: true, render: (r) => `<span style="color:#34d399;">$${fmtPx(r.take_profit)}</span>` },
                    { key: 'unrealized_pnl_usd', label: 'uPnL', mono: true, sortValue: (r) => Number(r.unrealized_pnl_usd || 0), render: (r) => fmtPnl(r.unrealized_pnl_usd) },
                ];
            } else if (kind === 'closed') {
                columns = [
                    { key: 'symbol', label: 'Symbol', mono: true, render: (r) => `<b>${esc(r.symbol)}</b>` },
                    { key: 'side', label: 'Side', render: (r) => fmtSide(r.side || r.direction) },
                    { key: 'entry_price', label: 'Entry', mono: true, render: (r) => `$${fmtPx(r.entry_price)}` },
                    { key: 'exit_price', label: 'Exit', mono: true, render: (r) => `$${fmtPx(r.exit_price)}` },
                    { key: 'net_pnl_usd', label: 'Net PnL', mono: true, sortValue: (r) => Number(r.net_pnl_usd || r.net_pnl || 0), render: (r) => fmtPnl(r.net_pnl_usd ?? r.net_pnl) },
                    { key: 'reason', label: 'Reason', render: (r) => `<span class="b10-pill b10-pill-wait">${esc(r.reason || r.exit_reason || '--')}</span>` },
                ];
            } else {
                columns = [
                    { key: 'symbol', label: 'Symbol', mono: true, render: (r) => `<b>${esc(r.symbol)}</b>` },
                    { key: 'side', label: 'Bias', render: (r) => fmtSide(r.side || r.direction || r.signal_side) },
                    { key: 'live_price', label: 'Price', mono: true, sortValue: (r) => Number(r.live_price || r.mark_price || r.entry_ref_price || r.price || 0), render: (r) => `$${fmtPx(r.live_price || r.mark_price || r.entry_ref_price || r.price)}` },
                    { key: 'verdict', label: 'Status', render: (r) => `<span class="b10-pill ${r.approved ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(r.verdict || (r.approved ? 'GO' : 'WAIT'))}</span>` },
                ];
            }
        }

        window.KronosTable.render(container, {
            columns,
            rows: Array.isArray(rows) ? rows : [],
            searchable: cfg.searchable !== false,
            filters: cfg.filters || [],
            activeFilter: cfg.activeFilter || null,
            onFilterChange: cfg.onFilterChange || null,
            defaultSort: cfg.defaultSort || null,
            emptyText: cfg.emptyText || (kind === 'open' ? 'No open positions.' : 'No records yet.'),
            rowClass: cfg.rowClass || null,
            rowTitle: 'Left-click to inspect · Right-click to Push Live to AWS',
            onRowClick: cfg.onRowClick || null,
            onRowContextMenu: cfg.onRowContextMenu || onContext,
        });
    }

    /**
     * Auto-inject customizable KronosBaseChart overlay toolbars & KronosTable search/sort
     * into any existing bot view when opened.
     */
    function registerProfile(botId, profile) {
        BOT_PROFILES[botId] = Object.assign({}, BOT_PROFILES[botId] || {}, profile || {});
    }

    /**
     * Universal table upgrade: adds clickable column sorting (asc/desc) to any rendered
     * table inside BOT-02..11 that hasn't migrated its custom columns yet, so EVERY bot
     * table behaves like BOT-01's KronosTable without losing bot-specific columns.
     */
    function enhanceTablesInView(viewEl) {
        if (!viewEl) return;
        viewEl.querySelectorAll('table.b10-table, table.kb-table, table.hvn-table').forEach((tbl) => {
            if (tbl.dataset.ktEnhanced === '1') return;
            tbl.dataset.ktEnhanced = '1';
            const ths = tbl.querySelectorAll('thead th');
            ths.forEach((th, colIdx) => {
                if (th.hasAttribute('data-kt-sort')) return;
                th.style.cursor = 'pointer';
                th.style.userSelect = 'none';
                th.title = 'Click to sort column';
                th.addEventListener('click', () => {
                    const tbody = tbl.querySelector('tbody');
                    if (!tbody) return;
                    const rows = Array.from(tbody.querySelectorAll('tr'));
                    if (rows.length < 2) return;
                    const nextDir = th.dataset.ktDir === 'desc' ? 'asc' : 'desc';
                    ths.forEach((h) => { delete h.dataset.ktDir; h.textContent = h.textContent.replace(/ [▲▼]$/, ''); });
                    th.dataset.ktDir = nextDir;
                    th.textContent = `${th.textContent.replace(/ [▲▼]$/, '')} ${nextDir === 'asc' ? '▲' : '▼'}`;
                    const mult = nextDir === 'asc' ? 1 : -1;
                    rows.sort((a, b) => {
                        const ta = (a.children[colIdx] && a.children[colIdx].textContent || '').trim();
                        const tb = (b.children[colIdx] && b.children[colIdx].textContent || '').trim();
                        const na = Number(ta.replace(/[$,%+R×h\s]/g, ''));
                        const nb = Number(tb.replace(/[$,%+R×h\s]/g, ''));
                        if (ta !== '' && tb !== '' && Number.isFinite(na) && Number.isFinite(nb)) return (na - nb) * mult;
                        return ta.localeCompare(tb) * mult;
                    });
                    rows.forEach((r) => tbody.appendChild(r));
                });
            });
        });
    }

    /**
     * Mount a compact customizable "KronosBaseChart" overlay bar on every bot view
     * (BOT-02, 03, 04, 07, 08, 09, 10, 11) so users can toggle Unified Base Chart
     * overlays (Vol, POC/VA, TP/SL, Bot Strategy Overlays, Reset Zoom) per bot.
     */
    const FLEET_CHART_VIEWS = [
        { viewId: 'view-bot02', botId: 'BOT-02', canvasId: 'b02-main-canvas', subCanvasId: 'b02-cvd-canvas', symbolUrl: '/api/bot02/symbol/' },
        { viewId: 'view-bot03', botId: 'BOT-03', canvasId: 'b03-main-canvas', subCanvasId: 'b03-sub-canvas', symbolUrl: '/api/bot03/symbol/' },
        { viewId: 'view-bot04', botId: 'BOT-04', canvasId: 'b04-main-canvas', subCanvasId: 'b04-sub-canvas', symbolUrl: '/api/bot04/symbol/' },
        { viewId: 'view-hvn',   botId: 'BOT-07', canvasId: 'hvn-chart-canvas', subCanvasId: null, symbolUrl: null },
        { viewId: 'view-bot',   botId: 'BOT-08', canvasId: 'kb-main-canvas',  subCanvasId: 'kb-sub-canvas', symbolUrl: null },
        { viewId: 'view-bot09', botId: 'BOT-09', canvasId: 'b09-main-canvas', subCanvasId: 'b09-sub-canvas', symbolUrl: null },
        { viewId: 'view-bot10', botId: 'BOT-10', canvasId: 'b10-main-canvas', subCanvasId: 'b10-sub-canvas', symbolUrl: null },
        { viewId: 'view-bot11', botId: 'BOT-11', canvasId: 'b11-main-canvas', subCanvasId: null, symbolUrl: null },
    ];

    function attachFleetTableObserver() {
        if (!document.body || document.body.dataset.kronosFleetUiBound === '1') return;
        document.body.dataset.kronosFleetUiBound = '1';
        const runEnhance = () => {
            FLEET_CHART_VIEWS.forEach((v) => {
                const el = document.getElementById(v.viewId);
                if (el && el.style.display !== 'none') enhanceTablesInView(el);
            });
        };
        const mo = new MutationObserver(() => runEnhance());
        mo.observe(document.body, { childList: true, subtree: true });
        setTimeout(runEnhance, 1200);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', attachFleetTableObserver);
    } else {
        attachFleetTableObserver();
    }

    window.KronosFleetUiAdapter = {
        BOT_PROFILES,
        registerProfile,
        renderBotChart,
        renderStandardTable,
        enhanceTablesInView,
    };
})();
