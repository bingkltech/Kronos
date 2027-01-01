/* ============================================================================
 * KRONOS DUAL-COCKPIT SPLIT WORKSPACE & GROUPED TOPBAR DECK
 * - Side-by-side Dual-Pane Resizable Split Mode (Pane A | Splitter | Pane B)
 * - Grouped Topbar Tab Filter (ALL / EXEC / NEON / LABS)
 * - Persists split ratio, focused pane, pane views, & tab group in localStorage
 * ============================================================================ */
(function (global) {
    'use strict';

    const STORAGE_KEY = 'kronos_dual_cockpit_v1';

    const VIEW_CATALOG = [
        { id: 'dashboard', label: 'Macro Dashboard', group: 'EXEC' },
        { id: 'live', label: 'Live Trading', group: 'EXEC' },
        { id: 'bot', label: 'Paper Quant Bot', group: 'EXEC' },
        { id: 'scalper', label: 'Scalping Arena', group: 'EXEC' },
        { id: 'tiger', label: 'Stalking Tiger', group: 'EXEC' },
        { id: 'bot5', label: 'Bot 5 · NEON-5', group: 'NEON' },
        { id: 'bot6', label: 'Bot 6 · NEON-6', group: 'NEON' },
        { id: 'twin-arena', label: 'Twin Arbitrage', group: 'NEON' },
        { id: 'neon', label: 'Neon Foundation', group: 'NEON' },
        { id: 'swarm', label: 'Swarm Deck', group: 'EXEC' },
        { id: 'fleet-matrix', label: 'Fleet & HVN-ABS', group: 'LABS' },
        { id: 'ledger-forensics', label: 'Ledger Forensics', group: 'LABS' },
        { id: 'signal-desk', label: 'Signal Desk', group: 'LABS' },
        { id: 'bot-settings', label: 'Bot Config Base', group: 'LABS' },
        { id: 'intelligence', label: 'Darwin & ALPHA', group: 'LABS' },
        { id: 'model-lab', label: 'Model & Predict Lab', group: 'LABS' },
        { id: 'forecaster', label: 'Neural Forecaster', group: 'LABS' },
    ];

    const state = {
        splitActive: false,
        focusedPane: 'A', // 'A' | 'B'
        paneAView: 'dashboard',
        paneBView: 'signal-desk',
        splitPct: 52,
        tabGroup: 'ALL', // 'ALL' | 'EXEC' | 'NEON' | 'LABS'
    };

    function loadState() {
        try {
            const raw = localStorage.getItem(STORAGE_KEY);
            if (!raw) return;
            const parsed = JSON.parse(raw);
            if (typeof parsed.splitActive === 'boolean') state.splitActive = parsed.splitActive;
            if (parsed.focusedPane === 'A' || parsed.focusedPane === 'B') state.focusedPane = parsed.focusedPane;
            if (parsed.paneAView) state.paneAView = parsed.paneAView;
            if (parsed.paneBView) state.paneBView = parsed.paneBView;
            if (typeof parsed.splitPct === 'number' && parsed.splitPct >= 28 && parsed.splitPct <= 72) {
                state.splitPct = parsed.splitPct;
            }
            if (parsed.tabGroup) state.tabGroup = parsed.tabGroup;
        } catch (_) { }
    }

    function saveState() {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
        } catch (_) { }
    }

    function notifyResize() {
        setTimeout(() => {
            window.dispatchEvent(new Event('resize'));
            if (typeof global.resizeSwarmCanvas === 'function') global.resizeSwarmCanvas();
            if (typeof global.resizeTigerRadarCanvas === 'function') global.resizeTigerRadarCanvas();
            if (typeof global.resizeNeonCandlestickChart === 'function') global.resizeNeonCandlestickChart();
            if (typeof global.resizeTwinArbitrageCharts === 'function') global.resizeTwinArbitrageCharts();
        }, 60);
    }

    function getDomViewId(viewName) {
        return viewName === 'swarm' ? 'dashboard' : viewName;
    }

    function triggerViewLoad(viewName) {
        if (viewName === 'forecaster' && typeof global.enterPureKronosDash === 'function') {
            setTimeout(() => global.enterPureKronosDash(), 30);
        } else if ((viewName === 'dashboard' || viewName === 'swarm') && typeof global.loadMacroOverview === 'function') {
            global.loadMacroOverview();
            if (typeof global.refreshYearlyMatrix === 'function') global.refreshYearlyMatrix(false);
        } else if (viewName === 'bot' && typeof global.loadBotDashboard === 'function') {
            global.loadBotDashboard();
        } else if (viewName === 'live' && typeof global.loadLiveDashboard === 'function') {
            global.loadLiveDashboard();
        } else if (viewName === 'scalper' && typeof global.loadScalperPage === 'function') {
            global.loadScalperPage();
        } else if (viewName === 'tiger') {
            if (typeof global.initTigerRadar === 'function') global.initTigerRadar();
            if (typeof global.fetchTigerRadarData === 'function') global.fetchTigerRadarData();
        } else if (viewName === 'bot5' && typeof global.loadBot5Dashboard === 'function') {
            global.loadBot5Dashboard();
        } else if (viewName === 'bot6' && typeof global.loadBot6Dashboard === 'function') {
            global.loadBot6Dashboard();
        } else if (viewName === 'neon' && typeof global.loadNeonStrategy === 'function') {
            global.loadNeonStrategy();
        } else if (viewName === 'bot-settings' && typeof global.loadUniversalBotSettings === 'function') {
            global.loadUniversalBotSettings();
        } else if (viewName === 'intelligence' && typeof global.loadIntelligenceHub === 'function') {
            global.loadIntelligenceHub();
        } else if (viewName === 'model-lab' && typeof global.loadModelLab === 'function') {
            global.loadModelLab();
        } else if (viewName === 'twin-arena' && typeof global.loadTwinArbitrageStudio === 'function') {
            global.loadTwinArbitrageStudio();
        } else if (viewName === 'fleet-matrix' && typeof global.loadFleetMatrix === 'function') {
            global.loadFleetMatrix();
        } else if (viewName === 'ledger-forensics' && typeof global.loadLedgerForensics === 'function') {
            global.loadLedgerForensics(true);
        } else if (viewName === 'signal-desk' && typeof global.loadSignalDesk === 'function') {
            global.loadSignalDesk();
        }
    }

    function applyDualRatio(pct) {
        const paneA = document.getElementById('kdc-pane-a');
        const paneB = document.getElementById('kdc-pane-b');
        const splitter = document.getElementById('kdc-splitter');
        if (!paneA || !paneB) return;

        if (!state.splitActive) {
            paneA.style.flex = '';
            paneB.style.flex = '';
            return;
        }
        const clamped = Math.max(28, Math.min(72, pct));
        paneA.style.flex = `0 0 calc(${clamped.toFixed(1)}% - 6px)`;
        paneB.style.flex = `1 1 calc(${(100 - clamped).toFixed(1)}% - 6px)`;
        if (splitter) splitter.setAttribute('aria-valuenow', String(Math.round(clamped)));
    }

    function syncDualLayout() {
        const paneA = document.getElementById('kdc-pane-a');
        const paneB = document.getElementById('kdc-pane-b');
        const splitBtn = document.getElementById('topbar-split-btn');
        if (!paneA || !paneB) return;

        document.body.classList.toggle('kdc-split-active', state.splitActive);
        if (splitBtn) splitBtn.classList.toggle('is-active', state.splitActive);

        // First move any .app-view inside paneB back to paneA to normalize DOM ownership
        Array.from(paneB.querySelectorAll(':scope > .app-view')).forEach((el) => {
            paneA.appendChild(el);
        });

        if (!state.splitActive) {
            paneA.classList.remove('is-focused');
            paneB.classList.remove('is-focused');
            applyDualRatio(state.splitPct);
            const focusedView = state.focusedPane === 'B' ? state.paneBView : state.paneAView;
            if (typeof global._nativeSwitchAppView === 'function') {
                global._nativeSwitchAppView(focusedView);
            }
            notifyResize();
            return;
        }

        // Prevent identical views in both panes
        if (getDomViewId(state.paneAView) === getDomViewId(state.paneBView)) {
            state.paneBView = getDomViewId(state.paneAView) === 'signal-desk' ? 'bot5' : 'signal-desk';
        }

        const domA = getDomViewId(state.paneAView);
        const domB = getDomViewId(state.paneBView);

        document.querySelectorAll('.app-view').forEach((el) => {
            el.style.display = 'none';
        });

        const viewAEl = document.getElementById(`view-${domA}`);
        const viewBEl = document.getElementById(`view-${domB}`);

        if (viewAEl) {
            paneA.appendChild(viewAEl);
            viewAEl.style.display = 'block';
        }
        if (viewBEl) {
            paneB.appendChild(viewBEl);
            viewBEl.style.display = 'block';
        }

        paneA.classList.toggle('is-focused', state.focusedPane === 'A');
        paneB.classList.toggle('is-focused', state.focusedPane === 'B');

        document.querySelectorAll('.nav-tab').forEach((el) => el.classList.remove('active'));
        const tabA = document.getElementById(`tab-${state.paneAView}`);
        const tabB = document.getElementById(`tab-${state.paneBView}`);
        if (tabA) tabA.classList.add('active');
        if (tabB) tabB.classList.add('active');

        const selA = document.getElementById('kdc-select-a');
        const selB = document.getElementById('kdc-select-b');
        if (selA) selA.value = state.paneAView;
        if (selB) selB.value = state.paneBView;

        const pillA = document.getElementById('kdc-pill-a');
        const pillB = document.getElementById('kdc-pill-b');
        if (pillA) pillA.classList.toggle('is-focused', state.focusedPane === 'A');
        if (pillB) pillB.classList.toggle('is-focused', state.focusedPane === 'B');

        applyDualRatio(state.splitPct);
        triggerViewLoad(state.paneAView);
        triggerViewLoad(state.paneBView);
        notifyResize();
    }

    global.toggleDualCockpitMode = function (force) {
        state.splitActive = typeof force === 'boolean' ? force : !state.splitActive;
        if (state.splitActive && typeof global.currentActiveView === 'string') {
            state.paneAView = global.currentActiveView;
        }
        saveState();
        syncDualLayout();
        if (typeof global.showKronosToast === 'function') {
            global.showKronosToast(
                state.splitActive
                    ? `Dual-Cockpit Split Mode ON (${state.paneAView} | ${state.paneBView})`
                    : 'Single-Cockpit Mode restored.',
                'info',
                2200
            );
        }
    };

    global.focusDualPane = function (pane) {
        if (pane !== 'A' && pane !== 'B') return;
        state.focusedPane = pane;
        saveState();
        const paneA = document.getElementById('kdc-pane-a');
        const paneB = document.getElementById('kdc-pane-b');
        const pillA = document.getElementById('kdc-pill-a');
        const pillB = document.getElementById('kdc-pill-b');
        if (paneA) paneA.classList.toggle('is-focused', pane === 'A');
        if (paneB) paneB.classList.toggle('is-focused', pane === 'B');
        if (pillA) pillA.classList.toggle('is-focused', pane === 'A');
        if (pillB) pillB.classList.toggle('is-focused', pane === 'B');
    };

    global.setDualPaneView = function (pane, viewName) {
        if (!viewName) return;
        if (pane === 'A') state.paneAView = viewName;
        else state.paneBView = viewName;
        state.focusedPane = pane;
        saveState();
        syncDualLayout();
    };

    global.swapDualPanes = function () {
        const tmp = state.paneAView;
        state.paneAView = state.paneBView;
        state.paneBView = tmp;
        state.focusedPane = state.focusedPane === 'A' ? 'B' : 'A';
        saveState();
        syncDualLayout();
    };

    global.maximizeDualPane = function (pane) {
        state.focusedPane = pane;
        state.splitActive = false;
        saveState();
        syncDualLayout();
    };

    global.getVisibleAppViews = function () {
        if (state.splitActive) {
            return Array.from(new Set([state.paneAView, state.paneBView]));
        }
        return [typeof global.currentActiveView === 'string' ? global.currentActiveView : 'dashboard'];
    };

    // Grouped Topbar Tab Filter
    global.setTopbarTabGroup = function (groupName) {
        state.tabGroup = groupName || 'ALL';
        saveState();
        document.querySelectorAll('.kdc-tab-filter-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-tab-group') === state.tabGroup);
        });
        const map = new Map(VIEW_CATALOG.map((v) => [v.id, v.group]));
        document.querySelectorAll('.nav-tabs .nav-tab').forEach((tab) => {
            const id = (tab.id || '').replace(/^tab-/, '');
            const grp = map.get(id) || 'LABS';
            const show = state.tabGroup === 'ALL' || grp === state.tabGroup;
            tab.classList.toggle('kdc-tab-hidden', !show);
        });
    };

    function populatePaneSelects() {
        const opts = VIEW_CATALOG.map(
            (v) => `<option value="${v.id}">${v.label}</option>`
        ).join('');
        ['kdc-select-a', 'kdc-select-b'].forEach((id) => {
            const el = document.getElementById(id);
            if (el) el.innerHTML = opts;
        });
    }

    function initDualSplitter() {
        const stage = document.getElementById('kdc-stage');
        const splitter = document.getElementById('kdc-splitter');
        if (!stage || !splitter || splitter.dataset.bound === 'true') return;
        splitter.dataset.bound = 'true';

        let dragging = false;
        splitter.addEventListener('pointerdown', (e) => {
            if (e.button !== 0 || !state.splitActive) return;
            dragging = true;
            splitter.classList.add('is-dragging');
            document.body.classList.add('is-panning');
            try { splitter.setPointerCapture(e.pointerId); } catch (_) { }
            e.preventDefault();
        });

        splitter.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const rect = stage.getBoundingClientRect();
            if (rect.width <= 0) return;
            const pct = Math.max(28, Math.min(72, ((e.clientX - rect.left) / rect.width) * 100));
            state.splitPct = Number(pct.toFixed(1));
            applyDualRatio(state.splitPct);
            notifyResize();
        });

        const endDrag = () => {
            if (!dragging) return;
            dragging = false;
            splitter.classList.remove('is-dragging');
            document.body.classList.remove('is-panning');
            saveState();
            notifyResize();
        };
        splitter.addEventListener('pointerup', endDrag);
        splitter.addEventListener('pointercancel', endDrag);

        splitter.addEventListener('dblclick', () => {
            state.splitPct = 50;
            applyDualRatio(50);
            saveState();
            notifyResize();
        });

        splitter.addEventListener('keydown', (e) => {
            if (!state.splitActive) return;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                e.preventDefault();
                state.splitPct = Math.max(28, Math.min(72, state.splitPct + (e.key === 'ArrowLeft' ? -3 : 3)));
                applyDualRatio(state.splitPct);
                saveState();
                notifyResize();
            }
        });
    }

    function hookAppRouter() {
        if (typeof global.switchAppView === 'function' && !global._nativeSwitchAppView) {
            global._nativeSwitchAppView = global.switchAppView;
            global.switchAppView = function (viewName) {
                if (state.splitActive) {
                    global.setDualPaneView(state.focusedPane, viewName);
                    return;
                }
                state.paneAView = viewName;
                saveState();
                return global._nativeSwitchAppView(viewName);
            };
        }
    }

    function initDualCockpitFrame() {
        loadState();
        populatePaneSelects();
        initDualSplitter();
        hookAppRouter();
        global.setTopbarTabGroup(state.tabGroup);

        const paneA = document.getElementById('kdc-pane-a');
        const paneB = document.getElementById('kdc-pane-b');
        if (paneA) paneA.addEventListener('pointerdown', () => state.splitActive && global.focusDualPane('A'));
        if (paneB) paneB.addEventListener('pointerdown', () => state.splitActive && global.focusDualPane('B'));

        if (state.splitActive) {
            syncDualLayout();
        }

        document.addEventListener('keydown', (e) => {
            if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'v') {
                e.preventDefault();
                global.toggleDualCockpitMode();
            }
        });
    }

    global.resetDualCockpitFrame = function () {
        try { localStorage.removeItem(STORAGE_KEY); } catch (_) { }
        state.splitActive = false;
        state.focusedPane = 'A';
        state.paneAView = 'dashboard';
        state.paneBView = 'signal-desk';
        state.splitPct = 52;
        state.tabGroup = 'ALL';
        global.setTopbarTabGroup('ALL');
        syncDualLayout();
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initDualCockpitFrame);
    } else {
        initDualCockpitFrame();
    }
})(window);
