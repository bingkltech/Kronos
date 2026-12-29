/* =====================================================================
 * BOT-01 · LIGHTNING V2 Independent Dashboard Controller (#view-bot01)
 * Plugs directly into Kronos Unified Base Modules:
 *   - Chart : window.KronosBaseChart (main + synced sub-chart + KronosTvZoom)
 *   - Tables: window.KronosTable (sortable, filterable, right-click enabled)
 *   - Live  : window.KronosAwsQuickTrade (right-click -> 1-click AWS TP/SL)
 * ===================================================================== */
(function () {
    'use strict';

    const $ = (id) => document.getElementById(id);

    const b01State = {
        active: false,
        pollTimer: null,
        selectedSymbol: 'SOLUSDT',
        chartTf: '15m',
        showEma50: true,
        showDonchian: true,
        showPoc: true,
        showBracket: true,
        activeTab: 'positions',
        tradeFilter: 'all',
        snapshot: null,
        detail: null,
        replayData: null,
        klineWs: null,
        klineWsKey: '',
        livePrice: null,
        mainChart: null,
        rsChart: null,
        boundOnce: false,
        detailAbort: null,
        layout: { wlWidth: 320, mainH: 330, rsH: 145, tableH: 310 },
    };

    const B01_LAYOUT_KEY = 'b01_v2_layout_v1';
    const B01_DEFAULTS = { wlWidth: 320, mainH: 330, rsH: 145, tableH: 310 };

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (m) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[m]));
    }

    function fmtNum(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '--';
        const a = Math.abs(n);
        if (a >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (a >= 1) return n.toFixed(4);
        return n.toFixed(6);
    }

    function fmtUsdSigned(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '$0.00';
        const sign = n > 0 ? '+' : (n < 0 ? '-' : '');
        return `${sign}$${Math.abs(n).toFixed(2)}`;
    }

    function fmtUtcShort(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '--';
        return new Date(n).toISOString().replace('T', ' ').slice(0, 16);
    }

    function fmtDur(startMs, endMs) {
        const a = Number(startMs), b = Number(endMs || Date.now());
        if (!Number.isFinite(a) || a <= 0 || b <= a) return '--';
        const mins = Math.floor((b - a) / 60000);
        const h = Math.floor(mins / 60);
        const m = mins % 60;
        return h > 0 ? `${h}h ${m}m` : `${m}m`;
    }

    function notify(type, msg) {
        if (typeof window.showStatus === 'function') window.showStatus(type, `[BOT-01 V2] ${msg}`);
        else console.log(`[BOT-01 V2:${type}]`, msg);
    }

    // -----------------------------------------------------------------
    // Layout Persistence & Resizable Splitters
    // -----------------------------------------------------------------
    function loadLayout() {
        try {
            const p = JSON.parse(localStorage.getItem(B01_LAYOUT_KEY) || 'null');
            if (p && typeof p === 'object') {
                b01State.layout = {
                    wlWidth: Math.max(220, Math.min(560, Number(p.wlWidth || 320))),
                    mainH: Math.max(200, Math.min(680, Number(p.mainH || 330))),
                    rsH: Math.max(100, Math.min(320, Number(p.rsH || 145))),
                    tableH: Math.max(160, Math.min(720, Number(p.tableH || 310))),
                };
            }
        } catch (_) {}
    }

    function saveLayout() {
        try { localStorage.setItem(B01_LAYOUT_KEY, JSON.stringify(b01State.layout)); } catch (_) {}
    }

    function applyLayout() {
        const root = $('view-bot01');
        if (root) {
            root.style.setProperty('--b10-wl-w', `${Math.round(b01State.layout.wlWidth)}px`);
            root.style.setProperty('--b10-table-h', `${Math.round(b01State.layout.tableH)}px`);
        }
        const wl = $('b01-watchlist');
        if (wl) wl.style.maxHeight = `${Math.round(b01State.layout.mainH + b01State.layout.rsH + 125)}px`;
        const tb = $('b01-tab-body');
        if (tb) tb.style.height = `${Math.round(b01State.layout.tableH)}px`;
        if (b01State.mainChart) b01State.mainChart.setOptions({ height: b01State.layout.mainH });
        if (b01State.rsChart) b01State.rsChart.setOptions({ height: b01State.layout.rsH });
    }

    function bindDragHandle(el, opts) {
        if (!el) return;
        const startDrag = (ev) => {
            ev.preventDefault();
            const pt = ev.touches ? ev.touches[0] : ev;
            const sx = pt.clientX, sy = pt.clientY, sv = opts.get();
            el.classList.add('dragging');
            document.body.classList.add('b10-resizing');
            const onMove = (me) => {
                const mp = me.touches ? me.touches[0] : me;
                const d = opts.axis === 'x' ? (mp.clientX - sx) : (mp.clientY - sy);
                opts.set(Math.max(opts.min, Math.min(opts.max, sv + d)));
                applyLayout();
            };
            const onEnd = () => {
                el.classList.remove('dragging');
                document.body.classList.remove('b10-resizing');
                saveLayout();
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', onEnd);
                window.removeEventListener('touchmove', onMove);
                window.removeEventListener('touchend', onEnd);
            };
            window.addEventListener('mousemove', onMove);
            window.addEventListener('mouseup', onEnd);
            window.addEventListener('touchmove', onMove, { passive: false });
            window.addEventListener('touchend', onEnd);
        };
        el.addEventListener('mousedown', startDrag);
        el.addEventListener('touchstart', startDrag, { passive: false });
        el.addEventListener('dblclick', () => { opts.set(opts.def); applyLayout(); saveLayout(); });
    }

    function updateZoomBadge() {
        const btn = $('b01-btn-zoom-reset');
        if (!btn || !b01State.mainChart) return;
        const z = b01State.mainChart.getZoomState();
        const zx = Number((z && z.xZoom) || 1);
        const zoomed = window.KronosTvZoom && window.KronosTvZoom.isZoomed
            ? (window.KronosTvZoom.isZoomed(z) || (b01State.rsChart && window.KronosTvZoom.isZoomed(b01State.rsChart.getZoomState())))
            : Math.abs(zx - 1) > 0.01;
        btn.textContent = zoomed ? `${zx.toFixed(1)}× Fit` : '1.0× Fit';
        btn.className = zoomed ? 'b10-btn active' : 'b10-btn';
    }

    function bindInteractionsOnce() {
        if (b01State.boundOnce) return;
        b01State.boundOnce = true;

        bindDragHandle($('b01-split-cols'), { axis: 'x', min: 220, max: 560, def: B01_DEFAULTS.wlWidth, get: () => b01State.layout.wlWidth, set: (v) => { b01State.layout.wlWidth = v; } });
        bindDragHandle($('b01-split-main'), { axis: 'y', min: 200, max: 680, def: B01_DEFAULTS.mainH, get: () => b01State.layout.mainH, set: (v) => { b01State.layout.mainH = v; } });
        bindDragHandle($('b01-split-rs'), { axis: 'y', min: 100, max: 320, def: B01_DEFAULTS.rsH, get: () => b01State.layout.rsH, set: (v) => { b01State.layout.rsH = v; } });
        bindDragHandle($('b01-split-table'), { axis: 'y', min: 160, max: 720, def: B01_DEFAULTS.tableH, get: () => b01State.layout.tableH, set: (v) => { b01State.layout.tableH = v; } });

        // Plug into ONE shared KronosBaseChart (Main + Synced Sub-Chart)
        if (window.KronosBaseChart) {
            b01State.mainChart = window.KronosBaseChart.create($('b01-main-canvas'), {
                height: b01State.layout.mainH,
                showPoc: b01State.showPoc,
                showBracket: b01State.showBracket,
                tooltipEl: $('b01-crosshair-tip'),
                isEnabled: () => b01State.active && Boolean(b01State.detail || b01State.replayData),
                onViewChange: updateZoomBadge,
                onContextMenu: (ev) => window.bot01OpenContextMenu(ev, b01State.selectedSymbol),
                formatTooltip: (c, idx) => {
                    const det = b01State.replayData || b01State.detail || {};
                    const ov = det.overlays || {};
                    const ema = ov.ema50 ? ov.ema50[idx] : null;
                    const rs = ov.rs_4h_pct ? ov.rs_4h_pct[idx] : null;
                    const ti = c.taker_imbalance;
                    return `<span style="color:#f5c869;">${fmtUtcShort(c.time * 1000)}</span> · `
                        + `O:$${fmtNum(c.open)} H:$${fmtNum(c.high)} L:$${fmtNum(c.low)} C:$${fmtNum(c.close)}`
                        + (ema ? ` · <span style="color:#22d3ee;">EMA50:$${fmtNum(ema)}</span>` : '')
                        + (rs !== null && rs !== undefined ? ` · <span style="color:${rs >= 0 ? '#34d399' : '#fb7185'};">RS4h:${rs >= 0 ? '+' : ''}${Number(rs).toFixed(2)}%</span>` : '')
                        + (Number.isFinite(Number(ti)) ? ` · TakerΔ:${Number(ti) >= 0 ? '+' : ''}${Number(ti).toFixed(2)}` : '');
                },
            });
            b01State.rsChart = window.KronosBaseChart.createSubChart($('b01-rs-canvas'), {
                height: b01State.layout.rsH,
                mainChart: b01State.mainChart,
                isEnabled: () => b01State.active && Boolean(b01State.detail || b01State.replayData),
                onViewChange: updateZoomBadge,
            });
        }

        window.addEventListener('resize', () => {
            if (b01State.active) pushChartData();
        });
    }

    // -----------------------------------------------------------------
    // Push BOT-01 Overlays into Shared KronosBaseChart
    // -----------------------------------------------------------------
    function pushChartData() {
        const det = b01State.replayData || b01State.detail;
        if (!det || !b01State.mainChart) return;
        const ov = det.overlays || {};
        const ev = det.evaluation || {};
        const pos = det.active_position || null;

        const chartOverlays = [];
        if (b01State.showDonchian && Array.isArray(ov.donchian_high_16)) {
            chartOverlays.push({
                type: 'band',
                upper: ov.donchian_high_16,
                lower: ov.donchian_low_16,
                fillColor: 'rgba(245, 200, 105, 0.06)',
                strokeColor: 'rgba(245, 200, 105, 0.72)',
                dashed: true,
            });
        }
        if (b01State.showEma50 && Array.isArray(ov.ema50)) {
            chartOverlays.push({ type: 'line', values: ov.ema50, color: '#22d3ee', width: 1.8 });
        }

        const brSide = pos ? pos.side : (ev.signal_side !== 'WAIT' ? ev.signal_side : ev.proposed_side);
        const bracket = {
            side: brSide,
            entry: pos ? Number(pos.entry_price) : (Number(ev.entry_price) || null),
            sl: pos ? Number(pos.stop_loss) : (Number(ev.stop_loss) || null),
            tp: pos ? Number(pos.take_profit) : (Number(ev.take_profit) || null),
            ratchet: (!pos && Number(ev.ratchet_trigger)) ? Number(ev.ratchet_trigger) : null,
            ratchetActive: Boolean(pos && pos.ratchet_active),
            active: Boolean(pos || ev.verdict === 'GO'),
        };

        b01State.mainChart.setOptions({ showPoc: b01State.showPoc, showBracket: b01State.showBracket });
        b01State.mainChart.setData({
            candles: det.candles || [],
            actual_future_candles: det.actual_future_candles || [],
            live_mark_price: det.live_mark_price,
            volume_profile: det.volume_profile,
            overlays: chartOverlays,
            bracket,
        });

        if (b01State.rsChart) {
            const rsArr = Array.isArray(ov.rs_4h_pct) ? ov.rs_4h_pct : [];
            const thresh = Number(ov.rs_threshold_pct || 3.0);
            const futLen = Array.isArray(det.actual_future_candles) ? det.actual_future_candles.length : 0;
            b01State.rsChart.setData({
                length: rsArr.length,
                totalSlots: rsArr.length + (futLen ? futLen + 2 : 10),
                line: rsArr,
                lineColor: '#f5c869',
                histogram: Array.isArray(ov.taker_imbalance) ? ov.taker_imbalance : [],
                minRange: Math.max(thresh * 1.45, 4.5),
                hlines: [
                    { value: thresh, color: 'rgba(52, 211, 153, 0.80)', label: `+${thresh.toFixed(1)}% RS` },
                    { value: -thresh, color: 'rgba(251, 113, 133, 0.80)', label: `-${thresh.toFixed(1)}% RS` },
                ],
            });
        }
    }

    // -----------------------------------------------------------------
    // Live 0-REST Binance Futures WebSocket Kline Stream
    // -----------------------------------------------------------------
    function stopWs() {
        if (b01State.klineWs) { try { b01State.klineWs.close(); } catch (_) {} b01State.klineWs = null; }
        b01State.klineWsKey = '';
    }

    function connectLiveWs(symbol, tf) {
        const sym = String(symbol || 'SOLUSDT').toUpperCase().trim();
        const interval = ['5m', '15m', '1h'].includes(tf) ? tf : '15m';
        const key = `${sym}:${interval}`;
        if (b01State.klineWs && b01State.klineWsKey === key && b01State.klineWs.readyState <= WebSocket.OPEN) return;
        stopWs();
        b01State.klineWsKey = key;
        const wsPill = $('b01-ws-pill');
        if (wsPill) { wsPill.className = 'b10-pill b10-pill-wait'; wsPill.textContent = 'WS: CONN...'; }

        try {
            const ws = new WebSocket(`wss://fstream.binance.com/ws/${sym.toLowerCase()}@kline_${interval}`);
            b01State.klineWs = ws;
            ws.onopen = () => { if (wsPill) { wsPill.className = 'b10-pill b10-pill-go'; wsPill.textContent = `WS: LIVE ${interval}`; } };
            ws.onmessage = (evt) => {
                if (!b01State.active || b01State.klineWsKey !== key || b01State.replayData) return;
                try {
                    const k = (JSON.parse(evt.data) || {}).k;
                    if (!k) return;
                    const closeP = Number(k.c);
                    if (!Number.isFinite(closeP) || closeP <= 0) return;
                    b01State.livePrice = closeP;
                    if ($('b01-hv-spot')) $('b01-hv-spot').textContent = `$${fmtNum(closeP)}`;
                    if (b01State.detail && Array.isArray(b01State.detail.candles) && b01State.detail.candles.length) {
                        const arr = b01State.detail.candles;
                        const barT = Math.floor(Number(k.t) / 1000);
                        const vol = Number(k.v) || 0, tbv = Number(k.V) || 0;
                        const ti = vol > 0 ? Number((2 * (tbv / vol) - 1).toFixed(3)) : 0;
                        const bar = { time: barT, open: Number(k.o), high: Number(k.h), low: Number(k.l), close: closeP, volume: vol, taker_imbalance: ti };
                        if (arr[arr.length - 1].time === barT) {
                            arr[arr.length - 1] = bar;
                            if (b01State.detail.overlays && Array.isArray(b01State.detail.overlays.taker_imbalance)) {
                                b01State.detail.overlays.taker_imbalance[arr.length - 1] = ti;
                            }
                        } else if (barT > arr[arr.length - 1].time) {
                            arr.push(bar);
                            if (arr.length > 130) arr.shift();
                        }
                        b01State.detail.live_mark_price = closeP;
                        pushChartData();
                    }
                } catch (_) {}
            };
            ws.onerror = () => { if (wsPill) { wsPill.className = 'b10-pill b10-pill-veto'; wsPill.textContent = 'WS: ERR'; } };
            ws.onclose = () => {
                if (b01State.klineWs === ws) {
                    b01State.klineWs = null; b01State.klineWsKey = '';
                    if (wsPill && b01State.active) { wsPill.className = 'b10-pill b10-pill-wait'; wsPill.textContent = 'WS: CLOSED'; }
                }
            };
        } catch (_) {}
    }

    // -----------------------------------------------------------------
    // API Fetchers
    // -----------------------------------------------------------------
    async function fetchState() {
        try {
            const data = await (await fetch('/api/bot01/state', { cache: 'no-store' })).json();
            if (!data || !data.success) return;
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            renderWatchlist(data.state);
            renderActiveTab();
            if (!b01State.detail && data.state.watchlist && data.state.watchlist.length) {
                const topSym = (data.state.top_signal && data.state.top_signal.symbol) || data.state.watchlist[0].symbol;
                b01State.selectedSymbol = topSym;
                fetchSymbolDetail(topSym);
            }
        } catch (err) { console.warn('[BOT-01] state fetch error:', err); }
    }

    async function fetchSymbolDetail(symbol) {
        const sym = String(symbol || b01State.selectedSymbol || 'SOLUSDT').toUpperCase();
        b01State.selectedSymbol = sym;
        if (b01State.detailAbort) { try { b01State.detailAbort.abort(); } catch (_) {} }
        b01State.detailAbort = new AbortController();
        if ($('b01-chart-sym')) $('b01-chart-sym').textContent = sym;
        try {
            const data = await (await fetch(`/api/bot01/symbol/${encodeURIComponent(sym)}?chart_tf=${encodeURIComponent(b01State.chartTf)}`, {
                cache: 'no-store', signal: b01State.detailAbort.signal,
            })).json();
            if (!data || !data.success || data.symbol !== b01State.selectedSymbol) return;
            b01State.detail = data;
            renderHeroAndGates(b01State.replayData || data);
            pushChartData();
            if (!b01State.replayData) connectLiveWs(sym, b01State.chartTf);
        } catch (err) { if (err && err.name !== 'AbortError') console.warn('[BOT-01] detail error:', err); }
    }

    // -----------------------------------------------------------------
    // Render: Scoreboard, Watchlist, Hero Strip, and Shared KronosTable Tabs
    // -----------------------------------------------------------------
    function renderScoreboard(st) {
        if (!st) return;
        const badge = $('b01-status-badge'), autoBtn = $('b01-btn-auto');
        if (badge) { badge.className = st.auto_trade ? 'b10-pill b10-pill-go' : 'b10-pill b10-pill-wait'; badge.textContent = st.auto_trade ? 'AUTO-PAPER · ACTIVE' : 'STANDBY · PAPER OFF'; }
        if (autoBtn) { autoBtn.textContent = st.auto_trade ? 'Pause Auto-Paper' : 'Start Auto-Paper'; autoBtn.className = st.auto_trade ? 'b10-btn b10-btn-danger' : 'b10-btn b10-btn-green'; }
        const btc = st.btc_tide || {};
        if ($('b01-btc-pill')) {
            const r4 = Number.isFinite(Number(btc.btc_ret_4h_pct)) ? `${Number(btc.btc_ret_4h_pct) >= 0 ? '+' : ''}${Number(btc.btc_ret_4h_pct).toFixed(2)}%` : '--';
            $('b01-btc-pill').className = btc.btc_trend === 'BULL' ? 'b10-pill b10-pill-go' : (btc.btc_trend === 'BEAR' ? 'b10-pill b10-pill-veto' : 'b10-pill b10-pill-wait');
            $('b01-btc-pill').textContent = `BTC 15m: ${btc.btc_trend || '--'} (${r4})`;
        }
        if ($('b01-sc-equity')) $('b01-sc-equity').textContent = `$${Number(st.paper_equity_usd || 200).toFixed(2)}`;
        if ($('b01-sc-pnl')) {
            const p = Number(st.total_pnl_usd || 0), pp = Number(st.total_pnl_pct || 0);
            $('b01-sc-pnl').textContent = `${fmtUsdSigned(p)} (${pp >= 0 ? '+' : ''}${pp.toFixed(2)}%)`;
            $('b01-sc-pnl').style.color = p > 0 ? '#34d399' : (p < 0 ? '#fb7185' : '#94a3b8');
        }
        if ($('b01-sc-wl')) $('b01-sc-wl').textContent = `${st.win_count || 0}W - ${st.loss_count || 0}L (${Number(st.win_rate_pct || 0).toFixed(1)}%)`;
        if ($('b01-sc-pf')) $('b01-sc-pf').textContent = `PF ${Number(st.profit_factor || 0).toFixed(2)}× · Open ${(st.open_positions || []).length}/${(st.knobs && st.knobs.max_slots) || 1}`;
        if ($('b01-sc-btc')) { $('b01-sc-btc').textContent = btc.btc_trend || '--'; $('b01-sc-btc').style.color = btc.btc_trend === 'BULL' ? '#34d399' : (btc.btc_trend === 'BEAR' ? '#fb7185' : '#94a3b8'); }
        if ($('b01-sc-btc-sub')) $('b01-sc-btc-sub').textContent = btc.btc_price ? `$${fmtNum(btc.btc_price)} vs EMA50 $${fmtNum(btc.btc_ema50)}` : 'Awaiting BTC 15m';
        const dw = st.darwin_summary || {};
        if ($('b01-sc-darwin')) $('b01-sc-darwin').textContent = `${dw.non_chop || 0} ACTIVE / ${dw.chop_shielded || 0} SHIELDED`;
        if ($('b01-sc-darwin-sub')) $('b01-sc-darwin-sub').textContent = `Chop + Toxicity + Bleeder Guard (${dw.total_slots || 0})`;
        if ($('b01-sc-rs')) $('b01-sc-rs').textContent = `${st.rs_extreme_count || 0} MOVERS`;
        if ($('b01-sc-rs-sub') && st.watchlist && st.watchlist.length) {
            const topRs = [...st.watchlist].sort((a, b) => Math.abs(b.rs_4h_pct) - Math.abs(a.rs_4h_pct))[0];
            $('b01-sc-rs-sub').textContent = `Leader: ${topRs.symbol} (${topRs.rs_4h_pct >= 0 ? '+' : ''}${Number(topRs.rs_4h_pct).toFixed(2)}%)`;
        }
        if ($('b01-sc-go')) { $('b01-sc-go').textContent = `${st.go_count || 0} V2 GO`; $('b01-sc-go').style.color = (st.go_count || 0) > 0 ? '#34d399' : '#f5c869'; }
        if ($('b01-sc-go-sub')) $('b01-sc-go-sub').textContent = st.top_signal ? `Top: ${st.top_signal.symbol} (${st.top_signal.verdict} · ${(st.top_signal.score * 100).toFixed(0)}%)` : 'Scanning Darwin Arena...';
    }

    function renderWatchlist(st) {
        const box = $('b01-watchlist');
        if (!box) return;
        const rows = (st && st.watchlist) || [];
        if ($('b01-wl-meta')) $('b01-wl-meta').textContent = `${rows.length} Darwin sym`;
        if (!rows.length) { box.innerHTML = '<div class="b10-empty">Click "Run Scan" to load Darwin RS-Ranked Watchlist.</div>'; return; }
        box.innerHTML = rows.map((r) => {
            const activeCls = r.symbol === b01State.selectedSymbol ? ' active' : '';
            const rs = Number(r.rs_4h_pct || 0);
            const rsColor = rs >= 3.0 ? '#34d399' : (rs <= -3.0 ? '#fb7185' : '#cbd5e1');
            const pillCls = r.verdict === 'GO' ? 'b10-pill-go' : (r.in_cooldown ? 'b10-pill-wait' : 'b10-pill-veto');
            const pillTxt = r.verdict === 'GO' ? `${r.signal_side} GO` : (r.in_cooldown ? 'CD' : 'WAIT');
            const cellShort = String(r.darwin_cell || '').replace('CELL_', '').replace('_TOXIC_', ' ');
            return `<div class="b10-wl-row${activeCls}" onclick="window.selectBot01Symbol('${esc(r.symbol)}')" oncontextmenu="window.bot01OpenContextMenu(event, '${esc(r.symbol)}')" title="Left-click: chart · Right-click: Push Live to AWS (TP/SL)">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <span class="b10-mono" style="font-weight:700;color:#fef3c7;">${esc(r.symbol)}</span>
                    <span class="b10-mono" style="font-size:11px;color:${rsColor};font-weight:700;">RS ${rs >= 0 ? '+' : ''}${rs.toFixed(2)}%</span>
                    <span class="b10-pill ${pillCls}" style="font-size:9px;padding:1px 6px;">${esc(pillTxt)}</span>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:3px;font-size:10px;color:#94a3b8;" class="b10-mono">
                    <span>$${fmtNum(r.mark_price)}</span>
                    <span>Vol ${Number(r.vol_ratio || 0).toFixed(2)}× · Δ ${Number(r.taker_imbalance || 0) >= 0 ? '+' : ''}${Number(r.taker_imbalance || 0).toFixed(2)}</span>
                    <span style="color:#67e8f9;">${esc(cellShort.slice(0, 10))}</span>
                </div>
            </div>`;
        }).join('');
    }

    function renderHeroAndGates(det) {
        if (!det || !det.evaluation) return;
        const ev = det.evaluation;
        if ($('b01-chart-sym')) $('b01-chart-sym').textContent = det.symbol + (det.is_replay ? ' [REPLAY]' : '');
        if ($('b01-hv-spot')) $('b01-hv-spot').textContent = `$${fmtNum(det.live_mark_price || ev.mark_price)}`;
        if ($('b01-hv-rs')) { const rs = Number(ev.rs_4h_pct || 0); $('b01-hv-rs').textContent = `${rs >= 0 ? '+' : ''}${rs.toFixed(2)}%`; $('b01-hv-rs').style.color = rs >= 3.0 ? '#34d399' : (rs <= -3.0 ? '#fb7185' : '#f5c869'); }
        if ($('b01-hv-ema')) { $('b01-hv-ema').textContent = ev.ema50_trend || '--'; $('b01-hv-ema').style.color = ev.ema50_trend === 'BULL' ? '#34d399' : (ev.ema50_trend === 'BEAR' ? '#fb7185' : '#94a3b8'); }
        if ($('b01-hv-don')) { $('b01-hv-don').textContent = ev.donchian_break || 'INSIDE'; $('b01-hv-don').style.color = ev.donchian_break === 'LONG_BO' ? '#34d399' : (ev.donchian_break === 'SHORT_BO' ? '#fb7185' : '#94a3b8'); }
        if ($('b01-hv-vol')) $('b01-hv-vol').textContent = `${Number(ev.vol_ratio || 0).toFixed(2)}×`;
        if ($('b01-hv-taker')) { const ti = Number(ev.taker_imbalance || 0); $('b01-hv-taker').textContent = `${ti >= 0 ? '+' : ''}${ti.toFixed(2)}`; $('b01-hv-taker').style.color = ti >= 0.05 ? '#34d399' : (ti <= -0.05 ? '#fb7185' : '#cbd5e1'); }
        if ($('b01-hv-rr')) $('b01-hv-rr').textContent = `${Number(ev.rr_ratio || 0).toFixed(2)}:1 · ${Number(ev.r_drag_pct || 0).toFixed(1)}%`;
        if ($('b01-hv-verdict')) $('b01-hv-verdict').innerHTML = ev.verdict === 'GO' ? `<span class="b10-pill b10-pill-go">${esc(ev.signal_side)} GO (${(ev.score * 100).toFixed(0)}%)</span>` : `<span class="b10-pill b10-pill-veto">VETO</span>`;
        if ($('b01-hv-veto-sub')) $('b01-hv-veto-sub').textContent = ev.veto_reason || '--';
        if ($('b01-veto-pills') && ev.gates) {
            $('b01-veto-pills').innerHTML = Object.entries(ev.gates).map(([k, g]) => `<span class="b10-pill ${g.pass ? 'b10-pill-go' : 'b10-pill-veto'}" title="${esc(g.detail)}" style="font-size:9px;padding:2px 6px;">${g.pass ? '✓' : '✕'} ${esc(k)}: ${esc(g.detail)}</span>`).join('');
        }
        if ($('b01-veto-detail')) {
            $('b01-veto-detail').textContent = ev.verdict === 'GO' ? `Entry $${fmtNum(ev.entry_price)} | SL $${fmtNum(ev.stop_loss)} | TP $${fmtNum(ev.take_profit)} | Ratchet @ $${fmtNum(ev.ratchet_trigger)} (${ev.leverage}x)` : (ev.veto_reason || '');
            $('b01-veto-detail').style.color = ev.verdict === 'GO' ? '#34d399' : '#fda4af';
        }
    }

    function renderActiveTab() {
        const body = $('b01-tab-body');
        if (!body || !b01State.snapshot) return;
        const st = b01State.snapshot;
        const KT = window.KronosTable;

        if (b01State.activeTab === 'positions' && KT) {
            KT.render(body, {
                rows: st.open_positions || [],
                emptyText: 'No active BOT-01 V2 paper positions. Waiting for Darwin 4h RS Momentum breakout (3.0–6.5% RS + EMA50 + Donchian + Taker Δ).',
                rowTitle: 'Left-click: chart · Right-click: Push Live to AWS',
                onRowClick: (p) => window.selectBot01Symbol(p.symbol),
                onRowContextMenu: (p, ev) => window.bot01OpenContextMenu(ev, p.symbol),
                columns: [
                    { key: 'symbol', label: 'Symbol', mono: true, render: (p) => `<b style="color:#fef3c7;">${esc(p.symbol)}</b>` },
                    { key: 'side', label: 'Side', render: (p) => `<span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage}×</span>` },
                    { key: 'entry_price', label: 'Entry', mono: true, render: (p) => `$${fmtNum(p.entry_price)}` },
                    { key: 'mark_price', label: 'Mark', mono: true, render: (p) => `$${fmtNum(p.mark_price)}` },
                    { key: 'stop_loss', label: 'SL / Trail', mono: true, render: (p) => `<span style="color:${p.ratchet_active ? '#34d399' : '#fb7185'};">$${fmtNum(p.stop_loss)} ${p.ratchet_active ? '🔒' : ''}</span>` },
                    { key: 'take_profit', label: 'TP', mono: true, render: (p) => `<span style="color:#34d399;">$${fmtNum(p.take_profit)}</span>` },
                    { key: 'rs_4h_pct', label: 'RS 4h', mono: true, render: (p) => `${Number(p.rs_4h_pct || 0) >= 0 ? '+' : ''}${Number(p.rs_4h_pct || 0).toFixed(2)}%` },
                    { key: 'r_multiple', label: 'R-Mult', mono: true, render: (p) => `${Number(p.r_multiple || 0).toFixed(2)}R` },
                    { key: 'unrealized_pnl_usd', label: 'Unrealized PnL', mono: true, render: (p) => { const u = Number(p.unrealized_pnl_usd || 0); return `<b style="color:${u > 0 ? '#34d399' : (u < 0 ? '#fb7185' : '#cbd5e1')};">${fmtUsdSigned(u)} (${Number(p.unrealized_ret_pct || 0) >= 0 ? '+' : ''}${Number(p.unrealized_ret_pct || 0).toFixed(2)}%)</b>`; } },
                    { key: 'entry_ts_ms', label: 'Hold / Cap', mono: true, render: (p) => `${fmtDur(p.entry_ts_ms)} / ${p.max_hold_hours || 8}h` },
                ],
            });
            return;
        }

        if (b01State.activeTab === 'trades' && KT) {
            let rows = st.closed_trades || [];
            if (b01State.tradeFilter === 'wins') rows = rows.filter((t) => t.is_win);
            if (b01State.tradeFilter === 'losses') rows = rows.filter((t) => !t.is_win);
            KT.render(body, {
                rows,
                emptyText: 'No closed BOT-01 V2 paper trades recorded yet.',
                filters: [
                    { id: 'all', label: `All (${(st.closed_trades || []).length})` },
                    { id: 'wins', label: `Wins (${st.win_count || 0})` },
                    { id: 'losses', label: `Losses (${st.loss_count || 0})` },
                ],
                activeFilter: b01State.tradeFilter,
                onFilterChange: (f) => { b01State.tradeFilter = f; renderActiveTab(); },
                columns: [
                    { key: 'exit_ts_ms', label: 'Closed (UTC)', mono: true, render: (t) => fmtUtcShort(t.exit_ts_ms) },
                    { key: 'symbol', label: 'Symbol', mono: true, render: (t) => `<b>${esc(t.symbol)}</b>` },
                    { key: 'side', label: 'Side', render: (t) => `<span class="b10-pill ${t.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.side)}</span>` },
                    { key: 'entry_price', label: 'Entry', mono: true, render: (t) => `$${fmtNum(t.entry_price)}` },
                    { key: 'exit_price', label: 'Exit', mono: true, render: (t) => `$${fmtNum(t.exit_price)}` },
                    { key: 'reason', label: 'Reason', mono: true },
                    { key: 'duration', label: 'Held', mono: true, sortValue: (t) => (t.exit_ts_ms || 0) - (t.entry_ts_ms || 0), render: (t) => fmtDur(t.entry_ts_ms, t.exit_ts_ms) },
                    { key: 'friction_usd', label: 'Fees', mono: true, render: (t) => `<span style="color:#94a3b8;">-$${Number(t.friction_usd || 0).toFixed(3)}</span>` },
                    { key: 'net_ret_pct', label: 'Net Ret', mono: true, render: (t) => `<span style="color:${Number(t.net_pnl_usd) > 0 ? '#34d399' : '#fb7185'};">${Number(t.net_ret_pct || 0) >= 0 ? '+' : ''}${Number(t.net_ret_pct || 0).toFixed(2)}%</span>` },
                    { key: 'net_pnl_usd', label: 'Net PnL', mono: true, render: (t) => `<b style="color:${Number(t.net_pnl_usd) > 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(t.net_pnl_usd)}</b>` },
                ],
            });
            return;
        }

        if (b01State.activeTab === 'audit' && KT) {
            KT.render(body, {
                rows: st.watchlist || [],
                emptyText: 'Run a scan to populate the 8-Gate Audit Matrix.',
                rowTitle: 'Left-click: chart · Right-click: Push Live to AWS (TP/SL)',
                onRowClick: (r) => window.selectBot01Symbol(r.symbol),
                onRowContextMenu: (r, ev) => window.bot01OpenContextMenu(ev, r.symbol),
                columns: [
                    { key: 'symbol', label: 'Symbol', mono: true, render: (r) => `<b style="color:#fef3c7;">${esc(r.symbol)}</b>` },
                    { key: 'darwin_cell', label: 'Darwin Cell', mono: true, render: (r) => `<span style="color:${r.darwin_cell === 'CELL_C_TOXIC_CHOP' ? '#fb7185' : '#67e8f9'};">${esc(r.darwin_cell)}</span>` },
                    { key: 'rs_4h_pct', label: 'RS 4h %', mono: true, render: (r) => { const rs = Number(r.rs_4h_pct || 0); return `<b style="color:${rs >= 3 ? '#34d399' : (rs <= -3 ? '#fb7185' : '#e2e8f0')};">${rs >= 0 ? '+' : ''}${rs.toFixed(2)}%</b>`; } },
                    { key: 'ema50_trend', label: 'EMA50', mono: true },
                    { key: 'donchian_break', label: 'Donchian 4h', mono: true },
                    { key: 'vol_ratio', label: 'Vol×', mono: true, render: (r) => `${Number(r.vol_ratio || 0).toFixed(2)}×` },
                    { key: 'taker_imbalance', label: 'Taker Δ', mono: true, render: (r) => `${Number(r.taker_imbalance || 0) >= 0 ? '+' : ''}${Number(r.taker_imbalance || 0).toFixed(2)}` },
                    { key: 'atr14_pct', label: 'ATR14%', mono: true, render: (r) => `${Number(r.atr14_pct || 0).toFixed(2)}%` },
                    { key: 'rr_ratio', label: 'RR / Drag', mono: true, render: (r) => `${Number(r.rr_ratio || 0).toFixed(2)} / ${Number(r.r_drag_pct || 0).toFixed(1)}%` },
                    { key: 'veto_reason', label: 'Verdict / Primary Veto', mono: true, render: (r) => `<span style="color:${r.verdict === 'GO' ? '#34d399' : '#fda4af'};">${r.verdict === 'GO' ? `${esc(r.signal_side)} GO` : esc(r.veto_reason)}</span>` },
                ],
            });
            return;
        }

        // Tab: Knobs & Cooldowns
        const kn = st.knobs || {};
        const cds = Object.entries(st.cooldowns || {});
        body.innerHTML = `<div style="display:grid;grid-template-columns:1.5fr 1fr;gap:14px;padding:12px;">
            <div>
                <div style="font-size:11px;font-weight:700;color:#f5c869;margin-bottom:8px;">BOT-01 V2 STRATEGY KNOBS (60-DAY OOS VALIDATED + BLOW-OFF CAP)</div>
                <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;">
                    <label style="font-size:10px;color:#94a3b8;">Min 4h RS (%)<input id="b01-k-rs" type="number" step="0.1" value="${esc(kn.min_rs_4h_pct ?? '3.0')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Max 4h RS Cap (%)<input id="b01-k-maxrs" type="number" step="0.5" value="${esc(kn.max_rs_4h_pct ?? '6.5')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Min Vol Surge (×)<input id="b01-k-vr" type="number" step="0.05" value="${esc(kn.min_vol_ratio ?? '1.30')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Min Taker Δ<input id="b01-k-ti" type="number" step="0.01" value="${esc(kn.min_taker_imbalance ?? '0.05')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">SL ATR14 Mult<input id="b01-k-sl" type="number" step="0.1" value="${esc(kn.sl_atr_mult ?? '2.00')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">TP ATR14 Mult<input id="b01-k-tp" type="number" step="0.1" value="${esc(kn.tp_atr_mult ?? '4.50')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Max Slots (1–3)<input id="b01-k-slots" type="number" min="1" max="3" value="${esc(kn.max_slots ?? 1)}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                </div>
                <div style="margin-top:10px;"><button type="button" class="b10-btn b10-btn-primary" onclick="window.bot01SaveKnobs()">Save &amp; Re-Scan</button></div>
            </div>
            <div>
                <div style="font-size:11px;font-weight:700;color:#f5c869;margin-bottom:8px;">POST-EXIT COOLDOWNS (15m TP · 30m SL · 60m RATCHET)</div>
                ${cds.length ? cds.map(([sym, info]) => `<div class="b10-mono" style="font-size:11px;padding:4px 0;border-bottom:1px solid rgba(148,163,184,0.12);">${esc(sym)} · ${Math.ceil((info.remaining_sec || 0) / 60)}m rem · ${esc(info.reason)}</div>`).join('') : '<div style="font-size:11px;color:#94a3b8;">All symbols clear (0 active cooldowns).</div>'}
            </div>
        </div>`;
    }

    // -----------------------------------------------------------------
    // Public Lifecycle & Actions
    // -----------------------------------------------------------------
    window.enterBot01Dash = function () {
        b01State.active = true;
        loadLayout();
        bindInteractionsOnce();
        applyLayout();
        fetchState();
        fetchSymbolDetail(b01State.selectedSymbol);
        if (b01State.pollTimer) clearInterval(b01State.pollTimer);
        b01State.pollTimer = setInterval(() => { if (b01State.active && !document.hidden) fetchState(); }, 12000);
    };

    window.leaveBot01Dash = function () {
        b01State.active = false;
        stopWs();
        if (b01State.pollTimer) { clearInterval(b01State.pollTimer); b01State.pollTimer = null; }
    };

    window.selectBot01Symbol = function (sym) {
        if (!sym) return;
        b01State.replayData = null;
        if ($('b01-btn-replay-clr')) $('b01-btn-replay-clr').style.display = 'none';
        b01State.selectedSymbol = String(sym).toUpperCase();
        if (b01State.snapshot) renderWatchlist(b01State.snapshot);
        fetchSymbolDetail(b01State.selectedSymbol);
    };

    window.bot01SetTf = function (tf) {
        b01State.chartTf = ['5m', '15m', '1h'].includes(tf) ? tf : '15m';
        ['5m', '15m', '1h'].forEach((t) => { const b = $(`b01-tf-${t}`); if (b) b.className = t === b01State.chartTf ? 'b10-btn active' : 'b10-btn'; });
        fetchSymbolDetail(b01State.selectedSymbol);
    };

    window.bot01ToggleOpt = function (key) {
        const map = { ema50: ['showEma50', 'b01-tog-ema50'], donchian: ['showDonchian', 'b01-tog-don'], poc: ['showPoc', 'b01-tog-poc'], bracket: ['showBracket', 'b01-tog-bracket'] };
        const entry = map[key];
        if (!entry) return;
        b01State[entry[0]] = !b01State[entry[0]];
        if ($(entry[1])) $(entry[1]).className = b01State[entry[0]] ? 'b10-btn active' : 'b10-btn';
        pushChartData();
    };

    window.bot01ResetZoom = function () {
        if (b01State.mainChart) b01State.mainChart.resetZoom();
        updateZoomBadge();
    };

    window.bot01SetTab = function (tab) {
        b01State.activeTab = tab;
        ['positions', 'trades', 'audit', 'knobs'].forEach((t) => { const el = $(`b01-tab-${t}`); if (el) el.className = t === tab ? 'b10-tab active' : 'b10-tab'; });
        renderActiveTab();
    };

    window.bot01OpenContextMenu = function (ev, sym) {
        if (!window.KronosAwsQuickTrade) return;
        const targetSym = String(sym || b01State.selectedSymbol || 'SOLUSDT').toUpperCase();
        const wlRow = (b01State.snapshot && Array.isArray(b01State.snapshot.watchlist)) ? b01State.snapshot.watchlist.find((r) => r.symbol === targetSym) : null;
        const detEv = (b01State.detail && b01State.detail.symbol === targetSym) ? b01State.detail.evaluation : null;
        const src = detEv || wlRow || { symbol: targetSym, mark_price: b01State.livePrice || 0 };
        window.KronosAwsQuickTrade.openMenu(ev, {
            symbol: targetSym, bot_id: 'BOT-01',
            side: (src.signal_side === 'BUY' || src.signal_side === 'SELL') ? src.signal_side : (src.proposed_side || 'BUY'),
            entry_price: src.entry_price || src.mark_price, mark_price: src.mark_price,
            stop_loss: src.stop_loss, take_profit: src.take_profit, leverage: src.leverage || 3, verdict: src.verdict || '',
            onInspect: (s) => window.selectBot01Symbol(s),
            onPaperOrder: (s) => { b01State.selectedSymbol = s; window.bot01PaperOrder(); },
        });
    };

    window.bot01PushLiveAws = function () {
        if (!window.KronosAwsQuickTrade) return;
        const sym = b01State.selectedSymbol || 'SOLUSDT';
        const wlRow = (b01State.snapshot && Array.isArray(b01State.snapshot.watchlist)) ? b01State.snapshot.watchlist.find((r) => r.symbol === sym) : null;
        const detEv = (b01State.detail && b01State.detail.symbol === sym) ? b01State.detail.evaluation : null;
        const src = detEv || wlRow || { symbol: sym, mark_price: b01State.livePrice || 0 };
        window.KronosAwsQuickTrade.openModal({
            symbol: sym, bot_id: 'BOT-01',
            side: (src.signal_side === 'BUY' || src.signal_side === 'SELL') ? src.signal_side : (src.proposed_side || 'BUY'),
            entry_price: src.entry_price || src.mark_price, mark_price: src.mark_price,
            stop_loss: src.stop_loss, take_profit: src.take_profit, leverage: src.leverage || 3,
        });
    };

    window.bot01RunScan = async function () {
        notify('info', 'Scanning Darwin Arena (15m RS-Momentum)...');
        const data = await (await fetch('/api/bot01/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state); renderWatchlist(data.state); renderActiveTab();
            fetchSymbolDetail(b01State.selectedSymbol);
            notify('success', `Scan complete: ${data.state.go_count} V2 GO signals.`);
        } else notify('error', (data && data.error) || 'Scan failed');
    };

    window.bot01ToggleAuto = async function () {
        const nextVal = !(b01State.snapshot && b01State.snapshot.auto_trade);
        const data = await (await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'auto_trade', enabled: nextVal }) })).json();
        if (data && data.success) { b01State.snapshot = data.state; renderScoreboard(data.state); notify('success', nextVal ? 'Auto-Paper ENABLED.' : 'Auto-Paper PAUSED.'); }
    };

    window.bot01PaperOrder = async function () {
        const sym = b01State.selectedSymbol;
        const data = await (await fetch('/api/bot01/paper-order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: sym }) })).json();
        if (data && data.success) { b01State.snapshot = data.state; renderScoreboard(data.state); renderActiveTab(); fetchSymbolDetail(sym); notify('success', data.message || `Paper order opened on ${sym}`); }
        else notify('warning', (data && (data.error || data.message)) || 'Order rejected');
    };

    window.bot01FlattenAll = async function () {
        const data = await (await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'flatten' }) })).json();
        if (data && data.success) { b01State.snapshot = data.state; renderScoreboard(data.state); renderActiveTab(); fetchSymbolDetail(b01State.selectedSymbol); notify('info', `Flattened ${data.closed_count || 0} paper position(s).`); }
    };

    window.bot01ResetCooldowns = async function () {
        const data = await (await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset_cooldowns' }) })).json();
        if (data && data.success) { b01State.snapshot = data.state; renderActiveTab(); notify('success', 'All BOT-01 V2 cooldowns cleared.'); }
    };

    window.bot01ResetPaper = async function () {
        const data = await (await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset_paper' }) })).json();
        if (data && data.success) { b01State.snapshot = data.state; renderScoreboard(data.state); renderActiveTab(); notify('success', 'Paper ledger reset to $200.00.'); }
    };

    window.bot01SaveKnobs = async function () {
        const knobs = {
            min_rs_4h_pct: $('b01-k-rs') ? $('b01-k-rs').value : '3.0',
            max_rs_4h_pct: $('b01-k-maxrs') ? $('b01-k-maxrs').value : '6.5',
            min_vol_ratio: $('b01-k-vr') ? $('b01-k-vr').value : '1.30',
            min_taker_imbalance: $('b01-k-ti') ? $('b01-k-ti').value : '0.05',
            sl_atr_mult: $('b01-k-sl') ? $('b01-k-sl').value : '2.00',
            tp_atr_mult: $('b01-k-tp') ? $('b01-k-tp').value : '4.50',
            max_slots: $('b01-k-slots') ? $('b01-k-slots').value : '1',
        };
        const data = await (await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'knobs', knobs }) })).json();
        if (data && data.success) { notify('success', 'BOT-01 V2 knobs saved.'); window.bot01RunScan(); }
    };

    window.bot01RunReplay = async function () {
        const inp = $('b01-replay-date');
        const dt = (inp && inp.value.trim()) || new Date(Date.now() - 48 * 3600 * 1000).toISOString().slice(0, 16) + 'Z';
        if (inp && !inp.value.trim()) inp.value = dt;
        notify('info', `Running causal 15m replay on ${b01State.selectedSymbol} @ ${dt}...`);
        const data = await (await fetch('/api/bot01/replay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ symbol: b01State.selectedSymbol, start_date: dt }) })).json();
        if (data && data.success) {
            b01State.replayData = data;
            if ($('b01-btn-replay-clr')) $('b01-btn-replay-clr').style.display = 'inline-block';
            renderHeroAndGates(data); pushChartData();
            notify('success', `Replay loaded (${(data.actual_future_candles || []).length} future 15m bars shown).`);
        } else notify('error', (data && data.error) || 'Replay failed');
    };

    window.bot01ClearReplay = function () {
        b01State.replayData = null;
        if ($('b01-btn-replay-clr')) $('b01-btn-replay-clr').style.display = 'none';
        if (b01State.detail) { renderHeroAndGates(b01State.detail); pushChartData(); }
    };
})();
