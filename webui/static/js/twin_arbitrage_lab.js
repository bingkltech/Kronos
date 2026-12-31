/**
 * ============================================================================
 * KRONOS TWIN ARBITRAGE STUDIO (BOT-05 vs BOT-06)
 * + AWS NEURAL PACKET INGEST VERIFIER (/api/kronos-bot/aws-ingest)
 * + PYTHON TELEMETRY HUB (:8765/swarm) LIVE PING/ENVELOPE PROBE
 * Preserves exact-decimal strings from backend (Zero JS float math on prices/PnL).
 * ============================================================================
 */
(function (global) {
    'use strict';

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
        b5Chart: null,
        b6Chart: null,
        b5Scan: null,
        b6Scan: null,
        foundation: null,
        loading: false,
    };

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
    // 1. TWIN ARBITRAGE STUDIO (BOT-05 TREND RUNNER vs BOT-06 GTX MAKER)
    // ------------------------------------------------------------------------
    async function loadTwinArbitrageStudio(symbolOverride, intervalOverride) {
        if (symbolOverride) taState.symbol = String(symbolOverride).toUpperCase();
        if (intervalOverride) taState.interval = String(intervalOverride).toLowerCase();

        const symSel = document.getElementById('ta-symbol-select');
        if (symSel) symSel.value = taState.symbol;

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
        setText('ta-sync-chip', `Synced · ${taState.symbol} · ${taState.interval}`);
        renderTwinStudio();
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

        // 293-Trade Foundation Header Chips
        const f5 = taState.foundation?.bot5_trend_runner_foundation;
        const f6 = taState.foundation?.bot6_maker_arbiter_foundation;
        if (f5) setText('ta-b5-fnd-chip', `293-Trade Cohort: ${f5.win_rate_pct}% WR · ${f5.profit_factor}x PF`);
        if (f6) setText('ta-b6-fnd-chip', `Maker Saved: $${f6.maker_fee_savings_usd} · ${f6.profit_factor}x PF`);

        // Side-by-Side 6-Gate Diff Matrix
        const diffHost = document.getElementById('ta-gate-diff-grid');
        if (diffHost) {
            const g5List = Array.isArray(ev5.gates) ? ev5.gates : [];
            const g6List = Array.isArray(ev6.gates) ? ev6.gates : [];
            const count = Math.max(g5List.length, g6List.length);
            if (!count) {
                diffHost.innerHTML = '<div class="empty-cell">Run Twin Scan to inspect gate-by-gate divergence.</div>';
            } else {
                const cards = [];
                for (let i = 0; i < count; i++) {
                    const g5 = g5List[i] || {};
                    const g6 = g6List[i] || {};
                    cards.push(`
                        <div class="ta-gate-diff-card">
                            <div class="ta-gate-diff-row" style="color:#94a3b8;font-weight:800;">
                                <span>GATE ${i + 1}</span>
                                <span>${g5.passed === g6.passed ? 'ALIGNED' : 'DIVERGENT'}</span>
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
                    `);
                }
                diffHost.innerHTML = cards.join('');
            }
        }

        // Synchronized Fleet Comparison Scanner Table
        const tbody = document.getElementById('ta-scanner-tbody');
        if (tbody) {
            const list5 = taState.b5Scan?.evaluations || [];
            const list6 = taState.b6Scan?.evaluations || [];
            const bySym6 = new Map(list6.map((r) => [r.symbol, r]));
            const syms = list5.length ? list5.map((r) => r.symbol) : list6.map((r) => r.symbol);
            const bySym5 = new Map(list5.map((r) => [r.symbol, r]));

            if (!syms.length) {
                tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No Tier-1 twin evaluations available yet.</td></tr>';
            } else {
                tbody.innerHTML = syms
                    .map((sym) => {
                        const r5 = bySym5.get(sym) || {};
                        const r6 = bySym6.get(sym) || {};
                        const isSel = sym === taState.symbol;
                        return `<tr onclick="window.loadTwinArbitrageStudio('${esc(sym)}')" style="cursor:pointer;${isSel ? 'background:rgba(56,189,248,0.08);' : ''}">
                            <td><strong>${esc(sym)}</strong></td>
                            <td class="mono">$${esc(r5.mark_price ?? r6.mark_price ?? '--')}</td>
                            <td class="mono">${esc(r5.direction || '--')} · ${esc(r5.conviction_pct ?? '--')}%</td>
                            <td style="font-size:11px;" class="${r5.approved ? 'text-pos' : 'text-muted'}">${esc(r5.approved ? 'READY (2.30R)' : (r5.veto_reason || 'VETO'))}</td>
                            <td class="mono text-cyan">$${esc(r6.passive_limit_price ?? '--')} (-${esc(r6.limit_discount_bps ?? 0)}bps)</td>
                            <td class="mono">${esc(r6.direction || '--')} · ${esc(r6.conviction_pct ?? '--')}%</td>
                            <td style="font-size:11px;" class="${r6.approved ? 'text-pos' : 'text-muted'}">${esc(r6.approved ? 'READY (GTX 1.55R)' : (r6.veto_reason || 'VETO'))}</td>
                            <td onclick="event.stopPropagation()" style="white-space:nowrap;">
                                <button type="button" class="btn-secondary btn-sm" onclick="window.dispatchBot5OrderUI && window.dispatchBot5OrderUI('${esc(sym)}', ${!r5.approved})">Stage B5</button>
                                <button type="button" class="btn-secondary btn-sm" onclick="window.dispatchBot6OrderUI && window.dispatchBot6OrderUI('${esc(sym)}', ${!r6.approved})">Stage B6</button>
                            </td>
                        </tr>`;
                    })
                    .join('');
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

    function bindProbes() {
        document.getElementById('ml-aws-ingest-form')?.addEventListener('submit', submitAwsIngestProbe);
        document.getElementById('ml-pyhub-connect-btn')?.addEventListener('click', connectPythonTelemetryHub);
        document.getElementById('ml-pyhub-ping-btn')?.addEventListener('click', sendPythonHubPing);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bindProbes);
    } else {
        bindProbes();
    }

    global.loadTwinArbitrageStudio = loadTwinArbitrageStudio;
    global.resizeTwinArbitrageCharts = function () {
        if (typeof global.resizeTwinLightweightChart === 'function') {
            global.resizeTwinLightweightChart('ta-b5-chart');
            global.resizeTwinLightweightChart('ta-b6-chart');
        }
    };
})(window);
