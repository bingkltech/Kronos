function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// ── HiDPI Lively 2D Regime Radar State ──────────────────────────────
const radar = {
  slots: [],
  thresholds: { tau_x: '0.35', tau_y: '0.55' },
  pos: new Map(),       // symbol -> { x, y, trail: [{x,y}] }
  hover: null,          // { mx, my }
  hoveredSlot: null,
  w: 640,
  h: 340,
  dpr: 1,
  lastFrame: 0,
};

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
  const h = Math.max(280, Math.min(360, Math.floor(w * 0.52)));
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

  // 1. Rich Midnight Radar Background
  const bg = ctx.createLinearGradient(0, 0, 0, h);
  bg.addColorStop(0, '#070c18');
  bg.addColorStop(1, '#0d1528');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  const yCut = mapY(ty);
  const xNeg = mapX(-tx);
  const xPos = mapX(tx);
  const xMid = mapX(0);

  // 2. Vibrant Gradient Regime Quadrants
  const fillCell = (x, y, cw, ch, cTop, cBot) => {
    const g = ctx.createLinearGradient(x, y, x, y + ch);
    g.addColorStop(0, cTop);
    g.addColorStop(1, cBot);
    ctx.fillStyle = g;
    ctx.fillRect(x, y, cw, ch);
  };
  // Cell C: Toxic Chop (top center)
  fillCell(xNeg, padT, xPos - xNeg, yCut - padT, 'rgba(239,68,68,0.28)', 'rgba(239,68,68,0.10)');
  // Cell D: Vol Impulse (top left & right)
  fillCell(padL, padT, xNeg - padL, yCut - padT, 'rgba(245,158,11,0.24)', 'rgba(245,158,11,0.08)');
  fillCell(xPos, padT, (w - padR) - xPos, yCut - padT, 'rgba(245,158,11,0.24)', 'rgba(245,158,11,0.08)');
  // Cell B: Range (bottom center)
  fillCell(xNeg, yCut, xPos - xNeg, (h - padB) - yCut, 'rgba(6,182,212,0.14)', 'rgba(6,182,212,0.26)');
  // Cell A: Trend (bottom left & right)
  fillCell(padL, yCut, xNeg - padL, (h - padB) - yCut, 'rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)');
  fillCell(xPos, yCut, (w - padR) - xPos, (h - padB) - yCut, 'rgba(16,185,129,0.14)', 'rgba(16,185,129,0.28)');

  // 3. Subtle Coordinate Grid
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

  // 4. Crisp Threshold / Hysteresis Lines
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(padL, yCut); ctx.lineTo(w - padR, yCut);
  ctx.moveTo(xNeg, padT); ctx.lineTo(xNeg, h - padB);
  ctx.moveTo(xPos, padT); ctx.lineTo(xPos, h - padB);
  ctx.stroke();
  ctx.setLineDash([]);

  // Center zero-trend line
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.28)';
  ctx.beginPath(); ctx.moveTo(xMid, padT); ctx.lineTo(xMid, h - padB); ctx.stroke();

  // Plot border
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.30)';
  ctx.strokeRect(padL, padT, plotW, plotH);

  // 5. Intuitive Zone & Axis Labels
  ctx.font = '700 10px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.fillStyle = 'rgba(252, 165, 165, 0.90)';
  ctx.fillText('CELL C · TOXIC CHOP', xMid, padT + 14);
  ctx.fillStyle = 'rgba(103, 232, 249, 0.92)';
  ctx.fillText('CELL B · RANGE (HVN)', xMid, h - padB - 8);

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

  // Axis titles & ticks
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
  ctx.fillText('VOLATILITY y_t', 0, 0);
  ctx.restore();

  // 6. Plot Assets with Smooth Lerp, Trails & Radar Pulse
  const pulse = (Math.sin(now / 380) + 1) / 2; // 0..1 smooth pulse
  let nearest = null;
  let nearestDist = 18;

  const slots = radar.slots || [];
  slots.forEach((s) => {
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
    const palette = CELL_COLORS[s.cell_micro] || { main: '#94a3b8', glow: 'rgba(148,163,184,0.4)' };
    const isRing = s.stage === 'EXECUTION_RING';

    // Motion trail
    if (p.trail.length > 1) {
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

    // Pulsing Gold Radar Halo for Top-12 Execution Ring
    if (isRing) {
      ctx.beginPath();
      ctx.arc(px, py, 7 + pulse * 6, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(251, 191, 36, ${(0.55 - pulse * 0.42).toFixed(2)})`;
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Glow + Crisp Dot
    ctx.save();
    ctx.shadowColor = palette.glow;
    ctx.shadowBlur = isRing ? 12 : 5;
    ctx.beginPath();
    ctx.arc(px, py, isRing ? 5.5 : 3.6, 0, Math.PI * 2);
    ctx.fillStyle = palette.main;
    ctx.fill();
    ctx.restore();

    if (isRing) {
      ctx.beginPath();
      ctx.arc(px, py, 5.5, 0, Math.PI * 2);
      ctx.strokeStyle = '#fde047';
      ctx.lineWidth = 1.8;
      ctx.stroke();

      // Crisp pill label
      const lbl = s.symbol.replace('USDT', '');
      ctx.font = '700 9.5px JetBrains Mono, Consolas, monospace';
      ctx.textAlign = 'left';
      const tw = ctx.measureText(lbl).width;
      const lx = Math.min(w - padR - tw - 8, px + 8);
      const ly = Math.max(padT + 14, py - 4);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.82)';
      ctx.fillRect(lx - 3, ly - 9, tw + 6, 12);
      ctx.fillStyle = '#f8fafc';
      ctx.fillText(lbl, lx, ly);
    }

    // Hover hit test
    if (radar.hover) {
      const dist = Math.hypot(radar.hover.mx - px, radar.hover.my - py);
      if (dist < nearestDist) {
        nearestDist = dist;
        nearest = { slot: s, px, py, palette };
      }
    }
  });

  // 7. Interactive Crosshair & Tooltip Card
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
      `${slot.symbol}  [${slot.stage === 'EXECUTION_RING' ? 'TOP-12 RING' : slot.stage}]`,
      `Cell: ${slot.cell_micro.replace('CELL_', '')}`,
      `x_t: ${parseFloat(slot.x_t || 0).toFixed(3)}   y_t: ${parseFloat(slot.y_t || 0).toFixed(3)}`,
      `EV_net: ${(parseFloat(slot.ev_net_pct || 0) * 100).toFixed(2)}%   Score: ${parseFloat(slot.opportunity_score || 0).toFixed(2)}`,
      `Bots: ${(slot.assigned_bots || []).join(', ') || 'Observation'}`,
    ];
    const boxW = 196, boxH = 82;
    const bx = px + 14 + boxW > w - padR ? px - boxW - 14 : px + 14;
    const by = Math.max(padT + 4, Math.min(h - padB - boxH - 4, py - boxH / 2));
    ctx.fillStyle = 'rgba(10, 16, 30, 0.94)';
    ctx.fillRect(bx, by, boxW, boxH);
    ctx.strokeStyle = palette.main;
    ctx.lineWidth = 1.4;
    ctx.strokeRect(bx, by, boxW, boxH);

    ctx.textAlign = 'left';
    lines.forEach((ln, idx) => {
      ctx.font = idx === 0 ? '700 10.5px Inter, sans-serif' : '500 9.5px JetBrains Mono, Consolas, monospace';
      ctx.fillStyle = idx === 0 ? '#f8fafc' : '#cbd5e1';
      ctx.fillText(ln, bx + 8, by + 16 + idx * 14);
    });
  }
}

function animateRadar(now) {
  // Smooth 30 FPS cap (crisp, lively, low CPU)
  if (now - radar.lastFrame >= 33) {
    drawRegimeGrid(now);
    radar.lastFrame = now;
  }
  requestAnimationFrame(animateRadar);
}

function renderDarwin(data) {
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

  radar.slots = data.slots || [];
  if (data.regime_thresholds) radar.thresholds = data.regime_thresholds;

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

  const tbody = document.getElementById('slots-tbody');
  const slots = data.slots || [];
  if (!slots.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="muted-cell">Awaiting live Binance !ticker@arr frames...</td></tr>';
  } else {
    tbody.innerHTML = slots.slice(0, 30).map((s) => `
      <tr>
        <td><strong>${esc(s.symbol)}</strong></td>
        <td>${esc(s.stage)}</td>
        <td>${esc(s.cell_micro.replace('CELL_', ''))}</td>
        <td>${esc(s.x_t)}</td>
        <td>${esc(s.y_t)}</td>
        <td>${(parseFloat(s.ev_net_pct || '0') * 100).toFixed(2)}%</td>
        <td>${esc(s.r_drag)}</td>
        <td>${esc(s.opportunity_score)}</td>
        <td>${esc(s.warmup_micro)}</td>
        <td>${esc((s.assigned_bots || []).join(',')) || '—'}</td>
      </tr>
    `).join('');
  }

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

async function fetchDarwin() {
  try {
    const res = await fetch('/api/darwin/state');
    if (res.ok) renderDarwin(await res.json());
  } catch (_) {}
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
