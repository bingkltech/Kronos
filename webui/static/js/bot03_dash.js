/* ============================================================================
 * BOT-03 · MACRO V2 — Sovereign 1H Volatility-Squeeze, Carry & Quant Consultant
 * Exclusive Chart & Dual-Ledger Architecture (#view-bot03 / /bot03):
 *   Main Canvas (#b03-main-canvas):
 *     - Live Binance Futures candles (Zero-REST @kline WS + Causal 1h Replay)
 *     - 12-Hour Volatility-Squeeze Box Corridor (box_hi / box_lo coil envelope)
 *     - Macro Spine Ribbon (1h EMA20 gold, 1h EMA50 violet, 24h VWAP cyan dashed)
 *     - Squeeze Ignition Callouts (▲ SQZ GO / ▼ SQZ BRK)
 *     - Prev-Day Volume Profile (pPOC / pVAH / pVAL)
 *     - V2 Risk Bracket (2.0× ATR SL / 3.6× ATR TP / +1.15R (+0.40R Lock) Trail)
 *   Sub-Chart (#b03-sub-canvas):
 *     - Volatility Compression VC = ATR6/ATR24 (violet curve + <=0.98 Squeeze Zone)
 *     - Quant Consultant ACR Conviction Score (gold curve + >=0.55 hurdle)
 *     - 1H Executed Taker Delta% Histogram (emerald/rose)
 *   Dedicated Tables:
 *     - Active Positions | Paper Trades (Near-Realistic) | Live Trades (AWS & Archive)
 *     - Golden Assets -> Darwin Bridge | 8-Gate & Consultant Audit | V2 Parameters
 * ============================================================================ */
(function () {
    'use strict';

    const LAYOUT_STORAGE_KEY = 'b03_macro_v2_layout_v1';
    const DEFAULT_LAYOUT = {
        wlWidth: 330,
        mainHeight: 360,
        subHeight: 162,
        tableHeight: 330,
    };

    const b03State = {
        active: false,
        selectedSymbol: 'ETHUSDT',
        chartTf: '1h',
        activeTab: 'paper_trades',
        showV1LiveArchive: true,
        snapshot: null,
        detail: null,
        replayData: null,
        pollTimer: null,
        klineWs: null,
        klineWsKey: '',
        opts: {
            ribbon: true,
            squeezeBox: true,
            ignitions: true,
            poc: true,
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
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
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
        if (typeof val === 'string' && val.includes('T')) {
            return val.replace('T', ' ').slice(5, 16) + 'Z';
        }
        const raw = Number(val || 0);
        if (!raw) return '--';
        const ms = raw > 1e11 ? raw : raw * 1000;
        return new Date(ms).toISOString().replace('T', ' ').slice(5, 16) + 'Z';
    }

    function toast(type, msg) {
        if (typeof window.showStatus === 'function') {
            window.showStatus(type, msg);
        }
    }

    // -----------------------------------------------------------------
    // Layout & Draggable Splitters
    // -----------------------------------------------------------------
    function loadLayout() {
        try {
            const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
            if (raw) b03State.layout = { ...DEFAULT_LAYOUT, ...JSON.parse(raw) };
        } catch (_) {}
    }

    function saveLayout() {
        try {
            localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(b03State.layout));
        } catch (_) {}
    }

    function applyLayout() {
        const root = $('view-bot03');
        const wl = $('b03-watchlist');
        const tabBody = $('b03-tab-body');
        const w = Math.max(230, Math.min(560, Math.round(Number(b03State.layout.wlWidth || DEFAULT_LAYOUT.wlWidth))));
        const mh = Math.max(210, Math.min(680, Math.round(Number(b03State.layout.mainHeight || DEFAULT_LAYOUT.mainHeight))));
        const sh = Math.max(105, Math.min(340, Math.round(Number(b03State.layout.subHeight || DEFAULT_LAYOUT.subHeight))));
        const th = Math.max(180, Math.min(760, Math.round(Number(b03State.layout.tableHeight || DEFAULT_LAYOUT.tableHeight))));
        b03State.layout = { wlWidth: w, mainHeight: mh, subHeight: sh, tableHeight: th };
        if (root) {
            root.style.setProperty('--b10-wl-w', `${w}px`);
            root.style.setProperty('--b10-table-h', `${th}px`);
        }
        if (wl) wl.style.maxHeight = `${mh + sh + 140}px`;
        if (tabBody) tabBody.style.height = `${th}px`;
        redrawCharts();
    }

    function bindSplitters() {
        if (b03State.splittersBound) return;
        const c1 = $('b03-split-cols');
        if (!c1) return;
        b03State.splittersBound = true;

        function wireDrag(elId, axis, key, minV, maxV, defaultV) {
            const el = $(elId);
            if (!el) return;
            const startDrag = (ev) => {
                ev.preventDefault();
                const pt = ev.touches ? ev.touches[0] : ev;
                const startPos = axis === 'x' ? pt.clientX : pt.clientY;
                const startVal = Number(b03State.layout[key] || defaultV);
                el.classList.add('dragging');
                document.body.classList.add('b10-resizing');
                const onMove = (me) => {
                    const mp = me.touches ? me.touches[0] : me;
                    const delta = (axis === 'x' ? mp.clientX : mp.clientY) - startPos;
                    b03State.layout[key] = Math.max(minV, Math.min(maxV, Math.round(startVal + delta)));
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
            el.addEventListener('dblclick', () => {
                b03State.layout[key] = defaultV;
                applyLayout();
                saveLayout();
            });
        }

        wireDrag('b03-split-cols', 'x', 'wlWidth', 230, 560, DEFAULT_LAYOUT.wlWidth);
        wireDrag('b03-split-main', 'y', 'mainHeight', 210, 680, DEFAULT_LAYOUT.mainHeight);
        wireDrag('b03-split-sub', 'y', 'subHeight', 105, 340, DEFAULT_LAYOUT.subHeight);
        wireDrag('b03-split-table', 'y', 'tableHeight', 180, 760, DEFAULT_LAYOUT.tableHeight);
    }

    // -----------------------------------------------------------------
    // Interactive TradingView Pan / Zoom + Crosshair Binding
    // -----------------------------------------------------------------
    function updateZoomResetBtn() {
        const btn = $('b03-btn-zoom-reset');
        if (!btn) return;
        const mv = b03State.mainView;
        const zoomed = Math.abs((mv.xZoom || 1) - 1) > 0.02 || Math.abs((mv.yZoom || 1) - 1) > 0.02 || Math.abs(mv.xPanSlots || 0) > 0.3 || Math.abs(mv.yPanFrac || 0) > 0.01;
        btn.textContent = zoomed ? `${(mv.xZoom || 1).toFixed(1)}× Reset` : '1.0× Fit';
        btn.classList.toggle('active', zoomed);
    }

    function bindChartZoomAndHover() {
        if (b03State.zoomBound) return;
        const mainC = $('b03-main-canvas');
        const subC = $('b03-sub-canvas');
        if (!mainC || !subC) return;
        b03State.zoomBound = true;

        if (window.KronosTvZoom) {
            window.KronosTvZoom.attach(mainC, {
                state: b03State.mainView,
                getMeta: () => b03State.mainMeta,
                isEnabled: () => Boolean(b03State.detail || b03State.replayData),
                onChange: () => {
                    b03State.subView.xZoom = b03State.mainView.xZoom;
                    b03State.subView.xPanSlots = b03State.mainView.xPanSlots;
                    updateZoomResetBtn();
                    redrawCharts();
                },
            });
            window.KronosTvZoom.attach(subC, {
                state: b03State.subView,
                getMeta: () => b03State.subMeta,
                isEnabled: () => Boolean(b03State.detail || b03State.replayData),
                onChange: () => {
                    b03State.mainView.xZoom = b03State.subView.xZoom;
                    b03State.mainView.xPanSlots = b03State.subView.xPanSlots;
                    updateZoomResetBtn();
                    redrawCharts();
                },
            });
        }

        const tip = $('b03-crosshair-tip');
        mainC.addEventListener('mousemove', (ev) => {
            const meta = b03State.mainMeta;
            const det = b03State.replayData || b03State.detail;
            if (!meta || !det || !det.candles || !det.candles.length) return;
            const rect = mainC.getBoundingClientRect();
            const mx = ev.clientX - rect.left;
            if (mx < meta.padL || mx > meta.padL + meta.cw) {
                b03State.hoverIdx = -1;
                if (tip) tip.style.display = 'none';
                redrawCharts();
                return;
            }
            const rightX = meta.padL + meta.cw;
            const pan = Number((b03State.mainView && b03State.mainView.xPanSlots) || 0);
            const rawIdx = Math.round((meta.totalSlots - 1) - pan - ((rightX - mx) / Math.max(0.5, meta.stepX)));
            const idx = Math.max(0, Math.min(det.candles.length - 1, rawIdx));
            b03State.hoverIdx = idx;
            const c = det.candles[idx];
            const ov = det.overlays || {};
            const vc = (ov.vc_ratio && ov.vc_ratio[idx] != null) ? Number(ov.vc_ratio[idx]).toFixed(2) : '--';
            const acr = (ov.acr_curve && ov.acr_curve[idx] != null) ? Number(ov.acr_curve[idx]).toFixed(2) : '--';
            if (tip && c) {
                tip.style.display = 'block';
                tip.innerHTML = `${fmtUtcShort(c.ot)} · O:${fmtNum(c.o)} H:${fmtNum(c.h)} L:${fmtNum(c.l)} C:<b>${fmtNum(c.c)}</b> · VC:<span style="color:#c084fc">${vc}</span> · ACR:<span style="color:#f5c869">${acr}</span> · Δ:${Number(c.dr_pct || 0) >= 0 ? '+' : ''}${Number(c.dr_pct || 0).toFixed(1)}%`;
            }
            redrawCharts();
        });
        mainC.addEventListener('mouseleave', () => {
            b03State.hoverIdx = -1;
            if (tip) tip.style.display = 'none';
            redrawCharts();
        });
    }

    // -----------------------------------------------------------------
    // Live Zero-REST Binance Futures @kline WebSocket Stream
    // -----------------------------------------------------------------
    function closeKlineWs() {
        if (b03State.klineWs) {
            try { b03State.klineWs.onclose = null; b03State.klineWs.close(); } catch (_) {}
            b03State.klineWs = null;
        }
        b03State.klineWsKey = '';
    }

    function connectKlineWs() {
        const pill = $('b03-ws-pill');
        if (!b03State.active || b03State.replayData) {
            closeKlineWs();
            if (pill) {
                pill.textContent = b03State.replayData ? 'REPLAY MODE' : 'WS: IDLE';
                pill.className = 'b10-pill b10-pill-wait';
            }
            return;
        }
        const sym = String(b03State.selectedSymbol || 'ETHUSDT').toLowerCase();
        const tf = b03State.chartTf || '1h';
        const key = `${sym}@kline_${tf}`;
        if (b03State.klineWs && b03State.klineWsKey === key && b03State.klineWs.readyState <= 1) return;

        closeKlineWs();
        b03State.klineWsKey = key;
        try {
            const ws = new WebSocket(`wss://fstream.binance.com/ws/${key}`);
            b03State.klineWs = ws;
            ws.onopen = () => {
                if (pill) { pill.textContent = `WS LIVE · ${tf}`; pill.className = 'b10-pill b10-pill-go'; }
            };
            ws.onmessage = (ev) => {
                if (!b03State.detail || !b03State.detail.candles || !b03State.detail.candles.length) return;
                try {
                    const msg = JSON.parse(ev.data);
                    const k = msg && msg.k;
                    if (!k) return;
                    const ot = Number(k.t);
                    const o = Number(k.o), h = Number(k.h), l = Number(k.l), c = Number(k.c), v = Number(k.v);
                    const tbv = Number(k.V || v * 0.5);
                    const dr = v > 0 ? (((2 * tbv - v) / v) * 100) : 0;
                    const arr = b03State.detail.candles;
                    const last = arr[arr.length - 1];
                    if (last && last.ot === ot) {
                        last.o = o; last.h = h; last.l = l; last.c = c; last.v = v; last.dr_pct = dr;
                    } else if (!last || ot > last.ot) {
                        arr.push({ ot, o, h, l, c, v, dr_pct: dr });
                        if (arr.length > 220) arr.shift();
                    }
                    if ($('b03-hv-spot')) $('b03-hv-spot').textContent = `$${fmtNum(c)}`;
                    redrawCharts();
                } catch (_) {}
            };
            ws.onclose = () => {
                if (pill) { pill.textContent = 'WS: RECONNECT'; pill.className = 'b10-pill b10-pill-wait'; }
                if (b03State.active && !b03State.replayData) {
                    setTimeout(() => { if (b03State.active) connectKlineWs(); }, 3500);
                }
            };
        } catch (_) {}
    }

    // -----------------------------------------------------------------
    // Scoreboard, Watchlist & Hero Strip Renderers
    // -----------------------------------------------------------------
    function renderScoreboard(st) {
        if (!st) return;
        const badge = $('b03-status-badge');
        const autoBtn = $('b03-btn-auto');
        if (badge) {
            badge.className = st.auto_trade ? 'b10-pill b10-pill-go' : 'b10-pill b10-pill-wait';
            badge.textContent = st.auto_trade ? '24/7 AUTO-PAPER · ACTIVE' : 'STANDBY · PAPER PAUSED';
        }
        if (autoBtn) {
            autoBtn.textContent = st.auto_trade ? 'Pause Auto-Paper' : 'Start Auto-Paper';
            autoBtn.className = st.auto_trade ? 'b10-btn b10-btn-danger' : 'b10-btn b10-btn-green';
        }

        const f = st.forest || {};
        const forestPill = $('b03-forest-pill');
        if (forestPill) {
            const reg = String(f.macro_regime || 'UNKNOWN');
            const isBull = reg.includes('BULL');
            const isBear = reg.includes('BEAR');
            forestPill.className = isBull ? 'b10-pill b10-pill-go' : (isBear ? 'b10-pill b10-pill-veto' : 'b10-pill b10-pill-wait');
            forestPill.textContent = `FOREST: ${reg} (${f.breadth_pct || '50.0'}% > EMA50)`;
        }

        const eq = Number(st.paper_equity_usd || 200);
        const initEq = Number(st.initial_equity_usd || 200);
        const netPnl = eq - initEq;
        const roi = initEq > 0 ? (netPnl / initEq) * 100 : 0;
        if ($('b03-sc-equity')) $('b03-sc-equity').textContent = `$${eq.toFixed(2)}`;
        if ($('b03-sc-pnl')) {
            const el = $('b03-sc-pnl');
            el.textContent = `${fmtUsdSigned(netPnl)} (${roi >= 0 ? '+' : ''}${roi.toFixed(2)}%) · Realistic Friction`;
            el.style.color = netPnl > 0 ? '#34d399' : (netPnl < 0 ? '#fb7185' : '#94a3b8');
        }

        if ($('b03-sc-wl')) $('b03-sc-wl').textContent = `${st.win_count || 0}W - ${st.loss_count || 0}L (${Number(st.win_rate_pct || 0).toFixed(1)}%)`;
        if ($('b03-sc-pf')) {
            const maxS = (st.knobs && st.knobs.max_slots) || 2;
            $('b03-sc-pf').textContent = `PF ${Number(st.profit_factor || 0).toFixed(2)}× · Open ${(st.open_positions || []).length}/${maxS} · 16h Runner`;
        }

        if ($('b03-sc-forest')) {
            const el = $('b03-sc-forest');
            const reg = String(f.macro_regime || '--');
            el.textContent = `${f.breadth_pct || '50'}% BREADTH`;
            el.style.color = reg.includes('BULL') ? '#34d399' : (reg.includes('BEAR') ? '#fb7185' : '#c084fc');
        }
        if ($('b03-sc-forest-sub')) {
            $('b03-sc-forest-sub').textContent = `${f.macro_regime || 'SCANNING'} · Disp ${f.dispersion_12h_pct || '0.00'}% · BTC $${fmtNum(f.btc_price)}`;
        }

        const dw = st.darwin_summary || {};
        if ($('b03-sc-darwin')) $('b03-sc-darwin').textContent = `${st.golden_count || 0} GOLDEN → DARWIN`;
        if ($('b03-sc-darwin-sub')) {
            $('b03-sc-darwin-sub').textContent = `${dw.non_chop || 0} Non-Chop · ${dw.chop_shielded || 0} Toxic Shielded`;
        }

        if ($('b03-sc-squeeze')) {
            const sq = Number(st.squeeze_count || 0);
            $('b03-sc-squeeze').textContent = `${sq} COIL${sq === 1 ? '' : 'S'}`;
        }
        if ($('b03-sc-squeeze-sub')) {
            $('b03-sc-squeeze-sub').textContent = st.top_golden_symbol ? `Top Golden: ${st.top_golden_symbol}` : 'Scanning 12h Volatility Coils';
        }

        if ($('b03-sc-go')) {
            const g = Number(st.go_count || 0);
            const lt = st.live_telemetry || {};
            const liveOpen = (lt.live_open_positions || []).length;
            $('b03-sc-go').textContent = `${g} V2 GO · ${liveOpen} LIVE`;
            $('b03-sc-go').style.color = g > 0 ? '#34d399' : '#c084fc';
        }
        if ($('b03-sc-go-sub')) {
            const lt = st.live_telemetry || {};
            $('b03-sc-go-sub').textContent = lt.aws_bridge_connected
                ? `AWS Live Bridge: ONLINE ($${lt.live_wallet_usd || '--'})`
                : 'PC Sandbox (Law #8: AWS Exclusive Live)';
        }

        // Update tab badges
        if ($('b03-tab-positions')) $('b03-tab-positions').textContent = `Active Positions (${(st.open_positions || []).length})`;
        if ($('b03-tab-paper_trades')) $('b03-tab-paper_trades').textContent = `Paper Trades (${(st.paper_trades || []).length})`;
        const lt = st.live_telemetry || {};
        const lCnt = (lt.live_v2_closed_trades || []).length + (b03State.showV1LiveArchive ? ((lt.v1_historical_live_trades || []).length) : 0);
        if ($('b03-tab-live_trades')) $('b03-tab-live_trades').textContent = `Live Trades (${lCnt})`;
        if ($('b03-tab-golden')) $('b03-tab-golden').textContent = `Golden Assets → Darwin (${(st.golden_assets || []).length})`;
    }

    function renderWatchlist(st) {
        const box = $('b03-watchlist');
        const meta = $('b03-wl-meta');
        if (!box) return;
        const rows = (st && st.watchlist) || [];
        if (meta) meta.textContent = `${rows.length} Darwin perps`;
        if (!rows.length) {
            box.innerHTML = '<div class="b10-empty">Scanning 1H Volatility-Squeeze Coils & Golden Assets...</div>';
            return;
        }
        box.innerHTML = rows.map((r) => {
            const activeCls = r.symbol === b03State.selectedSymbol ? ' active' : '';
            const vc = Number(r.vc_ratio || 1);
            const acr = Number(r.consultant_acr || 0);
            const gScore = Number(r.golden_score || 0);
            let pillCls = 'b10-pill-veto';
            let pillTxt = `${r.gates_passed || 0}/8`;
            if (r.is_open) {
                pillCls = 'b10-pill-go';
                pillTxt = 'OPEN';
            } else if (r.approved) {
                pillCls = 'b10-pill-go';
                pillTxt = `${r.side} GO`;
            } else if (r.is_golden_asset) {
                pillCls = 'b10-pill-wait';
                pillTxt = '★ GOLDEN';
            } else if (r.in_cooldown) {
                pillCls = 'b10-pill-wait';
                pillTxt = 'CD';
            }
            const vcCol = vc <= 0.98 ? '#34d399' : '#94a3b8';
            return `<div class="b10-wl-row${activeCls}" onclick="window.selectBot03Symbol('${esc(r.symbol)}')">
                <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <span class="b10-mono" style="font-weight:700;color:#f3e8ff;">${r.is_golden_asset ? '★ ' : ''}${esc(r.symbol)}</span>
                    <span class="b10-mono" style="font-size:10.5px;color:#f5c869;font-weight:700;">ACR ${acr.toFixed(2)}</span>
                    <span class="b10-pill ${pillCls}" style="font-size:9px;padding:1px 6px;">${esc(pillTxt)}</span>
                </div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-top:3px;font-size:10px;color:#94a3b8;" class="b10-mono">
                    <span>$${fmtNum(r.live_price)}</span>
                    <span style="color:${vcCol};">VC ${vc.toFixed(2)} · Box ${Number(r.box_width_atr || 0).toFixed(1)}A</span>
                    <span style="color:#c084fc;">G:${gScore.toFixed(2)}</span>
                </div>
            </div>`;
        }).join('');
    }

    function renderHeroAndGates(det) {
        if (!det || !det.evaluation) return;
        const ev = det.evaluation;
        if ($('b03-chart-sym')) $('b03-chart-sym').textContent = `${det.symbol} · ${(det.chart_tf || '1h').toUpperCase()}${det.anchor_utc ? ' [CAUSAL REPLAY]' : ''}`;
        if ($('b03-hv-spot')) $('b03-hv-spot').textContent = `$${fmtNum(ev.live_price)}`;
        if ($('b03-hv-box')) {
            $('b03-hv-box').textContent = `${Number(ev.box_width_atr || 0).toFixed(2)}× ATR`;
            $('b03-hv-box').style.color = Number(ev.box_width_atr || 9) <= 4.2 ? '#34d399' : '#cbd5e1';
        }
        if ($('b03-hv-vc')) {
            const vc = Number(ev.vc_ratio || 1);
            $('b03-hv-vc').textContent = `${vc.toFixed(2)} · KER ${Number(ev.ker_12 || 0).toFixed(2)}`;
            $('b03-hv-vc').style.color = vc <= 0.98 ? '#34d399' : '#c084fc';
        }
        if ($('b03-hv-flow')) {
            const dr = Number(ev.bar_delta_pct || 0);
            $('b03-hv-flow').textContent = `${dr >= 0 ? '+' : ''}${dr.toFixed(1)}% · ${Number(ev.vol_multiple || 0).toFixed(2)}×V`;
            $('b03-hv-flow').style.color = Math.abs(dr) >= 4.0 ? '#34d399' : '#cbd5e1';
        }
        if ($('b03-hv-carry')) {
            $('b03-hv-carry').textContent = `${ev.carry_verdict || 'NEUTRAL'} (${Number(ev.funding_8h_pct || 0) >= 0 ? '+' : ''}${Number(ev.funding_8h_pct || 0).toFixed(3)}%)`;
            $('b03-hv-carry').style.color = ev.carry_verdict === 'FAVORABLE' ? '#34d399' : (ev.carry_verdict === 'PROHIBITIVE' ? '#fb7185' : '#e2e8f0');
        }
        if ($('b03-hv-acr')) {
            const acr = Number(ev.consultant_acr || 0);
            $('b03-hv-acr').textContent = `ACR ${acr.toFixed(3)}`;
            $('b03-hv-acr').style.color = acr >= 0.55 ? '#f5c869' : '#fb7185';
        }
        if ($('b03-hv-golden')) {
            const gs = Number(ev.golden_score || 0);
            $('b03-hv-golden').textContent = `${ev.is_golden_asset ? '★ ' : ''}${gs.toFixed(3)}`;
            $('b03-hv-golden').style.color = ev.is_golden_asset ? '#f5c869' : '#94a3b8';
        }
        if ($('b03-hv-verdict')) {
            $('b03-hv-verdict').innerHTML = ev.approved
                ? `<span class="b10-pill b10-pill-go">${esc(ev.side)} GO</span>`
                : (ev.is_golden_asset ? '<span class="b10-pill b10-pill-wait">★ GOLDEN WATCH</span>' : '<span class="b10-pill b10-pill-veto">VETO</span>');
        }
        if ($('b03-hv-veto-sub')) {
            $('b03-hv-veto-sub').textContent = ev.veto_reason || 'ALL 8 V2 GATES + CONSULTANT ACR PASSED';
        }

        const pillsEl = $('b03-veto-pills');
        const detEl = $('b03-veto-detail');
        if (pillsEl) {
            const gates = ev.gates || [];
            pillsEl.innerHTML = gates.length
                ? gates.map((g) => `<span class="b10-pill ${g.passed ? 'b10-pill-go' : 'b10-pill-veto'}" title="${esc(g.detail)}" style="font-size:9px;padding:1px 6px;">${g.passed ? '✓' : '✕'} ${esc(g.name)}</span>`).join('')
                : '<span class="b10-pill b10-pill-wait">AWAITING SCAN</span>';
        }
        if (detEl) {
            detEl.textContent = ev.approved
                ? `Consultant Thesis: ${ev.bull_thesis}`
                : (ev.veto_reason || '');
            detEl.style.color = ev.approved ? '#34d399' : '#fda4af';
        }
    }

    // -----------------------------------------------------------------
    // HiDPI Strategy-Aligned Main Chart & VC/ACR Sub-Chart
    // -----------------------------------------------------------------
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
        const startIdx = Math.max(0, Math.min(allLen - 1, rawStart));
        const endIdx = Math.max(startIdx + 1, Math.min(allLen, rawEnd));
        return { xZoom, xPanSlots, stepX, rightX, xOf, startIdx, endIdx };
    }

    function redrawMainChart() {
        const canvas = $('b03-main-canvas');
        if (!canvas) return;
        const { ctx, w, h } = setupHiDpi(canvas, b03State.layout.mainHeight);

        const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
        bgGrad.addColorStop(0, '#070514');
        bgGrad.addColorStop(1, '#0c0820');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, w, h);

        const det = b03State.replayData || b03State.detail;
        if (!det || !det.candles || !det.candles.length) {
            ctx.fillStyle = '#94a3b8';
            ctx.font = '12px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.fillText('Loading BOT-03 MACRO V2 1H Volatility-Squeeze Coils & Forest Spine...', w / 2, h / 2);
            return;
        }

        const allC = det.candles;
        const totalSlots = allC.length + 6;
        const ov = det.overlays || {};
        const vp = det.vp || null;
        const bp = det.bracket || null;

        const padL = 12, padR = 82, padT = 22, padB = 24;
        const cw = Math.max(60, w - padL - padR);
        const ch = Math.max(60, h - padT - padB);

        const mv = b03State.mainView || { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        const { stepX, xOf, startIdx, endIdx } = computeVisibleRange(totalSlots, allC.length, cw, padL, mv);
        const yZoom = Math.max(0.2, Math.min(12.0, Number(mv.yZoom || 1.0)));
        const yPanFrac = Number(mv.yPanFrac || 0.0);
        const isManualY = Math.abs(yZoom - 1.0) > 0.01 || Math.abs(yPanFrac) > 0.005;

        let minP = Infinity, maxP = -Infinity;
        if (isManualY && b03State.lockedMainY && b03State.lockedMainY.maxP > b03State.lockedMainY.minP) {
            minP = b03State.lockedMainY.minP;
            maxP = b03State.lockedMainY.maxP;
        } else {
            for (let i = startIdx; i < endIdx; i++) {
                const c = allC[i];
                if (!c) continue;
                if (c.l < minP) minP = c.l;
                if (c.h > maxP) maxP = c.h;
                if (b03State.opts.squeezeBox && ov.box_hi && ov.box_hi[i] != null) {
                    if (ov.box_hi[i] > maxP) maxP = ov.box_hi[i];
                    if (ov.box_lo[i] < minP) minP = ov.box_lo[i];
                }
                if (b03State.opts.ribbon && ov.ema50 && ov.ema50[i] != null) {
                    if (ov.ema50[i] > maxP) maxP = ov.ema50[i];
                    if (ov.ema50[i] < minP) minP = ov.ema50[i];
                }
            }
            if (b03State.opts.bracket && bp && (bp.is_active || (det.evaluation && det.evaluation.approved))) {
                minP = Math.min(minP, bp.sl, bp.tp, bp.entry);
                maxP = Math.max(maxP, bp.sl, bp.tp, bp.entry);
            }
            if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) { minP = 0; maxP = 1; }
            const padS = (maxP - minP) * 0.08;
            minP -= padS; maxP += padS;
            b03State.lockedMainY = { minP, maxP };
        }

        const midP = (maxP + minP) * 0.5;
        const zSpan = (maxP - minP) / yZoom;
        const yOff = yPanFrac * zSpan;
        const yMin = midP - zSpan * 0.5 + yOff;
        const yMax = midP + zSpan * 0.5 + yOff;
        const yOf = (p) => padT + ((yMax - p) / Math.max(1e-12, yMax - yMin)) * ch;

        b03State.mainMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots, startIdx, endIdx };

        // Right Y-Axis & Time-Axis Gutter
        ctx.fillStyle = isManualY ? 'rgba(192, 132, 252, 0.07)' : 'rgba(15, 23, 42, 0.38)';
        ctx.fillRect(padL + cw, padT, padR, ch);
        ctx.strokeStyle = 'rgba(192, 132, 252, 0.22)';
        ctx.beginPath();
        ctx.moveTo(padL + cw, padT); ctx.lineTo(padL + cw, padT + ch);
        ctx.moveTo(padL, padT + ch); ctx.lineTo(padL + cw, padT + ch);
        ctx.stroke();

        // Grid + Y labels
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

        // Clip plot region
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, cw, ch);
        ctx.clip();

        // 1. 12-Hour Volatility-Squeeze Box Envelope
        if (b03State.opts.squeezeBox && ov.box_hi && ov.box_lo) {
            ctx.fillStyle = 'rgba(192, 132, 252, 0.07)';
            ctx.beginPath();
            let started = false;
            for (let i = startIdx; i < endIdx; i++) {
                if (ov.box_hi[i] == null) continue;
                const x = xOf(i), y = yOf(ov.box_hi[i]);
                if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
            }
            for (let i = endIdx - 1; i >= startIdx; i--) {
                if (ov.box_lo[i] == null) continue;
                ctx.lineTo(xOf(i), yOf(ov.box_lo[i]));
            }
            if (started) { ctx.closePath(); ctx.fill(); }

            ctx.setLineDash([4, 3]);
            ctx.lineWidth = 1.2;
            ctx.strokeStyle = 'rgba(52, 211, 153, 0.65)';
            ctx.beginPath();
            started = false;
            for (let i = startIdx; i < endIdx; i++) {
                if (ov.box_hi[i] == null) continue;
                const x = xOf(i), y = yOf(ov.box_hi[i]);
                if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();

            ctx.strokeStyle = 'rgba(251, 113, 133, 0.65)';
            ctx.beginPath();
            started = false;
            for (let i = startIdx; i < endIdx; i++) {
                if (ov.box_lo[i] == null) continue;
                const x = xOf(i), y = yOf(ov.box_lo[i]);
                if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();
            ctx.setLineDash([]);
        }

        // 2. Macro Spine Ribbon (EMA20 gold, EMA50 violet, 24h VWAP cyan)
        if (b03State.opts.ribbon && ov.ema20 && ov.ema50) {
            const drawSeries = (arr, col, lw, dash) => {
                ctx.save();
                ctx.strokeStyle = col;
                ctx.lineWidth = lw;
                if (dash) ctx.setLineDash(dash);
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
            drawSeries(ov.ema20, '#f5c869', 1.7, null);
            drawSeries(ov.ema50, '#c084fc', 2.0, null);
            if (ov.vwap24) drawSeries(ov.vwap24, 'rgba(34, 211, 238, 0.85)', 1.3, [3, 3]);
        }

        // 3. Prev-Day Volume Profile (pPOC / pVAH / pVAL)
        if (b03State.opts.poc && vp && Number.isFinite(vp.poc)) {
            const yPoc = yOf(vp.poc);
            ctx.save();
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.78)';
            ctx.setLineDash([6, 4]);
            ctx.lineWidth = 1.3;
            ctx.beginPath(); ctx.moveTo(padL, yPoc); ctx.lineTo(padL + cw, yPoc); ctx.stroke();
            ctx.restore();
        }

        // 4. Active / Preview V2 Risk Bracket + +1.15R Profit-Cushion Ratchet
        if (b03State.opts.bracket && bp && Number.isFinite(bp.entry) && bp.entry > 0) {
            const xStart = Math.max(padL, xOf(Math.max(0, allC.length - 16)));
            const yE = yOf(bp.entry), ySl = yOf(bp.sl), yTp = yOf(bp.tp), yRt = yOf(bp.ratchet_trigger);
            ctx.fillStyle = 'rgba(52, 211, 153, 0.09)';
            ctx.fillRect(xStart, Math.min(yE, yTp), padL + cw - xStart, Math.abs(yTp - yE));
            ctx.fillStyle = 'rgba(251, 113, 133, 0.09)';
            ctx.fillRect(xStart, Math.min(yE, ySl), padL + cw - xStart, Math.abs(ySl - yE));

            const hLine = (yy, col, dash) => {
                ctx.save();
                ctx.strokeStyle = col; ctx.lineWidth = 1.4;
                if (dash) ctx.setLineDash(dash);
                ctx.beginPath(); ctx.moveTo(xStart, yy); ctx.lineTo(padL + cw, yy); ctx.stroke();
                ctx.restore();
            };
            hLine(yTp, '#34d399', null);
            hLine(yE, '#e2e8f0', [3, 3]);
            hLine(ySl, '#fb7185', null);
            hLine(yRt, '#f5c869', [5, 3]);
        }

        // 5. Candlesticks
        const barW = Math.max(2, Math.min(16, stepX * 0.68));
        for (let i = startIdx; i < endIdx; i++) {
            const c = allC[i];
            if (!c) continue;
            const x = xOf(i);
            const up = c.c >= c.o;
            const col = up ? '#34d399' : '#fb7185';
            ctx.strokeStyle = col;
            ctx.lineWidth = 1.1;
            ctx.beginPath(); ctx.moveTo(x, yOf(c.h)); ctx.lineTo(x, yOf(c.l)); ctx.stroke();
            const yo = yOf(c.o), yc = yOf(c.c);
            ctx.fillStyle = col;
            ctx.fillRect(x - barW / 2, Math.min(yo, yc), barW, Math.max(1.5, Math.abs(yc - yo)));
        }

        // 6. Squeeze Ignition Callout Markers
        if (b03State.opts.ignitions && Array.isArray(ov.ignitions)) {
            ov.ignitions.forEach((ig) => {
                if (ig.idx < startIdx || ig.idx >= endIdx) return;
                const c = allC[ig.idx];
                if (!c) return;
                const x = xOf(ig.idx);
                const isBuy = ig.side === 'BUY';
                const y = isBuy ? yOf(c.l) + 14 : yOf(c.h) - 14;
                ctx.fillStyle = isBuy ? '#34d399' : '#fb7185';
                ctx.font = '700 9.5px "JetBrains Mono", monospace';
                ctx.textAlign = 'center';
                ctx.fillText(isBuy ? '▲SQZ' : '▼SQZ', x, y);
            });
        }

        // 7. Replay Anchor Vertical Line
        if (det.anchor_idx != null && det.anchor_idx >= startIdx && det.anchor_idx < endIdx) {
            const ax = xOf(det.anchor_idx);
            ctx.save();
            ctx.strokeStyle = '#e879f9';
            ctx.setLineDash([5, 3]);
            ctx.lineWidth = 1.6;
            ctx.beginPath(); ctx.moveTo(ax, padT); ctx.lineTo(ax, padT + ch); ctx.stroke();
            ctx.fillStyle = '#e879f9';
            ctx.font = '700 9.5px "JetBrains Mono", monospace';
            ctx.fillText('REPLAY ANCHOR', ax + 6, padT + 12);
            ctx.restore();
        }

        // Hover crosshair
        if (b03State.hoverIdx >= startIdx && b03State.hoverIdx < endIdx) {
            const hx = xOf(b03State.hoverIdx);
            ctx.strokeStyle = 'rgba(232, 121, 249, 0.45)';
            ctx.setLineDash([3, 3]);
            ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, padT + ch); ctx.stroke();
            ctx.setLineDash([]);
        }
        ctx.restore();

        // Right-axis price tags
        const lastC = allC[allC.length - 1];
        if (lastC) drawPriceTag(ctx, padL + cw + 2, yOf(lastC.c), fmtNum(lastC.c), '#7e22ce', '#f8fafc');
        if (b03State.opts.bracket && bp && bp.entry > 0) {
            drawPriceTag(ctx, padL + cw + 2, yOf(bp.tp), `TP ${fmtNum(bp.tp)}`, 'rgba(16,185,129,0.88)', '#022c22');
            drawPriceTag(ctx, padL + cw + 2, yOf(bp.sl), `SL ${fmtNum(bp.sl)}`, 'rgba(244,63,94,0.88)', '#fff1f2');
        }

        // Time axis labels
        ctx.fillStyle = '#94a3b8';
        ctx.font = '9.5px "JetBrains Mono", monospace';
        ctx.textAlign = 'center';
        const stride = Math.max(1, Math.round((endIdx - startIdx) / 6));
        for (let i = startIdx; i < endIdx; i += stride) {
            if (allC[i]) ctx.fillText(fmtUtcShort(allC[i].ot), xOf(i), padT + ch + 15);
        }
    }

    function redrawSubChart() {
        const canvas = $('b03-sub-canvas');
        if (!canvas) return;
        const { ctx, w, h } = setupHiDpi(canvas, b03State.layout.subHeight);
        ctx.fillStyle = '#060412';
        ctx.fillRect(0, 0, w, h);

        const det = b03State.replayData || b03State.detail;
        if (!det || !det.candles || !det.candles.length) return;
        const allC = det.candles;
        const ov = det.overlays || {};
        const totalSlots = allC.length + 6;
        const padL = 12, padR = 82, padT = 14, padB = 18;
        const cw = Math.max(60, w - padL - padR);
        const ch = Math.max(40, h - padT - padB);

        const { stepX, xOf, startIdx, endIdx } = computeVisibleRange(totalSlots, allC.length, cw, padL, b03State.mainView);
        b03State.subMeta = { w, h, padL, padR, padT, padB, cw, ch, stepX, totalSlots, startIdx, endIdx };

        // Y-scale: 0.0 to 1.50 (covers both VC ratio ~0.5..1.4 and ACR 0.0..1.0)
        const yMax = 1.45, yMin = 0.0;
        const yOf = (v) => padT + ((yMax - Math.max(yMin, Math.min(yMax, v))) / (yMax - yMin)) * ch;

        ctx.save();
        ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

        // Squeeze Compression Zone (VC <= max_vc_threshold)
        const vcThr = Number(ov.max_vc_threshold || 0.98);
        const acrThr = Number(ov.min_acr_threshold || 0.55);
        ctx.fillStyle = 'rgba(192, 132, 252, 0.06)';
        ctx.fillRect(padL, yOf(vcThr), cw, padT + ch - yOf(vcThr));

        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(192, 132, 252, 0.55)';
        ctx.beginPath(); ctx.moveTo(padL, yOf(vcThr)); ctx.lineTo(padL + cw, yOf(vcThr)); ctx.stroke();
        ctx.strokeStyle = 'rgba(245, 200, 105, 0.55)';
        ctx.beginPath(); ctx.moveTo(padL, yOf(acrThr)); ctx.lineTo(padL + cw, yOf(acrThr)); ctx.stroke();
        ctx.setLineDash([]);

        // Taker Delta% Histogram along bottom third
        const baseMid = padT + ch * 0.84;
        const barW = Math.max(2, Math.min(12, stepX * 0.55));
        for (let i = startIdx; i < endIdx; i++) {
            const dr = Number((allC[i] && allC[i].dr_pct) || 0);
            const bh = Math.min(ch * 0.28, Math.abs(dr) * 1.4);
            ctx.fillStyle = dr >= 0 ? 'rgba(52, 211, 153, 0.48)' : 'rgba(251, 113, 133, 0.48)';
            ctx.fillRect(xOf(i) - barW / 2, dr >= 0 ? baseMid - bh : baseMid, barW, Math.max(1, bh));
        }

        // VC Ratio Curve (violet)
        if (Array.isArray(ov.vc_ratio)) {
            ctx.strokeStyle = '#c084fc';
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            let st = false;
            for (let i = startIdx; i < endIdx; i++) {
                const v = ov.vc_ratio[i];
                if (v == null) continue;
                const x = xOf(i), y = yOf(v);
                if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();
        }

        // Quant Consultant ACR Curve (gold)
        if (Array.isArray(ov.acr_curve)) {
            ctx.strokeStyle = '#f5c869';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            let st = false;
            for (let i = startIdx; i < endIdx; i++) {
                const v = ov.acr_curve[i];
                if (v == null) continue;
                const x = xOf(i), y = yOf(v);
                if (!st) { ctx.moveTo(x, y); st = true; } else ctx.lineTo(x, y);
            }
            ctx.stroke();
        }
        ctx.restore();

        drawPriceTag(ctx, padL + cw + 2, yOf(vcThr), `VC≤${vcThr.toFixed(2)}`, 'rgba(126,34,206,0.75)', '#f3e8ff');
        drawPriceTag(ctx, padL + cw + 2, yOf(acrThr), `ACR≥${acrThr.toFixed(2)}`, 'rgba(180,83,9,0.80)', '#fef3c7');
    }

    function redrawCharts() {
        redrawMainChart();
        redrawSubChart();
    }

    // -----------------------------------------------------------------
    // Dedicated Tables: Positions | Paper Trades | Live Trades | Golden->Darwin | Audit | Parameters
    // -----------------------------------------------------------------
    function renderTabs(st) {
        const body = $('b03-tab-body');
        if (!body || !st) return;
        const tab = b03State.activeTab;

        if (tab === 'positions') {
            const rows = st.open_positions || [];
            if (window.KronosFleetUiAdapter) {
                window.KronosFleetUiAdapter.renderStandardTable(body, 'open', rows, {
                    botId: 'BOT-03',
                    leverage: 3,
                    emptyText: 'No active BOT-03 MACRO V2 paper positions. 24/7 Watchdog is actively scanning 1H Volatility-Squeeze coils across Darwin.',
                    onRowClick: (p) => window.selectBot03Symbol(p.symbol),
                    columns: [
                        { key: 'symbol', label: 'Symbol', mono: true, render: (p) => `<b style="color:#f3e8ff;">${esc(p.symbol)}</b>` },
                        { key: 'side', label: 'Side', render: (p) => `<span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage || 3}×</span>` },
                        { key: 'setup_type', label: 'Setup', mono: true },
                        { key: 'entry_price', label: 'Entry (Slipped)', mono: true, render: (p) => `$${fmtNum(p.entry_price)} <span style="color:#94a3b8;font-size:9px;">(${esc(p.entry_slip_bps || '5')}bp)</span>` },
                        { key: 'mark_price', label: 'Live Mark', mono: true, render: (p) => `$${fmtNum(p.mark_price)}` },
                        { key: 'stop_loss', label: 'Stop-Loss', mono: true, render: (p) => `<span style="color:#fb7185;">$${fmtNum(p.stop_loss)}</span>` },
                        { key: 'take_profit', label: 'Take-Profit', mono: true, render: (p) => `<span style="color:#34d399;">$${fmtNum(p.take_profit)}</span>` },
                        { key: 'notional_usd', label: 'Notional', mono: true, render: (p) => `$${Number(p.notional_usd || 50).toFixed(2)}` },
                        { key: 'hold_hours', label: 'Hold', mono: true, render: (p) => `${esc(p.hold_hours || '0.0')}h / ${p.max_hold_hours || 16}h` },
                        { key: 'r_multiple', label: 'R-Mult', mono: true, sortValue: (p) => Number(p.r_multiple || 0), render: (p) => `<span style="color:${Number(p.unrealized_pnl_usd || 0) >= 0 ? '#34d399' : '#fb7185'};">${esc(p.r_multiple || '0.00')}R</span>` },
                        { key: 'unrealized_pnl_usd', label: 'Net Unr PnL', mono: true, sortValue: (p) => Number(p.unrealized_pnl_usd || 0), render: (p) => `<span style="font-weight:700;color:${Number(p.unrealized_pnl_usd || 0) >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(Number(p.unrealized_pnl_usd || 0))} (${esc(p.unrealized_ret_pct || '0.00')}%)</span>` },
                        { key: 'consultant_acr', label: 'ACR', mono: true, render: (p) => `<span style="color:#f5c869;">${Number(p.consultant_acr || 0).toFixed(2)}</span>` },
                        { key: 'ratchet_active', label: 'Ratchet', render: (p) => (p.ratchet_active ? '<span class="b10-pill b10-pill-go">+0.40R LOCKED</span>' : '<span class="b10-pill b10-pill-wait">ARMED @ +1.15R</span>') },
                    ],
                });
                return;
            }
            if (!rows.length) {
                body.innerHTML = '<div class="b10-empty">No active BOT-03 MACRO V2 paper positions. 24/7 Watchdog is actively scanning 1H Volatility-Squeeze coils across Darwin.</div>';
                return;
            }
            body.innerHTML = `<table class="b10-table"><thead><tr>
                <th>Symbol</th><th>Side</th><th>Setup</th><th>Entry (Slipped)</th><th>Live Mark</th><th>Stop-Loss</th><th>Take-Profit</th><th>Notional</th><th>Hold</th><th>R-Mult</th><th>Net Unr PnL</th><th>ACR</th><th>Ratchet</th>
            </tr></thead><tbody>${rows.map((p) => {
                const upnl = Number(p.unrealized_pnl_usd || 0);
                return `<tr>
                    <td class="b10-mono" style="font-weight:700;color:#f3e8ff;cursor:pointer;" onclick="window.selectBot03Symbol('${esc(p.symbol)}')">${esc(p.symbol)}</td>
                    <td><span class="b10-pill ${p.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(p.side)} ${p.leverage || 3}×</span></td>
                    <td class="b10-mono">${esc(p.setup_type || '')}</td>
                    <td class="b10-mono">$${fmtNum(p.entry_price)} <span style="color:#94a3b8;font-size:9px;">(${esc(p.entry_slip_bps || '5')}bp)</span></td>
                    <td class="b10-mono">$${fmtNum(p.mark_price)}</td>
                    <td class="b10-mono" style="color:#fb7185;">$${fmtNum(p.stop_loss)}</td>
                    <td class="b10-mono" style="color:#34d399;">$${fmtNum(p.take_profit)}</td>
                    <td class="b10-mono">$${Number(p.notional_usd || 50).toFixed(2)}</td>
                    <td class="b10-mono">${esc(p.hold_hours || '0.0')}h / ${p.max_hold_hours || 16}h</td>
                    <td class="b10-mono" style="color:${upnl >= 0 ? '#34d399' : '#fb7185'};">${esc(p.r_multiple || '0.00')}R</td>
                    <td class="b10-mono" style="font-weight:700;color:${upnl >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(upnl)} (${esc(p.unrealized_ret_pct || '0.00')}%)</td>
                    <td class="b10-mono" style="color:#f5c869;">${Number(p.consultant_acr || 0).toFixed(2)}</td>
                    <td>${p.ratchet_active ? '<span class="b10-pill b10-pill-go">+0.40R LOCKED</span>' : '<span class="b10-pill b10-pill-wait">ARMED @ +1.15R</span>'}</td>
                </tr>`;
            }).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'paper_trades') {
            const rows = st.paper_trades || [];
            const realismBanner = `<div style="padding:8px 12px;background:rgba(126,34,206,0.14);border-bottom:1px solid rgba(192,132,252,0.25);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <span><strong style="color:#e9d5ff;">TRUTH-GRADE REALISTIC PAPER LEDGER:</strong> Confirmed 1H close [-2] signals · Almgren-Chriss + spread entry/stop slippage · 15m intrabar pessimistic SL tie-breaker · Hard TP cap · VIP0 fees + 8h funding drag.</span>
                <span class="b10-mono" style="color:#f5c869;">Closed: ${rows.length} · WR ${Number(st.win_rate_pct || 0).toFixed(1)}% · PF ${esc(st.profit_factor || '0.00')}×</span>
            </div>`;
            if (!rows.length) {
                body.innerHTML = realismBanner + '<div class="b10-empty">No closed BOT-03 V2 realistic paper trades yet. Active 24/7 daemon will log every settled paper trade here with full fee, slippage, funding & Quant Consultant attribution.</div>';
                return;
            }
            body.innerHTML = realismBanner + `<table class="b10-table"><thead><tr>
                <th>Closed UTC</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Exit</th><th>Gross</th><th>VIP0 Fees</th><th>Slip + Fund</th><th>Net PnL</th><th>Alpha vs BTC</th><th>Hold</th><th>Exit Reason</th><th>Quant Consultant Reflection</th>
            </tr></thead><tbody>${rows.map((t) => {
                const net = Number(t.net_pnl_usd || 0);
                const sf = Number(t.slippage_usd || 0) + Number(t.funding_usd || 0);
                return `<tr>
                    <td class="b10-mono">${fmtUtcShort(t.closed_at_utc || t.exit_ts_ms)}</td>
                    <td class="b10-mono" style="font-weight:700;color:#f3e8ff;cursor:pointer;" onclick="window.selectBot03Symbol('${esc(t.symbol)}')">${esc(t.symbol)}</td>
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
            const v1Sum = lt.v1_historical_live_summary || {};
            const v1Trades = b03State.showV1LiveArchive ? (lt.v1_historical_live_trades || []) : [];
            const combined = v2Live.concat(v1Trades);
            const liveOpen = lt.live_open_positions || [];

            const hdr = `<div style="padding:8px 12px;background:rgba(15,23,42,0.85);border-bottom:1px solid rgba(192,132,252,0.28);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="b10-pill ${lt.aws_bridge_connected ? 'b10-pill-go' : 'b10-pill-wait'}">${lt.aws_bridge_connected ? 'AWS LIVE BRIDGE: CONNECTED' : 'AWS LIVE BRIDGE: STANDBY'}</span>
                    <span class="b10-pill" style="border-color:rgba(192,132,252,0.45);color:#e9d5ff;">INSTANCE: ${esc(lt.instance_tag || 'PC')} (Law #8 AWS-Only Real Execution)</span>
                    <span class="b10-mono" style="color:#94a3b8;">V2 Live Trades: <b style="color:#34d399;">${v2Live.length}</b> · Live Open: <b>${liveOpen.length}</b></span>
                    ${v1Sum.count ? `<span class="b10-mono" style="color:#f5c869;">V1 Historical Live Baseline: ${v1Sum.count}T (${v1Sum.win_rate_pct}% WR, Gross +$${v1Sum.gross_pnl_usd}, Fees -$${v1Sum.fees_usd}, Net +$${v1Sum.net_pnl_usd})</span>` : ''}
                </div>
                <button type="button" class="b10-btn ${b03State.showV1LiveArchive ? 'active' : ''}" onclick="window.bot03ToggleV1Archive()">${b03State.showV1LiveArchive ? 'Hide V1 Live Baseline (30)' : 'Show V1 Live Baseline'}</button>
            </div>`;

            let openHtml = '';
            if (liveOpen.length) {
                openHtml = `<div style="padding:6px 12px;background:rgba(16,185,129,0.08);border-bottom:1px solid rgba(52,211,153,0.25);font-size:10.5px;" class="b10-mono">
                    <strong style="color:#34d399;">ACTIVE AWS LIVE MACRO POSITIONS:</strong> ${liveOpen.map((p) => `${esc(p.symbol)} ${esc(p.side)} @ $${fmtNum(p.entry_price)} (Unr ${fmtUsdSigned(p.unrealized_pnl_usd)})`).join(' · ')}
                </div>`;
            }

            if (!combined.length) {
                body.innerHTML = hdr + openHtml + '<div class="b10-empty">Ready for AWS EC2 Live BOT-03 V2 Telemetry Push (`/api/telemetry/push`). All real Binance USD-M Futures fills pushed from AWS will appear here automatically.</div>';
                return;
            }

            body.innerHTML = hdr + openHtml + `<table class="b10-table"><thead><tr>
                <th>Provenance</th><th>Closed UTC</th><th>Order / Trade ID</th><th>Symbol</th><th>Side</th><th>Entry</th><th>Exit</th><th>Notional</th><th>Exchange Fees</th><th>Net Realized PnL</th><th>Duration</th><th>Exit Type</th>
            </tr></thead><tbody>${combined.map((t) => {
                const net = Number(t.net_pnl_usd || 0);
                const isV2 = t.provenance === 'AWS_LIVE_V2';
                return `<tr>
                    <td><span class="b10-pill ${isV2 ? 'b10-pill-go' : 'b10-pill-wait'}">${isV2 ? 'AWS LIVE V2' : 'V1 LIVE AUDIT'}</span></td>
                    <td class="b10-mono">${fmtUtcShort(t.closed_at_utc)}</td>
                    <td class="b10-mono" style="color:#94a3b8;">${esc(t.trade_id)}</td>
                    <td class="b10-mono" style="font-weight:700;color:#f3e8ff;cursor:pointer;" onclick="window.selectBot03Symbol('${esc(t.symbol)}')">${esc(t.symbol)}</td>
                    <td><span class="b10-pill ${t.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.side)}</span></td>
                    <td class="b10-mono">$${fmtNum(t.entry_price)}</td>
                    <td class="b10-mono">$${fmtNum(t.exit_price)}</td>
                    <td class="b10-mono">$${Number(t.notional_usd || 50).toFixed(2)}</td>
                    <td class="b10-mono" style="color:#fda4af;">-$${Number(t.fees_usd || 0).toFixed(3)}</td>
                    <td class="b10-mono" style="font-weight:700;color:${net >= 0 ? '#34d399' : '#fb7185'};">${fmtUsdSigned(net)} (${esc(t.net_ret_pct)}%)</td>
                    <td class="b10-mono">${t.duration_min != null ? `${t.duration_min}m` : '--'}</td>
                    <td><span class="b10-pill ${t.is_win ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(t.reason)}</span></td>
                </tr>`;
            }).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'golden') {
            const rows = st.golden_assets || [];
            const dp = st.darwin_push || {};
            const banner = `<div style="padding:8px 12px;background:rgba(245,200,105,0.10);border-bottom:1px solid rgba(245,200,105,0.30);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;font-size:10.5px;">
                <span><strong style="color:#fde68a;">★ GOLDEN ASSETS → DARWIN ARENA FEED:</strong> Top verified crypto perpetuals scored by 12h Squeeze Tightness + VC Compression + Quant Consultant ACR + Carry Tailwind and actively promoted into Darwin Arena.</span>
                <div style="display:flex;align-items:center;gap:8px;">
                    <span class="b10-mono" style="color:#34d399;">Admitted in Darwin: ${(dp.admitted || []).length} · Last Push: ${fmtUtcShort(dp.pushed_at_utc)}</span>
                    <button type="button" class="b10-btn b10-btn-primary" onclick="window.bot03PushGolden()">Push Golden → Darwin Now</button>
                </div>
            </div>`;
            if (!rows.length) {
                body.innerHTML = banner + '<div class="b10-empty">No symbols currently above Golden Asset threshold. Run scan or lower Golden Score Threshold in Parameters.</div>';
                return;
            }
            const admittedSet = new Set(dp.admitted || []);
            body.innerHTML = banner + `<table class="b10-table"><thead><tr>
                <th>Rank</th><th>Golden Asset</th><th>Golden Score</th><th>Bias</th><th>12h Box ATR</th><th>VC Compression</th><th>Consultant ACR</th><th>Carry</th><th>Price</th><th>24h Turnover</th><th>Darwin Arena Status</th>
            </tr></thead><tbody>${rows.map((g, idx) => `<tr>
                <td class="b10-mono">#${idx + 1}</td>
                <td class="b10-mono" style="font-weight:700;color:#fde68a;cursor:pointer;" onclick="window.selectBot03Symbol('${esc(g.symbol)}')">★ ${esc(g.symbol)}</td>
                <td class="b10-mono" style="font-weight:700;color:#f5c869;">${Number(g.golden_score || 0).toFixed(4)}</td>
                <td><span class="b10-pill ${g.side === 'BUY' ? 'b10-pill-go' : 'b10-pill-veto'}">${esc(g.side)}</span></td>
                <td class="b10-mono">${Number(g.box_width_atr || 0).toFixed(2)}× ATR</td>
                <td class="b10-mono" style="color:${Number(g.vc_ratio || 1) <= 0.98 ? '#34d399' : '#cbd5e1'};">${Number(g.vc_ratio || 0).toFixed(3)}</td>
                <td class="b10-mono" style="color:#c084fc;">${Number(g.consultant_acr || 0).toFixed(3)}</td>
                <td class="b10-mono">${esc(g.carry_verdict)}</td>
                <td class="b10-mono">$${fmtNum(g.price)}</td>
                <td class="b10-mono">$${(Number(g.turnover_24h_usd || 0) / 1e6).toFixed(1)}M</td>
                <td><span class="b10-pill ${admittedSet.has(g.symbol) ? 'b10-pill-go' : 'b10-pill-wait'}">${admittedSet.has(g.symbol) ? 'SYNCED IN DARWIN' : 'QUEUED'}</span></td>
            </tr>`).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'audit') {
            const rows = st.watchlist || [];
            body.innerHTML = `<table class="b10-table"><thead><tr>
                <th>Symbol</th><th>Verdict</th><th>Gates</th><th>12h Box</th><th>VC / KER12</th><th>Taker Δ · Vol</th><th>RS 4h / 24h</th><th>Carry (8h)</th><th>Consultant ACR</th><th>Primary Veto / Bull Thesis</th>
            </tr></thead><tbody>${rows.map((r) => `<tr>
                <td class="b10-mono" style="font-weight:700;color:#f3e8ff;cursor:pointer;" onclick="window.selectBot03Symbol('${esc(r.symbol)}')">${r.is_golden_asset ? '★ ' : ''}${esc(r.symbol)}</td>
                <td><span class="b10-pill ${r.approved ? 'b10-pill-go' : (r.is_golden_asset ? 'b10-pill-wait' : 'b10-pill-veto')}">${r.approved ? `${esc(r.side)} GO` : (r.is_golden_asset ? 'GOLDEN' : 'VETO')}</span></td>
                <td class="b10-mono">${r.gates_passed}/${r.gates_total}</td>
                <td class="b10-mono">${Number(r.box_width_atr || 0).toFixed(2)}×</td>
                <td class="b10-mono">${Number(r.vc_ratio || 0).toFixed(2)} / ${Number(r.ker_12 || 0).toFixed(2)}</td>
                <td class="b10-mono">${esc(r.bar_delta_pct)}% · ${esc(r.vol_multiple)}×</td>
                <td class="b10-mono">${esc(r.rs_4h_pct)}% / ${esc(r.rs_24h_pct)}%</td>
                <td class="b10-mono">${esc(r.carry_verdict)} (${esc(r.funding_8h_pct)}%)</td>
                <td class="b10-mono" style="color:#f5c869;font-weight:700;">${Number(r.consultant_acr || 0).toFixed(3)}</td>
                <td style="font-size:10px;color:${r.approved ? '#34d399' : '#fda4af'};max-width:310px;">${esc(r.approved ? r.bull_thesis : r.veto_reason)}</td>
            </tr>`).join('')}</tbody></table>`;
            return;
        }

        if (tab === 'knobs') {
            const k = st.knobs || {};
            const cds = st.cooldowns || [];
            const fields = [
                ['squeeze_box_bars', '12h Squeeze Box Bars', k.squeeze_box_bars],
                ['max_box_width_atr', 'Max Box Width (×1h ATR)', k.max_box_width_atr],
                ['max_vc_ratio', 'Max VC Ratio (ATR6/ATR24)', k.max_vc_ratio],
                ['min_ker_12', 'Min 12h Kaufman Efficiency', k.min_ker_12],
                ['min_vol_mult', 'Min Ignition Volume (×20h)', k.min_vol_mult],
                ['breadth_long_pct', 'Forest Breadth Long Min (%)', k.breadth_long_pct],
                ['breadth_short_pct', 'Forest Breadth Short Max (%)', k.breadth_short_pct],
                ['min_taker_delta_pct', 'Min 1H Taker Delta (%)', k.min_taker_delta_pct],
                ['min_acr_score', 'Min Quant Consultant ACR', k.min_acr_score],
                ['sl_atr_mult', 'Stop-Loss (×1h ATR14)', k.sl_atr_mult],
                ['tp_atr_mult', 'Take-Profit (×1h ATR14)', k.tp_atr_mult],
                ['be_ratchet_r', 'Ratchet Trigger (+R)', k.be_ratchet_r],
                ['ratchet_lock_r', 'Ratchet Locked Cushion (+R)', k.ratchet_lock_r],
                ['trail_atr_mult', 'Runner Trail (×1h ATR14)', k.trail_atr_mult],
                ['max_hold_hours', 'Macro Horizon Max Hold (h)', k.max_hold_hours],
                ['max_slots', 'Max Concurrent Slots', k.max_slots],
                ['paper_notional_usd', 'Paper Notional ($50 Cap)', k.paper_notional_usd],
                ['golden_score_threshold', 'Golden Asset Darwin Score', k.golden_score_threshold],
            ];
            body.innerHTML = `<div style="padding:12px;">
                <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(195px,1fr));gap:10px;">
                    ${fields.map(([id, lbl, val]) => `<div style="background:rgba(15,23,42,0.7);border:1px solid rgba(192,132,252,0.25);border-radius:6px;padding:7px 9px;">
                        <div style="font-size:10px;color:#cbd5e1;margin-bottom:4px;">${esc(lbl)}</div>
                        <input type="text" id="b03-knob-${id}" value="${esc(val)}" class="b10-mono" style="width:100%;background:#070514;border:1px solid rgba(192,132,252,0.38);border-radius:4px;color:#f8fafc;padding:4px 6px;font-size:11px;">
                    </div>`).join('')}
                    <div style="background:rgba(15,23,42,0.7);border:1px solid rgba(192,132,252,0.25);border-radius:6px;padding:7px 9px;display:flex;align-items:center;gap:8px;">
                        <input type="checkbox" id="b03-knob-enable_session_guard" ${k.enable_session_guard ? 'checked' : ''}>
                        <label for="b03-knob-enable_session_guard" style="font-size:10.5px;color:#e9d5ff;">Lesson #38 Session Liquidity Shield</label>
                    </div>
                </div>
                <div style="margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                    <button type="button" class="b10-btn b10-btn-primary" onclick="window.bot03SaveKnobs()">Apply &amp; Persist BOT-03 V2 Parameters</button>
                    <span class="b10-mono" style="font-size:10px;color:#94a3b8;">Active Cooldowns (${cds.length}): ${cds.length ? cds.map((c) => `${esc(c.symbol)} until ${fmtUtcShort(c.until_utc)}`).join(' · ') : 'None'}</span>
                </div>
            </div>`;
        }
    }

    // -----------------------------------------------------------------
    // API Actions & Lifecycle Hooks (Self-Healing per Lesson #54)
    // -----------------------------------------------------------------
    function ensureInitialized() {
        loadLayout();
        bindSplitters();
        bindChartZoomAndHover();
        applyLayout();
    }

    async function fetchState() {
        try {
            const res = await fetch('/api/bot03/state', { cache: 'no-store' });
            if (!res.ok) return;
            const data = await res.json();
            const st = data.state || data;
            b03State.snapshot = st;
            renderScoreboard(st);
            renderWatchlist(st);
            renderTabs(st);
            if (!b03State.detail && st.watchlist && st.watchlist.length) {
                const initSym = st.top_go_symbol || st.top_golden_symbol || st.watchlist[0].symbol || 'ETHUSDT';
                b03State.selectedSymbol = initSym;
                await loadSymbolDetail(initSym);
            }
        } catch (_) {}
    }

    async function loadSymbolDetail(symbol) {
        const sym = String(symbol || b03State.selectedSymbol || 'ETHUSDT').toUpperCase();
        b03State.selectedSymbol = sym;
        try {
            const res = await fetch(`/api/bot03/symbol/${encodeURIComponent(sym)}?chart_tf=${encodeURIComponent(b03State.chartTf)}`, { cache: 'no-store' });
            if (!res.ok) return;
            const det = await res.json();
            if (!det || !det.success) return;
            b03State.detail = det;
            b03State.lockedMainY = null;
            renderHeroAndGates(b03State.replayData || det);
            if (b03State.snapshot) renderWatchlist(b03State.snapshot);
            redrawCharts();
            connectKlineWs();
        } catch (_) {}
    }

    window.enterBot03Dash = function () {
        b03State.active = true;
        ensureInitialized();
        fetchState();
        loadSymbolDetail(b03State.selectedSymbol);
        if (b03State.pollTimer) clearInterval(b03State.pollTimer);
        b03State.pollTimer = setInterval(() => {
            if (b03State.active) fetchState();
        }, 12000);
    };

    window.leaveBot03Dash = function () {
        b03State.active = false;
        if (b03State.pollTimer) { clearInterval(b03State.pollTimer); b03State.pollTimer = null; }
        closeKlineWs();
    };

    window.selectBot03Symbol = function (sym) {
        ensureInitialized();
        b03State.replayData = null;
        if ($('b03-btn-replay-clr')) $('b03-btn-replay-clr').style.display = 'none';
        loadSymbolDetail(sym);
    };

    window.bot03SetTf = function (tf) {
        b03State.chartTf = tf;
        ['15m', '1h', '4h'].forEach((x) => {
            const el = $(`b03-tf-${x}`);
            if (el) el.classList.toggle('active', x === tf);
        });
        loadSymbolDetail(b03State.selectedSymbol);
    };

    window.bot03ToggleOpt = function (key) {
        b03State.opts[key] = !b03State.opts[key];
        const map = { ribbon: 'b03-tog-ribbon', squeezeBox: 'b03-tog-box', ignitions: 'b03-tog-ign', poc: 'b03-tog-poc', bracket: 'b03-tog-bracket' };
        const btn = $(map[key]);
        if (btn) btn.classList.toggle('active', b03State.opts[key]);
        b03State.lockedMainY = null;
        redrawCharts();
    };

    window.bot03ResetZoom = function () {
        if (window.KronosTvZoom && window.KronosTvZoom.resetState) {
            window.KronosTvZoom.resetState(b03State.mainView);
            window.KronosTvZoom.resetState(b03State.subView);
        } else {
            b03State.mainView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
            b03State.subView = { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        }
        b03State.lockedMainY = null;
        updateZoomResetBtn();
        redrawCharts();
    };

    window.bot03SetTab = function (tab) {
        b03State.activeTab = tab;
        ['positions', 'paper_trades', 'live_trades', 'golden', 'audit', 'knobs'].forEach((t) => {
            const el = $(`b03-tab-${t}`);
            if (el) el.classList.toggle('active', t === tab);
        });
        if (b03State.snapshot) renderTabs(b03State.snapshot);
    };

    window.bot03ToggleV1Archive = function () {
        b03State.showV1LiveArchive = !b03State.showV1LiveArchive;
        if (b03State.snapshot) {
            renderScoreboard(b03State.snapshot);
            renderTabs(b03State.snapshot);
        }
    };

    window.bot03RunScan = async function () {
        const btn = $('b03-btn-scan');
        if (btn) btn.textContent = 'Scanning...';
        try {
            const res = await fetch('/api/bot03/scan', { method: 'POST' });
            const data = await res.json();
            if (data && data.state) {
                b03State.snapshot = data.state;
                renderScoreboard(data.state);
                renderWatchlist(data.state);
                renderTabs(data.state);
            }
            await loadSymbolDetail(b03State.selectedSymbol);
            toast('success', 'BOT-03 V2 scan & Darwin Golden Asset sync completed');
        } catch (e) {
            toast('error', 'BOT-03 scan error');
        } finally {
            if (btn) btn.textContent = 'Run Scan';
        }
    };

    window.bot03PushGolden = async function () {
        try {
            const res = await fetch('/api/bot03/push-golden', { method: 'POST' });
            const data = await res.json();
            if (data && data.state) {
                b03State.snapshot = data.state;
                renderScoreboard(data.state);
                renderTabs(data.state);
            }
            const cnt = (data && data.darwin_push && (data.darwin_push.admitted || []).length) || 0;
            toast('success', `Promoted ${cnt} Golden Assets into Darwin Arena`);
        } catch (_) {
            toast('error', 'Failed to push Golden Assets to Darwin');
        }
    };

    async function postControl(payload, okMsg) {
        const res = await fetch('/api/bot03/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const data = await res.json();
        if (data && data.state) {
            b03State.snapshot = data.state;
            renderScoreboard(data.state);
            renderWatchlist(data.state);
            renderTabs(data.state);
        }
        if (okMsg || (data && data.message)) toast('success', okMsg || data.message);
    }

    window.bot03ToggleAuto = function () {
        const cur = Boolean(b03State.snapshot && b03State.snapshot.auto_trade);
        postControl({ action: 'auto_trade', enabled: !cur });
    };

    window.bot03FlattenAll = function () { postControl({ action: 'flatten' }, 'Flattened open BOT-03 paper positions'); };
    window.bot03ResetCooldowns = function () { postControl({ action: 'reset_cooldowns' }); };
    window.bot03ResetPaper = function () { postControl({ action: 'reset_paper' }); };

    window.bot03PaperOrder = async function () {
        try {
            const res = await fetch('/api/bot03/paper-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: b03State.selectedSymbol, manual_override: false }),
            });
            const data = await res.json();
            if (data && data.state) {
                b03State.snapshot = data.state;
                renderScoreboard(data.state);
                renderWatchlist(data.state);
                renderTabs(data.state);
            }
            toast(data && data.success ? 'success' : 'warning', (data && data.message) || 'Paper order evaluated');
        } catch (_) {}
    };

    window.bot03SaveKnobs = function () {
        const ids = [
            'squeeze_box_bars', 'max_box_width_atr', 'max_vc_ratio', 'min_ker_12', 'min_vol_mult',
            'breadth_long_pct', 'breadth_short_pct', 'min_taker_delta_pct', 'min_acr_score',
            'sl_atr_mult', 'tp_atr_mult', 'be_ratchet_r', 'ratchet_lock_r', 'trail_atr_mult',
            'max_hold_hours', 'max_slots', 'paper_notional_usd', 'golden_score_threshold',
        ];
        const knobs = {};
        ids.forEach((k) => {
            const el = $(`b03-knob-${k}`);
            if (el) knobs[k] = el.value;
        });
        const sg = $('b03-knob-enable_session_guard');
        if (sg) knobs.enable_session_guard = sg.checked;
        postControl({ action: 'knobs', knobs });
    };

    window.bot03RunReplay = async function () {
        const inp = $('b03-replay-date');
        const anchor = inp && inp.value ? inp.value.trim() : '';
        if (!anchor) { toast('warning', 'Enter an ISO UTC timestamp (e.g. 2026-12-15T10:00Z)'); return; }
        try {
            const res = await fetch('/api/bot03/replay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: b03State.selectedSymbol, anchor_utc: anchor }),
            });
            const data = await res.json();
            if (!data || !data.success) {
                toast('error', (data && data.error) || 'Replay failed');
                return;
            }
            b03State.replayData = data;
            b03State.lockedMainY = null;
            closeKlineWs();
            if ($('b03-btn-replay-clr')) $('b03-btn-replay-clr').style.display = 'inline-block';
            renderHeroAndGates(data);
            redrawCharts();
            connectKlineWs();
        } catch (_) {}
    };

    window.bot03ClearReplay = function () {
        b03State.replayData = null;
        b03State.lockedMainY = null;
        if ($('b03-btn-replay-clr')) $('b03-btn-replay-clr').style.display = 'none';
        if (b03State.detail) renderHeroAndGates(b03State.detail);
        redrawCharts();
        connectKlineWs();
    };

    window.addEventListener('resize', () => { if (b03State.active) redrawCharts(); });
})();
