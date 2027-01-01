const DARWIN_LAYOUT_KEY = 'kronos_darwin_layout_v1';
let latestDarwinData = null;
let dwSlotSearch = '';
let dwStageFilter = 'ALL';
let dwCellFilter = 'ALL';
let dwSort = { key: 'opportunity_score', dir: 'desc' };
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
  // Cell C (top center)
  ctx.fillStyle = 'rgba(248, 113, 113, 0.12)';
  ctx.fillRect(xNeg, pad, xPos - xNeg, yCut - pad);
  // Cell D (top left & right)
  ctx.fillStyle = 'rgba(251, 191, 36, 0.10)';
  ctx.fillRect(pad, pad, xNeg - pad, yCut - pad);
  ctx.fillRect(xPos, pad, (w - pad) - xPos, yCut - pad);
  // Cell B (bottom center)
  ctx.fillStyle = 'rgba(34, 211, 238, 0.10)';
  ctx.fillRect(xNeg, yCut, xPos - xNeg, (h - pad) - yCut);
  // Cell A (bottom left & right)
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

function showSlotInspector(slot) {
  const bar = document.getElementById('dw-inspect-bar');
  if (!bar || !slot) return;
  dwSelectedSymbol = slot.symbol;
  bar.classList.add('open');
  bar.innerHTML = `
    <div>
      <strong style="color:#22d3ee;">${esc(slot.symbol)}</strong>
      <span style="color:#8b9bb8;"> · ${esc(slot.stage)} · ${esc(slot.cell_micro)}</span>
      <span style="color:#e6edf7;"> · x=${esc(slot.x_t)} y=${esc(slot.y_t)} · R_drag=${esc(slot.r_drag)} · Score=${esc(slot.opportunity_score)} · Bots=${esc((slot.assigned_bots || []).join(', ') || 'None')}</span>
    </div>
    <button type="button" class="btn-xs" onclick="closeSlotInspector()">Clear</button>
  `;
  if (latestDarwinData) {
    drawRegimeGrid(latestDarwinData.slots, latestDarwinData.regime_thresholds);
    renderSlotsTable(latestDarwinData.slots || []);
  }
}

window.closeSlotInspector = function () {
  dwSelectedSymbol = null;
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
    const k = dwSort.key;
    const va = Array.isArray(a[k]) ? a[k].join(',') : (a[k] ?? '');
    const vb = Array.isArray(b[k]) ? b[k].join(',') : (b[k] ?? '');
    const na = Number(va);
    const nb = Number(vb);
    let cmp = 0;
    if (Number.isFinite(na) && Number.isFinite(nb) && String(va) !== '' && String(vb) !== '') {
      cmp = na - nb;
    } else {
      cmp = String(va).localeCompare(String(vb));
    }
    return dwSort.dir === 'desc' ? -cmp : cmp;
  });
  return list;
}

function renderSlotsTable(slots) {
  const tbody = document.getElementById('slots-tbody');
  const countTag = document.getElementById('dw-slot-count');
  if (!tbody) return;

  const filtered = getFilteredSortedSlots(slots);
  if (countTag) countTag.textContent = `${filtered.length} / ${(slots || []).length} slots`;

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="muted-cell">No arena slots match active filters.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.map((s) => {
    const isSel = dwSelectedSymbol && dwSelectedSymbol === s.symbol;
    const evDisplay = s.ev_net_pct !== undefined && s.ev_net_pct !== null ? `${(parseFloat(s.ev_net_pct) * 100).toFixed(2)}%` : '--';
    return `
      <tr class="dw-slot-row ${isSel ? 'is-selected' : ''}" data-slot-sym="${esc(s.symbol)}">
        <td><strong>${esc(s.symbol)}</strong></td>
        <td>${esc(s.stage)}</td>
        <td>${esc(String(s.cell_micro || '').replace('CELL_', ''))}</td>
        <td>${esc(s.x_t)}</td>
        <td>${esc(s.y_t)}</td>
        <td>${evDisplay}</td>
        <td>${esc(s.r_drag)}</td>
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
}

function renderDarwin(data) {
  latestDarwinData = data;
  const wsEl = document.getElementById('dw-ws-pill');
  wsEl.textContent = data.ws_connected ? 'WS: !ticker@arr LIVE (0 REST)' : 'WS: RECONNECTING';
  wsEl.className = `pill ${data.ws_connected ? 'pill-green' : 'pill-red'}`;

  const modeEl = document.getElementById('dw-mode-pill');
  modeEl.textContent = `MODE: ${data.enforcement_mode}${data.enforcement_active ? ' (ACTIVE)' : ' (WARMING)'}`;
  modeEl.className = `pill ${data.enforcement_mode === 'ENFORCE' ? 'pill-green' : 'pill-amber'}`;
  document.getElementById('btn-toggle-mode').textContent =
    data.enforcement_mode === 'ENFORCE' ? 'Switch to ADVISORY Mode' : 'Switch to ENFORCE Mode';

  const tide = (parseFloat(data.btc_tide_1m_pct || '0') * 100).toFixed(3);
  document.getElementById('dw-btc-pill').textContent = `BTC 1m Tide: ${tide}%`;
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

  const champs = data.champions || {};
  document.getElementById('champ-list').innerHTML = Object.entries(champs).map(([k, v]) => `
    <div class="champ-item">
      <strong>${esc(k)}</strong>
      <div style="color:#8b9bb8;">${esc(v.genome_id)} &middot; Kelly ${esc(v.kelly_fraction)} &middot; Promos ${esc(v.promotions)}</div>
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

  // Table filter, sort & CSV export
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
    th.addEventListener('click', () => {
      const key = th.getAttribute('data-dw-sort');
      if (dwSort.key === key) dwSort.dir = dwSort.dir === 'desc' ? 'asc' : 'desc';
      else { dwSort.key = key; dwSort.dir = 'desc'; }
      if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
    });
  });
  const csvBtn = document.getElementById('dw-export-csv');
  if (csvBtn) {
    csvBtn.addEventListener('click', () => {
      const rows = getFilteredSortedSlots((latestDarwinData && latestDarwinData.slots) || []);
      const cols = ['symbol', 'stage', 'cell_micro', 'x_t', 'y_t', 'ev_net_pct', 'r_drag', 'opportunity_score', 'warmup_micro', 'assigned_bots'];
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
}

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
