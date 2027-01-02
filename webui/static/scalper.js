/**
 * ============================================================================
 * KRONOS SCALPING & HFT ARENA CONTROLLER (BOT-02 LIGHTNING & BOT-03 TIGER)
 * - Dual-Head HFT Workstation with localStorage subtab persistence
 * - Live wiring to /api/tiger/status, /api/tiger/radar, /api/recycler/status,
 *   /api/lightning/config, /api/lightning/radar, /api/scalper/status,
 *   /api/scalper/distilled-rules, /api/scalper/forensics, /api/scalper/sync-aws
 * - Live Bracket & Fee-Hurdle Simulators, Radar Filter Chips, D3 TCA Audit Chart
 * - Click-to-Inspect Quick-Inspect Drawer + KronosTableEngine refresh hooks
 * ============================================================================
 */

(function () {
    'use strict';

    const SUBTAB_STORAGE_KEY = 'kronos_scalper_subtab_v1';
    const esc = (v) => (window.KronosUI ? window.KronosUI.escapeHtml(v) : String(v ?? ''));

    let currentScalperSubTab = 'tiger';
    let tigerPreyFilter = 'ALL';
    let lightningRadarFilter = 'ALL';
    let latestTigerPrey = [];
    let latestTigerPending = [];
    let latestTigerTrades = [];
    let latestLightningRadar = [];
    let latestLightningForensics = [];
    let latestLightningDistilled = {};
    let latestTigerConfig = {};
    let latestLightningConfig = {};
    let _scalperTelemetryInFlight = false;

    try {
        const savedTab = localStorage.getItem(SUBTAB_STORAGE_KEY);
        if (savedTab === 'tiger' || savedTab === 'lightning') {
            currentScalperSubTab = savedTab;
        }
    } catch (_) {}

    function showScalperToast(msg, isSuccess = true) {
        if (window.KronosUI && typeof window.KronosUI.notifyUser === 'function') {
            window.KronosUI.notifyUser(msg, isSuccess ? 'success' : 'error');
            return;
        }
        if (typeof window.showKronosToast === 'function') {
            window.showKronosToast(msg, isSuccess ? 'success' : 'error');
            return;
        }
        if (typeof window.showStatus === 'function') {
            window.showStatus(isSuccess ? 'success' : 'error', msg);
        }
    }
    window.showScalperToast = showScalperToast;

    function setElText(id, val) {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    }

    function refreshTableEngine(tbodyId) {
        if (window.KronosTableEngine && typeof window.KronosTableEngine.refresh === 'function') {
            window.KronosTableEngine.refresh(tbodyId);
        }
    }

    function fmtDuration(sec) {
        const s = Math.max(0, Math.round(Number(sec || 0)));
        if (s < 60) return `${s}s`;
        const m = Math.floor(s / 60);
        const rem = s % 60;
        return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
    }

    function fmtPriceExact(val) {
        if (val === undefined || val === null || val === '') return '--';
        if (typeof val === 'string' && val.trim() !== '') return val.trim();
        if (window.KronosUI && typeof window.KronosUI.formatAssetPrice === 'function') {
            return window.KronosUI.formatAssetPrice(val);
        }
        return String(val);
    }

    // ------------------------------------------------------------------------
    // LIVE BRACKET & FEE-HURDLE SIMULATORS
    // ------------------------------------------------------------------------
    function updateTigerSimulator() {
        const volParity = Boolean(document.getElementById('check-tiger-vol-parity')?.checked ?? true);
        const riskUsd = parseFloat(document.getElementById('input-tiger-risk-usd')?.value || '0.60') || 0.60;
        const minNot = parseFloat(document.getElementById('input-tiger-min-notional')?.value || '20') || 20;
        const maxNot = parseFloat(document.getElementById('input-tiger-max-notional')?.value || '100') || 100;
        const slowTpPct = parseFloat(document.getElementById('input-tiger-slow-tp')?.value || '1.20') || 1.20;
        const slowSlPct = parseFloat(document.getElementById('input-tiger-slow-sl')?.value || '0.70') || 0.70;
        const fastTpPct = parseFloat(document.getElementById('input-tiger-fast-tp')?.value || '1.20') || 1.20;
        const fastSlPct = parseFloat(document.getElementById('input-tiger-fast-sl')?.value || '1.10') || 1.10;

        const calcNotional = (slPct) => {
            if (!volParity) return minNot;
            const raw = slPct > 0 ? (riskUsd / (slPct / 100)) : minNot;
            return Math.max(minNot, Math.min(maxNot, raw));
        };

        const slowNot = calcNotional(slowSlPct);
        const fastNot = calcNotional(fastSlPct);

        // VIP0 Maker RT = 0.04% (4 bps), Taker RT = 0.10% (10 bps)
        const makerFeePct = 0.04;
        const takerFeePct = 0.10;
        const slowNetRr = slowSlPct > 0 ? Math.max(0, (slowTpPct - makerFeePct) / (slowSlPct + makerFeePct)) : 0;
        const fastNetRr = fastSlPct > 0 ? Math.max(0, (fastTpPct - makerFeePct) / (fastSlPct + makerFeePct)) : 0;
        const slowBeWr = slowNetRr > 0 ? (1 / (1 + slowNetRr)) * 100 : 100;

        const makerFeeUsd = slowNot * (makerFeePct / 100);
        const takerFeeUsd = slowNot * (takerFeePct / 100);

        setElText('tiger-sim-slow-notional', `$${slowNot.toFixed(2)}`);
        setElText('tiger-sim-slow-rr', `TP +${slowTpPct.toFixed(2)}% / SL -${slowSlPct.toFixed(2)}% · Net ${slowNetRr.toFixed(2)}:1`);
        setElText('tiger-sim-fast-notional', `$${fastNot.toFixed(2)}`);
        setElText('tiger-sim-fast-rr', `TP +${fastTpPct.toFixed(2)}% / SL -${fastSlPct.toFixed(2)}% · Net ${fastNetRr.toFixed(2)}:1`);
        setElText('tiger-sim-fee-maker', `-$${makerFeeUsd.toFixed(4)}`);
        setElText('tiger-sim-fee-taker', `-$${takerFeeUsd.toFixed(4)}`);
        setElText('tiger-sim-be-wr', `${slowBeWr.toFixed(1)}%`);
        setElText('tiger-sim-regime-pill', volParity ? 'VOL PARITY ON' : 'FIXED MIN');
    }
    window.updateTigerSimulator = updateTigerSimulator;

    function updateLightningSimulator() {
        const margin = parseFloat(document.getElementById('input-guard-margin')?.value || '20') || 20;
        const lev = parseFloat(document.getElementById('input-guard-leverage')?.value || '4') || 4;
        const tpPct = parseFloat(document.getElementById('input-tp-pct')?.value || '1.25') || 1.25;
        const slPct = parseFloat(document.getElementById('input-sl-pct')?.value || '0.75') || 0.75;
        const minProb = parseFloat(document.getElementById('input-min-win-prob')?.value || '70') || 70;
        const rail = document.getElementById('input-order-type')?.value || 'maker_first';
        const execMode = document.getElementById('input-scalper-exec-mode')?.value || 'SHADOW_PAPER';

        const notional = margin * lev;
        const isMaker = rail === 'maker_first';
        const rtFeeBps = isMaker ? 4.0 : 10.0;
        const rtFeePct = rtFeeBps / 100; // 0.04% or 0.10%
        const rtFeeUsd = notional * (rtFeePct / 100);
        const stopUsd = notional * (slPct / 100) + rtFeeUsd;
        const netTpPct = Math.max(0, tpPct - rtFeePct);
        const netRr = (slPct + rtFeePct) > 0 ? netTpPct / (slPct + rtFeePct) : 0;
        const beWr = netRr > 0 ? (1 / (1 + netRr)) * 100 : 100;
        const edgeCushion = minProb - beWr;

        setElText('lightning-sim-notional', `$${notional.toFixed(2)}`);
        setElText('lightning-sim-risk-usd', `1R Stop Loss: -$${stopUsd.toFixed(2)}`);
        setElText('lightning-sim-tp-net', `+${tpPct.toFixed(2)}% / +${netTpPct.toFixed(2)}%`);
        setElText('lightning-sim-rr', `Net R:R: ${netRr.toFixed(2)}:1`);
        setElText('lightning-sim-fee-usd', `-$${rtFeeUsd.toFixed(4)}`);
        setElText('lightning-sim-fee-pct', `${rtFeeBps.toFixed(1)} bps (${isMaker ? 'Maker RT' : 'Taker RT'})`);
        setElText('lightning-sim-be-wr', `${beWr.toFixed(1)}%`);
        setElText('lightning-sim-edge-cushion', `Sieve Edge: ${edgeCushion >= 0 ? '+' : ''}${edgeCushion.toFixed(1)}%`);
        setElText('lightning-sim-rail-pill', isMaker ? 'MAKER-FIRST' : 'TAKER-IMM');
        setElText('scalper-exec-mode-badge', execMode);
        setElText('sa-head-lightning-mode', `Mode: ${execMode} · ${isMaker ? 'Maker-First' : 'Taker-Imm'}`);
    }
    window.updateLightningSimulator = updateLightningSimulator;

    // ------------------------------------------------------------------------
    // SECTION A: BOT-02 LIGHTNING / APEX SCALPER
    // ------------------------------------------------------------------------
    async function loadScalperConfig() {
        try {
            const resp = await axios.get('/api/lightning/config', { timeout: 8000 });
            if (!resp.data || !resp.data.success || !resp.data.config) return;
            const cfg = resp.data.config;
            latestLightningConfig = cfg;

            const minProb = cfg.min_win_probability_pct !== undefined ? Number(cfg.min_win_probability_pct) : 70.0;
            const sliderProb = document.getElementById('input-min-win-prob');
            if (sliderProb) sliderProb.value = minProb;
            setElText('val-min-win-prob', `${minProb.toFixed(1)}%`);
            setElText('scalper-win-gate-badge', `≥ ${minProb.toFixed(1)}% Prob`);

            const execModeEl = document.getElementById('input-scalper-exec-mode');
            if (execModeEl && cfg.execution_mode) execModeEl.value = String(cfg.execution_mode);

            const chkEnabled = document.getElementById('check-scalper-enabled');
            if (chkEnabled) chkEnabled.checked = cfg.enabled !== false;

            const masterBadge = document.getElementById('scalper-master-badge');
            if (masterBadge) {
                if (cfg.enabled !== false) {
                    masterBadge.innerHTML = '<span class="pulse-dot" style="background: #00e5ff;"></span> LIGHTNING SCALPER ACTIVE';
                    masterBadge.style.color = '#00e5ff';
                } else {
                    masterBadge.innerHTML = 'SCALPER PAUSED';
                    masterBadge.style.color = '#8b949e';
                }
            }

            const exec = cfg.execution_targets || {};
            const setNum = (id, v) => {
                const el = document.getElementById(id);
                if (el && v !== undefined && v !== null) el.value = v;
            };
            setNum('input-tp-pct', exec.take_profit_net_pct);
            setNum('input-ratchet-pct', exec.fast_profit_ratchet_pct);
            setNum('input-sl-pct', exec.stop_loss_pct);
            setNum('input-max-duration', exec.max_duration_seconds);
            setNum('input-stagnation-sec', exec.stagnation_timeout_seconds);
            setNum('input-stagnation-mfe', exec.min_stagnation_mfe_pct);
            setNum('input-plateau-sec', exec.plateau_ratchet_seconds);

            const orderTypeEl = document.getElementById('input-order-type');
            if (orderTypeEl) {
                orderTypeEl.value = exec.maker_first_pricing === false ? 'taker_immediate' : 'maker_first';
            }

            const strats = cfg.strategies || {};
            const liq = strats.liquidation_vacuum_rebound || {};
            const chkLiq = document.getElementById('check-strat-liq');
            if (chkLiq) chkLiq.checked = liq.enabled !== false;
            setNum('input-strat-liq-min', liq.min_liquidation_usd);
            setNum('input-strat-liq-wick', liq.rejection_wick_ratio);

            const leadlag = strats.cross_asset_lead_lag || {};
            const chkLL = document.getElementById('check-strat-leadlag');
            if (chkLL) chkLL.checked = leadlag.enabled !== false;
            setNum('input-strat-leadlag-spike', leadlag.btc_velocity_spike_pct);
            setNum('input-strat-leadlag-lag', leadlag.max_lag_delay_ms);

            const stoikov = strats.iceberg_shield_stoikov || {};
            const chkSt = document.getElementById('check-strat-stoikov');
            if (chkSt) chkSt.checked = stoikov.enabled !== false;
            setNum('input-strat-stoikov-obi', stoikov.min_obi_threshold);
            setNum('input-strat-stoikov-skew', stoikov.min_skew_bps);

            const guards = cfg.guardrails || {};
            const marginVal = guards.ringfenced_margin_usd ?? 20.0;
            const levVal = guards.isolated_leverage ?? 4;
            setNum('input-guard-margin', marginVal);
            setNum('input-guard-leverage', levVal);
            setNum('input-guard-max-conc', guards.max_concurrent_scalps);
            setNum('input-guard-max-spread', guards.max_spread_bps);
            setNum('input-guard-daily-loss', guards.daily_loss_circuit_breaker_usd);
            setNum('input-guard-atr-mult', guards.atr_stop_multiplier);
            setNum('input-guard-consec-loss', guards.consecutive_loss_quarantine_count);
            setNum('input-guard-cooldown', guards.post_exit_cooldown_seconds);
            setNum('input-guard-min-vol', guards.min_symbol_24h_volume_usd);

            setElText('scalper-margin-badge', `$${Number(marginVal).toFixed(2)} Isolated · ${levVal}x`);
            updateLightningSimulator();
        } catch (e) {
            console.warn('Scalper config refresh deferred:', e && e.message ? e.message : e);
        }
    }

    async function saveScalperConfig() {
        try {
            const payload = {
                enabled: document.getElementById('check-scalper-enabled')?.checked !== false,
                execution_mode: document.getElementById('input-scalper-exec-mode')?.value || 'SHADOW_PAPER',
                min_win_probability_pct: parseFloat(document.getElementById('input-min-win-prob')?.value || '70.0'),
                execution_targets: {
                    take_profit_net_pct: parseFloat(document.getElementById('input-tp-pct')?.value || '1.25'),
                    fast_profit_ratchet_pct: parseFloat(document.getElementById('input-ratchet-pct')?.value || '0.85'),
                    stop_loss_pct: parseFloat(document.getElementById('input-sl-pct')?.value || '0.75'),
                    max_duration_seconds: parseInt(document.getElementById('input-max-duration')?.value || '900', 10),
                    stagnation_timeout_seconds: parseInt(document.getElementById('input-stagnation-sec')?.value || '480', 10),
                    min_stagnation_mfe_pct: parseFloat(document.getElementById('input-stagnation-mfe')?.value || '0.25'),
                    plateau_ratchet_seconds: parseInt(document.getElementById('input-plateau-sec')?.value || '240', 10),
                    maker_first_pricing: document.getElementById('input-order-type')?.value !== 'taker_immediate',
                },
                strategies: {
                    liquidation_vacuum_rebound: {
                        enabled: document.getElementById('check-strat-liq')?.checked !== false,
                        min_liquidation_usd: parseFloat(document.getElementById('input-strat-liq-min')?.value || '75000'),
                        rejection_wick_ratio: parseFloat(document.getElementById('input-strat-liq-wick')?.value || '0.40'),
                    },
                    cross_asset_lead_lag: {
                        enabled: document.getElementById('check-strat-leadlag')?.checked !== false,
                        btc_velocity_spike_pct: parseFloat(document.getElementById('input-strat-leadlag-spike')?.value || '0.45'),
                        max_lag_delay_ms: parseInt(document.getElementById('input-strat-leadlag-lag')?.value || '3500', 10),
                    },
                    iceberg_shield_stoikov: {
                        enabled: document.getElementById('check-strat-stoikov')?.checked !== false,
                        min_obi_threshold: parseFloat(document.getElementById('input-strat-stoikov-obi')?.value || '0.45'),
                        min_skew_bps: parseFloat(document.getElementById('input-strat-stoikov-skew')?.value || '0.25'),
                    },
                },
                guardrails: {
                    ringfenced_margin_usd: parseFloat(document.getElementById('input-guard-margin')?.value || '20.0'),
                    isolated_leverage: parseInt(document.getElementById('input-guard-leverage')?.value || '4', 10),
                    max_concurrent_scalps: parseInt(document.getElementById('input-guard-max-conc')?.value || '3', 10),
                    max_spread_bps: parseFloat(document.getElementById('input-guard-max-spread')?.value || '2.5'),
                    daily_loss_circuit_breaker_usd: parseFloat(document.getElementById('input-guard-daily-loss')?.value || '3.0'),
                    atr_stop_multiplier: parseFloat(document.getElementById('input-guard-atr-mult')?.value || '1.0'),
                    consecutive_loss_quarantine_count: parseInt(document.getElementById('input-guard-consec-loss')?.value || '5', 10),
                    post_exit_cooldown_seconds: parseInt(document.getElementById('input-guard-cooldown')?.value || '900', 10),
                    min_symbol_24h_volume_usd: parseFloat(document.getElementById('input-guard-min-vol')?.value || '50000000'),
                },
            };

            const resp = await axios.post('/api/lightning/config', payload);
            if (resp.data && resp.data.success) {
                showScalperToast('Lightning Scalper rules, strategies & guardrails saved!');
                await loadScalperConfig();
                await loadScalperRadar();
                window.dispatchEvent(new CustomEvent('kronos:config-updated', { detail: { botId: 'LIGHTNING' } }));
            } else {
                showScalperToast('Failed to save config: ' + (resp.data?.error || 'Unknown'), false);
            }
        } catch (e) {
            showScalperToast('Error saving scalper config: ' + (e.message || e), false);
        }
    }

    async function resetScalperDefaults() {
        const ok = await window.showAppConfirm({
            title: 'Reset Lightning Scalper Defaults',
            message: 'Reset all Lightning Scalper rules, strategies, and guardrails to institutional defaults?',
            confirmText: 'Reset Defaults',
            danger: true,
        });
        if (!ok) return;

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = v; };

        setVal('input-min-win-prob', 70.0);
        setVal('input-scalper-exec-mode', 'SHADOW_PAPER');
        setVal('input-tp-pct', 1.25);
        setVal('input-ratchet-pct', 0.85);
        setVal('input-sl-pct', 0.75);
        setVal('input-max-duration', 900);
        setVal('input-stagnation-sec', 480);
        setVal('input-stagnation-mfe', 0.25);
        setVal('input-plateau-sec', 240);
        setVal('input-order-type', 'maker_first');
        setChk('check-scalper-enabled', true);

        setChk('check-strat-liq', true);
        setVal('input-strat-liq-min', 75000);
        setVal('input-strat-liq-wick', 0.40);

        setChk('check-strat-leadlag', true);
        setVal('input-strat-leadlag-spike', 0.45);
        setVal('input-strat-leadlag-lag', 3500);

        setChk('check-strat-stoikov', true);
        setVal('input-strat-stoikov-obi', 0.45);
        setVal('input-strat-stoikov-skew', 0.25);

        setVal('input-guard-margin', 20.0);
        setVal('input-guard-leverage', 4);
        setVal('input-guard-max-conc', 3);
        setVal('input-guard-max-spread', 2.5);
        setVal('input-guard-daily-loss', 3.0);
        setVal('input-guard-atr-mult', 1.0);
        setVal('input-guard-consec-loss', 5);
        setVal('input-guard-cooldown', 900);
        setVal('input-guard-min-vol', 50000000);

        await saveScalperConfig();
    }

    function setLightningRadarFilter(mode) {
        lightningRadarFilter = mode || 'ALL';
        document.querySelectorAll('[data-lightning-filter]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.getAttribute('data-lightning-filter') === lightningRadarFilter);
        });
        renderLightningRadarTable();
    }
    window.setLightningRadarFilter = setLightningRadarFilter;

    function openLightningRadarInspector(item) {
        if (typeof window.openKronosInspector !== 'function' || !item) return;
        window.openKronosInspector({
            eyebrow: 'BOT-02 · LIGHTNING RADAR CANDIDATE',
            title: `${item.symbol} · ${item.side || 'NEUTRAL'} (${Number(item.win_probability_pct || 0).toFixed(1)}%)`,
            fields: [
                { label: 'Rank', value: `#${item.rank ?? '--'}` },
                { label: 'Mark Price', value: `$${fmtPriceExact(item.last_price)}` },
                { label: '24h Change', value: `${Number(item.price_change_pct || 0) >= 0 ? '+' : ''}${Number(item.price_change_pct || 0).toFixed(2)}%` },
                { label: '24h Volume', value: `$${(Number(item.volume_24h_usd || 0) / 1e6).toFixed(2)}M` },
                { label: 'Strategy Edge', value: item.strategy || 'None' },
                { label: 'Liq Burst ($)', value: `$${Number(item.liquidation_burst_usd || 0).toLocaleString()}` },
                { label: 'Orderbook Imbalance', value: String(item.order_book_imbalance ?? '--') },
                { label: 'Lead-Lag Delta', value: `${item.lead_lag_delta_pct ?? 0}%` },
                { label: 'Sieve Win Prob', value: `${Number(item.win_probability_pct || 0).toFixed(1)}%` },
                { label: 'Verdict', value: item.status || '--' },
            ],
            raw: item,
            actions: [
                {
                    label: 'Open Candles',
                    className: 'btn-primary btn-sm',
                    onClick: () => window.openNeonCandlesticks && window.openNeonCandlesticks(item.symbol),
                },
                {
                    label: 'Universal Schema',
                    className: 'btn-secondary btn-sm',
                    onClick: () => window.openBotInUniversalSettings && window.openBotInUniversalSettings('LIGHTNING'),
                },
            ],
        });
    }

    function renderLightningRadarTable() {
        const tbody = document.getElementById('scalper-radar-tbody');
        if (!tbody) return;

        const filtered = (latestLightningRadar || []).filter((item) => {
            if (lightningRadarFilter === 'QUALIFIED') return Boolean(item.passed_gate);
            if (lightningRadarFilter === 'LIQ') return String(item.strategy || '').includes('Liquidation');
            if (lightningRadarFilter === 'LEADLAG') return String(item.strategy || '').includes('Lead-Lag');
            if (lightningRadarFilter === 'STOIKOV') return String(item.strategy || '').includes('Stoikov');
            return true;
        });

        if (filtered.length === 0) {
            tbody.innerHTML = '<tr><td colspan="10" class="empty-cell">No candidates match current radar filter.</td></tr>';
            refreshTableEngine('scalper-radar-tbody');
            return;
        }

        tbody.innerHTML = filtered
            .map((item, idx) => {
                const isQualified = Boolean(item.passed_gate);
                const chg = Number(item.price_change_pct || 0);
                const chgColor = chg >= 0 ? '#3fb950' : '#f85149';
                const side = String(item.side || 'NEUTRAL').toUpperCase();
                const sideBadge = side === 'LONG'
                    ? '<span style="color:#3fb950;background:rgba(63,185,80,0.15);padding:2px 6px;border-radius:3px;font-weight:800;">LONG</span>'
                    : side === 'SHORT'
                        ? '<span style="color:#f85149;background:rgba(248,81,73,0.15);padding:2px 6px;border-radius:3px;font-weight:800;">SHORT</span>'
                        : '<span style="color:#8b949e;">--</span>';

                const winProb = Number(item.win_probability_pct || 0);
                const probColor = winProb >= 85 ? '#00E676' : winProb >= 75 ? '#58a6ff' : '#8b949e';
                const probBarWidth = Math.min(Math.max((winProb - 55) * 2.4, 5), 100);

                const strat = String(item.strategy || 'None');
                let stratColor = '#8b949e';
                let metricText = '--';
                if (strat.includes('Liquidation')) {
                    stratColor = '#58a6ff';
                    metricText = `$${(Number(item.liquidation_burst_usd || 0) / 1000).toFixed(0)}k Liq Wick`;
                } else if (strat.includes('Lead-Lag')) {
                    stratColor = '#00E676';
                    const d = Number(item.lead_lag_delta_pct || 0);
                    metricText = `${d > 0 ? '+' : ''}${d}% Delta`;
                } else if (strat.includes('Stoikov')) {
                    stratColor = '#d29922';
                    const obi = Number(item.order_book_imbalance || 0);
                    metricText = `OBI: ${obi > 0 ? '+' : ''}${obi}`;
                }

                const verdictHtml = isQualified
                    ? '<span style="background:rgba(0,230,118,0.2);color:#00E676;border:1px solid rgba(0,230,118,0.4);padding:3px 8px;border-radius:4px;font-weight:800;font-size:11px;">QUALIFIED</span>'
                    : `<span style="background:rgba(110,118,129,0.2);color:#8b949e;padding:2px 6px;border-radius:3px;font-size:10px;">${esc(item.status || 'FILTERED')}</span>`;

                return `
                    <tr class="sa-clickable-row" data-radar-idx="${idx}" style="${isQualified ? 'background:rgba(0,230,118,0.04);' : ''}">
                        <td style="font-family:var(--font-mono);color:var(--text-muted);font-weight:700;">#${esc(item.rank)}</td>
                        <td style="font-weight:800;color:#fff;">${esc(item.symbol)}</td>
                        <td>${sideBadge}</td>
                        <td style="font-family:var(--font-mono);">$${esc(fmtPriceExact(item.last_price))}</td>
                        <td style="font-family:var(--font-mono);color:${chgColor};font-weight:700;">${chg >= 0 ? '+' : ''}${chg.toFixed(2)}%</td>
                        <td><span style="color:${stratColor};font-weight:700;font-size:11px;">${esc(strat)}</span></td>
                        <td style="font-family:var(--font-mono);font-size:11px;">${esc(metricText)}</td>
                        <td style="font-family:var(--font-mono);color:var(--text-muted);font-size:11px;">$${(Number(item.volume_24h_usd || 0) / 1e6).toFixed(1)}M</td>
                        <td>
                            <div style="display:flex;align-items:center;gap:8px;">
                                <span style="font-family:var(--font-mono);font-weight:800;color:${probColor};min-width:44px;">${winProb.toFixed(1)}%</span>
                                <div style="flex:1;height:5px;background:rgba(255,255,255,0.08);border-radius:3px;overflow:hidden;min-width:50px;">
                                    <div style="width:${probBarWidth}%;height:100%;background:${probColor};"></div>
                                </div>
                            </div>
                        </td>
                        <td>${verdictHtml}</td>
                    </tr>
                `;
            })
            .join('');

        tbody.querySelectorAll('tr[data-radar-idx]').forEach((tr) => {
            tr.addEventListener('click', () => {
                const i = Number(tr.getAttribute('data-radar-idx'));
                if (Number.isFinite(i) && filtered[i]) openLightningRadarInspector(filtered[i]);
            });
        });
        refreshTableEngine('scalper-radar-tbody');
    }

    async function loadScalperRadar() {
        const tbody = document.getElementById('scalper-radar-tbody');
        const badge = document.getElementById('scalper-radar-count-badge');
        if (!tbody) return;

        try {
            const resp = await axios.get('/api/lightning/radar', { timeout: 10000 });
            if (!resp.data || !resp.data.success || !Array.isArray(resp.data.radar)) return;
            latestLightningRadar = resp.data.radar;

            if (badge) {
                badge.textContent = `${resp.data.qualified_count} Candidates Qualified (≥${resp.data.min_win_probability_pct}%)`;
                badge.style.color = resp.data.qualified_count > 0 ? '#00E676' : '#d29922';
                badge.style.background = resp.data.qualified_count > 0 ? 'rgba(0,230,118,0.15)' : 'rgba(210,153,34,0.15)';
            }
            setElText(
                'scalper-radar-stream-meta',
                `Stream: ${resp.data.stream_type || '!forceOrder@arr'} · ${resp.data.candidates_evaluated ?? latestLightningRadar.length} Pairs`
            );

            renderLightningRadarTable();
        } catch (e) {
            console.warn('Scalper radar refresh deferred:', e && e.message ? e.message : e);
        }
    }

    async function loadScalperStatus() {
        return loadScalperTelemetry();
    }

    async function loadScalperTelemetry(retryCount = 0) {
        if (_scalperTelemetryInFlight && retryCount === 0) return;
        _scalperTelemetryInFlight = true;
        try {
            const resp = await axios.get('/api/scalper/status', { timeout: 8000 });
            if (!resp.data || !resp.data.success) return;
            const s = resp.data;

            const pActive = document.getElementById('scalper-page-active');
            const pEmpty = document.getElementById('scalper-page-empty');
            const pBadge = document.getElementById('scalper-page-active-badge');
            const slotBadge = document.getElementById('scalper-slot-badge');

            if (s.active_scalp) {
                const p = s.active_scalp;
                if (pActive) pActive.style.display = 'block';
                if (pEmpty) pEmpty.style.display = 'none';
                if (pBadge) {
                    pBadge.textContent = 'ACTIVE POSITION';
                    pBadge.style.background = 'rgba(63,185,80,0.2)';
                    pBadge.style.color = '#3fb950';
                }
                if (slotBadge) {
                    slotBadge.textContent = `${p.symbol} (${p.side})`;
                    slotBadge.style.color = '#00e5ff';
                }
                setElText('scalper-card-symbol', p.symbol || '--');
                setElText('scalper-card-entry', `$${fmtPriceExact(p.entry_price)}`);
                setElText('scalper-card-notional', p.notional_usd != null ? `$${Number(p.notional_usd).toFixed(2)}` : '--');
                setElText('scalper-card-tp', `$${fmtPriceExact(p.take_profit)}`);
                setElText('scalper-card-sl', `$${fmtPriceExact(p.stop_loss)}`);
                setElText('scalper-card-mfe', p.highest_price ? `$${fmtPriceExact(p.highest_price)}` : 'Tracking...');
                setElText('scalper-card-mae', p.lowest_price ? `$${fmtPriceExact(p.lowest_price)}` : 'Tracking...');
                setElText('scalper-card-time', `${p.duration_minutes || 0}m / ${p.max_duration_minutes || 15}m`);

                const sideEl = document.getElementById('scalper-card-side');
                if (sideEl) {
                    sideEl.textContent = p.side || '--';
                    sideEl.style.color = p.side === 'BUY' || p.side === 'LONG' ? '#3fb950' : '#f85149';
                }
            } else {
                if (pActive) pActive.style.display = 'none';
                if (pEmpty) pEmpty.style.display = 'block';
                if (pBadge) {
                    pBadge.textContent = 'STANDBY';
                    pBadge.style.background = 'rgba(0,229,255,0.15)';
                    pBadge.style.color = '#00e5ff';
                }
                if (slotBadge) {
                    slotBadge.textContent = '1/1 Available';
                    slotBadge.style.color = '#3fb950';
                }
            }

            const cdEl = document.getElementById('scalper-cooldowns-count');
            if (cdEl && s.symbol_cooldowns) {
                const cdKeys = Object.keys(s.symbol_cooldowns);
                cdEl.textContent = cdKeys.length > 0 ? cdKeys.join(', ') : '0';
            }

            if (typeof window.updateScalperUI === 'function') {
                window.updateScalperUI(s);
            }
        } catch (e) {
            const isTransient = !e || !e.response || e.code === 'ERR_NETWORK' || e.code === 'ECONNABORTED';
            if (isTransient && retryCount < 2) {
                _scalperTelemetryInFlight = false;
                setTimeout(() => loadScalperTelemetry(retryCount + 1), 1200 * (retryCount + 1));
                return;
            }
            console.warn('Scalper telemetry refresh deferred:', e && e.message ? e.message : e);
        } finally {
            _scalperTelemetryInFlight = false;
        }
    }

    async function resetScalperSlot() {
        const ok = await window.showAppConfirm({
            title: 'Emergency Reset Scalper Slot',
            message: 'Emergency Reset Scalper Slot? This clears active scalp locks and resets cooldowns.',
            confirmText: 'Reset Slot',
            danger: true,
        });
        if (!ok) return;
        try {
            const resp = await axios.post('/api/scalper/reset-slot');
            if (resp.data && resp.data.success) {
                showScalperToast('Scalper slot reset successfully.');
                loadScalperTelemetry();
            }
        } catch (e) {
            showScalperToast('Failed to reset slot: ' + (e.message || e), false);
        }
    }

    async function loadDistilledRules() {
        try {
            const resp = await axios.get('/api/scalper/distilled-rules', { timeout: 8000 });
            if (!resp.data || !resp.data.success || !resp.data.distilled_rules) return;
            const d = resp.data.distilled_rules;
            latestLightningDistilled = d;

            const wr = Number(d.win_rate_pct || 0);
            const pf = Number(d.profit_factor || 0);
            const sampleN = Number(d.sample_size || 0);
            const taxBps = Number(d.realization_tax_drag_bps || 0);

            setElText('distill-pc-meta', `Audited: ${sampleN} trades · Win Rate: ${wr.toFixed(1)}% · PF: ${pf.toFixed(2)}x`);
            setElText('distill-audit-id-sub', `Audit ID: ${d.audit_id || '--'} · 46-item TCA & Bayesian regressions`);
            setElText('sa-head-lightning-wr', `${sampleN}T · ${wr.toFixed(1)}%`);
            setElText('sa-head-lightning-tax', `${taxBps.toFixed(1)} bps`);
            setElText('distill-tax-drag-meta', `Realization Tax Drag: ${taxBps.toFixed(1)} bps`);

            const causeBadge = document.getElementById('distill-cause-badge');
            if (causeBadge && d.dominant_root_cause) {
                causeBadge.textContent = d.dominant_root_cause;
                causeBadge.style.color = d.dominant_root_cause === 'CONVICTION_WIN' ? '#00E676' : '#d29922';
                causeBadge.style.background = d.dominant_root_cause === 'CONVICTION_WIN' ? 'rgba(0,230,118,0.15)' : 'rgba(210,153,34,0.15)';
            }

            if (d.calibrated_parameters) {
                const p = d.calibrated_parameters;
                setElText(
                    'distill-params-summary',
                    `ATR: ${Number(p.atr_stop_multiplier || 1).toFixed(2)}x · TP: +${Number(p.fee_hurdle_pct || 1.25).toFixed(2)}% · Sieve: ≥${Number(p.min_win_prob_pct || 70).toFixed(1)}%`
                );
            }

            const remedyText = document.getElementById('distill-remedy-text');
            if (remedyText && d.recommended_remedy) {
                remedyText.textContent = d.recommended_remedy;
                remedyText.title = d.recommended_remedy;
            }

            const quarList = document.getElementById('distill-quarantined-list');
            if (quarList) {
                const q = d.quarantined_symbols || [];
                quarList.textContent = q.length > 0 ? q.join(', ') : 'None (All Clear)';
                quarList.style.color = q.length > 0 ? '#f85149' : '#00E676';
            }

            const awsBadge = document.getElementById('distill-aws-badge');
            const awsMeta = document.getElementById('distill-aws-meta');
            const headAws = document.getElementById('sa-head-lightning-aws');
            if (awsBadge && awsMeta) {
                if (d.synced_to_aws) {
                    awsBadge.textContent = 'SYNCED';
                    awsBadge.style.background = 'rgba(0,229,255,0.15)';
                    awsBadge.style.color = '#00e5ff';
                    awsMeta.textContent = `Hot-Reload: Active · ${d.timestamp_utc ? new Date(d.timestamp_utc).toLocaleTimeString() : 'Recent'}`;
                    if (headAws) { headAws.textContent = 'SYNCED'; headAws.className = 'sa-mini-kpi-val text-pos'; }
                } else {
                    awsBadge.textContent = 'LOCAL ONLY';
                    awsBadge.style.background = 'rgba(210,153,34,0.15)';
                    awsBadge.style.color = '#d29922';
                    awsMeta.textContent = d.aws_sync_notes || 'Pending sync to AWS';
                    if (headAws) { headAws.textContent = 'STANDBY'; headAws.className = 'sa-mini-kpi-val text-amber'; }
                }
            }
        } catch (e) {
            console.warn('Distilled rules refresh deferred:', e && e.message ? e.message : e);
        }
    }

    function renderScalperTcaChart(rows) {
        const host = document.getElementById('scalper-tca-chart-host');
        const summaryEl = document.getElementById('scalper-tca-summary');
        if (!host) return;

        if (!rows || rows.length === 0) {
            host.innerHTML = '<div class="empty-cell" style="padding:46px 12px;">No closed scalps recorded yet for TCA distribution.</div>';
            if (summaryEl) summaryEl.textContent = '0 trades';
            return;
        }

        const totalNet = rows.reduce((acc, r) => acc + Number(r.net_pnl_usd || 0), 0);
        const totalFee = rows.reduce((acc, r) => acc + Number(r.fee_usd || 0), 0);
        if (summaryEl) {
            summaryEl.textContent = `${rows.length} Scalps · Net: ${totalNet >= 0 ? '+' : '-'}$${Math.abs(totalNet).toFixed(4)} · Fees: -$${Math.abs(totalFee).toFixed(4)}`;
        }

        if (typeof window.d3 === 'undefined') {
            host.innerHTML = '<div class="empty-cell" style="padding:46px 12px;">D3 unavailable for TCA chart.</div>';
            return;
        }

        host.innerHTML = '';
        const width = Math.max(360, host.clientWidth || 640);
        const height = 148;
        const margin = { top: 12, right: 14, bottom: 26, left: 48 };
        const plotW = width - margin.left - margin.right;
        const plotH = height - margin.top - margin.bottom;

        const slice = rows.slice(0, 24).reverse();
        const svg = window.d3.select(host).append('svg')
            .attr('width', '100%')
            .attr('height', height)
            .attr('viewBox', `0 0 ${width} ${height}`);

        const g = svg.append('g').attr('transform', `translate(${margin.left},${margin.top})`);

        const vals = slice.map((d) => Number(d.net_pnl_usd || 0));
        const minV = Math.min(0, ...vals);
        const maxV = Math.max(0.05, ...vals);
        const pad = Math.max(0.05, (maxV - minV) * 0.15);

        const x = window.d3.scaleBand()
            .domain(slice.map((d, i) => `${d.symbol || 'T'}-${i}`))
            .range([0, plotW])
            .padding(0.24);

        const y = window.d3.scaleLinear()
            .domain([minV - pad, maxV + pad])
            .range([plotH, 0]);

        g.append('line')
            .attr('x1', 0).attr('x2', plotW)
            .attr('y1', y(0)).attr('y2', y(0))
            .attr('stroke', 'rgba(148,163,184,0.35)')
            .attr('stroke-dasharray', '3,3');

        g.append('g')
            .call(window.d3.axisLeft(y).ticks(4).tickFormat((d) => `$${Number(d).toFixed(2)}`))
            .call((ax) => ax.selectAll('text').attr('fill', '#94a3b8').style('font-family', 'JetBrains Mono, monospace').style('font-size', '10px'))
            .call((ax) => ax.selectAll('path,line').attr('stroke', 'rgba(148,163,184,0.2)'));

        g.selectAll('rect.tca-bar')
            .data(slice)
            .enter()
            .append('rect')
            .attr('class', 'tca-bar')
            .attr('x', (d, i) => x(`${d.symbol || 'T'}-${i}`))
            .attr('width', x.bandwidth())
            .attr('y', (d) => (Number(d.net_pnl_usd || 0) >= 0 ? y(Number(d.net_pnl_usd || 0)) : y(0)))
            .attr('height', (d) => Math.max(2, Math.abs(y(Number(d.net_pnl_usd || 0)) - y(0))))
            .attr('rx', 2)
            .attr('fill', (d) => (Number(d.net_pnl_usd || 0) >= 0 ? '#34d399' : '#f87171'))
            .style('cursor', 'pointer')
            .on('click', (_ev, d) => openScalperForensicInspector(d))
            .append('title')
            .text((d) => `${d.symbol} (${d.side || d.direction || ''}): Net $${Number(d.net_pnl_usd || 0).toFixed(4)} | Fee $${Number(d.fee_usd || 0).toFixed(4)}`);

        g.append('g')
            .attr('transform', `translate(0,${plotH})`)
            .call(window.d3.axisBottom(x).tickFormat((lbl) => lbl.split('-')[0].replace('USDT', '')))
            .call((ax) => ax.selectAll('text').attr('fill', '#94a3b8').style('font-family', 'JetBrains Mono, monospace').style('font-size', '9.5px'))
            .call((ax) => ax.selectAll('path,line').attr('stroke', 'rgba(148,163,184,0.2)'));
    }

    function openScalperForensicInspector(t) {
        if (typeof window.openKronosInspector !== 'function' || !t) return;
        const side = String(t.side || t.direction || '--').toUpperCase();
        const rootCause = String(t.root_cause || t.root_cause_diagnosis || 'STANDARD_EXEC');
        window.openKronosInspector({
            eyebrow: 'BOT-02 · 46-ITEM TCA FORENSIC AUDIT',
            title: `${t.symbol || '--'} · ${side} (${t.trade_id || '--'})`,
            fields: [
                { label: 'Trade ID', value: String(t.trade_id || '--') },
                { label: 'Timestamp UTC', value: String(t.timestamp_utc || '--') },
                { label: 'Entry Price', value: `$${fmtPriceExact(t.entry_price)}` },
                { label: 'Exit Price', value: `$${fmtPriceExact(t.exit_price)}` },
                { label: 'Hold Duration', value: fmtDuration(t.duration_seconds ?? t.holding_duration_seconds) },
                { label: 'Net PnL ($)', value: `${Number(t.net_pnl_usd || 0) >= 0 ? '+' : '-'}$${Math.abs(Number(t.net_pnl_usd || 0)).toFixed(4)}` },
                { label: 'Fee Paid ($)', value: `-$${Math.abs(Number(t.fee_usd || 0)).toFixed(4)}` },
                { label: 'Root Cause', value: rootCause },
            ],
            raw: t,
            actions: [
                {
                    label: 'Open Candles',
                    className: 'btn-primary btn-sm',
                    onClick: () => t.symbol && window.openNeonCandlesticks && window.openNeonCandlesticks(t.symbol),
                },
            ],
        });
    }

    async function loadScalperForensics() {
        const closedTbody = document.getElementById('scalper-closed-trades-tbody');
        if (!closedTbody) return;
        try {
            const resp = await axios.get('/api/scalper/forensics?limit=50', { timeout: 8000 });
            if (!resp.data || !resp.data.success || !Array.isArray(resp.data.forensics)) return;
            const rows = resp.data.forensics;
            latestLightningForensics = rows;
            renderScalperTcaChart(rows);

            if (rows.length === 0) {
                closedTbody.innerHTML = '<tr><td colspan="12" class="empty-cell">Awaiting closed scalper trades. Realized scalps will record here with fee deduction audit.</td></tr>';
                refreshTableEngine('scalper-closed-trades-tbody');
                return;
            }

            closedTbody.innerHTML = rows
                .map((t, idx) => {
                    const netPnl = Number(t.net_pnl_usd || 0);
                    const pnlColor = netPnl >= 0 ? '#3fb950' : '#f85149';
                    const sign = netPnl >= 0 ? '+' : '-';
                    const side = String(t.side || t.direction || '--').toUpperCase();
                    const isBuy = side === 'BUY' || side === 'LONG';
                    const entryP = Number(t.entry_price || 0);
                    const exitP = Number(t.exit_price || 0);
                    const retPct = t.return_pct !== undefined
                        ? Number(t.return_pct)
                        : (entryP > 0 && exitP > 0 ? ((isBuy ? (exitP - entryP) : (entryP - exitP)) / entryP) * 100 : 0);
                    const mfe = t.mfe_pct !== undefined ? `${Number(t.mfe_pct) >= 0 ? '+' : ''}${Number(t.mfe_pct).toFixed(2)}%` : '--';
                    const mae = t.mae_pct !== undefined ? `${Number(t.mae_pct).toFixed(2)}%` : '--';
                    const feeUsd = Number(t.fee_usd || 0);
                    const taxText = t.realization_tax_bps !== undefined
                        ? `${Number(t.realization_tax_bps).toFixed(1)} bps`
                        : (feeUsd > 0 ? `-$${feeUsd.toFixed(4)}` : '--');
                    const dur = fmtDuration(t.duration_seconds ?? t.holding_duration_seconds);
                    const rootCause = String(t.root_cause || t.root_cause_diagnosis || (netPnl >= 0 ? 'CLEAN_CAPTURE' : 'FRICTION_BLEED'));
                    const remedy = String(
                        t.actionable_remedy ||
                        t.remedy ||
                        (rootCause === 'CLEAN_CAPTURE'
                            ? 'Preserve maker-first entry & 0.85% ratchet lock.'
                            : 'Enforce R_drag <= 0.30 hurdle & 8m stagnation cutoff.')
                    );

                    let rootBadgeColor = '#58a6ff';
                    if (rootCause === 'CONVICTION_WIN' || rootCause === 'CLEAN_CAPTURE') rootBadgeColor = '#00E676';
                    else if (rootCause === 'TOXIC_LUCKY_WIN') rootBadgeColor = '#d29922';
                    else if (rootCause === 'FRICTION_BLEED') rootBadgeColor = '#ff7b72';
                    else if (rootCause === 'STOP_INSIDE_NOISE') rootBadgeColor = '#f0883e';

                    return `
                        <tr class="sa-clickable-row" data-forensic-idx="${idx}">
                            <td style="font-family:var(--font-mono);color:var(--text-muted);font-size:11px;">${esc(t.trade_id || '--')}</td>
                            <td style="font-weight:800;color:#fff;">${esc(t.symbol || '--')}</td>
                            <td><span style="color:${isBuy ? '#3fb950' : '#f85149'};font-weight:800;">${esc(side)}</span></td>
                            <td style="font-family:var(--font-mono);font-size:11px;">$${esc(fmtPriceExact(t.entry_price))} → $${esc(fmtPriceExact(t.exit_price))}</td>
                            <td style="font-family:var(--font-mono);color:var(--text-muted);font-size:11px;">${esc(dur)}</td>
                            <td style="font-family:var(--font-mono);color:${pnlColor};font-weight:800;">${sign}$${Math.abs(netPnl).toFixed(4)}</td>
                            <td style="font-family:var(--font-mono);color:${pnlColor};font-weight:700;">${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%</td>
                            <td style="font-family:var(--font-mono);color:#3fb950;font-weight:700;">${esc(mfe)}</td>
                            <td style="font-family:var(--font-mono);color:#f85149;font-weight:700;">${esc(mae)}</td>
                            <td style="font-family:var(--font-mono);color:#d29922;font-size:11px;">${esc(taxText)}</td>
                            <td><span style="background:rgba(255,255,255,0.06);color:${rootBadgeColor};padding:2px 6px;border-radius:3px;font-weight:800;font-size:11px;">${esc(rootCause)}</span></td>
                            <td style="font-size:11px;color:var(--text-secondary);max-width:210px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(remedy)}">${esc(remedy)}</td>
                        </tr>
                    `;
                })
                .join('');

            closedTbody.querySelectorAll('tr[data-forensic-idx]').forEach((tr) => {
                tr.addEventListener('click', () => {
                    const i = Number(tr.getAttribute('data-forensic-idx'));
                    if (Number.isFinite(i) && rows[i]) openScalperForensicInspector(rows[i]);
                });
            });
            refreshTableEngine('scalper-closed-trades-tbody');
        } catch (e) {
            console.warn('Scalper forensics refresh deferred:', e && e.message ? e.message : e);
        }
    }

    async function triggerScalperDistillation(syncAws = true) {
        try {
            showScalperToast(syncAws ? 'Running PC learning audit & syncing to AWS...' : 'Running local learning audit...');
            const resp = await axios.post('/api/scalper/distill', { sync_aws: syncAws, lookback: 100 });
            if (resp.data && resp.data.success) {
                const s = resp.data.summary || {};
                showScalperToast(`Audit Complete: ${s.sample_size || 0} trades, Win Rate: ${s.win_rate_pct || 0}%`);
                await Promise.all([loadDistilledRules(), loadScalperForensics(), loadScalperConfig()]);
            } else {
                showScalperToast('Distillation failed: ' + (resp.data?.error || 'Unknown'), false);
            }
        } catch (e) {
            showScalperToast('Distillation error: ' + (e.message || e), false);
        }
    }

    if (typeof window.syncScalperAwsRules !== 'function') {
        window.syncScalperAwsRules = async function () {
            try {
                const resp = await axios.post('/api/scalper/sync-aws', {});
                if (resp.data && resp.data.success) {
                    showScalperToast(resp.data.message || 'AWS scalper relay synchronized.');
                    loadDistilledRules();
                } else {
                    showScalperToast(resp.data?.error || 'AWS sync failed.', false);
                }
            } catch (e) {
                showScalperToast('AWS sync error: ' + (e.message || e), false);
            }
        };
    }

    // ------------------------------------------------------------------------
    // SECTION B: BOT-03 STALKING TIGER SCALPER
    // ------------------------------------------------------------------------
    function setTigerPreyFilter(mode) {
        tigerPreyFilter = mode || 'ALL';
        document.querySelectorAll('[data-tiger-filter]').forEach((btn) => {
            btn.classList.toggle('is-active-amber', btn.getAttribute('data-tiger-filter') === tigerPreyFilter);
        });
        renderTigerPreyTable();
    }
    window.setTigerPreyFilter = setTigerPreyFilter;

    function openTigerPreyInspector(p) {
        if (typeof window.openKronosInspector !== 'function' || !p) return;
        window.openKronosInspector({
            eyebrow: 'BOT-03 · STALKING TIGER PREY',
            title: `${p.symbol} (Rank #${p.rank ?? '--'})`,
            fields: [
                { label: 'Mark Price', value: `$${fmtPriceExact(p.last_price)}` },
                { label: '24h Change', value: `${Number(p.price_change_pct || 0) >= 0 ? '+' : ''}${Number(p.price_change_pct || 0).toFixed(2)}%` },
                { label: '24h Turnover', value: `$${(Number(p.turnover_24h_usd || 0) / 1e6).toFixed(2)}M` },
                { label: 'Volatility Score', value: String(p.volatility_score ?? '--') },
                { label: 'Delta OI (%)', value: `${Number(p.delta_oi_pct || 0) >= 0 ? '+' : ''}${Number(p.delta_oi_pct || 0).toFixed(2)}%` },
                { label: 'Predator Status', value: p.is_quarantined ? 'QUARANTINED' : 'HUNTING' },
            ],
            raw: p,
            actions: [
                {
                    label: 'Open Spatial Radar',
                    className: 'btn-primary btn-sm',
                    onClick: () => window.switchAppView && window.switchAppView('tiger'),
                },
                {
                    label: 'Open Candles',
                    className: 'btn-secondary btn-sm',
                    onClick: () => window.openNeonCandlesticks && window.openNeonCandlesticks(p.symbol),
                },
            ],
        });
    }

    function renderTigerPreyTable() {
        const preyTbody = document.getElementById('tiger-prey-tbody');
        if (!preyTbody) return;

        const filtered = (latestTigerPrey || []).filter((p) => {
            if (tigerPreyFilter === 'HUNTING') return !p.is_quarantined;
            if (tigerPreyFilter === 'QUARANTINED') return Boolean(p.is_quarantined);
            if (tigerPreyFilter === 'POS_OI') return Number(p.delta_oi_pct || 0) > 0;
            return true;
        });

        if (filtered.length === 0) {
            preyTbody.innerHTML = '<tr><td colspan="10" class="empty-cell">No Tiger prey matches current filter.</td></tr>';
            refreshTableEngine('tiger-prey-tbody');
            return;
        }

        preyTbody.innerHTML = filtered
            .map((p, idx) => {
                const chg = parseFloat(p.price_change_pct || 0);
                const chgColor = chg >= 0 ? '#3fb950' : '#f85149';
                const sign = chg >= 0 ? '+' : '';
                const turnover = parseFloat(p.turnover_24h_usd || 0);
                const turnoverStr = turnover >= 1e6 ? `$${(turnover / 1e6).toFixed(1)}M` : `$${turnover.toLocaleString()}`;
                const volScore = parseFloat(p.volatility_score || 0).toFixed(4);
                const isQuar = Boolean(p.is_quarantined);
                const doi = parseFloat(p.delta_oi_pct || 0);
                const doiColor = doi > 0 ? '#3fb950' : doi < 0 ? '#f85149' : '#8b949e';
                const doiSign = doi > 0 ? '+' : '';
                const doiBadge = `<span style="font-family:var(--font-mono);font-weight:800;color:${doiColor};background:${doi > 0 ? 'rgba(63,185,80,0.1)' : 'rgba(248,81,73,0.1)'};padding:2px 6px;border-radius:3px;">${doiSign}${doi.toFixed(2)}% ΔOI</span>`;

                return `
                    <tr class="sa-clickable-row" data-prey-idx="${idx}">
                        <td style="font-family:var(--font-mono);font-weight:800;color:#ff9800;">#${esc(p.rank)}</td>
                        <td style="font-weight:900;font-size:13.5px;color:#fff;">${esc(p.symbol)}</td>
                        <td style="font-family:var(--font-mono);font-weight:700;">$${esc(fmtPriceExact(p.last_price))}</td>
                        <td style="font-family:var(--font-mono);color:${chgColor};font-weight:800;">${sign}${chg.toFixed(2)}%</td>
                        <td style="font-family:var(--font-mono);color:#58a6ff;">${esc(turnoverStr)}</td>
                        <td style="font-family:var(--font-mono);color:#d29922;font-weight:700;">${esc(volScore)}</td>
                        <td style="font-family:var(--font-mono);font-size:11px;">${doiBadge}</td>
                        <td><span style="font-family:var(--font-mono);font-size:11px;color:#00E676;background:rgba(0,230,118,0.1);padding:2px 6px;border-radius:3px;">@aggTrade + @depth5</span></td>
                        <td><span style="color:#ff9800;font-weight:700;font-size:11px;">${esc(p.climax_signal || 'Stalking Trap...')}</span></td>
                        <td>
                            ${isQuar
                                ? '<span style="background:rgba(248,81,73,0.15);color:#f85149;padding:2px 8px;border-radius:3px;font-weight:800;font-size:10px;">QUARANTINED</span>'
                                : '<span style="background:rgba(0,230,118,0.15);color:#00E676;padding:2px 8px;border-radius:3px;font-weight:800;font-size:10px;">HUNTING</span>'}
                        </td>
                    </tr>
                `;
            })
            .join('');

        preyTbody.querySelectorAll('tr[data-prey-idx]').forEach((tr) => {
            tr.addEventListener('click', () => {
                const i = Number(tr.getAttribute('data-prey-idx'));
                if (Number.isFinite(i) && filtered[i]) openTigerPreyInspector(filtered[i]);
            });
        });
        refreshTableEngine('tiger-prey-tbody');
    }

    function openTigerPendingInspector(s) {
        if (typeof window.openKronosInspector !== 'function' || !s) return;
        window.openKronosInspector({
            eyebrow: 'BOT-03 · PENDING TRAP LIMIT',
            title: `${s.symbol || '--'} · ${s.action || '--'}`,
            fields: [
                { label: 'Signal ID', value: String(s.signal_id || '--') },
                { label: 'Trigger Price', value: `$${fmtPriceExact(s.entry_trigger_price)}` },
                { label: 'Take Profit', value: `$${fmtPriceExact(s.take_profit_price)}` },
                { label: 'Stop Loss', value: `$${fmtPriceExact(s.stop_loss_price)}` },
                { label: 'Regime', value: s.is_slow_regime ? 'SLOW VOL' : 'FAST VOL' },
                { label: 'TTL', value: '90s Signal TTL' },
            ],
            raw: s,
        });
    }

    function openTigerTradeInspector(t) {
        if (typeof window.openKronosInspector !== 'function' || !t) return;
        window.openKronosInspector({
            eyebrow: 'BOT-03 · TIGER TRADE FORENSICS',
            title: `${t.symbol || '--'} · ${t.side || '--'} (${t.trade_id || '--'})`,
            fields: [
                { label: 'Trade ID', value: String(t.trade_id || '--') },
                { label: 'Entry Price', value: `$${fmtPriceExact(t.entry_price)}` },
                { label: 'Exit Price', value: `$${fmtPriceExact(t.exit_price)}` },
                { label: 'Notional ($)', value: `$${Number(t.notional_usd || 0).toFixed(2)}` },
                { label: 'Net PnL ($)', value: `${Number(t.net_pnl_usd || 0) >= 0 ? '+' : '-'}$${Math.abs(Number(t.net_pnl_usd || 0)).toFixed(2)}` },
                { label: 'Hold Time', value: fmtDuration(t.duration_seconds) },
                { label: 'Exit Reason', value: String(t.exit_reason || '--') },
                { label: 'Outcome', value: t.is_win ? 'WIN' : 'LOSS' },
            ],
            raw: t,
        });
    }

    async function loadTigerForensics() {
        await loadTigerStatus();
    }

    async function loadTigerStatus() {
        try {
            const [statusRes, radarRes, recyclerRes] = await Promise.all([
                axios.get('/api/tiger/status', { timeout: 8000 }),
                axios.get('/api/tiger/radar', { timeout: 8000 }).catch(() => null),
                axios.get('/api/recycler/status', { timeout: 8000 }).catch(() => null),
            ]);
            if (!statusRes.data || !statusRes.data.success) return;

            const d = statusRes.data;
            const rPayload = radarRes && radarRes.data && radarRes.data.success ? radarRes.data : {};
            const liveRadar = rPayload.radar || d.radar || {};
            const advisory = rPayload.advisory || {};
            const recon = advisory.reconnaissance_bridge || {};
            const recycler = recyclerRes && recyclerRes.data && recyclerRes.data.success ? recyclerRes.data : {};

            // 1. Master Telemetry Bar & Dual-Head Card
            const wsTicks = liveRadar.ws_ticks;
            setElText(
                'tiger-ws-ticks-badge',
                wsTicks !== undefined ? `WS: ${Number(wsTicks).toLocaleString()} ticks` : 'WS: Streaming'
            );

            const btcRet = parseFloat(liveRadar.btc_1m_return_pct || '0');
            const btcCvd = parseFloat(liveRadar.btc_cvd_zscore || '0');
            const isVeto = btcRet <= -0.35 || btcCvd <= -2.5;
            const btcBadge = document.getElementById('tiger-btc-tide-badge');
            if (btcBadge) {
                btcBadge.textContent = `${isVeto ? 'DUMP VETO' : 'CLEAR'}: BTC ${btcRet >= 0 ? '+' : ''}${btcRet.toFixed(2)}% · CVD ${btcCvd.toFixed(1)}σ`;
                btcBadge.style.color = isVeto ? '#f85149' : '#00E676';
            }

            if (d.config_summary) {
                setElText('tiger-sizing-badge', `$${d.config_summary.risk_budget_per_trade_usd} Risk · Vol Parity`);
            }

            setElText(
                'tiger-weight-badge',
                liveRadar.used_weight !== undefined ? `Weight: ${liveRadar.used_weight} / 2400` : 'Weight: 0 / 2400'
            );

            // Advisory & Recon Bridge Strip
            const reconStatus = recon.status || advisory.status || 'ONLINE';
            const zeroMfeSec = advisory.zero_mfe_abort_seconds ?? (d.config?.temporal?.zero_mfe_abort_seconds ?? 30);
            setElText('tiger-adv-recon', `${reconStatus} · ${recon.target || 'Macro Storm Bridge'}`);
            setElText('tiger-adv-kelly', `${recon.confluence_multiplier || '1.20x'} / ${recon.conflict_throttle || '0.70x'}`);
            setElText('tiger-adv-mfe', `${zeroMfeSec}s Abort · ${advisory.zero_mfe_max_window_seconds || 180}s Window`);
            setElText(
                'tiger-adv-wick',
                `Buy ≥${advisory.min_buy_wick_ratio ?? '0.60'} / Sell ≥${advisory.min_sell_wick_ratio ?? '0.45'}`
            );
            setElText(
                'tiger-recon-summary',
                `Recon: ${reconStatus} · Ranks: ${(recon.scouted_ranks || [1, 2]).join(', ')}`
            );
            setElText(
                'sa-head-tiger-recon',
                `Recon: ${reconStatus} · Zero-MFE Abort: ${zeroMfeSec}s · ${d.state?.status || 'STALKING'}`
            );
            setElText(
                'sa-head-tiger-aws',
                `$${rPayload.wallet_balance || '--'} · ${rPayload.aws_tap_active ? 'AWS ON' : 'PC LOCAL'}`
            );

            // 2. Prey Sieve Table
            const preyList = liveRadar.active_prey || (d.radar && d.radar.active_prey) || [];
            latestTigerPrey = preyList;
            setElText('tiger-prey-count-badge', `${preyList.length} Hot Prey Isolated`);
            renderTigerPreyTable();

            // 3. Active Position Card
            const posEmpty = document.getElementById('tiger-pos-empty');
            const posActive = document.getElementById('tiger-pos-active');
            const posBadge = document.getElementById('tiger-pos-badge');
            const activePositions = d.state ? d.state.active_positions || {} : {};
            const posKeys = Array.isArray(activePositions) ? activePositions : Object.values(activePositions);

            if (posKeys.length > 0) {
                const pos = posKeys[0];
                if (posEmpty) posEmpty.style.display = 'none';
                if (posActive) posActive.style.display = 'block';
                if (posBadge) {
                    posBadge.textContent = 'POUNCING';
                    posBadge.style.color = '#3fb950';
                    posBadge.style.background = 'rgba(63,185,80,0.2)';
                }
                setElText('tiger-card-symbol', pos.symbol || '--');
                const sideEl = document.getElementById('tiger-card-side');
                if (sideEl) {
                    sideEl.textContent = pos.side || '--';
                    sideEl.style.color = pos.side === 'BUY' || pos.side === 'LONG' ? '#3fb950' : '#f85149';
                }
                setElText('tiger-card-entry', `$${fmtPriceExact(pos.entry_price)}`);
                setElText('tiger-card-notional', `$${Number(pos.notional_usd || 100).toFixed(2)}`);
                setElText('tiger-card-tp', `$${fmtPriceExact(pos.take_profit)}`);
                setElText('tiger-card-sl', `$${fmtPriceExact(pos.stop_loss)}`);
            } else {
                if (posEmpty) posEmpty.style.display = 'block';
                if (posActive) posActive.style.display = 'none';
                if (posBadge) {
                    posBadge.textContent = 'STANDBY';
                    posBadge.style.color = '#00E676';
                    posBadge.style.background = 'rgba(0,230,118,0.15)';
                }
            }

            // 4. Pending Signals Table
            const pendingTbody = document.getElementById('tiger-pending-tbody');
            const pendingSignals = d.state ? d.state.pending_signals || {} : {};
            const pendList = Array.isArray(pendingSignals) ? pendingSignals : Object.values(pendingSignals);
            latestTigerPending = pendList;
            setElText('tiger-pending-count-badge', `${pendList.length} Pending`);

            if (pendingTbody) {
                if (pendList.length === 0) {
                    pendingTbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No pending limit triggers. Waiting for orderflow trap signal.</td></tr>';
                } else {
                    pendingTbody.innerHTML = pendList
                        .map((s, idx) => `
                            <tr class="sa-clickable-row" data-pend-idx="${idx}">
                                <td style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">${esc(s.signal_id)}</td>
                                <td style="font-weight:800;color:#fff;">${esc(s.symbol)}</td>
                                <td><span style="color:${s.action === 'BUY' ? '#3fb950' : '#f85149'};font-weight:800;">${esc(s.action)}</span></td>
                                <td style="font-family:var(--font-mono);font-weight:700;">$${esc(fmtPriceExact(s.entry_trigger_price))}</td>
                                <td style="font-family:var(--font-mono);color:#f85149;">$${esc(fmtPriceExact(s.stop_loss_price))}</td>
                                <td style="font-family:var(--font-mono);color:#3fb950;">$${esc(fmtPriceExact(s.take_profit_price))}</td>
                                <td style="font-family:var(--font-mono);color:#d29922;font-weight:700;">90s TTL</td>
                                <td><span style="font-size:11px;color:#58a6ff;">${s.is_slow_regime ? 'SLOW VOL' : 'FAST VOL'}</span></td>
                                <td><span style="background:rgba(88,166,255,0.15);color:#58a6ff;padding:2px 6px;border-radius:3px;font-weight:800;font-size:10px;">WAITING TRIGGER</span></td>
                            </tr>
                        `)
                        .join('');
                    pendingTbody.querySelectorAll('tr[data-pend-idx]').forEach((tr) => {
                        tr.addEventListener('click', () => {
                            const i = Number(tr.getAttribute('data-pend-idx'));
                            if (Number.isFinite(i) && pendList[i]) openTigerPendingInspector(pendList[i]);
                        });
                    });
                }
                refreshTableEngine('tiger-pending-tbody');
            }

            // 5. Autonomous Learning & Quarantine Deck
            const rules = d.distilled_rules || {};
            const wrStr = String(rules.win_rate_pct ?? '0');
            const pfStr = String(rules.profit_factor ?? '0.00');
            const quarSyms = Array.isArray(rules.quarantined_symbols) ? rules.quarantined_symbols : [];
            const bestSyms = Array.isArray(rules.best_performing_symbols) ? rules.best_performing_symbols : [];

            setElText('tiger-distill-winrate', `${wrStr}%`);
            setElText('tiger-distill-sample', `Audited: ${rules.sample_size || 0} trades · PF: ${pfStr}`);
            setElText('sa-head-tiger-wr', `${wrStr}% · ${pfStr}x`);
            setElText('sa-head-tiger-quar', `${preyList.length} / ${quarSyms.length} Q`);

            const mfePct = (parseFloat(rules.avg_mfe_pct || '0') * 100).toFixed(2);
            const maePct = (parseFloat(rules.avg_mae_pct || '0') * 100).toFixed(2);
            setElText('tiger-distill-mfe-mae', `Avg MFE: +${mfePct}% · MAE: -${maePct}%`);
            setElText('tiger-recycler-meta', `Recycler Autopsies: ${recycler.total_autopsies_logged ?? (d.recent_autopsies || []).length}`);
            setElText(
                'tiger-distill-thresholds',
                `Min Wick: ${rules.calibrated_min_wick_ratio ?? 0.45} · Min CVD: ${rules.calibrated_min_cvd_zscore ?? 2.4}σ`
            );
            const sTp = (parseFloat(rules.calibrated_slow_tp_pct || '0.0080') * 100).toFixed(2);
            const sSl = (parseFloat(rules.calibrated_slow_sl_pct || '0.0055') * 100).toFixed(2);
            setElText('tiger-distill-slow-calib', `Slow TP: +${sTp}% · Slow SL: -${sSl}%`);

            const quarEl = document.getElementById('tiger-distill-quarantined');
            if (quarEl) {
                quarEl.textContent = quarSyms.length > 0 ? quarSyms.join(', ') : 'None (All Clear)';
                quarEl.style.color = quarSyms.length > 0 ? '#f85149' : '#00E676';
            }

            const pillsHost = document.getElementById('tiger-best-and-quarantine-pills');
            if (pillsHost) {
                const bestHtml = bestSyms.map((s) => `<span class="sa-sym-pill is-good">TOP: ${esc(s)}</span>`).join('');
                const quarHtml = quarSyms.map((s) => `<span class="sa-sym-pill is-quar">QUAR: ${esc(s)}</span>`).join('');
                pillsHost.innerHTML = bestHtml + quarHtml;
            }

            // 6. Trade Forensics Table
            const tradesTbody = document.getElementById('tiger-trades-tbody');
            const trades = Array.isArray(d.recent_trades) ? d.recent_trades : [];
            latestTigerTrades = trades;
            setElText('tiger-forensics-count', String(trades.length));

            if (tradesTbody) {
                if (trades.length === 0) {
                    tradesTbody.innerHTML = '<tr><td colspan="11" class="empty-cell">No closed Tiger trades yet in database.</td></tr>';
                } else {
                    tradesTbody.innerHTML = trades
                        .map((t, idx) => {
                            const pnl = parseFloat(t.net_pnl_usd || 0);
                            const pnlColor = pnl >= 0 ? '#3fb950' : '#f85149';
                            const sign = pnl >= 0 ? '+' : '-';
                            return `
                                <tr class="sa-clickable-row" data-tiger-trade-idx="${idx}">
                                    <td style="font-family:var(--font-mono);font-size:11px;color:var(--text-muted);">${esc(t.trade_id)}</td>
                                    <td style="font-weight:800;color:#fff;">${esc(t.symbol)}</td>
                                    <td><span style="color:${t.side === 'BUY' ? '#3fb950' : '#f85149'};font-weight:800;">${esc(t.side)}</span></td>
                                    <td style="font-family:var(--font-mono);font-size:11px;">$${esc(fmtPriceExact(t.entry_price))}</td>
                                    <td style="font-family:var(--font-mono);font-size:11px;">$${esc(fmtPriceExact(t.exit_price))}</td>
                                    <td style="font-family:var(--font-mono);color:#f0b90b;font-weight:700;">$${Number(t.notional_usd || 0).toFixed(2)}</td>
                                    <td style="font-family:var(--font-mono);color:${pnlColor};font-weight:800;">${sign}$${Math.abs(pnl).toFixed(2)}</td>
                                    <td style="font-family:var(--font-mono);color:${pnlColor};font-weight:700;">${pnl >= 0 ? '+' : ''}${(Number(t.net_pnl_pct || 0) * 100).toFixed(2)}%</td>
                                    <td style="font-family:var(--font-mono);color:var(--text-muted);font-size:11px;">${esc(fmtDuration(t.duration_seconds))}</td>
                                    <td style="font-size:11px;color:var(--text-secondary);">${esc(t.exit_reason)}</td>
                                    <td>${t.is_win ? '<span style="background:rgba(0,230,118,0.2);color:#00E676;padding:2px 6px;border-radius:3px;font-weight:800;font-size:10px;">WIN</span>' : '<span style="background:rgba(248,81,73,0.2);color:#f85149;padding:2px 6px;border-radius:3px;font-weight:800;font-size:10px;">LOSS</span>'}</td>
                                </tr>
                            `;
                        })
                        .join('');
                    tradesTbody.querySelectorAll('tr[data-tiger-trade-idx]').forEach((tr) => {
                        tr.addEventListener('click', () => {
                            const i = Number(tr.getAttribute('data-tiger-trade-idx'));
                            if (Number.isFinite(i) && trades[i]) openTigerTradeInspector(trades[i]);
                        });
                    });
                }
                refreshTableEngine('tiger-trades-tbody');
            }

            // 7. Populate Configuration Inputs
            if (d.config) {
                latestTigerConfig = d.config;
                populateTigerConfigInputs(d.config);
            }
        } catch (e) {
            console.warn('Tiger status refresh deferred:', e && e.message ? e.message : e);
        }
    }

    function populateTigerConfigInputs(cfg) {
        if (!cfg) return;
        const of = cfg.orderflow || {};
        const brk = cfg.brackets || {};
        const tmp = cfg.temporal || {};

        const elWick = document.getElementById('input-tiger-wick');
        if (elWick && of.absorption_wick_min_ratio !== undefined) {
            elWick.value = parseFloat(of.absorption_wick_min_ratio);
            setElText('val-tiger-wick', `${Number(elWick.value).toFixed(2)} (${(Number(elWick.value) * 100).toFixed(0)}%)`);
        }

        const elClose = document.getElementById('input-tiger-close-loc');
        if (elClose && of.max_candle_close_loc_pct !== undefined) {
            elClose.value = parseFloat(of.max_candle_close_loc_pct);
            setElText('val-tiger-close-loc', `${Number(elClose.value).toFixed(2)} (${(Number(elClose.value) * 100).toFixed(0)}%)`);
        }

        setElText('tiger-ro-ofi', `OFI ≥ ${of.ofi_threshold ?? '0.38'} · CVD ${of.cvd_divergence_sigma ?? '1.2'}σ`);
        setElText('tiger-ro-temporal', `${tmp.zero_mfe_abort_seconds ?? 30}s MFE / ${tmp.stall_scratch_minutes ?? 12}m Stall`);
        setElText('tiger-sim-guard-summary', `Falling-Knife Guard: ${of.falling_knife_guard_enabled !== false ? 'ON' : 'OFF'}`);

        const chkBtc = document.getElementById('check-tiger-btc-gate');
        if (chkBtc && of.btc_tide_gate_enabled !== undefined) chkBtc.checked = Boolean(of.btc_tide_gate_enabled);

        const elBtcDump = document.getElementById('input-tiger-btc-dump');
        if (elBtcDump && of.btc_1m_dump_threshold_pct !== undefined) {
            elBtcDump.value = (parseFloat(of.btc_1m_dump_threshold_pct) * 100).toFixed(2);
        }

        const elBtcCvd = document.getElementById('input-tiger-btc-cvd');
        if (elBtcCvd && of.btc_cvd_dump_sigma !== undefined) elBtcCvd.value = parseFloat(of.btc_cvd_dump_sigma);

        const chkMacro = document.getElementById('check-tiger-macro-trend');
        if (chkMacro && of.macro_trend_filter_enabled !== undefined) chkMacro.checked = Boolean(of.macro_trend_filter_enabled);

        const elOutlier = document.getElementById('input-tiger-outlier');
        if (elOutlier && of.max_24h_outlier_move_pct !== undefined) {
            elOutlier.value = (parseFloat(of.max_24h_outlier_move_pct) * 100).toFixed(0);
        }

        const chkVolParity = document.getElementById('check-tiger-vol-parity');
        if (chkVolParity && brk.volatility_parity_enabled !== undefined) chkVolParity.checked = Boolean(brk.volatility_parity_enabled);

        const setNum = (id, v) => {
            const el = document.getElementById(id);
            if (el && v !== undefined && v !== null) el.value = parseFloat(v);
        };
        setNum('input-tiger-risk-usd', brk.risk_budget_per_trade_usd);
        setNum('input-tiger-min-notional', brk.min_notional_usd);
        setNum('input-tiger-max-notional', brk.max_notional_usd);

        const elFastTp = document.getElementById('input-tiger-fast-tp');
        if (elFastTp && brk.calibrated_tp_price_pct !== undefined) elFastTp.value = (parseFloat(brk.calibrated_tp_price_pct) * 100).toFixed(2);

        const elFastSl = document.getElementById('input-tiger-fast-sl');
        if (elFastSl && brk.fast_vol_sl_price_pct !== undefined) elFastSl.value = (parseFloat(brk.fast_vol_sl_price_pct) * 100).toFixed(2);

        const elSlowTp = document.getElementById('input-tiger-slow-tp');
        if (elSlowTp && brk.slow_vol_tp_price_pct !== undefined) elSlowTp.value = (parseFloat(brk.slow_vol_tp_price_pct) * 100).toFixed(2);

        const elSlowSl = document.getElementById('input-tiger-slow-sl');
        if (elSlowSl && brk.slow_vol_sl_price_pct !== undefined) elSlowSl.value = (parseFloat(brk.slow_vol_sl_price_pct) * 100).toFixed(2);

        updateTigerSimulator();
    }

    async function saveTigerConfig() {
        try {
            const payload = {
                absorption_wick_min_ratio: String(parseFloat(document.getElementById('input-tiger-wick')?.value || '0.30')),
                max_candle_close_loc_pct: String(parseFloat(document.getElementById('input-tiger-close-loc')?.value || '0.35')),
                btc_tide_gate_enabled: Boolean(document.getElementById('check-tiger-btc-gate')?.checked),
                btc_1m_dump_threshold_pct: String(parseFloat(document.getElementById('input-tiger-btc-dump')?.value || '-0.35') / 100.0),
                btc_cvd_dump_sigma: String(parseFloat(document.getElementById('input-tiger-btc-cvd')?.value || '-2.5')),
                macro_trend_filter_enabled: Boolean(document.getElementById('check-tiger-macro-trend')?.checked),
                max_24h_outlier_move_pct: String(parseFloat(document.getElementById('input-tiger-outlier')?.value || '35') / 100.0),
                volatility_parity_enabled: Boolean(document.getElementById('check-tiger-vol-parity')?.checked),
                risk_budget_per_trade_usd: String(parseFloat(document.getElementById('input-tiger-risk-usd')?.value || '0.60').toFixed(2)),
                min_notional_usd: String(parseFloat(document.getElementById('input-tiger-min-notional')?.value || '20.0').toFixed(2)),
                max_notional_usd: String(parseFloat(document.getElementById('input-tiger-max-notional')?.value || '100.0').toFixed(2)),
                calibrated_tp_price_pct: String((parseFloat(document.getElementById('input-tiger-fast-tp')?.value || '1.20') / 100.0).toFixed(4)),
                fast_vol_sl_price_pct: String((parseFloat(document.getElementById('input-tiger-fast-sl')?.value || '1.10') / 100.0).toFixed(4)),
                slow_vol_tp_price_pct: String((parseFloat(document.getElementById('input-tiger-slow-tp')?.value || '1.20') / 100.0).toFixed(4)),
                slow_vol_sl_price_pct: String((parseFloat(document.getElementById('input-tiger-slow-sl')?.value || '0.70') / 100.0).toFixed(4)),
            };

            const resp = await axios.post('/api/tiger/config', payload);
            if (resp.data && resp.data.success) {
                showScalperToast('Stalking Tiger configuration saved successfully!');
                await loadTigerPage();
                window.dispatchEvent(new CustomEvent('kronos:config-updated', { detail: { botId: 'STALKING_TIGER' } }));
            } else {
                showScalperToast('Failed to save config: ' + (resp.data?.error || 'Unknown'), false);
            }
        } catch (e) {
            showScalperToast('Save error: ' + (e.message || e), false);
        }
    }

    async function forceTigerScan() {
        try {
            showScalperToast('Scanning Binance universe for Hot Prey...');
            const resp = await axios.post('/api/tiger/scan');
            if (resp.data && resp.data.success) {
                showScalperToast(`Scan Complete: Isolated ${resp.data.count || 0} Hot Prey!`);
                loadTigerPage();
            } else {
                showScalperToast('Scan failed: ' + (resp.data?.error || 'Unknown'), false);
            }
        } catch (e) {
            showScalperToast('Scan error: ' + (e.message || e), false);
        }
    }

    async function triggerTigerDistillation() {
        try {
            showScalperToast('Running Tiger autonomous learning distillation...');
            const resp = await axios.post('/api/tiger/distill');
            if (resp.data && resp.data.success) {
                showScalperToast(resp.data.message || 'Distillation complete!');
                loadTigerPage();
            } else {
                showScalperToast(resp.data?.message || 'Distillation: Insufficient trades.', false);
            }
        } catch (e) {
            showScalperToast('Distillation error: ' + (e.message || e), false);
        }
    }

    async function resetTigerQuarantine() {
        try {
            const resp = await axios.post('/api/tiger/reset-quarantine');
            if (resp.data && resp.data.success) {
                showScalperToast('Quarantined symbols & cooldowns reset to clear!');
                loadTigerPage();
            } else {
                showScalperToast('Reset failed: ' + (resp.data?.error || 'Unknown'), false);
            }
        } catch (e) {
            showScalperToast('Reset error: ' + (e.message || e), false);
        }
    }

    // ------------------------------------------------------------------------
    // SUBTAB SWITCHING & INITIALIZATION
    // ------------------------------------------------------------------------
    function switchScalperSubTab(subTab) {
        currentScalperSubTab = subTab === 'lightning' ? 'lightning' : 'tiger';
        try { localStorage.setItem(SUBTAB_STORAGE_KEY, currentScalperSubTab); } catch (_) {}

        const paneTiger = document.getElementById('scalper-pane-tiger');
        const paneLightning = document.getElementById('scalper-pane-lightning');
        const btnTiger = document.getElementById('btn-subtab-tiger');
        const btnLightning = document.getElementById('btn-subtab-lightning');
        const cardTiger = document.getElementById('sa-head-card-tiger');
        const cardLightning = document.getElementById('sa-head-card-lightning');

        if (currentScalperSubTab === 'tiger') {
            if (paneTiger) paneTiger.style.display = 'block';
            if (paneLightning) paneLightning.style.display = 'none';
            if (btnTiger) btnTiger.className = 'scalper-subtab active-tiger';
            if (btnLightning) btnLightning.className = 'scalper-subtab';
            if (cardTiger) cardTiger.classList.add('is-active-tiger');
            if (cardLightning) cardLightning.classList.remove('is-active-lightning');
            loadTigerPage();
        } else {
            if (paneTiger) paneTiger.style.display = 'none';
            if (paneLightning) paneLightning.style.display = 'block';
            if (btnLightning) btnLightning.className = 'scalper-subtab active-lightning';
            if (btnTiger) btnTiger.className = 'scalper-subtab';
            if (cardLightning) cardLightning.classList.add('is-active-lightning');
            if (cardTiger) cardTiger.classList.remove('is-active-tiger');
            loadLightningScalperPage();
        }
    }

    function loadLightningScalperPage() {
        loadScalperConfig();
        loadScalperTelemetry();
        loadScalperRadar();
        loadDistilledRules();
        loadScalperForensics();
    }

    async function loadTigerPage() {
        await loadTigerStatus();
    }

    function loadScalperPage() {
        // Hydrate both heads so the Dual-Head Strip is always accurate
        loadDistilledRules();
        if (currentScalperSubTab === 'tiger') {
            loadTigerPage();
        } else {
            loadLightningScalperPage();
        }
    }

    // Export globals expected by inline HTML handlers & app_router.js
    Object.assign(window, {
        loadScalperConfig,
        saveScalperConfig,
        resetScalperDefaults,
        loadScalperRadar,
        loadScalperStatus,
        loadScalperTelemetry,
        resetScalperSlot,
        loadDistilledRules,
        loadScalperForensics,
        triggerScalperDistillation,
        switchScalperSubTab,
        loadScalperPage,
        loadLightningScalperPage,
        loadTigerPage,
        loadTigerForensics,
        loadTigerStatus,
        populateTigerConfigInputs,
        saveTigerConfig,
        forceTigerScan,
        triggerTigerDistillation,
        resetTigerQuarantine,
    });

    window.addEventListener('kronos:config-updated', (ev) => {
        const botId = ev && ev.detail && ev.detail.botId;
        if (botId === 'LIGHTNING') loadScalperConfig();
        if (botId === 'STALKING_TIGER') loadTigerStatus();
    });

    document.addEventListener('DOMContentLoaded', function () {
        switchScalperSubTab(currentScalperSubTab);
        loadDistilledRules();
        loadTigerStatus();

        const pollFn = () => {
            if (currentScalperSubTab === 'tiger') {
                loadTigerStatus();
            } else {
                loadScalperTelemetry();
            }
        };

        if (window.KronosUI && window.KronosUI.registerPollTask) {
            window.KronosUI.registerPollTask('scalper-telemetry', pollFn, 3000, { viewElId: 'view-scalper' });
        } else {
            setInterval(() => {
                if (!document.hidden && typeof window.currentActiveView !== 'undefined' && window.currentActiveView === 'scalper') {
                    pollFn();
                }
            }, 3000);
        }
    });
})();
