/* =====================================================================
 * KronosTable (kronos_table.js)
 * Universal Reusable Institutional Table Module for ALL Kronos Bots.
 * Features built-in once:
 *   - Clickable column sorting (numeric & string, asc/desc indicator)
 *   - Optional top filter pills (e.g. All / Wins / Losses)
 *   - Row left-click & right-click (KronosAwsQuickTrade) hooks
 *   - Zero XSS via safe HTML escaping helper
 * ===================================================================== */
(function () {
    'use strict';

    const sortStateMap = new WeakMap();
    const searchStateMap = new WeakMap();

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (m) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[m]));
    }

    function render(container, opts) {
        if (!container) return;
        const cfg = opts || {};
        const columns = Array.isArray(cfg.columns) ? cfg.columns : [];
        let rows = Array.isArray(cfg.rows) ? [...cfg.rows] : [];
        const filters = Array.isArray(cfg.filters) ? cfg.filters : [];
        const activeFilter = cfg.activeFilter || null;
        const searchTerm = (searchStateMap.get(container) || '').trim().toLowerCase();
        if (cfg.searchable && searchTerm) {
            rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(searchTerm));
        }

        let sortSt = sortStateMap.get(container) || (cfg.defaultSort ? { key: cfg.defaultSort.key, dir: cfg.defaultSort.dir || 'desc' } : null);
        if (sortSt && sortSt.key) {
            const colDef = columns.find((c) => c.key === sortSt.key);
            if (colDef) {
                const mult = sortSt.dir === 'asc' ? 1 : -1;
                rows.sort((a, b) => {
                    const va = colDef.sortValue ? colDef.sortValue(a) : a[colDef.key];
                    const vb = colDef.sortValue ? colDef.sortValue(b) : b[colDef.key];
                    const na = Number(va), nb = Number(vb);
                    if (Number.isFinite(na) && Number.isFinite(nb)) return (na - nb) * mult;
                    return String(va ?? '').localeCompare(String(vb ?? '')) * mult;
                });
            }
        }

        let html = '';
        if (filters.length || cfg.searchable) {
            html += `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;justify-content:space-between;padding:6px 10px;border-bottom:1px solid rgba(148,163,184,0.14);">`
                + `<div style="display:flex;gap:6px;flex-wrap:wrap;">`
                + filters.map((f) => `<button type="button" class="b10-btn ${f.id === activeFilter ? 'active' : ''}" data-kt-filter="${esc(f.id)}">${esc(f.label)}</button>`).join('')
                + `</div>`
                + (cfg.searchable ? `<input type="text" data-kt-search="1" value="${esc(searchStateMap.get(container) || '')}" placeholder="Filter symbol / status..." style="background:#060a14;border:1px solid rgba(148,163,184,0.28);border-radius:5px;color:#e2e8f0;padding:3px 8px;font-size:11px;min-width:150px;">` : '')
                + `</div>`;
        }

        if (!rows.length) {
            container.innerHTML = html + `<div class="b10-empty">${esc(cfg.emptyText || 'No records yet.')}</div>`;
            bindFilters(container, cfg);
            return;
        }

        const thead = columns.map((c) => {
            const sortable = c.sortable !== false;
            const arrow = (sortSt && sortSt.key === c.key) ? (sortSt.dir === 'asc' ? ' ▲' : ' ▼') : '';
            return `<th data-kt-sort="${sortable ? esc(c.key) : ''}" style="${sortable ? 'cursor:pointer;user-select:none;' : ''}">${esc(c.label)}${arrow}</th>`;
        }).join('');

        const tbody = rows.map((r, idx) => {
            const tds = columns.map((c) => {
                const content = typeof c.render === 'function' ? c.render(r) : esc(r[c.key]);
                const cls = c.mono ? ' class="b10-mono"' : '';
                return `<td${cls}>${content}</td>`;
            }).join('');
            const extraCls = typeof cfg.rowClass === 'function' ? String(cfg.rowClass(r) || '').trim() : '';
            const clsAttr = extraCls ? ` class="${esc(extraCls)}"` : '';
            const symAttr = (r && (r.symbol || r.sym)) ? ` data-symbol="${esc(r.symbol || r.sym)}"` : '';
            const cursor = (cfg.onRowClick || cfg.onRowContextMenu) ? ' style="cursor:pointer;"' : '';
            const title = cfg.rowTitle ? ` title="${esc(cfg.rowTitle)}"` : '';
            return `<tr data-kt-idx="${idx}"${clsAttr}${symAttr}${cursor}${title}>${tds}</tr>`;
        }).join('');

        container.innerHTML = html + `<table class="b10-table"><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`;

        bindFilters(container, cfg);

        // Bind column sorting
        container.querySelectorAll('th[data-kt-sort]').forEach((th) => {
            const key = th.getAttribute('data-kt-sort');
            if (!key) return;
            th.onclick = () => {
                const cur = sortStateMap.get(container);
                const nextDir = (cur && cur.key === key && cur.dir === 'desc') ? 'asc' : 'desc';
                sortStateMap.set(container, { key, dir: nextDir });
                render(container, cfg);
            };
        });

        // Bind row click & right-click
        if (cfg.onRowClick || cfg.onRowContextMenu) {
            container.querySelectorAll('tbody tr[data-kt-idx]').forEach((tr) => {
                const idx = Number(tr.getAttribute('data-kt-idx'));
                const row = rows[idx];
                if (!row) return;
                if (typeof cfg.onRowClick === 'function') {
                    tr.onclick = (ev) => cfg.onRowClick(row, ev);
                }
                if (typeof cfg.onRowContextMenu === 'function') {
                    tr.oncontextmenu = (ev) => cfg.onRowContextMenu(row, ev);
                }
            });
        }
    }

    function bindFilters(container, cfg) {
        if (typeof cfg.onFilterChange === 'function') {
            container.querySelectorAll('button[data-kt-filter]').forEach((btn) => {
                btn.onclick = () => cfg.onFilterChange(btn.getAttribute('data-kt-filter'));
            });
        }
        const searchEl = container.querySelector('input[data-kt-search]');
        if (searchEl) {
            searchEl.oninput = () => {
                const pos = searchEl.selectionStart;
                searchStateMap.set(container, searchEl.value);
                render(container, cfg);
                const nextEl = container.querySelector('input[data-kt-search]');
                if (nextEl) {
                    nextEl.focus();
                    try { nextEl.setSelectionRange(pos, pos); } catch (_) {}
                }
            };
        }
    }

    window.KronosTable = { render, esc };
})();
