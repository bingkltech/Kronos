/* ============================================================================
 * KRONOS 8-BOT LIVE SIGNAL & RISK EXPOSURE DESK (#view-signal-desk)
 * + SYMMETRICAL RESIZABLE RIGHT-SIDE LIVE SIGNAL RAIL (#kronos-signal-rail)
 *
 * ZERO FLOAT FINANCIAL MATH: Uses exact BigInt (1e8) fixed-point arithmetic
 * for all notional, skew, and unrealized PnL aggregations while preserving
 * exact backend strings on every price, SL, TP, and PnL cell.
 * ============================================================================ */
(function (global) {
    'use strict';

    const LAYOUT_STORAGE_KEY = 'kronos_workspace_layout_v1';
    const SCALE = 100000000n;
    const esc = (v) => (global.KronosUI ? global.KronosUI.escapeHtml(v) : String(v ?? ''));
    const notify = (msg, type) => {
        if (global.KronosUI && typeof global.KronosUI.notifyUser === 'function') {
            global.KronosUI.notifyUser(msg, type || 'info');
        } else if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(msg, type || 'info');
        }
    };

    const sdState = {
        railFilter: 'ALL',
        deskSeverityFilter: 'ALL',
        events: [],
        wsEvents: [],
        brackets: [],
        slotCards: [],
        loading: false,
        lastSyncUtc: '--',
    };

    // Exact decimal string -> BigInt (1e8 scale)
    function toScaled8(raw) {
        if (raw === null || raw === undefined || raw === '') return 0n;
        let s = String(raw).trim().replace(/[$,\s]/g, '');
        if (!s || s === '--' || s === 'NaN') return 0n;
        let neg = false;
        if (s.startsWith('-')) {
            neg = true;
            s = s.slice(1);
        } else if (s.startsWith('+')) {
            s = s.slice(1);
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
        const cents = (abs + 500000n) / 1000000n;
        const dollars = cents / 100n;
        const rem = (cents % 100n).toString().padStart(2, '0');
        const intFormatted = dollars.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        const prefix = neg ? '-' : showSign && cents > 0n ? '+' : '';
        return `${prefix}$${intFormatted}.${rem}`;
    }

    function strVal(v, fb = '--') {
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

    function saveLayoutMut(fn) {
        try {
            const st = loadLayout();
            fn(st);
            localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(st));
        } catch (_) {}
    }

    // ------------------------------------------------------------------------
    // 1. SYMMETRICAL RIGHT-SIDE RESIZABLE & COLLAPSIBLE SIGNAL RAIL
    // ------------------------------------------------------------------------
    global.toggleSignalRail = function (forceCollapse) {
        const rail = document.getElementById('kronos-signal-rail');
        if (!rail) return;
        const collapsed = typeof forceCollapse === 'boolean'
            ? forceCollapse
            : !rail.classList.contains('is-collapsed');
        rail.classList.toggle('is-collapsed', collapsed);
        saveLayoutMut((st) => { st.signalRailCollapsed = collapsed; });
        const btn = document.getElementById('topbar-signal-rail-btn');
        if (btn) btn.classList.toggle('is-active', !collapsed);
        setTimeout(() => global.dispatchEvent(new Event('resize')), 60);
    };

    global.resetSignalRail = function () {
        const rail = document.getElementById('kronos-signal-rail');
        document.documentElement.style.setProperty('--kronos-signal-rail-width', '310px');
        if (rail) rail.classList.add('is-collapsed');
        saveLayoutMut((st) => {
            delete st.signalRailWidth;
            st.signalRailCollapsed = true;
        });
        const btn = document.getElementById('topbar-signal-rail-btn');
        if (btn) btn.classList.remove('is-active');
    };

    function initSignalRailAndSplitter() {
        const rail = document.getElementById('kronos-signal-rail');
        const splitter = document.getElementById('kronos-signal-splitter');
        if (!rail || !splitter) return;

        const saved = loadLayout();
        if (typeof saved.signalRailWidth === 'number' && saved.signalRailWidth >= 240 && saved.signalRailWidth <= 520) {
            document.documentElement.style.setProperty('--kronos-signal-rail-width', `${saved.signalRailWidth}px`);
        }
        const startCollapsed = saved.signalRailCollapsed !== false; // default compact collapsed until opened
        rail.classList.toggle('is-collapsed', startCollapsed);
        const btn = document.getElementById('topbar-signal-rail-btn');
        if (btn) btn.classList.toggle('is-active', !startCollapsed);

        let dragging = false;
        let currentW = saved.signalRailWidth || 310;

        splitter.addEventListener('mousedown', (e) => {
            if (e.button !== 0 || rail.classList.contains('is-collapsed')) return;
            dragging = true;
            splitter.classList.add('is-dragging');
            document.body.classList.add('is-panning');
            rail.style.transition = 'none';
            e.preventDefault();
        });

        splitter.addEventListener('dblclick', () => {
            currentW = 310;
            document.documentElement.style.setProperty('--kronos-signal-rail-width', '310px');
            saveLayoutMut((st) => { st.signalRailWidth = 310; });
            setTimeout(() => global.dispatchEvent(new Event('resize')), 40);
            notify('Signal rail width reset to 310px.', 'info');
        });

        global.addEventListener('mousemove', (e) => {
            if (!dragging) return;
            const rect = rail.getBoundingClientRect();
            const w = Math.max(240, Math.min(520, Math.round(rect.right - e.clientX)));
            currentW = w;
            document.documentElement.style.setProperty('--kronos-signal-rail-width', `${w}px`);
        });

        global.addEventListener('mouseup', () => {
            if (!dragging) return;
            dragging = false;
            splitter.classList.remove('is-dragging');
            document.body.classList.remove('is-panning');
            rail.style.transition = '';
            saveLayoutMut((st) => { st.signalRailWidth = currentW; });
            setTimeout(() => global.dispatchEvent(new Event('resize')), 40);
        });

        document.querySelectorAll('[data-ksr-filter]').forEach((chip) => {
            chip.addEventListener('click', () => {
                sdState.railFilter = chip.getAttribute('data-ksr-filter') || 'ALL';
                document.querySelectorAll('[data-ksr-filter]').forEach((c) => c.classList.toggle('active', c === chip));
                renderSignalRailFeed();
            });
        });
    }

    // ------------------------------------------------------------------------
    // 2. TELEMETRY AGGREGATION ACROSS ALL 8 BOTS
    // ------------------------------------------------------------------------
    function classifySeverity(tag, text) {
        const up = `${tag} ${text}`.toUpperCase();
        if (up.includes('FILL') || up.includes('CAPTURED') || up.includes('DISPATCH') || up.includes('APPROVED') || up.includes('CLEAN')) return 'FILL';
        if (up.includes('VETO') || up.includes('REJECT') || up.includes('HALT') || up.includes('ERROR') || up.includes('QUARANTIN') || up.includes('BLEED')) return 'VETO';
        if (up.includes('WARN') || up.includes('COOLDOWN') || up.includes('PAUSE') || up.includes('DRIFT') || up.includes('TIMEOUT')) return 'WARN';
        return 'ALPHA';
    }

    async function fetchAllTelemetry() {
        const endpoints = [
            ['paper', '/api/bot/status'],
            ['live', '/api/live/status'],
            ['scalper', '/api/scalper/status'],
            ['scalperCfg', '/api/lightning/config'],
            ['tiger', '/api/tiger/status'],
            ['neon', '/api/neon/overview'],
            ['neonDyn', '/api/neon/dynamic-state'],
            ['bot5', '/api/bot5/state'],
            ['bot6', '/api/bot6/state'],
            ['hvn', '/api/hvn-absorption/status'],
            ['kronos', '/api/kronos-bot/state'],
            ['alpha', '/api/alpha/state'],
            ['darwin', '/api/darwin/state'],
            ['recycler', '/api/recycler/status'],
        ];

        const res = {};
        await Promise.all(
            endpoints.map(async ([k, url]) => {
                try {
                    const r = await axios.get(url, { timeout: 8000 });
                    res[k] = r.data || {};
                } catch (_) {
                    res[k] = {};
                }
            })
        );
        return res;
    }

    function normalizeTelemetry(res) {
        const events = [...sdState.wsEvents];
        const brackets = [];

        const pushEvent = (botId, kind, symbol, msg, ts, rawObj) => {
            const sev = classifySeverity(kind, msg);
            events.push({
                id: `${botId}-${ts || ''}-${events.length}`,
                botId,
                kind: strVal(kind, 'TELEMETRY'),
                severity: sev,
                symbol: strVal(symbol, 'FLEET'),
                message: strVal(msg, ''),
                timestamp: strVal(ts, new Date().toISOString()),
                raw: rawObj || {},
            });
        };

        // BOT-05 NEON-5 audit + open positions
        const b5 = (res.bot5 && res.bot5.state) || {};
        (b5.audit_log || []).slice(0, 20).forEach((a) => {
            pushEvent('NEON_5', a.type || a.action || 'BOT5', a.symbol || 'BTCUSDT', a.message || a.detail || JSON.stringify(a), a.timestamp_utc || a.timestamp, a);
        });
        (b5.active_positions || []).forEach((p) => {
            brackets.push({
                botId: 'NEON_5',
                posId: p.position_id || p.symbol,
                symbol: p.symbol,
                side: strVal(p.direction || p.side, 'LONG'),
                status: strVal(p.ratchet_stage || p.state, 'ACTIVE'),
                entry: strVal(p.entry_price),
                sl: strVal(p.stop_loss),
                tp: strVal(p.take_profit),
                notional: strVal(p.notional_usd || p.margin_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'bot5',
                raw: p,
            });
        });

        // BOT-06 NEON-6 audit + open/resting positions
        const b6 = (res.bot6 && res.bot6.state) || {};
        (b6.audit_log || []).slice(0, 20).forEach((a) => {
            pushEvent('NEON_6', a.type || a.action || 'BOT6', a.symbol || 'LINKUSDT', a.message || a.detail || JSON.stringify(a), a.timestamp_utc || a.timestamp, a);
        });
        (b6.active_positions || []).forEach((p) => {
            brackets.push({
                botId: 'NEON_6',
                posId: p.position_id || p.symbol,
                symbol: p.symbol,
                side: strVal(p.direction || p.side, 'LONG'),
                status: strVal(p.queue_status || p.state, 'GTX_RESTING'),
                entry: strVal(p.limit_price || p.entry_price),
                sl: strVal(p.stop_loss),
                tp: strVal(p.take_profit),
                notional: strVal(p.notional_usd || p.margin_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'bot6',
                raw: p,
            });
        });

        // BOT-08 KRONOS-AI audit + active positions
        const kr = (res.kronos && res.kronos.state) || {};
        (kr.audit_log || []).slice(0, 20).forEach((a) => {
            pushEvent('KRONOS_AI', a.type || a.event || 'NEURAL', a.symbol || 'BTCUSDT', a.message || a.detail || JSON.stringify(a), a.timestamp_utc || a.timestamp, a);
        });
        const krPos = Array.isArray(kr.active_positions) ? kr.active_positions : Object.values(kr.active_positions || {});
        krPos.forEach((p) => {
            brackets.push({
                botId: 'KRONOS_AI',
                posId: p.position_id || p.symbol,
                symbol: p.symbol,
                side: strVal(p.side || p.direction, 'BUY'),
                status: strVal(p.state, 'NEURAL_CONE'),
                entry: strVal(p.entry_price),
                sl: strVal(p.stop_loss),
                tp: strVal(p.take_profit),
                notional: strVal(p.notional_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'kronos',
                raw: p,
            });
        });

        // Paper BOT-01 active positions & last cycle
        const pp = res.paper || {};
        (pp.active_positions || []).forEach((p) => {
            brackets.push({
                botId: p.bot_id || (p.position_id && String(p.position_id).startsWith('NEON') ? 'NEON' : 'MACRO'),
                posId: p.position_id || p.symbol,
                symbol: p.symbol,
                side: strVal(p.side, 'BUY'),
                status: strVal(p.state, 'PAPER_OPEN'),
                entry: strVal(p.entry_price),
                sl: strVal(p.stop_loss),
                tp: strVal(p.take_profit),
                notional: strVal(p.notional_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'paper',
                raw: p,
            });
        });
        if (pp.last_cycle && pp.last_cycle.timestamp) {
            pushEvent('MACRO', 'PAPER_CYCLE', 'UNIVERSE', `Regime ${pp.last_cycle.macro_regime || '--'} · Eval ${pp.last_cycle.evaluated_count ?? 0} · Dispatched ${pp.last_cycle.dispatched_count ?? 0}`, pp.last_cycle.timestamp, pp.last_cycle);
        }

        // Live Binance positions & cycle
        const lv = res.live || {};
        const lvAcct = lv.live_account || {};
        (lvAcct.positions || []).forEach((p) => {
            brackets.push({
                botId: p.bot_id || 'MACRO',
                posId: p.symbol,
                symbol: p.symbol,
                side: strVal(p.side, 'BUY'),
                status: 'LIVE_ISOLATED',
                entry: strVal(p.entry_price),
                sl: strVal(p.stop_loss, '--'),
                tp: strVal(p.take_profit, '--'),
                notional: strVal(p.notional_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'live',
                raw: p,
            });
        });
        if (lv.last_cycle && (lv.last_cycle.error || lv.last_cycle.message)) {
            pushEvent('MACRO', lv.last_cycle.error ? 'LIVE_GATE' : 'LIVE_CYCLE', 'BINANCE', lv.last_cycle.error || lv.last_cycle.message, lv.last_cycle.timestamp, lv.last_cycle);
        }

        // Scalper BOT-02 active slot + recent audit
        const sc = res.scalper || {};
        if (sc.active_scalp && sc.active_scalp.symbol) {
            const p = sc.active_scalp;
            brackets.push({
                botId: 'LIGHTNING',
                posId: p.trade_id || p.symbol,
                symbol: p.symbol,
                side: strVal(p.direction || p.side, 'BUY'),
                status: 'SCALP_ACTIVE',
                entry: strVal(p.entry_price),
                sl: strVal(p.stop_loss),
                tp: strVal(p.take_profit),
                notional: strVal(p.notional_usd, '0'),
                upnl: strVal(p.unrealized_pnl_usd, '0'),
                closeType: 'scalper',
                raw: p,
            });
        }
        if (sc.latest_audit && sc.latest_audit.dominant_root_cause) {
            pushEvent('LIGHTNING', sc.latest_audit.dominant_root_cause, 'SCALPER', `${sc.latest_audit.recommended_remedy || 'Friction audit active'} (WR ${sc.latest_audit.win_rate_pct ?? 0}%)`, new Date().toISOString(), sc.latest_audit);
        }

        // ALPHA Brain messages & Darwin Stream Guard
        const al = res.alpha || {};
        (al.messages || []).forEach((m) => {
            pushEvent('ALPHA_BRAIN', m.category || 'ALPHA', 'FLEET', `${m.title || ''}: ${m.body || ''}`.trim(), m.timestamp_utc, m);
        });
        const dw = res.darwin || {};
        const sg = (dw.funnel && dw.funnel.stream_guard) || {};
        if (dw.enforcement_mode) {
            pushEvent('ALPHA_BRAIN', `DARWIN_${dw.enforcement_mode}`, 'RING-12', `BTC 1m Tide ${dw.btc_tide_1m_pct || '0'}% · R_drag ${sg.r_drag ?? 0} · Swaps ${sg.swaps_last_10m ?? 0}/${sg.max_swaps_allowed ?? 4}`, new Date().toISOString(), dw);
        }

        // NEON Dynamic Bleed Alert
        const nd = (res.neonDyn && res.neonDyn.dynamic_state) || {};
        if (nd.bleed_alert && nd.bleed_alert.triggered) {
            pushEvent('NEON', 'BLEED_GUARD', 'NEON', nd.bleed_alert.summary || 'Bleed guard active', new Date().toISOString(), nd.bleed_alert);
        }

        // Recycler & Tiger Autopsies
        const rec = res.recycler || {};
        (rec.recent_autopsies || []).slice(0, 10).forEach((au) => {
            pushEvent('CAPITAL_RECYCLER', 'AUTOPSY', au.symbol || 'FLEET', au.reason || JSON.stringify(au), au.timestamp_utc, au);
        });

        // Sort newest first
        events.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));

        // Build 8-bot slot capacity matrix
        const b5Cfg = b5.config || {};
        const b6Cfg = b6.config || {};
        const neonCfg = (res.neon && res.neon.strategy && res.neon.strategy.config) || {};
        const scGrd = (res.scalperCfg && res.scalperCfg.config && res.scalperCfg.config.guardrails) || {};
        const tgCfg = (res.tiger && res.tiger.config && res.tiger.config.brackets) || {};
        const quota = lv.trade_quota || {};

        const countFor = (id) => brackets.filter((b) => b.botId === id).length;
        const slotCards = [
            { botId: 'MACRO', name: 'BOT-01 MACRO', view: 'bot', used: countFor('MACRO'), max: Number((quota.allocation && quota.allocation.macro) || 6), active: Boolean((pp.autopilot && pp.autopilot.enabled) || (lv.autopilot && lv.autopilot.enabled)), mode: (lv.autopilot && lv.autopilot.enabled) ? 'LIVE' : 'PAPER' },
            { botId: 'LIGHTNING', name: 'BOT-02 LIGHTNING', view: 'scalper', used: countFor('LIGHTNING'), max: Number(scGrd.max_concurrent_scalps || 3), active: Boolean(res.scalperCfg && res.scalperCfg.config && res.scalperCfg.config.enabled), mode: strVal(res.scalperCfg?.config?.execution_mode, 'SHADOW') },
            { botId: 'STALKING_TIGER', name: 'BOT-03 TIGER', view: 'tiger', used: countFor('STALKING_TIGER'), max: Number(tgCfg.max_concurrent_positions || 5), active: true, mode: strVal(res.tiger?.state?.status, 'STALKING') },
            { botId: 'NEON', name: 'BOT-04 NEON', view: 'neon', used: countFor('NEON'), max: Number(neonCfg.max_concurrent_positions || 4), active: Boolean(neonCfg.enabled), mode: strVal(neonCfg.execution_mode, 'MAKER_FIRST') },
            { botId: 'NEON_5', name: 'BOT-05 NEON-5', view: 'bot5', used: countFor('NEON_5'), max: Number(b5Cfg.max_concurrent_positions || 2), active: Boolean(b5Cfg.enabled), mode: '1H_CONFIRMED' },
            { botId: 'NEON_6', name: 'BOT-06 NEON-6', view: 'bot6', used: countFor('NEON_6'), max: Number(b6Cfg.max_concurrent_positions || 2), active: Boolean(b6Cfg.enabled), mode: 'GTX_MAKER' },
            { botId: 'HVN_ABSORPTION', name: 'BOT-07 HVN-ABS', view: 'fleet-matrix', used: res.hvn?.telemetry?.in_position ? 1 : 0, max: 1, active: Boolean(res.hvn?.telemetry?.enabled), mode: strVal(res.hvn?.telemetry?.state, 'STANDBY') },
            { botId: 'KRONOS_AI', name: 'BOT-08 KRONOS-AI', view: 'forecaster', used: countFor('KRONOS_AI'), max: Number((kr.config && kr.config.max_concurrent_positions) || 2), active: Boolean(kr.auto_trade), mode: strVal(kr.config?.model_mode, 'two_stage') },
        ];

        sdState.events = events;
        sdState.brackets = brackets;
        sdState.slotCards = slotCards;
        sdState.lastSyncUtc = new Date().toISOString().slice(11, 19) + 'Z';
    }

    // ------------------------------------------------------------------------
    // 3. RENDERERS (RIGHT SIGNAL RAIL + #view-signal-desk)
    // ------------------------------------------------------------------------
    function renderSignalRailFeed() {
        const host = document.getElementById('ksr-feed-host');
        const badge = document.getElementById('ksr-collapsed-count');
        const vetoCount = sdState.events.filter((e) => e.severity === 'VETO' || e.severity === 'WARN').length;
        if (badge) badge.textContent = String(vetoCount || sdState.events.length);

        if (!host) return;
        const list = sdState.railFilter === 'ALL'
            ? sdState.events
            : sdState.events.filter((e) => e.severity === sdState.railFilter);

        if (!list.length) {
            host.innerHTML = '<div class="empty-cell" style="padding:18px;text-align:center;">No signals match filter.</div>';
            return;
        }

        host.innerHTML = list.slice(0, 45).map((ev, idx) => {
            const sevClass = `sev-${ev.severity.toLowerCase()}`;
            const timeShort = String(ev.timestamp || '').slice(11, 19) || '--:--:--';
            return `
                <div class="ksr-event-card ${sevClass}" data-ksr-idx="${idx}">
                    <div class="ksr-event-top">
                        <span class="ksr-event-bot">${esc(ev.botId)} · ${esc(ev.symbol)}</span>
                        <span class="ksr-event-time">${esc(timeShort)}</span>
                    </div>
                    <div class="ksr-event-msg">${esc(ev.message)}</div>
                </div>
            `;
        }).join('');

        host.querySelectorAll('[data-ksr-idx]').forEach((card) => {
            card.addEventListener('click', () => {
                const ev = list[Number(card.getAttribute('data-ksr-idx'))];
                if (ev && typeof global.openKronosInspector === 'function') {
                    global.openKronosInspector({
                        eyebrow: `${ev.botId} · ${ev.severity}`,
                        title: `${ev.symbol} · ${ev.kind}`,
                        fields: [
                            { label: 'Bot', value: ev.botId },
                            { label: 'Symbol', value: ev.symbol },
                            { label: 'Severity', value: ev.severity },
                            { label: 'Timestamp', value: ev.timestamp },
                            { label: 'Message', value: ev.message },
                        ],
                        raw: ev.raw,
                        actions: [
                            {
                                label: 'Configure Bot',
                                className: 'btn-primary btn-sm',
                                onClick: () => {
                                    if (typeof global.switchAppView === 'function') global.switchAppView('bot-settings');
                                    if (typeof global.loadUniversalBotSettings === 'function') global.loadUniversalBotSettings(ev.botId);
                                },
                            },
                        ],
                    });
                }
            });
        });
    }

    function renderSignalDeskView() {
        const set = (id, v) => {
            const el = document.getElementById(id);
            if (el) el.textContent = v;
        };

        let grossNotional = 0n;
        let longNotional = 0n;
        let shortNotional = 0n;
        let totalUpnl = 0n;

        sdState.brackets.forEach((b) => {
            const not = toScaled8(b.notional);
            const absNot = not < 0n ? -not : not;
            grossNotional += absNot;
            const sideUp = String(b.side || '').toUpperCase();
            if (sideUp === 'BUY' || sideUp === 'LONG') longNotional += absNot;
            else shortNotional += absNot;
            totalUpnl += toScaled8(b.upnl);
        });

        const alertCount = sdState.events.filter((e) => e.severity === 'VETO' || e.severity === 'WARN').length;
        set('sd-kpi-contracts', `${sdState.brackets.length} Active`);
        set('sd-kpi-notional', fmtScaledUsd(grossNotional, false));
        set('sd-kpi-upnl', fmtScaledUsd(totalUpnl, true));
        set('sd-kpi-events', `${sdState.events.length} (${alertCount} Alerts)`);
        set('sd-sync-chip', `Synced · ${sdState.lastSyncUtc}`);

        const longPct = grossNotional > 0n ? Number((longNotional * 1000n) / grossNotional) / 10 : 50;
        const shortPct = grossNotional > 0n ? Math.max(0, 100 - longPct) : 50;
        set('sd-kpi-skew', `${longPct.toFixed(1)}% L / ${shortPct.toFixed(1)}% S`);
        set('sd-skew-long-lbl', `LONG: ${fmtScaledUsd(longNotional, false)} (${longPct.toFixed(1)}%)`);
        set('sd-skew-short-lbl', `SHORT: ${fmtScaledUsd(shortNotional, false)} (${shortPct.toFixed(1)}%)`);
        const longBar = document.getElementById('sd-skew-long-bar');
        const shortBar = document.getElementById('sd-skew-short-bar');
        if (longBar) longBar.style.width = `${longPct}%`;
        if (shortBar) shortBar.style.width = `${shortPct}%`;

        // Render unified brackets table
        const brkTbody = document.getElementById('sd-brackets-tbody');
        if (brkTbody) {
            if (!sdState.brackets.length) {
                brkTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No open positions or resting GTX limits across any of the 8 bots.</td></tr>';
            } else {
                brkTbody.innerHTML = sdState.brackets.map((b, idx) => {
                    const badge = global.KronosUI?.renderBotTagBadge ? global.KronosUI.renderBotTagBadge({ bot_id: b.botId }, b.symbol) : esc(b.botId);
                    const sideUp = String(b.side || '').toUpperCase();
                    const isLong = sideUp === 'BUY' || sideUp === 'LONG';
                    const upnlBi = toScaled8(b.upnl);
                    return `
                        <tr>
                            <td>${badge}</td>
                            <td><strong style="color:var(--accent-cyan);">${esc(b.symbol)}</strong></td>
                            <td><span class="badge-regime ${isLong ? 'regime-bull' : 'regime-bear'}">${esc(sideUp)}</span></td>
                            <td style="font-family:var(--font-mono);font-size:11px;">${esc(b.status)}</td>
                            <td style="font-family:var(--font-mono);">${esc(b.entry)}</td>
                            <td style="font-family:var(--font-mono);color:#f87171;">${esc(b.sl)}</td>
                            <td style="font-family:var(--font-mono);color:#34d399;">${esc(b.tp)}</td>
                            <td style="font-family:var(--font-mono);color:${upnlBi >= 0n ? '#3fb950' : '#f85149'};font-weight:700;">${esc(fmtScaledUsd(upnlBi, true))}</td>
                            <td><button type="button" class="btn-danger btn-sm" data-sd-close="${idx}">Close</button></td>
                        </tr>
                    `;
                }).join('');

                brkTbody.querySelectorAll('[data-sd-close]').forEach((btn) => {
                    btn.addEventListener('click', async (e) => {
                        e.stopPropagation();
                        const b = sdState.brackets[Number(btn.getAttribute('data-sd-close'))];
                        if (!b) return;
                        try {
                            if (b.closeType === 'bot5') await axios.post('/api/bot5/close', { position_id: b.posId });
                            else if (b.closeType === 'bot6') await axios.post('/api/bot6/close', { position_id: b.posId });
                            else if (b.closeType === 'paper') await axios.post('/api/bot/close-position', { position_id: b.posId });
                            else if (b.closeType === 'kronos') await axios.post('/api/kronos-bot/control', { action: 'flatten' });
                            else if (b.closeType === 'live') await axios.post('/api/live/flatten', { symbol: b.symbol });
                            else if (b.closeType === 'scalper') await axios.post('/api/scalper/reset-slot');
                            notify(`Closed ${b.botId} ${b.symbol}`, 'success');
                            refreshSignalDesk(true);
                        } catch (err) {
                            notify(`Close failed: ${err.message}`, 'error');
                        }
                    });
                });
            }
        }

        // Render unified audit events table
        const evTbody = document.getElementById('sd-events-tbody');
        if (evTbody) {
            const list = sdState.deskSeverityFilter === 'ALL'
                ? sdState.events
                : sdState.events.filter((e) => e.severity === sdState.deskSeverityFilter);
            if (!list.length) {
                evTbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No audit events match filter.</td></tr>';
            } else {
                evTbody.innerHTML = list.slice(0, 100).map((ev) => {
                    const badge = global.KronosUI?.renderBotTagBadge ? global.KronosUI.renderBotTagBadge({ bot_id: ev.botId }, ev.symbol) : esc(ev.botId);
                    const sevCol = ev.severity === 'FILL' ? '#22c55e' : ev.severity === 'VETO' ? '#f87171' : ev.severity === 'WARN' ? '#f59e0b' : '#38bdf8';
                    return `
                        <tr>
                            <td style="font-family:var(--font-mono);font-size:11px;white-space:nowrap;">${esc(String(ev.timestamp || '').replace('T', ' ').slice(0, 19))}</td>
                            <td>${badge}</td>
                            <td><span class="badge-regime" style="color:${sevCol};border-color:${sevCol};font-size:10px;">${esc(ev.severity)}</span></td>
                            <td style="font-family:var(--font-mono);font-weight:700;">${esc(ev.symbol)}</td>
                            <td style="font-size:11.5px;">${esc(ev.message)}</td>
                        </tr>
                    `;
                }).join('');
            }
        }

        // Render 8-bot slot capacity matrix
        const slotsGrid = document.getElementById('sd-slots-grid');
        if (slotsGrid) {
            slotsGrid.innerHTML = sdState.slotCards.map((c) => {
                const pct = c.max > 0 ? Math.min(100, Math.round((c.used / c.max) * 100)) : 0;
                return `
                    <div class="sd-slot-card">
                        <div class="sd-slot-top">
                            <strong style="font-size:12px;">${esc(c.name)}</strong>
                            <span class="badge-regime ${c.active ? 'regime-bull' : 'regime-chop'}" style="font-size:9.5px;">${c.active ? 'ACTIVE' : 'PAUSED'}</span>
                        </div>
                        <div class="sd-slot-bar"><div class="sd-slot-fill" style="width:${pct}%;"></div></div>
                        <div class="sd-slot-foot">
                            <span>Slots: ${c.used}/${c.max} · ${esc(c.mode)}</span>
                            <div style="display:flex;gap:4px;">
                                <button type="button" class="rail-mini-btn" onclick="switchAppView('${esc(c.view)}')">Cockpit</button>
                                <button type="button" class="rail-mini-btn" onclick="switchAppView('bot-settings'); window.loadUniversalBotSettings && window.loadUniversalBotSettings('${esc(c.botId)}')">Cfg</button>
                            </div>
                        </div>
                    </div>
                `;
            }).join('');
        }
    }

    async function refreshSignalDesk(force) {
        if (sdState.loading && !force) return;
        sdState.loading = true;
        try {
            const res = await fetchAllTelemetry();
            normalizeTelemetry(res);
            renderSignalRailFeed();
            const deskEl = document.getElementById('view-signal-desk');
            if (deskEl && deskEl.style.display !== 'none') {
                renderSignalDeskView();
            }
        } finally {
            sdState.loading = false;
        }
    }

    global.loadSignalDesk = function () {
        refreshSignalDesk(true).then(() => renderSignalDeskView());
    };

    global.exportSignalDeskCsv = function () {
        const rows = [['Timestamp', 'Bot', 'Severity', 'Symbol', 'Kind', 'Message']];
        sdState.events.forEach((ev) => {
            rows.push([ev.timestamp, ev.botId, ev.severity, ev.symbol, ev.kind, ev.message]);
        });
        const csv = rows.map((r) => r.map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(',')).join('\n');
        const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `kronos_signal_audit_${Date.now()}.csv`;
        a.click();
        URL.revokeObjectURL(a.href);
        notify(`Exported ${sdState.events.length} unified audit events to CSV.`, 'success');
    };

    function bindWebSocketPassiveFeed() {
        try {
            const proto = global.location.protocol === 'https:' ? 'wss:' : 'ws:';
            const ws = new WebSocket(`${proto}//${global.location.host}/swarm`);
            ws.onmessage = (ev) => {
                try {
                    const data = JSON.parse(ev.data);
                    if (data && data.type && data.type !== 'heartbeat') {
                        sdState.wsEvents.unshift({
                            id: `ws-${Date.now()}`,
                            botId: data.payload?.botId || 'SWARM',
                            kind: data.type,
                            severity: classifySeverity(data.type, JSON.stringify(data.payload || {})),
                            symbol: data.payload?.symbol || 'SWARM',
                            message: data.payload?.label || JSON.stringify(data.payload || {}),
                            timestamp: new Date().toISOString(),
                            raw: data,
                        });
                        if (sdState.wsEvents.length > 30) sdState.wsEvents.length = 30;
                        renderSignalRailFeed();
                    }
                } catch (_) {}
            };
        } catch (_) {}
    }

    function boot() {
        initSignalRailAndSplitter();
        document.querySelectorAll('[data-sd-sev]').forEach((btn) => {
            btn.addEventListener('click', () => {
                sdState.deskSeverityFilter = btn.getAttribute('data-sd-sev') || 'ALL';
                document.querySelectorAll('[data-sd-sev]').forEach((b) => b.classList.toggle('is-active', b === btn));
                renderSignalDeskView();
            });
        });

        refreshSignalDesk(false);
        bindWebSocketPassiveFeed();
        if (global.KronosUI && global.KronosUI.registerPollTask) {
            global.KronosUI.registerPollTask('signal-desk-stream', () => refreshSignalDesk(false), 6000);
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})(window);
