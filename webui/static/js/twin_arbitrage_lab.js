/**
 * ============================================================================
 * KRONOS TWIN ARBITRAGE WORKSTATION (BOT-05 vs BOT-06)
 * + 512h Causal Backtest Duel (/api/bot5/backtest vs /api/bot6/backtest)
 * + AWS NEURAL PACKET INGEST VERIFIER (/api/kronos-bot/aws-ingest)
 * + PYTHON TELEMETRY HUB (:8765/swarm) LIVE PING/ENVELOPE PROBE
 * Preserves exact-decimal strings from backend (Zero JS float math on prices/PnL).
 * ============================================================================
 */
(function (global) {
    'use strict';

    const TA_TAB_KEY = 'kronos_twin_arena_tab_v1';
    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));
    const notify = (msg, type) => {
        if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        } else if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        }
    };

    const taState = {
        symbol: 'BTCUSDT',
        interval: '1h',
        activeTab: 'charts',
        gateFilter: 'ALL',
        scanFilter: 'ALL',
        autoSync: false,
        autoSyncTimer: null,
        b5Chart: null,
        b6Chart: null,
        b5Scan: null,
        b6Scan: null,
        foundation: null,
        duelB5: null,
        duelB6: null,
        loading: false,
    };

    try {
        const savedTab = localStorage.getItem(TA_TAB_KEY);
        if (savedTab && ['charts', 'scanner', 'backtest'].includes(savedTab)) {
            taState.activeTab = savedTab;
        }
    } catch (_) {}

    const pyHub = {
        ws: null,
        lastPingSentMs: 0,
        logs: [],
    };

    function setText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val == null || val === '' ? '--' : String(val);
    }

    function strVal(v, prefix, suffix) {
        if (v === undefined || v === null || v === '') return '--';
        return `${prefix || ''}${String(v)}${suffix || ''}`;
    }

    // ------------------------------------------------------------------------
    // WORKSTATION TAB & FILTER CONTROLS
    // ------------------------------------------------------------------------
    function switchTwinArenaTab(tabName) {
        if (!['charts', 'scanner', 'backtest'].includes(tabName)) return;
        taState.activeTab = tabName;
        try { localStorage.setItem(TA_TAB_KEY, tabName); } catch (_) {}

        const root = document.getElementById('view-twin-arena');
        if (!root) return;
        root.querySelectorAll('[data-ta-tab]').forEach((btn) => {
            const act = btn.getAttribute('data-ta-tab') === tabName;
            btn.classList.toggle('is-active', act);
            btn.setAttribute('aria-selected', act ? 'true' : 'false');
        });
        root.querySelectorAll('[data-ta-pane]').forEach((pane) => {
            pane.classList.toggle('is-active', pane.getAttribute('data-ta-pane') === tabName);
        });
        if (tabName === 'charts') {
            setTimeout(() => {
                if (typeof global.resizeTwinArbitrageCharts === 'function') {
                    global.resizeTwinArbitrageCharts();
                }
            }, 60);
        }
    }

    function toggleTwinAutoSync() {
        taState.autoSync = !taState.autoSync;
        const btn = document.getElementById('ta-autosync-btn');
        if (btn) {
            btn.textContent = taState.autoSync ? 'Auto-Sync: ON (15s)' : 'Auto-Sync: OFF';
            btn.className = taState.autoSync ? 'btn-primary btn-sm' : 'btn-secondary btn-sm';
        }
        if (taState.autoSyncTimer) {
            clearInterval(taState.autoSyncTimer);
            taState.autoSyncTimer = null;
        }
        if (taState.autoSync) {
            taState.autoSyncTimer = setInterval(() => {
                const viewEl = document.getElementById('view-twin-arena');
                if (!document.hidden && viewEl && viewEl.style.display !== 'none' && !taState.loading) {
                    loadTwinArbitrageStudio();
                }
            }, 15000);
            notify('Twin Arbitrage Auto-Sync enabled (15s)', 'info');
        }
    }

    function openTwinInspector(title, subtitle, payload) {
        if (typeof global.openKronosInspector === 'function') {
            global.openKronosInspector({
                title,
                subtitle,
                badge: 'TWIN ARBITRAGE',
                data: payload,
            });
        }
    }

    function inspectTwinActive(botId) {
        const c = botId === 'BOT-06' ? (taState.b6Chart || {}) : (taState.b5Chart || {});
        const scan = botId === 'BOT-06' ? taState.b6Scan : taState.b5Scan;
        const ev = c.evaluation || (scan?.evaluations || []).find((x) => x.symbol === taState.symbol) || {};
        openTwinInspector(
            `${botId} · ${taState.symbol}`,
            `Interval ${taState.interval} · ${ev.approved ? 'APPROVED' : (ev.veto_reason || 'STANDBY')}`,
            {
                symbol: taState.symbol,
                interval: taState.interval,
                evaluation: ev,
                active_position: c.active_position || null,
            }
        );
    }

    // ------------------------------------------------------------------------
    // 1. TWIN ARBITRAGE STUDIO (BOT-05 TREND RUNNER vs BOT-06 GTX MAKER)
    // ------------------------------------------------------------------------
    async function loadTwinArbitrageStudio(symbolOverride, intervalOverride) {
        if (symbolOverride) taState.symbol = String(symbolOverride).toUpperCase();
        if (intervalOverride) taState.interval = String(intervalOverride).toLowerCase();

        const symSel = document.getElementById('ta-symbol-select');
        if (symSel) symSel.value = taState.symbol;
        setText('ta-duel-symbol-lbl', taState.symbol);

        document.querySelectorAll('[data-ta-tf]').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-ta-tf') === taState.interval);
        });

        taState.loading = true;
        setText('ta-sync-chip', `Syncing ${taState.symbol} (${taState.interval})...`);

        const [c5R, c6R, s5R, s6R, fndR] = await Promise.allSettled([
            axios.get(`/api/bot5/chart/${encodeURIComponent(taState.symbol)}`, { params: { interval: taState.interval }, timeout: 12000 }),
            axios.get(`/api/bot6/chart/${encodeURIComponent(taState.symbol)}`, { params: { interval: taState.interval }, timeout: 12000 }),
            axios.get('/api/bot5/scan', { timeout: 12000 }),
            axios.get('/api/bot6/scan', { timeout: 12000 }),
            axios.get('/api/neon-twins/foundation', { timeout: 10000 }),
        ]);

        if (c5R.status === 'fulfilled' && c5R.value?.data?.chart) taState.b5Chart = c5R.value.data.chart;
        if (c6R.status === 'fulfilled' && c6R.value?.data?.chart) taState.b6Chart = c6R.value.data.chart;
        if (s5R.status === 'fulfilled' && s5R.value?.data?.scanner) taState.b5Scan = s5R.value.data.scanner;
        if (s6R.status === 'fulfilled' && s6R.value?.data?.scanner) taState.b6Scan = s6R.value.data.scanner;
        if (fndR.status === 'fulfilled' && fndR.value?.data?.foundation) taState.foundation = fndR.value.data.foundation;

        taState.loading = false;
        const utcNow = new Date().toISOString().slice(11, 19);
        setText('ta-sync-chip', `Synced · ${taState.symbol} · ${taState.interval} · ${utcNow}Z`);
        renderTwinStudio();
    }

    function renderGateDiffMatrix(ev5, ev6) {
        const diffHost = document.getElementById('ta-gate-diff-grid');
        if (!diffHost) return;
        const g5List = Array.isArray(ev5.gates) ? ev5.gates : [];
        const g6List = Array.isArray(ev6.gates) ? ev6.gates : [];
        const count = Math.max(g5List.length, g6List.length);

        let diffCount = 0;
        const items = [];
        for (let i = 0; i < count; i++) {
            const g5 = g5List[i] || {};
            const g6 = g6List[i] || {};
            const divergent = Boolean(g5.passed) !== Boolean(g6.passed);
            if (divergent) diffCount += 1;
            items.push({ idx: i, g5, g6, divergent });
        }

        setText('ta-tab-diff-badge', `${diffCount}/${count || 6} DIFF`);

        const filtered = items.filter((it) => {
            if (taState.gateFilter === 'DIVERGENT') return it.divergent;
            if (taState.gateFilter === 'ALIGNED') return !it.divergent;
            return true;
        });

        if (!filtered.length) {
            diffHost.innerHTML = `<div class="empty-cell">${count ? 'No gates match the selected filter.' : 'Run Twin Scan to inspect gate-by-gate divergence.'}</div>`;
            return;
        }

        diffHost.innerHTML = filtered.map((it) => {
            const { idx, g5, g6, divergent } = it;
            return `
                <div class="ta-gate-diff-card ${divergent ? 'is-divergent' : ''}" data-ta-gate-idx="${idx}" title="Click to inspect full Gate ${idx + 1} telemetry">
                    <div class="ta-gate-diff-row" style="color:#94a3b8;font-weight:800;">
                        <span>GATE ${idx + 1}</span>
                        <span style="color:${divergent ? '#fbbf24' : '#34d399'};">${divergent ? 'DIVERGENT' : 'ALIGNED'}</span>
                    </div>
                    <div class="ta-gate-diff-row">
                        <span class="text-cyan">BOT-05</span>
                        <span class="${g5.passed ? 'text-pos' : 'text-neg'}">${g5.passed ? 'PASS' : 'VETO'}</span>
                    </div>
                    <div style="font-size:10px;color:#94a3b8;">${esc(g5.label || '--')}</div>
                    <div class="ta-gate-diff-row" style="margin-top:3px;border-top:1px solid rgba(51,65,85,0.45);padding-top:4px;">
                        <span style="color:#2dd4bf;">BOT-06</span>
                        <span class="${g6.passed ? 'text-pos' : 'text-neg'}">${g6.passed ? 'PASS' : 'VETO'}</span>
                    </div>
                    <div style="font-size:10px;color:#94a3b8;">${esc(g6.label || '--')}</div>
                </div>
            `;
        }).join('');

        diffHost.querySelectorAll('[data-ta-gate-idx]').forEach((card) => {
            card.addEventListener('click', () => {
                const idx = Number(card.getAttribute('data-ta-gate-idx'));
                const it = items.find((x) => x.idx === idx);
                if (!it) return;
                openTwinInspector(
                    `${taState.symbol} · Gate ${idx + 1}`,
                    it.divergent ? 'DIVERGENT GATE' : 'ALIGNED GATE',
                    { symbol: taState.symbol, gate_index: idx + 1, bot05_gate: it.g5, bot06_gate: it.g6 }
                );
            });
        });
    }

    function renderScannerTable() {
        const tbody = document.getElementById('ta-scanner-tbody');
        if (!tbody) return;
        const list5 = taState.b5Scan?.evaluations || [];
        const list6 = taState.b6Scan?.evaluations || [];
        const bySym6 = new Map(list6.map((r) => [r.symbol, r]));
        const syms = list5.length ? list5.map((r) => r.symbol) : list6.map((r) => r.symbol);
        const bySym5 = new Map(list5.map((r) => [r.symbol, r]));

        const filteredSyms = syms.filter((sym) => {
            const r5 = bySym5.get(sym) || {};
            const r6 = bySym6.get(sym) || {};
            const a5 = Boolean(r5.approved);
            const a6 = Boolean(r6.approved);
            if (taState.scanFilter === 'BOTH_READY') return a5 && a6;
            if (taState.scanFilter === 'B5_ONLY') return a5 && !a6;
            if (taState.scanFilter === 'B6_ONLY') return a6 && !a5;
            if (taState.scanFilter === 'DIVERGENT') return a5 !== a6 || (r5.direction !== r6.direction);
            return true;
        });

        setText('ta-tab-scan-badge', `${filteredSyms.length} SYMS`);

        if (!filteredSyms.length) {
            tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No Tier-1 twin evaluations match the selected filter.</td></tr>';
            return;
        }

        tbody.innerHTML = filteredSyms
            .map((sym) => {
                const r5 = bySym5.get(sym) || {};
                const r6 = bySym6.get(sym) || {};
                const isSel = sym === taState.symbol;
                return `<tr data-ta-sym="${esc(sym)}" style="cursor:pointer;${isSel ? 'background:rgba(56,189,248,0.08);' : ''}">
                    <td><strong>${esc(sym)}</strong></td>
                    <td class="mono">${strVal(r5.mark_price ?? r6.mark_price, '$')}</td>
                    <td class="mono">${esc(r5.direction || '--')} · ${esc(r5.conviction_pct ?? '--')}%</td>
                    <td style="font-size:11px;" class="${r5.approved ? 'text-pos' : 'text-muted'}">${esc(r5.approved ? 'READY (2.30R)' : (r5.veto_reason || 'VETO'))}</td>
                    <td class="mono text-cyan">${strVal(r6.passive_limit_price, '$')} (-${esc(r6.limit_discount_bps ?? 0)}bps)</td>
                    <td class="mono">${esc(r6.direction || '--')} · ${esc(r6.conviction_pct ?? '--')}%</td>
                    <td style="font-size:11px;" class="${r6.approved ? 'text-pos' : 'text-muted'}">${esc(r6.approved ? 'READY (GTX 1.55R)' : (r6.veto_reason || 'VETO'))}</td>
                    <td onclick="event.stopPropagation()" style="white-space:nowrap;">
                        <button type="button" class="btn-secondary btn-sm" data-ta-inspect-sym="${esc(sym)}">Inspect</button>
                        <button type="button" class="btn-secondary btn-sm" onclick="window.dispatchBot5OrderUI && window.dispatchBot5OrderUI('${esc(sym)}', ${!r5.approved})">Stage B5</button>
                        <button type="button" class="btn-secondary btn-sm" onclick="window.dispatchBot6OrderUI && window.dispatchBot6OrderUI('${esc(sym)}', ${!r6.approved})">Stage B6</button>
                    </td>
                </tr>`;
            })
            .join('');

        tbody.querySelectorAll('tr[data-ta-sym]').forEach((tr) => {
            tr.addEventListener('click', () => {
                const sym = tr.getAttribute('data-ta-sym');
                loadTwinArbitrageStudio(sym);
            });
        });
        tbody.querySelectorAll('[data-ta-inspect-sym]').forEach((btn) => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const sym = btn.getAttribute('data-ta-inspect-sym');
                openTwinInspector(
                    `${sym} · Twin Scan Comparison`,
                    'BOT-05 Trend Runner vs BOT-06 GTX Maker',
                    { symbol: sym, bot05: bySym5.get(sym) || null, bot06: bySym6.get(sym) || null }
                );
            });
        });
    }

    function renderFoundationCards() {
        const host = document.getElementById('ta-foundation-summary');
        if (!host) return;
        const f5 = taState.foundation?.bot5_trend_runner_foundation;
        const f6 = taState.foundation?.bot6_maker_arbiter_foundation;
        if (!f5 && !f6) return;

        const renderObj = (title, obj, cls) => {
            if (!obj) return '';
            const entries = Object.entries(obj).filter(([, v]) => typeof v !== 'object' || v === null).slice(0, 6);
            return `
                <div class="ta-duel-card ${cls}">
                    <strong>${esc(title)}</strong>
                    <div class="ta-duel-kpis">
                        ${entries.map(([k, v]) => `
                            <div class="ta-duel-kpi">
                                <span>${esc(k.replace(/_/g, ' '))}</span>
                                <strong>${esc(String(v))}</strong>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
        };
        host.innerHTML = renderObj('BOT-05 · 293-Trade Trend Cohort', f5, 'is-b5')
            + renderObj('BOT-06 · GTX Maker Savings Cohort', f6, 'is-b6');
    }

    function renderTwinStudio() {
        const c5 = taState.b5Chart || {};
        const c6 = taState.b6Chart || {};

        if (typeof global.renderTwinLightweightChart === 'function') {
            if (c5.overlay) global.renderTwinLightweightChart('ta-b5-chart', c5, { upColor: '#22d3ee', showTrail: true });
            if (c6.overlay) global.renderTwinLightweightChart('ta-b6-chart', c6, { upColor: '#2dd4bf', showTrail: false });
        }

        const ev5 = c5.evaluation || (taState.b5Scan?.evaluations || []).find((x) => x.symbol === taState.symbol) || {};
        const ev6 = c6.evaluation || (taState.b6Scan?.evaluations || []).find((x) => x.symbol === taState.symbol) || {};
        const t5 = c5.active_position || ev5.ticket || null;
        const t6 = c6.active_position || ev6.ticket || null;

        setText('ta-b5-verdict', ev5.approved ? `APPROVED (${ev5.direction})` : (ev5.veto_reason || 'STANDBY'));
        setText('ta-b6-verdict', ev6.approved ? `APPROVED (${ev6.direction})` : (ev6.veto_reason || 'STANDBY'));

        // Exact-decimal bracket strips (backend strings preserved verbatim)
        setText('ta-b5-entry', t5 ? strVal(t5.entry_price, '$') : '--');
        setText('ta-b5-sl', t5 ? strVal(t5.stop_loss, '$') : '--');
        setText('ta-b5-be', t5 ? strVal(t5.be_lock_trigger, '$') : '--');
        setText('ta-b5-tp', t5 ? strVal(t5.take_profit, '$') : '--');
        setText('ta-b5-fee', t5 ? strVal(t5.fee_to_tp_ratio_pct, '', '%') : '--');

        setText('ta-b6-limit', t6 ? strVal(t6.entry_price, '$') : '--');
        setText('ta-b6-sl', t6 ? strVal(t6.stop_loss, '$') : '--');
        setText('ta-b6-be', t6 ? strVal(t6.be_lock_trigger, '$') : '--');
        setText('ta-b6-tp', t6 ? strVal(t6.take_profit, '$') : '--');
        setText('ta-b6-fee', t6 ? strVal(t6.fee_to_tp_ratio_pct, '', '%') : '--');

        const f5 = taState.foundation?.bot5_trend_runner_foundation;
        const f6 = taState.foundation?.bot6_maker_arbiter_foundation;
        if (f5) setText('ta-b5-fnd-chip', `293-Trade Cohort: ${f5.win_rate_pct}% WR · ${f5.profit_factor}x PF`);
        if (f6) setText('ta-b6-fnd-chip', `Maker Saved: $${f6.maker_fee_savings_usd} · ${f6.profit_factor}x PF`);

        renderGateDiffMatrix(ev5, ev6);
        renderScannerTable();
        renderFoundationCards();
    }

    // ------------------------------------------------------------------------
    // 512H TWIN BACKTEST DUEL (/api/bot5/backtest vs /api/bot6/backtest)
    // ------------------------------------------------------------------------
    function renderDuelKpis(hostId, bt) {
        const el = document.getElementById(hostId);
        if (!el || !bt) return;
        const items = [
            ['Trades', bt.trades_count ?? '--'],
            ['Win Rate', strVal(bt.win_rate_pct, '', '%')],
            ['Profit Factor', strVal(bt.profit_factor, '', 'x')],
            ['Net Return', strVal(bt.net_return_pct, '', '%')],
            ['Final Equity', strVal(bt.final_equity_usd, '$')],
            ['Max DD', strVal(bt.max_drawdown_pct, '', '%')],
        ];
        el.innerHTML = items.map(([k, v]) => `
            <div class="ta-duel-kpi"><span>${esc(k)}</span><strong>${esc(String(v))}</strong></div>
        `).join('');
    }

    async function runTwinBacktestDuel() {
        const btn = document.getElementById('ta-run-duel-btn');
        const sym = taState.symbol || 'BTCUSDT';
        if (btn) {
            btn.disabled = true;
            btn.textContent = `Running 512h Duel (${sym})...`;
        }
        setText('ta-duel-b5-status', 'Running...');
        setText('ta-duel-b6-status', 'Running...');
        try {
            const [r5, r6] = await Promise.allSettled([
                axios.post('/api/bot5/backtest', { symbol: sym }, { timeout: 25000 }),
                axios.post('/api/bot6/backtest', { symbol: sym }, { timeout: 25000 }),
            ]);
            if (r5.status === 'fulfilled' && r5.value?.data?.backtest) {
                taState.duelB5 = r5.value.data.backtest;
                renderDuelKpis('ta-duel-b5-kpis', taState.duelB5);
                setText('ta-duel-b5-status', `${sym} · ${taState.duelB5.trades_count ?? 0} trades`);
            } else {
                setText('ta-duel-b5-status', 'Error');
            }
            if (r6.status === 'fulfilled' && r6.value?.data?.backtest) {
                taState.duelB6 = r6.value.data.backtest;
                renderDuelKpis('ta-duel-b6-kpis', taState.duelB6);
                setText('ta-duel-b6-status', `${sym} · ${taState.duelB6.trades_count ?? 0} trades`);
            } else {
                setText('ta-duel-b6-status', 'Error');
            }
            setText('ta-tab-bt-badge', `${sym} DONE`);
            notify(`512h Twin Backtest Duel complete for ${sym}`, 'success');
        } catch (err) {
            notify(`512h Twin Duel failed: ${err.message}`, 'error');
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.textContent = 'Run 512h Twin Duel';
            }
        }
    }

    // ------------------------------------------------------------------------
    // 2. PURE KRONOS AWS SIGNAL INGEST VERIFIER (/api/kronos-bot/aws-ingest)
    // ------------------------------------------------------------------------
    async function submitAwsIngestProbe(e) {
        if (e) e.preventDefault();
        const packetId = (document.getElementById('ml-aws-packet-id')?.value || `PKT-${Date.now()}`).trim();
        const symbol = (document.getElementById('ml-aws-symbol')?.value || 'BTCUSDT').trim().toUpperCase();
        const side = document.getElementById('ml-aws-side')?.value || 'BUY';
        const provenance = document.getElementById('ml-aws-prov')?.value || 'NEURAL';
        const outEl = document.getElementById('ml-aws-ingest-log');

        try {
            const resp = await axios.post('/api/kronos-bot/aws-ingest', {
                packet_id: packetId,
                symbol,
                side,
                provenance,
            });
            if (outEl) outEl.textContent = `HTTP 200 ACCEPTED\n${JSON.stringify(resp.data, null, 2)}`;
            notify(`AWS Signal Packet accepted: ${packetId}`, 'success');
        } catch (err) {
            const status = err?.response?.status || 'ERR';
            const data = err?.response?.data || { error: err.message };
            if (outEl) outEl.textContent = `HTTP ${status}\n${JSON.stringify(data, null, 2)}`;
            notify(`AWS Ingest Guard (${status}): ${data.error || err.message}`, 'info');
        }
    }

    // ------------------------------------------------------------------------
    // 3. PYTHON TELEMETRY HUB (webui/telemetry_hub.py · ws://<host>:8765/swarm)
    // ------------------------------------------------------------------------
    function appendPyHubLog(line) {
        const ts = new Date().toISOString().slice(11, 19);
        pyHub.logs.unshift(`[${ts}] ${line}`);
        if (pyHub.logs.length > 18) pyHub.logs.length = 18;
        const el = document.getElementById('ml-pyhub-log');
        if (el) el.textContent = pyHub.logs.join('\n');
    }

    function connectPythonTelemetryHub() {
        const host = window.location.hostname || 'localhost';
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = `${proto}//${host}:8765/swarm`;

        if (pyHub.ws) {
            try { pyHub.ws.close(); } catch (_) {}
            pyHub.ws = null;
        }

        setText('ml-pyhub-status', `CONNECTING (${url})`);
        appendPyHubLog(`Dialing Python TelemetryHub at ${url}...`);

        try {
            const ws = new WebSocket(url);
            pyHub.ws = ws;

            ws.onopen = () => {
                setText('ml-pyhub-status', 'CONNECTED (:8765/swarm)');
                appendPyHubLog('Connected to webui/telemetry_hub.py! Sending initial PING...');
                sendPythonHubPing();
            };

            ws.onmessage = (ev) => {
                try {
                    const msg = JSON.parse(ev.data);
                    if (msg.type === 'PONG' && pyHub.lastPingSentMs > 0) {
                        const rtt = Date.now() - pyHub.lastPingSentMs;
                        setText('ml-pyhub-rtt', `${rtt} ms`);
                        appendPyHubLog(`PONG received (RTT ${rtt} ms)`);
                        pyHub.lastPingSentMs = 0;
                    } else {
                        const summary = msg.payload?.symbol || msg.payload?.botId || `${(msg.payload?.bots || []).length} bots` || '';
                        appendPyHubLog(`${msg.type} ${summary ? '· ' + summary : ''}`);
                    }
                } catch (_) {
                    appendPyHubLog(`RAW: ${String(ev.data).slice(0, 120)}`);
                }
            };

            ws.onerror = () => {
                setText('ml-pyhub-status', 'STANDBY (Port 8765 Offline)');
                appendPyHubLog('Python TelemetryHub (:8765) not running locally (Node :3000/swarm remains active).');
            };

            ws.onclose = () => {
                if (pyHub.ws === ws) {
                    setText('ml-pyhub-status', 'DISCONNECTED');
                }
            };
        } catch (err) {
            setText('ml-pyhub-status', 'UNAVAILABLE');
            appendPyHubLog(`WebSocket init error: ${err.message}`);
        }
    }

    function sendPythonHubPing() {
        if (!pyHub.ws || pyHub.ws.readyState !== WebSocket.OPEN) {
            connectPythonTelemetryHub();
            return;
        }
        pyHub.lastPingSentMs = Date.now();
        pyHub.ws.send(JSON.stringify({ action: 'PING' }));
    }

    function bindProbesAndWorkstation() {
        document.getElementById('ml-aws-ingest-form')?.addEventListener('submit', submitAwsIngestProbe);
        document.getElementById('ml-pyhub-connect-btn')?.addEventListener('click', connectPythonTelemetryHub);
        document.getElementById('ml-pyhub-ping-btn')?.addEventListener('click', sendPythonHubPing);

        document.querySelectorAll('[data-ta-gate-filter]').forEach((btn) => {
            btn.addEventListener('click', () => {
                taState.gateFilter = btn.getAttribute('data-ta-gate-filter') || 'ALL';
                document.querySelectorAll('[data-ta-gate-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
                const c5 = taState.b5Chart || {};
                const c6 = taState.b6Chart || {};
                const ev5 = c5.evaluation || (taState.b5Scan?.evaluations || []).find((x) => x.symbol === taState.symbol) || {};
                const ev6 = c6.evaluation || (taState.b6Scan?.evaluations || []).find((x) => x.symbol === taState.symbol) || {};
                renderGateDiffMatrix(ev5, ev6);
            });
        });

        document.querySelectorAll('[data-ta-scan-filter]').forEach((btn) => {
            btn.addEventListener('click', () => {
                taState.scanFilter = btn.getAttribute('data-ta-scan-filter') || 'ALL';
                document.querySelectorAll('[data-ta-scan-filter]').forEach((b) => b.classList.toggle('is-active', b === btn));
                renderScannerTable();
            });
        });

        document.addEventListener('keydown', (e) => {
            const viewEl = document.getElementById('view-twin-arena');
            if (!viewEl || viewEl.style.display === 'none') return;
            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
            if (e.key === '[' || e.key === ']') {
                const sel = document.getElementById('ta-symbol-select');
                if (!sel || !sel.options.length) return;
                e.preventDefault();
                const idx = sel.selectedIndex >= 0 ? sel.selectedIndex : 0;
                const next = e.key === ']' ? (idx + 1) % sel.options.length : (idx - 1 + sel.options.length) % sel.options.length;
                loadTwinArbitrageStudio(sel.options[next].value);
            }
        });

        switchTwinArenaTab(taState.activeTab);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindProbesAndWorkstation);
    } else {
        bindProbesAndWorkstation();
    }

    global.loadTwinArbitrageStudio = loadTwinArbitrageStudio;
    global.switchTwinArenaTab = switchTwinArenaTab;
    global.toggleTwinAutoSync = toggleTwinAutoSync;
    global.inspectTwinActive = inspectTwinActive;
    global.runTwinBacktestDuel = runTwinBacktestDuel;
    global.resizeTwinArbitrageCharts = function () {
        if (typeof global.resizeTwinLightweightChart === 'function') {
            global.resizeTwinLightweightChart('ta-b5-chart');
            global.resizeTwinLightweightChart('ta-b6-chart');
        }
    };
})(window);
