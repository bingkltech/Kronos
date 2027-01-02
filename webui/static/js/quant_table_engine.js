/**
 * ============================================================================
 * KRONOS QUANT TABLE ENGINE (Progressive Table Superpowers)
 * Provides across all institutional data tables:
 *  1. Multi-Column Sorting (Click = primary toggle, Shift+Click = secondary)
 *  2. Instant Search / Filter Bar + Live Row Match Counter
 *  3. Column Visibility Toggle Popover (persisted in localStorage)
 *  4. Row Quick-Inspect Drawer integration (zero monetary string mutation)
 *  5. MutationObserver auto-reapply on live polling tbody updates
 * ============================================================================
 */
(function (global) {
  'use strict';

  const PREFS_KEY = 'kronos_table_prefs_v1';

  const ENHANCED_TBODY_IDS = [
    { id: 'dash-live-positions-tbody', title: 'Live Futures Positions', placeholder: 'Filter symbol, side, bot...' },
    { id: 'dash-live-trades-tbody', title: 'Consolidated Fleet Ledger', placeholder: 'Filter symbol, bot, mode, reason...' },
    { id: 'macro-table-tbody', title: 'Futures VWAP Screener', placeholder: 'Filter symbol, verdict, breadth...' },
    { id: 'active-positions-tbody', title: 'Paper Open Positions', placeholder: 'Filter symbol, side, state...' },
    { id: 'bot-closed-trades-tbody', title: 'Paper Closed Trades', placeholder: 'Filter symbol, result, reason...' },
    { id: 'scan-decisions-tbody', title: 'Paper Scan Decisions', placeholder: 'Filter symbol, action, gate...' },
    { id: 'learning-log-tbody', title: 'KEV.ai Learning Audit Log', placeholder: 'Filter lesson, symbol, metric...' },
    { id: 'live-active-positions-tbody', title: 'Live Active Positions', placeholder: 'Filter symbol, side...' },
    { id: 'live-trades-tbody', title: 'Live Trade History', placeholder: 'Filter symbol, side, reason...' },
    { id: 'live-scan-decisions-tbody', title: 'Live Scan Veto Decisions', placeholder: 'Filter symbol, gate, reason...' },
    { id: 'tiger-prey-tbody', title: 'Stalking Tiger Live Prey Sieve', placeholder: 'Filter symbol, rank, score...' },
    { id: 'tiger-pending-tbody', title: 'Tiger Pending Limit Queue', placeholder: 'Filter symbol, side, ttl...' },
    { id: 'tiger-trades-tbody', title: 'Tiger Trade Forensics', placeholder: 'Filter symbol, side, outcome...' },
    { id: 'scalper-radar-tbody', title: 'Lightning Scalper Radar', placeholder: 'Filter symbol, side, prob...' },
    { id: 'scalper-closed-trades-tbody', title: 'Lightning Closed Scalps', placeholder: 'Filter symbol, side, pnl...' },
    { id: 'neon-win-trades-tbody', title: 'NEON Win Simulation Ledger', placeholder: 'Filter symbol, side, reason...' },
    { id: 'neon-rg-tbody', title: 'NEON Reality Gap Audit', placeholder: 'Filter metric, signal, evidence...' },
    { id: 'neon-cs-tbody', title: 'NEON Candlestick Confluence', placeholder: 'Filter symbol, pattern, tier...' },
    { id: 'neon-scanner-tbody', title: 'NEON Strategy Live Scanner', placeholder: 'Filter symbol, bias, gate...' },
    { id: 'neon-bt-trades-tbody', title: 'NEON Backtest Trades', placeholder: 'Filter symbol, side, reason...' },
    { id: 'neon-progression-tbody', title: 'NEON Equity Progression', placeholder: 'Filter period, equity, drawdown...' },
    { id: 'neon-session-tbody', title: 'NEON Session Attribution', placeholder: 'Filter session, win rate, pnl...' },
    { id: 'neon-duration-tbody', title: 'NEON Hold Duration Buckets', placeholder: 'Filter duration, trades, pnl...' },
    { id: 'neon-symbol-tbody', title: 'NEON Symbol Attribution', placeholder: 'Filter symbol, trades, pnl...' },
    { id: 'bot5-scanner-tbody', title: 'BOT-05 Trend Scanner', placeholder: 'Filter symbol, bias, gate...' },
    { id: 'bot5-positions-tbody', title: 'BOT-05 Active Runners', placeholder: 'Filter symbol, ratchet...' },
    { id: 'bot5-closed-tbody', title: 'BOT-05 Closed Trades', placeholder: 'Filter symbol, reason, pnl...' },
    { id: 'bot5-audit-tbody', title: 'BOT-05 Audit Log', placeholder: 'Filter event, detail...' },
    { id: 'bot5-bt-trades-tbody', title: 'BOT-05 512h Backtest Trades', placeholder: 'Filter dir, reason, pnl...' },
    { id: 'bot6-scanner-tbody', title: 'BOT-06 Maker Scanner', placeholder: 'Filter symbol, bias, verdict...' },
    { id: 'bot6-positions-tbody', title: 'BOT-06 Resting GTX Queue', placeholder: 'Filter symbol, status...' },
    { id: 'bot6-closed-tbody', title: 'BOT-06 Closed Trades', placeholder: 'Filter symbol, reason, pnl...' },
    { id: 'bot6-audit-tbody', title: 'BOT-06 Audit Log', placeholder: 'Filter event, detail...' },
    { id: 'bot6-bt-trades-tbody', title: 'BOT-06 512h Backtest Trades', placeholder: 'Filter dir, reason, pnl...' },
    { id: 'ubs-matrix-tbody', title: 'Universal Bot Settings Matrix', placeholder: 'Filter bot, slot, mode, role...' },
    { id: 'ubs-compare-tbody', title: 'Side-by-Side Bot Config Comparator', placeholder: 'Filter parameter, diff...' },
    { id: 'ml-comparison-tbody', title: 'Trajectory Forecast Comparison', placeholder: 'Filter timestamp, actual, predicted...' },
    { id: 'ta-scanner-tbody', title: 'Twin Arbitrage Comparison Scanner', placeholder: 'Filter symbol, verdict, bias...' },
    { id: 'tiger-radar-sieve-tbody', title: 'Stalking Tiger Prey Sieve Matrix', placeholder: 'Filter symbol, signal, status, rank...' },
    { id: 'fleet-supervisor-tbody', title: '24/7 Paper Fleet Daemons', placeholder: 'Filter bot_id, state, pid...' },
    { id: 'fleet-allocation-tbody', title: '8-Bot Fleet Allocation & Risk Matrix', placeholder: 'Filter bot, slot, mode, risk...' },
    { id: 'fleet-symbol-matrix-tbody', title: 'Symbol Contention & Ownership Matrix', placeholder: 'Filter symbol, owner, quarantine...' },
    { id: 'fleet-forensics-tbody', title: 'Fleet Micro-Friction & Scalp Forensics', placeholder: 'Filter symbol, side, root cause...' },
    { id: 'intel-darwin-slots-tbody', title: 'Darwin 50 -> 12 Habitat Slots', placeholder: 'Filter symbol, stage, habitat, x_t...' },
    { id: 'lf-symbol-tbody', title: 'Ledger Symbol Attribution', placeholder: 'Filter symbol, reason, net pnl...' },
    { id: 'lf-quarantine-tbody', title: 'Quarantine & Toxicity Registry', placeholder: 'Filter symbol, status, reason...' },
    { id: 'lf-unified-ledger-tbody', title: 'Unified SQLite Trade Ledger', placeholder: 'Filter trade, bot, symbol, cluster...' },
    { id: 'sd-brackets-tbody', title: 'Cross-Bot Active Brackets', placeholder: 'Filter bot, symbol, side, status...' },
    { id: 'sd-events-tbody', title: '8-Bot Unified Signal & Audit Stream', placeholder: 'Filter bot, severity, symbol, message...' },
  ];

  const registry = new Map();

  function loadPrefs() {
    try {
      const raw = localStorage.getItem(PREFS_KEY);
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveTablePref(tableId, hiddenCols, sorts) {
    try {
      const all = loadPrefs();
      all[tableId] = {
        hiddenCols: Array.from(hiddenCols),
        sorts: Array.isArray(sorts) ? sorts : [],
      };
      localStorage.setItem(PREFS_KEY, JSON.stringify(all));
    } catch (_) {}
  }

  function parseSortKey(rawText) {
    const s = String(rawText || '').trim();
    if (!s || s === '--' || s === 'N/A') return { type: 'empty', val: '' };

    // ISO or UTC timestamp check (YYYY-MM-DD HH:MM:SS)
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
      const ms = Date.parse(s.replace(' ', 'T') + (s.includes('Z') || s.includes('+') ? '' : 'Z'));
      if (Number.isFinite(ms)) return { type: 'num', val: ms };
    }

    // Numeric / Currency / Percent extraction (only for sort comparison, never displayed)
    const cleaned = s
      .replace(/[,$%xR]/g, '')
      .replace(/USDT|BNB|USD/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

    const numMatch = cleaned.match(/^[+-]?\d+(?:\.\d+)?/);
    if (numMatch && !/^[A-Z0-9]+USDT/i.test(s)) {
      const n = Number(numMatch[0]);
      if (Number.isFinite(n)) return { type: 'num', val: n };
    }

    return { type: 'str', val: s.toLowerCase() };
  }

  function compareKeys(aText, bText, dir) {
    const a = parseSortKey(aText);
    const b = parseSortKey(bText);
    if (a.type === 'empty' && b.type === 'empty') return 0;
    if (a.type === 'empty') return 1;
    if (b.type === 'empty') return -1;

    let cmp = 0;
    if (a.type === 'num' && b.type === 'num') {
      cmp = a.val - b.val;
    } else {
      cmp = String(a.val).localeCompare(String(b.val));
    }
    return dir === 'desc' ? -cmp : cmp;
  }

  function isPlaceholderRow(tr) {
    if (!tr || tr.tagName !== 'TR') return true;
    const cells = tr.cells;
    if (!cells || cells.length === 0) return true;
    if (cells.length === 1 && (cells[0].colSpan > 1 || cells[0].classList.contains('empty-cell'))) {
      return true;
    }
    return false;
  }

  function buildInspectorPayload(tableTitle, headers, tr) {
    const fields = [];
    const raw = {};
    const cells = Array.from(tr.cells || []);
    cells.forEach((td, idx) => {
      const label = headers[idx] || `Column ${idx + 1}`;
      if (label.toLowerCase() === 'action' || label.toLowerCase() === 'actions') return;
      const val = (td.textContent || '').replace(/\s+/g, ' ').trim();
      fields.push({ label, value: val });
      raw[label] = val;
    });

    // Attach any data-* attributes on the row (exact backend strings)
    const attrs = {};
    Array.from(tr.attributes || []).forEach((attr) => {
      if (attr.name.startsWith('data-')) {
        attrs[attr.name] = attr.value;
      }
    });
    if (Object.keys(attrs).length > 0) {
      raw._rowAttributes = attrs;
    }

    const symField = fields.find((f) => /symbol|asset|bot/i.test(f.label));
    const title = symField ? `${tableTitle} · ${symField.value}` : `${tableTitle} Record`;

    const actions = [];
    const symAttr = tr.getAttribute('data-pos-symbol') || (symField ? symField.value.split(' ')[0] : '');
    if (symAttr && /^[A-Z0-9]{4,16}$/.test(symAttr)) {
      actions.push({
        label: `Open ${symAttr} Candles`,
        className: 'btn-primary btn-sm',
        onClick: () => {
          if (typeof global.openNeonCandlesticks === 'function') global.openNeonCandlesticks(symAttr);
        },
      });
    }

    return { title, eyebrow: tableTitle, fields, raw, actions };
  }

  function enhanceTable(cfg) {
    const tbody = document.getElementById(cfg.id);
    if (!tbody || registry.has(cfg.id)) return;
    const table = tbody.closest('table');
    if (!table) return;
    const scrollWrap = table.closest('.table-scroll-wrap') || table.parentElement;
    if (!scrollWrap) return;

    const thead = table.querySelector('thead');
    const headerCells = thead ? Array.from(thead.querySelectorAll('th')) : [];
    const headers = headerCells.map((th) => th.textContent.replace(/\s+/g, ' ').trim());

    const prefs = loadPrefs()[cfg.id] || {};
    const state = {
      id: cfg.id,
      title: cfg.title,
      table,
      tbody,
      headerCells,
      headers,
      search: '',
      sorts: Array.isArray(prefs.sorts) ? prefs.sorts : [],
      hiddenCols: new Set(Array.isArray(prefs.hiddenCols) ? prefs.hiddenCols : []),
      isApplying: false,
      countBadge: null,
    };

    // Build toolbar above scrollWrap
    const toolbar = document.createElement('div');
    toolbar.className = 'qte-toolbar';
    toolbar.setAttribute('data-qte-for', cfg.id);

    const left = document.createElement('div');
    left.className = 'qte-toolbar-left';

    const searchWrap = document.createElement('div');
    searchWrap.className = 'qte-search-wrap';
    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'qte-search-input';
    searchInput.placeholder = cfg.placeholder || 'Filter rows...';
    searchInput.setAttribute('aria-label', `Filter ${cfg.title}`);

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'qte-search-clear';
    clearBtn.title = 'Clear filter';
    clearBtn.textContent = '✕';

    searchWrap.appendChild(searchInput);
    searchWrap.appendChild(clearBtn);

    const countBadge = document.createElement('span');
    countBadge.className = 'qte-count-badge';
    countBadge.textContent = '0 rows';
    state.countBadge = countBadge;

    left.appendChild(searchWrap);
    left.appendChild(countBadge);

    const right = document.createElement('div');
    right.className = 'qte-toolbar-right';

    const sortHint = document.createElement('span');
    sortHint.style.cssText = 'font-size:10px;color:var(--text-muted);font-family:var(--font-mono);';
    sortHint.textContent = 'Click sort · Shift+Click multi · Row inspect';

    const colWrap = document.createElement('div');
    colWrap.className = 'qte-col-wrap';
    const colBtn = document.createElement('button');
    colBtn.type = 'button';
    colBtn.className = 'qte-col-btn';
    colBtn.textContent = 'Columns ▾';
    const colPopover = document.createElement('div');
    colPopover.className = 'qte-col-popover';

    headers.forEach((hdr, idx) => {
      const opt = document.createElement('label');
      opt.className = 'qte-col-option';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !state.hiddenCols.has(idx);
      cb.addEventListener('change', () => {
        if (cb.checked) state.hiddenCols.delete(idx);
        else state.hiddenCols.add(idx);
        saveTablePref(state.id, state.hiddenCols, state.sorts);
        applyState(state);
      });
      const txt = document.createElement('span');
      txt.textContent = hdr || `Col ${idx + 1}`;
      opt.appendChild(cb);
      opt.appendChild(txt);
      colPopover.appendChild(opt);
    });

    colBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      document.querySelectorAll('.qte-col-popover.is-open').forEach((p) => {
        if (p !== colPopover) p.classList.remove('is-open');
      });
      colPopover.classList.toggle('is-open');
    });
    document.addEventListener('click', (e) => {
      if (!colWrap.contains(e.target)) colPopover.classList.remove('is-open');
    });

    const resetSortBtn = document.createElement('button');
    resetSortBtn.type = 'button';
    resetSortBtn.className = 'qte-action-btn';
    resetSortBtn.textContent = 'Reset Sort';
    resetSortBtn.title = 'Clear multi-column sorts';
    resetSortBtn.addEventListener('click', () => {
      state.sorts = [];
      saveTablePref(state.id, state.hiddenCols, state.sorts);
      applyState(state);
    });

    const exportCsvBtn = document.createElement('button');
    exportCsvBtn.type = 'button';
    exportCsvBtn.className = 'qte-action-btn';
    exportCsvBtn.textContent = 'CSV';
    exportCsvBtn.title = 'Export visible rows to CSV';
    exportCsvBtn.addEventListener('click', () => {
      const visCols = state.headers
        .map((h, i) => ({ h, i }))
        .filter(({ h, i }) => !state.hiddenCols.has(i) && h.toLowerCase() !== 'action' && h.toLowerCase() !== 'actions');
      const escCsv = (s) => `"${String(s || '').replace(/"/g, '""')}"`;
      const lines = [visCols.map(({ h }) => escCsv(h)).join(',')];
      Array.from(state.tbody.querySelectorAll('tr')).forEach((tr) => {
        if (isPlaceholderRow(tr) || tr.style.display === 'none') return;
        lines.push(visCols.map(({ i }) => escCsv((tr.cells[i]?.textContent || '').replace(/\s+/g, ' ').trim())).join(','));
      });
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `kronos_${state.id}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });

    colWrap.appendChild(colBtn);
    colWrap.appendChild(colPopover);
    right.appendChild(sortHint);
    right.appendChild(colWrap);
    right.appendChild(resetSortBtn);
    right.appendChild(exportCsvBtn);

    toolbar.appendChild(left);
    toolbar.appendChild(right);
    scrollWrap.parentNode.insertBefore(toolbar, scrollWrap);

    // Wire sortable headers
    headerCells.forEach((th, idx) => {
      const label = (headers[idx] || '').toLowerCase();
      if (label === 'action' || label === 'actions') return;
      th.classList.add('qte-sortable');
      th.title = 'Click to sort · Shift+Click for multi-column sort';
      const ind = document.createElement('span');
      ind.className = 'qte-sort-ind';
      ind.textContent = '⇅';
      th.appendChild(ind);

      th.addEventListener('click', (e) => {
        const existingIdx = state.sorts.findIndex((s) => s.colIdx === idx);
        if (e.shiftKey) {
          if (existingIdx >= 0) {
            if (state.sorts[existingIdx].dir === 'asc') state.sorts[existingIdx].dir = 'desc';
            else state.sorts.splice(existingIdx, 1);
          } else {
            state.sorts.push({ colIdx: idx, dir: 'desc' });
          }
        } else {
          if (existingIdx >= 0 && state.sorts.length === 1) {
            if (state.sorts[0].dir === 'desc') state.sorts[0].dir = 'asc';
            else state.sorts = [];
          } else {
            state.sorts = [{ colIdx: idx, dir: 'desc' }];
          }
        }
        saveTablePref(state.id, state.hiddenCols, state.sorts);
        applyState(state);
      });
    });

    // Search input wiring
    searchInput.addEventListener('input', () => {
      state.search = searchInput.value.trim().toLowerCase();
      clearBtn.classList.toggle('is-visible', state.search.length > 0);
      applyState(state);
    });
    clearBtn.addEventListener('click', () => {
      searchInput.value = '';
      state.search = '';
      clearBtn.classList.remove('is-visible');
      applyState(state);
    });

    // Delegated row click for Quick-Inspect Drawer
    tbody.addEventListener('click', (e) => {
      if (e.target.closest('button, a, input, select, textarea, [onclick]')) return;
      const tr = e.target.closest('tr');
      if (!tr || isPlaceholderRow(tr)) return;
      if (typeof global.openKronosInspector === 'function') {
        const payload = buildInspectorPayload(state.title, state.headers, tr);
        global.openKronosInspector(payload);
      }
    });

    // MutationObserver to re-apply sort/filter/column visibility when polling updates tbody
    const observer = new MutationObserver(() => {
      if (state.isApplying) return;
      applyState(state);
    });
    observer.observe(tbody, { childList: true });

    registry.set(cfg.id, state);
    applyState(state);
  }

  function applyState(state) {
    state.isApplying = true;
    try {
      // 1. Update header indicators & hidden column classes on TH
      state.headerCells.forEach((th, idx) => {
        th.classList.toggle('qte-col-hidden', state.hiddenCols.has(idx));
        th.classList.remove('qte-sorted-asc', 'qte-sorted-desc');
        const ind = th.querySelector('.qte-sort-ind');
        const sortIdx = state.sorts.findIndex((s) => s.colIdx === idx);
        if (ind) {
          if (sortIdx >= 0) {
            const s = state.sorts[sortIdx];
            th.classList.add(s.dir === 'asc' ? 'qte-sorted-asc' : 'qte-sorted-desc');
            const arrow = s.dir === 'asc' ? '▲' : '▼';
            ind.textContent = state.sorts.length > 1 ? `${sortIdx + 1}${arrow}` : arrow;
          } else {
            ind.textContent = '⇅';
          }
        }
      });

      const rows = Array.from(state.tbody.querySelectorAll('tr'));
      const dataRows = rows.filter((tr) => !isPlaceholderRow(tr));

      // 2. Sort data rows if active sort stack exists
      if (state.sorts.length > 0 && dataRows.length > 1) {
        dataRows.sort((ra, rb) => {
          for (let i = 0; i < state.sorts.length; i++) {
            const s = state.sorts[i];
            const ca = ra.cells[s.colIdx];
            const cb = rb.cells[s.colIdx];
            const ta = ca ? (ca.getAttribute('data-sort-val') || ca.textContent || '') : '';
            const tb = cb ? (cb.getAttribute('data-sort-val') || cb.textContent || '') : '';
            const res = compareKeys(ta, tb, s.dir);
            if (res !== 0) return res;
          }
          return 0;
        });
        dataRows.forEach((tr) => state.tbody.appendChild(tr));
      }

      // 3. Apply filter, column hiding, and inspectable class
      let visibleCount = 0;
      dataRows.forEach((tr) => {
        tr.classList.add('qte-inspectable');
        const cells = Array.from(tr.cells || []);
        cells.forEach((td, idx) => {
          td.classList.toggle('qte-col-hidden', state.hiddenCols.has(idx));
        });

        const rowText = (tr.textContent || '').toLowerCase();
        const matches = !state.search || rowText.includes(state.search);
        tr.style.display = matches ? '' : 'none';
        if (matches) visibleCount += 1;
      });

      if (state.countBadge) {
        state.countBadge.textContent = state.search
          ? `${visibleCount} / ${dataRows.length} rows`
          : `${dataRows.length} rows`;
      }
    } finally {
      state.isApplying = false;
    }
  }

  function initAllQuantTables() {
    ENHANCED_TBODY_IDS.forEach(enhanceTable);
  }

  global.KronosTableEngine = {
    initAll: initAllQuantTables,
    enhanceTable,
    refresh: (id) => {
      const st = registry.get(id);
      if (st) applyState(st);
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAllQuantTables);
  } else {
    initAllQuantTables();
  }
})(window);
