const ALPHA_LAYOUT_KEY = 'kronos_alpha_layout_v1';
let latestAlphaData = null;
let genSorts = [{ key: 'elo_rating', dir: 'desc' }];
let genHiddenCols = new Set();
let genFilterText = '';
let eloCanvasPoints = [];

function loadAlphaLayout() {
  try {
    return JSON.parse(localStorage.getItem(ALPHA_LAYOUT_KEY) || '{}');
  } catch (_) {
    return {};
  }
}

function saveAlphaLayout(patch) {
  try {
    const next = { ...loadAlphaLayout(), ...patch };
    localStorage.setItem(ALPHA_LAYOUT_KEY, JSON.stringify(next));
  } catch (_) {}
}

function escHtml(str) {
  return window.KronosUI ? window.KronosUI.escapeHtml(str) : String(str ?? '');
}

async function fetchAlphaState() {
  const res = await fetch('/api/alpha/state');
  if (!res.ok) return;
  const data = await res.json();
  latestAlphaData = data;
  renderState(data);
}

function drawEloChart(history) {
  const canvas = document.getElementById('elo-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const items = history || [];
  const pts = items.map((item) => parseFloat(item.elo || '1200'));
  eloCanvasPoints = [];
  if (pts.length === 0) return;

  const minY = Math.min(...pts) - 15;
  const maxY = Math.max(...pts) + 15;
  const span = Math.max(1, maxY - minY);

  ctx.strokeStyle = 'rgba(139, 155, 184, 0.14)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const gy = (h / 4) * i;
    ctx.beginPath();
    ctx.moveTo(16, gy);
    ctx.lineTo(w - 16, gy);
    ctx.stroke();
  }

  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = pts.length === 1 ? w / 2 : 24 + (i / (pts.length - 1)) * (w - 48);
    const y = h - 22 - ((v - minY) / span) * (h - 44);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = '#fbbf24';
  pts.forEach((v, i) => {
    const x = pts.length === 1 ? w / 2 : 24 + (i / (pts.length - 1)) * (w - 48);
    const y = h - 22 - ((v - minY) / span) * (h - 44);
    ctx.beginPath();
    ctx.arc(x, y, 4.2, 0, Math.PI * 2);
    ctx.fill();
    eloCanvasPoints.push({
      x,
      y,
      step: items[i]?.step ?? i + 1,
      generation_id: items[i]?.generation_id || `Step ${items[i]?.step ?? i + 1}`,
      elo: String(items[i]?.elo ?? v),
    });
  });
}

function applyGenColumnVisibility() {
  const table = document.getElementById('gen-table');
  if (!table) return;
  table.querySelectorAll('thead th').forEach((th, idx) => {
    th.classList.toggle('col-hidden', genHiddenCols.has(idx));
  });
  table.querySelectorAll('tbody tr').forEach((tr) => {
    if (tr.children.length < 2) return;
    Array.from(tr.children).forEach((td, idx) => {
      td.classList.toggle('col-hidden', genHiddenCols.has(idx));
    });
  });
}

function renderGenerationsTable(generations) {
  const tbody = document.getElementById('gen-tbody');
  const countEl = document.getElementById('q5-gen-count');
  if (!tbody) return;
  const rows = Array.isArray(generations) ? generations.slice() : [];
  if (countEl) countEl.textContent = `${rows.length} generations`;

  // Update header sort attributes
  document.querySelectorAll('[data-gen-sort]').forEach((th) => {
    const key = th.getAttribute('data-gen-sort');
    const found = genSorts.find((s) => s.key === key);
    if (found) th.setAttribute('aria-sort', found.dir === 'asc' ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  });

  const q = genFilterText.trim().toLowerCase();
  const filtered = rows.filter((g) => {
    if (!q) return true;
    return [g.generation_id, g.status, g.parent_id, g.elo_rating]
      .some((v) => String(v || '').toLowerCase().includes(q));
  });

  filtered.sort((a, b) => {
    for (const s of genSorts) {
      const va = a[s.key] ?? '';
      const vb = b[s.key] ?? '';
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

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="msg-empty">No generation manifests match filter.</td></tr>';
    applyGenColumnVisibility();
    return;
  }

  tbody.innerHTML = filtered.map((g) => {
    const st = String(g.status || 'CANDIDATE').toUpperCase();
    const stCol = st === 'CHAMPION' || st === 'ACTIVE' ? '#34d399' : st === 'QUARANTINED' ? '#f87171' : '#8b9bb8';
    return `
      <tr data-gen-id="${escHtml(g.generation_id)}">
        <td><strong>${escHtml(g.generation_id)}</strong></td>
        <td>${escHtml(g.elo_rating ?? '--')}</td>
        <td>${escHtml(g.oos_sortino ?? '--')}</td>
        <td>${escHtml(g.oos_expectancy_pct ?? '--')}%</td>
        <td style="color:${stCol};font-weight:700;">${escHtml(st)}</td>
        <td>${escHtml(g.parent_id || 'ROOT')}</td>
        <td>
          <button type="button" class="btn-xs" onclick="event.stopPropagation(); rollbackToGen('${escHtml(g.generation_id)}')">Rollback</button>
          <button type="button" class="btn-xs" style="color:#f87171;" onclick="event.stopPropagation(); quarantineGen('${escHtml(g.generation_id)}')">Quarantine</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('tr[data-gen-id]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const gid = tr.getAttribute('data-gen-id');
      const gen = rows.find((x) => x.generation_id === gid);
      if (gen) openGenInspector(gen);
    });
  });

  applyGenColumnVisibility();
}

function renderForensics(data) {
  const gm = data.live_gold_mine || {};
  const set = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };

  if (gm.available) {
    set('gm-count', String(gm.live_trades_count ?? 0));
    set('gm-wr', `${gm.live_win_rate_pct ?? '0.0'}%`);
    set('gm-pf', `${gm.live_profit_factor ?? '0.00'}x`);
    const compRet = gm.live_compounded_net_return_pct !== undefined ? `${gm.live_compounded_net_return_pct}%` : '--';
    set('gm-feekill', `${compRet} / ${gm.fee_killed_wins_count ?? 0}`);

    const chipsEl = document.getElementById('gm-chips');
    if (chipsEl) {
      const winners = (gm.top_live_winners || []).map((w) =>
        `<span class="alpha-chip win">+ ${escHtml(w.symbol)} (${escHtml(w.net_return_pct ?? w.pnl_usd ?? '')})</span>`
      );
      const bleeders = (gm.top_live_bleeders || []).map((b) =>
        `<span class="alpha-chip bleed">- ${escHtml(b.symbol)} (${escHtml(b.net_return_pct ?? b.pnl_usd ?? '')})</span>`
      );
      const exits = Object.entries(gm.exit_breakdown || {}).slice(0, 4).map(([k, v]) =>
        `<span class="alpha-chip">${escHtml(k)}: ${escHtml(v.trades)}t (${escHtml(v.win_rate_pct)}% WR)</span>`
      );
      chipsEl.innerHTML = [...winners, ...bleeders, ...exits].join('') || '<span class="alpha-chip">No live cohorts tagged yet.</span>';
    }
  } else {
    set('gm-count', '0');
    set('gm-wr', '0.0%');
    set('gm-pf', '0.00x');
    set('gm-feekill', '0% / 0');
    const chipsEl = document.getElementById('gm-chips');
    if (chipsEl) chipsEl.innerHTML = '<span class="alpha-chip">Awaiting live replay buffer trades (10x weight).</span>';
  }

  const lastCycle = data.last_cycle_result || {};
  const gym = lastCycle.self_play_gym || {};
  const gymTag = document.getElementById('q6-gym-tag');
  if (gymTag) {
    gymTag.textContent = gym.available
      ? `Gym OOS: ${gym.challenger_oos?.net_return_pct ?? '--'}% · PF ${gym.challenger_oos?.profit_factor ?? '--'}x`
      : 'Gym OOS: Standby';
  }

  const duelEl = document.getElementById('gm-gym-duel');
  if (duelEl) {
    if (gym.available) {
      const ch = gym.challenger_oos || {};
      const cmp = gym.champion_oos || {};
      duelEl.innerHTML = `
        <div class="gym-duel-box">
          <span style="color:var(--cyan);">Challenger (${escHtml(lastCycle.challenger_id || 'CAND')})</span>
          <strong>Net ${escHtml(ch.net_return_pct ?? '--')}% · PF ${escHtml(ch.profit_factor ?? '--')}x</strong>
          <span style="color:var(--muted);">${escHtml(ch.trades_executed ?? 0)} trades · ELO ${escHtml(lastCycle.challenger_elo ?? '--')}</span>
        </div>
        <div class="gym-duel-box">
          <span style="color:var(--amber);">Incumbent Champion</span>
          <strong>Net ${escHtml(cmp.net_return_pct ?? '--')}% · PF ${escHtml(cmp.profit_factor ?? '--')}x</strong>
          <span style="color:${lastCycle.promoted ? '#34d399' : '#8b9bb8'};">${lastCycle.promoted ? 'PROMOTED' : 'DEFENDED'} · ELO ${escHtml(lastCycle.champion_elo ?? '--')}</span>
        </div>
      `;
    } else {
      duelEl.innerHTML = `
        <div class="gym-duel-box"><span style="color:var(--muted);">Challenger OOS</span><strong>Standby (${escHtml(data.worker_cycles ?? 0)} cycles)</strong></div>
        <div class="gym-duel-box"><span style="color:var(--muted);">Verdict</span><strong>${escHtml(lastCycle.reason || 'Run Self-Play Cycle')}</strong></div>
      `;
    }
  }

  const flBox = document.getElementById('fleet-learnings-box');
  if (flBox) {
    const fl = data.fleet_learnings || {};
    if (typeof fl === 'string') {
      flBox.textContent = fl;
    } else if (Array.isArray(fl.rules) && fl.rules.length) {
      flBox.innerHTML = fl.rules.slice(0, 5).map((r) => `<div>• ${escHtml(typeof r === 'string' ? r : JSON.stringify(r))}</div>`).join('');
    } else {
      const entries = Object.entries(fl).slice(0, 6);
      flBox.innerHTML = entries.length
        ? entries.map(([k, v]) => `<div><strong style="color:var(--text);">${escHtml(k)}:</strong> ${escHtml(typeof v === 'object' ? JSON.stringify(v) : v)}</div>`).join('')
        : 'Fleet knowledge digest nominal.';
    }
  }
}

function renderState(data) {
  const ns = data.north_star || {};
  if (document.getElementById('ns-raw-ret')) {
    document.getElementById('ns-raw-ret').textContent = `${ns.raw_fleet_net_return_pct ?? '0.00'}%`;
    document.getElementById('ns-alpha-ret').textContent = `${ns.alpha_filtered_net_return_pct ?? '0.00'}%`;
    const deltaVal = parseFloat(ns.alpha_edge_delta_pct || '0');
    const deltaEl = document.getElementById('ns-edge-delta');
    deltaEl.textContent = `${deltaVal >= 0 ? '+' : ''}${deltaVal.toFixed(2)}%`;
    deltaEl.style.color = deltaVal >= 0 ? '#34d399' : '#f87171';
    document.getElementById('ns-pf').textContent = `${ns.alpha_profit_factor ?? '0.00'}x`;
    document.getElementById('ns-dd').textContent = `${ns.alpha_max_drawdown_pct ?? '0.00'}%`;
    const stNum = ns.stage_number || 1;
    document.getElementById('stage-1-pill').className = `pill ${stNum >= 1 ? 'pill-green' : ''}`;
    document.getElementById('stage-2-pill').className = `pill ${stNum >= 2 ? 'pill-green' : ''}`;
    document.getElementById('stage-3-pill').className = `pill ${stNum >= 3 ? 'pill-gold' : ''}`;
  }

  const champ = data.active_champion || {};
  document.getElementById('hdr-gen').textContent = champ.generation_id || 'ALPHA_Gen_1';
  document.getElementById('hdr-elo').textContent = `ELO ${champ.elo_rating || '1200.00'}`;
  const cycEl = document.getElementById('hdr-cycles');
  if (cycEl) cycEl.textContent = `Cycles: ${data.worker_cycles ?? 0}`;

  const dwEl = document.getElementById('hdr-darwin');
  const da = data.darwin_alignment;
  if (dwEl && da) {
    dwEl.textContent = `Darwin ${da.execution_ring_count}/12 · ${da.enforcement_mode}`;
  }

  // Darwin Alignment & Hydration Strip
  if (da) {
    const tideEl = document.getElementById('da-btc-tide');
    const guardEl = document.getElementById('da-guard-zone');
    const cellsEl = document.getElementById('da-cells-summary');
    const ringEl = document.getElementById('da-ring-symbols');
    if (tideEl) tideEl.textContent = `BTC 1m: ${da.btc_tide_1m_pct ?? '--'}`;
    if (guardEl) {
      guardEl.textContent = `Guard: ${da.stream_guard_zone || 'GREEN'} (${da.ws_connected ? 'WS ON' : 'WS OFF'})`;
      guardEl.className = `pill ${da.stream_guard_zone === 'RED' ? 'pill-red' : 'pill-green'}`;
    }
    if (cellsEl && da.cell_counts) {
      const cc = da.cell_counts;
      cellsEl.textContent = `Arena ${da.active_arena_count ?? 0} · A:${cc.CELL_A_TREND ?? 0} B:${cc.CELL_B_RANGE ?? 0} D:${cc.CELL_D_VOL_IMPULSE ?? 0} C:${cc.CELL_C_TOXIC_CHOP ?? 0}`;
    }
    if (ringEl) {
      const syms = Array.isArray(da.execution_ring_symbols) ? da.execution_ring_symbols : [];
      ringEl.innerHTML = syms.slice(0, 8).map((s) => `<span class="da-ring-chip">${escHtml(s)}</span>`).join('');
    }
  }
  const hydEl = document.getElementById('da-hydration-summary');
  if (hydEl) {
    const hs = data.hydration_stats || {};
    const parts = Object.entries(hs).map(([k, v]) => `${k}: ${v}`);
    hydEl.textContent = parts.length ? parts.join(' · ') : `Cycles: ${data.worker_cycles ?? 0}`;
  }

  const stEl = document.getElementById('hdr-status');
  stEl.textContent = data.training_paused ? 'TRAINING PAUSED' : 'TRAINING ACTIVE';
  stEl.className = `pill ${data.training_paused ? 'pill-red' : 'pill-green'}`;
  document.getElementById('btn-pause').textContent = data.training_paused ? 'Resume Training' : 'Pause Training';

  document.getElementById('q1-champ').textContent = champ.generation_id || '—';
  document.getElementById('q1-elo-val').textContent = champ.elo_rating || '1200.00';
  document.getElementById('q1-peak-elo').textContent = data.peak_elo || '1200.00';
  document.getElementById('q1-sortino').textContent = champ.oos_sortino || '0';
  document.getElementById('q1-exp-delta').textContent = `Δ Expectancy: ${data.expectancy_delta_pct ?? '0'}%`;
  drawEloChart(data.elo_history);

  const nm = data.neural_mastery || {};
  const ent = parseFloat(nm.policy_entropy || '1');
  const rmse = parseFloat(nm.value_calibration_rmse || '0');
  const par = parseFloat(nm.live_paper_parity_pct || '100');
  const bias = parseFloat(nm.optimism_bias_pct || '0');
  document.getElementById('q2-entropy').textContent = nm.policy_entropy ?? ent.toFixed(4);
  document.getElementById('bar-entropy').style.width = `${Math.min(100, Math.max(0, ent * 100))}%`;
  document.getElementById('q2-rmse').textContent = nm.value_calibration_rmse ?? rmse.toFixed(4);
  document.getElementById('bar-rmse').style.width = `${Math.min(100, Math.max(5, rmse * 1000))}%`;
  document.getElementById('q2-parity').textContent = `${nm.live_paper_parity_pct ?? par.toFixed(2)}%`;
  document.getElementById('q2-parity-badge').textContent = nm.parity_drift_flagged ? `DRIFT ALERT (${par.toFixed(1)}%)` : `Parity: ${nm.live_paper_parity_pct ?? par.toFixed(2)}%`;
  document.getElementById('bar-parity').style.width = `${Math.min(100, Math.max(0, par))}%`;
  const biasEl = document.getElementById('q2-bias');
  const barBias = document.getElementById('bar-bias');
  if (biasEl) biasEl.textContent = `${nm.optimism_bias_pct ?? '0.00'}%`;
  if (barBias) barBias.style.width = `${Math.min(100, Math.max(4, Math.abs(bias)))}%`;

  const prov = nm.provenance || {};
  const cnts = prov.counts || {};
  document.getElementById('prov-live').textContent = cnts.LIVE ?? 0;
  document.getElementById('prov-paper').textContent = cnts.REALISTIC_PAPER ?? 0;
  document.getElementById('prov-ghost').textContent = cnts.GHOST_BLOCKED ?? 0;
  document.getElementById('prov-legacy').textContent = prov.quarantined_legacy_count ?? 0;
  document.getElementById('prov-clusters').textContent = prov.episode_cluster_count ?? 0;

  const botsEl = document.getElementById('prov-fleet-bots');
  if (botsEl && Array.isArray(nm.fleet_bots)) {
    botsEl.innerHTML = nm.fleet_bots
      .map((b) => `<span style="padding:2px 7px;border-radius:4px;background:#0d1320;border:1px solid #243049;color:#cbd5e1;">${escHtml(b.bot_label || b.bot_id)}: <strong style="color:#38bdf8;">${b.live_trades ?? 0}L</strong> / <strong style="color:#34d399;">${b.paper_trades ?? 0}P</strong></span>`)
      .join('');
  }

  const feed = document.getElementById('msg-feed');
  const msgs = data.messages || [];
  if (msgs.length === 0) {
    feed.innerHTML = '<div class="msg-empty">No milestones emitted yet. Ask ALPHA below.</div>';
  } else {
    feed.innerHTML = msgs.slice().reverse().map((m) => `
      <div class="msg-item ${escHtml(m.severity)}">
        <div class="msg-meta"><span>${escHtml(m.category)} &middot; ${escHtml(m.provider_used)} (${escHtml(m.model_used)})</span><span>${escHtml((m.timestamp_utc || '').slice(11, 19))}Z</span></div>
        <strong>${escHtml(m.title)}</strong>
        <p>${escHtml(m.body)}</p>
      </div>
    `).join('');
  }

  const ph = data.provider_health || {};
  const gem = ph.gemini || {};
  const oll = ph.ollama || {};
  document.getElementById('prov-gem-model').textContent = gem.model || 'gemini-3.8-flash';
  document.getElementById('prov-gem-status').textContent = gem.status || '—';
  document.getElementById('prov-gem-quota').textContent = `${gem.rpm_used ?? 0}/${gem.rpm_limit ?? 10} | ${gem.rpd_used ?? 0}/${gem.rpd_limit ?? 200}`;
  document.getElementById('prov-gem-429').textContent = gem.http_429_count ?? 0;
  document.getElementById('prov-oll-model').textContent = oll.model || 'qwen3:4b';
  document.getElementById('prov-oll-status').textContent = oll.status || '—';
  document.getElementById('prov-oll-lat').textContent = `${oll.last_latency_ms ?? 0} ms`;
  document.getElementById('prov-oll-failovers').textContent = oll.failovers_handled ?? 0;

  renderGenerationsTable(data.generations || []);
  renderForensics(data);
}

async function postControl(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const data = await res.json();
  document.getElementById('ctrl-toast').textContent = res.ok ? `Action applied: ${JSON.stringify(data).slice(0, 110)}` : `Error: ${data.error}`;
  await fetchAlphaState();
}

window.rollbackToGen = async function (genId) {
  const ok = window.KronosUI?.showAppConfirm
    ? await window.KronosUI.showAppConfirm({ title: 'Rollback Champion Generation', message: `Rollback active champion to ${genId}?`, confirmText: 'Rollback' })
    : true;
  if (!ok) return;
  await postControl('/api/alpha/control/rollback', { generation_id: genId });
};

window.quarantineGen = async function (genId) {
  const ok = window.KronosUI?.showAppConfirm
    ? await window.KronosUI.showAppConfirm({ title: 'Quarantine Generation', message: `Quarantine ${genId} and remove from promotion pool?`, confirmText: 'Quarantine', danger: true })
    : true;
  if (!ok) return;
  await postControl('/api/alpha/control/quarantine', { generation_id: genId });
};

function initAlphaFrame() {
  const saved = loadAlphaLayout();
  const densities = ['standard', 'compact', 'expanded'];
  const applyDensity = (mode) => {
    const valid = densities.includes(mode) ? mode : 'standard';
    document.body.setAttribute('data-density', valid);
    const btn = document.getElementById('alpha-density-btn');
    if (btn) btn.textContent = valid === 'compact' ? 'DENSITY: COMPACT' : valid === 'expanded' ? 'DENSITY: WIDE' : 'DENSITY: STD';
    saveAlphaLayout({ density: valid });
  };
  applyDensity(saved.density || 'standard');

  const densityBtn = document.getElementById('alpha-density-btn');
  if (densityBtn) {
    densityBtn.addEventListener('click', () => {
      const cur = document.body.getAttribute('data-density') || 'standard';
      applyDensity(densities[(densities.indexOf(cur) + 1) % densities.length]);
    });
  }

  // Resizable split rows
  const splits = saved.splits || {};
  document.querySelectorAll('[data-alpha-split]').forEach((row) => {
    const key = row.getAttribute('data-alpha-split');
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
      const curSplits = loadAlphaLayout().splits || {};
      curSplits[key] = Number(pct.toFixed(1));
      saveAlphaLayout({ splits: curSplits });
    });
    const stop = () => { dragging = false; splitter.classList.remove('dragging'); };
    splitter.addEventListener('pointerup', stop);
    splitter.addEventListener('pointercancel', stop);
    splitter.addEventListener('dblclick', () => {
      panes[0].style.flex = '0 0 50%';
      panes[1].style.flex = '1 1 50%';
      const curSplits = loadAlphaLayout().splits || {};
      delete curSplits[key];
      saveAlphaLayout({ splits: curSplits });
    });
  });

  // Collapsible cards
  const collapsed = saved.collapsed || {};
  document.querySelectorAll('[data-alpha-collapse]').forEach((btn) => {
    const cardId = btn.getAttribute('data-alpha-collapse');
    const card = document.getElementById(cardId);
    if (!card) return;
    if (collapsed[cardId]) {
      card.classList.add('is-collapsed');
      btn.textContent = 'Expand';
    }
    btn.addEventListener('click', () => {
      const isCol = card.classList.toggle('is-collapsed');
      btn.textContent = isCol ? 'Expand' : 'Collapse';
      const cur = loadAlphaLayout().collapsed || {};
      cur[cardId] = isCol;
      saveAlphaLayout({ collapsed: cur });
    });
  });

  const resetBtn = document.getElementById('alpha-reset-layout-btn');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      localStorage.removeItem(ALPHA_LAYOUT_KEY);
      document.querySelectorAll('.card.is-collapsed').forEach((c) => c.classList.remove('is-collapsed'));
      document.querySelectorAll('[data-alpha-collapse]').forEach((b) => { b.textContent = 'Collapse'; });
      document.querySelectorAll('[data-alpha-split]').forEach((row) => {
        const panes = Array.from(row.children).filter((el) => el.classList.contains('split-pane'));
        if (panes.length >= 2) {
          panes[0].style.flex = '0 0 50%';
          panes[1].style.flex = '1 1 50%';
        }
      });
      applyDensity('standard');
    });
  }

  // Interactive ELO canvas hover tooltip
  const canvas = document.getElementById('elo-canvas');
  const tip = document.getElementById('elo-tooltip');
  if (canvas && tip) {
    canvas.addEventListener('mousemove', (e) => {
      const rect = canvas.getBoundingClientRect();
      const scaleX = canvas.width / Math.max(1, rect.width);
      const scaleY = canvas.height / Math.max(1, rect.height);
      const mx = (e.clientX - rect.left) * scaleX;
      const my = (e.clientY - rect.top) * scaleY;
      let hit = null;
      let bestDist = 18;
      for (const pt of eloCanvasPoints) {
        const d = Math.hypot(pt.x - mx, pt.y - my);
        if (d < bestDist) { bestDist = d; hit = pt; }
      }
      if (hit) {
        tip.style.display = 'block';
        tip.style.left = `${Math.min(rect.width - 130, Math.max(8, e.clientX - rect.left + 10))}px`;
        tip.style.top = `${Math.max(6, e.clientY - rect.top - 32)}px`;
        tip.innerHTML = `<strong>${escHtml(hit.generation_id)}</strong><br/>ELO: ${escHtml(hit.elo)}`;
      } else {
        tip.style.display = 'none';
      }
    });
    canvas.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  }

  // Generations filter, multi-column sort, column visibility & CSV export
  const savedLayout = loadAlphaLayout();
  if (Array.isArray(savedLayout.hiddenCols)) {
    genHiddenCols = new Set(savedLayout.hiddenCols);
  }
  const colBtn = document.getElementById('gen-col-btn');
  const colPop = document.getElementById('gen-col-pop');
  if (colBtn && colPop) {
    const colNames = ['Generation', 'ELO', 'Sortino', 'Expectancy', 'Status', 'Parent', 'Action'];
    colPop.innerHTML = colNames.map((n, idx) => `
      <label><input type="checkbox" data-col-idx="${idx}" ${genHiddenCols.has(idx) ? '' : 'checked'}> ${escHtml(n)}</label>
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
      if (cb.checked) genHiddenCols.delete(idx);
      else genHiddenCols.add(idx);
      saveAlphaLayout({ hiddenCols: Array.from(genHiddenCols) });
      applyGenColumnVisibility();
    });
  }

  const filterInp = document.getElementById('gen-filter-input');
  if (filterInp) {
    filterInp.addEventListener('input', () => {
      genFilterText = filterInp.value;
      if (latestAlphaData) renderGenerationsTable(latestAlphaData.generations || []);
    });
  }
  document.querySelectorAll('[data-gen-sort]').forEach((th) => {
    th.title = 'Click to sort · Shift+Click for multi-column sort';
    th.addEventListener('click', (e) => {
      const key = th.getAttribute('data-gen-sort');
      const idx = genSorts.findIndex((s) => s.key === key);
      if (!e.shiftKey) {
        if (idx === 0 && genSorts.length === 1) {
          genSorts[0].dir = genSorts[0].dir === 'desc' ? 'asc' : 'desc';
        } else {
          genSorts = [{ key, dir: 'desc' }];
        }
      } else {
        if (idx >= 0) genSorts[idx].dir = genSorts[idx].dir === 'desc' ? 'asc' : 'desc';
        else genSorts.push({ key, dir: 'desc' });
      }
      if (latestAlphaData) renderGenerationsTable(latestAlphaData.generations || []);
    });
  });
  const csvBtn = document.getElementById('gen-export-csv');
  if (csvBtn) {
    csvBtn.addEventListener('click', () => {
      const gens = (latestAlphaData && latestAlphaData.generations) || [];
      const cols = ['generation_id', 'elo_rating', 'oos_sortino', 'oos_expectancy_pct', 'status', 'parent_id'];
      const lines = [cols.join(','), ...gens.map((g) => cols.map((c) => `"${String(g[c] ?? '').replace(/"/g, '""')}"`).join(','))];
      const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `kronos_alpha_generations_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
  }

  const cmdBtn = document.getElementById('alpha-cmd-btn');
  if (cmdBtn) cmdBtn.addEventListener('click', openAlphaCommandPalette);
}

// ------------------------------------------------------------------------
// SLIDE-OVER GENERATION MANIFEST INSPECTOR DRAWER
// ------------------------------------------------------------------------
let genBackdrop = null;
let genDrawer = null;

function ensureGenDrawer() {
  if (genDrawer) return;
  genBackdrop = document.createElement('div');
  genBackdrop.className = 'slide-backdrop';
  genDrawer = document.createElement('aside');
  genDrawer.className = 'slide-drawer';
  genDrawer.setAttribute('role', 'dialog');
  genDrawer.setAttribute('aria-modal', 'true');
  genDrawer.setAttribute('aria-label', 'Generation Manifest Inspector');
  genDrawer.innerHTML = `
    <div class="slide-hdr">
      <div>
        <strong id="gen-insp-title" style="color:var(--cyan);">Generation Manifest</strong>
        <div id="gen-insp-sub" style="font-size:0.7rem;color:var(--muted);">Policy+Value Arena</div>
      </div>
      <button type="button" class="btn-xs" id="gen-insp-close">ESC · Close</button>
    </div>
    <div class="slide-body" id="gen-insp-body"></div>
    <div class="slide-foot" id="gen-insp-foot"></div>
  `;
  document.body.appendChild(genBackdrop);
  document.body.appendChild(genDrawer);
  genBackdrop.addEventListener('click', closeGenInspector);
  genDrawer.querySelector('#gen-insp-close').addEventListener('click', closeGenInspector);
}

function openGenInspector(gen) {
  ensureGenDrawer();
  document.getElementById('gen-insp-title').textContent = gen.generation_id || 'Generation';
  document.getElementById('gen-insp-sub').textContent = `Status: ${gen.status || 'CANDIDATE'} · Parent: ${gen.parent_id || 'ROOT'}`;
  const fields = Object.entries(gen).filter(([, v]) => typeof v !== 'object' || v === null);
  document.getElementById('gen-insp-body').innerHTML = `
    <div class="slide-kv-grid">
      ${fields.map(([k, v]) => `
        <div class="slide-kv">
          <label>${escHtml(k)}</label>
          <strong>${escHtml(v ?? '--')}</strong>
        </div>
      `).join('')}
    </div>
    <div class="prov-box">
      <h3>Full Manifest Payload</h3>
      <pre style="font-size:0.68rem;color:#a5f3fc;white-space:pre-wrap;word-break:break-word;">${escHtml(JSON.stringify(gen, null, 2))}</pre>
    </div>
  `;
  document.getElementById('gen-insp-foot').innerHTML = `
    <div style="display:flex;gap:8px;">
      <button type="button" class="btn btn-cyan" onclick="closeGenInspector(); rollbackToGen('${escHtml(gen.generation_id)}')">Rollback Here</button>
      <button type="button" class="btn btn-red" onclick="closeGenInspector(); quarantineGen('${escHtml(gen.generation_id)}')">Quarantine</button>
    </div>
    <button type="button" class="btn-xs" onclick="closeGenInspector()">Close</button>
  `;
  genBackdrop.classList.add('open');
  genDrawer.classList.add('open');
}

function closeGenInspector() {
  if (genBackdrop) genBackdrop.classList.remove('open');
  if (genDrawer) genDrawer.classList.remove('open');
}
window.closeGenInspector = closeGenInspector;

// ------------------------------------------------------------------------
// NATIVE <dialog> COMMAND PALETTE & KEYBOARD SHORTCUTS
// ------------------------------------------------------------------------
let alphaCmdDlg = null;

function openAlphaCommandPalette() {
  if (!alphaCmdDlg) {
    alphaCmdDlg = document.createElement('dialog');
    alphaCmdDlg.className = 'cmd-dlg';
    alphaCmdDlg.innerHTML = `
      <div class="cmd-head">
        <span style="color:var(--cyan);font-weight:700;">⌘K</span>
        <input type="text" class="cmd-inp" id="alpha-cmd-inp" placeholder="Search ALPHA commands or jump to quadrant..." autocomplete="off">
        <span class="kbd">ESC</span>
      </div>
      <div class="cmd-list" id="alpha-cmd-list"></div>
    `;
    document.body.appendChild(alphaCmdDlg);
    alphaCmdDlg.addEventListener('click', (e) => { if (e.target === alphaCmdDlg) alphaCmdDlg.close(); });
    alphaCmdDlg.querySelector('#alpha-cmd-inp').addEventListener('input', (e) => renderAlphaCmds(e.target.value));
  }
  const inp = alphaCmdDlg.querySelector('#alpha-cmd-inp');
  inp.value = '';
  renderAlphaCmds('');
  if (!alphaCmdDlg.open) alphaCmdDlg.showModal();
  inp.focus();
}

function renderAlphaCmds(q) {
  const cmds = [
    { label: 'Run Self-Play Training Cycle', kbd: 'T', fn: () => document.getElementById('btn-train')?.click() },
    { label: 'Toggle Training Pause / Resume', kbd: 'P', fn: () => document.getElementById('btn-pause')?.click() },
    { label: 'Cycle Display Density (Std / Compact / Wide)', kbd: 'D', fn: () => document.getElementById('alpha-density-btn')?.click() },
    { label: 'Focus Q1: Learning Curve & ELO Arena', kbd: '1', fn: () => document.getElementById('q1-elo')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Q2: Neural Mastery Parametrics', kbd: '2', fn: () => document.getElementById('q2-mastery')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Q3: ALPHA Direct Messenger', kbd: '3', fn: () => document.getElementById('ask-input')?.focus() },
    { label: 'Focus Q5: Arena Generations Ledger', kbd: '5', fn: () => document.getElementById('q5-generations')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Focus Q6: Live Gold Mine & Gym Forensics', kbd: '6', fn: () => document.getElementById('q6-forensics')?.scrollIntoView({ behavior: 'smooth' }) },
    { label: 'Open Darwin Natural Selection Arena', kbd: '', fn: () => { window.location.href = '/darwin-arena'; } },
    { label: 'Return to Main Kronos Terminal', kbd: '', fn: () => { window.location.href = '/'; } },
  ];
  const query = String(q || '').trim().toLowerCase();
  const list = query ? cmds.filter((c) => c.label.toLowerCase().includes(query)) : cmds;
  const host = document.getElementById('alpha-cmd-list');
  host.innerHTML = list.map((c, i) => `
    <button type="button" class="cmd-item" data-cmd-i="${i}">
      <span>${escHtml(c.label)}</span>
      ${c.kbd ? `<span class="kbd">${escHtml(c.kbd)}</span>` : ''}
    </button>
  `).join('');
  host.querySelectorAll('.cmd-item').forEach((btn, i) => {
    btn.addEventListener('click', () => { alphaCmdDlg.close(); list[i].fn(); });
  });
}

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    openAlphaCommandPalette();
    return;
  }
  if (e.key === 'Escape') { closeGenInspector(); return; }
  const tag = (e.target?.tagName || '').toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (alphaCmdDlg && alphaCmdDlg.open) return;

  if (e.key === '?') { e.preventDefault(); openAlphaCommandPalette(); }
  else if (e.key.toLowerCase() === 't') { e.preventDefault(); document.getElementById('btn-train')?.click(); }
  else if (e.key.toLowerCase() === 'e') { e.preventDefault(); document.getElementById('btn-evolve')?.click(); }
  else if (e.key.toLowerCase() === 'p') { e.preventDefault(); document.getElementById('btn-pause')?.click(); }
  else if (e.key.toLowerCase() === 'd') { e.preventDefault(); document.getElementById('alpha-density-btn')?.click(); }
  else if (['1', '2', '3', '4', '5', '6'].includes(e.key)) {
    const map = { '1': 'q1-elo', '2': 'q2-mastery', '3': 'q3-messenger', '4': 'q4-controls', '5': 'q5-generations', '6': 'q6-forensics' };
    document.getElementById(map[e.key])?.scrollIntoView({ behavior: 'smooth' });
  }
});

document.getElementById('ask-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('ask-input');
  const btn = document.getElementById('ask-submit');
  const statusEl = document.getElementById('ask-status');
  const provEl = document.getElementById('ask-provider');
  const q = input.value.trim();
  if (!q) return;
  input.value = '';
  btn.disabled = true;
  statusEl.textContent = `ALPHA is reasoning (${provEl.value === 'GEMINI_VIP' ? 'Gemini VIP -> Ollama failover' : 'Local Ollama qwen3:4b'})...`;
  try {
    const res = await fetch('/api/alpha/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q, provider: provEl.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      statusEl.textContent = `Ask error: ${data.error || res.status}`;
    } else {
      const m = data.message || {};
      statusEl.textContent = `Answered via ${m.provider_used || 'AI'} (${m.model_used || ''})`;
    }
  } catch (err) {
    statusEl.textContent = `Network error: ${err.message}`;
  } finally {
    btn.disabled = false;
    await fetchAlphaState();
  }
});

document.getElementById('btn-train').addEventListener('click', () => postControl('/api/alpha/control/train', {}));
document.getElementById('btn-evolve')?.addEventListener('click', () => postControl('/api/alpha/control/evolve', { n_candidates: 12 }));
document.getElementById('btn-pause').addEventListener('click', () => postControl('/api/alpha/control/pause', {}));
document.getElementById('btn-quarantine').addEventListener('click', () => postControl('/api/alpha/control/quarantine', {}));
document.getElementById('btn-rollback').addEventListener('click', () => postControl('/api/alpha/control/rollback', {}));

initAlphaFrame();
fetchAlphaState();
if (window.KronosUI && window.KronosUI.registerPollTask) {
  window.KronosUI.registerPollTask('alpha-brain-state', fetchAlphaState, 10000);
} else {
  setInterval(() => { if (!document.hidden) fetchAlphaState(); }, 10000);
}
