/**
 * ============================================================================
 * KRONOS WORKSPACE INTERACTIONS ENGINE (v2 — Universal Frame Architecture)
 * Provides:
 *  1. Draggable & reorderable cards/panels across all views (with localStorage)
 *  2. Universal Drag-Left / Drag-Right Resizable Split Panes (persisted)
 *  3. Collapsible Panels & Collapsible Docked Command/Health Rail (persisted)
 *  4. Click-and-drag horizontal panning on wide tables, matrices, & strips
 *  5. UI Density Modes (institutional / compact / ultra)
 *  6. Slide-Over Quick-Inspect Drawer & Ctrl+K Global Command Palette
 *  7. Live Backend Wiring for /api/health, /api/recycler/status, /api/system/hygiene
 * ============================================================================
 */

(function () {
    'use strict';

    const LAYOUT_STORAGE_KEY = 'kronos_workspace_layout_v1';

    // ------------------------------------------------------------------------
    // 1. NON-BLOCKING TOAST NOTIFICATION HELPER
    // ------------------------------------------------------------------------
    function showKronosToast(message, type = 'info', durationMs = 2800) {
        const container = document.getElementById('status-container');
        if (!container) return;
        const el = document.createElement('div');
        el.className = `kronos-toast ${type}`;
        el.textContent = message;
        container.appendChild(el);
        setTimeout(() => {
            el.style.opacity = '0';
            el.style.transform = 'translateY(6px)';
            el.style.transition = 'opacity 0.2s ease, transform 0.2s ease';
            setTimeout(() => el.remove(), 220);
        }, durationMs);
    }
    window.showKronosToast = showKronosToast;

    window.copyTextWithToast = function (elementId, label = 'Value') {
        const el = document.getElementById(elementId);
        if (!el) return;
        const text = el.textContent.trim();
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text)
                .then(() => showKronosToast(`${label} copied: ${text}`, 'success'))
                .catch(() => showKronosToast(`Copy failed for ${text}`, 'error'));
        } else {
            showKronosToast(`${label}: ${text}`, 'info');
        }
    };

    // ------------------------------------------------------------------------
    // 2. PERSISTENT LAYOUT STORAGE HELPERS
    // ------------------------------------------------------------------------
    function loadSavedLayout() {
        try {
            const raw = localStorage.getItem(LAYOUT_STORAGE_KEY);
            return raw ? JSON.parse(raw) : {};
        } catch (e) {
            return {};
        }
    }

    function updateSavedLayout(mutator) {
        try {
            const state = loadSavedLayout();
            mutator(state);
            localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(state));
        } catch (e) {
            // Ignore storage quota errors
        }
    }

    function saveGroupOrder(groupId, container) {
        updateSavedLayout((state) => {
            const ids = Array.from(container.children)
                .filter((el) => el.hasAttribute('data-drag-item'))
                .map((el) => el.getAttribute('data-drag-item'));
            state[groupId] = ids;
        });
    }

    function restoreGroupOrder(groupId, container) {
        const state = loadSavedLayout();
        const savedIds = state[groupId];
        if (!Array.isArray(savedIds) || savedIds.length === 0) return;

        const itemsById = new Map();
        Array.from(container.children).forEach((child) => {
            const id = child.getAttribute('data-drag-item');
            if (id) itemsById.set(id, child);
        });

        savedIds.forEach((id) => {
            const el = itemsById.get(id);
            if (el) {
                container.appendChild(el);
                itemsById.delete(id);
            }
        });

        itemsById.forEach((el) => container.appendChild(el));
    }

    function keepSplitHandleCentered(container) {
        const handle = container.querySelector(':scope > .kronos-split-handle');
        if (!handle) return;
        const panes = Array.from(container.children).filter((el) => el !== handle);
        if (panes.length >= 2) {
            container.insertBefore(handle, panes[1]);
        }
    }

    // ------------------------------------------------------------------------
    // 3. DRAGGABLE & REORDERABLE CARDS / PANELS ENGINE
    // ------------------------------------------------------------------------
    const GRIP_SVG = `<svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
        <circle cx="3.5" cy="2.5" r="1.1"></circle><circle cx="8.5" cy="2.5" r="1.1"></circle>
        <circle cx="3.5" cy="6" r="1.1"></circle><circle cx="8.5" cy="6" r="1.1"></circle>
        <circle cx="3.5" cy="9.5" r="1.1"></circle><circle cx="8.5" cy="9.5" r="1.1"></circle>
    </svg>`;

    const CHEVRON_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="4 6 8 10 12 6"></polyline>
    </svg>`;

    let activeDragItem = null;
    let activeDragGroup = null;

    function injectDragHandle(item) {
        if (item.querySelector(':scope > .panel-header .drag-handle, :scope > .card-header .drag-handle, :scope > .tiger-card-header .drag-handle, :scope > .ym-header .drag-handle')) {
            return;
        }

        const handle = document.createElement('span');
        handle.className = 'drag-handle';
        handle.title = 'Drag to reorder';
        handle.innerHTML = GRIP_SVG;

        const panelHeaderLeft = item.querySelector(':scope > .panel-header .panel-header-left');
        const panelHeader = item.querySelector(':scope > .panel-header');
        const cardHeader = item.querySelector(':scope > .card-header');
        const tigerHeader = item.querySelector(':scope > .tiger-card-header');
        const ymHeader = item.querySelector(':scope > .ym-header');

        if (panelHeaderLeft) {
            panelHeaderLeft.insertBefore(handle, panelHeaderLeft.firstChild);
        } else if (panelHeader) {
            const wrapper = document.createElement('div');
            wrapper.className = 'panel-header-left';
            if (panelHeader.firstElementChild) {
                const first = panelHeader.firstElementChild;
                panelHeader.insertBefore(wrapper, first);
                wrapper.appendChild(handle);
                wrapper.appendChild(first);
            } else {
                panelHeader.insertBefore(handle, panelHeader.firstChild);
            }
        } else if (tigerHeader) {
            const title = tigerHeader.firstElementChild;
            if (title) {
                title.insertBefore(handle, title.firstChild);
            } else {
                tigerHeader.insertBefore(handle, tigerHeader.firstChild);
            }
        } else if (ymHeader) {
            const titleGroup = ymHeader.querySelector('.ym-title-group');
            if (titleGroup) {
                const row = document.createElement('div');
                row.style.display = 'flex';
                row.style.alignItems = 'center';
                row.style.gap = '8px';
                ymHeader.insertBefore(row, titleGroup);
                row.appendChild(handle);
                row.appendChild(titleGroup);
            }
        } else if (cardHeader) {
            cardHeader.insertBefore(handle, cardHeader.firstChild);
        } else {
            item.style.position = 'relative';
            handle.style.position = 'absolute';
            handle.style.top = '6px';
            handle.style.right = '6px';
            item.appendChild(handle);
        }

        const allowWholeCardDrag = item.classList.contains('metric-card') || item.classList.contains('gate-card');

        item.addEventListener('pointerdown', (e) => {
            if (e.target.closest('button, input, select, textarea, a, .ym-seg-btn')) {
                item.setAttribute('draggable', 'false');
                return;
            }
            if (allowWholeCardDrag || e.target.closest('.drag-handle')) {
                item.setAttribute('draggable', 'true');
            } else {
                item.setAttribute('draggable', 'false');
            }
        });

        item.addEventListener('pointerup', () => {
            item.setAttribute('draggable', 'false');
        });
    }

    function initDraggableGroups() {
        const groups = document.querySelectorAll('[data-drag-group]');
        groups.forEach((container) => {
            const groupId = container.getAttribute('data-drag-group');
            if (!groupId) return;

            const defaultOrder = Array.from(container.children)
                .filter((el) => el.hasAttribute('data-drag-item'))
                .map((el) => el.getAttribute('data-drag-item'));
            container.dataset.defaultOrder = JSON.stringify(defaultOrder);

            restoreGroupOrder(groupId, container);

            Array.from(container.children).forEach((item) => {
                if (!item.hasAttribute('data-drag-item')) return;
                item.setAttribute('draggable', 'false');
                injectDragHandle(item);

                item.addEventListener('dragstart', (e) => {
                    if (item.getAttribute('draggable') !== 'true') {
                        e.preventDefault();
                        return;
                    }
                    activeDragItem = item;
                    activeDragGroup = groupId;
                    item.classList.add('is-dragging');
                    e.dataTransfer.effectAllowed = 'move';
                    try {
                        e.dataTransfer.setData('text/plain', item.getAttribute('data-drag-item') || '');
                    } catch (err) { }
                });

                item.addEventListener('dragend', () => {
                    item.classList.remove('is-dragging');
                    item.setAttribute('draggable', 'false');
                    container.querySelectorAll('.drag-over-target').forEach((el) => el.classList.remove('drag-over-target'));
                    if (activeDragItem && activeDragGroup === groupId) {
                        keepSplitHandleCentered(container);
                        saveGroupOrder(groupId, container);
                        setTimeout(() => {
                            window.dispatchEvent(new Event('resize'));
                            if (typeof window.resizeSwarmCanvas === 'function') window.resizeSwarmCanvas();
                        }, 60);
                    }
                    activeDragItem = null;
                    activeDragGroup = null;
                });

                item.addEventListener('dragover', (e) => {
                    if (!activeDragItem || activeDragGroup !== groupId || activeDragItem === item) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    item.classList.add('drag-over-target');
                });

                item.addEventListener('dragleave', () => {
                    item.classList.remove('drag-over-target');
                });

                item.addEventListener('drop', (e) => {
                    if (!activeDragItem || activeDragGroup !== groupId || activeDragItem === item) return;
                    e.preventDefault();
                    item.classList.remove('drag-over-target');

                    const children = Array.from(container.children);
                    const fromIdx = children.indexOf(activeDragItem);
                    const toIdx = children.indexOf(item);
                    if (fromIdx < 0 || toIdx < 0) return;

                    if (fromIdx < toIdx) {
                        container.insertBefore(activeDragItem, item.nextSibling);
                    } else {
                        container.insertBefore(activeDragItem, item);
                    }
                    keepSplitHandleCentered(container);
                    saveGroupOrder(groupId, container);
                });
            });
        });
    }

    // ------------------------------------------------------------------------
    // 4. COLLAPSIBLE PANELS (WITH LOCALSTORAGE PERSISTENCE)
    // ------------------------------------------------------------------------
    function initCollapsiblePanels() {
        const saved = loadSavedLayout();
        const collapsedSet = new Set(Array.isArray(saved.collapsed) ? saved.collapsed : []);

        document.querySelectorAll('[data-collapsible="true"]').forEach((panel, idx) => {
            const panelKey = panel.getAttribute('data-drag-item') || panel.id || `panel-${idx}`;
            panel.dataset.collapseKey = panelKey;
            if (collapsedSet.has(panelKey)) {
                panel.classList.add('is-collapsed');
            }

            const header = panel.querySelector(':scope > .panel-header');
            if (!header || header.querySelector('.panel-collapse-btn')) return;

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'panel-collapse-btn';
            btn.title = 'Collapse / Expand section';
            btn.setAttribute('aria-label', 'Toggle section visibility');
            btn.setAttribute('aria-expanded', panel.classList.contains('is-collapsed') ? 'false' : 'true');
            btn.innerHTML = CHEVRON_SVG;

            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const isCollapsed = panel.classList.toggle('is-collapsed');
                btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
                updateSavedLayout((st) => {
                    const list = new Set(Array.isArray(st.collapsed) ? st.collapsed : []);
                    if (isCollapsed) list.add(panelKey);
                    else list.delete(panelKey);
                    st.collapsed = Array.from(list);
                });
                setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
            });

            let actions = header.querySelector(':scope > .panel-header-actions');
            if (!actions) {
                actions = document.createElement('div');
                actions.className = 'panel-header-actions';
                header.appendChild(actions);
            }
            actions.appendChild(btn);
        });
    }

    // ------------------------------------------------------------------------
    // 5. CLICK-AND-DRAG HORIZONTAL PANNING ON TABLES, MATRICES & STRIPS
    // ------------------------------------------------------------------------
    function bindPannableElement(el) {
        if (el.dataset.panBound === 'true') return;
        el.dataset.panBound = 'true';

        let isDown = false;
        let hasDragged = false;
        let startX = 0;
        let startScrollLeft = 0;

        el.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            if (e.target.closest('button, a, input, select, textarea, .drag-handle, .kronos-split-handle')) return;
            if (el.scrollWidth <= el.clientWidth + 2) return;

            isDown = true;
            hasDragged = false;
            startX = e.pageX;
            startScrollLeft = el.scrollLeft;
        });

        window.addEventListener('mousemove', (e) => {
            if (!isDown) return;
            const dx = e.pageX - startX;
            if (!hasDragged && Math.abs(dx) > 5) {
                hasDragged = true;
                el.classList.add('is-panning');
            }
            if (hasDragged) {
                e.preventDefault();
                el.scrollLeft = startScrollLeft - dx * 1.15;
            }
        });

        window.addEventListener('mouseup', () => {
            if (!isDown) return;
            isDown = false;
            if (hasDragged) {
                el.classList.remove('is-panning');
                const blockClick = (ev) => {
                    ev.stopPropagation();
                    ev.preventDefault();
                };
                el.addEventListener('click', blockClick, { capture: true, once: true });
                setTimeout(() => el.removeEventListener('click', blockClick, { capture: true }), 40);
            }
            hasDragged = false;
        });
    }

    function initPannableSurfaces() {
        const selectors = '[data-pannable="x"], .table-scroll-wrap, .ym-scroll-wrap, .workspace-status-strip, .nav-tabs';
        document.querySelectorAll(selectors).forEach(bindPannableElement);
    }

    // ------------------------------------------------------------------------
    // 6. UNIVERSAL RESIZABLE SPLIT PANES (DRAG LEFT/RIGHT + PERSISTENCE)
    // ------------------------------------------------------------------------
    function applySplitRatio(container, pct, save = false) {
        const paneId = container.getAttribute('data-split-pane');
        const clamped = Math.max(22, Math.min(78, Number(pct)));
        const handle = container.querySelector(':scope > .kronos-split-handle');
        const panes = Array.from(container.children).filter((el) => el !== handle);
        if (panes.length < 2) return;

        // Account for 12px handle width cleanly using calc()
        panes[0].style.flex = `0 0 calc(${clamped.toFixed(2)}% - 6px)`;
        panes[1].style.flex = `1 1 calc(${(100 - clamped).toFixed(2)}% - 6px)`;
        if (handle) {
            handle.setAttribute('aria-valuenow', String(Math.round(clamped)));
        }

        if (save && paneId) {
            updateSavedLayout((st) => {
                if (!st.splits || typeof st.splits !== 'object') st.splits = {};
                st.splits[paneId] = Number(clamped.toFixed(2));
            });
        }
    }

    function initUniversalSplitPanes() {
        const saved = loadSavedLayout();
        const savedSplits = (saved && saved.splits) || {};

        document.querySelectorAll('[data-split-pane]').forEach((container) => {
            if (container.dataset.splitBound === 'true') return;
            const paneId = container.getAttribute('data-split-pane');
            const children = Array.from(container.children);
            if (children.length < 2 || !paneId) return;

            container.dataset.splitBound = 'true';
            container.classList.add('is-split-ready');
            children[0].classList.add('kronos-split-pane');
            children[1].classList.add('kronos-split-pane');

            const handle = document.createElement('div');
            handle.className = 'kronos-split-handle';
            handle.setAttribute('role', 'separator');
            handle.setAttribute('aria-orientation', 'vertical');
            handle.setAttribute('aria-valuemin', '22');
            handle.setAttribute('aria-valuemax', '78');
            handle.setAttribute('tabindex', '0');
            handle.title = 'Drag left/right to resize panes · Double-click to reset';

            container.insertBefore(handle, children[1]);

            const defaultPct = Number(container.getAttribute('data-split-default') || 50);
            const initialPct = typeof savedSplits[paneId] === 'number' ? savedSplits[paneId] : defaultPct;
            applySplitRatio(container, initialPct, false);

            let dragging = false;
            handle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0) return;
                dragging = true;
                handle.classList.add('is-dragging');
                document.body.classList.add('is-panning');
                if (handle.setPointerCapture) {
                    try { handle.setPointerCapture(e.pointerId); } catch (_) {}
                }
                e.preventDefault();
            });

            window.addEventListener('pointermove', (e) => {
                if (!dragging) return;
                const rect = container.getBoundingClientRect();
                if (rect.width <= 0) return;
                const pct = ((e.clientX - rect.left) / rect.width) * 100;
                applySplitRatio(container, pct, false);
                if (typeof window.resizeNeonCandlestickChart === 'function') {
                    window.resizeNeonCandlestickChart();
                }
                if (typeof window.resizeTwinArbitrageCharts === 'function') {
                    window.resizeTwinArbitrageCharts();
                }
                if (typeof window.resizeTigerRadarCanvas === 'function') {
                    window.resizeTigerRadarCanvas();
                }
            });

            window.addEventListener('pointerup', (e) => {
                if (!dragging) return;
                dragging = false;
                handle.classList.remove('is-dragging');
                document.body.classList.remove('is-panning');
                const rect = container.getBoundingClientRect();
                if (rect.width > 0) {
                    const pct = ((e.clientX - rect.left) / rect.width) * 100;
                    applySplitRatio(container, pct, true);
                }
                if (typeof window.resizeTigerRadarCanvas === 'function') {
                    window.resizeTigerRadarCanvas();
                }
                setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
            });

            handle.addEventListener('dblclick', () => {
                applySplitRatio(container, defaultPct, true);
                if (typeof window.resizeTigerRadarCanvas === 'function') {
                    window.resizeTigerRadarCanvas();
                }
                setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
                showKronosToast('Split pane ratio reset to default.', 'info', 1800);
            });

            handle.addEventListener('keydown', (e) => {
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
                e.preventDefault();
                const current = Number(handle.getAttribute('aria-valuenow') || defaultPct);
                const step = e.shiftKey ? 5 : 2;
                const next = e.key === 'ArrowLeft' ? current - step : current + step;
                applySplitRatio(container, next, true);
                if (typeof window.resizeTigerRadarCanvas === 'function') {
                    window.resizeTigerRadarCanvas();
                }
                window.dispatchEvent(new Event('resize'));
            });
        });
    }

    // ------------------------------------------------------------------------
    // 7. STALKING TIGER RESIZABLE VERTICAL SPLITTER (WITH PERSISTENCE)
    // ------------------------------------------------------------------------
    function initTigerSplitter() {
        const splitter = document.getElementById('tiger-v-splitter');
        const grid = document.getElementById('tiger-main-grid');
        const leftPane = document.getElementById('tiger-radar-pane');
        const rightPane = document.getElementById('tiger-tactical-pane');
        if (!splitter || !grid || !leftPane || !rightPane) return;

        const saved = loadSavedLayout();
        const savedPct = saved.splits && saved.splits['tiger-v-splitter'];
        if (typeof savedPct === 'number') {
            leftPane.style.flex = `0 0 ${savedPct.toFixed(1)}%`;
            rightPane.style.flex = `1 1 ${(100 - savedPct).toFixed(1)}%`;
        }

        let isResizing = false;
        let lastPct = typeof savedPct === 'number' ? savedPct : 54;

        splitter.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            isResizing = true;
            splitter.classList.add('dragging');
            document.body.classList.add('is-panning');
            e.preventDefault();
        });

        window.addEventListener('mousemove', (e) => {
            if (!isResizing) return;
            const rect = grid.getBoundingClientRect();
            const offsetX = e.clientX - rect.left;
            const totalW = rect.width;
            if (totalW <= 0) return;

            lastPct = Math.max(36, Math.min(72, (offsetX / totalW) * 100));
            leftPane.style.flex = `0 0 ${lastPct.toFixed(1)}%`;
            rightPane.style.flex = `1 1 ${(100 - lastPct).toFixed(1)}%`;

            if (typeof window.resizeTigerRadarCanvas === 'function') {
                window.resizeTigerRadarCanvas();
            }
        });

        window.addEventListener('mouseup', () => {
            if (!isResizing) return;
            isResizing = false;
            splitter.classList.remove('dragging');
            document.body.classList.remove('is-panning');
            updateSavedLayout((st) => {
                if (!st.splits || typeof st.splits !== 'object') st.splits = {};
                st.splits['tiger-v-splitter'] = Number(lastPct.toFixed(1));
            });
            if (typeof window.resizeTigerRadarCanvas === 'function') {
                window.resizeTigerRadarCanvas();
            }
        });
    }

    // ------------------------------------------------------------------------
    // 8. UI DENSITY MODE SWITCHER
    // ------------------------------------------------------------------------
    const DENSITY_MODES = ['institutional', 'compact', 'ultra'];

    function applyDensityMode(mode) {
        const clean = DENSITY_MODES.includes(mode) ? mode : 'institutional';
        document.documentElement.setAttribute('data-density', clean);
        const btn = document.getElementById('topbar-density-btn');
        if (btn) {
            const label = clean === 'ultra' ? 'ULTRA' : clean === 'compact' ? 'COMPACT' : 'STD';
            btn.textContent = `DENSITY: ${label}`;
        }
    }

    function initDensityMode() {
        const saved = loadSavedLayout();
        applyDensityMode(saved.density || 'institutional');
    }

    window.cycleDensityMode = function () {
        const current = document.documentElement.getAttribute('data-density') || 'institutional';
        const idx = DENSITY_MODES.indexOf(current);
        const next = DENSITY_MODES[(idx + 1) % DENSITY_MODES.length];
        applyDensityMode(next);
        updateSavedLayout((st) => { st.density = next; });
        showKronosToast(`Table & panel density: ${next.toUpperCase()}`, 'info', 1800);
        setTimeout(() => window.dispatchEvent(new Event('resize')), 40);
    };

    // ------------------------------------------------------------------------
    // 9. COLLAPSIBLE COMMAND & TELEMETRY SIDEBAR RAIL (/api/health, /api/recycler/status, /api/system/hygiene)
    // ------------------------------------------------------------------------
    function syncRailActiveView(viewName) {
        document.querySelectorAll('[data-rail-view]').forEach((btn) => {
            btn.classList.toggle('is-active', btn.getAttribute('data-rail-view') === viewName);
        });
    }
    window.syncKronosRailActiveView = syncRailActiveView;

    window.toggleCommandRail = function () {
        const rail = document.getElementById('kronos-command-rail');
        if (!rail) return;
        const collapsed = rail.classList.toggle('is-collapsed');
        updateSavedLayout((st) => { st.railCollapsed = collapsed; });
        setTimeout(() => {
            window.dispatchEvent(new Event('resize'));
            if (typeof window.resizeSwarmCanvas === 'function') window.resizeSwarmCanvas();
            if (typeof window.resizeTigerRadarCanvas === 'function') window.resizeTigerRadarCanvas();
        }, 210);
    };

    async function refreshCommandRailTelemetry() {
        if (typeof axios === 'undefined') return;
        const set = (id, text) => {
            const el = document.getElementById(id);
            if (el) el.textContent = text;
        };

        try {
            const [healthResp, recResp, hygResp] = await Promise.all([
                axios.get('/api/health', { timeout: 5000 }).catch(() => null),
                axios.get('/api/recycler/status', { timeout: 5000 }).catch(() => null),
                axios.get('/api/system/hygiene?dry_run=true', { timeout: 5000 }).catch(() => null),
            ]);

            if (healthResp && healthResp.data) {
                const h = healthResp.data;
                set('rail-health-status', String(h.status || 'ok').toUpperCase());
                set('rail-health-instance', String(h.instance_tag || 'PC'));
                set('rail-health-state', String(h.bot_state || 'STANDBY'));
                set('rail-health-ts', String(h.timestamp_utc || '').slice(11, 19) + 'Z');
            }

            if (recResp && recResp.data) {
                const r = recResp.data;
                set('rail-rec-quarantined', String(r.quarantined_count ?? 0));
                set('rail-rec-autopsies', String(r.total_autopsies_logged ?? 0));
                set('rail-rec-evals', String(Array.isArray(r.active_evaluations) ? r.active_evaluations.length : 0));
            }

            if (hygResp && hygResp.data && hygResp.data.summary) {
                const s = hygResp.data.summary;
                set('rail-hyg-status', String(s.status || 'CLEAN'));
                set('rail-hyg-reclaimed', `${s.reclaimed_mb ?? 0} MB`);
            }
        } catch (_) {
            // Keep telemetry silent on transient hiccups
        }
    }

    window.runSystemHygiene = async function (dryRun) {
        if (typeof axios === 'undefined') return;
        try {
            const url = dryRun ? '/api/system/hygiene?dry_run=true' : '/api/system/hygiene';
            const resp = dryRun ? await axios.get(url) : await axios.post(url, {});
            const d = resp.data || {};
            const sum = d.summary || {};
            const msg = dryRun
                ? `Hygiene dry-run: ${sum.status || 'CLEAN'} (${sum.reclaimed_mb ?? 0} MB reclaimable)`
                : `Hygiene executed: ${sum.status || 'CLEAN'} · Reclaimed ${sum.reclaimed_mb ?? 0} MB`;
            showKronosToast(msg, 'success');
            refreshCommandRailTelemetry();
        } catch (err) {
            showKronosToast('Hygiene check failed', 'error');
        }
    };

    function initCommandRail() {
        const rail = document.getElementById('kronos-command-rail');
        if (!rail) return;
        const saved = loadSavedLayout();
        if (saved.railCollapsed === true) {
            rail.classList.add('is-collapsed');
        }
        refreshCommandRailTelemetry();
        if (window.KronosUI && typeof window.KronosUI.registerPollTask === 'function') {
            window.KronosUI.registerPollTask('command-rail-telemetry', refreshCommandRailTelemetry, 10000);
        }
    }

    // ------------------------------------------------------------------------
    // 10. SLIDE-OVER QUICK-INSPECT DRAWER
    // ------------------------------------------------------------------------
    function esc(str) {
        return window.KronosUI ? window.KronosUI.escapeHtml(str) : String(str ?? '');
    }

    window.closeKronosInspector = function () {
        const drawer = document.getElementById('kronos-inspect-drawer');
        const backdrop = document.getElementById('kronos-drawer-backdrop');
        if (drawer) drawer.classList.remove('is-open');
        if (backdrop) backdrop.classList.remove('is-open');
    };

    window.openKronosInspector = function (opts) {
        const cfg = opts || {};
        const drawer = document.getElementById('kronos-inspect-drawer');
        const backdrop = document.getElementById('kronos-drawer-backdrop');
        if (!drawer || !backdrop) return;

        const eyebrowEl = document.getElementById('kronos-drawer-eyebrow');
        const titleEl = document.getElementById('kronos-drawer-title');
        const bodyEl = document.getElementById('kronos-drawer-body');
        const footerEl = document.getElementById('kronos-drawer-footer');

        if (eyebrowEl) eyebrowEl.textContent = cfg.eyebrow || 'TELEMETRY INSPECTOR';
        if (titleEl) titleEl.textContent = cfg.title || 'Record Detail';

        if (bodyEl) {
            const fields = Array.isArray(cfg.fields) ? cfg.fields : [];
            const kvHtml = fields
                .map(
                    (f) => `
                    <div class="drawer-kv-card">
                        <span class="drawer-kv-label">${esc(f.label)}</span>
                        <span class="drawer-kv-val">${esc(f.value)}</span>
                    </div>`
                )
                .join('');

            const rawStr = JSON.stringify(cfg.raw || {}, null, 2);
            bodyEl.innerHTML = `
                <div class="drawer-kv-grid">${kvHtml}</div>
                <div style="display:flex;flex-direction:column;gap:6px;">
                    <span class="drawer-kv-label">Raw Telemetry Payload</span>
                    <pre class="drawer-json-pre">${esc(rawStr)}</pre>
                </div>
            `;
        }

        if (footerEl) {
            footerEl.innerHTML = '';
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'btn-secondary btn-sm';
            copyBtn.textContent = 'Copy JSON';
            copyBtn.addEventListener('click', () => {
                const txt = JSON.stringify(cfg.raw || {}, null, 2);
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    navigator.clipboard.writeText(txt).then(() => showKronosToast('Record JSON copied', 'success'));
                }
            });
            footerEl.appendChild(copyBtn);

            (cfg.actions || []).forEach((act) => {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = act.className || 'btn-primary btn-sm';
                btn.textContent = act.label;
                btn.addEventListener('click', () => {
                    window.closeKronosInspector();
                    if (typeof act.onClick === 'function') act.onClick();
                });
                footerEl.appendChild(btn);
            });
        }

        backdrop.classList.add('is-open');
        drawer.classList.add('is-open');
    };

    // ------------------------------------------------------------------------
    // 11. GLOBAL COMMAND PALETTE (Ctrl+K / Cmd+K)
    // ------------------------------------------------------------------------
    let cmdPaletteIndex = 0;
    let cmdFilteredItems = [];

    function getCommandCatalog() {
        return [
            { title: 'Macro Dashboard', sub: 'VIEW · Overview, Live Ledger & VWAP Radar', run: () => window.switchAppView && window.switchAppView('dashboard') },
            { title: '8-Bot Fleet Matrix & BOT-07 HVN-ABS', sub: 'FLEET · Cross-Bot Risk, D3 Attribution, Symbol Contention & DOM Wall', run: () => window.switchAppView && window.switchAppView('fleet-matrix') },
            { title: 'Ledger Forensics & Distilled Autopsy Studio', sub: 'FORENSICS · 500-Trade D3 Equity Curve, Tax Drag & Quarantine Registry (Alt+L)', run: () => window.switchAppView && window.switchAppView('ledger-forensics') },
            { title: '8-Bot Signal & Exposure Desk', sub: 'RISK · Unified Brackets, BigInt Exposure Skew & Audit Stream (Alt+E)', run: () => window.switchAppView && window.switchAppView('signal-desk') },
            { title: 'Toggle Right Live Signal Stream Rail', sub: 'LAYOUT · Collapse or expand resizable Signal Rail (Alt+S)', run: () => window.toggleSignalRail && window.toggleSignalRail() },
            { title: 'Universal Bot Settings Base', sub: 'CONFIG · Unified Fleet Settings, Quota Reset & Backtests', run: () => window.switchAppView && window.switchAppView('bot-settings') },
            { title: 'Darwin & ALPHA Intelligence Core', sub: 'INTEL · 50->12 Natural Selection, ELO Arena & Reality Gap', run: () => window.switchAppView && window.switchAppView('intelligence') },
            { title: 'Model & Predict Lab + Manual Ticket', sub: 'LAB · Neural Model Loader, Binance/CSV Predict & Ledger Report', run: () => window.switchAppView && window.switchAppView('model-lab') },
            { title: 'Sync Scalper Rules to AWS Relay', sub: 'SCALP · POST /api/scalper/sync-aws', run: () => window.syncScalperAwsRules && window.syncScalperAwsRules() },
            { title: 'Neural Forecaster (BOT-08 KRONOS-AI)', sub: 'VIEW · Pure Neural Cone & Historical Replay', run: () => window.switchAppView && window.switchAppView('forecaster') },
            { title: 'Paper Quant Bot (BOT-01 MACRO)', sub: 'VIEW · Paper Portfolio & 6-Point Gates', run: () => window.switchAppView && window.switchAppView('bot') },
            { title: 'Live Trading Terminal', sub: 'VIEW · Binance Futures Live Execution', run: () => window.switchAppView && window.switchAppView('live') },
            { title: 'Scalping Arena (BOT-02 LIGHTNING)', sub: 'VIEW · High-Frequency ForceOrder & OBI', run: () => window.switchAppView && window.switchAppView('scalper') },
            { title: 'Stalking Tiger Radar (BOT-03 TIGER)', sub: 'VIEW · Spatial Prey Radar & Orderflow', run: () => window.switchAppView && window.switchAppView('tiger') },
            { title: 'Bot 5 · NEON-5 Trend Runner', sub: 'VIEW · Confirmed-Close 1h Trend Cockpit', run: () => window.switchAppView && window.switchAppView('bot5') },
            { title: 'Bot 6 · NEON-6 GTX Maker Arbiter', sub: 'VIEW · Post-Only 2bps Maker Cockpit', run: () => window.switchAppView && window.switchAppView('bot6') },
            { title: 'Twin Arbitrage Studio (BOT-05 vs BOT-06)', sub: 'ARENA · Side-by-Side 15m/1h/4h Chart & 6-Gate Diff', run: () => window.switchAppView && window.switchAppView('twin-arena') },
            { title: 'Macro: Portfolio & Fleet Ledger Split', sub: 'MACRO TAB · Side-by-Side Live Positions & Consolidated Ledger (Alt+Shift+1)', run: () => { window.switchAppView && window.switchAppView('dashboard'); window.setMacroWorkstationTab && window.setMacroWorkstationTab('portfolio'); } },
            { title: 'Macro: VWAP Screener & Swarm WS Hub', sub: 'MACRO TAB · Top-10 Screener & Live :3000/:8765 WS Stream (Alt+Shift+2)', run: () => { window.switchAppView && window.switchAppView('dashboard'); window.setMacroWorkstationTab && window.setMacroWorkstationTab('screener'); } },
            { title: 'Macro: Gemini Advisory & Governance', sub: 'MACRO TAB · Sweetspot Matrix & Lessons Risk Rules (Alt+Shift+3)', run: () => { window.switchAppView && window.switchAppView('dashboard'); window.setMacroWorkstationTab && window.setMacroWorkstationTab('advisory'); } },
            { title: 'Macro: 1Y / Daily Asset Return Matrix', sub: 'MACRO TAB · Rolling Monthly & Daily PnL Heatmap (Alt+Shift+4)', run: () => { window.switchAppView && window.switchAppView('dashboard'); window.setMacroWorkstationTab && window.setMacroWorkstationTab('matrix'); } },
            { title: 'Neon Foundation Lab (BOT-04)', sub: 'VIEW · 293-Trade Forensic Audit & Simulator', run: () => window.switchAppView && window.switchAppView('neon') },
            { title: 'Neural Swarm Command Deck', sub: 'VIEW · 8 Bots · 48 Agent Workers', run: () => window.switchAppView && window.switchAppView('swarm') },
            { title: 'Configure BOT-05 NEON-5 Schema', sub: 'SETTINGS · Open BOT-05 in Universal Settings Base', run: () => { window.switchAppView && window.switchAppView('bot-settings'); window.loadUniversalBotSettings && window.loadUniversalBotSettings('NEON_5'); } },
            { title: 'Configure BOT-06 NEON-6 Schema', sub: 'SETTINGS · Open BOT-06 in Universal Settings Base', run: () => { window.switchAppView && window.switchAppView('bot-settings'); window.loadUniversalBotSettings && window.loadUniversalBotSettings('NEON_6'); } },
            { title: 'Configure BOT-02 LIGHTNING Schema', sub: 'SETTINGS · Open LIGHTNING in Universal Settings Base', run: () => { window.switchAppView && window.switchAppView('bot-settings'); window.loadUniversalBotSettings && window.loadUniversalBotSettings('LIGHTNING'); } },
            { title: 'Configure BOT-03 TIGER Schema', sub: 'SETTINGS · Open TIGER in Universal Settings Base', run: () => { window.switchAppView && window.switchAppView('bot-settings'); window.loadUniversalBotSettings && window.loadUniversalBotSettings('STALKING_TIGER'); } },
            { title: 'Toggle Dual-Cockpit Split Mode', sub: 'LAYOUT · Dock any 2 cockpits side-by-side with resizable splitter (Alt+V)', run: () => window.toggleDualCockpitMode && window.toggleDualCockpitMode() },
            { title: 'Swap Dual-Cockpit Panes', sub: 'LAYOUT · Swap Pane A and Pane B cockpits', run: () => window.swapDualPanes && window.swapDualPanes() },
            { title: 'Toggle Docked Command Rail', sub: 'LAYOUT · Collapse or expand left telemetry rail (Alt+R)', run: () => window.toggleCommandRail() },
            { title: 'Toggle Live Futures Market Tape', sub: 'MARKET · Collapse or expand sub-second ticker tape (Alt+M)', run: () => window.KronosMarketTape && window.KronosMarketTape.toggle() },
            { title: 'Cycle UI Density Mode', sub: 'LAYOUT · Switch Standard / Compact / Ultra density (Alt+D)', run: () => window.cycleDensityMode() },
            { title: 'Workspace Presets & Keyboard Shortcuts', sub: 'STUDIO · Save/load layout presets & view hotkeys (?)', run: () => window.openShortcutsAndPresetsModal && window.openShortcutsAndPresetsModal() },
            { title: 'Run System Hygiene Dry-Run Audit', sub: 'SYSTEM · GET /api/system/hygiene?dry_run=true', run: () => window.runSystemHygiene(true) },
            { title: 'Execute System Hygiene Cleanse', sub: 'SYSTEM · POST /api/system/hygiene', run: () => window.runSystemHygiene(false) },
            { title: 'Reset Workspace Layout', sub: 'LAYOUT · Restore default split ratios, panels & order', run: () => window.resetWorkspaceLayout() },
        ];
    }

    function renderCommandPaletteList(query) {
        const listEl = document.getElementById('kronos-cmd-list');
        if (!listEl) return;
        const q = String(query || '').trim().toLowerCase();
        const items = getCommandCatalog();
        cmdFilteredItems = q
            ? items.filter((it) => it.title.toLowerCase().includes(q) || it.sub.toLowerCase().includes(q))
            : items;
        if (cmdPaletteIndex >= cmdFilteredItems.length) cmdPaletteIndex = 0;

        listEl.innerHTML = '';
        if (!cmdFilteredItems.length) {
            listEl.innerHTML = '<div style="padding:18px;text-align:center;color:var(--text-muted);font-size:12px;">No matching commands</div>';
            return;
        }

        cmdFilteredItems.forEach((it, idx) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = `kronos-cmd-item ${idx === cmdPaletteIndex ? 'is-selected' : ''}`;
            btn.innerHTML = `
                <span class="kronos-cmd-item-title">${esc(it.title)}</span>
                <span class="kronos-cmd-item-sub">${esc(it.sub)}</span>
            `;
            btn.addEventListener('click', () => {
                window.closeCommandPalette();
                it.run();
            });
            listEl.appendChild(btn);
        });
    }

    window.openCommandPalette = function () {
        const backdrop = document.getElementById('kronos-cmd-backdrop');
        const input = document.getElementById('kronos-cmd-input');
        if (!backdrop || !input) return;
        backdrop.classList.add('is-open');
        input.value = '';
        cmdPaletteIndex = 0;
        renderCommandPaletteList('');
        setTimeout(() => input.focus(), 20);
    };

    window.closeCommandPalette = function () {
        const backdrop = document.getElementById('kronos-cmd-backdrop');
        if (backdrop) backdrop.classList.remove('is-open');
    };

    function initCommandPaletteAndShortcuts() {
        const backdrop = document.getElementById('kronos-cmd-backdrop');
        const input = document.getElementById('kronos-cmd-input');
        if (backdrop) {
            backdrop.addEventListener('click', (e) => {
                if (e.target === backdrop) window.closeCommandPalette();
            });
        }
        if (input) {
            input.addEventListener('input', () => {
                cmdPaletteIndex = 0;
                renderCommandPaletteList(input.value);
            });
            input.addEventListener('keydown', (e) => {
                if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    if (cmdFilteredItems.length) {
                        cmdPaletteIndex = (cmdPaletteIndex + 1) % cmdFilteredItems.length;
                        renderCommandPaletteList(input.value);
                    }
                } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (cmdFilteredItems.length) {
                        cmdPaletteIndex = (cmdPaletteIndex - 1 + cmdFilteredItems.length) % cmdFilteredItems.length;
                        renderCommandPaletteList(input.value);
                    }
                } else if (e.key === 'Enter') {
                    e.preventDefault();
                    const picked = cmdFilteredItems[cmdPaletteIndex];
                    if (picked) {
                        window.closeCommandPalette();
                        picked.run();
                    }
                } else if (e.key === 'Escape') {
                    window.closeCommandPalette();
                }
            });
        }

        const VIEW_KEY_MAP = {
            '1': 'dashboard',
            '2': 'forecaster',
            '3': 'bot',
            '4': 'live',
            '5': 'scalper',
            '6': 'tiger',
            '7': 'bot5',
            '8': 'bot6',
            '9': 'neon',
            '0': 'swarm',
        };

        document.addEventListener('keydown', (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
                e.preventDefault();
                const isOpen = backdrop && backdrop.classList.contains('is-open');
                if (isOpen) window.closeCommandPalette();
                else window.openCommandPalette();
                return;
            }
            if (e.key === 'Escape') {
                window.closeCommandPalette();
                window.closeKronosInspector();
                const scDlg = document.getElementById('kronos-shortcuts-dialog');
                if (scDlg && scDlg.open) scDlg.close();
                document.querySelectorAll('.qte-col-popover.is-open').forEach((p) => p.classList.remove('is-open'));
                return;
            }

            if (e.altKey && !e.ctrlKey && !e.metaKey) {
                const k = e.key.toLowerCase();
                if (k === 'b') { e.preventDefault(); window.switchAppView && window.switchAppView('bot-settings'); return; }
                if (k === 'f') { e.preventDefault(); window.switchAppView && window.switchAppView('fleet-matrix'); return; }
                if (k === 'l') { e.preventDefault(); window.switchAppView && window.switchAppView('ledger-forensics'); return; }
                if (k === 'e') { e.preventDefault(); window.switchAppView && window.switchAppView('signal-desk'); return; }
                if (k === 's') { e.preventDefault(); window.toggleSignalRail && window.toggleSignalRail(); return; }
                if (k === 'd') { e.preventDefault(); window.cycleDensityMode && window.cycleDensityMode(); return; }
                if (k === 'r') { e.preventDefault(); window.toggleCommandRail && window.toggleCommandRail(); return; }
                if (k === 'm') { e.preventDefault(); window.KronosMarketTape && window.KronosMarketTape.toggle(); return; }
            }

            const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
            const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable);
            if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
                if (e.key === '/') {
                    const visibleSearch = Array.from(document.querySelectorAll('.qte-search-input')).find((inp) => inp.offsetParent !== null);
                    if (visibleSearch) {
                        e.preventDefault();
                        visibleSearch.focus();
                        visibleSearch.select();
                    }
                    return;
                }
                if (e.key === '?') {
                    e.preventDefault();
                    window.openShortcutsAndPresetsModal();
                    return;
                }
                if (VIEW_KEY_MAP[e.key] && typeof window.switchAppView === 'function') {
                    window.switchAppView(VIEW_KEY_MAP[e.key]);
                }
            }
        });
    }

    // ------------------------------------------------------------------------
    // 11b. WORKSPACE LAYOUT PRESETS & KEYBOARD SHORTCUTS STUDIO
    // ------------------------------------------------------------------------
    const PRESETS_KEY = 'kronos_workspace_presets_v1';

    function loadUserPresets() {
        try {
            const raw = localStorage.getItem(PRESETS_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr : [];
        } catch (_) {
            return [];
        }
    }

    function saveUserPresets(list) {
        try {
            localStorage.setItem(PRESETS_KEY, JSON.stringify(list));
        } catch (_) {}
    }

    function applyPresetState(preset) {
        if (!preset) return;
        applyDensityMode(preset.density || 'institutional');
        updateSavedLayout((st) => {
            st.density = preset.density || 'institutional';
            st.railCollapsed = Boolean(preset.railCollapsed);
            if (preset.splits && typeof preset.splits === 'object') {
                st.splits = { ...(st.splits || {}), ...preset.splits };
            }
        });
        const rail = document.getElementById('kronos-command-rail');
        if (rail) rail.classList.toggle('is-collapsed', Boolean(preset.railCollapsed));

        if (preset.splits && typeof preset.splits === 'object') {
            document.querySelectorAll('[data-split-pane]').forEach((container) => {
                const pid = container.getAttribute('data-split-pane');
                if (pid && typeof preset.splits[pid] === 'number') {
                    applySplitRatio(container, preset.splits[pid], false);
                }
            });
        }
        if (preset.activeView && typeof window.switchAppView === 'function') {
            window.switchAppView(preset.activeView);
        }
        setTimeout(() => window.dispatchEvent(new Event('resize')), 50);
        showKronosToast(`Applied workspace preset: ${preset.name}`, 'success');
    }

    function renderShortcutsModalPresets() {
        const listEl = document.getElementById('ksd-preset-list');
        if (!listEl) return;

        const builtins = [
            { id: '_std', name: 'Institutional Default', builtin: true, density: 'institutional', railCollapsed: false },
            { id: '_compact', name: 'High-Density Quant Desk', builtin: true, density: 'compact', railCollapsed: false },
            { id: '_scalper', name: 'Ultra-Dense Scalper Focus', builtin: true, density: 'ultra', railCollapsed: true, activeView: 'scalper' },
        ];
        const custom = loadUserPresets();
        const all = [...builtins, ...custom];

        listEl.innerHTML = all
            .map(
                (p) => `
            <div class="ksd-preset-item">
                <div>
                    <div style="font-weight:700;font-size:12px;">${esc(p.name)}</div>
                    <div class="ksd-preset-meta">${esc(String(p.density || 'institutional').toUpperCase())} · ${p.railCollapsed ? 'Rail Collapsed' : 'Rail Open'}${p.activeView ? ' · ' + esc(p.activeView) : ''}</div>
                </div>
                <div style="display:flex;gap:5px;">
                    <button type="button" class="btn-primary btn-sm" data-preset-apply="${esc(p.id)}">Apply</button>
                    ${p.builtin ? '' : `<button type="button" class="btn-danger btn-sm" data-preset-del="${esc(p.id)}">Del</button>`}
                </div>
            </div>`
            )
            .join('');

        listEl.querySelectorAll('[data-preset-apply]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const found = all.find((x) => x.id === btn.getAttribute('data-preset-apply'));
                applyPresetState(found);
            });
        });

        listEl.querySelectorAll('[data-preset-del]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const id = btn.getAttribute('data-preset-del');
                const next = loadUserPresets().filter((x) => x.id !== id);
                saveUserPresets(next);
                renderShortcutsModalPresets();
                showKronosToast('Preset removed.', 'info');
            });
        });
    }

    window.saveCurrentWorkspacePreset = function () {
        const inp = document.getElementById('ksd-preset-name');
        const name = (inp ? inp.value : '').trim();
        if (!name) {
            showKronosToast('Enter a preset name first.', 'error');
            return;
        }
        const saved = loadSavedLayout();
        const activeTab = document.querySelector('.nav-tab.active');
        const activeView = activeTab && activeTab.id ? activeTab.id.replace(/^tab-/, '') : 'dashboard';
        const list = loadUserPresets();
        list.unshift({
            id: `preset-${Date.now()}`,
            name,
            density: document.documentElement.getAttribute('data-density') || 'institutional',
            railCollapsed: Boolean(saved.railCollapsed),
            splits: saved.splits || {},
            activeView,
        });
        saveUserPresets(list.slice(0, 12));
        if (inp) inp.value = '';
        renderShortcutsModalPresets();
        showKronosToast(`Saved preset "${name}".`, 'success');
    };

    window.openShortcutsAndPresetsModal = function () {
        const dlg = document.getElementById('kronos-shortcuts-dialog');
        if (!dlg) return;
        renderShortcutsModalPresets();
        if (typeof dlg.showModal === 'function') {
            if (!dlg.open) dlg.showModal();
        } else {
            dlg.setAttribute('open', '');
        }
    };

    function initInspectorResizer() {
        const drawer = document.getElementById('kronos-inspect-drawer');
        const resizer = document.getElementById('kronos-drawer-resizer');
        if (!drawer || !resizer) return;

        const saved = loadSavedLayout();
        if (typeof saved.drawerWidth === 'number' && saved.drawerWidth >= 340 && saved.drawerWidth <= 860) {
            drawer.style.width = `${saved.drawerWidth}px`;
        }

        let resizing = false;
        let currentW = saved.drawerWidth || 470;

        const startResize = (e) => {
            if (e.button !== undefined && e.button !== 0) return;
            resizing = true;
            drawer.classList.add('is-resizing');
            document.body.classList.add('is-panning');
            e.preventDefault();
        };

        const moveResize = (clientX) => {
            if (!resizing) return;
            const maxW = Math.min(860, window.innerWidth - 36);
            const w = Math.max(340, Math.min(maxW, Math.round(window.innerWidth - clientX)));
            currentW = w;
            drawer.style.width = `${w}px`;
        };

        const stopResize = () => {
            if (!resizing) return;
            resizing = false;
            drawer.classList.remove('is-resizing');
            document.body.classList.remove('is-panning');
            updateSavedLayout((st) => { st.drawerWidth = currentW; });
        };

        resizer.addEventListener('mousedown', startResize);
        resizer.addEventListener('touchstart', (e) => {
            if (e.touches && e.touches[0]) startResize(e);
        }, { passive: false });
        window.addEventListener('mousemove', (e) => moveResize(e.clientX));
        window.addEventListener('touchmove', (e) => {
            if (resizing && e.touches && e.touches[0]) moveResize(e.touches[0].clientX);
        }, { passive: true });
        window.addEventListener('mouseup', stopResize);
        window.addEventListener('touchend', stopResize);

        resizer.addEventListener('dblclick', () => {
            currentW = 470;
            drawer.style.width = '';
            updateSavedLayout((st) => { delete st.drawerWidth; });
            showKronosToast('Inspector drawer width reset to default.', 'info', 1800);
        });
    }

    // ------------------------------------------------------------------------
    // 12. RESET WORKSPACE LAYOUT ACTION
    // ------------------------------------------------------------------------
    window.resetWorkspaceLayout = function () {
        try {
            localStorage.removeItem(LAYOUT_STORAGE_KEY);
        } catch (e) { }

        document.querySelectorAll('[data-drag-group]').forEach((container) => {
            const raw = container.dataset.defaultOrder;
            if (!raw) return;
            try {
                const defaultOrder = JSON.parse(raw);
                const map = new Map();
                Array.from(container.children).forEach((el) => {
                    const id = el.getAttribute('data-drag-item');
                    if (id) map.set(id, el);
                });
                defaultOrder.forEach((id) => {
                    const el = map.get(id);
                    if (el) container.appendChild(el);
                });
                keepSplitHandleCentered(container);
            } catch (e) { }
        });

        document.querySelectorAll('.panel.is-collapsed').forEach((p) => {
            p.classList.remove('is-collapsed');
            const btn = p.querySelector('.panel-collapse-btn');
            if (btn) btn.setAttribute('aria-expanded', 'true');
        });

        // Reset universal split panes
        document.querySelectorAll('[data-split-pane]').forEach((container) => {
            const def = Number(container.getAttribute('data-split-default') || 50);
            applySplitRatio(container, def, false);
        });

        // Reset rail, rail width, inspector width & density
        const rail = document.getElementById('kronos-command-rail');
        if (rail) rail.classList.remove('is-collapsed');
        document.documentElement.style.removeProperty('--kronos-rail-width');
        const drawer = document.getElementById('kronos-inspect-drawer');
        if (drawer) drawer.style.width = '';
        applyDensityMode('institutional');

        // Reset Tiger splitter proportions
        const leftPane = document.getElementById('tiger-radar-pane');
        const rightPane = document.getElementById('tiger-tactical-pane');
        if (leftPane) leftPane.style.flex = '';
        if (rightPane) rightPane.style.flex = '';

        if (typeof window.resetSwarmView === 'function') window.resetSwarmView();
        if (typeof window.tigerResetView === 'function') window.tigerResetView();
        if (typeof window.resetSignalRail === 'function') window.resetSignalRail();
        if (typeof window.resetDualCockpitFrame === 'function') window.resetDualCockpitFrame();

        setTimeout(() => {
            window.dispatchEvent(new Event('resize'));
            if (typeof window.resizeSwarmCanvas === 'function') window.resizeSwarmCanvas();
            if (typeof window.resizeTigerRadarCanvas === 'function') window.resizeTigerRadarCanvas();
        }, 60);

        showKronosToast('Workspace layout, split ratios, density & views reset to default.', 'info');
    };

    function initAllWorkspaceInteractions() {
        initDensityMode();
        initCommandRail();
        initUniversalSplitPanes();
        initDraggableGroups();
        initCollapsiblePanels();
        initPannableSurfaces();
        initTigerSplitter();
        initInspectorResizer();
        initCommandPaletteAndShortcuts();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initAllWorkspaceInteractions);
    } else {
        initAllWorkspaceInteractions();
    }
})();
