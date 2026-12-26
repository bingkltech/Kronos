/* =====================================================================
 * BOT-01 · LIGHTNING V2 Independent Dashboard Controller (#view-bot01)
 * Strategy: Cross-Sectional 4h Relative Strength Momentum Breakout (15m · Darwin Arena)
 *   - Main Interactive Canvas: Real Binance Futures Candles + 15m EMA50 +
 *     4h (16-bar) Donchian Breakout Channel + Prev-Day POC/VA + SL/TP/Ratchet Bracket
 *   - Sub-Chart Canvas: 4h Relative Strength vs. BTC (%) + ±3.0% Thresholds +
 *     Executed Taker Delta Imbalance Histogram (un-spoofable Binance taker_buy_vol)
 *   - Zero-REST-weight live Binance Futures WebSocket kline stream + KronosTvZoom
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
        chartMeta: null,
        rsMeta: null,
        mainView: (window.KronosTvZoom ? window.KronosTvZoom.createState() : { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 }),
        rsView: (window.KronosTvZoom ? window.KronosTvZoom.createState() : { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 }),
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
        if (typeof window.showStatus === 'function') {
            window.showStatus(type, `[BOT-01 V2] ${msg}`);
        } else {
            console.log(`[BOT-01 V2:${type}]`, msg);
        }
    }

    // -----------------------------------------------------------------
    // Layout Persistence & Resizable Splitters
    // -----------------------------------------------------------------
    function loadLayout() {
        try {
            const raw = localStorage.getItem(B01_LAYOUT_KEY);
            if (!raw) return;
            const p = JSON.parse(raw);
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
        redrawCharts();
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

    function bindInteractionsOnce() {
        if (b01State.boundOnce) return;
        b01State.boundOnce = true;

        bindDragHandle($('b01-split-cols'), {
            axis: 'x', min: 220, max: 560, def: B01_DEFAULTS.wlWidth,
            get: () => b01State.layout.wlWidth, set: (v) => { b01State.layout.wlWidth = v; },
        });
        bindDragHandle($('b01-split-main'), {
            axis: 'y', min: 200, max: 680, def: B01_DEFAULTS.mainH,
            get: () => b01State.layout.mainH, set: (v) => { b01State.layout.mainH = v; },
        });
        bindDragHandle($('b01-split-rs'), {
            axis: 'y', min: 100, max: 320, def: B01_DEFAULTS.rsH,
            get: () => b01State.layout.rsH, set: (v) => { b01State.layout.rsH = v; },
        });
        bindDragHandle($('b01-split-table'), {
            axis: 'y', min: 160, max: 720, def: B01_DEFAULTS.tableH,
            get: () => b01State.layout.tableH, set: (v) => { b01State.layout.tableH = v; },
        });

        // Interactive TradingView-style pan & zoom (window.KronosTvZoom.attach)
        // - Drag plot: smooth X + Y pan
        // - Mouse wheel: horizontal zoom anchored to cursor
        // - Wheel on right Y-axis or Shift+Wheel or drag right Y-axis: vertical price zoom
        // - Drag bottom time axis: horizontal zoom | Double-click: reset 1.0x Fit
        const mainCanvas = $('b01-main-canvas');
        const rsCanvas = $('b01-rs-canvas');
        if (window.KronosTvZoom && typeof window.KronosTvZoom.attach === 'function') {
            if (mainCanvas) {
                window.KronosTvZoom.attach(mainCanvas, {
                    state: b01State.mainView,
                    getMeta: () => b01State.chartMeta,
                    isEnabled: () => b01State.active && Boolean(b01State.detail || b01State.replayData),
                    onChange: () => {
                        b01State.rsView.xZoom = b01State.mainView.xZoom;
                        b01State.rsView.xPanSlots = b01State.mainView.xPanSlots;
                        updateZoomBadge();
                        redrawCharts();
                    },
                });
            }
            if (rsCanvas) {
                window.KronosTvZoom.attach(rsCanvas, {
                    state: b01State.rsView,
                    getMeta: () => b01State.rsMeta,
                    isEnabled: () => b01State.active && Boolean(b01State.detail || b01State.replayData),
                    onChange: () => {
                        b01State.mainView.xZoom = b01State.rsView.xZoom;
                        b01State.mainView.xPanSlots = b01State.rsView.xPanSlots;
                        updateZoomBadge();
                        redrawCharts();
                    },
                });
            }
        }

        // Hover crosshair OHLCV + RS + Taker Delta tooltip
        if (mainCanvas) {
            mainCanvas.addEventListener('mousemove', (ev) => {
                const det = b01State.replayData || b01State.detail;
                const m = b01State.chartMeta;
                const tip = $('b01-crosshair-tip');
                if (!det || !m || !tip || !Array.isArray(det.candles) || !det.candles.length) return;
                const rect = mainCanvas.getBoundingClientRect();
                const mx = ev.clientX - rect.left;
                const rightX = m.padL + m.cw;
                const slot = Math.round((m.totalSlots - 1) - (rightX - mx) / m.stepX - (b01State.mainView.xPanSlots || 0));
                if (slot >= 0 && slot < det.candles.length) {
                    const c = det.candles[slot];
                    const ov = det.overlays || {};
                    const ema = ov.ema50 ? ov.ema50[slot] : null;
                    const rs = ov.rs_4h_pct ? ov.rs_4h_pct[slot] : null;
                    const ti = c.taker_imbalance;
                    tip.style.display = 'block';
                    tip.innerHTML = `<span style="color:#f5c869;">${fmtUtcShort(c.time * 1000)}</span> · `
                        + `O:$${fmtNum(c.open)} H:$${fmtNum(c.high)} L:$${fmtNum(c.low)} C:$${fmtNum(c.close)}`
                        + (ema ? ` · <span style="color:#22d3ee;">EMA50:$${fmtNum(ema)}</span>` : '')
                        + (rs !== null && rs !== undefined ? ` · <span style="color:${rs >= 0 ? '#34d399' : '#fb7185'};">RS4h:${rs >= 0 ? '+' : ''}${Number(rs).toFixed(2)}%</span>` : '')
                        + (Number.isFinite(Number(ti)) ? ` · TakerΔ:${Number(ti) >= 0 ? '+' : ''}${Number(ti).toFixed(2)}` : '');
                } else {
                    tip.style.display = 'none';
                }
            });
            mainCanvas.addEventListener('mouseleave', () => {
                const tip = $('b01-crosshair-tip');
                if (tip) tip.style.display = 'none';
            });
        }

        window.addEventListener('resize', () => {
            if (b01State.active) redrawCharts();
        });
    }

    // -----------------------------------------------------------------
    // Live 0-REST Binance Futures WebSocket Kline Stream
    // -----------------------------------------------------------------
    function stopWs() {
        if (b01State.klineWs) {
            try { b01State.klineWs.close(); } catch (_) {}
            b01State.klineWs = null;
        }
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
            ws.onopen = () => {
                if (wsPill) { wsPill.className = 'b10-pill b10-pill-go'; wsPill.textContent = `WS: LIVE ${interval}`; }
            };
            ws.onmessage = (evt) => {
                if (!b01State.active || b01State.klineWsKey !== key || b01State.replayData) return;
                try {
                    const msg = JSON.parse(evt.data);
                    const k = msg && msg.k;
                    if (!k) return;
                    const closeP = Number(k.c);
                    if (!Number.isFinite(closeP) || closeP <= 0) return;
                    b01State.livePrice = closeP;

                    const spotEl = $('b01-hv-spot');
                    if (spotEl) spotEl.textContent = `$${fmtNum(closeP)}`;

                    if (b01State.detail && Array.isArray(b01State.detail.candles) && b01State.detail.candles.length) {
                        const arr = b01State.detail.candles;
                        const barT = Math.floor(Number(k.t) / 1000);
                        const vol = Number(k.v) || 0;
                        const tbv = Number(k.V) || 0;
                        const ti = vol > 0 ? (2 * (tbv / vol) - 1) : 0;
                        const updated = {
                            time: barT,
                            open: Number(k.o),
                            high: Number(k.h),
                            low: Number(k.l),
                            close: closeP,
                            volume: vol,
                            taker_imbalance: Number(ti.toFixed(3)),
                        };
                        if (arr[arr.length - 1].time === barT) {
                            arr[arr.length - 1] = updated;
                            if (b01State.detail.overlays && Array.isArray(b01State.detail.overlays.taker_imbalance)) {
                                b01State.detail.overlays.taker_imbalance[arr.length - 1] = updated.taker_imbalance;
                            }
                        } else if (barT > arr[arr.length - 1].time) {
                            arr.push(updated);
                            if (arr.length > 130) arr.shift();
                        }
                        b01State.detail.live_mark_price = closeP;
                        redrawCharts();
                    }
                } catch (_) {}
            };
            ws.onerror = () => {
                if (wsPill) { wsPill.className = 'b10-pill b10-pill-veto'; wsPill.textContent = 'WS: ERR'; }
            };
            ws.onclose = () => {
                if (b01State.klineWs === ws) {
                    b01State.klineWs = null;
                    b01State.klineWsKey = '';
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
            const resp = await fetch('/api/bot01/state', { cache: 'no-store' });
            const data = await resp.json();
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
        } catch (err) {
            console.warn('[BOT-01] state fetch error:', err);
        }
    }

    async function fetchSymbolDetail(symbol) {
        const sym = String(symbol || b01State.selectedSymbol || 'SOLUSDT').toUpperCase();
        b01State.selectedSymbol = sym;
        if (b01State.detailAbort) {
            try { b01State.detailAbort.abort(); } catch (_) {}
        }
        b01State.detailAbort = new AbortController();
        const chartSymEl = $('b01-chart-sym');
        if (chartSymEl) chartSymEl.textContent = sym;

        try {
            const resp = await fetch(`/api/bot01/symbol/${encodeURIComponent(sym)}?chart_tf=${encodeURIComponent(b01State.chartTf)}`, {
                cache: 'no-store',
                signal: b01State.detailAbort.signal,
            });
            const data = await resp.json();
            if (!data || !data.success || data.symbol !== b01State.selectedSymbol) return;
            b01State.detail = data;
            renderHeroAndGates(b01State.replayData || data);
            redrawCharts();
            if (!b01State.replayData) connectLiveWs(sym, b01State.chartTf);
        } catch (err) {
            if (err && err.name !== 'AbortError') {
                console.warn('[BOT-01] symbol detail error:', err);
            }
        }
    }

    // -----------------------------------------------------------------
    // Render: Command Bar + 6-Card Institutional Scoreboard
    // -----------------------------------------------------------------
    function renderScoreboard(st) {
        if (!st) return;
        const badge = $('b01-status-badge');
        const autoBtn = $('b01-btn-auto');
        if (badge) {
            badge.className = st.auto_trade ? 'b10-pill b10-pill-go' : 'b10-pill b10-pill-wait';
            badge.textContent = st.auto_trade ? 'AUTO-PAPER · ACTIVE' : 'STANDBY · PAPER OFF';
        }
        if (autoBtn) {
            autoBtn.textContent = st.auto_trade ? 'Pause Auto-Paper' : 'Start Auto-Paper';
            autoBtn.className = st.auto_trade ? 'b10-btn b10-btn-danger' : 'b10-btn b10-btn-green';
        }

        const btc = st.btc_tide || {};
        const btcPill = $('b01-btc-pill');
        if (btcPill) {
            const isBull = btc.btc_trend === 'BULL';
            btcPill.className = isBull ? 'b10-pill b10-pill-go' : (btc.btc_trend === 'BEAR' ? 'b10-pill b10-pill-veto' : 'b10-pill b10-pill-wait');
            const r4 = Number.isFinite(Number(btc.btc_ret_4h_pct)) ? `${Number(btc.btc_ret_4h_pct) >= 0 ? '+' : ''}${Number(btc.btc_ret_4h_pct).toFixed(2)}%` : '--';
            btcPill.textContent = `BTC 15m: ${btc.btc_trend || '--'} (${r4})`;
        }

        const eqEl = $('b01-sc-equity');
        const pnlEl = $('b01-sc-pnl');
        if (eqEl) eqEl.textContent = `$${Number(st.paper_equity_usd || 200).toFixed(2)}`;
        if (pnlEl) {
            const p = Number(st.total_pnl_usd || 0);
            const pp = Number(st.total_pnl_pct || 0);
            pnlEl.textContent = `${fmtUsdSigned(p)} (${pp >= 0 ? '+' : ''}${pp.toFixed(2)}%)`;
            pnlEl.style.color = p > 0 ? '#34d399' : (p < 0 ? '#fb7185' : '#94a3b8');
        }

        const wlEl = $('b01-sc-wl');
        const pfEl = $('b01-sc-pf');
        if (wlEl) wlEl.textContent = `${st.win_count || 0}W - ${st.loss_count || 0}L (${Number(st.win_rate_pct || 0).toFixed(1)}%)`;
        if (pfEl) pfEl.textContent = `PF ${Number(st.profit_factor || 0).toFixed(2)}× · Open ${(st.open_positions || []).length}/${(st.knobs && st.knobs.max_slots) || 1}`;

        const tideVal = $('b01-sc-btc');
        const tideSub = $('b01-sc-btc-sub');
        if (tideVal) {
            tideVal.textContent = btc.btc_trend || '--';
            tideVal.style.color = btc.btc_trend === 'BULL' ? '#34d399' : (btc.btc_trend === 'BEAR' ? '#fb7185' : '#94a3b8');
        }
        if (tideSub) {
            tideSub.textContent = btc.btc_price ? `$${fmtNum(btc.btc_price)} vs EMA50 $${fmtNum(btc.btc_ema50)}` : 'Awaiting BTC 15m';
        }

        const dw = st.darwin_summary || {};
        const dwVal = $('b01-sc-darwin');
        const dwSub = $('b01-sc-darwin-sub');
        if (dwVal) dwVal.textContent = `${dw.non_chop || 0} ACTIVE / ${dw.chop_shielded || 0} CHOP`;
        if (dwSub) dwSub.textContent = `Hard Chop Shield · ${dw.total_slots || 0} Arena Slots`;

        const rsVal = $('b01-sc-rs');
        const rsSub = $('b01-sc-rs-sub');
        if (rsVal) rsVal.textContent = `${st.rs_extreme_count || 0} MOVERS`;
        if (rsSub && st.watchlist && st.watchlist.length) {
            const bestRs = [...st.watchlist].sort((a, b) => Math.abs(b.rs_4h_pct) - Math.abs(a.rs_4h_pct))[0];
            rsSub.textContent = `Leader: ${bestRs.symbol} (${bestRs.rs_4h_pct >= 0 ? '+' : ''}${Number(bestRs.rs_4h_pct).toFixed(2)}%)`;
        }

        const goVal = $('b01-sc-go');
        const goSub = $('b01-sc-go-sub');
        if (goVal) {
            goVal.textContent = `${st.go_count || 0} V2 GO`;
            goVal.style.color = (st.go_count || 0) > 0 ? '#34d399' : '#f5c869';
        }
        if (goSub) {
            const top = st.top_signal;
            goSub.textContent = top ? `Top: ${top.symbol} (${top.verdict} · ${(top.score * 100).toFixed(0)}%)` : 'Scanning Darwin Arena...';
        }
    }

    // -----------------------------------------------------------------
    // Render: Darwin RS-Ranked Watchlist
    // -----------------------------------------------------------------
    function renderWatchlist(st) {
        const box = $('b01-watchlist');
        const meta = $('b01-wl-meta');
        if (!box) return;
        const rows = (st && st.watchlist) || [];
        if (meta) meta.textContent = `${rows.length} Darwin sym`;
        if (!rows.length) {
            box.innerHTML = '<div class="b10-empty">Click "Run Scan" to load Darwin RS-Ranked Watchlist.</div>';
            return;
        }
        box.innerHTML = rows.map((r) => {
            const activeCls = r.symbol === b01State.selectedSymbol ? ' active' : '';
            const rs = Number(r.rs_4h_pct || 0);
            const rsColor = rs >= 3.0 ? '#34d399' : (rs <= -3.0 ? '#fb7185' : '#cbd5e1');
            const pillCls = r.verdict === 'GO' ? 'b10-pill-go' : (r.in_cooldown ? 'b10-pill-wait' : 'b10-pill-veto');
            const pillTxt = r.verdict === 'GO' ? `${r.signal_side} GO` : (r.in_cooldown ? 'CD' : 'WAIT');
            const cellShort = String(r.darwin_cell || '').replace('CELL_', '').replace('_TOXIC_', ' ');
            return `<div class="b10-wl-row${activeCls}" onclick="window.selectBot01Symbol('${esc(r.symbol)}')">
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

    // -----------------------------------------------------------------
    // Render: 8-Box Hero Strip + 8-Gate Veto Pills
    // -----------------------------------------------------------------
    function renderHeroAndGates(det) {
        if (!det || !det.evaluation) return;
        const ev = det.evaluation;
        const chartSymEl = $('b01-chart-sym');
        if (chartSymEl) chartSymEl.textContent = det.symbol + (det.is_replay ? ' [REPLAY]' : '');

        if ($('b01-hv-spot')) $('b01-hv-spot').textContent = `$${fmtNum(det.live_mark_price || ev.mark_price)}`;
        const rsEl = $('b01-hv-rs');
        if (rsEl) {
            const rs = Number(ev.rs_4h_pct || 0);
            rsEl.textContent = `${rs >= 0 ? '+' : ''}${rs.toFixed(2)}%`;
            rsEl.style.color = rs >= 3.0 ? '#34d399' : (rs <= -3.0 ? '#fb7185' : '#f5c869');
        }
        const emaEl = $('b01-hv-ema');
        if (emaEl) {
            emaEl.textContent = ev.ema50_trend || '--';
            emaEl.style.color = ev.ema50_trend === 'BULL' ? '#34d399' : (ev.ema50_trend === 'BEAR' ? '#fb7185' : '#94a3b8');
        }
        const donEl = $('b01-hv-don');
        if (donEl) {
            donEl.textContent = ev.donchian_break || 'INSIDE';
            donEl.style.color = ev.donchian_break === 'LONG_BO' ? '#34d399' : (ev.donchian_break === 'SHORT_BO' ? '#fb7185' : '#94a3b8');
        }
        if ($('b01-hv-vol')) $('b01-hv-vol').textContent = `${Number(ev.vol_ratio || 0).toFixed(2)}×`;
        const tiEl = $('b01-hv-taker');
        if (tiEl) {
            const ti = Number(ev.taker_imbalance || 0);
            tiEl.textContent = `${ti >= 0 ? '+' : ''}${ti.toFixed(2)}`;
            tiEl.style.color = ti >= 0.05 ? '#34d399' : (ti <= -0.05 ? '#fb7185' : '#cbd5e1');
        }
        if ($('b01-hv-rr')) {
            $('b01-hv-rr').textContent = `${Number(ev.rr_ratio || 0).toFixed(2)}:1 · ${Number(ev.r_drag_pct || 0).toFixed(1)}%`;
        }
        const vEl = $('b01-hv-verdict');
        const vSub = $('b01-hv-veto-sub');
        if (vEl) {
            vEl.innerHTML = ev.verdict === 'GO'
                ? `<span class="b10-pill b10-pill-go">${esc(ev.signal_side)} GO (${(ev.score * 100).toFixed(0)}%)</span>`
                : `<span class="b10-pill b10-pill-veto">VETO</span>`;
        }
        if (vSub) vSub.textContent = ev.veto_reason || '--';

        const pillsEl = $('b01-veto-pills');
        const detEl = $('b01-veto-detail');
        if (pillsEl && ev.gates) {
            pillsEl.innerHTML = Object.entries(ev.gates).map(([k, g]) => {
                const cls = g.pass ? 'b10-pill-go' : 'b10-pill-veto';
                const icon = g.pass ? '✓' : '✕';
                return `<span class="b10-pill ${cls}" title="${esc(g.detail)}" style="font-size:9px;padding:2px 6px;">${icon} ${esc(k)}: ${esc(g.detail)}</span>`;
            }).join('');
        }
        if (detEl) {
            detEl.textContent = ev.verdict === 'GO'
                ? `Entry $${fmtNum(ev.entry_price)} | SL $${fmtNum(ev.stop_loss)} | TP $${fmtNum(ev.take_profit)} | Ratchet @ $${fmtNum(ev.ratchet_trigger)} (${ev.leverage}x)`
                : (ev.veto_reason || '');
            detEl.style.color = ev.verdict === 'GO' ? '#34d399' : '#fda4af';
        }
    }

    // -----------------------------------------------------------------
    // Canvas Drawing — Main Chart (BOT-08/09 Ergonomics, BOT-01 Overlays)
    // -----------------------------------------------------------------
    function redrawCharts() {
        const det = b01State.replayData || b01State.detail;
        if (!det) return;
        drawMainChart(det);
        drawRsSubChart(det);
    }

    function prepCanvas(canvas, cssH) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(300, canvas.parentElement ? canvas.parentElement.clientWidth - 20 : 760);
        const h = Math.max(96, Math.round(cssH));
        canvas.style.width = `${w}px`;
        canvas.style.height = `${h}px`;
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = '#060a14';
        ctx.fillRect(0, 0, w, h);
        return { ctx, w, h };
    }

    function drawMainChart(det) {
        const canvas = $('b01-main-canvas');
        if (!canvas) return;
        const { ctx, w, h } = prepCanvas(canvas, b01State.layout.mainH);
        const candles = Array.isArray(det.candles) ? det.candles : [];
        if (!candles.length) {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '12px monospace';
            ctx.fillText('No live candlestick data loaded yet.', 20, h / 2);
            return;
        }

        const ov = det.overlays || {};
        const ema50 = Array.isArray(ov.ema50) ? ov.ema50 : [];
        const donHi = Array.isArray(ov.donchian_high_16) ? ov.donchian_high_16 : [];
        const donLo = Array.isArray(ov.donchian_low_16) ? ov.donchian_low_16 : [];
        const futureActual = Array.isArray(det.actual_future_candles) ? det.actual_future_candles : [];
        const ev = det.evaluation || {};
        const pos = det.active_position || null;

        const maxIdx = candles.length + (futureActual.length ? futureActual.length + 2 : 10);

        // Compute active or preview bracket prices
        const brSide = pos ? pos.side : (ev.signal_side !== 'WAIT' ? ev.signal_side : ev.proposed_side);
        const entryPx = pos ? Number(pos.entry_price) : (Number(ev.entry_price) || null);
        const slPx = pos ? Number(pos.stop_loss) : (Number(ev.stop_loss) || null);
        const tpPx = pos ? Number(pos.take_profit) : (Number(ev.take_profit) || null);
        const ratchetPx = (!pos && Number(ev.ratchet_trigger)) ? Number(ev.ratchet_trigger) : null;
        const vp = (b01State.showPoc && det.volume_profile) ? det.volume_profile : null;

        let minP = Infinity, maxP = -Infinity;
        candles.forEach((c) => { minP = Math.min(minP, c.low); maxP = Math.max(maxP, c.high); });
        futureActual.forEach((c) => { minP = Math.min(minP, c.low); maxP = Math.max(maxP, c.high); });
        if (b01State.showEma50) ema50.forEach((v) => { if (Number.isFinite(v)) { minP = Math.min(minP, v); maxP = Math.max(maxP, v); } });
        if (b01State.showDonchian) {
            donHi.forEach((v) => { if (Number.isFinite(v)) maxP = Math.max(maxP, v); });
            donLo.forEach((v) => { if (Number.isFinite(v)) minP = Math.min(minP, v); });
        }
        if (b01State.showBracket && (pos || ev.verdict === 'GO') && slPx && tpPx) {
            minP = Math.min(minP, slPx, tpPx);
            maxP = Math.max(maxP, slPx, tpPx);
        }
        if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) return;
        const padP = (maxP - minP) * 0.08;
        minP -= padP; maxP += padP;

        const padL = 10, padR = 80, padT = 16, padB = 22;
        const cw = w - padL - padR, ch = h - padT - padB;
        const mv = b01State.mainView || { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        const xZoom = Math.max(0.35, Math.min(8.0, mv.xZoom || 1));
        const yZoom = Math.max(0.2, Math.min(12.0, mv.yZoom || 1));
        const stepX = (cw / Math.max(1, maxIdx - 1)) * xZoom;
        const rightX = padL + cw;
        const xOf = (i) => rightX - ((maxIdx - 1 - i - (mv.xPanSlots || 0)) * stepX);
        const midP = (minP + maxP) * 0.5;
        const zSpan = (maxP - minP) / yZoom;
        const yOff = (mv.yPanFrac || 0) * zSpan;
        minP = midP - zSpan * 0.5 + yOff;
        maxP = midP + zSpan * 0.5 + yOff;
        const yOf = (p) => padT + (1 - (p - minP) / (maxP - minP)) * ch;

        b01State.chartMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots: maxIdx };

        // Horizontal Price Grid
        ctx.strokeStyle = 'rgba(148,163,184,0.11)';
        ctx.fillStyle = '#94a3b8';
        ctx.font = '10px monospace';
        for (let g = 0; g <= 5; g++) {
            const p = minP + (g / 5) * (maxP - minP);
            const y = yOf(p);
            ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
            ctx.fillText(`$${fmtNum(p)}`, w - padR + 5, y + 3);
        }

        ctx.save();
        ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

        // 1. 4h (16-bar) Donchian Breakout Channel Shaded Band & Bounds
        if (b01State.showDonchian && donHi.length === candles.length) {
            ctx.fillStyle = 'rgba(245, 200, 105, 0.06)';
            ctx.beginPath();
            let started = false;
            for (let i = 0; i < candles.length; i++) {
                if (donHi[i] !== null) {
                    if (!started) { ctx.moveTo(xOf(i), yOf(donHi[i])); started = true; }
                    else ctx.lineTo(xOf(i), yOf(donHi[i]));
                }
            }
            for (let i = candles.length - 1; i >= 0; i--) {
                if (donLo[i] !== null) ctx.lineTo(xOf(i), yOf(donLo[i]));
            }
            if (started) { ctx.closePath(); ctx.fill(); }

            ctx.strokeStyle = 'rgba(245, 200, 105, 0.70)';
            ctx.lineWidth = 1.2;
            ctx.setLineDash([4, 3]);
            [donHi, donLo].forEach((arr) => {
                ctx.beginPath();
                let st = false;
                for (let i = 0; i < arr.length; i++) {
                    if (arr[i] !== null) {
                        if (!st) { ctx.moveTo(xOf(i), yOf(arr[i])); st = true; }
                        else ctx.lineTo(xOf(i), yOf(arr[i]));
                    }
                }
                ctx.stroke();
            });
            ctx.setLineDash([]);
        }

        // 2. Previous-Day Volume Profile (pPOC / pVAH / pVAL)
        if (vp && vp.poc) {
            const drawVpLine = (price, color, dash, lbl) => {
                const y = yOf(price);
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.1;
                ctx.setLineDash(dash);
                ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
                ctx.setLineDash([]);
                ctx.fillStyle = color;
                ctx.font = '9px monospace';
                ctx.fillText(lbl, padL + 6, y - 3);
            };
            drawVpLine(vp.poc, 'rgba(251, 191, 36, 0.85)', [6, 3], `pPOC $${fmtNum(vp.poc)}`);
            if (vp.vah) drawVpLine(vp.vah, 'rgba(148, 163, 184, 0.45)', [2, 4], `pVAH`);
            if (vp.val) drawVpLine(vp.val, 'rgba(148, 163, 184, 0.45)', [2, 4], `pVAL`);
        }

        // 3. Shaded SL / TP / +1.20R Ratchet Bracket (Active Position OR Preview)
        if (b01State.showBracket && entryPx && slPx && tpPx) {
            const bx0 = xOf(candles.length - 1);
            const bx1 = w - padR;
            const yE = yOf(entryPx), yTP = yOf(tpPx), ySL = yOf(slPx);
            const alphaFill = (pos || ev.verdict === 'GO') ? 0.14 : 0.06;

            ctx.fillStyle = `rgba(52, 211, 153, ${alphaFill})`;
            ctx.fillRect(bx0, Math.min(yE, yTP), Math.max(12, bx1 - bx0), Math.abs(yTP - yE));

            ctx.fillStyle = `rgba(251, 113, 133, ${alphaFill})`;
            ctx.fillRect(bx0, Math.min(yE, ySL), Math.max(12, bx1 - bx0), Math.abs(ySL - yE));

            const drawLvl = (y, col, dash, txt) => {
                ctx.strokeStyle = col; ctx.lineWidth = 1.3; ctx.setLineDash(dash);
                ctx.beginPath(); ctx.moveTo(bx0, y); ctx.lineTo(bx1, y); ctx.stroke();
                ctx.setLineDash([]);
                ctx.fillStyle = col; ctx.font = '10px monospace';
                ctx.fillText(txt, bx0 + 4, y - 3);
            };
            drawLvl(yTP, '#34d399', [], `TP $${fmtNum(tpPx)}`);
            drawLvl(ySL, '#fb7185', [], `${pos && pos.ratchet_active ? 'TRAIL SL' : 'SL'} $${fmtNum(slPx)}`);
            drawLvl(yE, '#e2e8f0', [3, 3], `${brSide || 'ENTRY'} $${fmtNum(entryPx)}`);
            if (ratchetPx) {
                drawLvl(yOf(ratchetPx), '#f5c869', [4, 4], `+1.2R Ratchet $${fmtNum(ratchetPx)}`);
            }
        }

        // 4. Real Candlesticks
        const barW = Math.max(1.8, Math.min(14, stepX * 0.66));
        candles.forEach((c, i) => {
            const x = xOf(i);
            const bull = c.close >= c.open;
            const col = bull ? '#34d399' : '#fb7185';
            ctx.strokeStyle = col;
            ctx.fillStyle = col;
            ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low)); ctx.stroke();
            const top = yOf(Math.max(c.open, c.close)), bot = yOf(Math.min(c.open, c.close));
            ctx.fillRect(x - barW / 2, top, barW, Math.max(1.5, bot - top));
        });

        // 5. Causal Replay Future Actual Candles (Right of Anchor Split Line)
        if (futureActual.length) {
            const splitX = xOf(candles.length - 0.5);
            ctx.strokeStyle = 'rgba(245, 200, 105, 0.75)';
            ctx.lineWidth = 1.4;
            ctx.setLineDash([4, 3]);
            ctx.beginPath(); ctx.moveTo(splitX, padT); ctx.lineTo(splitX, padT + ch); ctx.stroke();
            ctx.setLineDash([]);
            futureActual.forEach((c, j) => {
                const x = xOf(candles.length + j);
                const bull = c.close >= c.open;
                ctx.strokeStyle = bull ? 'rgba(56, 189, 248, 0.85)' : 'rgba(192, 132, 252, 0.85)';
                ctx.fillStyle = bull ? 'rgba(56, 189, 248, 0.45)' : 'rgba(192, 132, 252, 0.45)';
                ctx.beginPath(); ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low)); ctx.stroke();
                const top = yOf(Math.max(c.open, c.close)), bot = yOf(Math.min(c.open, c.close));
                ctx.fillRect(x - barW / 2, top, barW, Math.max(1.5, bot - top));
            });
        }

        // 6. 15m EMA50 Trend Anchor Line
        if (b01State.showEma50 && ema50.length === candles.length) {
            ctx.strokeStyle = '#22d3ee';
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            ema50.forEach((v, i) => {
                const x = xOf(i), y = yOf(v);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            ctx.stroke();
        }

        // 7. Live Mark Price Dotted Line + Right-Axis Pill
        const liveMark = Number(det.live_mark_price || candles[candles.length - 1].close);
        if (Number.isFinite(liveMark)) {
            const yL = yOf(liveMark);
            ctx.strokeStyle = 'rgba(245, 200, 105, 0.65)';
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 3]);
            ctx.beginPath(); ctx.moveTo(padL, yL); ctx.lineTo(w - padR, yL); ctx.stroke();
            ctx.setLineDash([]);
            ctx.restore();

            ctx.fillStyle = '#f5c869';
            ctx.fillRect(w - padR + 2, yL - 8, padR - 4, 16);
            ctx.fillStyle = '#090d16';
            ctx.font = 'bold 10px monospace';
            ctx.fillText(`$${fmtNum(liveMark)}`, w - padR + 5, yL + 3);
        } else {
            ctx.restore();
        }

        // Bottom UTC Timestamps
        ctx.fillStyle = '#64748b';
        ctx.font = '9px monospace';
        const stepLbl = Math.max(8, Math.floor(candles.length / 6));
        for (let i = 0; i < candles.length; i += stepLbl) {
            const x = xOf(i);
            if (x > padL + 10 && x < w - padR - 40) {
                ctx.fillText(fmtUtcShort(candles[i].time * 1000).slice(5), x - 22, h - 6);
            }
        }
    }

    // -----------------------------------------------------------------
    // Sub-Chart: 4h Relative Strength vs. BTC (%) + Executed Taker Delta
    // -----------------------------------------------------------------
    function drawRsSubChart(det) {
        const canvas = $('b01-rs-canvas');
        if (!canvas) return;
        const { ctx, w, h } = prepCanvas(canvas, b01State.layout.rsH);
        const ov = det.overlays || {};
        const rsArr = Array.isArray(ov.rs_4h_pct) ? ov.rs_4h_pct : [];
        const tiArr = Array.isArray(ov.taker_imbalance) ? ov.taker_imbalance : [];
        const thresh = Number(ov.rs_threshold_pct || 3.0);
        const futureActual = Array.isArray(det.actual_future_candles) ? det.actual_future_candles : [];
        const n = rsArr.length;
        if (!n) return;

        const maxIdx = n + (futureActual.length ? futureActual.length + 2 : 10);
        const padL = 10, padR = 80, padT = 12, padB = 14;
        const cw = w - padL - padR, ch = h - padT - padB;

        const rv = b01State.rsView || { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        const xZoom = Math.max(0.35, Math.min(8.0, rv.xZoom || 1));
        const stepX = (cw / Math.max(1, maxIdx - 1)) * xZoom;
        const rightX = padL + cw;
        const xOf = (i) => rightX - ((maxIdx - 1 - i - (rv.xPanSlots || 0)) * stepX);

        let maxAbs = Math.max(thresh * 1.45, 4.5);
        rsArr.forEach((v) => { if (v !== null && Number.isFinite(v)) maxAbs = Math.max(maxAbs, Math.abs(v) * 1.15); });
        const yZoom = Math.max(0.2, Math.min(12.0, rv.yZoom || 1.0));
        const ySpan = (2 * maxAbs) / yZoom;
        const yOff = (rv.yPanFrac || 0) * ySpan;
        const minV = -ySpan * 0.5 + yOff;
        const maxV = ySpan * 0.5 + yOff;
        const yOf = (val) => padT + (1 - (val - minV) / (maxV - minV)) * ch;
        const yZero = yOf(0);
        b01State.rsMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots: maxIdx };

        // Zero + ±3.0% Threshold Bands
        ctx.strokeStyle = 'rgba(148,163,184,0.22)';
        ctx.beginPath(); ctx.moveTo(padL, yZero); ctx.lineTo(w - padR, yZero); ctx.stroke();

        const drawThresh = (v, col, lbl) => {
            const y = yOf(v);
            ctx.strokeStyle = col; ctx.lineWidth = 1.1; ctx.setLineDash([4, 3]);
            ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
            ctx.setLineDash([]);
            ctx.fillStyle = col; ctx.font = '9px monospace';
            ctx.fillText(lbl, w - padR + 5, y + 3);
        };
        drawThresh(thresh, 'rgba(52, 211, 153, 0.80)', `+${thresh.toFixed(1)}% RS`);
        drawThresh(-thresh, 'rgba(251, 113, 133, 0.80)', `-${thresh.toFixed(1)}% RS`);
        ctx.fillStyle = '#64748b'; ctx.font = '9px monospace';
        ctx.fillText('0.0%', w - padR + 5, yZero + 3);

        ctx.save();
        ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

        // 1. Executed Taker Delta Imbalance Histogram (scaled to 55% of half-height)
        const barW = Math.max(1.5, Math.min(10, stepX * 0.55));
        tiArr.forEach((ti, i) => {
            if (!Number.isFinite(ti)) return;
            const x = xOf(i);
            const scaled = ti * maxAbs * 0.55;
            const y = yOf(scaled);
            ctx.fillStyle = ti >= 0 ? 'rgba(52, 211, 153, 0.32)' : 'rgba(251, 113, 133, 0.32)';
            ctx.fillRect(x - barW / 2, Math.min(y, yZero), barW, Math.max(1, Math.abs(y - yZero)));
        });

        // 2. 4h Relative Strength vs. BTC (%) Line
        ctx.strokeStyle = '#f5c869';
        ctx.lineWidth = 2.0;
        ctx.beginPath();
        let started = false;
        rsArr.forEach((v, i) => {
            if (v === null || !Number.isFinite(v)) return;
            const x = xOf(i), y = yOf(v);
            if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        });
        ctx.stroke();

        // Latest RS dot
        for (let i = n - 1; i >= 0; i--) {
            if (rsArr[i] !== null && Number.isFinite(rsArr[i])) {
                const lx = xOf(i), ly = yOf(rsArr[i]);
                ctx.fillStyle = rsArr[i] >= thresh ? '#34d399' : (rsArr[i] <= -thresh ? '#fb7185' : '#f5c869');
                ctx.beginPath(); ctx.arc(lx, ly, 3.5, 0, Math.PI * 2); ctx.fill();
                break;
            }
        }
        ctx.restore();
    }

    // -----------------------------------------------------------------
    // Render: Bottom Tabs (Positions / Trades / Gate Matrix / Knobs)
    // -----------------------------------------------------------------
    function renderActiveTab() {
        const body = $('b01-tab-body');
        if (!body || !b01State.snapshot) return;
        const st = b01State.snapshot;

        if (b01State.activeTab === 'positions') {
            const posList = st.open_positions || [];
            if (!posList.length) {
                body.innerHTML = '<div class="b10-empty">No active BOT-01 V2 paper positions. Waiting for a Darwin 4h RS Momentum breakout (|RS| ≥ 3.0% + EMA50 + Donchian + Taker Δ).</div>';
                return;
            }
            body.innerHTML = `<table class="b10-table">
                <thead><tr>
                    <th>Symbol</th><th>Side</th><th>Entry</th><th>Mark</th><th>SL / Trail</th><th>TP</th><th>RS 4h</th><th>R-Mult</th><th>Unrealized PnL</th><th>Hold / Cap</th>
                </tr></thead>
                <tbody>${posList.map((p) => {
                    const u = Number(p.unrealized_pnl_usd || 0);
                    const col = u > 0 ? '#34d399' : (u < 0 ? '#fb7185' : '#cbd5e1');
                    return `<tr onclick="window.selectBot01Symbol('${esc(p.symbol)}')" style="cursor:pointer;">
                        <td class="b10-mono" style="font-weight:700;color:#fef3c7;">${esc(p.symbol)}</td>
                        <td><span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage}×</span></td>
                        <td class="b10-mono">$${fmtNum(p.entry_price)}</td>
                        <td class="b10-mono">$${fmtNum(p.mark_price)}</td>
                        <td class="b10-mono" style="color:${p.ratchet_active ? '#34d399' : '#fb7185'};">$${fmtNum(p.stop_loss)} ${p.ratchet_active ? '🔒' : ''}</td>
                        <td class="b10-mono" style="color:#34d399;">$${fmtNum(p.take_profit)}</td>
                        <td class="b10-mono">${Number(p.rs_4h_pct || 0) >= 0 ? '+' : ''}${Number(p.rs_4h_pct || 0).toFixed(2)}%</td>
                        <td class="b10-mono" style="color:${col};">${Number(p.r_multiple || 0).toFixed(2)}R</td>
                        <td class="b10-mono" style="color:${col};font-weight:700;">${fmtUsdSigned(u)} (${Number(p.unrealized_ret_pct || 0) >= 0 ? '+' : ''}${Number(p.unrealized_ret_pct || 0).toFixed(2)}%)</td>
                        <td class="b10-mono">${fmtDur(p.entry_ts_ms)} / ${p.max_hold_hours || 8}h</td>
                    </tr>`;
                }).join('')}</tbody></table>`;
            return;
        }

        if (b01State.activeTab === 'trades') {
            let rows = st.closed_trades || [];
            if (b01State.tradeFilter === 'wins') rows = rows.filter((t) => t.is_win);
            if (b01State.tradeFilter === 'losses') rows = rows.filter((t) => !t.is_win);
            const filterBar = `<div style="display:flex;gap:6px;padding:6px 10px;border-bottom:1px solid rgba(148,163,184,0.14);">
                <button type="button" class="b10-btn ${b01State.tradeFilter === 'all' ? 'active' : ''}" onclick="window.bot01SetTradeFilter('all')">All (${(st.closed_trades || []).length})</button>
                <button type="button" class="b10-btn ${b01State.tradeFilter === 'wins' ? 'active' : ''}" onclick="window.bot01SetTradeFilter('wins')">Wins (${st.win_count || 0})</button>
                <button type="button" class="b10-btn ${b01State.tradeFilter === 'losses' ? 'active' : ''}" onclick="window.bot01SetTradeFilter('losses')">Losses (${st.loss_count || 0})</button>
            </div>`;
            if (!rows.length) {
                body.innerHTML = filterBar + '<div class="b10-empty">No closed BOT-01 V2 paper trades recorded yet.</div>';
                return;
            }
            body.innerHTML = filterBar + `<table class="b10-table">
                <thead><tr><th>Closed (UTC)</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Exit</th><th>Reason</th><th>Held</th><th>Fees</th><th>Net Return</th><th>Net PnL</th></tr></thead>
                <tbody>${rows.map((t) => {
                    const p = Number(t.net_pnl_usd || 0);
                    const col = p > 0 ? '#34d399' : '#fb7185';
                    return `<tr>
                        <td class="b10-mono">${fmtUtcShort(t.exit_ts_ms)}</td>
                        <td class="b10-mono" style="font-weight:700;">${esc(t.symbol)}</td>
                        <td><span class="b10-pill ${t.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.side)}</span></td>
                        <td class="b10-mono">$${fmtNum(t.entry_price)}</td>
                        <td class="b10-mono">$${fmtNum(t.exit_price)}</td>
                        <td class="b10-mono">${esc(t.reason)}</td>
                        <td class="b10-mono">${fmtDur(t.entry_ts_ms, t.exit_ts_ms)}</td>
                        <td class="b10-mono" style="color:#94a3b8;">-$${Number(t.friction_usd || 0).toFixed(3)}</td>
                        <td class="b10-mono" style="color:${col};">${Number(t.net_ret_pct || 0) >= 0 ? '+' : ''}${Number(t.net_ret_pct || 0).toFixed(2)}%</td>
                        <td class="b10-mono" style="color:${col};font-weight:700;">${fmtUsdSigned(p)}</td>
                    </tr>`;
                }).join('')}</tbody></table>`;
            return;
        }

        if (b01State.activeTab === 'audit') {
            const rows = st.watchlist || [];
            if (!rows.length) {
                body.innerHTML = '<div class="b10-empty">Run a scan to populate the 8-Gate Audit Matrix.</div>';
                return;
            }
            body.innerHTML = `<table class="b10-table">
                <thead><tr><th>Symbol</th><th>Darwin Cell</th><th>RS 4h %</th><th>EMA50</th><th>Donchian 4h</th><th>Vol×</th><th>Taker Δ</th><th>ATR14%</th><th>RR / Drag</th><th>Verdict / Primary Veto</th></tr></thead>
                <tbody>${rows.map((r) => {
                    const rs = Number(r.rs_4h_pct || 0);
                    return `<tr onclick="window.selectBot01Symbol('${esc(r.symbol)}')" style="cursor:pointer;">
                        <td class="b10-mono" style="font-weight:700;color:#fef3c7;">${esc(r.symbol)}</td>
                        <td class="b10-mono" style="color:${r.darwin_cell === 'CELL_C_TOXIC_CHOP' ? '#fb7185' : '#67e8f9'};">${esc(r.darwin_cell)}</td>
                        <td class="b10-mono" style="color:${rs >= 3 ? '#34d399' : (rs <= -3 ? '#fb7185' : '#e2e8f0')};font-weight:700;">${rs >= 0 ? '+' : ''}${rs.toFixed(2)}%</td>
                        <td class="b10-mono">${esc(r.ema50_trend)}</td>
                        <td class="b10-mono">${esc(r.donchian_break)}</td>
                        <td class="b10-mono">${Number(r.vol_ratio || 0).toFixed(2)}×</td>
                        <td class="b10-mono">${Number(r.taker_imbalance || 0) >= 0 ? '+' : ''}${Number(r.taker_imbalance || 0).toFixed(2)}</td>
                        <td class="b10-mono">${Number(r.atr14_pct || 0).toFixed(2)}%</td>
                        <td class="b10-mono">${Number(r.rr_ratio || 0).toFixed(2)} / ${Number(r.r_drag_pct || 0).toFixed(1)}%</td>
                        <td class="b10-mono" style="color:${r.verdict === 'GO' ? '#34d399' : '#fda4af'};">${r.verdict === 'GO' ? `${esc(r.signal_side)} GO` : esc(r.veto_reason)}</td>
                    </tr>`;
                }).join('')}</tbody></table>`;
            return;
        }

        // Tab: Knobs & Cooldowns
        const kn = st.knobs || {};
        const cds = Object.entries(st.cooldowns || {});
        body.innerHTML = `<div style="display:grid;grid-template-columns:1.4fr 1fr;gap:14px;padding:12px;">
            <div>
                <div style="font-size:11px;font-weight:700;color:#f5c869;margin-bottom:8px;">BOT-01 V2 STRATEGY KNOBS (60-DAY OOS VALIDATED DEFAULTS)</div>
                <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;">
                    <label style="font-size:10px;color:#94a3b8;">Min 4h RS vs BTC (%)<input id="b01-k-rs" type="number" step="0.1" value="${esc(kn.min_rs_4h_pct ?? '3.0')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Min Volume Surge (×)<input id="b01-k-vr" type="number" step="0.05" value="${esc(kn.min_vol_ratio ?? '1.30')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Min Taker Delta<input id="b01-k-ti" type="number" step="0.01" value="${esc(kn.min_taker_imbalance ?? '0.05')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">SL ATR14 Mult<input id="b01-k-sl" type="number" step="0.1" value="${esc(kn.sl_atr_mult ?? '2.00')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">TP ATR14 Mult<input id="b01-k-tp" type="number" step="0.1" value="${esc(kn.tp_atr_mult ?? '4.50')}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                    <label style="font-size:10px;color:#94a3b8;">Max Slots (1–3)<input id="b01-k-slots" type="number" min="1" max="3" value="${esc(kn.max_slots ?? 1)}" style="width:100%;margin-top:3px;background:#070b14;border:1px solid rgba(245,200,105,0.35);border-radius:5px;color:#f8fafc;padding:4px 6px;font-family:monospace;"></label>
                </div>
                <div style="margin-top:10px;">
                    <button type="button" class="b10-btn b10-btn-primary" onclick="window.bot01SaveKnobs()">Save &amp; Re-Scan</button>
                </div>
            </div>
            <div>
                <div style="font-size:11px;font-weight:700;color:#f5c869;margin-bottom:8px;">ACTIVE POST-EXIT COOLDOWNS (15m TP / 30m SL)</div>
                ${cds.length ? cds.map(([sym, info]) => `<div class="b10-mono" style="font-size:11px;padding:4px 0;border-bottom:1px solid rgba(148,163,184,0.12);">${esc(sym)} · ${Math.ceil((info.remaining_sec || 0) / 60)}m rem · ${esc(info.reason)}</div>`).join('') : '<div style="font-size:11px;color:#94a3b8;">All symbols clear (0 active cooldowns).</div>'}
            </div>
        </div>`;
    }

    // -----------------------------------------------------------------
    // Public Actions & Lifecycle Hooks
    // -----------------------------------------------------------------
    window.enterBot01Dash = function () {
        b01State.active = true;
        loadLayout();
        bindInteractionsOnce();
        applyLayout();
        fetchState();
        fetchSymbolDetail(b01State.selectedSymbol);
        if (b01State.pollTimer) clearInterval(b01State.pollTimer);
        b01State.pollTimer = setInterval(() => {
            if (b01State.active && !document.hidden) fetchState();
        }, 12000);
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
        ['5m', '15m', '1h'].forEach((t) => {
            const b = $(`b01-tf-${t}`);
            if (b) b.className = t === b01State.chartTf ? 'b10-btn active' : 'b10-btn';
        });
        fetchSymbolDetail(b01State.selectedSymbol);
    };

    window.bot01ToggleOpt = function (key) {
        const map = { ema50: ['showEma50', 'b01-tog-ema50'], donchian: ['showDonchian', 'b01-tog-don'], poc: ['showPoc', 'b01-tog-poc'], bracket: ['showBracket', 'b01-tog-bracket'] };
        const entry = map[key];
        if (!entry) return;
        b01State[entry[0]] = !b01State[entry[0]];
        const btn = $(entry[1]);
        if (btn) btn.className = b01State[entry[0]] ? 'b10-btn active' : 'b10-btn';
        redrawCharts();
    };

    function updateZoomBadge() {
        const btn = $('b01-btn-zoom-reset');
        if (!btn) return;
        const zx = Number((b01State.mainView && b01State.mainView.xZoom) || 1);
        const zoomed = window.KronosTvZoom && typeof window.KronosTvZoom.isZoomed === 'function'
            ? (window.KronosTvZoom.isZoomed(b01State.mainView) || window.KronosTvZoom.isZoomed(b01State.rsView))
            : Math.abs(zx - 1) > 0.01;
        btn.textContent = zoomed ? `${zx.toFixed(1)}× Fit` : '1.0× Fit';
        btn.className = zoomed ? 'b10-btn active' : 'b10-btn';
    }

    window.bot01ResetZoom = function () {
        if (window.KronosTvZoom && typeof window.KronosTvZoom.reset === 'function') {
            window.KronosTvZoom.reset(b01State.mainView);
            window.KronosTvZoom.reset(b01State.rsView);
        } else {
            b01State.mainView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
            b01State.rsView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        }
        updateZoomBadge();
        redrawCharts();
    };

    window.bot01SetTab = function (tab) {
        b01State.activeTab = tab;
        ['positions', 'trades', 'audit', 'knobs'].forEach((t) => {
            const el = $(`b01-tab-${t}`);
            if (el) el.className = t === tab ? 'b10-tab active' : 'b10-tab';
        });
        renderActiveTab();
    };

    window.bot01SetTradeFilter = function (f) {
        b01State.tradeFilter = f;
        renderActiveTab();
    };

    window.bot01RunScan = async function () {
        notify('info', 'Scanning Darwin Arena (15m RS-Momentum)...');
        const resp = await fetch('/api/bot01/scan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            renderWatchlist(data.state);
            renderActiveTab();
            fetchSymbolDetail(b01State.selectedSymbol);
            notify('success', `Scan complete: ${data.state.go_count} V2 GO signals.`);
        } else {
            notify('error', (data && data.error) || 'Scan failed');
        }
    };

    window.bot01ToggleAuto = async function () {
        const nextVal = !(b01State.snapshot && b01State.snapshot.auto_trade);
        const resp = await fetch('/api/bot01/control', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'auto_trade', enabled: nextVal }),
        });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            notify('success', nextVal ? 'Auto-Paper ENABLED.' : 'Auto-Paper PAUSED.');
        }
    };

    window.bot01PaperOrder = async function () {
        const sym = b01State.selectedSymbol;
        const resp = await fetch('/api/bot01/paper-order', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol: sym }),
        });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            renderActiveTab();
            fetchSymbolDetail(sym);
            notify('success', data.message || `Paper order opened on ${sym}`);
        } else {
            notify('warning', (data && data.error) || (data && data.message) || 'Order rejected');
        }
    };

    window.bot01FlattenAll = async function () {
        const resp = await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'flatten' }) });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            renderActiveTab();
            fetchSymbolDetail(b01State.selectedSymbol);
            notify('info', `Flattened ${data.closed_count || 0} paper position(s).`);
        }
    };

    window.bot01ResetCooldowns = async function () {
        const resp = await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset_cooldowns' }) });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderActiveTab();
            notify('success', 'All BOT-01 V2 symbol cooldowns cleared.');
        }
    };

    window.bot01ResetPaper = async function () {
        const resp = await fetch('/api/bot01/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'reset_paper' }) });
        const data = await resp.json();
        if (data && data.success) {
            b01State.snapshot = data.state;
            renderScoreboard(data.state);
            renderActiveTab();
            notify('success', 'Paper ledger reset to $200.00.');
        }
    };

    window.bot01SaveKnobs = async function () {
        const knobs = {
            min_rs_4h_pct: $('b01-k-rs') ? $('b01-k-rs').value : '3.0',
            min_vol_ratio: $('b01-k-vr') ? $('b01-k-vr').value : '1.30',
            min_taker_imbalance: $('b01-k-ti') ? $('b01-k-ti').value : '0.05',
            sl_atr_mult: $('b01-k-sl') ? $('b01-k-sl').value : '2.00',
            tp_atr_mult: $('b01-k-tp') ? $('b01-k-tp').value : '4.50',
            max_slots: $('b01-k-slots') ? $('b01-k-slots').value : '1',
        };
        const resp = await fetch('/api/bot01/control', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'knobs', knobs }),
        });
        const data = await resp.json();
        if (data && data.success) {
            notify('success', 'BOT-01 V2 knobs saved.');
            window.bot01RunScan();
        }
    };

    window.bot01RunReplay = async function () {
        const inp = $('b01-replay-date');
        const dt = (inp && inp.value.trim()) || new Date(Date.now() - 48 * 3600 * 1000).toISOString().slice(0, 16) + 'Z';
        if (inp && !inp.value.trim()) inp.value = dt;
        notify('info', `Running causal 15m replay on ${b01State.selectedSymbol} @ ${dt}...`);
        const resp = await fetch('/api/bot01/replay', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ symbol: b01State.selectedSymbol, start_date: dt }),
        });
        const data = await resp.json();
        if (data && data.success) {
            b01State.replayData = data;
            if ($('b01-btn-replay-clr')) $('b01-btn-replay-clr').style.display = 'inline-block';
            renderHeroAndGates(data);
            redrawCharts();
            notify('success', `Replay loaded (${(data.actual_future_candles || []).length} future 15m bars shown).`);
        } else {
            notify('error', (data && data.error) || 'Replay failed');
        }
    };

    window.bot01ClearReplay = function () {
        b01State.replayData = null;
        if ($('b01-btn-replay-clr')) $('b01-btn-replay-clr').style.display = 'none';
        if (b01State.detail) {
            renderHeroAndGates(b01State.detail);
            redrawCharts();
        }
    };
})();
