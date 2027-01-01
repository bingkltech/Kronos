function drawAlphaDynamicChart(fwd, wf, s1p) {
  const canvas = document.getElementById('alpha-dynamic-canvas');
  if (!canvas) return;
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 640;
  const cssH = canvas.clientHeight || 210;
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  // Plot Track A (Forward) & Track B (WF) comparative bars: Raw vs Blind Haircut vs Alpha
  const src = (fwd && (fwd.trades || 0) >= 3) ? fwd : (wf || {});
  const rawV = parseFloat(src.raw_net_pnl_usd || '0');
  const blindV = parseFloat(src.blind_haircut_net_pnl_usd || '0');
  const alphaV = parseFloat(src.alpha_net_pnl_usd || '0');
  const s1Ret = parseFloat((s1p && s1p.net_return_pct) || '0');

  const bars = [
    { label: 'Raw Fleet ($)', val: rawV, color: '#f87171' },
    { label: 'Blind Haircut ($)', val: blindV, color: '#fbbf24' },
    { label: 'Alpha-Weighted ($)', val: alphaV, color: '#34d399' },
  ];
  const maxAbs = Math.max(10, ...bars.map((b) => Math.abs(b.val)));
  const padL = 18, padR = 18, padT = 24, padB = 34;
  const plotW = cssW - padL - padR;
  const plotH = cssH - padT - padB;
  const zeroY = padT + plotH * 0.52;

  // Zero baseline
  ctx.strokeStyle = 'rgba(148,163,184,0.35)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(padL, zeroY);
  ctx.lineTo(cssW - padR, zeroY);
  ctx.stroke();

  const slotW = plotW / bars.length;
  bars.forEach((b, i) => {
    const bw = Math.min(92, slotW * 0.55);
    const x = padL + i * slotW + (slotW - bw) / 2;
    const h = (Math.abs(b.val) / maxAbs) * (plotH * 0.44);
    const y = b.val >= 0 ? zeroY - h : zeroY;
    ctx.fillStyle = b.color;
    ctx.fillRect(x, y, bw, Math.max(2, h));

    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 11px ui-monospace, monospace';
    ctx.textAlign = 'center';
    const valTxt = `${b.val >= 0 ? '+' : '-'}$${Math.abs(b.val).toFixed(2)}`;
    ctx.fillText(valTxt, x + bw / 2, b.val >= 0 ? Math.max(14, y - 5) : Math.min(cssH - 18, y + h + 13));

    ctx.fillStyle = '#94a3b8';
    ctx.font = '10.5px ui-monospace, monospace';
    ctx.fillText(b.label, x + bw / 2, cssH - 6);
  });

  // Top-right Sleeve 1 MTM badge
  ctx.fillStyle = s1Ret >= 0 ? '#34d399' : '#f87171';
  ctx.font = 'bold 11px ui-monospace, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(`Sleeve 1 MTM: $${(s1p && s1p.mtm_equity_usd) || '200.00'} (${s1Ret >= 0 ? '+' : ''}${s1Ret.toFixed(2)}%)`, cssW - 12, 15);
  ctx.restore();
}

function renderBot13VetoGates(data, fwd) {
  const listEl = document.getElementById('q0-veto-gates-list');
  const scoreEl = document.getElementById('q0-gates-score');
  const overallEl = document.getElementById('q0-overall-badge');
  if (!listEl) return;

  const nm = data.neural_mastery || {};
  const par = parseFloat(nm.live_paper_parity_pct || '100');
  const s1p = data.sleeve_1_paper || {};
  const s1Dd = parseFloat(s1p.lifetime_max_drawdown_pct || s1p.max_drawdown_pct || '0');
  const s1Closed = parseInt(s1p.total_closed_trades || '0', 10);
  const s1Ret = parseFloat(s1p.net_return_pct || '0');
  const fml = data.fleet_meta_labeler || {};
  const ta = fwd || data.shadow_audit_forward || {};
  const taTrades = parseInt(ta.trades || '0', 10);
  const taBots = parseInt(ta.distinct_bots_count || '0', 10);
  const selDelta = parseFloat(ta.selectivity_delta_vs_haircut_usd || '0');
  const beatsBlind = Boolean(ta.beats_blind_haircut);

  const gates = [
    {
      label: 'G1 · Live-vs-Paper Parity (>= 85%)',
      go: par >= 85.0 && !nm.parity_drift_flagged,
      detail: `${par.toFixed(2)}%`,
    },
    {
      label: 'G2 · Track A Forward Breadth (>= 40t, >= 3 bots)',
      go: taTrades >= 40 && taBots >= 3,
      detail: `${taTrades}/40 · ${taBots} bots`,
    },
    {
      label: 'G3 · Blind-Haircut Selectivity (> $0)',
      go: beatsBlind && selDelta > 0,
      detail: `${selDelta >= 0 ? '+' : '-'}$${Math.abs(selDelta).toFixed(2)}`,
    },
    {
      label: 'G4 · Sleeve 1 Survival Wall (DD < 15%)',
      go: s1Dd < 15.0,
      detail: `DD ${s1Dd.toFixed(2)}%`,
    },
    {
      label: 'G5 · Sleeve 1 Graduation (>= 25 closed, net > 0)',
      go: s1Closed >= 25 && s1Ret > 0,
      detail: `${s1Closed}/25 · ${s1Ret >= 0 ? '+' : ''}${s1Ret.toFixed(2)}%`,
    },
    {
      label: 'G6 · Brain A 18D Meta-Labeler Certified',
      go: Boolean(fml.certified),
      detail: `${fml.status || 'COLLECTING'} (${fml.real_18d_count || 0}/${fml.min_real_samples || 150})`,
    },
  ];

  const goCount = gates.filter((g) => g.go).length;
  if (scoreEl) scoreEl.textContent = `${goCount} / ${gates.length} GO`;
  if (overallEl) {
    const govReady = gates[0].go && gates[1].go && gates[2].go;
    overallEl.textContent = govReady ? 'GOVERNOR: GO (CANARY READY)' : 'STATUS: HOLD / NO-GO';
    overallEl.className = `pill ${govReady ? 'pill-green' : 'pill-red'}`;
  }

  listEl.innerHTML = gates.map((g) => {
    const col = g.go ? '#22c55e' : '#ef4444';
    const bg = g.go ? 'rgba(34,197,94,0.12)' : 'rgba(239,68,68,0.12)';
    const bd = g.go ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.35)';
    const tag = g.go ? 'GO' : 'NO-GO';
    return `<div style="display:flex;justify-content:space-between;align-items:center;padding:5px 8px;border-radius:6px;background:#0f172a;border:1px solid ${bd};">
      <span style="color:#e2e8f0;font-weight:600;">${escHtml(g.label)}</span>
      <span style="display:inline-flex;align-items:center;gap:6px;">
        <span style="color:#94a3b8;font-family:monospace;font-size:11px;">${escHtml(g.detail)}</span>
        <span style="color:${col};background:${bg};border:1px solid ${bd};border-radius:999px;padding:1px 7px;font-weight:800;font-size:10px;">${tag}</span>
      </span>
    </div>`;
  }).join('');
}

let _lastAlphaStateData = null;

async function fetchAlphaState() {
  const res = await fetch('/api/alpha/state');
  if (!res.ok) return;
  const data = await res.json();
  _lastAlphaStateData = data;
  renderState(data);
  renderBot13VetoGates(data, data.shadow_audit_forward);
  drawAlphaDynamicChart(data.shadow_audit_forward, null, data.sleeve_1_paper);
}

function drawEloChart(history) {
  const canvas = document.getElementById('elo-canvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const pts = (history || []).map((item) => parseFloat(item.elo || '1200'));
  if (pts.length === 0) return;
  const minY = Math.min(...pts) - 15;
  const maxY = Math.max(...pts) + 15;
  const span = Math.max(1, maxY - minY);

  ctx.strokeStyle = '#22d3ee';
  ctx.lineWidth = 2;
  ctx.beginPath();
  pts.forEach((v, i) => {
    const x = pts.length === 1 ? w / 2 : 24 + (i / (pts.length - 1)) * (w - 48);
    const y = h - 22 - ((v - minY) / span) * (h - 44);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.fillStyle = '#fbbf24';
  pts.forEach((v, i) => {
    const x = pts.length === 1 ? w / 2 : 24 + (i / (pts.length - 1)) * (w - 48);
    const y = h - 22 - ((v - minY) / span) * (h - 44);
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
  });
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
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
  const dwEl = document.getElementById('hdr-darwin');
  if (dwEl && data.darwin_alignment) {
    const da = data.darwin_alignment;
    dwEl.textContent = `Darwin ${da.execution_ring_count}/12 · ${da.enforcement_mode}`;
  }
  const stEl = document.getElementById('hdr-status');
  stEl.textContent = data.training_paused ? 'TRAINING PAUSED' : 'TRAINING ACTIVE';
  stEl.className = `pill ${data.training_paused ? 'pill-red' : 'pill-green'}`;
  document.getElementById('btn-pause').textContent = data.training_paused ? 'Resume Training' : 'Pause Training';

  document.getElementById('q1-champ').textContent = champ.generation_id || '—';
  document.getElementById('q1-elo-val').textContent = champ.elo_rating || '1200.00';
  document.getElementById('q1-peak-elo').textContent = data.peak_elo || '1200.00';
  document.getElementById('q1-sortino').textContent = champ.oos_sortino || '0';
  document.getElementById('q1-exp-delta').textContent = `Δ Expectancy: ${(parseFloat(data.expectancy_delta_pct || '0') * 100).toFixed(2)}%`;
  drawEloChart(data.elo_history);

  const nm = data.neural_mastery || {};
  const ent = parseFloat(nm.policy_entropy || '1');
  const rmse = parseFloat(nm.value_calibration_rmse || '0');
  const par = parseFloat(nm.live_paper_parity_pct || '100');
  document.getElementById('q2-entropy').textContent = ent.toFixed(4);
  document.getElementById('bar-entropy').style.width = `${Math.min(100, Math.max(0, ent * 100))}%`;
  document.getElementById('q2-rmse').textContent = rmse.toFixed(4);
  document.getElementById('bar-rmse').style.width = `${Math.min(100, Math.max(5, rmse * 1000))}%`;
  document.getElementById('q2-parity').textContent = `${par.toFixed(2)}%`;
  document.getElementById('q2-parity-badge').textContent = nm.parity_drift_flagged ? `DRIFT ALERT (${par.toFixed(1)}%)` : `Parity: ${par.toFixed(2)}%`;
  document.getElementById('bar-parity').style.width = `${Math.min(100, Math.max(0, par))}%`;

  const prov = nm.provenance || {};
  const cnts = prov.counts || {};
  document.getElementById('prov-live').textContent = cnts.LIVE ?? 0;
  document.getElementById('prov-paper').textContent = cnts.REALISTIC_PAPER ?? 0;
  document.getElementById('prov-ghost').textContent = cnts.GHOST_BLOCKED ?? 0;
  document.getElementById('prov-legacy').textContent = prov.quarantined_legacy_count ?? 0;
  document.getElementById('prov-clusters').textContent = prov.episode_cluster_count ?? 0;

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

  // Quadrant 5: 24/7 Sovereign Learner (Bayesian Memory & Mistakes)
  const sov = data.sovereign_learner || {};
  const sovBadge = document.getElementById('sov-learned-badge');
  if (sovBadge) {
    sovBadge.textContent = `${sov.total_trades_learned ?? 0} learned (${sov.live_trades_learned ?? 0}L / ${sov.paper_trades_learned ?? 0}P)`;
    const db = sov.direction_bias || {};
    const lg = db.LONG || {};
    const sh = db.SHORT || {};
    document.getElementById('sov-long-bias').textContent = lg.total_n ? `${lg.shrunk_ev_bps} bps · ${lg.risk_multiplier}x (N=${lg.total_n})` : '—';
    document.getElementById('sov-short-bias').textContent = sh.total_n ? `${sh.shrunk_ev_bps} bps · ${sh.risk_multiplier}x (N=${sh.total_n})` : '—';
    const mc = sov.mistake_counts || {};
    const mRows = Object.entries(mc).slice(0, 5).map(([k, v]) => `<div>• <strong>${escHtml(k)}</strong>: ${escHtml(v)}</div>`);
    document.getElementById('sov-mistakes-list').innerHTML = mRows.length ? mRows.join('') : 'No mistakes logged yet.';
    const topS = (sov.top_symbols || []).slice(0, 4).map((r) => `${r.symbol.replace('USDT', '')} (${r.risk_multiplier}x)`).join(', ');
    const bldS = (sov.bleeding_symbols || []).slice(0, 4).map((r) => `${r.symbol.replace('USDT', '')} (${r.risk_multiplier}x)`).join(', ');
    document.getElementById('sov-top-syms').textContent = topS || '—';
    document.getElementById('sov-bleed-syms').textContent = bldS || '—';
    const rLes = (sov.recent_lessons || []).slice(0, 3).map(
      (l) => `<div>[${escHtml(l.source)}] ${escHtml(l.symbol)} ${escHtml(l.side)} ${escHtml(l.net_pct)}% → ${escHtml(l.mistake)}</div>`
    );
    document.getElementById('sov-recent-lessons').innerHTML = rLes.length ? rLes.join('') : '';
  }

  // Quadrant 6: Sleeve 1 (20d/30d/40d Vol-Scaled Donchian Paper Portfolio)
  const s1p = data.sleeve_1_paper || {};
  const s1Badge = document.getElementById('s1-equity-badge');
  if (s1Badge) {
    const retVal = parseFloat(s1p.net_return_pct || '0');
    s1Badge.textContent = `$${s1p.mtm_equity_usd ?? '200.00'} (${retVal >= 0 ? '+' : ''}${retVal.toFixed(2)}%)`;
    document.getElementById('s1-mtm-dd').textContent = `$${s1p.mtm_equity_usd ?? '200.00'} · DD ${s1p.max_drawdown_pct ?? '0.00'}%`;
    document.getElementById('s1-counts').textContent = `${s1p.open_positions_count ?? 0} open · ${s1p.total_closed_trades ?? 0} closed (WR ${s1p.win_rate_pct ?? '0'}%)`;
    document.getElementById('s1-fees').textContent = `$${s1p.total_fees_usd ?? '0'} / $${s1p.total_slippage_usd ?? '0'}`;
    document.getElementById('s1-fund').textContent = `$${s1p.total_funding_usd ?? '0'}`;

    const dg = data.dynamic_genome || {};
    const gFormEl = document.getElementById('s1-genome-formula');
    const gCanEl = document.getElementById('s1-genome-canary');
    if (gFormEl && dg.champion) {
      const ch = dg.champion;
      const cal = (ch.oos_metrics && ch.oos_metrics.mean_calmar) ? ` · OOS Calmar ${ch.oos_metrics.mean_calmar}` : '';
      gFormEl.textContent = `${ch.genome_id} [${ch.formula}] · Policy=${ch.regime_policy} · Vol=${(Number(ch.target_daily_vol || 0.025) * 100).toFixed(2)}%${cal}`;
    }
    if (gCanEl) {
      if (dg.canary) {
        const cn = dg.canary;
        gCanEl.innerHTML = `<span style="color:#34d399;font-weight:700;">GRADUAL REWRITE ACTIVE (${Math.round(Number(cn.blend_weight || 0.25) * 100)}% Canary):</span> ${escHtml(cn.genome_id)} [${escHtml(cn.formula)}] · Fwd ${cn.forward_trades || 0}T (${cn.forward_pnl_pct || '0.00'}%)`;
      } else {
        const aud = dg.last_arena_audit || {};
        gCanEl.textContent = `Self-Rewrite Arena: Gen #${dg.generation_counter || 1} · ${aud.action || 'Champion Held'} (Quarantined: ${dg.quarantined_count || 0})`;
      }
    }

    const sigs = data.sleeve_1_signals || {};
    const openMap = {};
    (s1p.open_positions || []).forEach((p) => { openMap[p.symbol] = p; });
    const rows = Object.entries(sigs).sort().map(([sym, s]) => {
      if (!s || !s.available) return '';
      const dirColor = s.direction === 'LONG' ? '#34d399' : (s.direction === 'SHORT' ? '#f87171' : '#94a3b8');
      const pos = openMap[sym];
      const posTxt = pos ? ` · OPEN ${pos.side} $${pos.notional_usd} (uPnL $${pos.unrealized_pnl_usd})` : '';
      return `<div><strong style="color:${dirColor};">${escHtml(sym.padEnd(8))} ${escHtml(s.direction.padEnd(5))}</strong> conv=${escHtml(s.conviction)} vol=${escHtml(s.daily_vol_pct)}% scale=${escHtml(s.vol_parity_size_scale)}x alpha=${escHtml(s.alpha_risk_multiplier)}x${escHtml(posTxt)}</div>`;
    }).filter(Boolean);
    document.getElementById('s1-signals-table').innerHTML = rows.length ? rows.join('') : 'Awaiting Sleeve 1 1h candles...';
  }

  renderAlphaPaperTradesTable(s1p);
  if (window.alphaOctopusRadar && typeof window.alphaOctopusRadar.ingestAlphaState === 'function') {
    window.alphaOctopusRadar.ingestAlphaState(data);
  }

  if (data.shadow_audit_forward) {
    renderForwardShadowAudit(data.shadow_audit_forward);
  }
}

function renderAlphaPaperTradesTable(s1p) {
  const tbody = document.getElementById('alpha-paper-trades-body');
  const badge = document.getElementById('alpha-paper-trades-badge');
  if (!tbody) return;
  const openList = Array.isArray(s1p.open_positions) ? s1p.open_positions : [];
  const closedList = Array.isArray(s1p.recent_closed) ? s1p.recent_closed : [];
  const wins = Number(s1p.wins || 0);
  const losses = Number(s1p.losses || 0);
  const totClosed = Number(s1p.total_closed_trades || closedList.length || 0);
  if (badge) {
    const retVal = parseFloat(s1p.net_return_pct || '0');
    badge.textContent = `$${s1p.mtm_equity_usd ?? '200.00'} (${retVal >= 0 ? '+' : ''}${retVal.toFixed(2)}%) · ${openList.length} Open · ${totClosed} Closed (${wins}W/${losses}L · WR ${s1p.win_rate_pct ?? '0.00'}%)`;
  }

  const fmtPx = (v) => {
    const n = parseFloat(v);
    if (!Number.isFinite(n)) return '—';
    return n >= 100 ? n.toFixed(2) : (n >= 1 ? n.toFixed(4) : n.toFixed(6));
  };
  const fmtTs = (s) => (s ? String(s).replace('T', ' ').slice(0, 16) : '—');

  const trs = [];
  openList.forEach((p) => {
    const pnl = parseFloat(p.unrealized_pnl_usd || '0');
    const pnlColor = pnl >= 0 ? '#34d399' : '#f87171';
    const sideColor = p.side === 'LONG' ? '#34d399' : '#f87171';
    trs.push(
      `<tr style="border-bottom:1px solid #1e293b;">` +
      `<td style="padding:6px 8px;"><span style="color:#38bdf8;font-weight:700;">OPEN</span></td>` +
      `<td style="padding:6px 8px;font-weight:700;">${escHtml(p.symbol)}</td>` +
      `<td style="padding:6px 8px;color:${sideColor};font-weight:700;">${escHtml(p.side)}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${fmtPx(p.entry_price)}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${fmtPx(p.last_price)}</td>` +
      `<td style="padding:6px 8px;text-align:right;color:#94a3b8;">${fmtPx(p.stop_loss)}</td>` +
      `<td style="padding:6px 8px;text-align:right;">$${escHtml(p.notional_usd ?? '0.00')}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${escHtml(p.alpha_multiplier ?? '1.0000')}x</td>` +
      `<td style="padding:6px 8px;text-align:right;color:${pnlColor};font-weight:700;">${fmtSignedUsd(pnl)}</td>` +
      `<td style="padding:6px 8px;color:#94a3b8;">MTM · Opened ${escHtml(fmtTs(p.opened_at_utc))}</td>` +
      `</tr>`
    );
  });

  closedList.forEach((t) => {
    const pnl = parseFloat(t.net_pnl_usd || '0');
    const isWin = pnl > 0;
    const pnlColor = isWin ? '#34d399' : (pnl < 0 ? '#f87171' : '#94a3b8');
    const sideColor = t.side === 'LONG' ? '#34d399' : '#f87171';
    const statusTxt = isWin ? 'WIN' : (pnl < 0 ? 'LOSS' : 'FLAT');
    trs.push(
      `<tr style="border-bottom:1px solid #1e293b;background:rgba(15,23,42,0.45);">` +
      `<td style="padding:6px 8px;"><span style="color:${pnlColor};font-weight:700;">${statusTxt}</span></td>` +
      `<td style="padding:6px 8px;font-weight:700;">${escHtml(t.symbol)}</td>` +
      `<td style="padding:6px 8px;color:${sideColor};font-weight:700;">${escHtml(t.side)}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${fmtPx(t.entry_price)}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${fmtPx(t.exit_price)}</td>` +
      `<td style="padding:6px 8px;text-align:right;color:#64748b;">—</td>` +
      `<td style="padding:6px 8px;text-align:right;">$${escHtml(t.notional_usd ?? '0.00')}</td>` +
      `<td style="padding:6px 8px;text-align:right;">${escHtml(t.alpha_multiplier ?? '1.0000')}x</td>` +
      `<td style="padding:6px 8px;text-align:right;color:${pnlColor};font-weight:700;">${fmtSignedUsd(pnl)}</td>` +
      `<td style="padding:6px 8px;color:#94a3b8;">${escHtml(t.exit_reason || 'CLOSED')} · ${escHtml(fmtTs(t.closed_at_utc))}</td>` +
      `</tr>`
    );
  });

  tbody.innerHTML = trs.length
    ? trs.join('')
    : '<tr><td colspan="10" style="padding:10px 8px;color:#94a3b8;">No ALPHA paper trades recorded yet.</td></tr>';
}

function fmtSignedUsd(val) {
  const n = parseFloat(val || '0');
  if (!Number.isFinite(n)) return '$0.00';
  return `${n >= 0 ? '+' : '-'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtUsd(val) {
  const n = parseFloat(val || '0');
  if (!Number.isFinite(n)) return '$0.00';
  return `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function renderForwardShadowAudit(fwd) {
  const badge = document.getElementById('sa-gate-badge');
  if (!badge || !fwd) return;
  const gate = fwd.promotion_gate || {};
  const status = gate.status || 'INSUFFICIENT_SAMPLE';
  const minReq = gate.min_trades_required || 30;
  const n = fwd.trades || 0;
  badge.textContent = `${status} (${n}/${minReq})`;
  badge.style.color = status === 'PASS_SHADOW_READY_FOR_CANARY' ? '#34d399' : (status === 'FAIL_SHADOW_GATE' ? '#f87171' : '#fbbf24');

  const bar = document.getElementById('sa-fwd-progress-bar');
  if (bar) {
    const pct = Math.min(100, Math.round((n / Math.max(1, minReq)) * 100));
    bar.style.width = `${pct}%`;
    bar.style.background = status === 'PASS_SHADOW_READY_FOR_CANARY' ? '#34d399' : (status === 'FAIL_SHADOW_GATE' ? '#f87171' : '#38bdf8');
  }

  document.getElementById('sa-fwd-sample').textContent = `${n} / ${minReq} trades (${fwd.distinct_bots_count || 0} bots · AvgMult ${fwd.avg_multiplier || '1.0'}x)`;
  const fwdPnlEl = document.getElementById('sa-fwd-pnl');
  fwdPnlEl.textContent = `${fmtUsd(fwd.raw_net_pnl_usd)} → ${fmtUsd(fwd.alpha_net_pnl_usd)} (Δ ${fmtSignedUsd(fwd.delta_pnl_usd)} · Sel ${fmtSignedUsd(fwd.selectivity_delta_vs_haircut_usd)})`;
  fwdPnlEl.style.color = parseFloat(fwd.delta_pnl_usd || '0') > 0 ? '#34d399' : (parseFloat(fwd.delta_pnl_usd || '0') < 0 ? '#f87171' : '#e2e8f0');

  document.getElementById('sa-fwd-pf').textContent = `${fwd.raw_profit_factor || '0.00'} → ${fwd.alpha_profit_factor || '0.00'} | DD ${fmtUsd(fwd.alpha_max_drawdown_usd)}`;
  document.getElementById('sa-fwd-veto').textContent = `${fwd.vetoed_count || 0} (Saved ${fmtSignedUsd(fwd.veto_savings_usd)})`;
  document.getElementById('sa-fwd-reasons').textContent = (gate.reasons || []).join(' ');
}

async function fetchShadowAudit() {
  const tableEl = document.getElementById('sa-bot-table');
  if (!tableEl) return;
  try {
    const exclBox = document.getElementById('sa-excl-blowups');
    const incLegacy = exclBox && !exclBox.checked ? '1' : '0';
    const res = await fetch(`/api/alpha/shadow-audit?include_legacy_blowups=${incLegacy}`);
    if (!res.ok) return;
    const data = await res.json();
    if (data.recorded_forward) {
      renderForwardShadowAudit(data.recorded_forward);
      if (_lastAlphaStateData) {
        renderBot13VetoGates(_lastAlphaStateData, data.recorded_forward);
        drawAlphaDynamicChart(data.recorded_forward, data.walk_forward_replay, _lastAlphaStateData.sleeve_1_paper);
      }
    }

    const wf = data.walk_forward_replay || {};
    const wGate = wf.promotion_gate || {};
    const qCnt = wf.quarantined_legacy_blowups || 0;
    document.getElementById('sa-wf-sample').textContent = `${wf.trades || 0} trades · ${wGate.status || '—'}${qCnt ? ` (${qCnt} legacy >$1k quarantined)` : ''}`;
    const wfPnlEl = document.getElementById('sa-wf-pnl');
    wfPnlEl.textContent = `${fmtUsd(wf.raw_net_pnl_usd)} → ${fmtUsd(wf.alpha_net_pnl_usd)} (Δ ${fmtSignedUsd(wf.delta_pnl_usd)} · Sel ${fmtSignedUsd(wf.selectivity_delta_vs_haircut_usd)})`;
    wfPnlEl.style.color = parseFloat(wf.delta_pnl_usd || '0') > 0 ? '#34d399' : '#f87171';

    const wfPfEl = document.getElementById('sa-wf-pf');
    wfPfEl.textContent = `${wf.raw_profit_factor || '0.00'} → ${wf.alpha_profit_factor || '0.00'} (AvgMult ${wf.avg_multiplier || '1.0'}x)`;
    wfPfEl.style.color = parseFloat(wf.alpha_profit_factor || '0') >= parseFloat(wf.raw_profit_factor || '0') ? '#34d399' : '#fbbf24';

    document.getElementById('sa-wf-dd').textContent = `${fmtUsd(wf.raw_max_drawdown_usd)} → ${fmtUsd(wf.alpha_max_drawdown_usd)} (${fmtSignedUsd(wf.drawdown_delta_usd)})`;
    document.getElementById('sa-wf-veto').textContent = `${wf.vetoed_count || 0} saved ${fmtSignedUsd(wf.veto_savings_usd)} | Boost Δ ${fmtSignedUsd(wf.boosted_delta_usd)} (N=${wf.boosted_count || 0})`;

    const byBot = wf.by_bot || {};
    const rows = Object.entries(byBot).map(([bot, b]) => {
      const dNum = parseFloat(b.delta_pnl_usd || '0');
      const dCol = dNum > 0 ? '#34d399' : (dNum < 0 ? '#f87171' : '#94a3b8');
      const pfImproved = parseFloat(b.alpha_profit_factor || '0') >= parseFloat(b.raw_profit_factor || '0');
      const pfCol = pfImproved ? '#34d399' : '#fbbf24';
      return `<div><strong>${escHtml(bot.padEnd(20))}</strong> N=${String(b.trades).padStart(4)} | Raw ${escHtml(fmtUsd(b.raw_net_pnl_usd).padStart(11))} (PF ${escHtml(String(b.raw_profit_factor).padStart(6))}) &rarr; Alpha ${escHtml(fmtUsd(b.alpha_net_pnl_usd).padStart(11))} (<span style="color:${pfCol};">PF ${escHtml(String(b.alpha_profit_factor).padStart(6))}</span>) | <span style="color:${dCol};">Δ ${escHtml(fmtSignedUsd(b.delta_pnl_usd).padStart(10))}</span> | Vetoes ${String(b.vetoed_count).padStart(3)} (Saved ${escHtml(fmtSignedUsd(b.veto_savings_usd))})</div>`;
    });
    tableEl.innerHTML = rows.length ? rows.join('') : 'No historical ledger rows available for replay.';
  } catch (err) {
    console.error('ALPHA shadow-audit poll error:', err);
  }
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
document.getElementById('btn-pause').addEventListener('click', () => postControl('/api/alpha/control/pause', {}));
document.getElementById('btn-quarantine').addEventListener('click', () => postControl('/api/alpha/control/quarantine', {}));
document.getElementById('btn-rollback').addEventListener('click', () => postControl('/api/alpha/control/rollback', {}));

const exclBlowupsEl = document.getElementById('sa-excl-blowups');
if (exclBlowupsEl) {
  exclBlowupsEl.addEventListener('change', () => fetchShadowAudit());
}

fetchAlphaState();
fetchShadowAudit();
setInterval(fetchAlphaState, 10000);
setInterval(fetchShadowAudit, 60000);
