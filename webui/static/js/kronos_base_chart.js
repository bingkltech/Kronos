/* =====================================================================
 * KronosBaseChart (kronos_base_chart.js)
 * Universal shared 2D <canvas> chart engine for ALL Kronos bots.
 * Built once, reused everywhere:
 *   - Candlesticks + Volume + Live Mark Price Pill + Right Y-Axis
 *   - TradingView-style vertical & horizontal zoom + pan (window.KronosTvZoom)
 *   - Hover Crosshair + customizable OHLCV/overlay tooltip
 *   - Right-click context menu hook (plugs into KronosAwsQuickTrade)
 *   - Volume Profile (POC / VAH / VAL + 70% Value Area) toggle
 *   - Shaded Entry / TP / SL / Ratchet bracket + Causal Replay future bars
 *   - Generic strategy overlays[]: band | box | hline | line | marker
 *   - Synced Diagnostic Sub-Chart (createSubChart: line + histogram + hlines)
 * ===================================================================== */
(function () {
    'use strict';

    function fmtPrice(p) {
        const n = Number(p);
        if (!Number.isFinite(n)) return '--';
        const a = Math.abs(n);
        if (a >= 1000) return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        if (a >= 1) return n.toFixed(4);
        return n.toFixed(6);
    }

    function fmtUtcShort(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '--';
        return new Date(n).toISOString().replace('T', ' ').slice(5, 16);
    }

    function create(canvas, opts) {
        const cfg = Object.assign({
            showPoc: true,
            showVolume: true,
            showBracket: true,
            showOverlays: true,
            hiddenOverlayGroups: {},
            padR: 78,
            padL: 10,
            padT: 16,
            padB: 22,
            height: null,
            tooltipEl: null,
            formatTooltip: null,
            onViewChange: null,
            onContextMenu: null,
            onAfterDraw: null,
            isEnabled: null,
        }, opts || {});

        const zoomState = window.KronosTvZoom ? window.KronosTvZoom.createState() : { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        let lastData = null;
        let lastMeta = null;
        const linkedSubCharts = [];

        function linkSubChart(sub) {
            if (sub && !linkedSubCharts.includes(sub)) linkedSubCharts.push(sub);
        }

        function setOptions(next) {
            Object.assign(cfg, next || {});
            render();
        }

        function setData(data) {
            lastData = data || null;
            render();
        }

        function resetZoom() {
            if (window.KronosTvZoom && window.KronosTvZoom.reset) {
                window.KronosTvZoom.reset(zoomState);
            } else {
                zoomState.xZoom = 1; zoomState.yZoom = 1; zoomState.xPanSlots = 0; zoomState.yPanFrac = 0;
            }
            linkedSubCharts.forEach((s) => s.syncFromMain(zoomState, true));
            if (typeof cfg.onViewChange === 'function') cfg.onViewChange(zoomState);
            render();
        }

        function getZoomState() { return zoomState; }

        function render() {
            if (!canvas) return;
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const parentW = canvas.parentElement ? canvas.parentElement.clientWidth - 20 : 720;
            const rect = canvas.getBoundingClientRect();
            const W = Math.max(300, Math.floor(rect.width || parentW || 720));
            const H = Math.max(180, Math.round(cfg.height || rect.height || canvas.clientHeight || 330));
            canvas.style.width = `${W}px`;
            canvas.style.height = `${H}px`;
            if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
                canvas.width = Math.round(W * dpr);
                canvas.height = Math.round(H * dpr);
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

            ctx.fillStyle = '#060a14';
            ctx.fillRect(0, 0, W, H);

            const candles = (lastData && Array.isArray(lastData.candles)) ? lastData.candles : [];
            if (!candles.length) {
                ctx.fillStyle = '#8b949e';
                ctx.font = '12px monospace';
                ctx.textAlign = 'center';
                ctx.fillText('Awaiting live candles...', W / 2, H / 2);
                return;
            }

            const futureActual = (lastData && Array.isArray(lastData.actual_future_candles)) ? lastData.actual_future_candles : [];
            const rawOverlays = (lastData && Array.isArray(lastData.overlays)) ? lastData.overlays : [];
            const overlays = cfg.showOverlays === false ? [] : rawOverlays.filter((ov) => {
                const grp = ov && (ov.group || ov.label);
                return !(grp && cfg.hiddenOverlayGroups && cfg.hiddenOverlayGroups[grp]);
            });
            const br = lastData.bracket || null;
            const vp = (cfg.showPoc && lastData.volume_profile) ? lastData.volume_profile : null;

            const padL = cfg.padL, padR = cfg.padR, padT = cfg.padT, padB = cfg.padB;
            const cw = Math.max(40, W - padL - padR);
            const ch = Math.max(40, H - padT - padB);

            const totalSlots = candles.length + (futureActual.length ? futureActual.length + 2 : 10);
            const xZoom = Math.max(0.35, Math.min(8.0, zoomState.xZoom || 1));
            const yZoom = Math.max(0.2, Math.min(12.0, zoomState.yZoom || 1));
            const stepX = (cw / Math.max(1, totalSlots - 1)) * xZoom;
            const rightX = padL + cw;
            const xOf = (i) => rightX - ((totalSlots - 1 - i - (zoomState.xPanSlots || 0)) * stepX);

            let pMin = Infinity, pMax = -Infinity, maxVol = 0;
            for (let i = 0; i < candles.length; i++) {
                const c = candles[i];
                if (c.low < pMin) pMin = c.low;
                if (c.high > pMax) pMax = c.high;
                if ((c.volume || 0) > maxVol) maxVol = c.volume || 0;
            }
            for (let i = 0; i < futureActual.length; i++) {
                pMin = Math.min(pMin, futureActual[i].low);
                pMax = Math.max(pMax, futureActual[i].high);
            }
            for (let oi = 0; oi < overlays.length; oi++) {
                const ov = overlays[oi];
                if (!ov) continue;
                if (ov.type === 'band' && Array.isArray(ov.upper) && Array.isArray(ov.lower)) {
                    ov.upper.forEach((v) => { if (v !== null && Number.isFinite(v)) pMax = Math.max(pMax, v); });
                    ov.lower.forEach((v) => { if (v !== null && Number.isFinite(v)) pMin = Math.min(pMin, v); });
                } else if (ov.type === 'line' && Array.isArray(ov.values)) {
                    ov.values.forEach((v) => { if (v !== null && Number.isFinite(v)) { pMin = Math.min(pMin, v); pMax = Math.max(pMax, v); } });
                }
            }
            if (cfg.showBracket && br && br.active && br.sl && br.tp) {
                pMin = Math.min(pMin, br.sl, br.tp);
                pMax = Math.max(pMax, br.sl, br.tp);
            }
            if (!Number.isFinite(pMin) || !Number.isFinite(pMax) || pMax <= pMin) {
                pMin = (candles[0].close || 1) * 0.99;
                pMax = (candles[0].close || 1) * 1.01;
            }
            const padP = (pMax - pMin) * 0.08;
            const baseMin = pMin - padP, baseMax = pMax + padP;
            const mid = (baseMin + baseMax) * 0.5;
            const zSpan = (baseMax - baseMin) / yZoom;
            const yOff = (zoomState.yPanFrac || 0) * zSpan;
            const yMin = mid - zSpan * 0.5 + yOff;
            const yMax = mid + zSpan * 0.5 + yOff;
            const yOf = (p) => padT + (1 - (p - yMin) / Math.max(1e-12, yMax - yMin)) * ch;

            lastMeta = { w: W, h: H, padL, padR, padT, padB, cw, ch, stepX, totalSlots };

            // Timestamp lookup for legacy ts-based overlays
            const tsIndex = new Map();
            for (let i = 0; i < candles.length; i++) {
                const ts = candles[i].open_ts_ms || (candles[i].time ? candles[i].time * 1000 : i);
                tsIndex.set(ts, i);
            }
            const xOfTs = (ts) => (tsIndex.has(ts) ? xOf(tsIndex.get(ts)) : padL);

            // Grid + Right Y-Axis
            ctx.strokeStyle = 'rgba(148,163,184,0.11)';
            ctx.lineWidth = 1;
            ctx.fillStyle = '#94a3b8';
            ctx.font = '10px monospace';
            ctx.textAlign = 'left';
            for (let g = 0; g <= 5; g++) {
                const p = yMin + (yMax - yMin) * (g / 5);
                const y = yOf(p);
                ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + cw, y); ctx.stroke();
                ctx.fillText(`$${fmtPrice(p)}`, padL + cw + 5, y + 3);
            }

            ctx.save();
            ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

            // 1. Volume Profile (POC / VAH / VAL)
            if (vp && vp.poc) {
                if (vp.vah && vp.val) {
                    const yVah = yOf(vp.vah), yVal = yOf(vp.val);
                    ctx.fillStyle = 'rgba(56, 189, 248, 0.05)';
                    ctx.fillRect(padL, Math.min(yVah, yVal), cw, Math.abs(yVal - yVah));
                }
                const drawVp = (p, col, dash, lbl) => {
                    const y = yOf(p);
                    ctx.strokeStyle = col; ctx.lineWidth = 1.1; ctx.setLineDash(dash);
                    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + cw, y); ctx.stroke();
                    ctx.setLineDash([]);
                    ctx.fillStyle = col; ctx.font = '9px monospace';
                    ctx.fillText(lbl, padL + 6, y - 3);
                };
                drawVp(vp.poc, 'rgba(251,191,36,0.85)', [6, 3], `pPOC $${fmtPrice(vp.poc)}`);
                if (vp.vah) drawVp(vp.vah, 'rgba(148,163,184,0.45)', [2, 4], 'pVAH');
                if (vp.val) drawVp(vp.val, 'rgba(148,163,184,0.45)', [2, 4], 'pVAL');
            }

            // 2. Band & Box Overlays (behind candles)
            for (let oi = 0; oi < overlays.length; oi++) {
                const ov = overlays[oi];
                if (!ov) continue;
                if (ov.type === 'band' && Array.isArray(ov.upper) && Array.isArray(ov.lower)) {
                    ctx.fillStyle = ov.fillColor || 'rgba(245, 200, 105, 0.06)';
                    ctx.beginPath();
                    let st = false;
                    for (let i = 0; i < ov.upper.length; i++) {
                        if (ov.upper[i] !== null && Number.isFinite(ov.upper[i])) {
                            if (!st) { ctx.moveTo(xOf(i), yOf(ov.upper[i])); st = true; }
                            else ctx.lineTo(xOf(i), yOf(ov.upper[i]));
                        }
                    }
                    for (let i = ov.lower.length - 1; i >= 0; i--) {
                        if (ov.lower[i] !== null && Number.isFinite(ov.lower[i])) ctx.lineTo(xOf(i), yOf(ov.lower[i]));
                    }
                    if (st) { ctx.closePath(); ctx.fill(); }
                    ctx.strokeStyle = ov.strokeColor || 'rgba(245, 200, 105, 0.70)';
                    ctx.lineWidth = ov.width || 1.2;
                    if (ov.dashed !== false) ctx.setLineDash([4, 3]);
                    [ov.upper, ov.lower].forEach((arr) => {
                        ctx.beginPath();
                        let s2 = false;
                        for (let i = 0; i < arr.length; i++) {
                            if (arr[i] !== null && Number.isFinite(arr[i])) {
                                if (!s2) { ctx.moveTo(xOf(i), yOf(arr[i])); s2 = true; }
                                else ctx.lineTo(xOf(i), yOf(arr[i]));
                            }
                        }
                        ctx.stroke();
                    });
                    ctx.setLineDash([]);
                } else if (ov.type === 'box') {
                    const x1 = Math.max(padL, xOfTs(ov.from_ts));
                    const x2 = Math.min(padL + cw, ov.to_ts ? xOfTs(ov.to_ts) : padL + cw);
                    const y1 = yOf(ov.high), y2 = yOf(ov.low);
                    ctx.fillStyle = ov.color || 'rgba(59,130,246,0.16)';
                    ctx.fillRect(x1, Math.min(y1, y2), Math.max(4, x2 - x1), Math.max(2, Math.abs(y2 - y1)));
                }
            }

            // 3. Shaded Bracket (Entry / SL / TP / Ratchet)
            if (cfg.showBracket && br && br.entry && br.sl && br.tp) {
                const bx0 = xOf(candles.length - 1);
                const bx1 = padL + cw;
                const yE = yOf(br.entry), yTP = yOf(br.tp), ySL = yOf(br.sl);
                const alpha = br.active ? 0.14 : 0.06;
                ctx.fillStyle = `rgba(52, 211, 153, ${alpha})`;
                ctx.fillRect(bx0, Math.min(yE, yTP), Math.max(12, bx1 - bx0), Math.abs(yTP - yE));
                ctx.fillStyle = `rgba(251, 113, 133, ${alpha})`;
                ctx.fillRect(bx0, Math.min(yE, ySL), Math.max(12, bx1 - bx0), Math.abs(ySL - yE));

                const drawLvl = (y, col, dash, txt) => {
                    ctx.strokeStyle = col; ctx.lineWidth = 1.3; ctx.setLineDash(dash);
                    ctx.beginPath(); ctx.moveTo(bx0, y); ctx.lineTo(bx1, y); ctx.stroke();
                    ctx.setLineDash([]);
                    ctx.fillStyle = col; ctx.font = '10px monospace';
                    ctx.fillText(txt, bx0 + 4, y - 3);
                };
                drawLvl(yTP, '#34d399', [], `TP $${fmtPrice(br.tp)}`);
                drawLvl(ySL, '#fb7185', [], `${br.ratchetActive ? 'TRAIL SL' : 'SL'} $${fmtPrice(br.sl)}`);
                drawLvl(yE, '#e2e8f0', [3, 3], `${br.side || 'ENTRY'} $${fmtPrice(br.entry)}`);
                if (br.ratchet) drawLvl(yOf(br.ratchet), '#f5c869', [4, 4], `+1.2R Ratchet $${fmtPrice(br.ratchet)}`);
            }

            // 4. Volume + Candlesticks
            const barW = Math.max(1.8, Math.min(14, stepX * 0.66));
            for (let i = 0; i < candles.length; i++) {
                const c = candles[i];
                const x = xOf(i);
                const bull = c.close >= c.open;
                const col = bull ? '#34d399' : '#fb7185';
                if (cfg.showVolume && maxVol > 0 && c.volume) {
                    const vh = (c.volume / maxVol) * (ch * 0.14);
                    ctx.fillStyle = bull ? 'rgba(52,211,153,0.16)' : 'rgba(251,113,133,0.16)';
                    ctx.fillRect(x - barW / 2, padT + ch - vh, barW, vh);
                }
                ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1.1;
                ctx.beginPath(); ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low)); ctx.stroke();
                const top = yOf(Math.max(c.open, c.close)), bot = yOf(Math.min(c.open, c.close));
                ctx.fillRect(x - barW / 2, top, barW, Math.max(1.5, bot - top));
            }

            // 5. Causal Replay Future Candles
            if (futureActual.length) {
                const splitX = xOf(candles.length - 0.5);
                ctx.strokeStyle = 'rgba(245, 200, 105, 0.75)';
                ctx.lineWidth = 1.4; ctx.setLineDash([4, 3]);
                ctx.beginPath(); ctx.moveTo(splitX, padT); ctx.lineTo(splitX, padT + ch); ctx.stroke();
                ctx.setLineDash([]);
                futureActual.forEach((c, j) => {
                    const x = xOf(candles.length + j);
                    const bull = c.close >= c.open;
                    ctx.strokeStyle = bull ? 'rgba(56,189,248,0.85)' : 'rgba(192,132,252,0.85)';
                    ctx.fillStyle = bull ? 'rgba(56,189,248,0.45)' : 'rgba(192,132,252,0.45)';
                    ctx.beginPath(); ctx.moveTo(x, yOf(c.high)); ctx.lineTo(x, yOf(c.low)); ctx.stroke();
                    const top = yOf(Math.max(c.open, c.close)), bot = yOf(Math.min(c.open, c.close));
                    ctx.fillRect(x - barW / 2, top, barW, Math.max(1.5, bot - top));
                });
            }

            // 6. Line / HLine / Marker Overlays (on top of candles)
            for (let oi = 0; oi < overlays.length; oi++) {
                const ov = overlays[oi];
                if (!ov) continue;
                if (ov.type === 'line' && Array.isArray(ov.values)) {
                    ctx.strokeStyle = ov.color || '#22d3ee';
                    ctx.lineWidth = ov.width || 1.8;
                    ctx.beginPath();
                    let s3 = false;
                    for (let i = 0; i < ov.values.length; i++) {
                        const v = ov.values[i];
                        if (v !== null && Number.isFinite(v)) {
                            if (!s3) { ctx.moveTo(xOf(i), yOf(v)); s3 = true; }
                            else ctx.lineTo(xOf(i), yOf(v));
                        }
                    }
                    ctx.stroke();
                } else if (ov.type === 'line' && Array.isArray(ov.points) && ov.points.length > 1) {
                    ctx.strokeStyle = ov.color || '#a78bfa';
                    ctx.lineWidth = ov.width || 1.5;
                    ctx.beginPath();
                    ov.points.forEach((pt, idx) => {
                        if (idx === 0) ctx.moveTo(xOfTs(pt.ts), yOf(pt.price));
                        else ctx.lineTo(xOfTs(pt.ts), yOf(pt.price));
                    });
                    ctx.stroke();
                } else if (ov.type === 'hline') {
                    const y = yOf(ov.price);
                    ctx.strokeStyle = ov.color || '#38bdf8';
                    if (ov.dashed) ctx.setLineDash([5, 4]);
                    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + cw, y); ctx.stroke();
                    ctx.setLineDash([]);
                    if (ov.label) { ctx.fillStyle = ov.color || '#38bdf8'; ctx.fillText(ov.label, padL + 6, y - 4); }
                } else if (ov.type === 'marker') {
                    const mx = ov.idx !== undefined ? xOf(ov.idx) : xOfTs(ov.ts);
                    const my = yOf(ov.price);
                    ctx.fillStyle = ov.color || '#22c55e';
                    ctx.beginPath(); ctx.arc(mx, my, 4, 0, Math.PI * 2); ctx.fill();
                    if (ov.text) ctx.fillText(ov.text, mx + 6, my + 3);
                }
            }

            // 7. Live Mark Price Dotted Line + Right-Axis Pill
            const liveMark = Number(lastData.live_mark_price || candles[candles.length - 1].close);
            if (Number.isFinite(liveMark)) {
                const yL = yOf(liveMark);
                ctx.strokeStyle = 'rgba(245, 200, 105, 0.65)';
                ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
                ctx.beginPath(); ctx.moveTo(padL, yL); ctx.lineTo(padL + cw, yL); ctx.stroke();
                ctx.setLineDash([]);
                // Multi-series lines (for bots with DI+/DI-, Vortex, Z-score bands, OI + CVD, etc.)
            seriesArr.forEach((s) => {
                if (!s || !Array.isArray(s.values)) return;
                ctx.strokeStyle = s.color || '#38bdf8';
                ctx.lineWidth = Number(s.width || 1.6);
                if (Array.isArray(s.dash)) ctx.setLineDash(s.dash);
                ctx.beginPath();
                let sStarted = false;
                s.values.forEach((v, i) => {
                    if (v === null || !Number.isFinite(v)) return;
                    if (!sStarted) { ctx.moveTo(xOf(i), yOf(v)); sStarted = true; }
                    else ctx.lineTo(xOf(i), yOf(v));
                });
                ctx.stroke();
                ctx.setLineDash([]);
            });

            if (typeof cfg.onAfterDraw === 'function') {
                try { cfg.onAfterDraw(ctx, { ...lastMeta, data: lastData, zoomState }); } catch (_) {}
            }
            ctx.restore();
                ctx.fillStyle = '#f5c869';
                ctx.fillRect(padL + cw + 2, yL - 8, padR - 4, 16);
                ctx.fillStyle = '#090d16';
                ctx.font = 'bold 10px monospace';
                ctx.fillText(`$${fmtPrice(liveMark)}`, padL + cw + 5, yL + 3);
            } else {
                // Multi-series lines (for bots with DI+/DI-, Vortex, Z-score bands, OI + CVD, etc.)
            seriesArr.forEach((s) => {
                if (!s || !Array.isArray(s.values)) return;
                ctx.strokeStyle = s.color || '#38bdf8';
                ctx.lineWidth = Number(s.width || 1.6);
                if (Array.isArray(s.dash)) ctx.setLineDash(s.dash);
                ctx.beginPath();
                let sStarted = false;
                s.values.forEach((v, i) => {
                    if (v === null || !Number.isFinite(v)) return;
                    if (!sStarted) { ctx.moveTo(xOf(i), yOf(v)); sStarted = true; }
                    else ctx.lineTo(xOf(i), yOf(v));
                });
                ctx.stroke();
                ctx.setLineDash([]);
            });

            if (typeof cfg.onAfterDraw === 'function') {
                try { cfg.onAfterDraw(ctx, { ...lastMeta, data: lastData, zoomState }); } catch (_) {}
            }
            ctx.restore();
            }

            // Custom per-bot plugin draw hook (e.g. neural fan paths, DOM heatbars, FVG annotations)
            if (typeof cfg.onAfterDraw === 'function') {
                try {
                    cfg.onAfterDraw(ctx, { ...lastMeta, xOf, yOf, candles, data: lastData, zoomState });
                } catch (_) {}
            }

            // Bottom Timestamps
            ctx.fillStyle = '#64748b';
            ctx.font = '9px monospace';
            const stepLbl = Math.max(8, Math.floor(candles.length / 6));
            for (let i = 0; i < candles.length; i += stepLbl) {
                const x = xOf(i);
                const tsMs = candles[i].open_ts_ms || (candles[i].time ? candles[i].time * 1000 : 0);
                if (tsMs && x > padL + 10 && x < padL + cw - 40) {
                    ctx.fillText(fmtUtcShort(tsMs), x - 22, H - 6);
                }
            }
        }

        // Attach KronosTvZoom with exact { state, getMeta, isEnabled, onChange } contract
        if (window.KronosTvZoom && typeof window.KronosTvZoom.attach === 'function') {
            window.KronosTvZoom.attach(canvas, {
                state: zoomState,
                getMeta: () => lastMeta,
                isEnabled: () => (typeof cfg.isEnabled === 'function' ? cfg.isEnabled() : Boolean(lastData && lastData.candles && lastData.candles.length)),
                onChange: () => {
                    linkedSubCharts.forEach((s) => s.syncFromMain(zoomState, false));
                    if (typeof cfg.onViewChange === 'function') cfg.onViewChange(zoomState);
                    render();
                },
            });
        }

        // Built-in Hover Tooltip & Right-Click Hook
        if (canvas) {
            canvas.addEventListener('mousemove', (ev) => {
                if (!cfg.tooltipEl || !lastData || !lastMeta || !Array.isArray(lastData.candles)) return;
                const rect = canvas.getBoundingClientRect();
                const mx = ev.clientX - rect.left;
                const rightX = lastMeta.padL + lastMeta.cw;
                const slot = Math.round((lastMeta.totalSlots - 1) - (rightX - mx) / lastMeta.stepX - (zoomState.xPanSlots || 0));
                if (slot >= 0 && slot < lastData.candles.length) {
                    const c = lastData.candles[slot];
                    cfg.tooltipEl.style.display = 'block';
                    if (typeof cfg.formatTooltip === 'function') {
                        cfg.tooltipEl.innerHTML = cfg.formatTooltip(c, slot, lastData);
                    } else {
                        const tsMs = c.open_ts_ms || (c.time ? c.time * 1000 : 0);
                        cfg.tooltipEl.innerHTML = `<span style="color:#f5c869;">${fmtUtcShort(tsMs)}</span> · O:$${fmtPrice(c.open)} H:$${fmtPrice(c.high)} L:$${fmtPrice(c.low)} C:$${fmtPrice(c.close)}`;
                    }
                } else {
                    cfg.tooltipEl.style.display = 'none';
                }
            });
            canvas.addEventListener('mouseleave', () => {
                if (cfg.tooltipEl) cfg.tooltipEl.style.display = 'none';
            });
            canvas.addEventListener('contextmenu', (ev) => {
                if (typeof cfg.onContextMenu === 'function') cfg.onContextMenu(ev);
            });
        }

        return { setData, setOptions, resetZoom, render, getZoomState, linkSubChart };
    }

    /**
     * Reusable Synced Diagnostic Sub-Chart (Histogram + Line + Threshold H-Lines).
     * Automatically syncs X-zoom & X-pan with its linked main KronosBaseChart.
     */
    function createSubChart(canvas, opts) {
        const cfg = Object.assign({
            padL: 10, padR: 78, padT: 12, padB: 14, height: 145,
            mainChart: null, onViewChange: null, isEnabled: null,
        }, opts || {});
        const zoomState = window.KronosTvZoom ? window.KronosTvZoom.createState() : { xZoom: 1, yZoom: 1, xPanSlots: 0, yPanFrac: 0 };
        let lastData = null;
        let lastMeta = null;

        function setOptions(next) { Object.assign(cfg, next || {}); render(); }
        function setData(data) { lastData = data || null; render(); }

        function syncFromMain(mainZoom, resetY) {
            zoomState.xZoom = mainZoom.xZoom;
            zoomState.xPanSlots = mainZoom.xPanSlots;
            if (resetY) { zoomState.yZoom = 1; zoomState.yPanFrac = 0; }
            render();
        }

        function render() {
            if (!canvas) return;
            const dpr = Math.min(window.devicePixelRatio || 1, 2);
            const parentW = canvas.parentElement ? canvas.parentElement.clientWidth - 20 : 720;
            const rect = canvas.getBoundingClientRect();
            const W = Math.max(300, Math.floor(rect.width || parentW || 720));
            const H = Math.max(96, Math.round(cfg.height || rect.height || 145));
            canvas.style.width = `${W}px`;
            canvas.style.height = `${H}px`;
            if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
                canvas.width = Math.round(W * dpr);
                canvas.height = Math.round(H * dpr);
            }
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.fillStyle = '#060a14';
            ctx.fillRect(0, 0, W, H);

            if (!lastData || !lastData.length) return;
            const totalSlots = lastData.totalSlots || (lastData.length + 10);
            const padL = cfg.padL, padR = cfg.padR, padT = cfg.padT, padB = cfg.padB;
            const cw = Math.max(40, W - padL - padR), ch = Math.max(40, H - padT - padB);
            const xZoom = Math.max(0.35, Math.min(8.0, zoomState.xZoom || 1));
            const yZoom = Math.max(0.2, Math.min(12.0, zoomState.yZoom || 1));
            const stepX = (cw / Math.max(1, totalSlots - 1)) * xZoom;
            const rightX = padL + cw;
            const xOf = (i) => rightX - ((totalSlots - 1 - i - (zoomState.xPanSlots || 0)) * stepX);

            const lineArr = Array.isArray(lastData.line) ? lastData.line : [];
            const seriesArr = Array.isArray(lastData.series) ? lastData.series : [];
            const histArr = Array.isArray(lastData.histogram) ? lastData.histogram : [];
            const hlines = Array.isArray(lastData.hlines) ? lastData.hlines : [];

            let minV, maxV;
            if (Number.isFinite(Number(lastData.minVal)) && Number.isFinite(Number(lastData.maxVal))) {
                const baseMin = Number(lastData.minVal);
                const baseMax = Number(lastData.maxVal);
                const mid = (baseMin + baseMax) * 0.5;
                const ySpan = Math.max(1e-6, (baseMax - baseMin) / yZoom);
                const yOff = (zoomState.yPanFrac || 0) * ySpan;
                minV = mid - ySpan * 0.5 + yOff;
                maxV = mid + ySpan * 0.5 + yOff;
            } else {
                let maxAbs = Number(lastData.minRange || 4.5);
                lineArr.forEach((v) => { if (v !== null && Number.isFinite(v)) maxAbs = Math.max(maxAbs, Math.abs(v) * 1.15); });
                seriesArr.forEach((s) => {
                    if (s && Array.isArray(s.values)) {
                        s.values.forEach((v) => { if (v !== null && Number.isFinite(v)) maxAbs = Math.max(maxAbs, Math.abs(v) * 1.15); });
                    }
                });
                const ySpan = (2 * maxAbs) / yZoom;
                const yOff = (zoomState.yPanFrac || 0) * ySpan;
                minV = -ySpan * 0.5 + yOff;
                maxV = ySpan * 0.5 + yOff;
            }
            const yOf = (val) => padT + (1 - (val - minV) / Math.max(1e-9, maxV - minV)) * ch;
            const yZero = yOf(0);
            lastMeta = { w: W, h: H, padL, padR, padT, padB, cw, ch, stepX, totalSlots, xOf, yOf };

            // Zero line + threshold hlines
            ctx.strokeStyle = 'rgba(148,163,184,0.22)';
            ctx.beginPath(); ctx.moveTo(padL, yZero); ctx.lineTo(padL + cw, yZero); ctx.stroke();
            ctx.fillStyle = '#64748b'; ctx.font = '9px monospace';
            ctx.fillText('0.0', padL + cw + 5, yZero + 3);

            hlines.forEach((hl) => {
                const y = yOf(hl.value);
                ctx.strokeStyle = hl.color || '#f5c869'; ctx.lineWidth = 1.1; ctx.setLineDash([4, 3]);
                ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + cw, y); ctx.stroke();
                ctx.setLineDash([]);
                if (hl.label) { ctx.fillStyle = hl.color || '#f5c869'; ctx.fillText(hl.label, padL + cw + 5, y + 3); }
            });

            ctx.save();
            ctx.beginPath(); ctx.rect(padL, padT, cw, ch); ctx.clip();

            // Histogram
            const barW = Math.max(1.5, Math.min(10, stepX * 0.55));
            const histScale = Number(lastData.histScale || (maxAbs * 0.55));
            histArr.forEach((v, i) => {
                if (v === null || !Number.isFinite(v)) return;
                const x = xOf(i), y = yOf(v * histScale);
                ctx.fillStyle = v >= 0 ? 'rgba(52,211,153,0.34)' : 'rgba(251,113,133,0.34)';
                ctx.fillRect(x - barW / 2, Math.min(y, yZero), barW, Math.max(1, Math.abs(y - yZero)));
            });

            // Line
            ctx.strokeStyle = lastData.lineColor || '#f5c869';
            ctx.lineWidth = 2.0;
            ctx.beginPath();
            let started = false;
            lineArr.forEach((v, i) => {
                if (v === null || !Number.isFinite(v)) return;
                if (!started) { ctx.moveTo(xOf(i), yOf(v)); started = true; }
                else ctx.lineTo(xOf(i), yOf(v));
            });
            ctx.stroke();

            // Latest dot
            for (let i = lineArr.length - 1; i >= 0; i--) {
                if (lineArr[i] !== null && Number.isFinite(lineArr[i])) {
                    ctx.fillStyle = lastData.lineColor || '#f5c869';
                    ctx.beginPath(); ctx.arc(xOf(i), yOf(lineArr[i]), 3.5, 0, Math.PI * 2); ctx.fill();
                    break;
                }
            }
            // Multi-series lines (for bots with DI+/DI-, Vortex, Z-score bands, OI + CVD, etc.)
            seriesArr.forEach((s) => {
                if (!s || !Array.isArray(s.values)) return;
                ctx.strokeStyle = s.color || '#38bdf8';
                ctx.lineWidth = Number(s.width || 1.6);
                if (Array.isArray(s.dash)) ctx.setLineDash(s.dash);
                ctx.beginPath();
                let sStarted = false;
                s.values.forEach((v, i) => {
                    if (v === null || !Number.isFinite(v)) return;
                    if (!sStarted) { ctx.moveTo(xOf(i), yOf(v)); sStarted = true; }
                    else ctx.lineTo(xOf(i), yOf(v));
                });
                ctx.stroke();
                ctx.setLineDash([]);
            });

            if (typeof cfg.onAfterDraw === 'function') {
                try { cfg.onAfterDraw(ctx, { ...lastMeta, data: lastData, zoomState }); } catch (_) {}
            }
            ctx.restore();
        }

        if (window.KronosTvZoom && typeof window.KronosTvZoom.attach === 'function') {
            window.KronosTvZoom.attach(canvas, {
                state: zoomState,
                getMeta: () => lastMeta,
                isEnabled: () => (typeof cfg.isEnabled === 'function' ? cfg.isEnabled() : Boolean(lastData)),
                onChange: () => {
                    if (cfg.mainChart) {
                        const mz = cfg.mainChart.getZoomState();
                        mz.xZoom = zoomState.xZoom;
                        mz.xPanSlots = zoomState.xPanSlots;
                        cfg.mainChart.render();
                    }
                    if (typeof cfg.onViewChange === 'function') cfg.onViewChange(zoomState);
                    render();
                },
            });
        }

        const api = { setData, setOptions, syncFromMain, render, getZoomState: () => zoomState };
        if (cfg.mainChart && typeof cfg.mainChart.linkSubChart === 'function') {
            cfg.mainChart.linkSubChart(api);
        }
        return api;
    }

    function createToolbar(container, mainChart, opts) {
        if (!container || !mainChart) return;
        const cfg = Object.assign({
            layers: [], // [{ key, label, color, active: true }]
            showDefaults: true,
        }, opts || {});
        const state = { showVolume: true, showPoc: true, showBracket: true, showOverlays: true, hiddenOverlayGroups: {} };
        const btnStyle = 'padding:2px 7px;border-radius:4px;font-size:10px;font-weight:700;cursor:pointer;border:1px solid rgba(148,163,184,0.28);background:rgba(15,23,42,0.85);color:#cbd5e1;';
        const activeStyle = 'padding:2px 7px;border-radius:4px;font-size:10px;font-weight:700;cursor:pointer;border:1px solid rgba(245,200,105,0.65);background:rgba(245,200,105,0.16);color:#fde68a;';

        const draw = () => {
            const items = [];
            if (cfg.showDefaults) {
                items.push({ id: '__vol', label: 'Vol', on: state.showVolume });
                items.push({ id: '__poc', label: 'POC/VA', on: state.showPoc });
                items.push({ id: '__brk', label: 'TP/SL', on: state.showBracket });
                items.push({ id: '__ovl', label: 'Overlays', on: state.showOverlays });
            }
            (cfg.layers || []).forEach((l) => {
                items.push({ id: `grp:${l.key}`, label: l.label || l.key, on: !state.hiddenOverlayGroups[l.key] });
            });
            container.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:4px;align-items:center;">`
                + items.map((it) => `<button type="button" data-kbc-tgl="${it.id}" style="${it.on ? activeStyle : btnStyle}">${it.label}</button>`).join('')
                + `<button type="button" data-kbc-reset="1" style="${btnStyle}">↺ Reset</button>`
                + `</div>`;
            container.querySelectorAll('[data-kbc-tgl]').forEach((b) => {
                b.onclick = () => {
                    const id = b.getAttribute('data-kbc-tgl');
                    if (id === '__vol') state.showVolume = !state.showVolume;
                    else if (id === '__poc') state.showPoc = !state.showPoc;
                    else if (id === '__brk') state.showBracket = !state.showBracket;
                    else if (id === '__ovl') state.showOverlays = !state.showOverlays;
                    else if (id.startsWith('grp:')) {
                        const k = id.slice(4);
                        state.hiddenOverlayGroups[k] = !state.hiddenOverlayGroups[k];
                    }
                    mainChart.setOptions({
                        showVolume: state.showVolume,
                        showPoc: state.showPoc,
                        showBracket: state.showBracket,
                        showOverlays: state.showOverlays,
                        hiddenOverlayGroups: { ...state.hiddenOverlayGroups },
                    });
                    draw();
                };
            });
            const rBtn = container.querySelector('[data-kbc-reset]');
            if (rBtn) rBtn.onclick = () => mainChart.resetZoom();
        };
        draw();
    }

    window.KronosBaseChart = { create, createSubChart, createToolbar };
})();
