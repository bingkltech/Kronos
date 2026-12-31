/**
 * ============================================================================
 * KRONOS MODEL REGISTRY, TRAJECTORY FORECASTER LAB & EXECUTION WORKBENCH
 * Wires remaining backend endpoints into reactive institutional UI:
 *  - /api/available-models, /api/model-status, /api/load-model
 *  - /api/binance/symbols, /api/binance/fetch-klines
 *  - /api/data-files, /api/load-data, /api/predict
 *  - /api/telemetry/status (Command Rail Swarm WS + Model Status)
 *  - /api/bot/place-order, /api/live/place-order, /api/trades/report
 *  - /api/scalper/sync-aws
 * ============================================================================
 */
(function (global) {
    'use strict';

    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v == null ? '' : v));
    const notify = (msg, type) => {
        if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        } else if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        }
    };

    const labState = {
        models: {},
        selectedModelKey: 'kronos-base',
        modelStatus: null,
        symbols: [],
        intervals: ['1m', '5m', '15m', '1h', '4h', '1d'],
        dataFiles: [],
        activeFilePath: '',
        activeSymbol: 'BTCUSDT',
        activeDataInfo: null,
        lastPrediction: null,
        activeTicketTab: 'paper',
        initialized: false,
    };

    function setText(id, txt) {
        const el = document.getElementById(id);
        if (el) el.textContent = txt == null ? '--' : String(txt);
    }

    async function apiGet(url) {
        if (global.axios) {
            const r = await global.axios.get(url, { timeout: 10000 });
            return r.data;
        }
        const r = await fetch(url);
        return r.json();
    }

    async function apiPost(url, body) {
        if (global.axios) {
            const r = await global.axios.post(url, body || {}, { timeout: 15000 });
            return r.data;
        }
        const r = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body || {}),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
        return data;
    }

    // ------------------------------------------------------------------------
    // 1. COMMAND RAIL TELEMETRY HUB & MODEL REGISTRY PULSE
    // ------------------------------------------------------------------------
    async function refreshTelemetryAndModelRail() {
        try {
            const [telR, modR] = await Promise.allSettled([
                apiGet('/api/telemetry/status'),
                apiGet('/api/model-status'),
            ]);
            if (telR.status === 'fulfilled' && telR.value) {
                const t = telR.value;
                setText('rail-ws-hub', t.running ? `ON · ${t.clients_count ?? 0}c (:${t.port ?? 3000})` : 'OFFLINE');
            }
            if (modR.status === 'fulfilled' && modR.value) {
                const m = modR.value;
                labState.modelStatus = m;
                const label = m.loaded && m.current_model
                    ? `${m.current_model.name} (${m.current_model.device || 'cpu'})`
                    : 'UNLOADED';
                setText('rail-model-loaded', label);
                renderModelStatusHeader();
            }
        } catch (_) {
            // resilient background sync
        }
    }

    function renderModelStatusHeader() {
        const m = labState.modelStatus;
        const badge = document.getElementById('ml-model-status-chip');
        if (!badge) return;
        if (m && m.loaded && m.current_model) {
            badge.textContent = `MODEL: ${m.current_model.name} (${m.current_model.device})`;
            badge.style.color = '#34d399';
            badge.style.borderColor = 'rgba(16, 185, 129, 0.45)';
        } else {
            badge.textContent = 'MODEL: STANDBY (Select & Mount)';
            badge.style.color = '#fbbf24';
            badge.style.borderColor = 'rgba(245, 158, 11, 0.42)';
        }
    }

    // ------------------------------------------------------------------------
    // 2. MODEL REGISTRY & LOADER
    // ------------------------------------------------------------------------
    function renderModelRegistry() {
        const host = document.getElementById('ml-model-cards');
        if (!host) return;
        const entries = Object.entries(labState.models || {});
        if (!entries.length) {
            host.innerHTML = '<div style="font-size:11.5px;color:var(--text-muted);">No models registered.</div>';
            return;
        }
        const loadedName = labState.modelStatus?.loaded ? labState.modelStatus?.current_model?.name : null;

        host.innerHTML = entries.map(([key, m]) => {
            const isSel = key === labState.selectedModelKey;
            const isLoaded = loadedName && loadedName === m.name;
            return `
                <div class="ml-model-card ${isSel ? 'is-selected' : ''}" data-ml-model-key="${esc(key)}">
                    <div class="ml-model-card-top">
                        <span>${esc(m.name || key)}</span>
                        <span class="badge-regime ${isLoaded ? 'regime-bull' : 'badge-info'}" style="font-size:9.5px;">
                            ${isLoaded ? 'MOUNTED' : esc(m.params || '--')}
                        </span>
                    </div>
                    <div class="ml-model-meta">
                        <span>${esc(m.model_id || '')}</span>
                        <span>·</span>
                        <span>Ctx ${esc(m.context_length ?? 512)}</span>
                    </div>
                    <div style="font-size:11px;color:var(--text-secondary);">${esc(m.description || '')}</div>
                </div>
            `;
        }).join('');

        host.querySelectorAll('[data-ml-model-key]').forEach((card) => {
            card.addEventListener('click', () => {
                labState.selectedModelKey = card.getAttribute('data-ml-model-key');
                renderModelRegistry();
            });
        });
    }

    async function mountSelectedModel() {
        const devSel = document.getElementById('ml-device-select');
        const device = devSel ? devSel.value : 'cpu';
        const btn = document.getElementById('ml-mount-btn');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Mounting...';
        }
        try {
            const out = await apiPost('/api/load-model', {
                model_key: labState.selectedModelKey,
                device,
            });
            notify(out.message || `Mounted ${labState.selectedModelKey}`, 'success');
            await refreshTelemetryAndModelRail();
            renderModelRegistry();
        } catch (err) {
            notify(`Model load failed: ${err.response?.data?.error || err.message || err}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Mount Model';
            }
        }
    }

    // ------------------------------------------------------------------------
    // 3. DATA FILES & BINANCE LIVE K-LINES FETCHER
    // ------------------------------------------------------------------------
    function renderSymbolSelects() {
        const syms = labState.symbols.length
            ? labState.symbols
            : ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'LINKUSDT', 'XRPUSDT', 'AVAXUSDT'];

        const fetchSel = document.getElementById('ml-binance-symbol');
        if (fetchSel) {
            const prev = fetchSel.value || labState.activeSymbol;
            fetchSel.innerHTML = syms.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
            if (syms.includes(prev)) fetchSel.value = prev;
        }

        const intSel = document.getElementById('ml-binance-interval');
        if (intSel && Array.isArray(labState.intervals)) {
            const prevInt = intSel.value || '1h';
            intSel.innerHTML = labState.intervals.map((iv) => `<option value="${esc(iv)}">${esc(iv)}</option>`).join('');
            if (labState.intervals.includes(prevInt)) intSel.value = prevInt;
        }
    }

    function renderDataFilesList() {
        const host = document.getElementById('ml-csv-list');
        const filterInp = document.getElementById('ml-csv-filter');
        if (!host) return;
        const q = (filterInp ? filterInp.value : '').trim().toLowerCase();
        const files = (labState.dataFiles || []).filter((f) => !q || f.name.toLowerCase().includes(q));
        setText('ml-csv-count', `${files.length} files`);

        if (!files.length) {
            host.innerHTML = '<div style="font-size:11px;color:var(--text-muted);padding:6px;">No matching CSV files in data/</div>';
            return;
        }
        host.innerHTML = files.map((f) => {
            const active = f.path === labState.activeFilePath;
            return `
                <button type="button" class="ml-csv-item ${active ? 'is-active' : ''}" data-ml-csv-path="${esc(f.path)}">
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(f.name)}</span>
                    <span style="color:var(--text-muted);flex-shrink:0;">${esc(f.size)}</span>
                </button>
            `;
        }).join('');

        host.querySelectorAll('[data-ml-csv-path]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const p = btn.getAttribute('data-ml-csv-path');
                loadCsvDataset(p);
            });
        });
    }

    function updateDataInfoSummary(info, filePath) {
        labState.activeDataInfo = info || null;
        if (filePath) labState.activeFilePath = filePath;
        if (info && info.symbol) labState.activeSymbol = info.symbol;

        setText('ml-data-chip', info ? `DATA: ${info.symbol} (${info.rows} bars · ${info.timeframe})` : 'DATA: None');
        setText('ml-sum-rows', info ? String(info.rows) : '--');
        setText('ml-sum-tf', info ? `${info.timeframe || '--'} (${info.source || 'CSV'})` : '--');
        setText('ml-sum-range', info && info.price_range ? `${info.price_range.min} → ${info.price_range.max}` : '--');
        setText('ml-sum-dates', info ? `${String(info.start_date || '').slice(0, 10)} .. ${String(info.end_date || '').slice(0, 10)}` : '--');
        renderDataFilesList();
        if (info && Array.isArray(info.candles) && info.candles.length) {
            renderFallbackCanvasChart(info.candles, null, null, `${info.symbol} (${info.timeframe || '1h'}) Historical Candles`);
        }
    }

    async function loadCsvDataset(filePath) {
        try {
            const out = await apiPost('/api/load-data', { file_path: filePath });
            if (out && out.data_info) {
                updateDataInfoSummary(out.data_info, filePath);
                notify(out.message || `Loaded ${filePath}`, 'success');
            }
        } catch (err) {
            notify(`Failed to load CSV: ${err.response?.data?.error || err.message || err}`, 'error');
        }
    }

    async function fetchBinanceKlinesToLab() {
        const sym = document.getElementById('ml-binance-symbol')?.value || 'BTCUSDT';
        const interval = document.getElementById('ml-binance-interval')?.value || '1h';
        const limitRaw = parseInt(document.getElementById('ml-binance-limit')?.value || '512', 10);
        const limit = Math.max(50, Math.min(512, Number.isFinite(limitRaw) ? limitRaw : 512));
        const btn = document.getElementById('ml-fetch-klines-btn');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Fetching...';
        }
        try {
            const out = await apiPost('/api/binance/fetch-klines', { symbol: sym, interval, limit });
            if (out && out.data_info) {
                updateDataInfoSummary(out.data_info, out.file_path || '');
                // Refresh CSV file list since fetch-klines saves a CSV
                const files = await apiGet('/api/data-files').catch(() => null);
                if (Array.isArray(files)) {
                    labState.dataFiles = files;
                    renderDataFilesList();
                }
                notify(out.message || `Fetched ${sym} (${interval})`, 'success');
            }
        } catch (err) {
            notify(`Fetch failed: ${err.response?.data?.error || err.message || err}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Fetch Binance K-Lines';
            }
        }
    }

    // ------------------------------------------------------------------------
    // 4. TRAJECTORY FORECAST (/api/predict) + PLOTLY / CANVAS + COMPARISON TABLE
    // ------------------------------------------------------------------------
    function renderFallbackCanvasChart(historical, prediction, actual, titleText) {
        const host = document.getElementById('ml-chart-host');
        if (!host) return;
        host.innerHTML = '<canvas class="ml-chart-fallback"></canvas>';
        const canvas = host.querySelector('canvas');
        if (!canvas) return;
        const rect = host.getBoundingClientRect();
        const w = Math.max(320, Math.floor(rect.width || 680));
        const h = Math.max(240, Math.floor(rect.height || 360));
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = w * dpr;
        canvas.height = h * dpr;
        const ctx = canvas.getContext('2d');
        ctx.scale(dpr, dpr);

        ctx.fillStyle = '#070b12';
        ctx.fillRect(0, 0, w, h);

        const histTail = (historical || []).slice(-120);
        const predArr = Array.isArray(prediction) ? prediction : [];
        const actArr = Array.isArray(actual) ? actual : [];
        const allPts = [...histTail, ...predArr, ...actArr];
        if (!allPts.length) return;

        let minP = Infinity;
        let maxP = -Infinity;
        allPts.forEach((c) => {
            const lo = Number(c.low ?? c.close ?? 0);
            const hi = Number(c.high ?? c.close ?? 0);
            if (lo < minP) minP = lo;
            if (hi > maxP) maxP = hi;
        });
        if (!(maxP > minP)) {
            maxP = minP + 1;
        }
        const padL = 16;
        const padR = 64;
        const padT = 30;
        const padB = 22;
        const plotW = w - padL - padR;
        const plotH = h - padT - padB;
        const totalBars = histTail.length + Math.max(predArr.length, actArr.length);
        const xFor = (i) => padL + (i / Math.max(1, totalBars - 1)) * plotW;
        const yFor = (p) => padT + ((maxP - p) / (maxP - minP)) * plotH;

        // Grid
        ctx.strokeStyle = 'rgba(148,163,184,0.12)';
        ctx.lineWidth = 1;
        for (let g = 0; g <= 4; g++) {
            const y = padT + (g / 4) * plotH;
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(w - padR, y);
            ctx.stroke();
            const pLbl = maxP - (g / 4) * (maxP - minP);
            ctx.fillStyle = '#64748b';
            ctx.font = '10px "JetBrains Mono", monospace';
            ctx.fillText(pLbl >= 100 ? pLbl.toFixed(1) : pLbl.toFixed(4), w - padR + 6, y + 3);
        }

        // Historical close line
        ctx.strokeStyle = '#38bdf8';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        histTail.forEach((c, idx) => {
            const x = xFor(idx);
            const y = yFor(Number(c.close));
            if (idx === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();

        // Actual future line if backtest split
        if (actArr.length) {
            ctx.strokeStyle = '#10b981';
            ctx.lineWidth = 1.8;
            ctx.beginPath();
            actArr.forEach((c, idx) => {
                const x = xFor(histTail.length + idx);
                const y = yFor(Number(c.close));
                if (idx === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
            });
            ctx.stroke();
        }

        // Predicted trajectory line
        if (predArr.length) {
            ctx.strokeStyle = '#f59e0b';
            ctx.lineWidth = 2;
            ctx.setLineDash([5, 4]);
            ctx.beginPath();
            if (histTail.length) {
                ctx.moveTo(xFor(histTail.length - 1), yFor(Number(histTail[histTail.length - 1].close)));
            }
            predArr.forEach((c, idx) => {
                ctx.lineTo(xFor(histTail.length + idx), yFor(Number(c.close)));
            });
            ctx.stroke();
            ctx.setLineDash([]);
        }

        ctx.fillStyle = '#e2e8f0';
        ctx.font = '700 11px "JetBrains Mono", monospace';
        ctx.fillText(titleText || 'Kronos Trajectory Forecast', padL, 18);
    }

    function renderForecastChart(predData) {
        const host = document.getElementById('ml-chart-host');
        if (!host) return;
        if (global.Plotly && predData.chart_json) {
            try {
                const parsed = typeof predData.chart_json === 'string'
                    ? JSON.parse(predData.chart_json)
                    : predData.chart_json;
                host.innerHTML = '';
                const layout = {
                    ...(parsed.layout || {}),
                    autosize: true,
                    paper_bgcolor: '#070b12',
                    plot_bgcolor: '#0a101a',
                    font: { color: '#cbd5e1', family: 'JetBrains Mono, monospace', size: 11 },
                    margin: { l: 52, r: 22, t: 36, b: 36 },
                };
                global.Plotly.react(host, parsed.data || [], layout, { responsive: true, displayModeBar: false });
                return;
            } catch (_) {
                // fallback to canvas below
            }
        }
        renderFallbackCanvasChart(
            predData.historical_data || [],
            predData.prediction_results || [],
            predData.actual_data || [],
            predData.prediction_type || 'Kronos Trajectory Forecast'
        );
    }

    function renderComparisonTable(predData) {
        const tbody = document.getElementById('ml-comparison-tbody');
        if (!tbody) return;

        const hasComp = Boolean(predData && predData.has_comparison && Array.isArray(predData.detailed_comparison));
        const rows = hasComp
            ? predData.detailed_comparison
            : (Array.isArray(predData?.prediction_results) ? predData.prediction_results : []);

        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">Run a Kronos trajectory forecast to inspect predicted bars vs. actuals.</td></tr>';
            return;
        }

        tbody.innerHTML = rows.slice(0, 120).map((r, idx) => {
            if (hasComp) {
                const actClose = Number(r.actual_close);
                const predClose = Number(r.pred_close);
                const diffPct = actClose > 0 ? (((predClose - actClose) / actClose) * 100).toFixed(2) : '0.00';
                const diffColor = Math.abs(Number(diffPct)) <= 1.0 ? '#34d399' : '#fbbf24';
                return `
                    <tr>
                        <td style="font-family:var(--font-mono);color:var(--text-muted);">${idx + 1}</td>
                        <td style="font-family:var(--font-mono);white-space:nowrap;">${esc(String(r.time || '').replace('T', ' ').slice(0, 19))}</td>
                        <td style="font-family:var(--font-mono);">${esc(r.actual_open)}</td>
                        <td style="font-family:var(--font-mono);color:#34d399;">${esc(r.actual_close)}</td>
                        <td style="font-family:var(--font-mono);color:#38bdf8;">${esc(r.pred_open)}</td>
                        <td style="font-family:var(--font-mono);color:#f59e0b;font-weight:700;">${esc(r.pred_close)}</td>
                        <td style="font-family:var(--font-mono);color:${diffColor};font-weight:700;">${Number(diffPct) >= 0 ? '+' : ''}${esc(diffPct)}%</td>
                    </tr>
                `;
            }
            return `
                <tr>
                    <td style="font-family:var(--font-mono);color:var(--text-muted);">+${idx + 1}</td>
                    <td style="font-family:var(--font-mono);white-space:nowrap;">${esc(String(r.timestamp || r.time || '').replace('T', ' ').slice(0, 19))}</td>
                    <td style="font-family:var(--font-mono);color:var(--text-muted);">TAIL_LIVE</td>
                    <td style="font-family:var(--font-mono);color:var(--text-muted);">--</td>
                    <td style="font-family:var(--font-mono);color:#38bdf8;">${esc(r.open)}</td>
                    <td style="font-family:var(--font-mono);color:#f59e0b;font-weight:700;">${esc(r.close)}</td>
                    <td style="font-family:var(--font-mono);color:var(--text-secondary);">H:${esc(r.high)} / L:${esc(r.low)}</td>
                </tr>
            `;
        }).join('');
    }

    async function runTrajectoryPredict() {
        const lookbackRaw = parseInt(document.getElementById('ml-lookback')?.value || '400', 10);
        const lookback = Math.max(20, Math.min(512, Number.isFinite(lookbackRaw) ? lookbackRaw : 400));
        const predLenRaw = parseInt(document.getElementById('ml-pred-len')?.value || '120', 10);
        const predLen = Math.max(5, Math.min(240, Number.isFinite(predLenRaw) ? predLenRaw : 120));
        const temperature = Number(document.getElementById('ml-temperature')?.value || '1.0');
        const useTail = Boolean(document.getElementById('ml-use-tail')?.checked ?? true);

        const btn = document.getElementById('ml-run-predict-btn');
        if (btn) {
            btn.disabled = true;
            btn.textContent = 'Predicting...';
        }
        try {
            const payload = {
                file_path: labState.activeFilePath || undefined,
                symbol: labState.activeSymbol || 'BTCUSDT',
                lookback,
                pred_len: predLen,
                temperature,
                use_tail: useTail,
            };
            const out = await apiPost('/api/predict', payload);
            labState.lastPrediction = out;
            setText('ml-predict-type', out.prediction_type || 'Forecast Complete');
            renderForecastChart(out);
            renderComparisonTable(out);
            notify(out.message || 'Forecast generated.', 'success');
        } catch (err) {
            notify(`Prediction failed: ${err.response?.data?.error || err.message || err}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Run Kronos Forecast';
            }
        }
    }

    // ------------------------------------------------------------------------
    // 5. EXECUTION TICKET & CANONICAL LEDGER TRADE REPORTER
    // ------------------------------------------------------------------------
    function switchTicketTab(tab) {
        labState.activeTicketTab = tab;
        document.querySelectorAll('.ml-ticket-tab').forEach((b) => {
            b.classList.toggle('active', b.getAttribute('data-ml-ticket-tab') === tab);
        });
        document.querySelectorAll('[data-ml-ticket-pane]').forEach((p) => {
            p.style.display = p.getAttribute('data-ml-ticket-pane') === tab ? 'block' : 'none';
        });
    }

    async function submitPaperOrderTicket(e) {
        if (e) e.preventDefault();
        const symbol = (document.getElementById('ml-ord-symbol')?.value || 'BTCUSDT').trim().toUpperCase();
        const side = document.getElementById('ml-ord-side')?.value || 'BUY';
        const notional = document.getElementById('ml-ord-notional')?.value || '50';
        const priceVal = (document.getElementById('ml-ord-price')?.value || '').trim();

        try {
            const out = await apiPost('/api/bot/place-order', {
                symbol,
                side,
                notional,
                ...(priceVal ? { price: priceVal } : {}),
            });
            setText('ml-ticket-result', out.message || JSON.stringify(out));
            notify(out.message || `Paper ticket placed for ${symbol}`, 'success');
            if (typeof global.loadBotDashboard === 'function') global.loadBotDashboard();
        } catch (err) {
            const msg = err.response?.data?.error || err.message || String(err);
            setText('ml-ticket-result', `Rejected: ${msg}`);
            notify(`Paper ticket error: ${msg}`, 'error');
        }
    }

    async function checkLiveOrderGate() {
        try {
            const out = await apiPost('/api/live/place-order', {});
            setText('ml-ticket-result', out.message || JSON.stringify(out));
            notify('Live order gate checked.', 'info');
        } catch (err) {
            const msg = err.response?.data?.error || err.message || String(err);
            setText('ml-ticket-result', `Live Execution Guard: ${msg}`);
            notify(`Live Execution Guard: ${msg}`, 'info');
        }
    }

    async function submitCanonicalTradeReport(e) {
        if (e) e.preventDefault();
        const botId = document.getElementById('ml-rep-bot')?.value || 'MACRO';
        const mode = document.getElementById('ml-rep-mode')?.value || 'PAPER';
        const symbol = (document.getElementById('ml-rep-symbol')?.value || 'BTCUSDT').trim().toUpperCase();
        const side = document.getElementById('ml-rep-side')?.value || 'BUY';
        const entryPrice = (document.getElementById('ml-rep-entry')?.value || '').trim();
        const exitPrice = (document.getElementById('ml-rep-exit')?.value || '').trim();
        const qty = (document.getElementById('ml-rep-qty')?.value || '').trim();
        const pnl = (document.getElementById('ml-rep-pnl')?.value || '').trim();
        const reason = (document.getElementById('ml-rep-reason')?.value || 'MANUAL_AUDIT_REPORT').trim();

        if (!symbol || !entryPrice || !qty) {
            notify('Symbol, Entry Price, and Quantity are required.', 'error');
            return;
        }
        try {
            const out = await apiPost('/api/trades/report', {
                bot_id: botId,
                execution_mode: mode,
                symbol,
                side,
                entry_price: entryPrice,
                exit_price: exitPrice || entryPrice,
                quantity: qty,
                ...(pnl ? { realized_pnl_usd: pnl } : {}),
                exit_reason: reason,
            });
            setText('ml-ticket-result', `Ledger Recorded: ${out.record?.trade_id || symbol} (inserted=${out.inserted})`);
            notify(`Trade reported to unified ledger (${symbol}).`, 'success');
            if (typeof global.loadConsolidatedTradesLedger === 'function') {
                global.loadConsolidatedTradesLedger(true);
            }
        } catch (err) {
            const msg = err.response?.data?.error || err.message || String(err);
            setText('ml-ticket-result', `Report Error: ${msg}`);
            notify(`Trade report failed: ${msg}`, 'error');
        }
    }

    // ------------------------------------------------------------------------
    // 6. SCALPER AWS SYNC ACTION (/api/scalper/sync-aws)
    // ------------------------------------------------------------------------
    async function syncScalperAwsRules() {
        try {
            const out = await apiPost('/api/scalper/sync-aws', {});
            notify(out.message || 'Scalper distilled rules synced.', 'success');
        } catch (err) {
            notify(`AWS sync failed: ${err.response?.data?.error || err.message || err}`, 'error');
        }
    }

    // ------------------------------------------------------------------------
    // 7. INITIALIZATION & LIFECYCLE
    // ------------------------------------------------------------------------
    async function loadModelLab() {
        const [modR, modStR, symR, filesR] = await Promise.allSettled([
            apiGet('/api/available-models'),
            apiGet('/api/model-status'),
            apiGet('/api/binance/symbols'),
            apiGet('/api/data-files'),
        ]);

        if (modR.status === 'fulfilled' && modR.value?.models) {
            labState.models = modR.value.models;
        }
        if (modStR.status === 'fulfilled' && modStR.value) {
            labState.modelStatus = modStR.value;
        }
        if (symR.status === 'fulfilled' && symR.value) {
            if (Array.isArray(symR.value.symbols)) labState.symbols = symR.value.symbols;
            if (Array.isArray(symR.value.intervals)) labState.intervals = symR.value.intervals;
        }
        if (filesR.status === 'fulfilled' && Array.isArray(filesR.value)) {
            labState.dataFiles = filesR.value;
        }

        renderModelStatusHeader();
        renderModelRegistry();
        renderSymbolSelects();
        renderDataFilesList();

        if (!labState.activeFilePath && labState.dataFiles.length) {
            await loadCsvDataset(labState.dataFiles[0].path);
        }
    }

    function bindEvents() {
        if (labState.initialized) return;
        labState.initialized = true;

        document.getElementById('ml-mount-btn')?.addEventListener('click', mountSelectedModel);
        document.getElementById('ml-fetch-klines-btn')?.addEventListener('click', fetchBinanceKlinesToLab);
        document.getElementById('ml-run-predict-btn')?.addEventListener('click', runTrajectoryPredict);
        document.getElementById('ml-csv-filter')?.addEventListener('input', renderDataFilesList);
        document.getElementById('ml-paper-order-form')?.addEventListener('submit', submitPaperOrderTicket);
        document.getElementById('ml-live-gate-btn')?.addEventListener('click', checkLiveOrderGate);
        document.getElementById('ml-trade-report-form')?.addEventListener('submit', submitCanonicalTradeReport);

        document.querySelectorAll('.ml-ticket-tab').forEach((btn) => {
            btn.addEventListener('click', () => switchTicketTab(btn.getAttribute('data-ml-ticket-tab')));
        });
    }

    function init() {
        bindEvents();
        refreshTelemetryAndModelRail();
        if (global.KronosUI && typeof global.KronosUI.registerPollTask === 'function') {
            global.KronosUI.registerPollTask('rail-telemetry-models', refreshTelemetryAndModelRail, 8000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    global.loadModelLab = loadModelLab;
    global.syncScalperAwsRules = syncScalperAwsRules;
    global.refreshTelemetryAndModelRail = refreshTelemetryAndModelRail;
})(window);
