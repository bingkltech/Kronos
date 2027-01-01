/* ============================================================================
 * KRONOS 8-BOT FLEET RISK MATRIX & BOT-07 (HVN-ABS) ORDERFLOW COCKPIT
 * Wires:
 *  - /api/hvn-absorption/status (BOT-07 HVN-ABS readiness, DOM ladder, broker)
 *  - /api/trades/consolidated (cross-bot PnL attribution & mode filter)
 *  - /api/scalper/forensics?limit=25 (Lightning micro-friction forensics)
 *  - /api/recycler/status (Capital Recycler quarantine & autopsies)
 *  - /api/bot/status, /api/live/status, /api/scalper/status, /api/tiger/status,
 *    /api/neon/overview, /api/bot5/state, /api/bot6/state, /api/kronos-bot/state,
 *    /api/bots/catalog
 *
 * ZERO FLOAT FINANCIAL MATH: Preserves backend string values directly.
 * ============================================================================ */
(function (global) {
    'use strict';

    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

    const notify = (msg, type) => {
        if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        } else if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        }
    };

    const fmState = {
        modeFilter: 'ALL',
        lastPayload: null,
        loading: false,
    };

    const strVal = (v, fb = '--') => (v === undefined || v === null || v === '' ? fb : String(v));

    async function fetchJsonSafe(url) {
        try {
            const res = await fetch(url);
            if (!res.ok) return null;
            return await res.json();
        } catch (_) {
            return null;
        }
    }

    function renderHvnAbsorptionPanel(hvnData) {
        const tel = (hvnData && hvnData.telemetry) || {};
        const cfg = tel.config || {};
        const rd = tel.readiness || {};
        const ladder = tel.ladder || {};
        const broker = (hvnData && hvnData.paper && hvnData.paper.broker) || {};
        const val = (hvnData && hvnData.validation) || {};

        const stateEl = document.getElementById('fm-hvn-state-chip');
        if (stateEl) {
            const st = strVal(tel.state, 'STANDBY');
            stateEl.textContent = `${tel.enabled ? 'ENABLED' : 'PAUSED'} · ${st}`;
            stateEl.className = `fm-status-chip ${tel.enabled ? 'on' : 'warn'}`;
        }

        const gateEl = document.getElementById('fm-hvn-gate-chip');
        if (gateEl) {
            gateEl.textContent = val.passed_gate ? 'GATE: PASSED' : 'GATE: STANDBY';
            gateEl.className = `fm-status-chip ${val.passed_gate ? 'on' : 'warn'}`;
        }

        const setText = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        };

        setText('fm-hvn-symbol', strVal(tel.symbol, 'BTCUSDT'));
        setText('fm-hvn-preset', strVal(cfg.preset, 'BALANCED'));
        setText('fm-hvn-zscore', strVal(cfg.hvn_z_score, '1.5'));
        setText('fm-hvn-rr', `${strVal(cfg.min_rr_ratio, '1.5')}:1`);
        setText('fm-hvn-risk', strVal(cfg.max_risk_per_trade_pct, '0.01'));
        setText('fm-hvn-dom-wall', ladder.active_dom_wall ? JSON.stringify(ladder.active_dom_wall) : 'Monitoring DOM');
        setText('fm-hvn-broker-trades', strVal(broker.trades_count, '0'));
        setText('fm-hvn-broker-pnl', `$${strVal(broker.realized_net_pnl_usd, '0.00')}`);
        setText('fm-hvn-broker-wr', `${strVal(broker.win_rate_pct, '0.0')}% / ${strVal(broker.profit_factor, '0.00')}x`);

        const gauges = [
            { id: 'prox', val: rd.hvn_proximity_pct ?? 0, color: '#22d3ee' },
            { id: 'dom', val: rd.dom_wall_score_pct ?? 0, color: '#fb923c' },
            { id: 'foot', val: rd.footprint_absorption_pct ?? 0, color: '#34d399' },
        ];
        gauges.forEach((g) => {
            const pctNum = Math.max(0, Math.min(100, Number(g.val) || 0));
            setText(`fm-hvn-${g.id}-val`, `${strVal(g.val, '0')}%`);
            const bar = document.getElementById(`fm-hvn-${g.id}-bar`);
            if (bar) {
                bar.style.width = `${pctNum}%`;
                bar.style.background = g.color;
            }
        });
    }

    function renderAttributionChart(byBot) {
        const host = document.getElementById('fm-d3-attribution');
        if (!host) return;

        if (typeof global.d3 === 'undefined') {
            host.innerHTML = '<div class="empty-cell">D3 library not loaded.</div>';
            return;
        }

        const rows = Array.isArray(byBot) && byBot.length
            ? byBot.map((b) => ({
                botId: strVal(b.bot_id, 'BOT'),
                label: strVal(b.bot_label || b.bot_id, 'BOT'),
                netStr: strVal(b.net_pnl_usd, '0.00'),
                netNum: Number(b.net_pnl_usd || 0),
                wrStr: strVal(b.win_rate_pct, '0.0'),
                liveTrades: Number(b.live_trades || 0),
                paperTrades: Number(b.paper_trades || 0),
                totalTrades: Number(b.total_trades || 0),
            }))
            : [];

        host.innerHTML = '';
        if (!rows.length) {
            host.innerHTML = '<div class="empty-cell">No consolidated trades recorded yet for attribution chart.</div>';
            return;
        }

        const d3 = global.d3;
        const margin = { top: 14, right: 86, bottom: 26, left: 138 };
        const width = Math.max(380, host.clientWidth || 540);
        const rowH = 30;
        const height = margin.top + margin.bottom + rows.length * rowH;

        const svg = d3.select(host)
            .append('svg')
            .attr('viewBox', `0 0 ${width} ${height}`)
            .attr('role', 'img')
            .attr('aria-label', 'Cross-bot consolidated net PnL attribution bar chart');

        const maxAbs = Math.max(1, d3.max(rows, (d) => Math.abs(d.netNum)) || 1);
        const x = d3.scaleLinear()
            .domain([-maxAbs * 1.15, maxAbs * 1.15])
            .range([margin.left, width - margin.right]);

        const y = d3.scaleBand()
            .domain(rows.map((d) => d.label))
            .range([margin.top, height - margin.bottom])
            .padding(0.28);

        // Zero axis line
        svg.append('line')
            .attr('x1', x(0))
            .attr('x2', x(0))
            .attr('y1', margin.top)
            .attr('y2', height - margin.bottom)
            .attr('stroke', 'rgba(148,163,184,0.38)')
            .attr('stroke-dasharray', '3,3');

        // X Axis
        svg.append('g')
            .attr('transform', `translate(0,${height - margin.bottom})`)
            .call(d3.axisBottom(x).ticks(5).tickFormat((v) => `$${v}`))
            .selectAll('text')
            .style('fill', '#94a3b8')
            .style('font-family', 'JetBrains Mono, monospace')
            .style('font-size', '10px');

        // Y Axis
        svg.append('g')
            .attr('transform', `translate(${margin.left},0)`)
            .call(d3.axisLeft(y).tickSize(0))
            .selectAll('text')
            .style('fill', '#e2e8f0')
            .style('font-family', 'JetBrains Mono, monospace')
            .style('font-size', '10.5px')
            .style('font-weight', '700');

        svg.selectAll('.domain').attr('stroke', 'rgba(148,163,184,0.18)');

        const tooltip = document.createElement('div');
        tooltip.className = 'fm-d3-tooltip';
        host.appendChild(tooltip);

        svg.selectAll('rect.fm-bar')
            .data(rows)
            .enter()
            .append('rect')
            .attr('class', 'fm-bar')
            .attr('x', (d) => (d.netNum >= 0 ? x(0) : x(d.netNum)))
            .attr('y', (d) => y(d.label))
            .attr('width', (d) => Math.max(3, Math.abs(x(d.netNum) - x(0))))
            .attr('height', y.bandwidth())
            .attr('rx', 4)
            .attr('fill', (d) => (d.netNum >= 0 ? 'rgba(16, 185, 129, 0.82)' : 'rgba(239, 68, 68, 0.82)'))
            .style('cursor', 'pointer')
            .on('mousemove', function (event, d) {
                const rect = host.getBoundingClientRect();
                tooltip.innerHTML = `
                    <strong style="color:#38bdf8;">${esc(d.label)}</strong><br>
                    Net PnL: <strong>$${esc(d.netStr)}</strong><br>
                    Trades: ${d.totalTrades} (${d.liveTrades}L / ${d.paperTrades}P)<br>
                    Win Rate: ${esc(d.wrStr)}%
                `;
                tooltip.style.left = `${Math.min(rect.width - 170, Math.max(8, event.clientX - rect.left + 12))}px`;
                tooltip.style.top = `${Math.max(4, event.clientY - rect.top - 14)}px`;
                tooltip.classList.add('is-visible');
            })
            .on('mouseleave', () => {
                tooltip.classList.remove('is-visible');
            })
            .on('click', (_event, d) => {
                if (typeof global.switchAppView === 'function') {
                    global.switchAppView('bot-settings');
                    if (typeof global.loadUniversalBotSettings === 'function') {
                        global.loadUniversalBotSettings(d.botId);
                    }
                }
            });

        svg.selectAll('text.fm-val-lbl')
            .data(rows)
            .enter()
            .append('text')
            .attr('x', (d) => (d.netNum >= 0 ? x(d.netNum) + 6 : x(d.netNum) - 6))
            .attr('y', (d) => (y(d.label) || 0) + y.bandwidth() / 2 + 3.5)
            .attr('text-anchor', (d) => (d.netNum >= 0 ? 'start' : 'end'))
            .style('fill', (d) => (d.netNum >= 0 ? '#34d399' : '#f87171'))
            .style('font-family', 'JetBrains Mono, monospace')
            .style('font-size', '10px')
            .style('font-weight', '700')
            .text((d) => `${d.netNum >= 0 ? '+' : ''}$${d.netStr} (${d.totalTrades}t)`);
    }

    function renderFleetAllocationTable(data) {
        const tbody = document.getElementById('fleet-allocation-tbody');
        if (!tbody) return;

        const {
            paper, live, lightning, tiger, neon, bot5, bot6, hvn, kronos, consolidated,
        } = data;

        const byBotMap = new Map();
        const availBots = (consolidated && consolidated.summary && consolidated.summary.available_bots) || [];
        availBots.forEach((b) => {
            if (b && b.bot_id) byBotMap.set(String(b.bot_id).toUpperCase(), b);
        });

        const getCons = (id) => byBotMap.get(id) || { total_trades: 0, net_pnl_usd: '0.00', win_rate_pct: '0.0' };

        const neonCfg = (neon && neon.strategy && neon.strategy.config) || {};
        const b5 = (bot5 && bot5.state) || {};
        const b5Cfg = b5.config || {};
        const b6 = (bot6 && bot6.state) || {};
        const b6Cfg = b6.config || {};
        const lCfg = (lightning && lightning.config) || {};
        const tCfg = (tiger && tiger.config) || {};
        const tRules = (tiger && tiger.distilled_rules) || {};
        const hTel = (hvn && hvn.telemetry) || {};
        const kSt = (kronos && kronos.state) || {};
        const kCfg = kSt.config || {};

        const rows = [
            {
                id: 'MACRO',
                slot: 'BOT-01 · MACRO',
                archetype: 'Regime & Carry Forecast',
                mode: live?.autopilot?.enabled ? 'LIVE_FUTURES' : (paper?.execution_mode || 'DRY_RUN'),
                active: Boolean(paper?.autopilot?.enabled || live?.autopilot?.enabled),
                slots: `${paper?.active_positions_count ?? 0} / ${live?.trade_quota?.allocation?.macro ?? 6}`,
                risk: strVal(paper?.base_risk_budget_pct, '1.5%'),
                equity: `$${strVal(paper?.account_equity, '200.00')}`,
                cons: getCons('MACRO'),
                cooldown: live?.trade_quota ? `Quota ${live.trade_quota.session_trades}/${live.trade_quota.trade_cap}` : 'Nominal',
                view: 'bot',
            },
            {
                id: 'LIGHTNING',
                slot: 'BOT-02 · LIGHTNING',
                archetype: 'High-Freq Scalp Velocity',
                mode: strVal(lCfg.execution_mode, 'SHADOW_PAPER'),
                active: Boolean(lCfg.enabled),
                slots: `${data.scalper?.is_slot_available === false ? 1 : 0} / ${lCfg.guardrails?.max_concurrent_scalps ?? 3}`,
                risk: `$${strVal(lCfg.guardrails?.ringfenced_margin_usd, '20.0')} (${strVal(lCfg.guardrails?.isolated_leverage, '4')}x)`,
                equity: strVal(data.scalper?.latest_audit?.total_pnl_usd, '--'),
                cons: getCons('LIGHTNING'),
                cooldown: (lCfg.guardrails?.quarantined_symbols || []).join(', ') || 'None',
                view: 'scalper',
            },
            {
                id: 'STALKING_TIGER',
                slot: 'BOT-03 · TIGER',
                archetype: 'Prey Radar & Orderflow',
                mode: 'STALKING_PAPER',
                active: tiger?.state?.status === 'STALKING',
                slots: `${(tiger?.state?.active_positions || []).length} / ${tCfg.brackets?.max_concurrent_positions ?? 5}`,
                risk: `$${strVal(tCfg.brackets?.risk_budget_per_trade_usd, '0.60')}/tr (${strVal(tCfg.brackets?.leverage, '5')}x)`,
                equity: `$${strVal(data.tigerRadar?.wallet_balance, '195.37')}`,
                cons: getCons('STALKING_TIGER'),
                cooldown: (tRules.quarantined_symbols || []).join(', ') || 'None',
                view: 'tiger',
            },
            {
                id: 'NEON',
                slot: 'BOT-04 · NEON-LEGACY',
                archetype: '293-Trade Foundation',
                mode: strVal(neonCfg.execution_mode, 'MAKER_FIRST_LIMIT'),
                active: Boolean(neonCfg.enabled),
                slots: `0 / ${neonCfg.max_concurrent_positions ?? 4}`,
                risk: `${strVal(neonCfg.risk_per_trade_pct, '1.5')}% (${strVal(neonCfg.max_leverage, '3.5')}x)`,
                equity: 'Audit Baseline',
                cons: getCons('NEON'),
                cooldown: `SL CD ${strVal(neonCfg.sl_cooldown_minutes, '45')}m`,
                view: 'neon',
            },
            {
                id: 'NEON_5',
                slot: 'BOT-05 · NEON-5',
                archetype: 'Confirmed-Close Trend',
                mode: strVal(b5Cfg.execution_mode, 'CONFIRMED_CLOSE_HYBRID'),
                active: Boolean(b5Cfg.enabled),
                slots: `${(b5.open_positions || []).length} / ${b5Cfg.max_concurrent_positions ?? 2}`,
                risk: `${strVal(b5Cfg.risk_per_trade_pct, '1.50')}% (${strVal(b5Cfg.max_leverage, '3.5')}x)`,
                equity: `$${strVal(b5.equity_usd ?? b5.paper_equity_usd, '200.00')}`,
                cons: getCons('NEON_5'),
                cooldown: `SL ${strVal(b5Cfg.sl_cooldown_minutes, '45')}m · TP ${strVal(b5Cfg.tp_cooldown_minutes, '15')}m`,
                view: 'bot5',
            },
            {
                id: 'NEON_6',
                slot: 'BOT-06 · NEON-6',
                archetype: 'Post-Only 2bps Maker',
                mode: strVal(b6Cfg.execution_mode, 'POST_ONLY_MAKER_LIMIT'),
                active: Boolean(b6Cfg.enabled),
                slots: `${(b6.open_positions || []).length} / ${b6Cfg.max_concurrent_positions ?? 2}`,
                risk: `${strVal(b6Cfg.risk_per_trade_pct, '1.20')}% (${strVal(b6Cfg.max_leverage, '3.0')}x)`,
                equity: `$${strVal(b6.equity_usd ?? b6.paper_equity_usd, '200.00')}`,
                cons: getCons('NEON_6'),
                cooldown: `Watchdog ${strVal(b6Cfg.limit_cancel_timeout_minutes, '45')}m`,
                view: 'bot6',
            },
            {
                id: 'HVN_ABSORPTION',
                slot: 'BOT-07 · HVN-ABS',
                archetype: 'Order Flow Reversion',
                mode: strVal(hTel.config?.preset, 'BALANCED'),
                active: Boolean(hTel.enabled),
                slots: `${hTel.in_position ? 1 : 0} / 1`,
                risk: `${strVal(hTel.config?.max_risk_per_trade_pct, '0.01')} (RR ${strVal(hTel.config?.min_rr_ratio, '1.5')})`,
                equity: `$${strVal(hvn?.paper?.broker?.realized_net_pnl_usd, '0.00')} PnL`,
                cons: getCons('HVN_ABSORPTION'),
                cooldown: hvn?.validation?.passed_gate ? 'Gate Passed' : 'Awaiting DOM Wall',
                view: 'fleet-matrix',
            },
            {
                id: 'KRONOS_AI',
                slot: 'BOT-08 · KRONOS-AI',
                archetype: 'Pure Neural Cone',
                mode: strVal(kCfg.model_mode, 'two_stage'),
                active: Boolean(kSt.auto_trade),
                slots: `${Object.keys(kSt.active_positions || {}).length} / ${kCfg.max_concurrent_positions ?? 1}`,
                risk: `EV >= ${strVal(kCfg.min_net_ev_pct, '0.0040')}`,
                equity: `$${strVal(kSt.equity_usd, '200.00')}`,
                cons: getCons('KRONOS_AI'),
                cooldown: kSt.daily_halted ? 'DAILY HALTED' : `Models: ${(kSt.loaded_modes || []).length || 0}`,
                view: 'forecaster',
            },
        ];

        tbody.innerHTML = rows.map((r) => {
            const netNum = Number(r.cons.net_pnl_usd || 0);
            const pnlColor = netNum > 0 ? '#34d399' : netNum < 0 ? '#f87171' : '#94a3b8';
            return `
                <tr>
                    <td><strong>${esc(r.slot)}</strong></td>
                    <td>${esc(r.archetype)}</td>
                    <td><code>${esc(r.mode)}</code></td>
                    <td><span class="fm-status-chip ${r.active ? 'on' : 'warn'}">${r.active ? 'ACTIVE' : 'STANDBY'}</span></td>
                    <td>${esc(r.slots)}</td>
                    <td>${esc(r.risk)}</td>
                    <td>${esc(r.equity)}</td>
                    <td style="color:${pnlColor};font-weight:700;">$${esc(strVal(r.cons.net_pnl_usd, '0.00'))}</td>
                    <td>${esc(strVal(r.cons.win_rate_pct, '0.0'))}% (${r.cons.total_trades || 0}t)</td>
                    <td>${esc(r.cooldown)}</td>
                    <td>
                        <div style="display:flex;gap:5px;">
                            <button type="button" class="btn-secondary btn-sm" onclick="switchAppView('${esc(r.view)}')">Cockpit</button>
                            <button type="button" class="btn-primary btn-sm" onclick="switchAppView('bot-settings'); if(window.loadUniversalBotSettings) window.loadUniversalBotSettings('${esc(r.id)}');">Config</button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');
    }

    function renderSymbolContentionTable(data) {
        const tbody = document.getElementById('fleet-symbol-matrix-tbody');
        if (!tbody) return;

        const universe = [
            'BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'LINKUSDT',
            'XRPUSDT', 'SUIUSDT', 'DOGEUSDT', 'AVAXUSDT', 'RENDERUSDT', '1000PEPEUSDT',
        ];

        const map = new Map();
        const ensure = (sym) => {
            const s = String(sym || '').toUpperCase();
            if (!map.has(s)) {
                map.set(s, { symbol: s, owners: new Set(), scanners: [], quarantines: [], verdict: 'IDLE' });
            }
            return map.get(s);
        };
        universe.forEach(ensure);

        // Open positions across Paper, Bot5, Bot6, Kronos-AI, HVN
        (data.paper?.active_positions || []).forEach((p) => {
            const row = ensure(p.symbol);
            row.owners.add(`BOT-01 (${p.side})`);
            row.verdict = 'IN_POSITION';
        });
        (data.bot5?.state?.open_positions || []).forEach((p) => {
            const row = ensure(p.symbol);
            row.owners.add(`BOT-05 (${p.direction || p.side})`);
            row.verdict = 'IN_POSITION';
        });
        (data.bot6?.state?.open_positions || []).forEach((p) => {
            const row = ensure(p.symbol);
            row.owners.add(`BOT-06 (${p.order_state || p.direction})`);
            row.verdict = 'IN_POSITION';
        });
        Object.values(data.kronos?.state?.active_positions || {}).forEach((p) => {
            const row = ensure(p.symbol);
            row.owners.add(`BOT-08 (${p.side || 'OPEN'})`);
            row.verdict = 'IN_POSITION';
        });

        // Tiger prey & quarantines
        const tigerPrey = data.tigerRadar?.radar?.active_prey || data.tiger?.radar?.active_prey || [];
        tigerPrey.forEach((p) => {
            const row = ensure(p.symbol);
            row.scanners.push(`TIGER #${p.rank} (vol ${p.volatility_score})`);
            if (p.is_quarantined) row.quarantines.push('TIGER');
        });
        (data.tiger?.distilled_rules?.quarantined_symbols || []).forEach((s) => {
            ensure(s).quarantines.push('TIGER');
        });
        (data.lightning?.config?.guardrails?.quarantined_symbols || []).forEach((s) => {
            ensure(s).quarantines.push('LIGHTNING');
        });
        (data.neon?.strategy?.quarantined_symbols || []).forEach((s) => {
            ensure(s).quarantines.push('NEON');
        });

        // HVN active symbol
        if (data.hvn?.telemetry?.symbol) {
            ensure(data.hvn.telemetry.symbol).scanners.push(`HVN-ABS (${data.hvn.telemetry.state})`);
        }

        // Lightning radar candidates
        (data.lightningRadar?.radar || []).slice(0, 8).forEach((r) => {
            if (r.passed_gate) {
                ensure(r.symbol).scanners.push(`LIGHTNING ${r.side} (${r.win_probability_pct}%)`);
            }
        });

        tbody.innerHTML = Array.from(map.values()).map((r) => {
            const owners = Array.from(r.owners).join(', ') || 'Free';
            const quar = Array.from(new Set(r.quarantines)).join(', ') || 'Clear';
            const scan = r.scanners.join(' · ') || 'Background Watch';
            const chipCls = r.owners.size > 0 ? 'on' : quar !== 'Clear' ? 'danger' : r.scanners.length ? 'warn' : '';
            const statusText = r.owners.size > 0 ? 'ALLOCATED' : quar !== 'Clear' ? 'QUARANTINED' : r.scanners.length ? 'TARGETED' : 'CLEAR';
            return `
                <tr>
                    <td><strong class="text-cyan" style="cursor:pointer;" onclick="window.openNeonCandlesticks('${esc(r.symbol)}')">${esc(r.symbol)}</strong></td>
                    <td><span class="fm-status-chip ${chipCls}">${statusText}</span></td>
                    <td>${esc(owners)}</td>
                    <td>${esc(scan)}</td>
                    <td style="color:${quar === 'Clear' ? '#34d399' : '#f87171'};">${esc(quar)}</td>
                    <td><button type="button" class="btn-secondary btn-sm" onclick="window.openNeonCandlesticks('${esc(r.symbol)}')">Chart</button></td>
                </tr>
            `;
        }).join('');
    }

    function renderForensicsTable(forensicsData) {
        const tbody = document.getElementById('fleet-forensics-tbody');
        if (!tbody) return;
        const recs = (forensicsData && forensicsData.forensics) || [];
        if (!recs.length) {
            tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No recent scalper forensic records found.</td></tr>';
            return;
        }
        tbody.innerHTML = recs.map((f) => {
            const pnlNum = Number(f.net_pnl_usd || 0);
            const col = pnlNum >= 0 ? '#34d399' : '#f87171';
            return `
                <tr>
                    <td>${esc(strVal(f.timestamp_utc).slice(0, 19).replace('T', ' '))}</td>
                    <td><strong>${esc(f.symbol)}</strong></td>
                    <td>${esc(f.side)}</td>
                    <td>${esc(strVal(f.entry_price))} &rarr; ${esc(strVal(f.exit_price))}</td>
                    <td>$${esc(strVal(f.fee_usd, '0.00'))}</td>
                    <td style="color:${col};font-weight:700;">$${esc(strVal(f.net_pnl_usd, '0.00'))}</td>
                    <td><span class="fm-status-chip ${pnlNum >= 0 ? 'on' : 'danger'}">${esc(f.root_cause)}</span></td>
                </tr>
            `;
        }).join('');
    }

    function formatDaemonUptime(sec) {
        const s = Math.max(0, Math.floor(Number(sec || 0)));
        if (s < 60) return `${s}s`;
        const m = Math.floor(s / 60);
        if (m < 60) return `${m}m ${s % 60}s`;
        const h = Math.floor(m / 60);
        return `${h}h ${m % 60}m`;
    }

    function renderFleetSupervisorTable(fleetStatus) {
        const tbody = document.getElementById('fleet-supervisor-tbody');
        const chip = document.getElementById('fm-supervisor-chip');
        if (!tbody) return;

        if (!fleetStatus || fleetStatus.ok !== true) {
            if (chip) {
                chip.textContent = 'DAEMON STANDBY (503)';
                chip.className = 'fm-status-chip warn';
            }
            const errMsg = (fleetStatus && fleetStatus.error) || 'PaperFleetManager not initialized in standalone WebUI mode.';
            tbody.innerHTML = `<tr><td colspan="9" class="empty-cell">${esc(errMsg)}</td></tr>`;
            return;
        }

        const bots = Array.isArray(fleetStatus.bots) ? fleetStatus.bots : [];
        if (chip) {
            chip.textContent = `${fleetStatus.running_count ?? 0}/${fleetStatus.total_managed_bots ?? bots.length} RUNNING · ${fleetStatus.paused_count ?? 0} PAUSED`;
            chip.className = `fm-status-chip ${(fleetStatus.running_count || 0) > 0 ? 'on' : 'warn'}`;
        }

        if (!bots.length) {
            tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">PaperFleetManager active with 0 managed daemons.</td></tr>';
            return;
        }

        tbody.innerHTML = bots.map((b) => {
            const stateCls = b.running ? 'on' : (b.paused ? 'warn' : 'danger');
            const stateTxt = b.running ? 'RUNNING' : (b.paused ? 'PAUSED' : 'STOPPED');
            const ctrlBtn = b.paused
                ? `<button type="button" class="btn-success btn-sm" onclick="window.fleetDaemonAction('${esc(b.bot_id)}','resume')">Resume</button>`
                : `<button type="button" class="btn-secondary btn-sm" onclick="window.fleetDaemonAction('${esc(b.bot_id)}','pause')">Pause</button>`;
            return `
                <tr>
                    <td><strong class="text-cyan" style="font-family:var(--font-mono);">${esc(b.bot_id)}</strong></td>
                    <td>${esc(b.display_name || b.bot_id)}</td>
                    <td><span class="fm-status-chip ${stateCls}">${stateTxt}</span></td>
                    <td style="font-family:var(--font-mono);">${esc(b.pid ?? '--')}</td>
                    <td style="font-family:var(--font-mono);">${esc(b.running ? formatDaemonUptime(b.uptime_sec) : '--')}</td>
                    <td style="font-family:var(--font-mono);">${esc(b.restarts ?? 0)}</td>
                    <td style="font-family:var(--font-mono);">${esc(b.last_exit_code ?? '--')}</td>
                    <td style="font-family:var(--font-mono);font-size:10.5px;color:var(--text-muted);">${esc(b.log_file || '--')}</td>
                    <td style="display:flex;gap:5px;flex-wrap:wrap;">
                        ${ctrlBtn}
                        <button type="button" class="btn-primary btn-sm" onclick="window.fleetDaemonAction('${esc(b.bot_id)}','restart')">Restart</button>
                    </td>
                </tr>
            `;
        }).join('');
    }

    async function fleetDaemonAction(botId, action) {
        try {
            const res = await fetch(`/api/fleet/bots/${encodeURIComponent(botId)}/${encodeURIComponent(action)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok === false) {
                throw new Error(data.error || `HTTP ${res.status}`);
            }
            notify(`Fleet daemon ${botId}: ${action} applied.`, 'success');
            await loadFleetMatrix();
        } catch (err) {
            notify(`Fleet daemon ${botId} ${action} failed: ${err.message}`, 'error');
        }
    }

    async function loadFleetMatrix() {
        if (fmState.loading) return;
        fmState.loading = true;
        try {
            const modeSel = document.getElementById('fm-mode-filter');
            if (modeSel) fmState.modeFilter = modeSel.value || 'ALL';

            const [
                consolidated, hvn, forensics, recycler, paper, live,
                lightning, lightningRadar, tiger, tigerRadar, neon, bot5, bot6, kronos, scalper, fleetStatus,
            ] = await Promise.all([
                fetchJsonSafe(`/api/trades/consolidated?mode=${encodeURIComponent(fmState.modeFilter)}&limit=150`),
                fetchJsonSafe('/api/hvn-absorption/status'),
                fetchJsonSafe('/api/scalper/forensics?limit=25'),
                fetchJsonSafe('/api/recycler/status'),
                fetchJsonSafe('/api/bot/status'),
                fetchJsonSafe('/api/live/status'),
                fetchJsonSafe('/api/lightning/config'),
                fetchJsonSafe('/api/lightning/radar'),
                fetchJsonSafe('/api/tiger/status'),
                fetchJsonSafe('/api/tiger/radar'),
                fetchJsonSafe('/api/neon/overview'),
                fetchJsonSafe('/api/bot5/state'),
                fetchJsonSafe('/api/bot6/state'),
                fetchJsonSafe('/api/kronos-bot/state'),
                fetchJsonSafe('/api/scalper/status'),
                fetch('/api/fleet/status', { cache: 'no-store' }).then((r) => r.json().catch(() => ({ ok: false }))).catch(() => ({ ok: false })),
            ]);

            const payload = {
                consolidated, hvn, forensics, recycler, paper, live,
                lightning, lightningRadar, tiger, tigerRadar, neon, bot5, bot6, kronos, scalper, fleetStatus,
            };
            fmState.lastPayload = payload;

            const sum = (consolidated && consolidated.summary) || {};
            const setText = (id, text) => {
                const el = document.getElementById(id);
                if (el) el.textContent = text;
            };
            setText('fm-kpi-total-trades', strVal(sum.total_count, '0'));
            setText('fm-kpi-trades-sub', `${strVal(sum.live_count, '0')} LIVE · ${strVal(sum.paper_count, '0')} PAPER`);
            setText('fm-kpi-net-pnl', `$${strVal(sum.net_pnl_usd, '0.00')}`);
            setText('fm-kpi-win-rate', `${strVal(sum.win_rate_pct, '0.0')}%`);
            setText('fm-kpi-pf', `${strVal(sum.profit_factor, '0.00')}x`);
            setText('fm-kpi-quar', strVal(recycler?.quarantined_count, '0'));
            setText('fm-kpi-autopsies', `${strVal(recycler?.total_autopsies_logged, '0')} autopsies logged`);

            renderFleetSupervisorTable(fleetStatus);
            renderHvnAbsorptionPanel(hvn);
            renderAttributionChart(sum.available_bots || []);
            renderFleetAllocationTable(payload);
            renderSymbolContentionTable(payload);
            renderForensicsTable(forensics);
        } finally {
            fmState.loading = false;
        }
    }

    global.fleetDaemonAction = fleetDaemonAction;
    global.loadFleetMatrix = loadFleetMatrix;
    global.onFleetMatrixModeChange = () => loadFleetMatrix();

    document.addEventListener('DOMContentLoaded', () => {
        if (global.KronosUI && typeof global.KronosUI.registerPollTask === 'function') {
            global.KronosUI.registerPollTask('fleet-matrix-sync', loadFleetMatrix, 8000, { viewElId: 'view-fleet-matrix' });
        }
    });
})(window);
