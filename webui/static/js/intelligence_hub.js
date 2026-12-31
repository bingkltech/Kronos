/* ============================================================================
 * KRONOS INTELLIGENCE HUB (#view-intelligence) & RESIZABLE COMMAND RAIL
 * Wires:
 *  - Darwin Natural Selection (/api/darwin/state, /control/mode, /control/advance)
 *  - ALPHA Brain Policy+Value (/api/alpha/state, /ask, /control/train|pause|quarantine|rollback)
 *  - Twin Live Foundation (/api/neon-twins/foundation)
 *  - NEON Reality Gap Audit (/api/neon/reality-gap)
 *  - Paper Report Rail Pulse (/api/bot/paper-report) & TelemetryHub WS probe
 *  - Resizable Left Command Rail Splitter (#kronos-rail-splitter)
 *
 * ZERO FLOAT FINANCIAL MATH: Preserves backend values/strings without JS math
 * drift on prices/PnL.
 * ============================================================================ */
(function (global) {
    'use strict';

    const LAYOUT_STORAGE_KEY = 'kronos_workspace_layout_v1';
    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));
    const notify = (msg, type) => {
        if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        } else if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        }
    };

    const intelState = {
        darwin: null,
        alpha: null,
        foundation: null,
        realityGap: null,
        rgScenario: 'REALISTIC_LIVE_FRICTION',
        rgCohort: 'NEON_GATED_LIVE',
        canvasPoints: [],
        localMessages: [],
    };

    function str(v, fb = '--') {
        if (v === undefined || v === null || v === '') return fb;
        return String(v);
    }

    function loadLayout() {
        try {
            const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
            return raw ? JSON.parse(raw) : {};
        } catch (_) {
            return {};
        }
    }

    function saveRailWidth(px) {
        try {
            const st = loadLayout();
            st.railWidth = px;
            localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(st));
        } catch (_) {
            // ignore quota errors
        }
    }

    // ------------------------------------------------------------------------
    // 1. RESIZABLE LEFT COMMAND RAIL SPLITTER
    // ------------------------------------------------------------------------
    function initRailSplitter() {
        const rail = document.getElementById('kronos-command-rail');
        const splitter = document.getElementById('kronos-rail-splitter');
        if (!rail || !splitter) return;

        const saved = loadLayout();
        if (typeof saved.railWidth === 'number' && saved.railWidth >= 195 && saved.railWidth <= 360) {
            document.documentElement.style.setProperty('--kronos-rail-width', `${saved.railWidth}px`);
        }

        let dragging = false;
        let currentW = saved.railWidth || 240;

        splitter.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || rail.classList.contains('is-collapsed')) return;
            dragging = true;
            splitter.classList.add('is-dragging');
            document.body.classList.add('is-panning');
            rail.style.transition = 'none';
            e.preventDefault();
        });

        splitter.addEventListener('dblclick', () => {
            currentW = 240;
            document.documentElement.style.setProperty('--kronos-rail-width', '240px');
            saveRailWidth(240);
            setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
            notify('Command rail width reset to 240px.', 'info');
        });

        window.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const rect = rail.getBoundingClientRect();
            const w = Math.max(195, Math.min(360, Math.round(e.clientX - rect.left)));
            currentW = w;
            document.documentElement.style.setProperty('--kronos-rail-width', `${w}px`);
            window.dispatchEvent(new Event('resize'));
        });

        window.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            splitter.classList.remove('is-dragging');
            document.body.classList.remove('is-panning');
            rail.style.transition = '';
            saveRailWidth(currentW);
            setTimeout(() => {
                window.dispatchEvent(new Event('resize'));
                if (typeof global.resizeSwarmCanvas === 'function') global.resizeSwarmCanvas();
                if (typeof global.resizeTigerRadarCanvas === 'function') global.resizeTigerRadarCanvas();
            }, 40);
        });
    }

    // ------------------------------------------------------------------------
    // 2. DARWIN 2D REGIME CANVAS (HIGH-DPI + HOVER TOOLTIP + INSPECTOR CLICK)
    // ------------------------------------------------------------------------
    function drawDarwinRegimeCanvas() {
        const canvas = document.getElementById('intel-regime-canvas');
        const data = intelState.darwin;
        if (!canvas || !data) return;

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const cssW = Math.max(320, canvas.clientWidth || 560);
        const cssH = 270;
        if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
            canvas.width = Math.floor(cssW * dpr);
            canvas.height = Math.floor(cssH * dpr);
        }

        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cssW, cssH);

        const pad = 28;
        const th = data.thresholds || data.regime_thresholds || {};
        const tx = parseFloat(th.tau_x || '0.35');
        const ty = parseFloat(th.tau_y || '0.55');
        const mapX = (x) => pad + ((x + 1) / 2) * (cssW - 2 * pad);
        const mapY = (y) => (cssH - pad) - y * (cssH - 2 * pad);

        const yCut = mapY(ty);
        const xNeg = mapX(-tx);
        const xPos = mapX(tx);

        // Cell C (Toxic Chop)
        ctx.fillStyle = 'rgba(248, 113, 113, 0.11)';
        ctx.fillRect(xNeg, pad, xPos - xNeg, yCut - pad);
        // Cell D (Impulse)
        ctx.fillStyle = 'rgba(251, 191, 36, 0.09)';
        ctx.fillRect(pad, pad, xNeg - pad, yCut - pad);
        ctx.fillRect(xPos, pad, (cssW - pad) - xPos, yCut - pad);
        // Cell B (Range)
        ctx.fillStyle = 'rgba(34, 211, 238, 0.09)';
        ctx.fillRect(xNeg, yCut, xPos - xNeg, (cssH - pad) - yCut);
        // Cell A (Trend)
        ctx.fillStyle = 'rgba(52, 211, 153, 0.09)';
        ctx.fillRect(pad, yCut, xNeg - pad, (cssH - pad) - yCut);
        ctx.fillRect(xPos, yCut, (cssW - pad) - xPos, (cssH - pad) - yCut);

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.36)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(pad, yCut); ctx.lineTo(cssW - pad, yCut);
        ctx.moveTo(xNeg, pad); ctx.lineTo(xNeg, cssH - pad);
        ctx.moveTo(xPos, pad); ctx.lineTo(xPos, cssH - pad);
        ctx.moveTo(mapX(0), pad); ctx.lineTo(mapX(0), cssH - pad);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.fillStyle = '#94a3b8';
        ctx.font = '600 10px "JetBrains Mono", monospace';
        ctx.fillText('CELL C (TOXIC CHOP)', xNeg + 10, pad + 14);
        ctx.fillText('CELL B (RANGE)', xNeg + 16, cssH - pad - 8);
        ctx.fillText('CELL A (TREND -)', pad + 6, cssH - pad - 8);
        ctx.fillText('CELL A (TREND +)', xPos + 8, cssH - pad - 8);
        ctx.fillText('CELL D (IMPULSE)', xPos + 8, pad + 14);

        const colorMap = {
            CELL_A_TREND: '#34d399',
            CELL_B_RANGE: '#22d3ee',
            CELL_D_VOL_IMPULSE: '#fbbf24',
            CELL_C_TOXIC_CHOP: '#f87171',
        };

        const pts = [];
        (data.slots || []).forEach((s) => {
            const px = mapX(Math.max(-1, Math.min(1, parseFloat(s.x_t || '0'))));
            const py = mapY(Math.max(0, Math.min(1, parseFloat(s.y_t || '0.5'))));
            const col = colorMap[s.cell_micro] || '#94a3b8';
            const isRing = s.stage === 'EXECUTION_RING';

            ctx.beginPath();
            ctx.arc(px, py, isRing ? 5.5 : 3.5, 0, Math.PI * 2);
            ctx.fillStyle = col;
            ctx.fill();
            if (isRing) {
                ctx.strokeStyle = '#fbbf24';
                ctx.lineWidth = 1.6;
                ctx.stroke();
                ctx.fillStyle = '#f1f5f9';
                ctx.font = '700 9.5px "JetBrains Mono", monospace';
                ctx.fillText(String(s.symbol || '').replace('USDT', ''), px + 7, py + 3);
            }
            pts.push({ px, py, r: isRing ? 9 : 7, slot: s });
        });

        intelState.canvasPoints = pts;
        ctx.restore();
    }

    function bindRegimeCanvasInteractions() {
        const canvas = document.getElementById('intel-regime-canvas');
        const tip = document.getElementById('intel-canvas-tooltip');
        if (!canvas || canvas.dataset.bound === 'true') return;
        canvas.dataset.bound = 'true';

        function hitTest(clientX, clientY) {
            const rect = canvas.getBoundingClientRect();
            const x = clientX - rect.left;
            const y = clientY - rect.top;
            let best = null;
            let bestDist = Infinity;
            for (const p of intelState.canvasPoints) {
                const d = Math.hypot(p.px - x, p.py - y);
                if (d <= p.r && d < bestDist) {
                    best = p;
                    bestDist = d;
                }
            }
            return { best, x, y, rect };
        }

        canvas.addEventListener('mousemove', (e) => {
            if (!tip) return;
            const { best, x, y } = hitTest(e.clientX, e.clientY);
            if (!best) {
                tip.style.display = 'none';
                return;
            }
            const s = best.slot;
            tip.innerHTML = `<strong>${esc(s.symbol)}</strong> · ${esc(s.stage)}<br/>`
                + `${esc(s.cell_micro)} · x=${esc(s.x_t)} y=${esc(s.y_t)}<br/>`
                + `1m: ${esc(str(s.momentum_1m, '0'))}% · R_drag: ${esc(str(s.r_drag, '--'))}`;
            tip.style.left = `${Math.min(canvas.clientWidth - 190, Math.max(8, x + 12))}px`;
            tip.style.top = `${Math.max(8, y - 34)}px`;
            tip.style.display = 'block';
        });

        canvas.addEventListener('mouseleave', () => {
            if (tip) tip.style.display = 'none';
        });

        canvas.addEventListener('click', (e) => {
            const { best } = hitTest(e.clientX, e.clientY);
            if (best && typeof global.openKronosInspector === 'function') {
                const s = best.slot;
                global.openKronosInspector({
                    eyebrow: 'DARWIN NATURAL SELECTION SLOT',
                    title: `${s.symbol} · ${s.stage}`,
                    fields: [
                        { label: 'Symbol', value: s.symbol },
                        { label: 'Stage', value: s.stage },
                        { label: 'Regime Cell', value: s.cell_micro },
                        { label: 'x_t (Drift)', value: str(s.x_t) },
                        { label: 'y_t (Chaos)', value: str(s.y_t) },
                        { label: 'R_drag', value: str(s.r_drag) },
                        { label: '1m Momentum', value: str(s.momentum_1m) },
                        { label: 'Assigned Bots', value: Array.isArray(s.assigned_bots) ? s.assigned_bots.join(', ') : '--' },
                    ],
                    raw: s,
                    actions: [
                        {
                            label: 'Open Candlesticks',
                            onClick: () => global.openNeonCandlesticks && global.openNeonCandlesticks(s.symbol),
                        },
                    ],
                });
            }
        });
    }

    // ------------------------------------------------------------------------
    // 3. ALPHA ELO CANVAS
    // ------------------------------------------------------------------------
    function drawAlphaEloCanvas() {
        const canvas = document.getElementById('intel-elo-canvas');
        const data = intelState.alpha;
        if (!canvas || !data) return;

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const cssW = Math.max(280, canvas.clientWidth || 460);
        const cssH = 155;
        if (canvas.width !== Math.floor(cssW * dpr) || canvas.height !== Math.floor(cssH * dpr)) {
            canvas.width = Math.floor(cssW * dpr);
            canvas.height = Math.floor(cssH * dpr);
        }

        const ctx = canvas.getContext('2d');
        ctx.save();
        ctx.scale(dpr, dpr);
        ctx.clearRect(0, 0, cssW, cssH);

        const hist = Array.isArray(data.elo_history) ? data.elo_history : [];
        const pts = hist.map((item) => (typeof item === 'object' ? parseFloat(item.elo || '1200') : parseFloat(item || '1200')));
        if (!pts.length) {
            ctx.fillStyle = '#64748b';
            ctx.font = '11px "JetBrains Mono", monospace';
            ctx.fillText('Awaiting ALPHA ELO self-play episodes...', 18, cssH / 2);
            ctx.restore();
            return;
        }

        const minY = Math.min(...pts) - 12;
        const maxY = Math.max(...pts) + 12;
        const span = Math.max(1, maxY - minY);

        // Gridlines
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
        ctx.lineWidth = 1;
        for (let i = 0; i <= 3; i += 1) {
            const gy = 18 + (i / 3) * (cssH - 36);
            ctx.beginPath();
            ctx.moveTo(20, gy);
            ctx.lineTo(cssW - 14, gy);
            ctx.stroke();
        }

        ctx.strokeStyle = '#22d3ee';
        ctx.lineWidth = 2;
        ctx.beginPath();
        pts.forEach((v, i) => {
            const x = pts.length === 1 ? cssW / 2 : 22 + (i / (pts.length - 1)) * (cssW - 44);
            const y = cssH - 18 - ((v - minY) / span) * (cssH - 36);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        });
        ctx.stroke();

        pts.forEach((v, i) => {
            const x = pts.length === 1 ? cssW / 2 : 22 + (i / (pts.length - 1)) * (cssW - 44);
            const y = cssH - 18 - ((v - minY) / span) * (cssH - 36);
            ctx.beginPath();
            ctx.arc(x, y, 3.8, 0, Math.PI * 2);
            ctx.fillStyle = '#fbbf24';
            ctx.fill();
        });

        ctx.restore();
    }

    // ------------------------------------------------------------------------
    // 4. RENDERERS FOR DARWIN, ALPHA, FOUNDATION & REALITY GAP
    // ------------------------------------------------------------------------
    function setText(id, text) {
        const el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function renderDarwinSection() {
        const d = intelState.darwin;
        if (!d) return;

        const f = d.funnel || {};
        const cc = f.cell_counts || {};
        const sc = f.stage_counts || {};
        const sg = f.stream_guard || d.stream_guard || {};

        const wsChip = document.getElementById('intel-darwin-ws-chip');
        if (wsChip) {
            wsChip.textContent = d.ws_connected ? 'DARWIN WS: !ticker@arr LIVE' : 'DARWIN WS: RECONNECTING';
            wsChip.className = `intel-chip ${d.ws_connected ? 'is-live' : 'is-warn'}`;
        }

        const modeChip = document.getElementById('intel-darwin-mode-chip');
        if (modeChip) {
            modeChip.textContent = `MODE: ${str(d.enforcement_mode, 'ADVISORY')}`;
            modeChip.className = `intel-chip ${d.enforcement_mode === 'ENFORCE' ? 'is-live' : 'is-warn'}`;
        }

        const modeBtn = document.getElementById('intel-btn-darwin-mode');
        if (modeBtn) {
            modeBtn.textContent = d.enforcement_mode === 'ENFORCE' ? 'Switch to ADVISORY' : 'Switch to ENFORCE';
        }

        setText('intel-darwin-tide-chip', `BTC 1m Tide: ${str(d.btc_tide_1m_pct, '0.0000')}%`);
        setText('intel-kpi-pool', `${str(f.active_arena_count ?? sc.OBSERVATION_POOL, '0')} / ${str(f.observation_pool_cap ?? f.total_candidates, '50')}`);
        setText('intel-kpi-ring', `${str(f.execution_ring_count, '0')} / ${str(f.execution_ring_cap, '12')}`);
        setText('intel-kpi-cells', `A:${cc.CELL_A_TREND ?? 0} · B:${cc.CELL_B_RANGE ?? 0} · D:${cc.CELL_D_VOL_IMPULSE ?? 0} · C:${cc.CELL_C_TOXIC_CHOP ?? 0}`);
        setText('intel-kpi-stream-guard', `R_drag ${str(sg.r_drag, '0.18')} · Swaps ${str(sg.swaps_last_10m, '0')}/${str(sg.max_swaps_allowed, '4')}`);
        setText('intel-frames-tag', `Frames: ${str(d.frames_received, '0')}`);

        // Render Darwin Slots table (quant_table_engine.js picks up rows automatically)
        const tbody = document.getElementById('intel-darwin-slots-tbody');
        if (tbody) {
            const slots = Array.isArray(d.slots) ? d.slots : [];
            if (!slots.length) {
                tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">Awaiting live Binance !ticker@arr frames...</td></tr>';
            } else {
                tbody.innerHTML = slots.map((s) => {
                    const cellShort = String(s.cell_micro || '').replace('CELL_', '');
                    const stageCls = s.stage === 'EXECUTION_RING' ? 'regime-bull' : 'badge-info';
                    const botsText = Array.isArray(s.assigned_bots) && s.assigned_bots.length ? s.assigned_bots.join(', ') : 'CORE';
                    return `<tr>
                        <td><strong>${esc(s.symbol)}</strong></td>
                        <td><span class="badge-regime ${stageCls}">${esc(s.stage)}</span></td>
                        <td class="mono">${esc(cellShort)}</td>
                        <td class="mono">${esc(str(s.x_t))}</td>
                        <td class="mono">${esc(str(s.y_t))}</td>
                        <td class="mono">${esc(str(s.r_drag, str(s.vol_ratio)))}</td>
                        <td class="mono">${esc(str(s.opportunity_score, str(s.momentum_1m)))}</td>
                        <td class="mono">${esc(botsText)}</td>
                    </tr>`;
                }).join('');
            }
        }

        // Champions strip
        const champsEl = document.getElementById('intel-champions-strip');
        if (champsEl) {
            const rawChamps = d.champions || [];
            const list = Array.isArray(rawChamps)
                ? rawChamps.map((c) => ({ title: `${c.symbol} (${c.habitat})`, sub: `Sortino ${c.sortino} · Sharpe ${c.sharpe}` }))
                : Object.entries(rawChamps).map(([k, v]) => ({ title: k, sub: `${v.genome_id} · Kelly ${v.kelly_fraction}` }));
            champsEl.innerHTML = list.length
                ? list.map((c) => `<span class="intel-chip">${esc(c.title)} · ${esc(c.sub)}</span>`).join('')
                : '<span class="text-muted" style="font-size:11px;">MAP-Elites niches warming...</span>';
        }

        drawDarwinRegimeCanvas();
    }

    function renderAlphaSection() {
        const a = intelState.alpha;
        if (!a) return;

        const champ = a.active_champion || {};
        const ns = a.north_star || {};
        const nm = a.neural_mastery || {};
        const prov = nm.provenance || {};
        const cnts = prov.counts || {};
        const ph = a.provider_health || {};
        const gem = ph.gemini || {};
        const oll = ph.ollama || {};

        const statusChip = document.getElementById('intel-alpha-status-chip');
        if (statusChip) {
            statusChip.textContent = a.training_paused ? 'ALPHA: PAUSED' : 'ALPHA: TRAINING ACTIVE';
            statusChip.className = `intel-chip ${a.training_paused ? 'is-warn' : 'is-live'}`;
        }

        const pauseBtn = document.getElementById('intel-btn-alpha-pause');
        if (pauseBtn) {
            pauseBtn.textContent = a.training_paused ? 'Resume ALPHA' : 'Pause ALPHA';
        }

        setText('intel-kpi-elo', `${str(champ.elo_rating, '1200.00')} (Peak ${str(a.peak_elo, '1200.00')})`);
        setText('intel-kpi-elo-sub', `${str(champ.generation_id, 'ALPHA_Gen_1')} · Sortino ${str(champ.oos_sortino, '--')}`);
        setText('intel-kpi-pf', `${str(ns.alpha_profit_factor, '0.00')}x PF`);
        setText('intel-kpi-pf-sub', `Edge Δ ${str(ns.alpha_edge_delta_pct, '0.00')}% · Raw ${str(ns.raw_fleet_net_return_pct, '0.00')}%`);
        setText('intel-kpi-parity', `${str(nm.live_paper_parity_pct, '100')}%`);
        setText('intel-kpi-parity-sub', nm.parity_drift_flagged ? 'DRIFT FLAGGED' : `Policy Entropy ${str(nm.policy_entropy, '--')}`);
        setText('intel-kpi-maxdd', `${str(ns.alpha_max_drawdown_pct, '0.00')}%`);
        setText('intel-kpi-stage', `Stage ${str(ns.stage_number, '1')} · ${str(prov.episode_cluster_count, '0')} Clusters`);

        // Mastery bars
        const entPct = Math.min(100, Math.max(0, Number(nm.policy_entropy || 0) * 100));
        const rmsePct = Math.min(100, Math.max(5, Number(nm.value_calibration_rmse || 0) * 1000));
        const parPct = Math.min(100, Math.max(0, Number(nm.live_paper_parity_pct || 100)));

        setText('intel-val-entropy', str(nm.policy_entropy, '--'));
        setText('intel-val-rmse', str(nm.value_calibration_rmse, '--'));
        setText('intel-val-parity', `${str(nm.live_paper_parity_pct, '100')}%`);
        const bEnt = document.getElementById('intel-bar-entropy');
        const bRmse = document.getElementById('intel-bar-rmse');
        const bPar = document.getElementById('intel-bar-parity');
        if (bEnt) bEnt.style.width = `${entPct}%`;
        if (bRmse) bRmse.style.width = `${rmsePct}%`;
        if (bPar) bPar.style.width = `${parPct}%`;

        // Provenance split
        setText('intel-prov-live', str(cnts.LIVE, '0'));
        setText('intel-prov-paper', str(cnts.REALISTIC_PAPER, '0'));
        setText('intel-prov-ghost', str(cnts.GHOST_BLOCKED, '0'));
        setText('intel-prov-quar', str(prov.quarantined_legacy_count, '0'));
        setText('intel-prov-clus', str(prov.episode_cluster_count, '0'));

        // Provider health
        setText('intel-gem-model', str(gem.model, 'gemini-3.8-flash'));
        setText('intel-gem-status', str(gem.status, 'ONLINE'));
        setText('intel-gem-quota', `${str(gem.rpm_used, '0')}/${str(gem.rpm_limit, '10')} | ${str(gem.rpd_used, '0')}/${str(gem.rpd_limit, '200')}`);
        setText('intel-oll-model', str(oll.model, 'qwen3:4b'));
        setText('intel-oll-status', str(oll.status, 'STANDBY'));
        setText('intel-oll-lat', `${str(oll.last_latency_ms, '0')} ms`);

        // Messages
        const feed = document.getElementById('intel-msg-feed');
        if (feed) {
            const combined = [...(Array.isArray(a.messages) ? a.messages : []), ...intelState.localMessages];
            if (!combined.length) {
                feed.innerHTML = '<div class="empty-cell">No milestones emitted yet. Ask ALPHA below.</div>';
            } else {
                feed.innerHTML = combined.slice().reverse().slice(0, 12).map((m) => `
                    <div class="intel-msg-item ${esc(m.severity || 'info')}">
                        <div class="intel-msg-meta">
                            <span>${esc(str(m.category, 'COACH'))} · ${esc(str(m.provider_used, 'ALPHA'))}</span>
                            <span>${esc(String(m.timestamp_utc || '').slice(11, 19))}Z</span>
                        </div>
                        <strong style="display:block;color:var(--text-primary);margin-bottom:2px;">${esc(str(m.title, 'ALPHA Update'))}</strong>
                        <div style="color:var(--text-secondary);line-height:1.45;">${esc(str(m.body, ''))}</div>
                    </div>
                `).join('');
            }
        }

        drawAlphaEloCanvas();
    }

    function renderFoundationSection() {
        const res = intelState.foundation;
        const host = document.getElementById('intel-foundation-host');
        if (!host) return;
        const f = res && res.foundation;
        if (!f) {
            host.innerHTML = '<div class="empty-cell">Foundation telemetry unavailable.</div>';
            return;
        }
        const raw = f.raw_baseline || {};
        const b5 = f.bot5_trend_runner_foundation || {};
        const b6 = f.bot6_maker_arbiter_foundation || {};
        const bleed = f.toxic_bleed_cohorts || {};

        host.innerHTML = `
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px;">
                <span class="intel-chip">Total Live Audit: ${esc(str(f.total_live_trades, '0'))} Trades</span>
                <span class="intel-chip">Raw Baseline WR: ${esc(str(raw.win_rate_pct, '0'))}%</span>
                <span class="intel-chip">Raw Net PnL: $${esc(str(raw.net_pnl_usd, '0.00'))}</span>
            </div>
            <div class="intel-cohort-grid">
                <div class="intel-cohort-card" style="border-color:rgba(34,211,238,0.35);">
                    <strong style="color:#22d3ee;font-size:12px;">💠 BOT-05 Trend Cohort (1h–10h)</strong>
                    <div class="intel-provider-kv"><span>Trades / Win Rate</span><strong>${esc(str(b5.trades, '0'))} · ${esc(str(b5.win_rate_pct, '0'))}%</strong></div>
                    <div class="intel-provider-kv"><span>Profit Factor</span><strong>${esc(str(b5.profit_factor, '0'))}x</strong></div>
                    <div class="intel-provider-kv"><span>Cohort Net PnL</span><strong>$${esc(str(b5.net_pnl_usd, '0.00'))}</strong></div>
                    <div style="font-size:11px;color:var(--text-muted);line-height:1.4;">${esc(str(b5.rationale, ''))}</div>
                </div>
                <div class="intel-cohort-card" style="border-color:rgba(45,212,191,0.35);">
                    <strong style="color:#2dd4bf;font-size:12px;">🛡️ BOT-06 GTX Maker Re-Rating</strong>
                    <div class="intel-provider-kv"><span>Trades / Win Rate</span><strong>${esc(str(b6.trades, '0'))} · ${esc(str(b6.win_rate_pct, '0'))}%</strong></div>
                    <div class="intel-provider-kv"><span>Maker Fee Savings</span><strong class="text-pos">+$${esc(str(b6.maker_fee_savings_usd, '0.00'))}</strong></div>
                    <div class="intel-provider-kv"><span>Maker-Adjusted Net</span><strong>$${esc(str(b6.maker_adjusted_net_pnl_usd, '0.00'))}</strong></div>
                    <div style="font-size:11px;color:var(--text-muted);line-height:1.4;">${esc(str(b6.rationale, ''))}</div>
                </div>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">
                <span class="intel-chip is-warn">Sub-60m Whipsaw: ${esc(str(bleed.sub_60m_whipsaw?.trades, '0'))}t ($${esc(str(bleed.sub_60m_whipsaw?.net_pnl_usd, '0'))})</span>
                <span class="intel-chip is-warn">Revenge &lt;45m: ${esc(str(bleed.revenge_under_45m?.trades, '0'))}t ($${esc(str(bleed.revenge_under_45m?.net_pnl_usd, '0'))})</span>
                <span class="intel-chip is-warn">Deadzone: ${esc(str(bleed.overnight_and_us_open_deadzone?.trades, '0'))}t ($${esc(str(bleed.overnight_and_us_open_deadzone?.net_pnl_usd, '0'))})</span>
            </div>
        `;
    }

    function renderRealityGapSection() {
        const res = intelState.realityGap;
        const host = document.getElementById('intel-reality-gap-host');
        if (!host) return;
        const rg = res && res.reality_gap;
        if (!rg || !rg.cohorts) {
            host.innerHTML = '<div class="empty-cell">Reality Gap audit unavailable.</div>';
            return;
        }
        const cohort = rg.cohorts[intelState.rgCohort] || rg.cohorts.NEON_GATED_LIVE || rg.cohorts.ALL_LIVE;
        if (!cohort) {
            host.innerHTML = '<div class="empty-cell">No cohort variance rows available.</div>';
            return;
        }

        const obs = cohort.observed_live || {};
        const sim = cohort.simulated || {};
        const v = cohort.variances || {};
        const slip = cohort.slippage_audit_detail || {};
        const alignColor = cohort.alignment_status === 'WELL_CALIBRATED' ? '#34d399'
            : cohort.alignment_status === 'OPTIMISM_BIAS' ? '#f87171' : '#fbbf24';

        host.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
                <span class="intel-chip" style="color:${alignColor};border-color:${alignColor}66;">${esc(cohort.alignment_status)} · Score ${esc(str(cohort.calibration_score_pct, '0'))}/100</span>
                <span style="font-size:11px;color:var(--text-secondary);">${esc(str(cohort.headline, ''))}</span>
            </div>
            <div class="intel-rg-grid">
                <div class="intel-cohort-card">
                    <span class="usd-kpi-lbl" style="font-size:10px;color:var(--text-muted);">Observed Live Binance</span>
                    <div class="intel-provider-kv"><span>Win Rate / PF</span><strong>${esc(str(obs.win_rate_pct))}% · ${esc(str(obs.profit_factor))}x</strong></div>
                    <div class="intel-provider-kv"><span>Total Friction</span><strong>${esc(str(obs.total_friction_bps))} bps</strong></div>
                    <div class="intel-provider-kv"><span>Taker Share</span><strong>${esc(str(obs.inferred_taker_share_pct))}%</strong></div>
                </div>
                <div class="intel-cohort-card">
                    <span class="usd-kpi-lbl" style="font-size:10px;color:var(--text-muted);">Simulated Model</span>
                    <div class="intel-provider-kv"><span>Win Rate / PF</span><strong>${esc(str(sim.win_rate_pct))}% · ${esc(str(sim.profit_factor))}x</strong></div>
                    <div class="intel-provider-kv"><span>Total Friction</span><strong>${esc(str(sim.total_friction_bps))} bps</strong></div>
                    <div class="intel-provider-kv"><span>Avg Hold</span><strong>${esc(str(sim.avg_hold_minutes))}m</strong></div>
                </div>
                <div class="intel-cohort-card">
                    <span class="usd-kpi-lbl" style="font-size:10px;color:var(--text-muted);">Calibration Variance</span>
                    <div class="intel-provider-kv"><span>WR Gap (pp)</span><strong>${esc(str(v.win_rate_gap_pp))} pp</strong></div>
                    <div class="intel-provider-kv"><span>Friction Gap</span><strong>${esc(str(v.total_friction_bps_gap))} bps</strong></div>
                    <div class="intel-provider-kv"><span>SL Overshoot</span><strong>${esc(str(slip.sl_overshoot_bps))} bps</strong></div>
                </div>
            </div>
        `;
    }

    function updateTelemetryHubBridgePill() {
        const chip = document.getElementById('intel-telemetry-hub-chip');
        if (!chip) return;
        const status = global.BotSwarmBridge && typeof global.BotSwarmBridge.getStatus === 'function'
            ? global.BotSwarmBridge.getStatus()
            : { mode: 'DEMO' };
        const isLive = status.mode === 'WS' || status.mode === 'LIVE';
        chip.textContent = `SwarmBridge: ${str(status.mode, 'DEMO')}`;
        chip.className = `intel-chip ${isLive ? 'is-live' : ''}`;
    }

    // ------------------------------------------------------------------------
    // 5. RAIL PULSE (/api/darwin/state, /api/alpha/state, /api/bot/paper-report)
    // ------------------------------------------------------------------------
    async function refreshIntelligenceData(includeHeavy = true) {
        try {
            const requests = [
                fetch('/api/darwin/state', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                fetch('/api/alpha/state', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                fetch('/api/bot/paper-report', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
            ];

            if (includeHeavy) {
                requests.push(
                    fetch('/api/neon-twins/foundation', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
                    fetch(`/api/neon/reality-gap?scenario=${encodeURIComponent(intelState.rgScenario)}`, { cache: 'no-store' }).then((r) => (r.ok ? r.json() : null)).catch(() => null)
                );
            }

            const [darwin, alpha, paperRep, foundation, realityGap] = await Promise.all(requests);
            if (darwin) intelState.darwin = darwin;
            if (alpha) intelState.alpha = alpha;
            if (foundation) intelState.foundation = foundation;
            if (realityGap) intelState.realityGap = realityGap;

            // Hydrate left Command Rail Intelligence & Paper pulse
            if (darwin) {
                const f = darwin.funnel || {};
                setText('rail-dw-mode', str(darwin.enforcement_mode, 'ADVISORY'));
                setText('rail-dw-ring', `${str(f.execution_ring_count, '0')} / ${str(f.execution_ring_cap, '12')}`);
            }
            if (alpha) {
                setText('rail-al-elo', str(alpha.active_champion?.elo_rating, '1200.00'));
            }
            if (paperRep && paperRep.paper_report) {
                const pr = paperRep.paper_report;
                setText('rail-paper-eq', `$${str(pr.current_equity, '200.00')}`);
                setText('rail-paper-wr', `${str(pr.win_rate_pct, '0')}% · ${str(pr.profit_factor, '0')}x`);
            }

            updateTelemetryHubBridgePill();

            const viewEl = document.getElementById('view-intelligence');
            if (viewEl && viewEl.style.display !== 'none') {
                renderDarwinSection();
                renderAlphaSection();
                if (includeHeavy) {
                    renderFoundationSection();
                    renderRealityGapSection();
                }
            }
        } catch (_) {
            // resilient polling
        }
    }

    // ------------------------------------------------------------------------
    // 6. INTERACTIVE CONTROLS
    // ------------------------------------------------------------------------
    function wireControls() {
        document.getElementById('intel-btn-darwin-mode')?.addEventListener('click', async () => {
            try {
                const cur = intelState.darwin?.enforcement_mode || 'ADVISORY';
                const next = cur === 'ENFORCE' ? 'ADVISORY' : 'ENFORCE';
                const res = await fetch('/api/darwin/control/mode', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ mode: next }),
                });
                const d = await res.json();
                notify(`Darwin mode -> ${d.enforcement_mode || next}`, 'success');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(`Darwin mode toggle failed: ${err.message}`, 'error');
            }
        });

        document.getElementById('intel-btn-darwin-advance')?.addEventListener('click', async () => {
            try {
                const res = await fetch('/api/darwin/control/advance', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                });
                const d = await res.json();
                notify(d.message || 'Darwin Ring rebalanced.', 'success');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(`Darwin rebalance failed: ${err.message}`, 'error');
            }
        });

        document.getElementById('intel-btn-alpha-train')?.addEventListener('click', async () => {
            try {
                const res = await fetch('/api/alpha/control/train', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                });
                const d = await res.json();
                if (!res.ok) throw new Error(d.error || 'Train failed');
                notify(d.status || 'ALPHA self-play cycle completed.', 'success');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(`ALPHA cycle error: ${err.message}`, 'error');
            }
        });

        document.getElementById('intel-btn-alpha-pause')?.addEventListener('click', async () => {
            try {
                const paused = !(intelState.alpha && intelState.alpha.training_paused);
                const res = await fetch('/api/alpha/control/pause', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ paused }),
                });
                const d = await res.json();
                notify(d.status || `ALPHA training ${paused ? 'PAUSED' : 'RESUMED'}.`, 'info');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(`ALPHA pause toggle failed: ${err.message}`, 'error');
            }
        });

        document.getElementById('intel-btn-alpha-quarantine')?.addEventListener('click', async () => {
            const ok = global.KronosUI && global.KronosUI.showAppConfirm
                ? await global.KronosUI.showAppConfirm({
                    title: 'Quarantine Active ALPHA Generation?',
                    message: 'This marks the current ALPHA champion generation as quarantined and promotes the best safe predecessor.',
                    confirmText: 'Quarantine Gen',
                    danger: true,
                })
                : true;
            if (!ok) return;
            try {
                const res = await fetch('/api/alpha/control/quarantine', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                });
                const d = await res.json();
                if (!res.ok) throw new Error(d.error || 'Quarantine failed');
                notify(d.status || 'Generation quarantined.', 'info');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(err.message, 'error');
            }
        });

        document.getElementById('intel-btn-alpha-rollback')?.addEventListener('click', async () => {
            const ok = global.KronosUI && global.KronosUI.showAppConfirm
                ? await global.KronosUI.showAppConfirm({
                    title: 'Rollback ALPHA Champion?',
                    message: 'Reverts the active ALPHA policy+value weights to the previous verified generation.',
                    confirmText: 'Rollback',
                    danger: true,
                })
                : true;
            if (!ok) return;
            try {
                const res = await fetch('/api/alpha/control/rollback', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: '{}',
                });
                const d = await res.json();
                if (!res.ok) throw new Error(d.error || 'Rollback failed');
                notify(d.status || 'ALPHA generation rolled back.', 'info');
                await refreshIntelligenceData(false);
            } catch (err) {
                notify(err.message, 'error');
            }
        });

        document.getElementById('intel-ask-form')?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const input = document.getElementById('intel-ask-input');
            const prov = document.getElementById('intel-ask-provider')?.value || 'OLLAMA';
            const statusEl = document.getElementById('intel-ask-status');
            const q = input ? input.value.trim() : '';
            if (!q) return;
            input.value = '';
            if (statusEl) statusEl.textContent = `Querying ALPHA (${prov})...`;
            try {
                const res = await fetch('/api/alpha/ask', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ question: q, provider: prov }),
                });
                const d = await res.json();
                if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
                if (d.message) {
                    if (statusEl) statusEl.textContent = `Answered via ${d.message.provider_used || prov}`;
                } else if (d.answer) {
                    intelState.localMessages.push({
                        severity: 'info',
                        category: 'ASK_ALPHA',
                        provider_used: prov,
                        timestamp_utc: new Date().toISOString(),
                        title: `Q: ${q}`,
                        body: d.answer,
                    });
                    if (statusEl) statusEl.textContent = 'ALPHA fleet ledger analysis received.';
                }
                await refreshIntelligenceData(false);
            } catch (err) {
                if (statusEl) statusEl.textContent = `Ask error: ${err.message}`;
            }
        });

        document.getElementById('intel-rg-scenario')?.addEventListener('change', (e) => {
            intelState.rgScenario = e.target.value;
            refreshIntelligenceData(true);
        });

        document.getElementById('intel-rg-cohort')?.addEventListener('change', (e) => {
            intelState.rgCohort = e.target.value;
            renderRealityGapSection();
        });
    }

    function init() {
        initRailSplitter();
        bindRegimeCanvasInteractions();
        wireControls();
        refreshIntelligenceData(true);

        window.addEventListener('resize', () => {
            const viewEl = document.getElementById('view-intelligence');
            if (viewEl && viewEl.style.display !== 'none') {
                drawDarwinRegimeCanvas();
                drawAlphaEloCanvas();
            }
        });

        if (global.KronosUI && typeof global.KronosUI.registerPollTask === 'function') {
            global.KronosUI.registerPollTask('intelligence-hub-pulse', () => refreshIntelligenceData(false), 6000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    global.loadIntelligenceHub = () => refreshIntelligenceData(true);
})(window);
