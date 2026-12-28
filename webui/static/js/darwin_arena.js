function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const radar = {
  slots: [],
  thresholds: { tau_x: '0.35', tau_y: '0.55' },
  pos: new Map(),
  screenPos: new Map(),
  hover: null,
  w: 640,
  h: 320,
  dpr: 1,
  lastFrame: 0,
};

let currentFilter = 'ALL';
let latestDarwinData = null;
let selectedSymbol = null;
let selectedTtlHours = 4;

const BOT_DASH_URLS = {
  'BOT-01_LIGHTNING': '/bot01',
  'BOT-02_TIGER': '/bot02',
  'BOT-03_MACRO_V2': '/bot03',
  'BOT-04_STORM_APEX': '/bot04',
  'BOT-05_NEON5': '/bot05',
  'BOT-06_NEON6': '/bot06',
  'BOT-07_HVN': '/bot07',
  'BOT-08_NEURAL': '/bot08',
  'BOT-09_SIGMA': '/bot09',
  'BOT-10_WHALE': '/bot10',
  'MACRO_STORM': '/bot03',
  'APEX_SCALPER': '/bot04',
  'HVN_ABSORPTION': '/bot07',
  'STALKING_TIGER': '/bot02',
};

function botDashUrl(botKey) {
  const k = String(botKey || '').toUpperCase();
  if (BOT_DASH_URLS[k]) return BOT_DASH_URLS[k];
  const prefix = k.split(':')[0];
  return BOT_DASH_URLS[prefix] || '/';
}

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
  let nearestDist = 20;
  radar.screenPos.clear();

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
    radar.screenPos.set(s.symbol, { px, py, slot: s });
    const isBleeder = !!s.bleeder_quarantined || !!s.toxic_hard_blocked;
    const isGolden = !!s.is_golden;
    const isSelected = selectedSymbol === s.symbol;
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

    if (isSelected) {
      ctx.beginPath();
      ctx.arc(px, py, 10 + pulse * 5, 0, Math.PI * 2);
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.2;
      ctx.stroke();
    } else if (isRing) {
      ctx.beginPath();
      ctx.arc(px, py, 7 + pulse * 6, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(251, 191, 36, ${(0.55 - pulse * 0.42).toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    ctx.save();
    ctx.globalAlpha = isBleeder ? 0.42 : 1.0;
    ctx.shadowColor = isSelected ? 'rgba(56, 189, 248, 0.9)' : palette.glow;
    ctx.shadowBlur = isSelected ? 16 : (isRing ? 12 : (isGolden ? 10 : 4));
    ctx.beginPath();
    ctx.arc(px, py, isSelected ? 6.5 : (isRing ? 5.5 : (isGolden ? 5.2 : 3.4)), 0, Math.PI * 2);
    ctx.fillStyle = palette.main;
    ctx.fill();
    ctx.restore();

    if (isRing || isGolden || isSelected) {
      ctx.beginPath();
      ctx.arc(px, py, isSelected ? 6.5 : (isRing ? 5.5 : 5.2), 0, Math.PI * 2);
      ctx.strokeStyle = isSelected ? '#38bdf8' : '#fde047';
      ctx.lineWidth = isSelected ? 2.2 : (isRing ? 1.8 : 1.4);
      ctx.stroke();

      const lbl = (isGolden ? '★' : '') + s.symbol.replace('USDT', '');
      ctx.font = '700 9px JetBrains Mono, Consolas, monospace';
      ctx.textAlign = 'left';
      const tw = ctx.measureText(lbl).width;
      const lx = Math.min(w - padR - tw - 8, px + 8);
      const ly = Math.max(padT + 14, py - 4);
      ctx.fillStyle = isSelected ? 'rgba(14, 116, 144, 0.92)' : 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(lx - 3, ly - 9, tw + 6, 12);
      ctx.fillStyle = isSelected ? '#f8fafc' : (isGolden ? '#fde047' : '#f8fafc');
      ctx.fillText(lbl, lx, ly);
    }

    if (radar.hover) {
      const dist = Math.hypot(radar.hover.mx - px, radar.hover.my - py) - (isGolden ? 3 : 0);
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
      `Cell: ${slot.cell_micro.replace('CELL_', '')} · Compat Bots: ${(slot.compatible_bots || []).length}`,
      `x_t: ${parseFloat(slot.x_t || 0).toFixed(3)} · y_t: ${parseFloat(slot.y_t || 0).toFixed(3)} · EV: ${(parseFloat(slot.ev_net_pct || 0) * 100).toFixed(2)}%`,
      `Shield: ${slot.toxic_verdict || 'CLEAN'} (${slot.p_toxic_pct || '0'}%) · WinScore: ${slot.win_score}`,
      `Left-click: Focus · Right-click: Push to Bot`,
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
    const baseCls = (s.bleeder_quarantined || s.toxic_hard_blocked)
      ? 'row-bleeder'
      : (s.stage === 'EXECUTION_RING' ? 'row-ring' : '');
    const rowCls = `${baseCls}${selectedSymbol === s.symbol ? ' row-selected' : ''}`.trim();
    const pinMark = (s.pinned_bots || []).length ? '<span title="Pinned to bot(s)">&#128204;</span> ' : '';
    const symLbl = `${pinMark}${s.is_golden ? '<span class="c-amber">&#9733;</span> ' : ''}${s.rideable_wave ? '<span class="c-cyan">&#9889;</span>' : ''}<strong>${esc(s.symbol)}</strong>`;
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
      ? `<button class="act-btn unban" onclick="event.stopPropagation();symbolAction('${esc(s.symbol)}','UNBAN')">Unban</button>`
      : `<button class="act-btn pin" onclick="event.stopPropagation();symbolAction('${esc(s.symbol)}','PIN')">${s.manual_status === 'PINNED' ? 'Pinned' : 'Pin'}</button>`
        + `<button class="act-btn ban" onclick="event.stopPropagation();symbolAction('${esc(s.symbol)}','BAN')">Ban</button>`;
    return `
      <tr class="${rowCls}" data-symbol="${esc(s.symbol)}" title="Click to focus · Right-click to push to compatible bot">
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

function getSlotBySymbol(sym) {
  if (!sym || !latestDarwinData) return null;
  return (latestDarwinData.slots || []).find((s) => s.symbol === sym) || null;
}

function getCompatibleBotEntries(slot) {
  if (!slot || !latestDarwinData) return [];
  const allocs = latestDarwinData.fleet_allocations || {};
  const compatIds = slot.compatible_bots || [];
  const pinnedIds = new Set(slot.pinned_bots || []);
  return compatIds
    .map((bid) => allocs[bid])
    .filter((b) => !!b && !b.air_gapped)
    .map((b) => ({
      bot_id: b.bot_id,
      label: b.label,
      plane: b.plane,
      mode: b.mode,
      isPinned: pinnedIds.has(b.bot_id),
      alreadyAllocated: (b.symbols || []).includes(slot.symbol),
    }));
}

function renderFocusBar() {
  const bar = document.getElementById('asset-focus-bar');
  if (!bar) return;
  if (!selectedSymbol || !latestDarwinData) {
    bar.classList.add('hidden');
    return;
  }
  const slot = getSlotBySymbol(selectedSymbol);
  if (!slot) {
    bar.classList.add('hidden');
    return;
  }
  const compat = getCompatibleBotEntries(slot);
  const ttlOpts = [2, 4, 8].map((h) => `<option value="${h}" ${selectedTtlHours === h ? 'selected' : ''}>TTL ${h}h</option>`).join('');

  let botBtnsHtml = '';
  if (compat.length) {
    botBtnsHtml = compat.map((b) => (
      b.isPinned
        ? `<button class="push-btn unpin" onclick="pushToBot('${esc(b.bot_id)}','${esc(slot.symbol)}','REMOVE')" title="Click to remove operator pin">&#128204; ${esc(b.label.split(' ')[0])} &times;</button>`
        : `<button class="push-btn" onclick="pushToBot('${esc(b.bot_id)}','${esc(slot.symbol)}','PUSH')" title="Push ${esc(slot.symbol)} to ${esc(b.label)} (${esc(b.plane)} · ${esc(b.mode)})">+ ${esc(b.label.split(' ')[0])} ${esc(b.label.split(' ')[1] || '')}</button>`
    )).join('');
  } else {
    const why = slot.toxic_hard_blocked
      ? `Hard-blocked (${(slot.toxic_flags || []).join(', ')})`
      : (slot.bleeder_quarantined
          ? 'Bleeder quarantined (Unban first)'
          : `No compatible bots (${slot.cell_micro.replace('CELL_', '')})`);
    botBtnsHtml = `<span class="focus-none">${esc(why)}</span>`;
  }

  bar.innerHTML = `
    <div class="focus-meta">
      <span class="focus-sym">${slot.is_golden ? '<span class="c-amber">&#9733;</span> ' : ''}${slot.rideable_wave ? '<span class="c-cyan">&#9889;</span>' : ''}${esc(slot.symbol)}</span>
      <span class="tag">${esc(slot.stage)}</span>
      <span class="tag">Micro: ${esc(slot.cell_micro.replace('CELL_', ''))}</span>
      <span class="tag">Macro: ${esc(slot.cell_macro.replace('CELL_', ''))}</span>
      <span class="tag">Win: ${esc(slot.win_score)}</span>
      <span class="tag">Shield: ${esc(slot.toxic_verdict || 'CLEAN')} ${parseFloat(slot.p_toxic_pct || '0').toFixed(0)}%</span>
    </div>
    <div class="focus-actions">
      <select class="focus-ttl" onchange="setPushTtl(this.value)" title="Auto-expiry TTL for operator push">${ttlOpts}</select>
      ${botBtnsHtml}
      <button class="act-btn" onclick="clearFocus()" title="Clear focus">&times;</button>
    </div>
  `;
  bar.classList.remove('hidden');
}

function hideContextMenu() {
  const menu = document.getElementById('darwin-ctx-menu');
  if (menu) menu.classList.add('hidden');
}

function openBotContextMenu(symbol, clientX, clientY) {
  const menu = document.getElementById('darwin-ctx-menu');
  if (!menu) return;
  selectSymbol(symbol, false);
  const slot = getSlotBySymbol(symbol);
  if (!slot) {
    hideContextMenu();
    return;
  }

  const compat = getCompatibleBotEntries(slot);
  const ttlOpts = [2, 4, 8].map((h) => `<option value="${h}" ${selectedTtlHours === h ? 'selected' : ''}>${h}h TTL</option>`).join('');

  let itemsHtml = '';
  if (compat.length) {
    itemsHtml = `<div class="ctx-sec">Compatible Bots Only (${compat.length})</div>` + compat.map((b) => (
      b.isPinned
        ? `<button class="ctx-item pinned-item" onclick="pushToBot('${esc(b.bot_id)}','${esc(slot.symbol)}','REMOVE')"><span>&#128204; Unpin ${esc(b.label)}</span><span class="ctx-badge">REMOVE</span></button>`
        : `<button class="ctx-item" onclick="pushToBot('${esc(b.bot_id)}','${esc(slot.symbol)}','PUSH')"><span>&rarr; Push to ${esc(b.label)}</span><span class="ctx-badge">${esc(b.plane)} &middot; ${esc(b.mode)}</span></button>`
    )).join('');
  } else {
    const why = slot.toxic_hard_blocked
      ? `Blocked by Toxicity Shield (${(slot.toxic_flags || []).join(', ') || 'HARD_BLOCK'}).`
      : (slot.bleeder_quarantined
          ? 'Quarantined bleeder — click Unban below before pushing.'
          : `No compatible bots right now (Micro: ${slot.cell_micro.replace('CELL_', '')}, Macro: ${slot.cell_macro.replace('CELL_', '')}).`);
    itemsHtml = `<div class="ctx-empty">${esc(why)}</div>`;
  }

  const quickCtrl = slot.bleeder_quarantined
    ? `<button class="act-btn unban" onclick="hideContextMenu();symbolAction('${esc(slot.symbol)}','UNBAN')">Unban</button>`
    : `<button class="act-btn ban" onclick="hideContextMenu();symbolAction('${esc(slot.symbol)}','BAN')">Ban</button>`;

  menu.innerHTML = `
    <div class="ctx-head">
      <div class="ctx-title">
        <span>${slot.is_golden ? '<span class="c-amber">&#9733;</span> ' : ''}${esc(slot.symbol)}</span>
        <span class="sh-pill ${slot.toxic_hard_blocked ? 'block' : (slot.rideable_wave ? 'wave' : 'clean')}">${esc(slot.toxic_verdict || 'CLEAN')} ${parseFloat(slot.p_toxic_pct || '0').toFixed(0)}%</span>
      </div>
      <div class="ctx-sub">Micro: ${esc(slot.cell_micro.replace('CELL_', ''))} &middot; Macro: ${esc(slot.cell_macro.replace('CELL_', ''))} &middot; Win ${esc(slot.win_score)}</div>
    </div>
    ${itemsHtml}
    <div class="ctx-foot">
      <select class="focus-ttl" onchange="setPushTtl(this.value)">${ttlOpts}</select>
      <div>${quickCtrl}</div>
    </div>
  `;

  menu.classList.remove('hidden');
  const mw = menu.offsetWidth || 265;
  const mh = menu.offsetHeight || 240;
  const left = Math.max(8, Math.min(window.innerWidth - mw - 10, clientX));
  const top = Math.max(8, Math.min(window.innerHeight - mh - 10, clientY));
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

window.selectSymbol = function (symbol, scrollTable = false) {
  selectedSymbol = symbol ? String(symbol).toUpperCase() : null;
  if (latestDarwinData) {
    renderSlotsTable(latestDarwinData.slots || []);
    renderFocusBar();
    if (scrollTable && selectedSymbol) {
      const tr = document.querySelector(`#slots-tbody tr[data-symbol="${selectedSymbol}"]`);
      if (tr) tr.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }
};

window.clearFocus = function () {
  selectedSymbol = null;
  hideContextMenu();
  renderFocusBar();
  if (latestDarwinData) renderSlotsTable(latestDarwinData.slots || []);
};

window.setPushTtl = function (val) {
  const n = parseFloat(val);
  if (!Number.isNaN(n) && n >= 0.5 && n <= 24) selectedTtlHours = n;
};

window.hideContextMenu = hideContextMenu;
window.openBotContextMenu = openBotContextMenu;

window.pushToBot = async function (botId, symbol, action = 'PUSH') {
  hideContextMenu();
  const res = await fetch('/api/darwin/control/bot-push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bot_id: botId, symbol, action, ttl_hours: selectedTtlHours }),
  });
  const d = await res.json();
  document.getElementById('dw-toast').textContent = res.ok
    ? (action === 'REMOVE'
        ? `Removed ${d.symbol} pin from ${d.bot_id}.`
        : `Pushed ${d.symbol} -> ${d.bot_id} (OPERATOR_PUSH · ${selectedTtlHours}h TTL).`)
    : `Blocked: ${d.error}`;
  await fetchDarwin();
};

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
  const goldEl = document.getElementById('wl-golden-syms');
  if (gold.length) {
    goldEl.innerHTML = gold.slice(0, 6).map((g) => (
      `<button class="gold-pill-btn" data-symbol="${esc(g.symbol)}" onclick="selectSymbol('${esc(g.symbol)}', true)" oncontextmenu="event.preventDefault();openBotContextMenu('${esc(g.symbol)}', event.clientX, event.clientY)">&#9733;${esc(g.symbol.replace('USDT', ''))}</button>`
    )).join('');
  } else {
    goldEl.textContent = 'No Golden Wave alerts yet';
  }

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
          ? b.allocated.map((a) => {
              const cls = a.pinned ? 'pinned' : (a.is_golden ? 'gold' : (a.rideable_wave ? 'wave' : ''));
              const icon = a.pinned ? '&#128204;' : (a.is_golden ? '&#9733;' : (a.rideable_wave ? '&#9889;' : ''));
              const ttlTip = a.pinned ? `Pinned (${a.pin_expires_in_min || '?'}m left)` : 'Click to focus · Right-click to push';
              const xBtn = a.pinned
                ? `<button class="chip-x" title="Unpin from ${esc(b.bot_id)}" onclick="event.stopPropagation();pushToBot('${esc(b.bot_id)}','${esc(a.symbol)}','REMOVE')">&times;</button>`
                : '';
              return `<span class="sym-chip ${cls}" title="${esc(ttlTip)}" onclick="selectSymbol('${esc(a.symbol)}', true)" oncontextmenu="event.preventDefault();openBotContextMenu('${esc(a.symbol)}', event.clientX, event.clientY)">${icon}${esc(a.symbol.replace('USDT', ''))}${xBtn}</span>`;
            }).join('')
          : `<span class="bot-sub">Awaiting ${esc((b.cells || []).map((c) => c.replace('CELL_', '')).join('/'))} survivors</span>`);
    const dashUrl = botDashUrl(b.bot_id);
    return `
      <div class="bot-row ${b.air_gapped ? 'isolated' : ''}">
        <div class="bot-top">
          <a href="${esc(dashUrl)}" class="bot-link" title="Open ${esc(b.label)} Dashboard">${esc(b.label)} <span class="bot-ext">&#8599;</span></a>
          ${modeBtn}
        </div>
        <div class="bot-sub"><a href="${esc(dashUrl)}" class="bot-sub-link">${esc(b.role)} &middot; ${esc(b.plane)}</a></div>
        <div class="bot-syms">${chips}</div>
      </div>
    `;
  }).join('');

  renderSlotsTable(data.slots || []);
  renderFocusBar();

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
      <a href="${esc(botDashUrl(k))}" class="bot-link" title="Open bot dashboard">${esc(k)} <span class="bot-ext">&#8599;</span></a>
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

function findNearestRadarSymbol(clientX, clientY) {
  const canvas = document.getElementById('regime-canvas');
  if (!canvas) return null;
  const r = canvas.getBoundingClientRect();
  const mx = clientX - r.left;
  const my = clientY - r.top;
  let best = null;
  let bestDist = 22;
  radar.screenPos.forEach(({ px, py, slot }, sym) => {
    const dist = Math.hypot(mx - px, my - py) - (slot.is_golden ? 4 : 0);
    if (dist < bestDist) {
      bestDist = dist;
      best = sym;
    }
  });
  return best;
}

const slotsTbody = document.getElementById('slots-tbody');
if (slotsTbody) {
  slotsTbody.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    const tr = e.target.closest('tr[data-symbol]');
    if (!tr) return;
    hideContextMenu();
    selectSymbol(tr.dataset.symbol, false);
  });
  slotsTbody.addEventListener('contextmenu', (e) => {
    const tr = e.target.closest('tr[data-symbol]');
    if (!tr) return;
    e.preventDefault();
    openBotContextMenu(tr.dataset.symbol, e.clientX, e.clientY);
  });
}

document.addEventListener('click', (e) => {
  const menu = document.getElementById('darwin-ctx-menu');
  if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
    hideContextMenu();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideContextMenu();
});

const radarCanvas = document.getElementById('regime-canvas');
if (radarCanvas) {
  radarCanvas.addEventListener('mousemove', (e) => {
    const r = radarCanvas.getBoundingClientRect();
    radar.hover = { mx: e.clientX - r.left, my: e.clientY - r.top };
    const hit = findNearestRadarSymbol(e.clientX, e.clientY);
    radarCanvas.style.cursor = hit ? 'pointer' : 'default';
  });
  radarCanvas.addEventListener('mouseleave', () => { radar.hover = null; });
  radarCanvas.addEventListener('click', (e) => {
    hideContextMenu();
    const hit = findNearestRadarSymbol(e.clientX, e.clientY);
    if (hit) selectSymbol(hit, true);
  });
  radarCanvas.addEventListener('contextmenu', (e) => {
    const hit = findNearestRadarSymbol(e.clientX, e.clientY) || selectedSymbol;
    if (!hit) return;
    e.preventDefault();
    openBotContextMenu(hit, e.clientX, e.clientY);
  });
  new ResizeObserver(resizeRadarCanvas).observe(radarCanvas.parentElement);
  resizeRadarCanvas();
  requestAnimationFrame(animateRadar);
}

fetchDarwin();
setInterval(fetchDarwin, 2000);
