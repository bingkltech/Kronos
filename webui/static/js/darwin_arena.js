const DARWIN_LAYOUT_KEY = 'kronos_darwin_layout_v1';
let latestDarwinData = null;
let dwSlotSearch = '';
let dwStageFilter = 'ALL';
let dwCellFilter = 'ALL';
let dwSorts = [{ key: 'opportunity_score', dir: 'desc' }];
let dwHiddenCols = new Set();
let dwSelectedSymbol = null;
let dwCanvasPts = [];

function esc(s) {
  return window.KronosUI ? window.KronosUI.escapeHtml(s) : String(s ?? '');
}

function loadDarwinLayout() {
  try {
    return JSON.parse(localStorage.getItem(DARWIN_LAYOUT_KEY) || '{}');
  } catch (_) {
    return {};
  }
}

function saveDarwinLayout(patch) {
  try {
    const next = { ...loadDarwinLayout(), ...patch };
    localStorage.setItem(DARWIN_LAYOUT_KEY, JSON.stringify(next));
  } catch (_) {}
}

function drawRegimeGrid(slots, thresholds) {
  const canvas = document.getElementById('regime-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  const pad = 28;
  ctx.clearRect(0, 0, w, h);

  const tx = parseFloat(thresholds?.tau_x || '0.35');
  const ty = parseFloat(thresholds?.tau_y || '0.55');
  const mapX = (x) => pad + ((x + 1) / 2) * (w - 2 * pad);
  const mapY = (y) => (h - pad) - y * (h - 2 * pad);

  const yCut = mapY(ty);
  const xNeg = mapX(-tx);
  const xPos = mapX(tx);
  ctx.fillStyle = 'rgba(248, 113, 113, 0.12)';
  ctx.fillRect(xNeg, pad, xPos - xNeg, yCut - pad);
  ctx.fillStyle = 'rgba(251, 191, 36, 0.10)';
  ctx.fillRect(pad, pad, xNeg - pad, yCut - pad);
  ctx.fillRect(xPos, pad, (w - pad) - xPos, yCut - pad);
  ctx.fillStyle = 'rgba(34, 211, 238, 0.10)';
  ctx.fillRect(xNeg, yCut, xPos - xNeg, (h - pad) - yCut);
  ctx.fillStyle = 'rgba(52, 211, 153, 0.10)';
  ctx.fillRect(pad, yCut, xNeg - pad, (h - pad) - yCut);
  ctx.fillRect(xPos, yCut, (w - pad) - xPos, (h - pad) - yCut);

  ctx.strokeStyle = 'rgba(139, 155, 184, 0.45)';
  ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(pad, yCut); ctx.lineTo(w - pad, yCut);
  ctx.moveTo(xNeg, pad); ctx.lineTo(xNeg, h - pad);
  ctx.moveTo(xPos, pad); ctx.lineTo(xPos, h - pad);
  ctx.moveTo(mapX(0), pad); ctx.lineTo(mapX(0), h - pad);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.fillStyle = '#8b9bb8';
  ctx.font = '10px monospace';
  ctx.fillText('CELL C (TOXIC CHOP)', xNeg + 16, pad + 14);
  ctx.fillText('CELL B (RANGE)', xNeg + 26, h - pad - 8);
  ctx.fillText('CELL A (TREND -)', pad + 6, h - pad - 8);
  ctx.fillText('CELL A (TREND +)', xPos + 8, h - pad - 8);
  ctx.fillText('CELL D (IMPULSE)', xPos + 8, pad + 14);

  const colorMap = {
    CELL_A_TREND: '#34d399',
    CELL_B_RANGE: '#22d3ee',
    CELL_D_VOL_IMPULSE: '#fbbf24',
    CELL_C_TOXIC_CHOP: '#f87171',
  };

  dwCanvasPts = [];
  (slots || []).forEach((s) => {
    const px = mapX(Math.max(-1, Math.min(1, parseFloat(s.x_t || '0'))));
    const py = mapY(Math.max(0, Math.min(1, parseFloat(s.y_t || '1'))));
    const col = colorMap[s.cell_micro] || '#8b9bb8';
    const isSelected = dwSelectedSymbol && dwSelectedSymbol === s.symbol;
    const radius = isSelected ? 6.8 : s.stage === 'EXECUTION_RING' ? 5 : 3.5;

    ctx.beginPath();
    ctx.arc(px, py, radius, 0, Math.PI * 2);
    ctx.fillStyle = col;
    ctx.fill();

    if (s.stage === 'EXECUTION_RING' || isSelected) {
      ctx.strokeStyle = isSelected ? '#ffffff' : '#fbbf24';
      ctx.lineWidth = isSelected ? 2.2 : 1.6;
      ctx.stroke();
      ctx.fillStyle = '#e6edf7';
      ctx.font = '9px monospace';
      ctx.fillText(s.symbol.replace('USDT', ''), px + 7, py + 3);
    }

    dwCanvasPts.push({ px, py, slot: s });
  });
}

// Slide-Over Habitat Slot Inspector Drawer
let dwInspBackdrop = null;
let dwInspDrawer = null;

function ensureDwDrawer() {
  if (dwInspDrawer) return;
  dwInspBackdrop = document.createElement('div');
  dwInspBackdrop.className = 'slide-backdrop';
  dwInspDrawer = document.createElement('aside');
  dwInspDrawer.className = 'slide-drawer';
  dwInspDrawer.setAttribute('role', 'dialog');
  dwInspDrawer.setAttribute('aria-modal', 'true');
  dwInspDrawer.setAttribute('aria-label', 'Habitat Slot Telemetry Inspector');
  dwInspDrawer.innerHTML = `
    <div class="slide-hdr">
      <div>
        <strong id="dw-insp-title" style="color:var(--cyan);">Habitat Slot</strong>
        <div id="dw-insp-sub" style="font-size:0.7rem;color:var(--muted);">Darwin 50 -> 12</div>
      </div>
      <button type="button" class="btn-xs" id="dw-insp-close">ESC · Close</button>
    </div>
    <div class="slide-body" id="dw-insp-body"></div>
    <div class="slide-foot" id="dw-insp-foot"></div>
  `;
  document.body.appendChild(dwInspBackdrop);
  document.body.appendChild(dwInspDrawer);
  dwInspBackdrop.addEventListener('click', closeSlotInspector);
  dwInspDrawer.querySelector('#dw-insp-close').addEventListener('click', closeSlotInspector);
}

function showSlotInspector(slot) {
  if (!slot) return;
  ensureDwDrawer();
  dwSelectedSymbol = slot.symbol;

  const bar = document.getElementById('dw-inspect-bar');
  if (bar) {
    bar.classList.add('open');
    bar.innerHTML = `
      <div>
        <strong style="color:#22d3ee;">${esc(slot.symbol)}</strong>
        <span style="color:#8b9bb8;"> · ${esc(slot.stage)} · ${esc(slot.cell_micro)}</span>
        <span style="color:#e6edf7;"> · x=${esc(slot.x_t)} y=${esc(slot.y_t)} · R_drag=${esc(slot.r_drag)} · Score=${esc(slot.opportunity_score)}</span>
      </div>
      <button type="button" class="btn-xs" onclick="closeSlotInspector()">Clear</button>
    `;
  }

  document.getElementById('dw-insp-title').textContent = `${slot.symbol} · Habitat Slot`;
  document.getElementById('dw-insp-sub').textContent = `${slot.stage} · Micro ${slot.cell_micro} · Macro ${slot.cell_macro || '--'}`;
  const entries = [
    ['Symbol', slot.symbol],
    ['Stage', slot.stage],
    ['Micro Cell', slot.cell_micro],
    ['Macro Cell', slot.cell_macro || '--'],
    ['x_t (Drift)', slot.x_t],
    ['y_t (Chop)', slot.y_t],
    ['EV Net (Backend)', slot.ev_net_pct],
    ['R_drag', slot.r_drag],
    ['Jump Ratio', slot.jump_ratio ?? '--'],
    ['Opportunity Score', slot.opportunity_score],
    ['Warmup (Micro / Macro)', `${slot.warmup_micro ?? 0} / ${slot.warmup_macro ?? 0}`],
    ['Chop / Cooldown Bars', `${slot.chop_bars ?? 0} / ${slot.cooldown_bars ?? 0}`],
    ['Open Position', slot.has_open_position ? 'YES' : 'NO'],
    ['Assigned Bots', (slot.assigned_bots || []).join(', ') || 'None'],
    ['Last Eviction Reason', slot.last_eviction_reason || 'None'],
  ];
  document.getElementById('dw-insp-body').innerHTML = `
    <div class="slide-kv-grid">
      ${entries.map(([k, v]) => `
        <div class="slide-kv">
          <label>${esc(k)}</label>
          <strong>${esc(v)}</strong>
        </div>
      `).join('')}
    </div>
  `;
  document.getElementById('dw-insp-foot').innerHTML = `
    <a href="/" class="btn btn-cyan">Open Main Terminal →</a>
    <button type="button" class="btn-xs" onclick="closeSlotInspector()">Close</button>
  `;
  dwInspBackdrop.classList.add('open');
  dwInspDrawer.classList.add('open');

  if (latestDarwinData) {
    drawRegimeGrid(latestDarwinData.slots, latestDarwinData.regime_thresholds);
    renderSlotsTable(latestDarwinData.slots || []);
  }
}

window.closeSlotInspector = function () {
  dwSelectedSymbol = null;
  if (dwInspBackdrop) dwInspBackdrop.classList.remove('open');
  if (dwInspDrawer) dwInspDrawer.classList.remove('open');
  const bar = document.getElementById('dw-inspect-bar');
  if (bar) bar.classList.remove('open');
  if (latestDarwinData) {
    drawRegimeGrid(latestDarwinData.slots, latestDarwinData.regime_thresholds);
    renderSlotsTable(latestDarwinData.slots || []);
  }
};

function getFilteredSortedSlots(slots) {
  const q = dwSlotSearch.trim().toLowerCase();
  const list = (slots || []).filter((s) => {
    if (dwStageFilter !== 'ALL' && s.stage !== dwStageFilter) return false;
    if (dwCellFilter !== 'ALL' && s.cell_micro !== dwCellFilter) return false;
    if (!q) return true;
    return (
      String(s.symbol || '').toLowerCase().includes(q) ||
      String(s.stage || '').toLowerCase().includes(q) ||
      String(s.cell_micro || '').toLowerCase().includes(q) ||
      (s.assigned_bots || []).join(',').toLowerCase().includes(q)
    );
  });

  list.sort((a, b) => {
    for (const s of dwSorts) {
      const va = Array.isArray(a[s.key]) ? a[s.key].join(',') : (a[s.key] ?? '');
      const vb = Array.isArray(b[s.key]) ? b[s.key].join(',') : (b[s.key] ?? '');
      const na = Number(va);
      const nb = Number(vb);
      let cmp = 0;
      if (Number.isFinite(na) && Number.isFinite(nb) && String(va) !== '' && String(vb) !== '') {
        cmp = na - nb;
      } else {
        cmp = String(va).localeCompare(String(vb));
      }
      if (cmp !== 0) return s.dir === 'desc' ? -cmp : cmp;
    }
    return 0;
  });
  return list;
}

function applyDwColumnVisibility() {
  const table = document.getElementById('dw-slots-table');
  if (!table) return;
  table.querySelectorAll('thead th').forEach((th, idx) => {
    th.classList.toggle('col-hidden', dwHiddenCols.has(idx));
  });
  table.querySelectorAll('tbody tr').forEach((tr) => {
    if (tr.children.length < 2) return;
    Array.from(tr.children).forEach((td, idx) => {
      td.classList.toggle('col-hidden', dwHiddenCols.has(idx));
    });
  });
}

function renderSlotsTable(slots) {
  const tbody = document.getElementById('slots-tbody');
  const countTag = document.getElementById('dw-slot-count');
  if (!tbody) return;

  document.querySelectorAll('[data-dw-sort]').forEach((th) => {
    const key = th.getAttribute('data-dw-sort');
    const found = dwSorts.find((s) => s.key === key);
    if (found) th.setAttribute('aria-sort', found.dir === 'asc' ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  });

  const filtered = getFilteredSortedSlots(slots);
  if (countTag) countTag.textContent = `${filtered.length} / ${(slots || []).length} slots`;

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted-cell">No arena slots match active filters.</td></tr>';
    applyDwColumnVisibility();
    return;
  }

  tbody.innerHTML = filtered.map((s) => {
    const isSel = dwSelectedSymbol && dwSelectedSymbol === s.symbol;
    const evDisplay = s.ev_net_pct !== undefined && s.ev_net_pct !== null && s.ev_net_pct !== '' ? String(s.ev_net_pct) : '--';
    return `
      <tr class="dw-slot-row ${isSel ? 'is-selected' : ''}" data-slot-sym="${esc(s.symbol)}">
        <td><strong>${esc(s.symbol)}</strong></td>
        <td>${esc(s.stage)}</td>
        <td>${esc(String(s.cell_micro || '').replace('CELL_', ''))}</td>
        <td>${esc(s.x_t)}</td>
        <td>${esc(s.y_t)}</td>
        <td>${esc(evDisplay)}</td>
        <td>${esc(s.r_drag)}</td>
        <td>${esc(s.jump_ratio ?? '--')}</td>
        <td>${esc(s.opportunity_score)}</td>
        <td>${esc(s.warmup_micro)}</td>
        <td>${esc((s.assigned_bots || []).join(',')) || '—'}</td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('tr.dw-slot-row').forEach((tr) => {
    tr.addEventListener('click', () => {
      const sym = tr.getAttribute('data-slot-sym');
      const found = (slots || []).find((x) => x.symbol === sym);
      if (found) showSlotInspector(found);
    });
  });

  applyDwColumnVisibility();
}

function renderDarwin(data) {
  latestDarwinData = data;
  const errBanner = document.getElementById('dw-error-banner');
  if (errBanner) {
    if (data.last_error) {
      errBanner.style.display = 'block';
      errBanner.textContent = `Darwin Daemon Warning: ${data.last_error}`;
    } else {
      errBanner.style.display = 'none';
    }
  }

  const wsEl = document.getElementById('dw-ws-pill');
  wsEl.textContent = data.ws_connected ? 'WS: !ticker@arr LIVE (0 REST)' : 'WS: RECONNECTING';
  wsEl.className = `pill ${data.ws_connected ? 'pill-green' : 'pill-red'}`;

  const modeEl = document.getElementById('dw-mode-pill');
  modeEl.textContent = `MODE: ${data.enforcement_mode}${data.enforcement_active ? ' (ACTIVE)' : ' (WARMING)'}`;
  modeEl.className = `pill ${data.enforcement_mode === 'ENFORCE' ? 'pill-green' : 'pill-amber'}`;
  document.getElementById('btn-toggle-mode').textContent =
    data.enforcement_mode === 'ENFORCE' ? 'Switch to ADVISORY Mode' : 'Switch to ENFORCE Mode';

  document.getElementById('dw-btc-pill').textContent = `BTC 1m Tide: ${data.btc_tide_1m_pct ?? '--'}`;
  document.getElementById('dw-frames-tag').textContent = `WS Frames: ${data.frames_received ?? 0}`;

  const f = data.funnel || {};
  const cc = f.cell_counts || {};
  const sc = f.stage_counts || {};
  document.getElementById('f-obs').textContent = `${f.active_arena_count ?? 0} / ${f.observation_pool_cap ?? 50}`;
  document.getElementById('f-ring').textContent = `${f.execution_ring_count ?? 0} / ${f.execution_ring_cap ?? 12}`;
  document.getElementById('f-ca').textContent = cc.CELL_A_TREND ?? 0;
  document.getElementById('f-cb').textContent = cc.CELL_B_RANGE ?? 0;
  document.getElementById('f-cd').textContent = cc.CELL_D_VOL_IMPULSE ?? 0;
  document.getElementById('f-cc').textContent = cc.CELL_C_TOXIC_CHOP ?? 0;
  document.getElementById('f-bench').textContent = sc.COOLDOWN_BENCH ?? 0;

  drawRegimeGrid(data.slots, data.regime_thresholds);

  const bm = data.bot_routing || {};
  document.getElementById('bot-matrix').innerHTML = Object.entries(bm).map(([bot, info]) => `
    <div class="bot-row ${info.isolated ? 'isolated' : ''}">
      <div>
        <strong>${esc(bot)}</strong>
        <div style="color:#8b9bb8;font-size:0.68rem;">Plane: ${esc(info.plane)} &middot; Habitat: ${esc((info.cells || []).join(', ') || 'AIR-GAPPED')}</div>
      </div>
      <div class="bot-cands">${info.isolated ? 'LIVE AWS ONLY' : esc((info.candidates || []).join(', ') || 'Warming / Awaiting Cell')}</div>
    </div>
  `).join('');

  renderSlotsTable(data.slots || []);

  const sg = data.stream_guard || {};
  document.getElementById('dw-sg-zone').textContent = `ZONE: ${sg.zone || 'GREEN'}`;
  document.getElementById('sg-weight').textContent = `${sg.used_weight_1m ?? 0} / ${sg.weight_cap_1m ?? 2400}`;
  document.getElementById('sg-streams').textContent = `${sg.active_streams_count ?? 1} / ${sg.max_ws_streams ?? 1024}`;
  document.getElementById('sg-rdrag').textContent = `<= ${data.regime_thresholds?.max_r_drag || '0.30'}`;
  const swapsEl = document.getElementById('sg-swaps');
  const cdEl = document.getElementById('sg-cooldown');
  const ticksEl = document.getElementById('sg-ticks');
  if (swapsEl) swapsEl.textContent = `${sg.swaps_last_10m ?? 0} / ${sg.max_swaps_allowed ?? 4}`;
  if (cdEl) cdEl.textContent = `${sg.cooldown_remaining_sec ?? 0}s`;
  if (ticksEl) ticksEl.textContent = String(data.raw_ticks_received ?? 0);

  const champs = data.champions || {};
  document.getElementById('champ-list').innerHTML = Object.entries(champs).map(([k, v]) => `
    <div class="champ-item">
      <strong>${esc(k)}</strong>
      <div style="color:#8b9bb8;">${esc(v.genome_id)} &middot; Fit ${esc(v.oos_fitness ?? '--')} &middot; Kelly ${esc(v.kelly_fraction)}</div>
      <div style="color:#64748b;">τ=(${esc(v.tau_x ?? '--')}, ${esc(v.tau_y ?? '--')}) &middot; Promos ${esc(v.promotions)}</div>
    </div>
  `).join('');
}

function initDarwinFrame() {
  const saved = loadDarwinLayout();
  const densities = ['standard', 'compact', 'expanded'];
  const applyDensity = (mode) => {
    const valid = densities.includes(mode) ? mode : 'standard';
    document.body.setAttribute('data-density', valid);
    const btn = document.getElementById('dw-density-btn');
    if (btn) btn.textContent = valid === 'compact' ? 'DENSITY: COMPACT' : valid === 'expanded' ? 'DENSITY: WIDE' : 'DENSITY: STD';
    saveDarwinLayout({ density: valid });
  };
  applyDensity(saved.density || 'standard');

  const dBtn = document.getElementById('dw-density-btn');
  if (dBtn) {
    dBtn.addEventListener('click', () => {
      const cur = document.body.getAttribute('data-density') || 'standard';
      applyDensity(densities[(densities.indexOf(cur) + 1) % densities.length]);
    });
  }

  // Splitters
  const splits = saved.splits || {};
  document.querySelectorAll('[data-dw-split]').forEach((row) => {
    const key = row.getAttribute('data-dw-split');
    const panes = Array.from(row.children).filter((el) => el.classList.contains('split-pane'));
    const splitter = row.querySelector('.v-splitter');
    if (panes.length < 2 || !splitter) return;
    if (splits[key]) {
      panes[0].style.flex = `0 0 ${splits[key]}%`;
      panes[1].style.flex = `1 1 ${(100 - splits[key]).toFixed(2)}%`;
    }

    let dragging = false;
    splitter.addEventListener('pointerdown', (e) => {
      dragging = true;
      splitter.classList.add('dragging');
      if (splitter.setPointerCapture) try { splitter.setPointerCapture(e.pointerId); } catch (_) {}
      e.preventDefault();
    });
    splitter.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const rect = row.getBoundingClientRect();
      const pct = Math.max(25, Math.min(75, ((e.clientX - rect.left) / Math.max(1, rect.width)) * 100));
      panes[0].style.flex = `0 0 ${pct.toFixed(1)}%`;
      panes[1].style.flex = `1 1 ${(100 - pct).toFixed(1)}%`;
      const cur = loadDarwinLayout().splits || {};
      cur[key] = Number(pct.toFixed(1));
      saveDarwinLayout({ splits: cur });
    });
    const stop = () => { dragging = false; splitter.classList.remove('dragging'); };
    splitter.addEventListener('pointerup', stop);
    splitter.addEventListener('pointercancel', stop);
    splitter.addEventListener('dblclick', () => {
      panes[0].style.flex = '0 0 52%';
      panes[1].style.flex = '1 1 48%';
      const cur = loadDarwinLayout().splits || {};
      delete cur[key];
      saveDarwinLayout({ splits: cur });
    });
  });

  // Collapsible cards
  const collapsed = saved.collapsed || {};
  document.querySelectorAll('[data-dw-collapse]').forEach((btn) => {
    const id = btn.getAttribute('data-dw-collapse');
    const card = document.getElementById(id);
    if (!card) return;
    if (collapsed[id]) {
      card.classList.add('is-collapsed');
      btn.textContent = 'Expand';
    }
    btn.addEventListener('click', () => {
      const isCol = card.classList.toggle('is-collapsed');
      btn.textContent = isCol ? 'Expand' : 'Collapse';
      const cur = loadDarwinLayout().collapsed || {};
      cur[id] = isCol;
      saveDarwinLayout({ collapsed: cur });
    });
  });

  const resetBtn = document.getElementById('dw-reset-layout-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      localStorage.removeItem(DARWIN_LAYOUT_KEY);
      document.querySelectorAll('.card.is-collapsed').forEach((c) => c.classList.remove('is-collapsed'));
      document.querySelectorAll('[data-dw-collapse]').forEach((b) => { b.textContent = 'Collapse'; });
      document.querySelectorAll('[data-dw-split]').forEach((row) => {
        const panes = Array.from(row.children).filter((el) => el.classList.contains('split-pane'));
        if (panes.length >= 2) {
          panes[0].style.flex = '0 0 52%';
          panes[1].style.flex = '1 1 48%';
        }
      });
      applyDensity('standard');
    });
  }

  // Interactive Regime Canvas hover & click
  const canvas = document.getElementById('regime-canvas');
  const tip = document.getElementById('dw-canvas-tooltip');
  if (canvas && tip) {
    const hitTest = (e) => {
      const rect = canvas.getBoundingClientRect();
      const mx = (e.clientX - rect.left) * (canvas.width / Math.max(1, rect.width));
      const my = (e.clientY - rect.top) * (canvas.height / Math.max(1, rect.height));
      let best = null;
      let minDist = 14;
      for (const pt of dwCanvasPts) {
        const d = Math.hypot(pt.px - mx, pt.py - my);
        if (d < minDist) { minDist = d; best = pt; }
      }
      return { best, rect };
    };
    canvas.addEventListener('mousemove', (e) => {
      const { best, rect } = hitTest(e);
      if (best) {
        const s = best.slot;
        tip.style.display = 'block';
        tip.style.left = `${Math.min(rect.width - 170, Math.max(8, e.clientX - rect.left + 10))}px`;
        tip.style.top = `${Math.max(8, e.clientY - rect.top - 52)}px`;
        tip.innerHTML = `<strong>${esc(s.symbol)}</strong> (${esc(s.stage)})<br/>Cell: ${esc(s.cell_micro)}<br/>x=${esc(s.x_t)} · y=${esc(s.y_t)} · Score=${esc(s.opportunity_score)}`;
      } else {
        tip.style.display = 'none';
      }
    });
    canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
    canvas.addEventListener('click', (e) => {
      const { best } = hitTest(e);
      if (best) showSlotInspector(best.slot);
    });
  }

  // Table filter, multi-column sort, column visibility & CSV export
  const savedDw = loadDarwinLayout();
  if (Array.isArray(savedDw.hiddenCols)) {
    dwHiddenCols = new Set(savedDw.hiddenCols);
  }
  const colBtn = document.getElementById('dw-col-btn');
  const colPop = document.getElementById('dw-col-pop');
  if (colBtn && colPop) {
    const cols = ['Symbol', 'Stage', 'Cell', 'x_t', 'y_t', 'EV_net', 'R_drag', 'Jump', 'Score', 'Warmup', 'Bot(s)'];
    colPop.innerHTML = cols.map((n, idx) => `
      <label><input type="checkbox" data-col-idx="${idx}" ${dwHiddenCols.has(idx) ? '' : 'checked'}> ${esc(n)}</label>
    `).join('');
    colBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = colPop.classList.toggle('open');
      colBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    document.addEventListener('click', (e) => {
      if (!colPop.contains(e.target) && e.target !== colBtn) {
        colPop.classList.remove('open');
        colBtn.setAttribute('aria-expanded', 'false');
      }
    });
    colPop.addEventListener('change', (e) => {
      const cb = e.target;
      if (!cb || cb.type !== 'checkbox') return;
      const idx = Number(cb.dataset.colIdx);
      if (cb.checked) dwHiddenCols.delete(idx);
      else dwHiddenCols.add(idx);
      saveDarwinLayout({ hiddenCols: Array.from(dwHiddenCols) });
      applyDwColumnVisibility();
    });
  }

  const searchInp = document.getElementById('dw-slot-search');
  if (searchInp) {
    searchInp.addEventListener('input', () => {
      dwSlotSearch = searchInp.value;
      if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
    });
  }
  const stageSel = document.getElementById('dw-stage-filter');
  if (stageSel) {
    stageSel.addEventListener('change', () => {
      dwStageFilter = stageSel.value;
      if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
    });
  }
  const cellSel = document.getElementById('dw-cell-filter');
  if (cellSel) {
    cellSel.addEventListener('change', () => {
      dwCellFilter = cellSel.value;
      if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
    });
  }
  document.querySelectorAll('[data-dw-sort]').forEach((th) => {
    th.title = 'Click to sort · Shift+Click for multi-column sort';
    th.addEventListener('click', (e) => {
      const key = th.getAttribute('data-dw-sort');
      const idx = dwSorts.findIndex((s) => s.key === key);
      if (!e.shiftKey) {
        if (idx === 0 && dwSorts.length === 1) {
          dwSorts[0].dir = dwSorts[0].dir === 'desc' ? 'asc' : 'desc';
        } else {
          dwSorts = [{ key, dir: 'desc' }];
        }
      } else {
        if (idx >= 0) dwSorts[idx].dir = dwSorts[idx].dir === 'desc' ? 'asc' : 'desc';
        else dwSorts.push({ key, dir: 'desc' });
      }
      if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
    });
  });
  const csvBtn = document.getElementById('dw-export-csv');
  if (csvBtn) {
    csvBtn.addEventListener('click', () => {
      const rows = getFilteredSortedSlots((latestDarwinData && latestDarwinData.slots) || []);
      const cols = ['symbol', 'stage', 'cell_micro', 'x_t', 'y_t', 'ev_net_pct', 'r_drag', 'jump_ratio', 'opportunity_score', 'warmup_micro', 'assigned_bots'];
      const lines = [cols.join(','), ...rows.map((r) => cols.map((c) => {
        const v = Array.isArray(r[c]) ? r[c].join(';') : (r[c] ?? '');
        return `"${String(v).replace(/"/g, '""')}"`;
      }).join(','))];
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `kronos_darwin_slots_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
  }

  const cmdBtn = document.getElementById('dw-cmd-btn');
  if (cmdBtn) cmdBtn.addEventListener('click', openDarwinCommandPalette);
}

// Native <dialog> Command Palette & Keyboard Shortcuts
let dwCmdDlg = null;

function openDarwinCommandPalette() {
  if (!dwCmdDlg) {
    dwCmdDlg = document.createElement('dialog');
    dwCmdDlg.className = 'cmd-dlg';
    dwCmdDlg.innerHTML = `
      <div class="cmd-head">
        <span style="color:var(--cyan);font-weight:700;">⌘K</span>
        <input type="text" class="cmd-inp" id="dw-cmd-inp" placeholder="Search Darwin Arena commands..." autocomplete="off">
        <span class="kbd">ESC</span>
      </div>
      <div class="cmd-list" id="dw-cmd-list"></div>
    `;
    document.body.appendChild(dwCmdDlg);
    dwCmdDlg.addEventListener('click', (e) => { if (e.target === dwCmdDlg) dwCmdDlg.close(); });
    dwCmdDlg.querySelector('#dw-cmd-inp').addEventListener('input', (e) => renderDarwinCmds(e.target.value));
  }
  const inp = dwCmdDlg.querySelector('#dw-cmd-inp');
  inp.value = '';
  renderDarwinCmds('');
  if (!dwCmdDlg.open) dwCmdDlg.showModal();
  inp.focus();
}

function renderDarwinCmds(q) {
  const cmds = [
    { label: 'Toggle ENFORCE / ADVISORY Mode', kbd: 'M', fn: () => document.getElementById('btn-toggle-mode')?.click() },
    { label: 'Force Bar & Ring Rebalance', kbd: 'B', fn: () => document.getElementById('btn-advance-bar')?.click() },
    { label: 'Cycle Display Density (Std / Compact / Wide)', kbd: 'D', fn: () => document.getElementById('dw-density-btn')?.click() },
    { label: 'Focus Regime Grid (Q1)', kbd: '1', fn: () => document.getElementById('dw-q1-grid')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Bot Habitat Matrix (Q2)', kbd: '2', fn: () => document.getElementById('dw-q2-bots')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Arena Slots Table (Q3)', kbd: '3', fn: () => document.getElementById('dw-q3-table')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Stream Guard & MAP-Elites (Q4)', kbd: '4', fn: () => document.getElementById('dw-q4-guard')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Open ALPHA Brain Policy+Value Arena', kbd: '', fn: () => { window.location.href = '/alpha-brain'; } },
    { label: 'Return to Main Kronos Terminal', kbd: '', fn: () => { window.location.href = '/'; } },
  ];
  const query = String(q || '').trim().toLowerCase();
  const list = query ? cmds.filter((c) => c.label.toLowerCase().includes(query)) : cmds;
  const host = document.getElementById('dw-cmd-list');
  host.innerHTML = list.map((c, i) => `
    <button type="button" class="cmd-item" data-cmd-i="${i}">
      <span>${esc(c.label)}</span>
      ${c.kbd ? `<span class="kbd">${esc(c.kbd)}</span>` : ''}
    </button>
  `).join('');
  host.querySelectorAll('.cmd-item').forEach((btn, i) => {
    btn.addEventListener('click', () => { dwCmdDlg.close(); list[i].fn(); });
  });
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openDarwinCommandPalette();
    return;
  }
  if (e.key === 'Escape') { closeSlotInspector(); return; }
  const tag = (e.target?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (dwCmdDlg && dwCmdDlg.open) return;

  if (e.key === '?') { e.preventDefault(); openDarwinCommandPalette(); }
  else if (e.key.toLowerCase() === 'm') { e.preventDefault(); document.getElementById('btn-toggle-mode')?.click(); }
  else if (e.key.toLowerCase() === 'b') { e.preventDefault(); document.getElementById('btn-advance-bar')?.click(); }
  else if (e.key.toLowerCase() === 'd') { e.preventDefault(); document.getElementById('dw-density-btn')?.click(); }
  else if (['1', '2', '3', '4'].includes(e.key)) {
    const map = { '1': 'dw-q1-grid', '2': 'dw-q2-bots', '3': 'dw-q3-table', '4': 'dw-q4-guard' };
    document.getElementById(map[e.key])?.scrollIntoView({ behavior: 'smooth' });
  }
});

async function fetchDarwin() {
  const res = await fetch('/api/darwin/state');
  if (res.ok) renderDarwin(await res.json());
}

document.getElementById('btn-toggle-mode').addEventListener('click', async () => {
  const res = await fetch('/api/darwin/control/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok ? `Mode updated -> ${d.enforcement_mode} (Active: ${d.enforcement_active})` : `Error: ${d.error}`;
  await fetchDarwin();
});

document.getElementById('btn-advance-bar').addEventListener('click', async () => {
  const res = await fetch('/api/darwin/control/advance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok ? `Bar advanced: ${(d.swaps || []).length} swap(s), ${(d.ws_frames || []).length} WS frame(s).` : `Error: ${d.error}`;
  await fetchDarwin();
});

initDarwinFrame();
fetchDarwin();
if (window.KronosUI && window.KronosUI.registerPollTask) {
  window.KronosUI.registerPollTask('darwin-arena-state', fetchDarwin, 5000);
} else {
  setInterval(() => { if (!document.hidden) fetchDarwin(); }, 5000);
}
