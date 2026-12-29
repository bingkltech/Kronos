/* ============================================================================
 * BOT-04 · STORM V2 — Sovereign 4H Trend-Momentum Pullback-Thrust & Tsunami Governor
 * Exclusive Chart & Dual-Ledger Architecture (#view-bot04 / /bot04):
 *   Main Canvas (#b04-main-canvas):
 *     - Live Binance Futures candles (Zero-REST @kline WS + Causal 4H Replay)
 *     - ATR-Ratcheted SuperTrend(10, 2.5) Volatility Spine (emerald bull / rose bear)
 *     - Stacked 4H EMA10 / EMA20 / EMA50 Trend Ribbon (Pullback Zone)
 *     - 4H Pullback-Thrust Callouts (▲ STRM / ▼ STRM)
 *     - 4H Swing Risk Bracket (1.8× ATR SL / 3.8× ATR TP / +1.10R (+0.35R Lock) Chandelier Trail)
 *   Sub-Chart (#b04-sub-canvas):
 *     - Dreiss Fractal Choppiness CHOP(14) (sky curve + <=52.0 Laminar Zone & 61.8 Fib Wall)
 *     - Wilder ADX(14) Directional Strength (gold curve + >=20.0 floor)
 *     - Botes-Siepman Vortex VI+(14) / VI-(14) Swirl Bars
 *   Dedicated Tables:
 *     - Active Positions | Paper Trades (Near-Realistic) | Live Trades (AWS EC2)
 *     - ★ Golden Assets -> Darwin Feed | 8-Gate & Consultant Audit | V2 Parameters
 * ============================================================================ */
(function () {
    'use strict';

    const LAYOUT_STORAGE_KEY = 'b04_storm_v2_layout_v1';
    const DEFAULT_LAYOUT = {
        wlWidth: 330,
        mainHeight: 360,
        subHeight: 162,
        tableHeight: 330,
    };

    const b04State = {
        active: false,
        selectedSymbol: 'BNBUSDT',
        chartTf: '4h',
        activeTab: 'paper_trades',
        snapshot: null,
        detail: null,
        replayData: null,
        pollTimer: null,
        klineWs: null,
        klineWsKey: '',
        opts: {
            ribbon: true,
            supertrend: true,
            thrusts: true,
            bracket: true,
        },
        mainView: (window.KronosTvZoom && window.KronosTvZoom.createState)
            ? window.KronosTvZoom.createState()
            : { xZoom: 1.0, yZoom: 1.0, xPanSlots: 0.0, yPanFrac: 0.0 },
        subView: (window.KronosTvZoom && window.KronosTvZoom.createState)
            ? window.KronosTvZoom.createState()
            : { xZoom: 1.0, yZoom: 1.0, xPanSlots: 0.0, yPanFrac: 0.0 },
        hoverIdx: -1,
        mainMeta: null,
        subMeta: null,
        lockedMainY: null,
        layout: { ...DEFAULT_LAYOUT },
        splittersBound: false,
        zoomBound: false,
    };

    const $ = (id) => document.getElementById(id);

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function fmtNum(v, fallback) {
        const n = Number(v);
        if (!Number.isFinite(n)) return fallback !== undefined ? fallback : '--';
        if (Math.abs(n) >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (Math.abs(n) >= 10) return n.toFixed(3);
        if (Math.abs(n) >= 1) return n.toFixed(4);
        if (Math.abs(n) >= 0.01) return n.toFixed(5);
        return n.toFixed(6);
    }

    function fmtUsdSigned(v) {
        const n = Number(v);
        if (!Number.isFinite(n)) return '$0.00';
        const sign = n > 0 ? '+' : (n < 0 ? '-' : '');
        return `${sign}$${Math.abs(n).toFixed(2)}`;
    }

    function fmtUtcShort(val) {
        if (!val) return '--';
        if (typeof val === 'string' && val.includes('T')) return val.replace('T', ' ').slice(5, 16) + 'Z';
        const raw = Number(val || 0);
        if (!raw) return '--';
        const ms = raw > 1e11 ? raw : raw * 1000;
        return new Date(ms).toISOString().replace('T', ' ').slice(5, 16) + 'Z';
    }

    function toast(type, msg) {
        if (typeof window.showStatus === 'function') window.showStatus(type, msg);
    }

    function loadLayout() {
        try {
            const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
            if (raw) b04State.layout = { ...DEFAULT_LAYOUT, ...JSON.parse(raw) };
        } catch (_) {}
    }

    function saveLayout() {
        try { localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(b04State.layout)); } catch (_) {}
    }

    function applyLayout() {
        const root = $('view-bot04');
        const wl = $('b04-watchlist');
        const tabBody = $('b04-tab-body');
        const w = Math.max(230, Math.min(560, Math.round(Number(b04State.layout.wlWidth || DEFAULT_LAYOUT.wlWidth))));
        const mh = Math.max(210, Math.min(680, Math.round(Number(b04State.layout.mainHeight || DEFAULT_LAYOUT.mainHeight))));
        const sh = Math.max(105, Math.min(340, Math.round(Number(b04State.layout.subHeight || DEFAULT_LAYOUT.subHeight))));
        const th = Math.max(180, Math.min(760, Math.round(Number(b04State.layout.tableHeight || DEFAULT_LAYOUT.tableHeight))));
        b04State.layout = { wlWidth: w, mainHeight: mh, subHeight: sh, tableHeight: th };
        if (root) {
            root.style.setProperty('--b10-wl-w', `${w}px`);
            root.style.setProperty('--b10-table-h', `${th}px`);
        }
        if (wl) wl.style.maxHeight = `${mh + sh + 140}px`;
        if (tabBody) tabBody.style.height = `${th}px`;
        redrawCharts();
    }

    function bindSplitters() {
        if (b04State.splittersBound) return;
        const c1 = $('b04-split-cols');
        if (!c1) return;
        b04State.splittersBound = true;

        function wireDrag(elId, axis, key, minV, maxV, defaultV) {
            const el = $(elId);
            if (!el) return;
            const startDrag = (ev) => {
                ev.preventDefault();
                const pt = ev.touches ? ev.touches[0] : ev;
                const startPos = axis === 'x' ? pt.clientX : pt.clientY;
                const startVal = Number(b04State.layout[key] || defaultV);
                el.classList.add('dragging');
                document.body.classList.add('b10-resizing');
                const onMove = (me) => {
                    const mp = me.touches ? me.touches[0] : me;
                    const delta = (axis === 'x' ? mp.clientX : mp.clientY) - startPos;
                    b04State.layout[key] = Math.max(minV, Math.min(maxV, Math.round(startVal + delta)));
                    applyLayout();
                };
                const onEnd = () => {
                    el.classList.remove('dragging');
                    document.body.classList.remove('b10-resizing');
                    window.removeEventListener('mousemove', onMove);
                    window.removeEventListener('mouseup', onEnd);
                    window.removeEventListener('touchmove', onMove);
                    window.removeEventListener('touchend', onEnd);
                    saveLayout();
                };
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onEnd);
                window.addEventListener('touchmove', onMove, { passive: false });
                window.addEventListener('touchend', onEnd);
            };
            el.addEventListener('mousedown', startDrag);
            el.addEventListener('touchstart', startDrag, { passive: false });
            el.addEventListener('dblclick', () => { b04State.layout[key] = defaultV; applyLayout(); saveLayout(); });
        }

        wireDrag('b04-split-cols', 'x', 'wlWidth', 230, 560, DEFAULT_LAYOUT.wlWidth);
        wireDrag('b04-split-main', 'y', 'mainHeight', 210, 680, DEFAULT_LAYOUT.mainHeight);
        wireDrag('b04-split-sub', 'y', 'subHeight', 105, 340, DEFAULT_LAYOUT.subHeight);
        wireDrag('b04-split-table', 'y', 'tableHeight', 180, 760, DEFAULT_LAYOUT.tableHeight);
    }

    function updateZoomResetBtn() {
        const btn = $('b04-btn-zoom-reset');
        if (!btn) return;
        const mv = b04State.mainView;
        const zoomed = Math.abs((mv.xZoom || 1) - 1) > 0.02 || Math.abs((mv.yZoom || 1) - 1) > 0.02 || Math.abs(mv.xPanSlots || 0) > 0.3 || Math.abs(mv.yPanFrac || 0) > 0.01;
        btn.textContent = zoomed ? `${(mv.xZoom || 1).toFixed(1)}× Reset` : '1.0× Fit';
        btn.classList.toggle('active', zoomed);
    }

    function bindChartZoomAndHover() {
        if (b04State.zoomBound) return;
        const mainC = $('b04-main-canvas');
        const subC = $('b04-sub-canvas');
        if (!mainC || !subC) return;
        b04State.zoomBound = true;

        if (window.KronosTvZoom) {
            window.KronosTvZoom.attach(mainC, {
                state: b04State.mainView,
                getMeta: () => b04State.mainMeta,
                isEnabled: () => Boolean(b04State.detail || b04State.replayData),
                onChange: () => {
                    b04State.subView.xZoom = b04State.mainView.xZoom;
                    b04State.subView.xPanSlots = b04State.mainView.xPanSlots;
                    updateZoomResetBtn();
                    redrawCharts();
                },
            });
            window.KronosTvZoom.attach(subC, {
                state: b04State.subView,
                getMeta: () => b04State.subMeta,
                isEnabled: () => Boolean(b04State.detail || b04State.replayData),
                onChange: () => {
                    b04State.mainView.xZoom = b04State.subView.xZoom;
                    b04State.mainView.xPanSlots = b04State.subView.xPanSlots;
                    updateZoomResetBtn();
                    redrawCharts();
                },
            });
        }

        const tip = $('b04-crosshair-tip');
        mainC.addEventListener('mousemove', (ev) => {
            const meta = b04State.mainMeta;
            const det = b04State.replayData || b04State.detail;
            if (!meta || !det || !det.candles || !det.candles.length) return;
            const rect = mainC.getBoundingClientRect();
            const mx = ev.clientX - rect.left;
            if (mx < meta.padL || mx > meta.padL + meta.cw) {
                b04State.hoverIdx = -1;
                if (tip) tip.style.display = 'none';
                redrawCharts();
                return;
            }
            const rightX = meta.padL + meta.cw;
            const pan = Number((b04State.mainView && b04State.mainView.xPanSlots) || 0);
            const rawIdx = Math.round((meta.totalSlots - 1) - pan - ((rightX - mx) / Math.max(0.5, meta.stepX)));
            const idx = Math.max(0, Math.min(det.candles.length - 1, rawIdx));
            b04State.hoverIdx = idx;
            const c = det.candles[idx];
            const ov = det.overlays || {};
            const ch = (ov.chop14 && ov.chop14[idx] != null) ? Number(ov.chop14[idx]).toFixed(1) : '--';
            const adx = (ov.adx14 && ov.adx14[idx] != null) ? Number(ov.adx14[idx]).toFixed(1) : '--';
            const vp = (ov.vortex_plus && ov.vortex_plus[idx] != null) ? Number(ov.vortex_plus[idx]).toFixed(2) : '--';
            const vm = (ov.vortex_minus && ov.vortex_minus[idx] != null) ? Number(ov.vortex_minus[idx]).toFixed(2) : '--';
            if (tip && c) {
                tip.style.display = 'block';
                tip.innerHTML = `${fmtUtcShort(c.ot)} · O:${fmtNum(c.o)} H:${fmtNum(c.h)} L:${fmtNum(c.l)} C:<b>${fmtNum(c.c)}</b> · CHOP:<span style="color:#38bdf8">${ch}</span> · ADX:<span style="color:#f5c869">${adx}</span> · VI:${vp}/${vm}`;
            }
            redrawCharts();
        });
        mainC.addEventListener('mouseleave', () => {
            b04State.hoverIdx = -1;
            if (tip) tip.style.display = 'none';
            redrawCharts();
        });
    }

    function closeKlineWs() {
        if (b04State.klineWs) {
            try { b04State.klineWs.onclose = null; b04State.klineWs.close(); } catch (_) {}
            b04State.klineWs = null;
        }
        b04State.klineWsKey = '';
    }

    function connectKlineWs() {
        const pill = $('b04-ws-pill');
        if (!b04State.active || b04State.replayData) {
            closeKlineWs();
            if (pill) {
                pill.textContent = b04State.replayData ? 'REPLAY MODE' : 'WS: IDLE';
                pill.className = 'b10-pill b10-pill-wait';
            }
            return;
        }
        const sym = String(b04State.selectedSymbol || 'BNBUSDT').toLowerCase();
        const tf = b04State.chartTf || '4h';
        const key = `${sym}@kline_${tf}`;
        if (b04State.klineWs && b04State.klineWsKey === key && b04State.klineWs.readyState <= 1) return;

        closeKlineWs();
        b04State.klineWsKey = key;
        try {
            const ws = new WebSocket(`wss://fstream.binance.com/ws/${key}`);
            b04State.klineWs = ws;
            ws.onopen = () => {
                if (pill) { pill.textContent = `WS LIVE · ${tf}`; pill.className = 'b10-pill b10-pill-go'; }
            };
            ws.onmessage = (ev) => {
                if (!b04State.detail || !b04State.detail.candles || !b04State.detail.candles.length) return;
                try {
                    const msg = JSON.parse(ev.data);
                    const k = msg && msg.k;
                    if (!k) return;
                    const ot = Number(k.t);
                    const o = Number(k.o), h = Number(k.h), l = Number(k.l), c = Number(k.c), v = Number(k.v);
                    const tbv = Number(k.V || v * 0.5);
                    const dr = v > 0 ? (((2 * tbv - v) / v) * 100) : 0;
                    const arr = b04State.detail.candles;
                    const last = arr[arr.length - 1];
                    if (last && last.ot === ot) {
                        last.o = o; last.h = h; last.l = l; last.c = c; last.v = v; last.dr_pct = dr;
                    } else if (!last || ot > last.ot) {
                        arr.push({ ot, o, h, l, c, v, dr_pct: dr });
                        if (arr.length > 200) arr.shift();
                    }
                    if ($('b04-hv-spot')) $('b04-hv-spot').textContent = `$${fmtNum(c)}`;
                    redrawCharts();
                } catch (_) {}
            };
            ws.onclose = () => {
                if (pill) { pill.textContent = 'WS: RECONNECT'; pill.className = 'b10-pill b10-pill-wait'; }
                if (b04State.active && !b04State.replayData) {
                    setTimeout(() => { if (b04State.active) connectKlineWs(); }, 3500);
                }
            };
        } catch (_) {}
    }

    function renderScoreboard(st) {
        if (!st) return;
        const badge = $('b04-status-badge');
        const autoBtn = $('b04-btn-auto');
        if (badge) {
            badge.className = st.auto_trade ? 'b10-pill b10-pill-go' : 'b10-pill b10-pill-wait';
            badge.textContent = st.auto_trade ? '24/7 AUTO-PAPER · ACTIVE' : 'STANDBY · PAPER PAUSED';
        }
        if (autoBtn) {
            autoBtn.textContent = st.auto_trade ? 'Pause Auto-Paper' : 'Start Auto-Paper';
            autoBtn.className = st.auto_trade ? 'b10-btn b10-btn-danger' : 'b10-btn b10-btn-green';
        }

        const f = st.forest || {};
        const sp = st.storm_protocol || {};
        const forestPill = $('b04-forest-pill');
        if (forestPill) {
            const reg = String(f.macro_regime || 'UNKNOWN');
            const isBull = reg.includes('BULL');
            const isBear = reg.includes('BEAR') || reg.includes('TSUNAMI');
            forestPill.className = isBull ? 'b10-pill b10-pill-go' : (isBear ? 'b10-pill b10-pill-veto' : 'b10-pill b10-pill-wait');
            forestPill.textContent = `4H WAVE: ${reg} (${f.breadth_pct || '50.0'}% > EMA20) · ${sp.phase || 'NORMAL_WATERS'}`;
        }

        const eq = Number(st.paper_equity_usd || 200);
        const initEq = Number(st.initial_equity_usd || 200);
        const netPnl = eq - initEq;
        const roi = initEq > 0 ? (netPnl / initEq) * 100 : 0;
        if ($('b04-sc-equity')) $('b04-sc-equity').textContent = `$${eq.toFixed(2)}`;
        if ($('b04-sc-pnl')) {
            const el = $('b04-sc-pnl');
            el.textContent = `${fmtUsdSigned(netPnl)} (${roi >= 0 ? '+' : ''}${roi.toFixed(2)}%) · Realistic Friction`;
            el.style.color = netPnl > 0 ? '#34d399' : (netPnl < 0 ? '#fb7185' : '#94a3b8');
        }

        if ($('b04-sc-wl')) $('b04-sc-wl').textContent = `${st.win_count || 0}W - ${st.loss_count || 0}L (${Number(st.win_rate_pct || 0).toFixed(1)}%)`;
        if ($('b04-sc-pf')) {
            const maxS = (st.knobs && st.knobs.max_slots) || 2;
            $('b04-sc-pf').textContent = `PF ${Number(st.profit_factor || 0).toFixed(2)}× · Open ${(st.open_positions || []).length}/${maxS} · 72h Runner`;
        }

        if ($('b04-sc-forest')) {
            const el = $('b04-sc-forest');
            el.textContent = `${f.breadth_pct || '50'}% 4H BREADTH`;
            el.style.color = String(f.macro_regime || '').includes('BULL') ? '#34d399' : (String(f.macro_regime || '').includes('BEAR') ? '#fb7185' : '#38bdf8');
        }
        if ($('b04-sc-forest-sub')) {
            $('b04-sc-forest-sub').textContent = `BTC 4H CHOP ${f.btc_chop_14 || '50.0'} · ST ${Number(f.btc_supertrend_dir) === 1 ? 'BULL' : 'BEAR'} · $${fmtNum(f.btc_price)}`;
        }

        const dw = st.darwin_summary || {};
        if ($('b04-sc-darwin')) $('b04-sc-darwin').textContent = `${st.golden_count || 0} GOLDEN → DARWIN`;
        if ($('b04-sc-darwin-sub')) $('b04-sc-darwin-sub').textContent = `${dw.non_chop || 0} Non-Chop · ${dw.chop_shielded || 0} Toxic Shielded`;

        if ($('b04-sc-laminar')) {
            const lc = Number(st.laminar_count || 0);
            $('b04-sc-laminar').textContent = `${lc} LAMINAR`;
        }
        if ($('b04-sc-laminar-sub')) {
            $('b04-sc-laminar-sub').textContent = st.top_golden_symbol ? `Top Leader: ${st.top_golden_symbol}` : 'CHOP ≤ 52 · ADX ≥ 20 · ER10 ≥ 0.25';
        }

        if ($('b04-sc-go')) {
            const g = Number(st.go_count || 0);
            const lt = st.live_telemetry || {};
            $('b04-sc-go').textContent = `${g} V2 GO · ${(lt.live_open_positions || []).length} LIVE`;
            $('b04-sc-go').style.color = g > 0 ? '#34d399' : '#38bdf8';
        }
        if ($('b04-sc-go-sub')) {
            const lt = st.live_telemetry || {};
            $('b04-sc-go-sub').textContent = lt.aws_bridge_connected
                ? `AWS Live Bridge: ONLINE ($${lt.live_wallet_usd || '--'})`
                : 'PC Sandbox (Law #8: AWS Exclusive Live)';
        }

        if ($('b04-tab-positions')) $('b04-tab-positions').textContent = `Active Positions (${(st.open_positions || []).length})`;
        if ($('b04-tab-paper_trades')) $('b04-tab-paper_trades').textContent = `Paper Trades (${(st.paper_trades || []).length})`;
        const lt = st.live_telemetry || {};
        if ($('b04-tab-live_trades')) $('b04-tab-live_trades').textContent = `Live Trades (${(lt.live_v2_closed_trades || []).length})`;
        if ($('b04-tab-golden')) $('b04-tab-golden').textContent = `★ Golden Assets → Darwin (${(st.golden_assets || []).length})`;
    }

    function renderWatchlist(st) {
        const box = $('b04-watchlist');
        const meta = $('b04-wl-meta');
        if (!box) return;
        const rows = (st && st.watchlist) || [];
        if (meta) meta.textContent = `${rows.length} Darwin perps`;
        if (!rows.length) {
            box.innerHTML = '<div class="b10-empty">Scanning 4H SuperTrend · Dreiss CHOP · Wilder ADX &amp; Vortex leaders...</div>';
            return;
        }
        box.innerHTML = rows.map((r) => {
            const activeCls = r.symbol === b04State.selectedSymbol ? ' active' : '';
            const ch = Number(r.chop_14 || 50);
            const adx = Number(r.adx_14 || 0);
            const gScore = Number(r.golden_score || 0);
            let pillCls = 'b10-pill-veto';
            let pillTxt = `${r.gates_passed || 0}/8`;
            if (r.is_open) { pillCls = 'b10-pill-go'; pillTxt = 'OPEN'; }
            else if (r.approved) { pillCls = 'b10-pill-go'; pillTxt = `${r.side} GO`; }
            else if (r.is_golden_asset) { pillCls = 'b10-pill-wait'; pillTxt = '★ GOLDEN'; }
            else if (r.in_cooldown) { pillCls = 'b10-pill-wait'; pillTxt = 'CD'; }
            const chCol = ch <= 52.0 ? '#34d399' : '#94a3b8';
            return `<div class="b10-wl-row${activeCls}" onclick="window.selectBot04Symbol('${esc(r.symbol)}')">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <span class="b10-mono" style="font-weight:700;color:#ecfdf5;">${r.is_golden_asset ? '★ ' : ''}${esc(r.symbol)}</span>
                    <span class="b10-mono" style="font-size:10.5px;color:#f5c869;font-weight:700;">ADX ${adx.toFixed(1)}</span>
                    <span class="b10-pill ${pillCls}" style="font-size:9px;padding:1px 6px;">${esc(pillTxt)}</span>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:3px;font-size:10px;color:#94a3b8;" class="b10-mono">
                    <span>$${fmtNum(r.live_price)}</span>
                    <span style="color:${chCol};">CHOP ${ch.toFixed(1)} · VI ${Number(r.vortex_ratio || 1).toFixed(2)}×</span>
                    <span style="color:#34d399;">G:${gScore.toFixed(2)}</span>
                </div>
            </div>`;
        }).join('');
    }

    function renderHeroAndGates(det) {
        if (!det || !det.evaluation) return;
        const ev = det.evaluation;
        if ($('b04-chart-sym')) $('b04-chart-sym').textContent = `${det.symbol} · ${(det.chart_tf || '4h').toUpperCase()}${det.anchor_utc ? ' [CAUSAL REPLAY]' : ''}`;
        if ($('b04-hv-spot')) $('b04-hv-spot').textContent = `$${fmtNum(ev.live_price)}`;
        if ($('b04-hv-st')) {
            const isBull = Number(ev.supertrend_dir) === 1;
            $('b04-hv-st').textContent = `${isBull ? 'BULL' : 'BEAR'} $${fmtNum(ev.supertrend_line)}`;
            $('b04-hv-st').style.color = isBull ? '#34d399' : '#fb7185';
        }
        if ($('b04-hv-chop')) {
            const ch = Number(ev.chop_14 || 50);
            $('b04-hv-chop').textContent = `${ch.toFixed(1)} · ER ${Number(ev.er_10 || 0).toFixed(2)}`;
            $('b04-hv-chop').style.color = ch <= 52.0 ? '#34d399' : '#38bdf8';
        }
        if ($('b04-hv-adx')) {
            const adx = Number(ev.adx_14 || 0);
            $('b04-hv-adx').textContent = `ADX ${adx.toFixed(1)} · DI ${Number(ev.di_spread || 0) >= 0 ? '+' : ''}${Number(ev.di_spread || 0).toFixed(1)}`;
            $('b04-hv-adx').style.color = adx >= 20.0 ? '#f5c869' : '#cbd5e1';
        }
        if ($('b04-hv-vortex')) {
            const vr = Number(ev.vortex_ratio || 1);
            $('b04-hv-vortex').textContent = `${vr.toFixed(2)}× · ${ev.pullback_touched ? 'PB-THRUST' : 'WAIT PB'}`;
            $('b04-hv-vortex').style.color = (vr >= 1.06 && ev.pullback_touched) ? '#34d399' : '#cbd5e1';
        }
        if ($('b04-hv-acr')) {
            const acr = Number(ev.consultant_acr || 0);
            $('b04-hv-acr').textContent = `ACR ${acr.toFixed(3)}`;
            $('b04-hv-acr').style.color = acr >= 0.52 ? '#f5c869' : '#fb7185';
        }
        if ($('b04-hv-golden')) {
            const gs = Number(ev.golden_score || 0);
            $('b04-hv-golden').textContent = `${ev.is_golden_asset ? '★ ' : ''}${gs.toFixed(3)}`;
            $('b04-hv-golden').style.color = ev.is_golden_asset ? '#f5c869' : '#94a3b8';
        }
        if ($('b04-hv-verdict')) {
            $('b04-hv-verdict').innerHTML = ev.approved
                ? `<span class="b10-pill b10-pill-go">${esc(ev.side)} GO</span>`
                : (ev.is_golden_asset ? '<span class="b10-pill b10-pill-wait">★ GOLDEN WATCH</span>' : '<span class="b10-pill b10-pill-veto">VETO</span>');
        }
        if ($('b04-hv-veto-sub')) $('b04-hv-veto-sub').textContent = ev.veto_reason || 'ALL 8 V2 GATES PASSED';

        const pillsEl = $('b04-veto-pills');
        const detEl = $('b04-veto-detail');
        if (pillsEl) {
            const gates = ev.gates || [];
            pillsEl.innerHTML = gates.length
                ? gates.map((g) => `<span class="b10-pill ${g.passed ? 'b10-pill-go' : 'b10-pill-veto'}" title="${esc(g.detail)}" style="font-size:9px;padding:1px 6px;">${g.passed ? '✓' : '✕'} ${esc(g.name)}</span>`).join('')
                : '<span class="b10-pill b10-pill-wait">AWAITING SCAN</span>';
        }
        if (detEl) {
            detEl.textContent = ev.approved ? `Consultant Thesis: ${ev.bull_thesis}` : (ev.veto_reason || '');
            detEl.style.color = ev.approved ? '#34d399' : '#fda4af';
        }
    }

    function setupHiDpi(canvasEl, cssH) {
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const parentW = canvasEl.parentElement ? canvasEl.parentElement.clientWidth - 20 : 0;
        const rectW = canvasEl.getBoundingClientRect().width || 0;
        const w = Math.max(300, Math.round(parentW > 200 ? parentW : (rectW || 720)));
        const h = Math.max(96, Math.round(cssH || canvasEl.getBoundingClientRect().height || 360));
        canvasEl.style.width = '100%';
        canvasEl.style.height = `${h}px`;
        if (canvasEl.width !== Math.round(w * dpr) || canvasEl.height !== Math.round(h * dpr)) {
            canvasEl.width = Math.round(w * dpr);
            canvasEl.height = Math.round(h * dpr);
        }
        const ctx = canvasEl.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        return { ctx, w, h };
    }

    function drawPriceTag(ctx, x, y, text, bg, fg) {
        ctx.save();
        ctx.font = '700 9.5px "JetBrains Mono", monospace';
        const tw = ctx.measureText(text).width;
        const bw = tw + 10, bh = 15;
        ctx.fillStyle = bg;
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(x, y - bh / 2, bw, bh, 3) : ctx.rect(x, y - bh / 2, bw, bh);
        ctx.fill();
        ctx.fillStyle = fg;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x + 5, y + 0.5);
        ctx.restore();
    }

    function computeVisibleRange(totalSlots, allLen, cw, padL, mv) {
        const xZoom = Math.max(0.35, Math.min(8.0, Number((mv && mv.xZoom) || 1.0)));
        const xPanSlots = Number((mv && mv.xPanSlots) || 0.0);
        const stepX = (cw / Math.max(1, totalSlots - 1)) * xZoom;
        const rightX = padL + cw;
        const xOf = (idx) => rightX - ((totalSlots - 1 - idx - xPanSlots) * stepX);
        const rawStart = Math.floor((totalSlots - 1) - (cw / Math.max(0.5, stepX)) - xPanSlots) - 1;
        const rawEnd = Math.ceil((totalSlots - 1) - xPanSlots) + 2;
        return { xZoom, xPanSlots, stepX, rightX, xOf, startIdx: Math.max(0, Math.min(allLen - 1, rawStart)), endIdx: Math.max(1, Math.min(allLen, rawEnd)) };
    }

    function redrawMainChart() {
        const canvas = $('b04-main-canvas');
        if (!canvas) return;
        const { ctx, w, h } = setupHiDpi(canvas, b04State.layout.mainHeight);

        const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
        bgGrad.addColorStop(0, '#04100d');
        bgGrad.addColorStop(1, '#071a16');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, w, h);

        const det = b04State.replayData || b04State.detail;
        if (!det || !det.candles || !det.candles.length) {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '12px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.fillText('Loading BOT-04 STORM V2 4H SuperTrend & Trend-Momentum Ribbon...', w / 2, h / 2);
            return;
        }

        const allC = det.candles;
        const totalSlots = allC.length + 6;
        const ov = det.overlays || {};
        const bp = det.bracket || null;

        const padL = 12, padR = 82, padT = 22, padB = 24;
        const cw = Math.max(60, w - padL - padR);
        const ch = Math.max(60, h - padT - padB);

        const mv = b04State.mainView || { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        const { stepX, xOf, startIdx, endIdx } = computeVisibleRange(totalSlots, allC.length, cw, padL, mv);
        const yZoom = Math.max(0.2, Math.min(12.0, Number(mv.yZoom || 1.0)));
        const yPanFrac = Number(mv.yPanFrac || 0.0);
        const isManualY = Math.abs(yZoom - 1.0) > 0.01 || Math.abs(yPanFrac) > 0.005;

        let minP = Infinity, maxP = -Infinity;
        if (isManualY && b04State.lockedMainY && b04State.lockedMainY.maxP > b04State.lockedMainY.minP) {
            minP = b04State.lockedMainY.minP;
            maxP = b04State.lockedMainY.maxP;
        } else {
            for (let i = startIdx; i < endIdx; i++) {
                const c = allC[i];
                if (!c) continue;
                if (c.l < minP) minP = c.l;
                if (c.h > maxP) maxP = c.h;
                if (b04State.opts.supertrend && ov.supertrend && ov.supertrend[i] != null) {
                    if (ov.supertrend[i] > maxP) maxP = ov.supertrend[i];
                    if (ov.supertrend[i] < minP) minP = ov.supertrend[i];
                }
                if (b04State.opts.ribbon && ov.ema50 && ov.ema50[i] != null) {
                    if (ov.ema50[i] > maxP) maxP = ov.ema50[i];
                    if (ov.ema50[i] < minP) minP = ov.ema50[i];
                }
            }
            if (b04State.opts.bracket && bp && (bp.is_active || (det.evaluation && det.evaluation.approved))) {
                minP = Math.min(minP, bp.sl, bp.tp, bp.entry);
                maxP = Math.max(maxP, bp.sl, bp.tp, bp.entry);
            }
            if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) { minP = 0; maxP = 1; }
            const padS = (maxP - minP) * 0.08;
            minP -= padS; maxP += padS;
            b04State.lockedMainY = { minP, maxP };
        }

        const midP = (maxP + minP) * 0.5;
        const zSpan = (maxP - minP) / yZoom;
        const yOff = yPanFrac * zSpan;
        const yMin = midP - zSpan * 0.5 + yOff;
        const yMax = midP + zSpan * 0.5 + yOff;
        const yOf = (p) => padT + ((yMax - p) / Math.max(1e-12, yMax - yMin)) * ch;

        b04State.mainMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots, startIdx, endIdx };

        ctx.fillStyle = isManualY ? 'rgba(52, 211, 153, 0.08)' : 'rgba(15, 23, 42, 0.38)';
        ctx.fillRect(padL + cw, padT, padR, ch);
        ctx.strokeStyle = 'rgba(52, 211, 153, 0.24)';
        ctx.beginPath();
        ctx.moveTo(padL + cw, padT); ctx.lineTo(padL + cw, padT + ch);
        ctx.moveTo(padL, padT + ch); ctx.lineTo(padL + cw, padT + ch);
        ctx.stroke();

        ctx.font = '10px "JetBrains Mono", monospace';
        for (let g = 0; g <= 5; g++) {
            const py = padT + (ch * g) / 5;
            const pv = yMax - ((yMax - yMin) * g) / 5;
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
            ctx.beginPath(); ctx.moveTo(padL, py); ctx.lineTo(padL + cw, py); ctx.stroke();
            ctx.fillStyle = '#94a3b8';
            ctx.textAlign = 'left';
            ctx.fillText(fmtNum(pv), padL + cw + 6, py + 3);
        }

        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, cw, ch);
        ctx.clip();

        // 1. Stacked EMA10 / EMA20 / EMA50 Trend Ribbon
        if (b04State.opts.ribbon && ov.ema10 && ov.ema20 && ov.ema50) {
            const drawSeries = (arr, col, lw) => {
                ctx.save();
                ctx.strokeStyle = col;
                ctx.lineWidth = lw;
                ctx.beginPath();
                let st = false;
                for (let i = startIdx; i < endIdx; i++) {
                    if (arr[i] == null) continue;
                    const x = xOf(i), y = yOf(arr[i]);
                    if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
                }
                ctx.stroke();
                ctx.restore();
            };
            drawSeries(ov.ema10, '#38bdf8', 1.6);
            drawSeries(ov.ema20, '#f5c869', 1.5);
            drawSeries(ov.ema50, '#c084fc', 1.9);
        }

        // 2. ATR-Ratcheted SuperTrend(10, 2.5) Spine
        if (b04State.opts.supertrend && ov.supertrend && ov.supertrend_dir) {
            ctx.lineWidth = 2.2;
            for (let i = Math.max(startIdx + 1, 1); i < endIdx; i++) {
                if (ov.supertrend[i] == null || ov.supertrend[i - 1] == null) continue;
                ctx.strokeStyle = ov.supertrend_dir[i] === 1 ? '#10b981' : '#f43f5e';
                ctx.beginPath();
                ctx.moveTo(xOf(i - 1), yOf(ov.supertrend[i - 1]));
                ctx.lineTo(xOf(i), yOf(ov.supertrend[i]));
                ctx.stroke();
            }
        }

        // 3. Risk Bracket + +1.10R Chandelier Ratchet
        if (b04State.opts.bracket && bp && Number.isFinite(bp.entry) && bp.entry > 0) {
            const xStart = Math.max(padL, xOf(Math.max(0, allC.length - 14)));
            const yE = yOf(bp.entry), ySl = yOf(bp.sl), yTp = yOf(bp.tp), yRt = yOf(bp.ratchet_trigger);
            ctx.fillStyle = 'rgba(52, 211, 153, 0.09)';
            ctx.fillRect(xStart, Math.min(yE, yTp), padL + cw - xStart, Math.abs(yTp - yE));
            ctx.fillStyle = 'rgba(251, 113, 133, 0.09)';
            ctx.fillRect(xStart, Math.min(yE, ySl), padL + cw - xStart, Math.abs(ySl - yE));
            const hLine = (yy, col, dash) => {
                ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 1.4;
                if (dash) ctx.setLineDash(dash);
                ctx.beginPath(); ctx.moveTo(xStart, yy); ctx.lineTo(padL + cw, yy); ctx.stroke();
                ctx.restore();
            };
            hLine(yTp, '#34d399', null);
            hLine(yE, '#e2e8f0', [3, 3]);
            hLine(ySl, '#fb7185', null);
            hLine(yRt, '#f5c869', [5, 3]);
        }

        // 4. Candlesticks
        const barW = Math.max(2, Math.min(16, stepX * 0.68));
        for (let i = startIdx; i < endIdx; i++) {
            const c = allC[i];
            if (!c) continue;
            const x = xOf(i);
            const up = c.c >= c.o;
            const col = up ? '#34d399' : '#fb7185';
            ctx.strokeStyle = col; ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.moveTo(x, yOf(c.h)); ctx.lineTo(x, yOf(c.l)); ctx.stroke();
            const yo = yOf(c.o), yc = yOf(c.c);
            ctx.fillStyle = col;
            ctx.fillRect(x - barW / 2, Math.min(yo, yc), barW, Math.max(1.5, Math.abs(yc - yo)));
        }

        // 5. 4H Pullback-Thrust Markers
        if (b04State.opts.thrusts && Array.isArray(ov.thrusts)) {
            ov.thrusts.forEach((th) => {
                if (th.idx < startIdx || th.idx >= endIdx) return;
                const c = allC[th.idx];
                if (!c) return;
                const x = xOf(th.idx);
                const isBuy = th.side === 'BUY';
                const y = isBuy ? yOf(c.l) + 14 : yOf(c.h) - 14;
                ctx.fillStyle = isBuy ? '#34d399' : '#fb7185';
                ctx.font = '700 9.5px "JetBrains Mono", monospace';
                ctx.textAlign = 'center';
                ctx.fillText(isBuy ? '▲STRM' : '▼STRM', x, y);
            });
        }

        // 6. Replay Anchor
        if (det.anchor_idx != null && det.anchor_idx >= startIdx && det.anchor_idx < endIdx) {
            const ax = xOf(det.anchor_idx);
            ctx.save(); ctx.strokeStyle = '#34d399'; ctx.setLineDash([5, 3]); ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(ax, padT); ctx.lineTo(ax, padT + ch); ctx.stroke();
            ctx.fillStyle = '#34d399'; ctx.font = '700 9.5px "JetBrains Mono", monospace';
            ctx.fillText('REPLAY ANCHOR', ax + 6, padT + 12);
            ctx.restore();
        }

        if (b04State.hoverIdx >= startIdx && b04State.hoverIdx < endIdx) {
            const hx = xOf(b04State.hoverIdx);
            ctx.strokeStyle = 'rgba(52, 211, 153, 0.45)'; ctx.setLineDash([3, 3]);
            ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, padT + ch); ctx.stroke();
            ctx.setLineDash([]);
        }
        ctx.restore();

        const lastC = allC[allC.length - 1];
        if (lastC) drawPriceTag(ctx, padL + cw + 2, yOf(lastC.c), fmtNum(lastC.c), '#047857', '#ecfdf5');
        if (b04State.opts.bracket && bp && bp.entry > 0) {
            drawPriceTag(ctx, padL + cw + 2, yOf(bp.tp), `TP ${fmtNum(bp.tp)}`, 'rgba(16,185,129,0.88)', '#022c22');
            drawPriceTag(ctx, padL + cw + 2, yOf(bp.sl), `SL ${fmtNum(bp.sl)}`, 'rgba(244,63,94,0.88)', '#fff1f2');
        }

        ctx.fillStyle = '#94a3b8';
        ctx.font = '9.5px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        const stride = Math.max(1, Math.round((endIdx - startIdx) / 6));
        for (let i = startIdx; i < endIdx; i += stride) {
            if (allC[i]) ctx.fillText(fmtUtcShort(allC[i].ot), xOf(i), padT + ch + 15);
        }
    }

    function redrawSubChart() {
        const canvas = $('b04-sub-canvas');
        if (!canvas) return;
        const { ctx, w, h } = setupHiDpi(canvas, b04State.layout.subHeight);
        ctx.fillStyle = '#030d0a';
        ctx.fillRect(0, 0, w, h);

        const det = b04State.replayData || b04State.detail;
        if (!det || !det.candles || !det.candles.length) return;
        const allC = det.candles;
        const ov = det.overlays || {};
        const totalSlots = allC.length + 6;
        const padL = 12, padR = 82, padT = 14, padB = 18;
        const cw = Math.max(60, w - padL - padR);
        const ch = Math.max(40, h - padT - padB);

        const { stepX, xOf, startIdx, endIdx } = computeVisibleRange(totalSlots, allC.length, cw, padL, b04State.mainView);
        b04State.subMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots, startIdx, endIdx };

        const yMax = 80.0, yMin = 5.0;
        const yOf = (v) => padT + ((yMax - Math.max(yMin, Math.min(yMax, v))) / (yMax - yMin)) * ch;

        ctx.save();
        ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

        const chopThr = Number(ov.max_chop_threshold || 52.0);
        const adxThr = Number(ov.min_adx_threshold || 20.0);
        ctx.fillStyle = 'rgba(52, 211, 153, 0.05)';
        ctx.fillRect(padL, yOf(chopThr), cw, padT + ch - yOf(chopThr));

        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
        ctx.beginPath(); ctx.moveTo(padL, yOf(chopThr)); ctx.lineTo(padL + cw, yOf(chopThr)); ctx.stroke();
        ctx.strokeStyle = 'rgba(251, 113, 133, 0.45)';
        ctx.beginPath(); ctx.moveTo(padL, yOf(61.8)); ctx.lineTo(padL + cw, yOf(61.8)); ctx.stroke();
        ctx.strokeStyle = 'rgba(245, 200, 105, 0.55)';
        ctx.beginPath(); ctx.moveTo(padL, yOf(adxThr)); ctx.lineTo(padL + cw, yOf(adxThr)); ctx.stroke();
        ctx.setLineDash([]);

        // Vortex Spread Histogram along bottom
        const baseMid = padT + ch * 0.86;
        const barW = Math.max(2, Math.min(12, stepX * 0.55));
        if (Array.isArray(ov.vortex_plus) && Array.isArray(ov.vortex_minus)) {
            for (let i = startIdx; i < endIdx; i++) {
                const diff = Number(ov.vortex_plus[i] || 1) - Number(ov.vortex_minus[i] || 1);
                const bh = Math.min(ch * 0.25, Math.abs(diff) * 42);
                ctx.fillStyle = diff >= 0 ? 'rgba(52, 211, 153, 0.48)' : 'rgba(251, 113, 133, 0.48)';
                ctx.fillRect(xOf(i) - barW / 2, diff >= 0 ? baseMid - bh : baseMid, barW, Math.max(1, bh));
            }
        }

        const drawCurve = (arr, col, lw) => {
            if (!Array.isArray(arr)) return;
            ctx.strokeStyle = col; ctx.lineWidth = lw;
            ctx.beginPath();
            let st = false;
            for (let i = startIdx; i < endIdx; i++) {
                if (arr[i] == null) continue;
                const x = xOf(i), y = yOf(arr[i]);
                if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();
        };
        drawCurve(ov.chop14, '#38bdf8', 1.8);
        drawCurve(ov.adx14, '#f5c869', 1.7);
        ctx.restore();

        drawPriceTag(ctx, padL + cw + 2, yOf(chopThr), `CHOP≤${chopThr.toFixed(0)}`, 'rgba(14,116,144,0.80)', '#e0f2fe');
        drawPriceTag(ctx, padL + cw + 2, yOf(adxThr), `ADX≥${adxThr.toFixed(0)}`, 'rgba(180,83,9,0.80)', '#fef3c7');
    }

    function redrawCharts() {
        redrawMainChart();
        redrawSubChart();
    }

    function renderTabs(st) {
        const body = $('b04-tab-body');
        if (!body || !st) return;
        const tab = b04State.activeTab;

        if (tab === 'positions') {
            const rows = st.open_positions || [];
            if (window.KronosFleetUiAdapter) {
                window.KronosFleetUiAdapter.renderStandardTable(body, 'open', rows, {
                    botId: 'BOT-04',
                    leverage: 2,
                    emptyText: 'No active BOT-04 STORM V2 paper positions. 24/7 Watchdog is actively monitoring 4H SuperTrend + EMA10 Pullback-Thrust waves across Darwin.',
                    onRowClick: (p) => window.selectBot04Symbol(p.symbol),
                    columns: [
                        { key: 'symbol', label: 'Symbol', mono: true, render: (p) => `<b style="color:#ecfdf5;">${esc(p.symbol)}</b>` },
                        { key: 'side', label: 'Side', render: (p) => `<span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage || 2}×</span>` },
                        { key: 'setup_type', label: 'Setup', mono: true },
                        { key: 'entry_price', label: 'Entry (Slipped)', mono: true, render: (p) => `$${fmtNum(p.entry_price)} <span style="color:#94a3b8;font-size:9px;">(${esc(p.entry_slip_bps || '5')}bp)</span>` },
                        { key: 'mark_price', label: 'Live Mark', mono: true, render: (p) => `$${fmtNum(p.mark_price)}` },
                        { key: 'stop_loss', label: 'Stop-Loss', mono: true, render: (p) => `<span style="color:#fb7185;">$${fmtNum(p.stop_loss)}</span>` },
                        { key: 'take_profit', label: 'Take-Profit', mono: true, render: (p) => `<span style="color:#34d399;">$${fmtNum(p.take_profit)}</span>` },
                        { key: 'notional_usd', label: 'Notional', mono: true, render: (p) => `$${Number(p.notional_usd || 50).toFixed(2)}` },
                        { key: 'hold_hours', label: 'Hold', mono: true, render: (p) => `${esc(p.hold_hours || '0.0')}h / ${p.max_hold_hours || 72}h` },
                        { key: 'r_multiple', label: 'R-Mult', mono: true, sortValue: (p) => Number(p.r_multiple || 0), render: (p) => `<span style="color:${Number(p.unrealized_pnl_usd || 0) >= 0 ? '#34d399' : '#fb7185'};">${esc(p.r_multiple || '0.00')}R</span>` },
                        { key: 'unrealized_pnl_usd', label: 'Net Unr PnL', mono: true, sortValue: (p) => Number(p.unrealized_pnl_usd || 0), render: (p) => `<span style="font-weight:700;color:${Number(p.unrealized_pnl_usd || 0) >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(Number(p.unrealized_pnl_usd || 0))} (${esc(p.unrealized_ret_pct || '0.00')}%)</span>` },
                        { key: 'consultant_acr', label: 'ACR', mono: true, render: (p) => `<span style="color:#f5c869;">${Number(p.consultant_acr || 0).toFixed(2)}</span>` },
                        { key: 'ratchet_active', label: 'Ratchet', render: (p) => (p.ratchet_active ? '<span class="b10-pill b10-pill-go">+0.35R LOCKED</span>' : '<span class="b10-pill b10-pill-wait">ARMED @ +1.10R</span>') },
                    ],
                });
                return;
            }
            if (!rows.length) {
                body.innerHTML = '<div class="b10-empty">No active BOT-04 STORM V2 paper positions. 24/7 Watchdog is actively monitoring 4H SuperTrend + EMA10 Pullback-Thrust waves across Darwin.</div>';
                return;
            }
            body.innerHTML = `<table class="b10-table"><thead><tr>
                <th>Symbol</th><th>Side</th><th>Setup</th><th>Entry (Slipped)</th><th>Live Mark</th><th>Stop-Loss</th><th>Take-Profit</th><th>Notional</th><th>Hold</th><th>R-Mult</th><th>Net Unr PnL</th><th>ACR</th><th>Ratchet</th>
            </tr></thead><tbody>${rows.map((p) => {
                const upnl = Number(p.unrealized_pnl_usd || 0);
                return `<tr>
                    <td class="b10-mono" style="font-weight:700;color:#ecfdf5;cursor:pointer;" onclick="window.selectBot04Symbol('${esc(p.symbol)}')">${esc(p.symbol)}</td>
                    <td><span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage || 2}×</span></td>
                    <td class="b10-mono">${esc(p.setup_type || '')}</td>
                    <td class="b10-mono">$${fmtNum(p.entry_price)} <span style="color:#94a3b8;font-size:9px;">(${esc(p.entry_slip_bps || '5')}bp)</span></td>
                    <td class="b10-mono">$${fmtNum(p.mark_price)}</td>
                    <td class="b10-mono" style="color:#fb7185;">$${fmtNum(p.stop_loss)}</td>
                    <td class="b10-mono" style="color:#34d399;">$${fmtNum(p.take_profit)}</td>
                    <td class="b10-mono">$${Number(p.notional_usd || 50).toFixed(2)}</td>
                    <td class="b10-mono">${esc(p.hold_hours || '0.0')}h / ${p.max_hold_hours || 72}h</td>
                    <td class="b10-mono" style="color:${upnl >= 0 ? '#34d399' : '#fb7185'};">${esc(p.r_multiple || '0.00')}R</td>
                    <td class="b10-mono" style="font-weight:700;color:${upnl >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(upnl)} (${esc(p.unrealized_ret_pct || '0.00')}%)</td>
                    <td class="b10-mono" style="color:#f5c869;">${Number(p.consultant_acr || 0).toFixed(2)}</td>
                    <td>${p.ratchet_active ? '<span class="b10-pill b10-pill-go">+0.35R LOCKED</span>' : '<span class="b10-pill b10-pill-wait">ARMED @ +1.10R</span>'}</td>
                </tr>`;
            }).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'paper_trades') {
            const rows = st.paper_trades || [];
            const banner = `<div style="padding:8px 12px;background:rgba(16,185,129,0.12);border-bottom:1px solid rgba(52,211,153,0.28);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <span><strong style="color:#6ee7b7;">TRUTH-GRADE REALISTIC 4H PAPER LEDGER:</strong> Confirmed 4H close [-2] signals · Almgren-Chriss + spread slippage · 1H intrabar pessimistic SL tie-breaker · Hard TP cap · VIP0 fees + 8h funding drag.</span>
                <span class="b10-mono" style="color:#f5c869;">Closed: ${rows.length} · WR ${Number(st.win_rate_pct || 0).toFixed(1)}% · PF ${esc(st.profit_factor || '0.00')}×</span>
            </div>`;
            if (!rows.length) {
                body.innerHTML = banner + '<div class="b10-empty">No closed BOT-04 STORM V2 realistic paper trades yet. Active 24/7 daemon logs every settled 4H swing trade here with full fee, slippage, funding &amp; Quant Consultant attribution.</div>';
                return;
            }
            body.innerHTML = banner + `<table class="b10-table"><thead><tr>
                <th>Closed UTC</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Exit</th><th>Gross</th><th>VIP0 Fees</th><th>Slip + Fund</th><th>Net PnL</th><th>Alpha vs BTC</th><th>Hold</th><th>Exit Reason</th><th>Quant Consultant Reflection</th>
            </tr></thead><tbody>${rows.map((t) => {
                const net = Number(t.net_pnl_usd || 0);
                const sf = Number(t.slippage_usd || 0) + Number(t.funding_usd || 0);
                return `<tr>
                    <td class="b10-mono">${fmtUtcShort(t.closed_at_utc || t.exit_ts_ms)}</td>
                    <td class="b10-mono" style="font-weight:700;color:#ecfdf5;cursor:pointer;" onclick="window.selectBot04Symbol('${esc(t.symbol)}')">${esc(t.symbol)}</td>
                    <td><span class="b10-pill ${t.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.side)}</span></td>
                    <td class="b10-mono">$${fmtNum(t.entry_price)}</td>
                    <td class="b10-mono">$${fmtNum(t.exit_price)}</td>
                    <td class="b10-mono">${fmtUsdSigned(t.gross_pnl_usd)}</td>
                    <td class="b10-mono" style="color:#fda4af;">-$${Number(t.fees_usd || 0).toFixed(3)}</td>
                    <td class="b10-mono" style="color:#fda4af;">-$${sf.toFixed(3)}</td>
                    <td class="b10-mono" style="font-weight:700;color:${net >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(net)} (${esc(t.net_ret_pct)}%)</td>
                    <td class="b10-mono" style="color:#f5c869;">${Number(t.alpha_vs_btc_pct || 0) >= 0 ? '+' : ''}${esc(t.alpha_vs_btc_pct || '0.00')}%</td>
                    <td class="b10-mono">${esc(t.hold_hours || '--')}h</td>
                    <td><span class="b10-pill ${t.is_win ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.reason)}</span></td>
                    <td style="font-size:10px;color:#cbd5e1;max-width:300px;">${esc(t.lesson || t.root_cause || '')}</td>
                </tr>`;
            }).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'live_trades') {
            const lt = st.live_telemetry || {};
            const v2Live = lt.live_v2_closed_trades || [];
            const liveOpen = lt.live_open_positions || [];
            const hdr = `<div style="padding:8px 12px;background:rgba(15,23,42,0.85);border-bottom:1px solid rgba(52,211,153,0.28);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="b10-pill ${lt.aws_bridge_connected ? 'b10-pill-go' : 'b10-pill-wait'}">${lt.aws_bridge_connected ? 'AWS LIVE BRIDGE: CONNECTED' : 'AWS LIVE BRIDGE: STANDBY'}</span>
                    <span class="b10-pill" style="border-color:rgba(52,211,153,0.45);color:#6ee7b7;">INSTANCE: ${esc(lt.instance_tag || 'PC')} (Law #8 AWS-Only Real Execution)</span>
                    <span class="b10-mono" style="color:#94a3b8;">V2 Live Trades: <b style="color:#34d399;">${v2Live.length}</b> · Live Open: <b>${liveOpen.length}</b></span>
                </div>
            </div>`;
            if (!v2Live.length) {
                body.innerHTML = hdr + '<div class="b10-empty">Ready for AWS EC2 Live BOT-04 STORM V2 Telemetry Push (`/api/telemetry/push`). BOT-04 V1 had 0 live trades (passive clamp only); all future AWS live fills appear here automatically.</div>';
                return;
            }
            body.innerHTML = hdr + `<table class="b10-table"><thead><tr>
                <th>Closed UTC</th><th>Trade ID</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Exit</th><th>Notional</th><th>Fees</th><th>Net Realized PnL</th><th>Exit Reason</th>
            </tr></thead><tbody>${v2Live.map((t) => {
                const net = Number(t.net_pnl_usd || 0);
                return `<tr>
                    <td class="b10-mono">${fmtUtcShort(t.closed_at_utc)}</td>
                    <td class="b10-mono" style="color:#94a3b8;">${esc(t.trade_id)}</td>
                    <td class="b10-mono" style="font-weight:700;color:#ecfdf5;">${esc(t.symbol)}</td>
                    <td><span class="b10-pill ${t.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.side)}</span></td>
                    <td class="b10-mono">$${fmtNum(t.entry_price)}</td>
                    <td class="b10-mono">$${fmtNum(t.exit_price)}</td>
                    <td class="b10-mono">$${Number(t.notional_usd || 50).toFixed(2)}</td>
                    <td class="b10-mono" style="color:#fda4af;">-$${Number(t.fees_usd || 0).toFixed(3)}</td>
                    <td class="b10-mono" style="font-weight:700;color:${net >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(net)} (${esc(t.net_ret_pct)}%)</td>
                    <td><span class="b10-pill ${t.is_win ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.reason)}</span></td>
                </tr>`;
            }).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'golden') {
            const rows = st.golden_assets || [];
            const dp = st.darwin_push || {};
            const banner = `<div style="padding:8px 12px;background:rgba(245,200,105,0.10);border-bottom:1px solid rgba(245,200,105,0.30);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <span><strong style="color:#fde68a;">★ STORM-SURGE GOLDEN ASSETS → DARWIN ARENA FEED:</strong> Top verified 4H Trend-Momentum leaders scored by Dreiss Laminar Purity + Wilder ADX + Kaufman ER10 + Quant Consultant ACR.</span>
                <div style="display:flex;align-items:center;gap:8px;">
                    <span class="b10-mono" style="color:#34d399;">Admitted: ${(dp.admitted || []).length} · Last Push: ${fmtUtcShort(dp.pushed_at_utc)}</span>
                    <button type="button" class="b10-btn b10-btn-primary" onclick="window.bot04PushGolden()">Push Golden → Darwin Now</button>
                </div>
            </div>`;
            if (!rows.length) {
                body.innerHTML = banner + '<div class="b10-empty">No symbols currently above Golden Asset threshold.</div>';
                return;
            }
            const admittedSet = new Set(dp.admitted || []);
            body.innerHTML = banner + `<table class="b10-table"><thead><tr>
                <th>Rank</th><th>Golden Asset</th><th>Golden Score</th><th>Bias</th><th>CHOP14</th><th>ADX14</th><th>Vortex</th><th>Consultant ACR</th><th>Price</th><th>24h Turnover</th><th>Darwin Status</th>
            </tr></thead><tbody>${rows.map((g, idx) => `<tr>
                <td class="b10-mono">#${idx + 1}</td>
                <td class="b10-mono" style="font-weight:700;color:#fde68a;cursor:pointer;" onclick="window.selectBot04Symbol('${esc(g.symbol)}')">★ ${esc(g.symbol)}</td>
                <td class="b10-mono" style="font-weight:700;color:#f5c869;">${Number(g.golden_score || 0).toFixed(4)}</td>
                <td><span class="b10-pill ${g.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(g.side)}</span></td>
                <td class="b10-mono" style="color:${Number(g.chop_14 || 60) <= 52 ? '#34d399' : '#cbd5e1'};">${Number(g.chop_14 || 0).toFixed(1)}</td>
                <td class="b10-mono">${Number(g.adx_14 || 0).toFixed(1)}</td>
                <td class="b10-mono">${Number(g.vortex_ratio || 1).toFixed(2)}×</td>
                <td class="b10-mono" style="color:#34d399;">${Number(g.consultant_acr || 0).toFixed(3)}</td>
                <td class="b10-mono">$${fmtNum(g.price)}</td>
                <td class="b10-mono">$${(Number(g.turnover_24h_usd || 0) / 1e6).toFixed(1)}M</td>
                <td><span class="b10-pill ${admittedSet.has(g.symbol) ? 'b10-pill-go' : 'b10-pill-wait'}">${admittedSet.has(g.symbol) ? 'SYNCED IN DARWIN' : 'QUEUED'}</span></td>
            </tr>`).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'audit') {
            const rows = st.watchlist || [];
            body.innerHTML = `<table class="b10-table"><thead><tr>
                <th>Symbol</th><th>Verdict</th><th>Gates</th><th>SuperTrend</th><th>CHOP14 / ER10</th><th>ADX14 / DI</th><th>Vortex</th><th>RS 24h</th><th>Consultant ACR</th><th>Primary Veto / Bull Thesis</th>
            </tr></thead><tbody>${rows.map((r) => `<tr>
                <td class="b10-mono" style="font-weight:700;color:#ecfdf5;cursor:pointer;" onclick="window.selectBot04Symbol('${esc(r.symbol)}')">${r.is_golden_asset ? '★ ' : ''}${esc(r.symbol)}</td>
                <td><span class="b10-pill ${r.approved ? 'b10-pill-go' : (r.is_golden_asset ? 'b10-pill-wait' : 'b10-pill-veto')}">${r.approved ? `${esc(r.side)} GO` : (r.is_golden_asset ? 'GOLDEN' : 'VETO')}</span></td>
                <td class="b10-mono">${r.gates_passed}/${r.gates_total}</td>
                <td class="b10-mono" style="color:${Number(r.supertrend_dir) === 1 ? '#34d399' : '#fb7185'};">${Number(r.supertrend_dir) === 1 ? 'BULL' : 'BEAR'}</td>
                <td class="b10-mono">${Number(r.chop_14 || 0).toFixed(1)} / ${Number(r.er_10 || 0).toFixed(2)}</td>
                <td class="b10-mono">${Number(r.adx_14 || 0).toFixed(1)} / ${Number(r.di_spread || 0).toFixed(1)}</td>
                <td class="b10-mono">${Number(r.vortex_ratio || 1).toFixed(2)}×</td>
                <td class="b10-mono">${esc(r.rs_24h_pct)}%</td>
                <td class="b10-mono" style="color:#f5c869;font-weight:700;">${Number(r.consultant_acr || 0).toFixed(3)}</td>
                <td style="font-size:10px;color:${r.approved ? '#34d399' : '#fda4af'};max-width:310px;">${esc(r.approved ? r.bull_thesis : r.veto_reason)}</td>
            </tr>`).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'knobs') {
            const k = st.knobs || {};
            const cds = st.cooldowns || [];
            const fields = [
                ['supertrend_period', 'SuperTrend ATR Period', k.supertrend_period],
                ['supertrend_mult', 'SuperTrend ATR Multiplier', k.supertrend_mult],
                ['max_chop_14', 'Max Dreiss CHOP(14)', k.max_chop_14],
                ['btc_max_chop_14', 'Max BTC 4H CHOP(14)', k.btc_max_chop_14],
                ['min_er_10', 'Min Kaufman ER(10)', k.min_er_10],
                ['min_adx_14', 'Min Wilder ADX(14)', k.min_adx_14],
                ['min_di_spread', 'Min |+DI - -DI| Spread', k.min_di_spread],
                ['min_vortex_ratio', 'Min Vortex VI Ratio', k.min_vortex_ratio],
                ['breadth_long_pct', '4H Breadth Long Min (%)', k.breadth_long_pct],
                ['breadth_short_pct', '4H Breadth Short Max (%)', k.breadth_short_pct],
                ['min_acr_score', 'Min Quant Consultant ACR', k.min_acr_score],
                ['sl_atr_mult', 'Stop-Loss (×4H ATR14)', k.sl_atr_mult],
                ['tp_atr_mult', 'Take-Profit (×4H ATR14)', k.tp_atr_mult],
                ['be_ratchet_r', 'Chandelier Trigger (+R)', k.be_ratchet_r],
                ['ratchet_lock_r', 'Locked Cushion (+R)', k.ratchet_lock_r],
                ['trail_atr_mult', 'Chandelier Trail (×4H ATR)', k.trail_atr_mult],
                ['max_hold_hours', '4H Swing Max Hold (h)', k.max_hold_hours],
                ['max_slots', 'Max Concurrent Slots', k.max_slots],
                ['paper_notional_usd', 'Paper Notional ($50 Cap)', k.paper_notional_usd],
                ['golden_score_threshold', 'Golden Asset Darwin Score', k.golden_score_threshold],
            ];
            body.innerHTML = `<div style="padding:12px;">
                <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(195px,1fr));gap:10px;">
                    ${fields.map(([id, lbl, val]) => `<div style="background:rgba(15,23,42,0.7);border:1px solid rgba(52,211,153,0.28);border-radius:6px;padding:7px 9px;">
                        <div style="font-size:10px;color:#cbd5e1;margin-bottom:4px;">${esc(lbl)}</div>
                        <input type="text" id="b04-knob-${id}" value="${esc(val)}" class="b10-mono" style="width:100%;background:#04100d;border:1px solid rgba(52,211,153,0.38);border-radius:4px;color:#f8fafc;padding:4px 6px;font-size:11px;">
                    </div>`).join('')}
                </div>
                <div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                    <button type="button" class="b10-btn b10-btn-primary" onclick="window.bot04SaveKnobs()">Apply &amp; Persist BOT-04 V2 Parameters</button>
                    <span class="b10-mono" style="font-size:10px;color:#94a3b8;">Active Cooldowns (${cds.length}): ${cds.length ? cds.map((c) => `${esc(c.symbol)} until ${fmtUtcShort(c.until_utc)}`).join(' · ') : 'None'}</span>
                </div>
            </div>`;
        }
    }

    function ensureInitialized() {
        loadLayout();
        bindSplitters();
        bindChartZoomAndHover();
        applyLayout();
    }

    async function fetchState() {
        try {
            const res = await fetch('/api/bot04/state', { cache: 'no-store' });
            if (!res.ok) return;
            const data = await res.json();
            const st = data.state || data;
            b04State.snapshot = st;
            renderScoreboard(st);
            renderWatchlist(st);
            renderTabs(st);
            if (!b04State.detail && st.watchlist && st.watchlist.length) {
                const initSym = st.top_go_symbol || st.top_golden_symbol || st.watchlist[0].symbol || 'BNBUSDT';
                b04State.selectedSymbol = initSym;
                await loadSymbolDetail(initSym);
            }
        } catch (_) {}
    }

    async function loadSymbolDetail(symbol) {
        const sym = String(symbol || b04State.selectedSymbol || 'BNBUSDT').toUpperCase();
        b04State.selectedSymbol = sym;
        try {
            const res = await fetch(`/api/bot04/symbol/${encodeURIComponent(sym)}?chart_tf=${encodeURIComponent(b04State.chartTf)}`, { cache: 'no-store' });
            if (!res.ok) return;
            const det = await res.json();
            if (!det || !det.success) return;
            b04State.detail = det;
            b04State.lockedMainY = null;
            renderHeroAndGates(b04State.replayData || det);
            if (b04State.snapshot) renderWatchlist(b04State.snapshot);
            redrawCharts();
            connectKlineWs();
        } catch (_) {}
    }

    window.enterBot04Dash = function () {
        b04State.active = true;
        ensureInitialized();
        fetchState();
        loadSymbolDetail(b04State.selectedSymbol);
        if (b04State.pollTimer) clearInterval(b04State.pollTimer);
        b04State.pollTimer = setInterval(() => { if (b04State.active) fetchState(); }, 15000);
    };

    window.leaveBot04Dash = function () {
        b04State.active = false;
        if (b04State.pollTimer) { clearInterval(b04State.pollTimer); b04State.pollTimer = null; }
        closeKlineWs();
    };

    window.selectBot04Symbol = function (sym) {
        ensureInitialized();
        b04State.replayData = null;
        if ($('b04-btn-replay-clr')) $('b04-btn-replay-clr').style.display = 'none';
        loadSymbolDetail(sym);
    };

    window.bot04SetTf = function (tf) {
        b04State.chartTf = tf;
        ['1h', '4h', '1d'].forEach((x) => {
            const el = $(`b04-tf-${x}`);
            if (el) el.classList.toggle('active', x === tf);
        });
        loadSymbolDetail(b04State.selectedSymbol);
    };

    window.bot04ToggleOpt = function (key) {
        b04State.opts[key] = !b04State.opts[key];
        const map = { ribbon: 'b04-tog-ribbon', supertrend: 'b04-tog-st', thrusts: 'b04-tog-thr', bracket: 'b04-tog-bracket' };
        const btn = $(map[key]);
        if (btn) btn.classList.toggle('active', b04State.opts[key]);
        b04State.lockedMainY = null;
        redrawCharts();
    };

    window.bot04ResetZoom = function () {
        if (window.KronosTvZoom && window.KronosTvZoom.resetState) {
            window.KronosTvZoom.resetState(b04State.mainView);
            window.KronosTvZoom.resetState(b04State.subView);
        } else {
            b04State.mainView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
            b04State.subView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        }
        b04State.lockedMainY = null;
        updateZoomResetBtn();
        redrawCharts();
    };

    window.bot04SetTab = function (tab) {
        b04State.activeTab = tab;
        ['positions', 'paper_trades', 'live_trades', 'golden', 'audit', 'knobs'].forEach((t) => {
            const el = $(`b04-tab-${t}`);
            if (el) el.classList.toggle('active', t === tab);
        });
        if (b04State.snapshot) renderTabs(b04State.snapshot);
    };

    window.bot04RunScan = async function () {
        const btn = $('b04-btn-scan');
        if (btn) btn.textContent = 'Scanning...';
        try {
            const res = await fetch('/api/bot04/scan', { method: 'POST' });
            const data = await res.json();
            if (data && data.state) {
                b04State.snapshot = data.state;
                renderScoreboard(data.state);
                renderWatchlist(data.state);
                renderTabs(data.state);
            }
            await loadSymbolDetail(b04State.selectedSymbol);
            toast('success', 'BOT-04 STORM V2 scan & Darwin Golden Asset sync completed');
        } catch (_) {
            toast('error', 'BOT-04 scan error');
        } finally {
            if (btn) btn.textContent = 'Run Scan';
        }
    };

    window.bot04PushGolden = async function () {
        try {
            const res = await fetch('/api/bot04/push-golden', { method: 'POST' });
            const data = await res.json();
            if (data && data.state) {
                b04State.snapshot = data.state;
                renderScoreboard(data.state);
                renderTabs(data.state);
            }
            const cnt = (data && data.darwin_push && (data.darwin_push.admitted || []).length) || 0;
            toast('success', `Promoted ${cnt} Storm-Surge Golden Assets into Darwin Arena`);
        } catch (_) {
            toast('error', 'Failed to push Golden Assets to Darwin');
        }
    };

    async function postControl(payload, okMsg) {
        const res = await fetch('/api/bot04/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (data && data.state) {
            b04State.snapshot = data.state;
            renderScoreboard(data.state);
            renderWatchlist(data.state);
            renderTabs(data.state);
        }
        if (okMsg || (data && data.message)) toast('success', okMsg || data.message);
    }

    window.bot04ToggleAuto = function () {
        const cur = Boolean(b04State.snapshot && b04State.snapshot.auto_trade);
        postControl({ action: 'auto_trade', enabled: !cur });
    };
    window.bot04FlattenAll = function () { postControl({ action: 'flatten' }, 'Flattened open BOT-04 paper positions'); };
    window.bot04ResetCooldowns = function () { postControl({ action: 'reset_cooldowns' }); };
    window.bot04ResetPaper = function () { postControl({ action: 'reset_paper' }); };

    window.bot04PaperOrder = async function () {
        try {
            const res = await fetch('/api/bot04/paper-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: b04State.selectedSymbol, manual_override: false }),
            });
            const data = await res.json();
            if (data && data.state) {
                b04State.snapshot = data.state;
                renderScoreboard(data.state);
                renderWatchlist(data.state);
                renderTabs(data.state);
            }
            toast(data && data.success ? 'success' : 'warning', (data && data.message) || 'Paper order evaluated');
        } catch (_) {}
    };

    window.bot04SaveKnobs = function () {
        const ids = [
            'supertrend_period', 'supertrend_mult', 'max_chop_14', 'btc_max_chop_14', 'min_er_10',
            'min_adx_14', 'min_di_spread', 'min_vortex_ratio', 'breadth_long_pct', 'breadth_short_pct',
            'min_acr_score', 'sl_atr_mult', 'tp_atr_mult', 'be_ratchet_r', 'ratchet_lock_r',
            'trail_atr_mult', 'max_hold_hours', 'max_slots', 'paper_notional_usd', 'golden_score_threshold',
        ];
        const knobs = {};
        ids.forEach((k) => { const el = $(`b04-knob-${k}`); if (el) knobs[k] = el.value; });
        postControl({ action: 'knobs', knobs });
    };

    window.bot04RunReplay = async function () {
        const inp = $('b04-replay-date');
        const anchor = inp && inp.value ? inp.value.trim() : '';
        if (!anchor) { toast('warning', 'Enter an ISO UTC timestamp (e.g. 2026-12-10T08:00Z)'); return; }
        try {
            const res = await fetch('/api/bot04/replay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: b04State.selectedSymbol, anchor_utc: anchor }),
            });
            const data = await res.json();
            if (!data || !data.success) { toast('error', (data && data.error) || 'Replay failed'); return; }
            b04State.replayData = data;
            b04State.lockedMainY = null;
            closeKlineWs();
            if ($('b04-btn-replay-clr')) $('b04-btn-replay-clr').style.display = 'inline-block';
            renderHeroAndGates(data);
            redrawCharts();
            connectKlineWs();
        } catch (_) {}
    };

    window.bot04ClearReplay = function () {
        b04State.replayData = null;
        b04State.lockedMainY = null;
        if ($('b04-btn-replay-clr')) $('b04-btn-replay-clr').style.display = 'none';
        if (b04State.detail) renderHeroAndGates(b04State.detail);
        redrawCharts();
        connectKlineWs();
    };

    window.addEventListener('resize', () => { if (b04State.active) redrawCharts(); });
})();
