/* Kronos Neural Swarm — luna_uiux truth-first pass (UI only, backend math untouched).
 *
 * Rules baked in (Ben, 2026-12-25):
 *  - 13 bot slots. Repo roster names 8; BOT-09..13 stay UNBOUND until the
 *    catalog (/api/bots/catalog) or Ben names them. Never invent name/PnL/WR.
 *  - No false movement: nothing orbits. Canvas redraws on state change;
 *    a beam/pulse exists only while a real fetch is in flight or for ~1s
 *    after a real telemetry update. Still = idle/unbound. Motion = work.
 *  - No fake performance: PnL / win-rate render only from real telemetry
 *    payloads; otherwise "--".
 *  - Truth on stage, no click needed: PAPER ONLY · NO TRADE YET · rows ·
 *    fee/evidence gate state · telemetry age.
 *  - Faster: no 60fps loop when idle, polling pauses offscreen/hidden,
 *    DOM updates are text-only, prefers-reduced-motion respected.
 * Binds only to existing endpoints: /api/bots/catalog, /api/neon/overview,
 * /api/neon/equity-curve, /api/hvn-absorption/status, /api/kronos-bot/state.
 */
(function () {
  'use strict';

  var POLL_MS = 15000;
  var FETCH_TIMEOUT_MS = 9000;
  var PULSE_MS = 1100;
  var STALE_MS = 45000;

  var reducedMotion = window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // --- Roster: 8 named in repo, 5 honest unbound slots -------------------
  function mkBot(id, name, role, accent, binding) {
    return {
      id: id, name: name, role: role, accent: accent, binding: binding || null,
      status: binding ? 'STANDBY' : 'UNBOUND',
      asset: null, stage: binding ? 'Awaiting first telemetry' : 'No telemetry binding',
      gates: [], pnlText: '--', winText: '--', evidence: '--',
      blocker: binding ? 'Awaiting telemetry' : 'Unbound slot — awaiting catalog/name',
      next: binding ? 'Wait for first sync' : 'Ben: name/role or catalog entry',
      updatedAt: 0, fetching: false, pulseUntil: 0, uiPaused: false, bracket: null
    };
  }
  var bots = [
    mkBot('BOT-01', 'LIGHTNING', 'Scalp Velocity', '#f5c869'),
    mkBot('BOT-02', 'TIGER', 'Prey Radar', '#38bdf8'),
    mkBot('BOT-03', 'MACRO', 'Regime Forecast', '#c084fc'),
    mkBot('BOT-04', 'STORM', 'Trend Momentum', '#34d399'),
    mkBot('BOT-05', 'NEON-5', 'Trend Hunter', '#22d3ee', 'neon'),
    mkBot('BOT-06', 'NEON-6', 'Maker Arbiter', '#2dd4bf', 'neon'),
    mkBot('BOT-07', 'HVN-ABS', 'Order Flow Reversion', '#10b981', 'hvn'),
    mkBot('BOT-08', 'KRONOS-AI', 'Pure Neural Cone', '#38bdf8', 'kronos'),
    mkBot('BOT-09', 'UNBOUND', 'Awaiting catalog', '#64748b'),
    mkBot('BOT-10', 'UNBOUND', 'Awaiting catalog', '#64748b'),
    mkBot('BOT-11', 'UNBOUND', 'Awaiting catalog', '#64748b'),
    mkBot('BOT-12', 'UNBOUND', 'Awaiting catalog', '#64748b'),
    mkBot('BOT-13', 'UNBOUND', 'Awaiting catalog', '#64748b')
  ];
  function botById(id) { return bots.find(function (b) { return b.id === id; }); }

  var selectedBotId = 'BOT-08';
  var selectedAsset = 'BTC'; // UI selection only — not a claimed live trade.
  var ASSETS = ['BTC', 'ETH', 'SOL', 'BNB', 'LINK', 'XRP', 'DOGE', 'ADA'];
  var lastSyncAt = 0;
  var syncError = '';
  var stageVisible = true;
  var rafId = null;

  // --- Small helpers ------------------------------------------------------
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtPair(sym) {
    if (!sym) return null;
    var s = String(sym).toUpperCase();
    return s.endsWith('USDT') ? s.slice(0, -4) + '/USDT' : s;
  }
  function fmtUsd(v) {
    var n = Number(v);
    if (!isFinite(n)) return '--';
    return (n >= 0 ? '+$' : '-$') + Math.abs(n).toFixed(2);
  }
  function ageText(ts) {
    if (!ts) return 'never';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    return Math.round(s / 3600) + 'h ago';
  }
  function gateCounts(bot) {
    var pass = 0, block = 0;
    bot.gates.forEach(function (g) {
      if (g.state === 'pass') pass++;
      else if (g.state === 'block') block++;
    });
    return { pass: pass, block: block, total: bot.gates.length };
  }
  function fetchJson(url) {
    var ctrl = ('AbortController' in window) ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS) : null;
    return fetch(url, ctrl ? { signal: ctrl.signal } : {})
      .then(function (r) { if (!r.ok) throw new Error(url + ' HTTP ' + r.status); return r.json(); })
      .finally(function () { if (timer) clearTimeout(timer); });
  }
  function markFetching(ids, on) {
    ids.forEach(function (id) {
      var b = botById(id);
      if (b) { b.fetching = on; if (!on) b.pulseUntil = Date.now() + PULSE_MS; }
    });
    scheduleDraw();
  }

  // --- DOM adaptation: declutter + truth layer + asset rail + dash grid --
  function adaptDom() {
    var summary = $('swarmSummary');
    if (summary) summary.textContent = '13 bots · 4 telemetry-bound · 9 unbound';
    var pill = $('topbar-swarm-pill-text');
    if (pill) pill.textContent = '13 BOTS · PAPER ONLY';
    var pillWrap = $('topbar-swarm-pill');
    if (pillWrap) pillWrap.title = 'Neural Swarm: 13 slots, paper only, no trade yet';

    // Remove demo toys / fleet shrinker from the command bar.
    ['btnDropAlpha', 'btnPace'].forEach(function (id) {
      var el = $(id); if (el) el.style.display = 'none';
    });
    document.querySelectorAll('.swarm-seg-group').forEach(function (g) {
      if (g.querySelector('[data-fleet]')) g.style.display = 'none';
    });
    var modeText = $('modeText');
    if (modeText) modeText.textContent = 'PAPER ONLY';

    var deck = $('swarmDeck');
    var stageWrap = $('swarmStageWrap');
    if (!deck || !stageWrap) return;

    if (!$('swarmTruthBar')) {
      var bar = document.createElement('div');
      bar.id = 'swarmTruthBar';
      bar.className = 'swarm-truth-bar';
      bar.setAttribute('role', 'status');
      deck.insertBefore(bar, stageWrap);
    }
    if (!$('swarmAssetRail')) {
      var rail = document.createElement('div');
      rail.id = 'swarmAssetRail';
      rail.className = 'swarm-asset-rail';
      rail.setAttribute('role', 'group');
      rail.setAttribute('aria-label', 'Reviewed asset (UI selection)');
      rail.innerHTML = '<span class="swarm-rail-label">Reviewing</span>' +
        ASSETS.map(function (a) {
          return '<button type="button" class="swarm-asset-btn" data-asset="' + a + '">' + a + '</button>';
        }).join('');
      stageWrap.appendChild(rail);
      rail.addEventListener('click', function (ev) {
        var btn = ev.target.closest('[data-asset]');
        if (!btn) return;
        selectedAsset = btn.getAttribute('data-asset');
        renderAll();
      });
    }
    var hint = stageWrap.querySelector('.swarm-canvas-hint');
    if (hint) {
      hint.textContent = 'Motion = real work (fetch/update) · still = idle/unbound · click bot or card to inspect';
      hint.removeAttribute('aria-hidden');
    }
    if (!$('swarmBotDash')) {
      var dash = document.createElement('div');
      dash.id = 'swarmBotDash';
      dash.className = 'swarm-bot-dash';
      dash.setAttribute('aria-label', 'Per-bot dashboard, 13 slots');
      var roster = $('swarmRosterBar');
      if (roster && roster.parentNode) roster.parentNode.insertBefore(dash, roster.nextSibling);
      else deck.appendChild(dash);
      dash.addEventListener('click', function (ev) {
        var card = ev.target.closest('[data-bot-card]');
        if (card) selectBot(card.getAttribute('data-bot-card'), true);
      });
    }
    var modalTitle = document.querySelector('#modalHeading span:last-child');
    if (modalTitle) modalTitle.textContent = 'BotSwarmBridge · 13-Slot Telemetry Contract (paper only)';
  }

  function truthBarHtml() {
    var bound = bots.filter(function (b) { return b.binding; });
    var fresh = bound.filter(function (b) {
      return b.updatedAt && (Date.now() - b.updatedAt) < STALE_MS;
    }).length;
    var anyApproved = bots.some(function (b) {
      return b.gates.length && gateCounts(b).block === 0 && b.binding;
    });
    var rows = bots.map(function (b) { return b.evidence; })
      .filter(function (e) { return e !== '--'; });
    return '<span class="truth-chip truth-paper">PAPER ONLY</span>' +
      '<span class="truth-chip truth-verdict">NO TRADE YET</span>' +
      '<span class="truth-item">Evidence rows: <strong>' +
        (rows.length ? esc(rows.join(' · ')) : '0 proven') + '</strong></span>' +
      '<span class="truth-item">Fee/evidence gates: <strong>' +
        (anyApproved ? 'one bot clear — still paper' : 'BLOCKING') + '</strong></span>' +
      '<span class="truth-item">Telemetry: <strong>' + fresh + '/' + bound.length +
        ' bound bots fresh</strong> · last sync ' + ageText(lastSyncAt) +
        (syncError ? ' · <span class="truth-err">' + esc(syncError) + '</span>' : '') + '</span>';
  }

  // --- Rendering (text-only DOM updates; canvas on demand) ---------------
  function statusClass(bot) {
    if (!bot.binding) return 'unbound';
    if (bot.fetching) return 'fetching';
    if (!bot.updatedAt) return 'standby';
    if (Date.now() - bot.updatedAt > STALE_MS) return 'stale';
    return 'live';
  }
  function renderTruth() {
    var bar = $('swarmTruthBar');
    if (bar) bar.innerHTML = truthBarHtml();
    var label = $('swarmNeonSyncLabel');
    if (label) {
      label.textContent = 'Telemetry sync: ' + ageText(lastSyncAt) +
        (syncError ? ' · ' + syncError : '');
      label.classList.toggle('standby', !!syncError || !lastSyncAt);
    }
  }
  function renderRail() {
    document.querySelectorAll('.swarm-asset-btn').forEach(function (btn) {
      var on = btn.getAttribute('data-asset') === selectedAsset;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function botCardHtml(bot) {
    var gc = gateCounts(bot);
    var gates = bot.gates.length
      ? gc.pass + ' PASS · ' + gc.block + ' BLOCK' + (gc.total > gc.pass + gc.block
          ? ' · ' + (gc.total - gc.pass - gc.block) + ' ?' : '')
      : 'gates unknown';
    return '<button type="button" class="bot-card status-' + statusClass(bot) +
      (bot.id === selectedBotId ? ' selected' : '') + '" data-bot-card="' + bot.id +
      '" aria-pressed="' + (bot.id === selectedBotId) + '">' +
      '<span class="bot-card-head"><span class="bot-dot" style="background:' + bot.accent + '"></span>' +
      '<span class="bot-card-id">' + bot.id + '</span>' +
      '<span class="bot-card-name">' + esc(bot.name) + '</span>' +
      '<span class="bot-card-status">' + esc(bot.uiPaused ? 'UI-PAUSED' : bot.status) + '</span></span>' +
      '<span class="bot-card-row"><span>Asset/stage</span><strong>' +
        esc(bot.asset ? bot.asset + ' · ' : '') + esc(bot.stage) + '</strong></span>' +
      '<span class="bot-card-row"><span>Gates</span><strong>' + gates + '</strong></span>' +
      '<span class="bot-card-row"><span>PnL / WR</span><strong>' +
        esc(bot.pnlText) + ' / ' + esc(bot.winText) + '</strong></span>' +
      '<span class="bot-card-row"><span>Evidence</span><strong>' + esc(bot.evidence) + '</strong></span>' +
      '<span class="bot-card-row"><span>Updated</span><strong>' +
        (bot.fetching ? 'fetching…' : ageText(bot.updatedAt)) + '</strong></span>' +
      '<span class="bot-card-blocker">' + esc(bot.blocker) + '</span>' +
      '</button>';
  }
  function renderDash() {
    var dash = $('swarmBotDash');
    if (dash) dash.innerHTML = bots.map(botCardHtml).join('');
    var roster = $('swarmRosterBar');
    if (roster) {
      roster.innerHTML = bots.map(function (b) {
        var gc = gateCounts(b);
        return '<button type="button" class="roster-chip status-' + statusClass(b) +
          (b.id === selectedBotId ? ' selected' : '') + '" data-roster-bot="' + b.id + '">' +
          b.id.replace('BOT-', '') + ' ' + esc(b.name) + ' · ' +
          (b.gates.length ? gc.pass + '/' + gc.total + ' gates' : b.status) +
          ' · ' + ageText(b.updatedAt) + '</button>';
      }).join('');
      roster.querySelectorAll('[data-roster-bot]').forEach(function (chip) {
        chip.addEventListener('click', function () {
          selectBot(chip.getAttribute('data-roster-bot'), true);
        });
      });
    }
  }
  function renderInspector() {
    var bot = botById(selectedBotId);
    if (!bot) return;
    var set = function (id, txt) { var el = $(id); if (el) el.textContent = txt; };
    set('inspectorKicker', bot.id + ' · ' + bot.name);
    set('inspectorRole', bot.role + ' · ' + bot.status + ' · updated ' + ageText(bot.updatedAt));
    set('inspectorPair', bot.asset || '--');
    set('inspectorPnl', bot.pnlText);
    set('inspectorWinRate', bot.winText);
    var gc = gateCounts(bot);
    set('inspectorGatesSummary', bot.gates.length
      ? gc.pass + ' PASS · ' + gc.block + ' BLOCK / ' + gc.total : 'unknown');
    var list = $('inspectorGatesList');
    if (list) {
      list.innerHTML = (bot.gates.length ? bot.gates.map(function (g) {
        return '<div class="gate-row gate-' + g.state + '"><span class="gate-badge">' +
          (g.state === 'pass' ? 'PASS' : g.state === 'block' ? 'BLOCK' : '?') + '</span>' +
          '<span class="gate-label">' + esc(g.label) + '</span>' +
          '<span class="gate-detail">' + esc(g.detail || '') + '</span></div>';
      }).join('') : '<div class="gate-row gate-unknown"><span class="gate-badge">?</span>' +
        '<span class="gate-label">No gate telemetry</span><span class="gate-detail">' +
        esc(bot.blocker) + '</span></div>') +
        '<div class="inspector-extra">' +
        '<div><span>Evidence</span><strong>' + esc(bot.evidence) + '</strong></div>' +
        '<div><span>Blocker / fee hurdle</span><strong>' + esc(bot.blocker) + '</strong></div>' +
        '<div><span>Next action</span><strong>' + esc(bot.next) + '</strong></div></div>';
    }
    var bracketBox = $('inspectorBracketBox');
    if (bracketBox) {
      if (bot.bracket && bot.bracket.entry_price) {
        bracketBox.style.display = '';
        set('inspectorBracketSide', String(bot.bracket.side || '--') + ' · paper');
        var grid = $('inspectorBracketGrid');
        if (grid) {
          grid.innerHTML = ['entry_price', 'stop_loss', 'take_profit', 'notional_usd']
            .map(function (k) {
              return '<div><span>' + k.replace(/_/g, ' ') + '</span><strong>' +
                esc(bot.bracket[k] == null ? '--' : bot.bracket[k]) + '</strong></div>';
            }).join('');
        }
      } else {
        bracketBox.style.display = 'none';
      }
    }
    var pauseBtn = $('btnInspectorPause');
    if (pauseBtn) pauseBtn.textContent = bot.uiPaused ? 'Resume UI' : 'Pause UI';
  }
  function selectBot(id, openInspector) {
    if (!botById(id)) return;
    selectedBotId = id;
    if (openInspector) {
      var insp = $('swarmInspector');
      if (insp) { insp.classList.add('open'); insp.setAttribute('aria-hidden', 'false'); }
    }
    renderAll();
  }
  function renderAll() {
    renderTruth(); renderRail(); renderDash(); renderInspector(); scheduleDraw();
  }

  // --- Canvas: static truth picture, pulse only on real work -------------
  var canvas = null, ctx = null, botPositions = [];
  function resizeCanvas() {
    canvas = $('neuralCanvas');
    if (!canvas) return;
    var wrap = $('swarmStageWrap');
    var w = wrap ? wrap.clientWidth : 800;
    var h = 430;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = w * dpr; canvas.height = h * dpr;
    canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    scheduleDraw();
  }
  function anyPulse() {
    var now = Date.now();
    return bots.some(function (b) { return b.fetching || b.pulseUntil > now; });
  }
  function scheduleDraw() {
    if (rafId != null) return;
    rafId = requestAnimationFrame(function () {
      rafId = null;
      draw();
      // Keep animating ONLY while a real fetch/update pulse is alive.
      if (!reducedMotion && stageVisible && !document.hidden && anyPulse()) scheduleDraw();
    });
  }
  function draw() {
    if (!canvas || !ctx) return;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    ctx.clearRect(0, 0, w, h);
    var cx = w / 2, cy = h / 2 + 12;
    var ringR = Math.min(h * 0.34, w * 0.40);
    var now = Date.now();

    // Reviewed asset: centre dynamic dot. Size breathes only during fetch.
    var fetchingAny = bots.some(function (b) { return b.fetching; });
    var assetR = 30 + (!reducedMotion && fetchingAny ? Math.sin(now / 160) * 3 : 0);
    ctx.beginPath();
    ctx.arc(cx, cy, assetR + 10, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(56,189,248,0.35)'; ctx.lineWidth = 1; ctx.stroke();
    ctx.beginPath();
    ctx.arc(cx, cy, assetR, 0, Math.PI * 2);
    ctx.fillStyle = '#0c2a3d'; ctx.fill();
    ctx.strokeStyle = '#38bdf8'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#e0f2fe';
    ctx.font = '700 15px system-ui, sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(selectedAsset, cx, cy - 7);
    ctx.font = '10px system-ui, sans-serif';
    ctx.fillStyle = '#7dd3fc';
    ctx.fillText(fetchingAny ? 'REVIEWING…' : 'SELECTED', cx, cy + 10);

    botPositions = bots.map(function (bot, i) {
      var ang = (i / bots.length) * Math.PI * 2 - Math.PI / 2;
      return { bot: bot, x: cx + Math.cos(ang) * ringR * (w > h ? 1.45 : 1),
               y: cy + Math.sin(ang) * ringR };
    });

    botPositions.forEach(function (p) {
      var bot = p.bot;
      var reviewing = bot.asset && bot.asset.split('/')[0] === selectedAsset;
      var active = bot.fetching || bot.pulseUntil > now;
      // Beam only for a bot actually reviewing the selected asset, and
      // only while its fetch/update pulse is alive. Otherwise faint link.
      ctx.beginPath();
      ctx.moveTo(cx, cy); ctx.lineTo(p.x, p.y);
      if (reviewing && active && !reducedMotion) {
        ctx.strokeStyle = bot.accent; ctx.lineWidth = 2;
        ctx.setLineDash([6, 6]); ctx.lineDashOffset = -(now / 40) % 12;
      } else {
        ctx.strokeStyle = reviewing ? 'rgba(125,211,252,0.45)' : 'rgba(100,116,139,0.18)';
        ctx.lineWidth = 1; ctx.setLineDash([]);
      }
      ctx.stroke(); ctx.setLineDash([]);

      var gc = gateCounts(bot);
      var r = 13 + (gc.total ? (gc.pass / gc.total) * 7 : 0); // size = real gate progress
      if (active && !reducedMotion) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, r + 5 + Math.sin(now / 150) * 2, 0, Math.PI * 2);
        ctx.strokeStyle = bot.accent; ctx.lineWidth = 1.5; ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = bot.binding ? '#111827' : '#1f2937';
      ctx.fill();
      ctx.strokeStyle = bot.id === selectedBotId ? '#f8fafc' : bot.accent;
      ctx.lineWidth = bot.id === selectedBotId ? 2.5 : 1.5;
      if (!bot.binding) ctx.setLineDash([3, 3]); // dashed = unbound
      ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#e5e7eb';
      ctx.font = '700 10px system-ui, sans-serif';
      ctx.fillText(bot.id.replace('BOT-', ''), p.x, p.y);
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = bot.binding ? '#cbd5e1' : '#64748b';
      var labelY = p.y + (p.y >= cy ? r + 11 : -r - 11);
      ctx.fillText(bot.name, p.x, labelY);
    });
  }

  // --- Telemetry binding (existing endpoints only) ------------------------
  function gatesFromEval(ev) {
    if (!ev || !Array.isArray(ev.gates)) return [];
    return ev.gates.map(function (g) {
      return { label: g.gate || g.name || 'gate',
               state: g.passed ? 'pass' : 'block', detail: g.detail || '' };
    });
  }
  function syncCatalog() {
    return fetchJson('/api/bots/catalog').then(function (cat) {
      if (!cat || !Array.isArray(cat.swarm_slots)) return;
      cat.swarm_slots.forEach(function (slot) {
        var b = botById(slot.id);
        if (!b) return;
        if (slot.name && b.name === 'UNBOUND') b.name = slot.name;
        if (slot.role) b.role = slot.role;
        if (slot.accent) b.accent = slot.accent;
      });
    }).catch(function () { /* catalog optional; slots stay honest */ });
  }
  function syncNeon() {
    markFetching(['BOT-05', 'BOT-06'], true);
    return Promise.all([
      fetchJson('/api/neon/overview'),
      fetchJson('/api/neon/equity-curve?scope=CORE_BASKET&mirror_bull=false&initial_equity=200')
        .catch(function () { return null; })
    ]).then(function (res) {
      var overview = res[0] && res[0].success ? res[0] : null;
      var equity = res[1] && res[1].success ? res[1].equity_curve : null;
      if (!overview) throw new Error('NEON payload empty');
      var evals = (overview.live_scanner && overview.live_scanner.evaluations) || [];
      var sorted = evals.slice().sort(function (a, b) {
        if (!!b.approved !== !!a.approved) return b.approved ? 1 : -1;
        return (b.conviction_pct || 0) - (a.conviction_pct || 0);
      });
      var eq = equity && equity.summary ? equity.summary : null;
      var audit = overview.forensic_audit && overview.forensic_audit.neon_counterfactual;
      [['BOT-05', sorted[0], eq], ['BOT-06', sorted[1] || sorted[0], audit]]
        .forEach(function (row) {
          var bot = botById(row[0]), ev = row[1], stats = row[2];
          bot.updatedAt = Date.now();
          if (ev) {
            bot.asset = fmtPair(ev.symbol);
            bot.gates = gatesFromEval(ev);
            bot.bracket = ev.ticket || null;
            bot.status = ev.approved ? 'APPROVED (paper)' : 'REVIEWING';
            bot.stage = (ev.side ? ev.side + ' · ' : '') +
              'conviction ' + Math.round(ev.conviction_pct || 0) + '%';
            bot.blocker = ev.approved
              ? 'Paper only — fee/evidence gate still governs live'
              : (ev.veto_reason || 'Gate(s) blocking — see inspector');
            bot.next = ev.approved ? 'Paper track; collect evidence rows'
                                   : 'Wait for gates + fee hurdle to clear';
          } else {
            bot.status = 'STANDBY'; bot.stage = 'No live evaluations';
            bot.blocker = 'Scanner returned no evaluations';
            bot.next = 'Wait for scanner cycle';
          }
          if (stats && (stats.neon_final_pnl_usd != null || stats.net_pnl_usd != null)) {
            bot.pnlText = fmtUsd(stats.neon_final_pnl_usd != null
              ? stats.neon_final_pnl_usd : stats.net_pnl_usd);
            bot.winText = stats.win_rate_pct != null ? stats.win_rate_pct + '% WR' : '--';
            bot.evidence = stats.trades_count != null
              ? stats.trades_count + ' trades' : 'sample size n/a';
          }
        });
    }).finally(function () { markFetching(['BOT-05', 'BOT-06'], false); });
  }
  function syncHvn() {
    markFetching(['BOT-07'], true);
    return fetchJson('/api/hvn-absorption/status').then(function (data) {
      var bot = botById('BOT-07');
      if (!data || !data.success || !data.telemetry) throw new Error('HVN payload empty');
      var t = data.telemetry, r = t.readiness || {};
      bot.updatedAt = Date.now();
      bot.asset = fmtPair(t.symbol);
      bot.status = t.enabled ? (t.state || 'ARMED') : 'DISABLED';
      bot.stage = t.in_position ? 'In paper bracket' : 'Scanning absorption';
      bot.gates = [
        { label: 'HVN shelf', state: Number(r.hvn_proximity_pct || 0) >= 60 ? 'pass' : 'block',
          detail: 'proximity ' + Math.round(r.hvn_proximity_pct || 0) + '%' },
        { label: 'DOM wall / anti-spoof',
          state: t.ladder && t.ladder.active_dom_wall && t.ladder.active_dom_wall.is_valid ? 'pass' : 'block',
          detail: (t.ladder && t.ladder.active_dom_wall && t.ladder.active_dom_wall.reason) || 'no valid wall' },
        { label: 'Footprint absorption',
          state: t.last_absorption && t.last_absorption.is_triggered ? 'pass' : 'block',
          detail: (t.last_absorption && t.last_absorption.reason) || 'awaiting delta stall' },
        { label: 'Executor enabled', state: t.enabled ? 'pass' : 'block',
          detail: t.enabled ? 'armed (paper)' : 'disabled' }
      ];
      var broker = data.paper && data.paper.broker;
      if (broker && Number(broker.trades_count || 0) > 0) {
        bot.pnlText = fmtUsd(broker.realized_net_pnl_usd);
        bot.winText = broker.win_rate_pct + '% WR';
        bot.evidence = broker.trades_count + ' paper trades';
      } else {
        bot.pnlText = '--'; bot.winText = '--'; bot.evidence = '0 paper trades';
      }
      var sig = t.ladder && t.ladder.last_signal;
      bot.bracket = sig ? { side: sig.direction, entry_price: sig.entry_price,
        stop_loss: sig.stop_loss, take_profit: sig.take_profit } : null;
      bot.blocker = bot.gates.some(function (g) { return g.state === 'block'; })
        ? 'Gate(s) blocking — see inspector' : 'Paper only — evidence gate governs live';
      bot.next = 'Collect paper evidence; no live orders from this UI';
    }).finally(function () { markFetching(['BOT-07'], false); });
  }
  function syncKronos() {
    markFetching(['BOT-08'], true);
    return fetchJson('/api/kronos-bot/state').then(function (data) {
      var bot = botById('BOT-08');
      if (!data || !data.success || !data.state) throw new Error('KRONOS payload empty');
      var st = data.state, cal = st.calibration || {};
      var watch = Array.isArray(st.watchlist) ? st.watchlist : [];
      var row = watch.find(function (x) { return x.qualified; }) || watch[0] || null;
      var loaded = !!(st.model_status && st.model_status.any_loaded);
      bot.updatedAt = Date.now();
      bot.asset = fmtPair(row ? row.symbol : 'BTCUSDT');
      bot.status = st.bot_state || (loaded ? 'SCANNING' : 'MODEL UNLOADED');
      bot.stage = row
        ? (row.qualified ? 'Qualified ' : 'Reviewing ') + (row.direction || '') +
          ' · P(dir) ' + Math.round((row.p_dir || 0) * 100) + '%'
        : 'No watchlist rows';
      bot.gates = (row && Array.isArray(row.gates) && row.gates.length)
        ? gatesFromEval(row)
        : [{ label: 'Model loaded', state: loaded ? 'pass' : 'block',
             detail: loaded ? 'weights ready' : 'load Kronos weights first' },
           { label: 'Qualified signal', state: row && row.qualified ? 'pass' : 'block',
             detail: row ? 'EV/fees decide — see stage' : 'awaiting scan' }];
      if (Number(cal.trades_count || 0) > 0) {
        bot.pnlText = fmtUsd(cal.net_pnl_usd);
        bot.winText = cal.win_rate_pct + '% WR';
        bot.evidence = cal.trades_count + ' paper trades';
      } else {
        bot.pnlText = '--'; bot.winText = '--';
        bot.evidence = '0 paper rows';
      }
      bot.bracket = row && row.qualified && Number(row.entry_price) > 0
        ? { side: row.direction, entry_price: row.entry_price,
            stop_loss: row.stop_loss, take_profit: row.take_profit } : null;
      bot.blocker = !loaded ? 'Model not loaded'
        : (row && row.qualified ? 'Paper only — fee/evidence gate governs live'
                                : 'No qualified signal after fees/EV');
      bot.next = 'Paper rows first (200+200 evidence), then Ben go/no-go';
    }).finally(function () { markFetching(['BOT-08'], false); });
  }
  function syncAll() {
    if (document.hidden || !stageVisible) return Promise.resolve();
    var jobs = [syncCatalog(), syncNeon(), syncHvn(), syncKronos()];
    return Promise.allSettled(jobs).then(function (results) {
      var failed = results.filter(function (r) { return r.status === 'rejected'; });
      lastSyncAt = Date.now();
      syncError = failed.length
        ? failed.length + ' feed(s) standby' : '';
      renderAll();
    });
  }

  // --- Controls ------------------------------------------------------------
  function setupControls() {
    var canvasEl = $('neuralCanvas');
    if (canvasEl) {
      canvasEl.addEventListener('click', function (ev) {
        var rect = canvasEl.getBoundingClientRect();
        var x = ev.clientX - rect.left, y = ev.clientY - rect.top;
        var hit = botPositions.find(function (p) {
          return Math.hypot(x - p.x, y - p.y) <= 26;
        });
        if (hit) selectBot(hit.bot.id, true);
      });
    }
    var closeBtn = $('btnCloseInspector');
    if (closeBtn) closeBtn.addEventListener('click', function () {
      var insp = $('swarmInspector');
      if (insp) { insp.classList.remove('open'); insp.setAttribute('aria-hidden', 'true'); }
    });
    var pauseBtn = $('btnInspectorPause');
    if (pauseBtn) pauseBtn.addEventListener('click', function () {
      var bot = botById(selectedBotId);
      if (bot) { bot.uiPaused = !bot.uiPaused; renderAll(); }
    });
    var focusBtn = $('btnInspectorFocus');
    if (focusBtn) focusBtn.addEventListener('click', function () { scheduleDraw(); });
    var resetBtn = $('btnResetView');
    if (resetBtn) resetBtn.addEventListener('click', function () {
      selectedAsset = 'BTC'; renderAll();
    });
    // Win-sim is a simulation: keep it reachable but never as "live".
    var winBtn = $('btnSwarmModeWin'), liveBtn = $('btnSwarmModeLive');
    if (winBtn) {
      winBtn.textContent = 'Win Sim (sim)';
      winBtn.title = 'Simulation only — not live performance';
      winBtn.addEventListener('click', function () {
        winBtn.classList.add('active');
        if (liveBtn) liveBtn.classList.remove('active');
        syncError = 'Win Sim is simulation — live telemetry unchanged';
        renderTruth();
      });
    }
    if (liveBtn) liveBtn.addEventListener('click', function () {
      liveBtn.classList.add('active');
      if (winBtn) winBtn.classList.remove('active');
      syncError = '';
      syncAll();
    });
    var collapse = $('btnCollapseSwarm');
    if (collapse) collapse.addEventListener('click', function () {
      var wrap = $('swarmStageWrap');
      if (wrap) wrap.classList.toggle('collapsed');
      resizeCanvas();
    });
    var blueprint = $('btnBlueprint');
    if (blueprint) blueprint.addEventListener('click', function () {
      var m = $('modalBackdrop');
      if (m) m.classList.add('open');
    });
    var closeModal = $('btnCloseModal');
    if (closeModal) closeModal.addEventListener('click', function () {
      var m = $('modalBackdrop');
      if (m) m.classList.remove('open');
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        var m = $('modalBackdrop');
        if (m) m.classList.remove('open');
      }
    });
  }

  // Public bridge (compatible subset; UI-only effects).
  window.BotSwarmBridge = {
    focusBot: function (id) { selectBot(id, true); },
    setBotPaused: function (id, paused) {
      var b = botById(id);
      if (b) { b.uiPaused = !!paused; renderAll(); }
    },
    setFleetSize: function () { /* fixed honest 13 slots */ },
    setTopology: function (topo) {
      if (!topo || !Array.isArray(topo.bots)) return;
      topo.bots.forEach(function (slot) {
        var b = botById(slot.id);
        if (!b) return;
        if (slot.name) b.name = slot.name;
        if (slot.role) b.role = slot.role;
        if (slot.accent) b.accent = slot.accent;
      });
      renderAll();
    },
    syncNeonTelemetry: syncNeon,
    syncHvnTelemetry: syncHvn,
    syncKronosBotTelemetry: syncKronos,
    syncAll: syncAll
  };

  function init() {
    if (!$('swarmDeck')) return;
    adaptDom();
    setupControls();
    resizeCanvas();
    renderAll();
    var wrap = $('swarmStageWrap');
    if (wrap && 'IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        stageVisible = entries[0].isIntersecting;
        if (stageVisible) { scheduleDraw(); syncAll(); }
      }, { threshold: 0.05 }).observe(wrap);
    }
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeCanvas, 120);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) syncAll();
    });
    syncAll();
    setInterval(syncAll, POLL_MS);          // syncAll itself gates on visibility
    setInterval(function () {                // cheap age text refresh
      if (!document.hidden && stageVisible) { renderTruth(); renderDash(); }
    }, 5000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
