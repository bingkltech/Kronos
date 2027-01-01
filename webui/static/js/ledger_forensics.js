/* ============================================================================
 * KRONOS LEDGER FORENSICS & DISTILLED AUTOPSY STUDIO
 * Wires:
 *  - /api/trades/consolidated?limit=500 (chronological D3 PnL & fee-drag curve + symbol attribution)
 *  - /api/tiger/status (autopsy_breakdown, quarantine_registry, best_performing_symbols, remedy)
 *  - /api/scalper/distilled-rules (realization_tax_drag_bps, calibrated_parameters, aws sync)
 *  - POST /api/tiger/distill, /api/scalper/distill, /api/scalper/sync-aws, /api/tiger/reset-quarantine
 *
 * ZERO FLOAT FINANCIAL MATH: Uses exact BigInt 1e8 scaled integer arithmetic for
 * all monetary sums, cumulative curves, and fee totals; preserves backend strings.
 * ============================================================================ */

(function (global) {
    'use strict';

    const SCALE = 100000000n; // 1e8 fixed-point Decimal scale
    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));
    const notify = (msg, type) => {
        if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        } else if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        }
    };

    const lfState = {
        mode: 'ALL',
        botId: 'ALL',
        trades: [],
        summary: {},
        tigerRules: {},
        scalperRules: {},
        aphaKnowledge: null,
        unifiedTrades: [],
        ulFilters: { bot_id: '', mode: '', outcome: '', strategy_tag: '', ollama_cluster_id: '' },
        series: [],
        loading: false,
        resizeObsBound: false,
    };

    // Exact decimal string -> BigInt (scaled by 1e8), avoiding IEEE-754 float math
    function toScaled8(raw) {
        if (raw === null || raw === undefined || raw === '') return 0n;
        let s = String(raw).trim();
        if (!s || s === '--' || s === 'NaN') return 0n;
        let neg = false;
        if (s.startsWith('-')) {
            neg = true;
            s = s.slice(1);
        } else if (s.startsWith('+')) {
            s = s.slice(1);
        }
        // Handle scientific notation if present in backend JSON
        if (/[eE]/.test(s)) {
            const parts = s.split(/[eE]/);
            const mantissa = parts[0] || '0';
            const exp = parseInt(parts[1] || '0', 10);
            const dotIdx = mantissa.indexOf('.');
            const digits = mantissa.replace('.', '');
            const decPlaces = dotIdx >= 0 ? mantissa.length - dotIdx - 1 : 0;
            const shift = exp - decPlaces + 8;
            let bi = BigInt(digits || '0');
            if (shift >= 0) bi *= 10n ** BigInt(shift);
            else bi /= 10n ** BigInt(-shift);
            return neg ? -bi : bi;
        }
        const [intPartRaw, fracPartRaw = ''] = s.split('.');
        const intClean = intPartRaw.replace(/[^0-9]/g, '') || '0';
        const fracClean = fracPartRaw.replace(/[^0-9]/g, '').padEnd(8, '0').slice(0, 8);
        const val = BigInt(intClean) * SCALE + BigInt(fracClean);
        return neg ? -val : val;
    }

    function fmtScaledUsd(bi, showSign) {
        const neg = bi < 0n;
        const abs = neg ? -bi : bi;
        // Round half-up to 2 decimal places for display
        const cents = (abs + 500000n) / 1000000n;
        const dollars = cents / 100n;
        const rem = (cents % 100n).toString().padStart(2, '0');
        const intFormatted = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        const prefix = neg ? '-' : showSign && cents > 0n ? '+' : '';
        return `${prefix}$${intFormatted}.${rem}`;
    }

    function scaledToPlotFloat(bi) {
        // Only for SVG pixel coordinate projection (never used for financial output)
        const whole = bi / 1000000n;
        return Number(whole) / 100;
    }

    function setText(id, txt) {
        const el = document.getElementById(id);
        if (el) el.textContent = txt;
    }

    async function fetchJsonSafe(url) {
        try {
            const res = await fetch(url);
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    async function postAction(url, body, okMsg) {
        try {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body || {}),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.success === false) {
                throw new Error(data.error || data.message || `HTTP ${res.status}`);
            }
            notify(data.message || okMsg || 'Operation complete.', 'success');
            await loadLedgerForensics(true);
        } catch (err) {
            notify(err.message, 'error');
        }
    }

    function buildUnifiedLedgerUrl() {
        const qs = new URLSearchParams();
        const f = lfState.ulFilters;
        if (f.bot_id) qs.set('bot_id', f.bot_id);
        if (f.mode) qs.set('mode', f.mode);
        if (f.outcome) qs.set('outcome', f.outcome);
        if (f.strategy_tag) qs.set('strategy_tag', f.strategy_tag);
        if (f.ollama_cluster_id) qs.set('ollama_cluster_id', f.ollama_cluster_id);
        qs.set('limit', '150');
        return `/api/unified-ledger/trades?${qs.toString()}`;
    }

    async function queryUnifiedLedgerOnly() {
        const ulRes = await fetchJsonSafe(buildUnifiedLedgerUrl());
        lfState.unifiedTrades = Array.isArray(ulRes?.trades) ? ulRes.trades : [];
        renderAphaAndUnifiedLedger();
    }

    async function loadLedgerForensics(force) {
        if (lfState.loading && !force) return;
        lfState.loading = true;
        const badge = document.getElementById('lf-sync-badge');
        if (badge) badge.textContent = 'Syncing 500-trade ledger...';

        try {
            const url = `/api/trades/consolidated?mode=${encodeURIComponent(lfState.mode)}&bot_id=${encodeURIComponent(lfState.botId)}&limit=500`;
            const [ledgerRes, tigerRes, scalperRes, aphaRes, ulRes] = await Promise.all([
                fetchJsonSafe(url),
                fetchJsonSafe('/api/tiger/status'),
                fetchJsonSafe('/api/scalper/distilled-rules'),
                fetchJsonSafe('/api/apha/knowledge-state'),
                fetchJsonSafe(buildUnifiedLedgerUrl()),
            ]);

            lfState.trades = Array.isArray(ledgerRes?.trades) ? ledgerRes.trades : [];
            lfState.summary = ledgerRes?.summary || {};
            lfState.tigerRules = tigerRes?.distilled_rules || {};
            lfState.scalperRules = scalperRes?.distilled_rules || {};
            lfState.aphaKnowledge = aphaRes?.success ? aphaRes : null;
            lfState.unifiedTrades = Array.isArray(ulRes?.trades) ? ulRes.trades : [];

            populateBotFilter();
            renderKpis();
            renderD3EquityAndFees();
            renderAutopsyAndCalibrated();
            renderSymbolAttribution();
            renderQuarantineRegistry();
            renderAphaAndUnifiedLedger();

            if (badge) {
                badge.textContent = `Synced ${lfState.trades.length} trades · ${new Date().toISOString().slice(11, 19)} UTC`;
            }
        } catch (err) {
            notify(`Ledger Forensics failed: ${err.message}`, 'error');
        } finally {
            lfState.loading = false;
        }
    }

    function populateBotFilter() {
        const sel = document.getElementById('lf-bot-filter');
        if (!sel) return;
        const avail = Array.isArray(lfState.summary.available_bots) ? lfState.summary.available_bots : [];
        const prev = lfState.botId;
        const seen = new Set(['ALL']);
        const opts = ['<option value="ALL">All Bots (Fleet)</option>'];
        avail.forEach((b) => {
            if (b.bot_id && !seen.has(b.bot_id)) {
                seen.add(b.bot_id);
                opts.push(`<option value="${esc(b.bot_id)}">${esc(b.bot_label || b.bot_id)} (${esc(b.total_trades)})</option>`);
            }
        });
        sel.innerHTML = opts.join('');
        sel.value = seen.has(prev) ? prev : 'ALL';
    }

    function renderKpis() {
        const trades = lfState.trades;
        let cumNet = 0n;
        let cumFee = 0n;
        let cumGross = 0n;
        let wins = 0;
        let liveCount = 0;
        let paperCount = 0;

        // Chronological order (oldest -> newest)
        const chronological = [...trades].sort((a, b) => Number(a.timestamp_ms || 0) - Number(b.timestamp_ms || 0));
        const series = [];

        chronological.forEach((t, idx) => {
            const net = toScaled8(t.realized_pnl_usd);
            const fee = toScaled8(t.fee_usd);
            const gross = t.gross_pnl_usd !== undefined ? toScaled8(t.gross_pnl_usd) : net + fee;
            cumNet += net;
            cumFee += fee;
            cumGross += gross;
            if (net > 0n) wins += 1;
            if (String(t.execution_mode || '').toUpperCase() === 'LIVE') liveCount += 1;
            else paperCount += 1;

            series.push({
                index: idx + 1,
                trade: t,
                cumNet,
                cumFee,
                cumNetPlot: scaledToPlotFloat(cumNet),
                cumFeePlot: scaledToPlotFloat(cumFee),
            });
        });
        lfState.series = series;

        const qList = Array.isArray(lfState.tigerRules.quarantined_symbols) ? lfState.tigerRules.quarantined_symbols : [];
        const taxBps = lfState.scalperRules.realization_tax_drag_bps ?? '--';

        setText('lf-kpi-trades', String(trades.length));
        setText('lf-kpi-trades-sub', `${liveCount} LIVE · ${paperCount} PAPER`);

        const netEl = document.getElementById('lf-kpi-net');
        if (netEl) {
            netEl.textContent = fmtScaledUsd(cumNet, true);
            netEl.className = `lf-kpi-val ${cumNet >= 0n ? 'text-pos' : 'text-neg'}`;
        }
        setText('lf-kpi-gross-sub', `Gross: ${fmtScaledUsd(cumGross, true)}`);

        setText('lf-kpi-fees', fmtScaledUsd(cumFee, false));
        setText('lf-kpi-tax-sub', `Lightning tax drag: ${taxBps} bps`);

        const wrPct = lfState.summary.win_rate_pct !== undefined
            ? `${lfState.summary.win_rate_pct}%`
            : trades.length
                ? `${((wins * 100) / trades.length).toFixed(1)}%`
                : '0.0%';
        setText('lf-kpi-wr', wrPct);
        setText('lf-kpi-pf-sub', `PF: ${lfState.summary.profit_factor ?? '--'}x`);

        setText('lf-kpi-quarantine', String(qList.length));
        setText('lf-kpi-best-sub', `Best: ${(lfState.tigerRules.best_performing_symbols || []).slice(0, 2).join(', ') || '--'}`);

        const awsSynced = Boolean(lfState.scalperRules.synced_to_aws);
        setText('lf-kpi-aws', awsSynced ? 'SYNCED' : 'STANDBY');
        setText('lf-kpi-audit-sub', String(lfState.tigerRules.audit_id || 'LOCAL'));
    }

    function renderD3EquityAndFees() {
        const host = document.getElementById('lf-d3-equity-host');
        if (!host) return;
        if (typeof global.d3 === 'undefined') {
            host.innerHTML = '<div class="empty-cell">D3 library unavailable.</div>';
            return;
        }
        const series = lfState.series;
        host.innerHTML = '';
        if (!series.length) {
            host.innerHTML = '<div class="empty-cell">No consolidated trades match the current mode/bot filter.</div>';
            return;
        }

        const rect = host.getBoundingClientRect();
        const width = Math.max(360, Math.floor(rect.width || 680));
        const height = Math.max(240, Math.floor(rect.height || 300));
        const margin = { top: 18, right: 20, bottom: 28, left: 62 };
        const innerW = width - margin.left - margin.right;
        const innerH = height - margin.top - margin.bottom;

        const d3 = global.d3;
        const svg = d3.select(host).append('svg')
            .attr('width', width)
            .attr('height', height)
            .attr('aria-label', 'Cumulative Net PnL vs Fee Drag Curve');

        const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);

        const x = d3.scaleLinear().domain([1, Math.max(2, series.length)]).range([0, innerW]);
        const allVals = series.flatMap((d) => [d.cumNetPlot, d.cumFeePlot, 0]);
        const minY = Math.min(...allVals);
        const maxY = Math.max(...allVals);
        const pad = Math.max(1, (maxY - minY) * 0.14);
        const y = d3.scaleLinear().domain([minY - pad, maxY + pad]).nice().range([innerH, 0]);

        g.append('g')
            .attr('transform', `translate(0,${innerH})`)
            .call(d3.axisBottom(x).ticks(Math.min(8, series.length)).tickFormat((v) => `#${Math.round(v)}`))
            .selectAll('text,path,line')
            .style('stroke', 'rgba(148,163,184,0.28)')
            .style('fill', '#94a3b8')
            .style('font-size', '10px');

        g.append('g')
            .call(d3.axisLeft(y).ticks(5).tickFormat((v) => `$${v}`))
            .selectAll('text,path,line')
            .style('stroke', 'rgba(148,163,184,0.28)')
            .style('fill', '#94a3b8')
            .style('font-size', '10px');

        // Zero reference line
        g.append('line')
            .attr('x1', 0)
            .attr('x2', innerW)
            .attr('y1', y(0))
            .attr('y2', y(0))
            .attr('stroke', 'rgba(148,163,184,0.35)')
            .attr('stroke-dasharray', '4,4');

        const netLine = d3.line()
            .x((d) => x(d.index))
            .y((d) => y(d.cumNetPlot))
            .curve(d3.curveMonotoneX);

        const feeLine = d3.line()
            .x((d) => x(d.index))
            .y((d) => y(d.cumFeePlot))
            .curve(d3.curveMonotoneX);

        const lastNet = series[series.length - 1].cumNet;
        const netColor = lastNet >= 0n ? '#22c55e' : '#f87171';

        g.append('path')
            .datum(series)
            .attr('fill', 'none')
            .attr('stroke', netColor)
            .attr('stroke-width', 2.2)
            .attr('d', netLine);

        g.append('path')
            .datum(series)
            .attr('fill', 'none')
            .attr('stroke', '#f59e0b')
            .attr('stroke-width', 1.6)
            .attr('stroke-dasharray', '5,3')
            .attr('d', feeLine);

        // Legend
        const leg = svg.append('g').attr('transform', `translate(${margin.left + 8}, 12)`);
        leg.append('line').attr('x1', 0).attr('x2', 16).attr('y1', 0).attr('y2', 0).attr('stroke', netColor).attr('stroke-width', 2.2);
        leg.append('text').attr('x', 22).attr('y', 3).text('Cum Net PnL').style('fill', '#e2e8f0').style('font-size', '10px');
        leg.append('line').attr('x1', 108).attr('x2', 124).attr('y1', 0).attr('y2', 0).attr('stroke', '#f59e0b').attr('stroke-width', 1.6).attr('stroke-dasharray', '4,2');
        leg.append('text').attr('x', 130).attr('y', 3).text('Cum Fee Drag').style('fill', '#fbbf24').style('font-size', '10px');

        const tip = document.createElement('div');
        tip.className = 'lf-tooltip';
        host.appendChild(tip);

        const focusDot = g.append('circle').attr('r', 4.5).attr('fill', '#38bdf8').attr('stroke', '#070b12').attr('stroke-width', 1.5).style('display', 'none');

        g.append('rect')
            .attr('width', innerW)
            .attr('height', innerH)
            .attr('fill', 'transparent')
            .on('mousemove', function (event) {
                const [mx] = d3.pointer(event);
                const approxIdx = Math.round(x.invert(mx)) - 1;
                const clamped = Math.max(0, Math.min(series.length - 1, approxIdx));
                const pt = series[clamped];
                if (!pt) return;
                const t = pt.trade;
                focusDot.style('display', null).attr('cx', x(pt.index)).attr('cy', y(pt.cumNetPlot));
                tip.style.display = 'block';
                tip.style.left = `${Math.min(width - 210, Math.max(8, x(pt.index) + margin.left + 10))}px`;
                tip.style.top = `${Math.max(8, y(pt.cumNetPlot) + margin.top - 18)}px`;
                tip.innerHTML = `
                    <div style="color:#38bdf8;font-weight:700;">#${pt.index} · ${esc(t.symbol)} (${esc(t.side)})</div>
                    <div style="color:#94a3b8;font-size:10px;">${esc(t.bot_label || t.bot_id)} · ${esc(t.execution_mode)}</div>
                    <div style="margin-top:4px;">Trade PnL: <strong>${esc(t.realized_pnl_usd ?? '0.00')}</strong></div>
                    <div>Fee Paid: <span style="color:#fbbf24;">${esc(t.fee_usd ?? '0.00')}</span></div>
                    <div>Cum Net: <strong>${esc(fmtScaledUsd(pt.cumNet, true))}</strong></div>
                    <div>Cum Fees: <span style="color:#fbbf24;">${esc(fmtScaledUsd(pt.cumFee, false))}</span></div>
                `;
            })
            .on('mouseleave', () => {
                focusDot.style('display', 'none');
                tip.style.display = 'none';
            });

        if (!lfState.resizeObsBound && typeof global.ResizeObserver !== 'undefined') {
            lfState.resizeObsBound = true;
            const ro = new ResizeObserver(() => {
                if (host.offsetParent !== null && lfState.series.length) renderD3EquityAndFees();
            });
            ro.observe(host);
        }
    }

    function renderAutopsyAndCalibrated() {
        const barsHost = document.getElementById('lf-autopsy-bars');
        const calHost = document.getElementById('lf-calibrated-grid');
        const remHost = document.getElementById('lf-remedy-box');
        const bestHost = document.getElementById('lf-best-symbols');
        const tr = lfState.tigerRules || {};
        const sr = lfState.scalperRules || {};

        if (barsHost) {
            const breakdown = tr.autopsy_breakdown || {};
            const entries = Object.entries(breakdown);
            if (!entries.length) {
                barsHost.innerHTML = '<div class="empty-cell">No Tiger autopsy breakdown recorded yet.</div>';
            } else {
                const maxVal = Math.max(1, ...entries.map(([, v]) => Number(v || 0)));
                const colorFor = (k) =>
                    /WIN/i.test(k) ? '#22c55e' : /ZERO_MFE|STEAMROLLER/i.test(k) ? '#ef4444' : '#f59e0b';
                barsHost.innerHTML = entries
                    .sort((a, b) => Number(b[1]) - Number(a[1]))
                    .map(([k, v]) => {
                        const pct = Math.round((Number(v || 0) / maxVal) * 100);
                        return `
                            <div class="lf-autopsy-row">
                                <div class="lf-autopsy-meta">
                                    <span>${esc(k)}</span>
                                    <strong>${esc(v)} trades</strong>
                                </div>
                                <div class="lf-autopsy-track">
                                    <div class="lf-autopsy-fill" style="width:${pct}%;background:${colorFor(k)};"></div>
                                </div>
                            </div>
                        `;
                    })
                    .join('');
            }
        }

        if (calHost) {
            const sp = sr.calibrated_parameters || {};
            calHost.innerHTML = `
                <div class="lf-calib-box"><span class="lf-calib-lbl">Tiger Paper / Live WR</span><span class="lf-calib-val">${esc(tr.paper_win_rate_pct ?? '--')}% / ${esc(tr.live_win_rate_pct ?? '--')}%</span></div>
                <div class="lf-calib-box"><span class="lf-calib-lbl">Tiger Wick / CVD Z</span><span class="lf-calib-val">${esc(tr.calibrated_min_wick_ratio ?? '--')} / ${esc(tr.calibrated_min_cvd_zscore ?? '--')}σ</span></div>
                <div class="lf-calib-box"><span class="lf-calib-lbl">Tiger Slow TP / SL</span><span class="lf-calib-val">${esc(tr.calibrated_slow_tp_pct ?? '--')} / ${esc(tr.calibrated_slow_sl_pct ?? '--')}</span></div>
                <div class="lf-calib-box"><span class="lf-calib-lbl">Zero-MFE Abort / Tax Drag</span><span class="lf-calib-val">${esc(tr.zero_mfe_abort_seconds ?? '--')}s · ${esc(sr.realization_tax_drag_bps ?? '--')} bps</span></div>
                <div class="lf-calib-box"><span class="lf-calib-lbl">Scalp Hurdle / Ratchet</span><span class="lf-calib-val">${esc(sp.fee_hurdle_pct ?? '--')}% / ${esc(sp.ratchet_trigger_pct ?? '--')}%</span></div>
                <div class="lf-calib-box"><span class="lf-calib-lbl">Scalp Win Prob / ATR</span><span class="lf-calib-val">${esc(sp.min_win_prob_pct ?? '--')}% / ${esc(sp.atr_stop_multiplier ?? '--')}x</span></div>
            `;
        }

        if (bestHost) {
            const best = Array.isArray(tr.best_performing_symbols) ? tr.best_performing_symbols : [];
            bestHost.innerHTML = best.length
                ? best.map((s) => `<span class="lf-best-chip">★ ${esc(s)}</span>`).join('')
                : '<span style="font-size:11px;color:var(--text-muted);">No top-performing symbols flagged yet.</span>';
        }

        if (remHost) {
            remHost.innerHTML = `
                <div><strong style="color:#f59e0b;">Tiger Remedy:</strong> ${esc(tr.remedy || 'Awaiting distillation')}</div>
                <div style="margin-top:5px;"><strong style="color:#38bdf8;">Lightning Remedy:</strong> ${esc(sr.recommended_remedy || 'Awaiting distillation')}</div>
            `;
        }
    }

    function renderSymbolAttribution() {
        const tbody = document.getElementById('lf-symbol-tbody');
        if (!tbody) return;
        const map = new Map();

        lfState.trades.forEach((t) => {
            const sym = String(t.symbol || 'UNKNOWN').toUpperCase();
            if (!map.has(sym)) {
                map.set(sym, { symbol: sym, count: 0, live: 0, paper: 0, wins: 0, gross: 0n, fee: 0n, net: 0n, reasons: {} });
            }
            const agg = map.get(sym);
            const net = toScaled8(t.realized_pnl_usd);
            const fee = toScaled8(t.fee_usd);
            const gross = t.gross_pnl_usd !== undefined ? toScaled8(t.gross_pnl_usd) : net + fee;
            agg.count += 1;
            if (String(t.execution_mode || '').toUpperCase() === 'LIVE') agg.live += 1;
            else agg.paper += 1;
            if (net > 0n) agg.wins += 1;
            agg.gross += gross;
            agg.fee += fee;
            agg.net += net;
            const r = String(t.exit_reason || t.outcome || 'UNKNOWN');
            agg.reasons[r] = (agg.reasons[r] || 0) + 1;
        });

        const rows = Array.from(map.values()).sort((a, b) => (b.net > a.net ? 1 : b.net < a.net ? -1 : 0));
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No symbol attribution data for current filter.</td></tr>';
            return;
        }

        tbody.innerHTML = rows
            .map((r) => {
                const wr = r.count ? ((r.wins * 100) / r.count).toFixed(1) : '0.0';
                const topReason = Object.entries(r.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] || '--';
                const netCls = r.net >= 0n ? 'text-pos' : 'text-neg';
                return `<tr>
                    <td><strong style="color:var(--accent-cyan);">${esc(r.symbol)}</strong></td>
                    <td style="font-family:var(--font-mono);">${r.count} (${r.live}L/${r.paper}P)</td>
                    <td style="font-family:var(--font-mono);">${wr}%</td>
                    <td style="font-family:var(--font-mono);">${esc(fmtScaledUsd(r.gross, true))}</td>
                    <td style="font-family:var(--font-mono);color:#fbbf24;">${esc(fmtScaledUsd(r.fee, false))}</td>
                    <td class="${netCls}" style="font-family:var(--font-mono);font-weight:700;">${esc(fmtScaledUsd(r.net, true))}</td>
                    <td style="font-family:var(--font-mono);font-size:11px;color:var(--text-secondary);">${esc(topReason)}</td>
                </tr>`;
            })
            .join('');
    }

    function renderQuarantineRegistry() {
        const tbody = document.getElementById('lf-quarantine-tbody');
        if (!tbody) return;
        const reg = lfState.tigerRules.quarantine_registry || {};
        const scalperQ = new Set((lfState.scalperRules.quarantined_symbols || []).map((s) => String(s).toUpperCase()));
        const items = Object.values(reg);

        // Include any scalper-only quarantined symbols not in Tiger registry
        scalperQ.forEach((sym) => {
            if (!reg[sym]) {
                items.push({
                    symbol: sym,
                    status: 'ACTIVE',
                    strike_count: 1,
                    reason: 'SCALPER_FRICTION_QUARANTINE',
                    execution_mode: 'SHADOW_PAPER',
                    quarantined_at_utc: lfState.scalperRules.timestamp_utc || '--',
                    expiry_utc: '--',
                });
            }
        });

        if (!items.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">Quarantine registry is clear.</td></tr>';
            return;
        }

        tbody.innerHTML = items
            .sort((a, b) => (a.status === 'ACTIVE' ? -1 : 1) - (b.status === 'ACTIVE' ? -1 : 1))
            .map((item) => {
                const isActive = String(item.status || '').toUpperCase() === 'ACTIVE';
                const badge = isActive
                    ? '<span class="badge-regime regime-bear">ACTIVE</span>'
                    : '<span class="badge-regime regime-bull">GRADUATED</span>';
                return `<tr>
                    <td><strong>${esc(item.symbol)}</strong></td>
                    <td>${badge}</td>
                    <td style="font-family:var(--font-mono);">${esc(item.strike_count ?? 1)}</td>
                    <td style="font-family:var(--font-mono);font-size:11px;">${esc(item.reason || '--')}</td>
                    <td style="font-family:var(--font-mono);font-size:11px;">${esc(item.execution_mode || '--')}</td>
                    <td style="font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);">${esc(String(item.quarantined_at_utc || '--').replace('T', ' ').slice(0, 19))}</td>
                    <td style="font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);">${esc(String(item.expiry_utc || '--').replace('T', ' ').slice(0, 19))}</td>
                </tr>`;
            })
            .join('');
    }

    function renderAphaAndUnifiedLedger() {
        const apha = lfState.aphaKnowledge || {};
        const ks = apha.knowledge_state || {};
        const policies = apha.kronos_fm_policies || {};
        const vetoed = Array.isArray(ks.vetoed_regimes) ? ks.vetoed_regimes : [];
        const clusters = Array.isArray(apha.recent_ollama_clusters) ? apha.recent_ollama_clusters : [];
        const rows = Array.isArray(lfState.unifiedTrades) ? lfState.unifiedTrades : [];

        const badge = document.getElementById('lf-apha-badge');
        if (badge) {
            badge.textContent = `${Object.keys(policies).length} Policies · ${rows.length} SQLite Rows`;
        }

        const polHost = document.getElementById('lf-apha-policies');
        if (polHost) {
            const entries = Object.entries(policies);
            polHost.innerHTML = entries.length
                ? entries.slice(0, 12).map(([k, v]) => {
                    const mult = v && v.weight_multiplier !== undefined ? String(v.weight_multiplier) : '--';
                    return `<span class="lf-policy-chip">${esc(k.replace(/^kronos_fm\|/, ''))}: <strong>${esc(mult)}x</strong></span>`;
                }).join('')
                : '<span class="empty-cell" style="padding:2px 0;">No active kronos_fm policy overrides.</span>';
        }

        const vetoHost = document.getElementById('lf-apha-vetoed');
        if (vetoHost) {
            vetoHost.innerHTML = vetoed.length
                ? vetoed.map((v) => `<span class="lf-veto-chip">${esc(v)}</span>`).join('')
                : '<span class="empty-cell" style="padding:2px 0;">No vetoed regimes logged.</span>';
        }

        const clusterHost = document.getElementById('lf-apha-clusters');
        if (clusterHost) {
            const activeCid = lfState.ulFilters.ollama_cluster_id || '';
            const btns = clusters.slice(0, 10).map((c) => {
                const cid = String(c.cluster_id || c.ollama_cluster_id || c.id || '').trim();
                if (!cid) return '';
                const isAct = activeCid === cid ? 'active' : '';
                return `<button type="button" class="lf-cluster-btn ${isAct}" onclick="window.filterUnifiedLedgerCluster('${esc(cid)}')">${esc(cid)}</button>`;
            }).filter(Boolean);
            clusterHost.innerHTML = btns.length
                ? btns.join('')
                : '<span class="empty-cell" style="padding:2px 0;">No Ollama clusters recorded yet.</span>';
        }

        const tbody = document.getElementById('lf-unified-ledger-tbody');
        if (!tbody) return;
        if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="15" class="empty-cell">No rows returned by /api/unified-ledger/trades for current filters.</td></tr>';
            return;
        }

        tbody.innerHTML = rows.map((r) => {
            const pnlStr = String(r.net_pnl ?? '0');
            const isNeg = pnlStr.startsWith('-');
            const isZero = /^-?0(\.0+)?$/.test(pnlStr);
            const pnlCol = isZero ? '#94a3b8' : (isNeg ? '#fb7185' : '#34d399');
            const sideRaw = String(r.side || '--').toUpperCase();
            const sideCol = (sideRaw === 'LONG' || sideRaw === 'BUY') ? '#34d399' : '#fb7185';
            const outRaw = String(r.outcome || '--').toUpperCase();
            const outCls = outRaw === 'WIN' ? 'regime-bull' : (outRaw === 'LOSS' ? 'regime-bear' : 'badge-info');
            const stratParts = [r.strategy_tag, r.ollama_cluster_id].filter(Boolean).join(' · ') || '--';

            return `<tr>
                <td style="font-family:var(--font-mono);font-size:10.5px;">${esc(r.trade_id || '--')}</td>
                <td><strong class="text-cyan">${esc(r.bot_id || '--')}</strong></td>
                <td style="font-family:var(--font-mono);">${esc(r.mode || '--')}</td>
                <td><strong>${esc(r.symbol || '--')}</strong></td>
                <td style="color:${sideCol};font-weight:700;">${esc(sideRaw)}</td>
                <td style="font-family:var(--font-mono);">${esc(r.entry_price ?? '--')}</td>
                <td style="font-family:var(--font-mono);">${esc(r.exit_price ?? '--')}</td>
                <td style="font-family:var(--font-mono);">${esc(r.position_size ?? '--')}</td>
                <td style="font-family:var(--font-mono);color:${pnlCol};font-weight:700;">${esc(pnlStr)}</td>
                <td style="font-family:var(--font-mono);color:${pnlCol};">${esc(r.net_pnl_pct ?? '--')}</td>
                <td style="font-family:var(--font-mono);">${esc(r.fees_paid ?? '--')}</td>
                <td style="font-family:var(--font-mono);">${esc(r.slippage_bps ?? '--')}</td>
                <td><span class="badge-regime ${outCls}">${esc(outRaw)}</span></td>
                <td style="font-family:var(--font-mono);font-size:10.5px;">${esc(stratParts)}</td>
                <td style="font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);">${esc(String(r.timestamp_close || '--').replace('T', ' ').slice(0, 19))}</td>
            </tr>`;
        }).join('');
    }

    function filterUnifiedLedgerCluster(cid) {
        const next = lfState.ulFilters.ollama_cluster_id === cid ? '' : cid;
        lfState.ulFilters.ollama_cluster_id = next;
        const inp = document.getElementById('lf-ul-cluster');
        if (inp) inp.value = next;
        queryUnifiedLedgerOnly();
    }

    function exportForensicsJson() {
        const payload = {
            exported_at_utc: new Date().toISOString(),
            filter: { mode: lfState.mode, bot_id: lfState.botId, unified_filters: lfState.ulFilters },
            summary: lfState.summary,
            tiger_distilled_rules: lfState.tigerRules,
            scalper_distilled_rules: lfState.scalperRules,
            apha_knowledge: lfState.aphaKnowledge,
            unified_sqlite_trades: lfState.unifiedTrades,
            trades_count: lfState.trades.length,
            trades: lfState.trades,
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `kronos_ledger_forensics_${lfState.mode.toLowerCase()}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        notify('Exported Ledger Forensics & Distilled Rules JSON.', 'success');
    }

    function bindControls() {
        const modeSel = document.getElementById('lf-mode-filter');
        const botSel = document.getElementById('lf-bot-filter');
        if (modeSel) {
            modeSel.addEventListener('change', () => {
                lfState.mode = modeSel.value;
                loadLedgerForensics(true);
            });
        }
        if (botSel) {
            botSel.addEventListener('change', () => {
                lfState.botId = botSel.value;
                loadLedgerForensics(true);
            });
        }
        document.getElementById('lf-refresh-btn')?.addEventListener('click', () => loadLedgerForensics(true));
        document.getElementById('lf-export-json-btn')?.addEventListener('click', exportForensicsJson);
        document.getElementById('lf-distill-tiger-btn')?.addEventListener('click', () =>
            postAction('/api/tiger/distill', {}, 'Tiger distillation refreshed.')
        );
        document.getElementById('lf-distill-scalper-btn')?.addEventListener('click', () =>
            postAction('/api/scalper/distill', {}, 'Lightning Scalper distillation refreshed.')
        );
        document.getElementById('lf-sync-aws-btn')?.addEventListener('click', () =>
            postAction('/api/scalper/sync-aws', {}, 'AWS relay scalper config validated.')
        );
        document.getElementById('lf-reset-quarantine-btn')?.addEventListener('click', () =>
            postAction('/api/tiger/reset-quarantine', {}, 'Quarantine registry cleared.')
        );

        const readUlFilters = () => {
            lfState.ulFilters.bot_id = (document.getElementById('lf-ul-bot')?.value || '').trim();
            lfState.ulFilters.mode = document.getElementById('lf-ul-mode')?.value || '';
            lfState.ulFilters.outcome = document.getElementById('lf-ul-outcome')?.value || '';
            lfState.ulFilters.strategy_tag = (document.getElementById('lf-ul-strategy')?.value || '').trim();
            lfState.ulFilters.ollama_cluster_id = (document.getElementById('lf-ul-cluster')?.value || '').trim();
        };
        document.getElementById('lf-ul-query-btn')?.addEventListener('click', () => {
            readUlFilters();
            queryUnifiedLedgerOnly();
        });
        document.getElementById('lf-ul-clear-btn')?.addEventListener('click', () => {
            lfState.ulFilters = { bot_id: '', mode: '', outcome: '', strategy_tag: '', ollama_cluster_id: '' };
            ['lf-ul-bot', 'lf-ul-mode', 'lf-ul-outcome', 'lf-ul-strategy', 'lf-ul-cluster'].forEach((id) => {
                const el = document.getElementById(id);
                if (el) el.value = '';
            });
            queryUnifiedLedgerOnly();
        });
        document.getElementById('lf-ul-mode')?.addEventListener('change', () => { readUlFilters(); queryUnifiedLedgerOnly(); });
        document.getElementById('lf-ul-outcome')?.addEventListener('change', () => { readUlFilters(); queryUnifiedLedgerOnly(); });
    }

    document.addEventListener('DOMContentLoaded', bindControls);

    global.filterUnifiedLedgerCluster = filterUnifiedLedgerCluster;
    global.loadLedgerForensics = loadLedgerForensics;
})(window);
