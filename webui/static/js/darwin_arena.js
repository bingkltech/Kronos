function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const radar = {
  slots: [],
  thresholds: { tau_x: '0.35', tau_y: '0.55' },
  pos: new Map(),
  hover: null,
  w: 640,
  h: 320,
  dpr: 1,
  lastFrame: 0,
};

let currentFilter = 'ALL';
let latestDarwinData = null;

const CELL_COLORS = {
  CELL_A_TREND:       { main: '#10b981', glow: 'rgba(16, 185, 129, 0.55)', label: 'TREND' },
  CELL_B_RANGE:       { main: '#06b6d4', glow: 'rgba(6, 182, 212, 0.55)',  label: 'RANGE' },
  CELL_D_VOL_IMPULSE: { main: '#f59e0b', glow: 'rgba(245, 158, 11, 0.60)', label: 'IMPULSE' },
  CELL_C_TOXIC_CHOP:  { main: '#ef4444', glow: 'rgba(239, 68, 68, 0.60)',  label: 'TOXIC CHOP' },
};

function resizeRadarCanvas() {
  const canvas = document.getElementById('regime-canvas');
  if (!canvas || !canvas.parentElement) return;
  const rect = canvas.parentElement.getBoundingClientRect();
  const w = Math.max(360, Math.floor(rect.width - 28));
  const h = Math.max(280, Math.min(350, Math.floor(w * 0.50)));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  radar.w = w;
  radar.h = h;
  radar.dpr = dpr;
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
}

function drawRegimeGrid(now) {
  const canvas = document.getElementById('regime-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const { w, h, dpr } = radar;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const padL = 42, padR = 18, padT = 26, padB = 34;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const tx = parseFloat(radar.thresholds?.tau_x || '0.35');
  const ty = parseFloat(radar.thresholds?.tau_y || '0.55');
  const mapX = (x) => padL + ((x + 1) / 2) * plotW;
  const mapY = (y) => (h - padB) - y * plotH;

  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#070c18');
  bg.addColorStop(1, '#0d1528');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const yCut = mapY(ty);
  const xNeg = mapX(-tx);
  const xPos = mapX(tx);
  const xMid = mapX(0);

  const fillCell = (x, y, cw, ch, cTop, cBot) => {
    const g = ctx.createLinearGradient(x, y, x, y + ch);
    g.addColorStop(0, cTop);
    g.addColorStop(1, cBot);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, cw, ch);
  };
  fillCell(xNeg, padT, xPos - xNeg, yCut - padT, 'rgba(239,68,68,0.28)', 'rgba(239,68,68,0.10)');
  fillCell(padL, padT, xNeg - padL, yCut - padT, 'rgba(245,158,11,0.24)', 'rgba(245,158,11,0.08)');
  fillCell(xPos, padT, (w - padR) - xPos, yCut - padT, 'rgba(245,158,11,0.24)', 'rgba(245,158,11,0.08)');
  fillCell(xNeg, yCut, xPos - xNeg, (h - padB) - yCut, 'rgba(6,182,212,0.14)', 'rgba(6,182,212,0.26)');
  fillCell(padL, yCut, xNeg - padL, (h - padB) - yCut, 'rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)');
  fillCell(xPos, yCut, (w - padR) - xPos, (h - padB) - yCut, 'rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)');

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.10)';
  ctx.lineWidth = 1;
  for (let gx = -1; gx <= 1; gx += 0.25) {
    const px = mapX(gx);
    ctx.beginPath(); ctx.moveTo(px, padT); ctx.lineTo(px, h - padB); ctx.stroke();
  }
  for (let gy = 0; gy <= 1.01; gy += 0.2) {
    const py = mapY(gy);
    ctx.beginPath(); ctx.moveTo(padL, py); ctx.lineTo(w - padR, py); ctx.stroke();
  }

  ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, yCut); ctx.lineTo(w - padR, yCut);
  ctx.moveTo(xNeg, padT); ctx.lineTo(xNeg, h - padB);
  ctx.moveTo(xPos, padT); ctx.lineTo(xPos, h - padB);
  ctx.stroke();
  ctx.setLineDash([]);

  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.beginPath(); ctx.moveTo(xMid, padT); ctx.lineTo(xMid, h - padB); ctx.stroke();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.30)';
  ctx.strokeRect(padL, padT, plotW, plotH);

  ctx.font = '700 10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(252, 165, 165, 0.90)';
  ctx.fillText('CELL C · TOXIC CHOP', xMid, padT + 14);
  ctx.fillStyle = 'rgba(103, 232, 249, 0.92)';
  ctx.fillText('CELL B · RANGE (HVN/SIGMA)', xMid, h - padB - 8);

  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(253, 224, 71, 0.90)';
  ctx.fillText('CELL D · IMPULSE', padL + 8, padT + 14);
  ctx.fillStyle = 'rgba(110, 231, 183, 0.92)';
  ctx.fillText('CELL A · BEAR TREND', padL + 8, h - padB - 8);

  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(253, 224, 71, 0.90)';
  ctx.fillText('CELL D · IMPULSE', w - padR - 8, padT + 14);
  ctx.fillStyle = 'rgba(110, 231, 183, 0.92)';
  ctx.fillText('CELL A · BULL TREND', w - padR - 8, h - padB - 8);

  ctx.fillStyle = '#94a3b8';
  ctx.font = '600 9.5px JetBrains Mono, Consolas, monospace';
  ctx.textAlign = 'center';
  ctx.fillText('← BEARISH (-1.0)        TREND x_t (0.0)        BULLISH (+1.0) →', padL + plotW / 2, h - 10);
  ctx.textAlign = 'right';
  ctx.fillText('1.0', padL - 6, padT + 4);
  ctx.fillText(ty.toFixed(2), padL - 6, yCut + 3);
  ctx.fillText('0.0', padL - 6, h - padB + 3);

  ctx.save();
  ctx.translate(13, padT + plotH / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.textAlign = 'center';
  ctx.fillText('FRICTION / VOL y_t', 0, 0);
  ctx.restore();

  const pulse = (Math.sin(now / 380) + 1) / 2;
  let nearest = null;
  let nearestDist = 18;

  (radar.slots || []).forEach((s) => {
    const txVal = Math.max(-1, Math.min(1, parseFloat(s.x_t || '0')));
    const tyVal = Math.max(0, Math.min(1, parseFloat(s.y_t || '0.5')));
    let p = radar.pos.get(s.symbol);
    if (!p) {
      p = { x: txVal, y: tyVal, trail: [] };
      radar.pos.set(s.symbol, p);
    } else {
      const dx = txVal - p.x;
      const dy = tyVal - p.y;
      if (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) {
        p.trail.push({ x: p.x, y: p.y });
        if (p.trail.length > 8) p.trail.shift();
      }
      p.x += dx * 0.18;
      p.y += dy * 0.18;
    }

    const px = mapX(p.x);
    const py = mapY(p.y);
    const isBleeder = !!s.bleeder_quarantined;
    const isGolden = !!s.is_golden;
    const isRing = s.stage === 'EXECUTION_RING' && !isBleeder;
    const palette = isBleeder
      ? { main: '#ef4444', glow: 'rgba(239,68,68,0.35)' }
      : (CELL_COLORS[s.cell_micro] || { main: '#94a3b8', glow: 'rgba(148,163,184,0.4)' });

    if (p.trail.length > 1 && !isBleeder) {
      ctx.beginPath();
      p.trail.forEach((pt, idx) => {
        const txp = mapX(pt.x), typ = mapY(pt.y);
        if (idx === 0) ctx.moveTo(txp, typ);
        else ctx.lineTo(txp, typ);
      });
      ctx.lineTo(px, py);
      ctx.strokeStyle = palette.glow;
      ctx.lineWidth = isRing ? 1.8 : 1;
      ctx.stroke();
    }

    if (isRing) {
      ctx.beginPath();
      ctx.arc(px, py, 7 + pulse * 6, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(251, 191, 36, ${(0.55 - pulse * 0.42).toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    ctx.save();
    ctx.globalAlpha = isBleeder ? 0.42 : 1.0;
    ctx.shadowColor = palette.glow;
    ctx.shadowBlur = isRing ? 12 : (isGolden ? 9 : 4);
    ctx.beginPath();
    ctx.arc(px, py, isRing ? 5.5 : (isGolden ? 4.8 : 3.4), 0, Math.PI * 2);
    ctx.fillStyle = palette.main;
    ctx.fill();
    ctx.restore();

    if (isRing || isGolden) {
      ctx.beginPath();
      ctx.arc(px, py, isRing ? 5.5 : 4.8, 0, Math.PI * 2);
      ctx.strokeStyle = '#fde047';
      ctx.lineWidth = isRing ? 1.8 : 1.3;
      ctx.stroke();

      const lbl = (isGolden ? '★' : '') + s.symbol.replace('USDT', '');
      ctx.font = '700 9px JetBrains Mono, Consolas, monospace';
      ctx.textAlign = 'left';
      const tw = ctx.measureText(lbl).width;
      const lx = Math.min(w - padR - tw - 8, px + 8);
      const ly = Math.max(padT + 14, py - 4);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(lx - 3, ly - 9, tw + 6, 12);
      ctx.fillStyle = isGolden ? '#fde047' : '#f8fafc';
      ctx.fillText(lbl, lx, ly);
    }

    if (radar.hover) {
      const dist = Math.hypot(radar.hover.mx - px, radar.hover.my - py);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = { slot: s, px, py, palette };
      }
    }
  });

  if (nearest) {
    const { slot, px, py, palette } = nearest;
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.35)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, py); ctx.lineTo(w - padR, py);
    ctx.moveTo(px, padT); ctx.lineTo(px, h - padB);
    ctx.stroke();
    ctx.setLineDash([]);

    const lines = [
      `${slot.is_golden ? '★ ' : ''}${slot.symbol} [${slot.bleeder_quarantined ? 'BLEEDER' : slot.stage}]`,
      `Cell: ${slot.cell_micro.replace('CELL_', '')} · Basket: ${slot.basket || 'ALT'}`,
      `x_t: ${parseFloat(slot.x_t || 0).toFixed(3)} · y_t: ${parseFloat(slot.y_t || 0).toFixed(3)} · EV: ${(parseFloat(slot.ev_net_pct || 0) * 100).toFixed(2)}%`,
      `Edge WR: ${slot.edge_wr_pct}% (${slot.edge_trades || 0}t) · Mult: ${slot.edge_multiplier}x`,
      `ALPHA: ${slot.alpha_action || '—'} (${(parseFloat(slot.alpha_value_pct || 0) * 100).toFixed(2)}%) · WinScore: ${slot.win_score}`,
    ];
    const boxW = 248, boxH = 86;
    const bx = px + 14 + boxW > w - padR ? px - boxW - 14 : px + 14;
    const by = Math.max(padT + 4, Math.min(h - padB - boxH - 4, py - boxH / 2));
    ctx.fillStyle = 'rgba(10, 16, 30, 0.95)';
    ctx.fillRect(bx, by, boxW, boxH);
    ctx.strokeStyle = palette.main;
    ctx.lineWidth = 1.4;
    ctx.strokeRect(bx, by, boxW, boxH);

    ctx.textAlign = 'left';
    lines.forEach((ln, idx) => {
      ctx.font = idx === 0 ? '700 10.5px Inter, sans-serif' : '500 9.2px JetBrains Mono, Consolas, monospace';
      ctx.fillStyle = idx === 0 ? '#f8fafc' : '#cbd5e1';
      ctx.fillText(ln, bx + 8, by + 16 + idx * 14);
    });
  }
}

function animateRadar(now) {
  if (now - radar.lastFrame >= 33) {
    drawRegimeGrid(now);
    radar.lastFrame = now;
  }
  requestAnimationFrame(animateRadar);
}

function renderSlotsTable(slots) {
  const tbody = document.getElementById('slots-tbody');
  let filtered = slots || [];
  if (currentFilter === 'RING') filtered = filtered.filter((s) => s.stage === 'EXECUTION_RING');
  else if (currentFilter === 'GOLDEN') filtered = filtered.filter((s) => s.is_golden);
  else if (currentFilter === 'WAVE') filtered = filtered.filter((s) => s.toxic_verdict === 'CAUTION_WAVE' || s.rideable_wave);
  else if (currentFilter === 'TOXIC') filtered = filtered.filter((s) => s.toxic_hard_blocked);
  else if (currentFilter === 'BLEEDERS') filtered = filtered.filter((s) => s.bleeder_quarantined);

  if (!filtered.length) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted-cell">No assets match this filter yet.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered.slice(0, 60).map((s) => {
    const rowCls = (s.bleeder_quarantined || s.toxic_hard_blocked)
      ? 'row-bleeder'
      : (s.stage === 'EXECUTION_RING' ? 'row-ring' : '');
    const symLbl = `${s.is_golden ? '<span class="c-amber">&#9733;</span> ' : ''}${s.rideable_wave ? '<span class="c-cyan">&#9889;</span>' : ''}<strong>${esc(s.symbol)}</strong>`;
    const wrLbl = s.edge_trades > 0 ? `${esc(s.edge_wr_pct)}% <span style="color:#8b9bb8">(${s.edge_trades})</span>` : '—';
    const pTox = parseFloat(s.p_toxic_pct || '0').toFixed(0);
    const tFlags = (s.toxic_flags || []).filter((fl) => fl !== 'RIDEABLE_WAVE');
    let shieldHtml = `<span class="sh-pill clean">CLEAN ${pTox}%</span>`;
    if (s.toxic_hard_blocked) {
      shieldHtml = `<span class="sh-pill block">${esc(tFlags[0] || 'TOXIC')} ${pTox}%</span>`;
    } else if (s.rideable_wave) {
      shieldHtml = `<span class="sh-pill wave">&#9889; WAVE ${pTox}%</span>`;
    } else if (s.toxic_verdict === 'CAUTION_WAVE') {
      shieldHtml = `<span class="sh-pill caution">${esc(tFlags[0] || 'CAUTION')} ${pTox}%</span>`;
    }
    const alphaLbl = s.alpha_action && s.alpha_action !== 'OFFLINE' && s.alpha_action !== 'NO_VEC'
      ? `${esc(s.alpha_action.replace('ENTER_', ''))} ${(parseFloat(s.alpha_value_pct || 0) * 100).toFixed(1)}%`
      : '—';
    const ctrlHtml = s.bleeder_quarantined
      ? `<button class="act-btn unban" onclick="symbolAction('${esc(s.symbol)}','UNBAN')">Unban</button>`
      : `<button class="act-btn pin" onclick="symbolAction('${esc(s.symbol)}','PIN')">${s.manual_status === 'PINNED' ? 'Pinned' : 'Pin'}</button>`
        + `<button class="act-btn ban" onclick="symbolAction('${esc(s.symbol)}','BAN')">Ban</button>`;
    return `
      <tr class="${rowCls}">
        <td>${symLbl}</td>
        <td>${esc(s.stage)}</td>
        <td>${esc(s.cell_micro.replace('CELL_', ''))}</td>
        <td>${esc(s.x_t)}</td>
        <td>${esc(s.y_t)}</td>
        <td>${(parseFloat(s.ev_net_pct || '0') * 100).toFixed(2)}%</td>
        <td>${wrLbl}</td>
        <td>${shieldHtml}</td>
        <td>${alphaLbl}</td>
        <td><strong>${esc(s.win_score ?? s.opportunity_score)}</strong></td>
        <td>${ctrlHtml}</td>
      </tr>
    `;
  }).join('');
}

function renderDarwin(data) {
  latestDarwinData = data;
  const wsEl = document.getElementById('dw-ws-pill');
  wsEl.textContent = data.ws_connected ? 'WS: !bookTicker LIVE (0 REST)' : 'WS: RECONNECTING';
  wsEl.className = `pill ${data.ws_connected ? 'pill-green' : 'pill-red'}`;

  const modeEl = document.getElementById('dw-mode-pill');
  modeEl.textContent = `MODE: ${data.enforcement_mode}${data.enforcement_active ? ' (ACTIVE)' : ' (WARMING)'}`;
  modeEl.className = `pill ${data.enforcement_mode === 'ENFORCE' ? 'pill-green' : 'pill-amber'}`;
  document.getElementById('btn-toggle-mode').textContent =
    data.enforcement_mode === 'ENFORCE' ? 'Switch Global to ADVISORY' : 'Switch Global to ENFORCE';

  const as = data.alpha_sync || {};
  const alphaPill = document.getElementById('dw-alpha-pill');
  alphaPill.textContent = as.scorer_active ? 'ALPHA 18D: LIVE SCORING' : (as.attached ? 'ALPHA 18D: ATTACHED' : 'ALPHA 18D: STANDBY');
  alphaPill.className = `pill ${as.scorer_active ? 'pill-green' : 'pill-cyan'}`;

  const tide = (parseFloat(data.btc_tide_1m_pct || '0') * 100).toFixed(3);
  document.getElementById('dw-btc-pill').textContent = `BTC 1m Tide: ${tide}%`;
  document.getElementById('dw-frames-tag').textContent = `WS Frames: ${data.frames_received ?? 0}`;

  // Empirical Win-Lift Proof Strip
  const wl = data.win_lift_proof || {};
  const wrLift = parseFloat(wl.wr_lift_pct || '0');
  const expLift = parseFloat(wl.expectancy_lift_pct || '0');
  document.getElementById('wl-wr-lift').textContent = `${wrLift >= 0 ? '+' : ''}${wrLift.toFixed(2)}%`;
  document.getElementById('wl-wr-lift').className = wrLift >= 0 ? 'c-green' : 'c-red';
  document.getElementById('wl-wr-detail').textContent = `Raw ${wl.all_wr_pct || '0'}% → Clean ${wl.darwin_clean_wr_pct || '0'}%`;

  document.getElementById('wl-exp-lift').textContent = `${expLift >= 0 ? '+' : ''}${expLift.toFixed(3)}%`;
  document.getElementById('wl-exp-lift').className = expLift >= 0 ? 'c-cyan' : 'c-red';
  document.getElementById('wl-exp-detail').textContent = `Raw ${wl.all_expectancy_pct || '0'}% → Clean ${wl.darwin_clean_expectancy_pct || '0'}%`;

  const qCount = (wl.quarantined_symbols || []).length;
  document.getElementById('wl-bleeders').textContent = `${qCount} syms (${wl.blocked_bleeder_trades || 0}t)`;
  document.getElementById('wl-avoided').textContent = `Avoided loss: ${wl.avoided_net_loss_pct || '0.00'}%`;

  const gold = data.golden_assets || [];
  document.getElementById('wl-golden').textContent = `${gold.length}`;
  document.getElementById('wl-golden-syms').textContent = gold.length
    ? gold.slice(0, 5).map((g) => g.symbol.replace('USDT', '')).join(', ')
    : 'No Golden Wave alerts yet';

  const em = data.edge_memory || {};
  const ts = data.toxicity_shield || {};
  const shEl = document.getElementById('wl-shield');
  const shDet = document.getElementById('wl-shield-detail');
  if (shEl) {
    shEl.textContent = `${ts.caution_wave_count ?? 0} waves / ${ts.hard_blocked_count ?? 0} blocked`;
    shEl.className = (ts.hard_blocked_count ?? 0) > 0 ? 'c-red' : ((ts.caution_wave_count ?? 0) > 0 ? 'c-amber' : 'c-green');
  }
  if (shDet) {
    shDet.textContent = `Clean: ${ts.clean_count ?? 0} · Rideable: ${ts.rideable_wave_count ?? 0} · Audited: ${wl.total_trades || 0}t`;
  }

  // Funnel counters
  const f = data.funnel || {};
  const cc = f.cell_counts || {};
  const sc = f.stage_counts || {};
  document.getElementById('f-obs').textContent = `${f.active_arena_count ?? 0} / ${f.observation_pool_cap ?? 120}`;
  document.getElementById('f-ring').textContent = `${f.execution_ring_count ?? 0} / ${f.execution_ring_cap ?? 36}`;
  document.getElementById('f-ca').textContent = cc.CELL_A_TREND ?? 0;
  document.getElementById('f-cb').textContent = cc.CELL_B_RANGE ?? 0;
  document.getElementById('f-cd').textContent = cc.CELL_D_VOL_IMPULSE ?? 0;
  document.getElementById('f-cc').textContent = cc.CELL_C_TOXIC_CHOP ?? 0;
  document.getElementById('f-bench').textContent = sc.COOLDOWN_BENCH ?? 0;

  radar.slots = data.slots || [];
  if (data.regime_thresholds) radar.thresholds = data.regime_thresholds;

  // Sovereign 10-Bot Fleet Asset Dispatch Cards
  const allocs = data.fleet_allocations || {};
  document.getElementById('bot-matrix').innerHTML = Object.values(allocs).map((b) => {
    const modeBtn = b.air_gapped
      ? `<span class="mode-mini iso">AWS LIVE AIR-GAPPED</span>`
      : `<button class="mode-mini ${b.mode === 'ENFORCE' ? 'enf' : 'adv'}" onclick="toggleBotMode('${esc(b.bot_id)}','${b.mode === 'ENFORCE' ? 'ADVISORY' : 'ENFORCE'}')">${esc(b.mode)}</button>`;
    const chips = b.air_gapped
      ? `<span class="bot-sub">Read-only NEON telemetry fed to ALPHA; live AWS execution untouched.</span>`
      : ((b.allocated || []).length
          ? b.allocated.map((a) => `<span class="sym-chip ${a.is_golden ? 'gold' : (a.rideable_wave ? 'wave' : '')}">${a.is_golden ? '★' : (a.rideable_wave ? '⚡' : '')}${esc(a.symbol.replace('USDT', ''))}</span>`).join('')
          : `<span class="bot-sub">Awaiting ${esc((b.cells || []).map((c) => c.replace('CELL_', '')).join('/'))} survivors</span>`);
    return `
      <div class="bot-row ${b.air_gapped ? 'isolated' : ''}">
        <div class="bot-top">
          <strong>${esc(b.label)}</strong>
          ${modeBtn}
        </div>
        <div class="bot-sub">${esc(b.role)} &middot; ${esc(b.plane)}</div>
        <div class="bot-syms">${chips}</div>
      </div>
    `;
  }).join('');

  renderSlotsTable(data.slots || []);

  // Stream Guard & Proven Winners / Bleeders / Champions
  const sg = data.stream_guard || {};
  document.getElementById('dw-sg-zone').textContent = `ZONE: ${sg.zone || 'GREEN'}`;
  document.getElementById('sg-weight').textContent = `${sg.used_weight_1m ?? 0} / ${sg.weight_cap_1m ?? 2400}`;
  document.getElementById('sg-streams').textContent = `${sg.active_streams_count ?? 1} / ${sg.max_ws_streams ?? 1024}`;
  document.getElementById('sg-rdrag').textContent = `<= ${data.regime_thresholds?.max_r_drag || '0.30'}`;

  const winners = em.top_proven_winners || [];
  document.getElementById('winners-list').innerHTML = winners.length
    ? winners.map((w) => `<div class="mini-row"><strong>${esc(w.symbol)}</strong><span class="c-green">${esc(w.win_rate_pct)}% WR · ${esc(w.edge_multiplier)}x</span></div>`).join('')
    : '<div class="mini-row"><span style="color:#8b9bb8">Collecting settled trades...</span></div>';

  const bleeders = em.quarantined_bleeders || [];
  document.getElementById('bleeders-list').innerHTML = bleeders.length
    ? bleeders.slice(0, 6).map((b) => `<div class="mini-row"><strong>${esc(b.symbol)}</strong><span class="c-red">${esc(b.win_rate_pct)}% · <button class="act-btn unban" onclick="symbolAction('${esc(b.symbol)}','UNBAN')">Unban</button></span></div>`).join('')
    : '<div class="mini-row"><span style="color:#8b9bb8">No quarantined bleeders</span></div>';

  const champs = data.champions || {};
  document.getElementById('champ-list').innerHTML = Object.entries(champs).map(([k, v]) => `
    <div class="champ-item">
      <strong>${esc(k)}</strong>
      <div style="color:#8b9bb8;">OOS ${esc(v.oos_fitness)} &middot; Kelly ${esc(v.kelly_fraction)} &middot; Promos ${esc(v.promotions)}</div>
    </div>
  `).join('');
}

async function fetchDarwin() {
  try {
    const res = await fetch('/api/darwin/state');
    if (res.ok) renderDarwin(await res.json());
  } catch (_) {}
}

window.toggleBotMode = async function (botId, newMode) {
  const res = await fetch('/api/darwin/control/bot-mode', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot_id: botId, mode: newMode }),
  });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok
    ? `${d.bot_id} mode -> ${d.mode}` : `Error: ${d.error}`;
  await fetchDarwin();
};

window.symbolAction = async function (symbol, action) {
  const res = await fetch('/api/darwin/control/symbol', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ symbol, action }),
  });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok
    ? `${d.symbol} -> ${d.action} persisted.` : `Error: ${d.error}`;
  await fetchDarwin();
};

document.getElementById('slot-filters').addEventListener('click', (e) => {
  const btn = e.target.closest('.fpill');
  if (!btn) return;
  document.querySelectorAll('.fpill').forEach((el) => el.classList.remove('active'));
  btn.classList.add('active');
  currentFilter = btn.dataset.filter || 'ALL';
  if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
});

document.getElementById('btn-toggle-mode').addEventListener('click', async () => {
  const res = await fetch('/api/darwin/control/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok ? `Global mode -> ${d.enforcement_mode} (Active: ${d.enforcement_active})` : `Error: ${d.error}`;
  await fetchDarwin();
});

document.getElementById('btn-advance-bar').addEventListener('click', async () => {
  const res = await fetch('/api/darwin/control/advance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok ? `Ring rebalanced: ${(d.swaps || []).length} swap(s), ${(d.ws_frames || []).length} WS frame(s).` : `Error: ${d.error}`;
  await fetchDarwin();
});

document.getElementById('btn-calibrate-evo').addEventListener('click', async () => {
  document.getElementById('dw-toast').textContent = 'Running PC-only Purged Walk-Forward MAP-Elites calibration...';
  const res = await fetch('/api/darwin/control/calibrate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = d.ok
    ? `MAP-Elites calibrated on ${d.samples_used} settled trades -> ${d.promotions} champion promotion(s).`
    : `Calibration notice: ${d.reason || d.error}`;
  await fetchDarwin();
});

const radarCanvas = document.getElementById('regime-canvas');
if (radarCanvas) {
  radarCanvas.addEventListener('mousemove', (e) => {
    const r = radarCanvas.getBoundingClientRect();
    radar.hover = { mx: e.clientX - r.left, my: e.clientY - r.top };
  });
  radarCanvas.addEventListener('mouseleave', () => { radar.hover = null; });
  new ResizeObserver(resizeRadarCanvas).observe(radarCanvas.parentElement);
  resizeRadarCanvas();
  requestAnimationFrame(animateRadar);
}

fetchDarwin();
setInterval(fetchDarwin, 2000);
