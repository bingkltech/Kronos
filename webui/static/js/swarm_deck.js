/* Kronos Neural Swarm — luna_uiux pass 2 + magnetic reflux (UI only,
 * backend math untouched). Ben approved reflux locally 2026-12-26; no push.
 *
 * Ben, 2026-12-25: he likes the constant rotating swarm and thunder, made
 * realistic — thunder strong only when bots have selected a good asset.
 *
 * Rules baked in:
 *  - 13 bot slots. Repo roster names 8; BOT-01..04 are named but NO FEED
 *    (no telemetry binding); BOT-09..13 stay UNBOUND until the catalog
 *    (/api/bots/catalog) or Ben names them. Never invent name/PnL/WR.
 *  - Magnetic reflux replaces straight lines: curved field loops out of
 *    and back into bound bots, asymmetric toward the asset. Revision
 *    2026-12-26 (Ben: revise first): full 3 loops ONLY on the selected
 *    bot; other reviewing/agreement bots max 1 faint short loop, idle
 *    very faint, none NO FEED/UNBOUND — adjacent bound bots 05-08 must
 *    not knot into one bright blob near the asset. Thunder forks/glow
 *    also scale down when several supporters arc at once.
 *  - Ben 2026-12-26: BTC is NOT central, and not focus-one either.
 *    The swarm accommodates 150+ assets simultaneously: a 168-slot asset
 *    constellation (capacity/design slots — real live count is NOT in
 *    telemetry, never claimed) fills the field around the KRONOS core.
 *    Only assets present in real telemetry light up (named); the rest are
 *    dim capacity slots. Bots review subsets (scanner evaluations /
 *    watchlist symbols from existing payloads), reflux connects a bot to
 *    the asset nodes it reviews, agreement clusters form per asset and
 *    thunder belongs to a cluster (same asset+direction, gates/evidence/
 *    freshness/fee caps). Default view = whole universe; a selected
 *    asset/bot is drill-down only.
 *    Feed particles spiral in (speed = freshness), gates tighten/light
 *    in sequence, agreement opens toward asset into thunder, veto breaks
 *    the loop at the shield, stale = dashed amber reverse crawl + age.
 *  - Rotation is the living frame, but speed/direction/radius encode state:
 *    reviewing = fast inner orbit, idle bound = slow, stale = dim reverse
 *    crawl, unbound = dashed outer crawl, UI-paused = parked. One canvas
 *    rAF loop, paused hidden/offscreen, static under prefers-reduced-motion.
 *  - Thunder is a transparent UI confluence score from existing telemetry
 *    only (gates, evidence, freshness, fee gate, bot agreement, real
 *    PnL/WR). It is not backend signal math and not a trade command.
 *    Blocked/stale/unbound/asset-mismatch bots cannot thunder strong.
 *  - No fake performance: PnL / win-rate render only from real telemetry
 *    payloads; otherwise "--". No random beacons/fills; lightning jitter
 *    is deterministic visual texture around a real scored arc.
 *  - Truth on stage, no click needed: PAPER ONLY · NO TRADE YET · rows ·
 *    fee/evidence gate state · telemetry age · thunder meaning.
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
      status: binding ? 'STANDBY' : (name === 'UNBOUND' ? 'UNBOUND' : 'NO FEED'),
      asset: null, direction: null, reviewAssets: [],
      stage: binding ? 'Awaiting first telemetry'
        : (name === 'UNBOUND' ? 'No telemetry binding' : 'Named — no telemetry feed'),
      gates: [], pnlText: '--', winText: '--', evidence: '--',
      pnlValue: null, winValue: null, evidenceCount: null,
      blocker: binding ? 'Awaiting telemetry'
        : (name === 'UNBOUND' ? 'Unbound slot — awaiting catalog/name'
                              : 'Named bot — no telemetry feed bound'),
      next: binding ? 'Wait for first sync'
        : (name === 'UNBOUND' ? 'Ben: name/role or catalog entry'
                              : 'Bind a telemetry feed to light this bot'),
      updatedAt: 0, fetching: false, pulseUntil: 0, uiPaused: false, bracket: null,
      angle: 0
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
  bots.forEach(function (b, i) {
    b.angle = (i / bots.length) * Math.PI * 2 - Math.PI / 2;
  });
  function botById(id) { return bots.find(function (b) { return b.id === id; }); }

  var selectedBotId = 'BOT-08';
  // Focus asset: null = follow swarm (selected bot's reviewed asset, else
  // most-agreed fresh asset). No asset is central/default — BTC included.
  var selectedAsset = null; // null = whole universe (default); set = drill-down
  // 150+ asset capacity: constellation slots drawn simultaneously. Slots
  // are design capacity, NOT a live asset count — telemetry names only
  // the assets bots actually report; unnamed slots stay dim.
  var ASSET_CAPACITY = 168;
  var ASSETS = ['BTC', 'ETH', 'SOL', 'ADA', 'XRP', 'DOGE', 'BNB', 'LINK'];
  var UNIVERSE_LABEL = '150+ asset capacity';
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
  function ageText(ts, nowOverride) {
    if (!ts) return 'never';
    var s = Math.max(0, Math.round(((nowOverride || Date.now()) - ts) / 1000));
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
  function feedClass(bot) {
    if (bot.binding) return 'bound';
    return bot.name === 'UNBOUND' ? 'unbound' : 'nofeed';
  }
  function displayStatus(bot) {
    if (bot.uiPaused) return 'UI-PAUSED';
    var fc = feedClass(bot);
    if (fc === 'nofeed') return 'NO FEED';
    if (fc === 'unbound') return 'UNBOUND';
    return bot.status;
  }
  // --- Rotation + thunder: visual grammar over existing telemetry only ---
  function assetBase(asset) {
    return asset ? String(asset).split('/')[0].toUpperCase() : null;
  }
  function focusAsset(now) {
    // Drill-down asset only; null in universe view (the default).
    return selectedAsset || null;
  }
  function botReviewAssets(bot) {
    var set = {};
    (bot.reviewAssets || []).forEach(function (a) {
      var b = assetBase(a); if (b) set[b] = true;
    });
    var primary = assetBase(bot.asset);
    if (primary) set[primary] = true;
    return Object.keys(set);
  }
  function isFresh(bot, now) {
    return !!(bot.binding && bot.updatedAt && (now - bot.updatedAt) <= STALE_MS);
  }
  function isStale(bot, now) {
    return !!(bot.binding && bot.updatedAt && (now - bot.updatedAt) > STALE_MS);
  }
  function isReviewing(bot) {
    if (!bot.binding || bot.uiPaused) return false;
    if (bot.fetching) return true;
    var s = (bot.status + ' ' + bot.stage).toUpperCase();
    if (/DISABLED|UNLOADED|STANDBY|NO LIVE|NO WATCHLIST|NO TELEMETRY/.test(s)) return false;
    return /REVIEW|APPROV|SCAN|ARMED|QUALIFIED|IN PAPER|ACTIVE|LONG|SHORT/.test(s);
  }
  function rotationFor(bot, now) {
    if (bot.uiPaused) {
      return { state: 'parked', label: 'PARKED', speed: 0, radius: 1.0,
               reason: 'UI-paused by operator' };
    }
    if (!bot.binding) {
      var fc = feedClass(bot);
      return { state: fc, label: fc === 'nofeed' ? 'NO FEED' : 'UNBOUND',
               speed: 0, radius: 1.12,
               reason: fc === 'nofeed'
                 ? 'Named bot, no telemetry feed — hollow, no reflux field'
                 : 'Unbound slot — hollow, no reflux field, not working' };
    }
    if (!bot.updatedAt) {
      return { state: 'standby', label: 'STANDBY', speed: 0.025, radius: 1.02,
               reason: 'Bound but no telemetry yet' };
    }
    if (isStale(bot, now)) {
      return { state: 'stale', label: 'STALE', speed: -0.018, radius: 1.06,
               reason: 'Telemetry stale (' + ageText(bot.updatedAt, now) + ') — dim reverse crawl' };
    }
    if (isReviewing(bot)) {
      return { state: 'reviewing', label: bot.fetching ? 'FETCHING' : 'REVIEWING',
               speed: bot.fetching ? 0.34 : 0.22, radius: 0.84,
               reason: bot.fetching ? 'Real fetch in flight' : 'Fresh telemetry, actively reviewing' };
    }
    return { state: 'idle', label: 'IDLE', speed: 0.055, radius: 0.96,
             reason: 'Fresh telemetry, not actively reviewing' };
  }
  function feeState(bot) {
    var feeGates = bot.gates.filter(function (g) {
      return /fee|friction|spread|ev_net|ev after|edge below|vip0/i
        .test((g.label || '') + ' ' + (g.detail || ''));
    });
    if (feeGates.some(function (g) { return g.state === 'block'; })) return 'blocked';
    if (feeGates.length && feeGates.every(function (g) { return g.state === 'pass'; })) return 'clear';
    return 'unknown';
  }
  function evidencePoints(count) {
    if (count == null || count <= 0) return 0;
    if (count < 10) return 5;
    if (count < 50) return 10;
    if (count < 200) return 15;
    return 20;
  }
  function agreementFor(bot, now) {
    // Fresh bound bots on the same asset with a compatible direction.
    return bots.filter(function (b) {
      if (!isFresh(b, now) || assetBase(b.asset) !== assetBase(bot.asset)) return false;
      if (!bot.direction || !b.direction) return true;
      return String(b.direction).toUpperCase() === String(bot.direction).toUpperCase();
    }).length;
  }
  function thunderTier(score) {
    if (score >= 80) return 'STRONG';
    if (score >= 65) return 'MEDIUM';
    if (score >= 45) return 'LIGHT';
    if (score >= 25) return 'FAINT SPARK';
    return 'NONE';
  }
  function thunderFor(bot, now) {
    var gc = gateCounts(bot);
    var fee = feeState(bot);
    var agree = bot.asset ? agreementFor(bot, now) : 0;
    var parts = {
      gates: gc.total ? Math.round(35 * gc.pass / gc.total) : 0,
      evidence: evidencePoints(bot.evidenceCount),
      freshness: isFresh(bot, now) ? 15 : 0,
      fee: fee === 'clear' ? 15 : (fee === 'unknown' ? 5 : 0),
      agreement: agree >= 3 ? 10 : (agree === 2 ? 7 : (agree === 1 ? 3 : 0)),
      performance: 0
    };
    if (bot.pnlValue != null && bot.winValue != null) {
      if (bot.pnlValue > 0 && bot.winValue >= 55) parts.performance = 5;
      else if (bot.pnlValue > 0 || bot.winValue >= 50) parts.performance = 3;
    }
    var raw = parts.gates + parts.evidence + parts.freshness + parts.fee +
      parts.agreement + parts.performance;
    var score = raw;
    var caps = [];
    function cap(limit, why) {
      if (score > limit) { score = limit; caps.push(why + ' (cap ' + limit + ')'); }
    }
    if (!bot.binding) cap(0, feedClass(bot) === 'nofeed' ? 'no feed' : 'unbound');
    else if (!bot.asset) cap(15, 'no asset reported');
    else if (!bot.updatedAt) cap(15, 'no telemetry yet');
    else if (isStale(bot, now)) cap(15, 'stale telemetry');
    // Thunder is per-asset cluster: a bot scores on its own reviewed
    // asset, whatever the drill-down selection is. No focus cap.
    if (bot.binding && bot.asset && isFresh(bot, now)) {
      if (!gc.total) cap(34, 'gate telemetry unknown');
      if (gc.total && gc.total < 3) cap(79, 'fewer than 3 gates reported');
      if (gc.block > 0) cap(44, gc.block + ' gate(s) blocking — faint spark at most');
      if (fee === 'blocked') cap(39, 'fee hurdle blocked');
      if (fee === 'unknown') cap(64, 'fee hurdle not proven clear');
      if (bot.evidenceCount == null || bot.evidenceCount <= 0) cap(59, 'no evidence rows');
      else if (bot.evidenceCount < 10) cap(64, 'evidence under 10 rows');
      else if (bot.evidenceCount < 50) cap(79, 'evidence under 50 rows');
      if (agree < 2) cap(79, 'only one bot agrees on this asset');
    }
    if (bot.uiPaused) cap(0, 'UI-paused');
    score = Math.max(0, Math.min(100, Math.round(score)));
    return {
      score: score, raw: raw, tier: thunderTier(score), parts: parts,
      caps: caps, fee: fee, agreement: agree,
      breakdown: 'gates ' + parts.gates + '/35 · evidence ' + parts.evidence +
        '/20 · freshness ' + parts.freshness + '/15 · fee ' + parts.fee +
        '/15 (' + fee + ') · agreement ' + parts.agreement + '/10 (' + agree +
        ' bot(s)) · real PnL/WR ' + parts.performance + '/5' +
        (caps.length ? ' — capped: ' + caps.join('; ') : '')
    };
  }
  function assetClusters(now) {
    // Agreement clusters: fresh bound bots grouped by primary asset +
    // direction. Cluster thunder = strongest member + supporter bonus,
    // same caps as before; STRONG needs a STRONG member.
    var groups = {};
    bots.forEach(function (b) {
      var a = assetBase(b.asset);
      if (!a || !isFresh(b, now)) return;
      var dir = b.direction ? String(b.direction).toUpperCase() : '—';
      var key = a + '|' + dir;
      (groups[key] = groups[key] || { asset: a, direction: dir, bots: [] }).bots.push(b);
    });
    return Object.keys(groups).map(function (key) {
      var g = groups[key];
      var scored = g.bots.map(function (b) { return { bot: b, th: thunderFor(b, now) }; });
      var strongest = scored.reduce(function (m, x) { return Math.max(m, x.th.score); }, 0);
      var supporters = scored.filter(function (x) { return x.th.score >= 45; }).length;
      var score = strongest + Math.min(10, Math.max(0, supporters - 1) * 5);
      if (score >= 80 && !scored.some(function (x) { return x.th.tier === 'STRONG'; })) score = 79;
      score = Math.max(0, Math.min(100, score));
      return { asset: g.asset, direction: g.direction, bots: g.bots.map(function (b) { return b.id; }),
               agree: g.bots.length, supporters: supporters,
               score: score, tier: thunderTier(score) };
    }).sort(function (a, b) { return b.score - a.score || b.agree - a.agree; });
  }
  function assetField(now) {
    // 150+ slot constellation state. Named/lit only from real telemetry:
    // reviewing = in a bot's review subset; cluster = primary-asset
    // agreement; veto = primary gates blocking; stale = stale bot asset.
    // Remaining slots are dim capacity — not claimed live assets.
    var clusters = assetClusters(now);
    var byAsset = {};
    clusters.forEach(function (c) {
      if (!byAsset[c.asset] || c.score > byAsset[c.asset].score) byAsset[c.asset] = c;
    });
    var reviewing = {}, veto = {}, staleA = {};
    bots.forEach(function (b) {
      if (!b.binding) return;
      botReviewAssets(b).forEach(function (a) { reviewing[a] = true; });
      var primary = assetBase(b.asset);
      if (primary && gateCounts(b).block > 0 && isFresh(b, now)) veto[primary] = true;
      if (primary && isStale(b, now)) staleA[primary] = true;
    });
    var lit = {};
    Object.keys(reviewing).forEach(function (a) { lit[a] = true; });
    var counts = {
      capacity: ASSET_CAPACITY,
      named: Object.keys(lit).length,
      reviewing: Object.keys(reviewing).length,
      clusters: clusters.length,
      agree: clusters.filter(function (c) { return c.agree >= 2; }).length,
      veto: Object.keys(veto).length,
      stale: Object.keys(staleA).length,
      dim: Math.max(0, ASSET_CAPACITY - Object.keys(lit).length)
    };
    return { capacity: ASSET_CAPACITY, clusters: clusters, byAsset: byAsset,
             reviewing: reviewing, veto: veto, stale: staleA, counts: counts,
             mode: selectedAsset ? 'drilldown' : 'universe',
             note: 'capacity slots; live asset count not in telemetry' };
  }
  function assetThunder(now) {
    // Universe headline = strongest cluster (or drill-down asset cluster).
    var field = assetField(now);
    var pool = selectedAsset
      ? field.clusters.filter(function (c) { return c.asset === selectedAsset; })
      : field.clusters;
    var top = pool[0] || null;
    var dirs = {};
    field.clusters.forEach(function (c) { dirs[c.asset + c.direction] = true; });
    return {
      score: top ? top.score : 0, tier: top ? top.tier : 'NONE',
      focusAsset: selectedAsset, topAsset: top ? top.asset : null,
      agree: top ? top.agree : 0,
      disagree: Math.max(0, field.clusters.length - (top ? 1 : 0)),
      splitDirection: field.clusters.some(function (c, i, arr) {
        return arr.some(function (d) { return d.asset === c.asset && d.direction !== c.direction; });
      }),
      clusters: field.clusters, field: field,
      scored: bots.map(function (b) { return { bot: b, th: thunderFor(b, now) }; })
    };
  }
  // --- Workers: the inside of each bot, from existing fields only -------
  // VETO = shield/octagon, GATE = diamond checkpoint, HELPER = circle.
  // Unknown stays ?/hollow; unbound bots show hollow slots, never activity.
  function workersFor(bot, now) {
    if (!bot.binding) {
      var tag = feedClass(bot) === 'nofeed' ? 'NO FEED' : 'UNBOUND';
      var hollow = [
        { type: 'veto', name: 'VETO', state: 'unknown', detail: tag + ' — no veto telemetry' },
        { type: 'gate', name: 'GATES', state: 'unknown', detail: tag + ' — no gate telemetry' },
        { type: 'helper', name: 'DATA/FEED', state: 'unknown', detail: tag + ' — no feed' },
        { type: 'helper', name: 'EVIDENCE', state: 'unknown', detail: tag + ' — no evidence' },
        { type: 'helper', name: 'FEE', state: 'unknown', detail: tag + ' — fee unknown' },
        { type: 'helper', name: 'FRESHNESS', state: 'unknown', detail: tag + ' — never updated' }
      ];
      return { list: hollow, veto: hollow[0], gates: 0, helpers: 4, blocking: 0,
               summary: 'hollow ' + tag + ' worker slots — no internal activity' };
    }
    var gc = gateCounts(bot);
    var fee = feeState(bot);
    var fresh = isFresh(bot, now), stale = isStale(bot, now);
    var vetoState = !bot.gates.length ? 'unknown' : (gc.block > 0 ? 'block' : 'pass');
    var veto = { type: 'veto', name: 'VETO', state: vetoState,
      detail: vetoState === 'block' ? bot.blocker
        : (vetoState === 'pass' ? 'No gate veto — thunder may pass'
                                : 'No gate telemetry — veto unknown') };
    var list = [veto];
    bot.gates.forEach(function (g) {
      list.push({ type: 'gate', name: g.label, state: g.state,
                  detail: g.detail || (g.state === 'pass' ? 'PASS' : 'BLOCK') });
    });
    if (!bot.gates.length) {
      list.push({ type: 'gate', name: 'GATES', state: 'unknown',
                  detail: 'No gate telemetry reported' });
    }
    var agree = bot.asset ? agreementFor(bot, now) : 0;
    list.push(
      { type: 'helper', name: 'DATA/FEED',
        state: bot.fetching ? 'active' : (fresh ? 'active' : (stale ? 'stale' : 'idle')),
        detail: bot.fetching ? 'Fetch in flight'
          : (bot.updatedAt ? 'Last telemetry ' + ageText(bot.updatedAt, now)
                           : 'Awaiting first telemetry') },
      { type: 'helper', name: 'EVIDENCE',
        state: bot.evidenceCount == null ? 'unknown'
          : (bot.evidenceCount > 0 ? 'active' : 'idle'),
        detail: bot.evidenceCount == null ? 'Sample size not reported'
          : bot.evidenceCount + ' evidence row(s)' },
      { type: 'helper', name: 'FEE',
        state: fee === 'clear' ? 'pass' : (fee === 'blocked' ? 'block' : 'unknown'),
        detail: fee === 'clear' ? 'Fee hurdle clear'
          : (fee === 'blocked' ? 'Fee hurdle blocks thunder' : 'Fee hurdle not proven') },
      { type: 'helper', name: 'FRESHNESS',
        state: fresh ? 'active' : (stale ? 'stale' : 'idle'),
        detail: bot.updatedAt ? 'Updated ' + ageText(bot.updatedAt, now) : 'Never updated' },
      { type: 'helper', name: 'AGREEMENT',
        state: agree >= 2 ? 'active' : (agree === 1 ? 'idle' : 'unknown'),
        detail: agree + ' fresh bot(s) agree on ' + (assetBase(bot.asset) || 'no asset') },
      { type: 'helper', name: 'PAPER BRACKET',
        state: bot.bracket ? 'active' : 'idle',
        detail: bot.bracket ? 'Paper bracket present — no live order from UI'
                            : 'No paper bracket' }
    );
    var blocking = list.filter(function (w) { return w.state === 'block'; }).length;
    return {
      list: list, veto: veto, gates: bot.gates.length, helpers: 6,
      blocking: blocking,
      summary: '1 veto · ' + bot.gates.length + ' gate worker(s) · 6 helpers · ' +
        blocking + ' blocking'
    };
  }
  // --- Magnetic reflux: field state from existing telemetry only -------
  // Revision: loops 3 full ONLY selected; 1 faint short loop for other
  // reviewing/agreement/veto/stale bound bots; idle 1 very faint; 0 none.
  // reachScale + fan (per-bot axis spread) keep loop ownership readable
  // when bound bots 05-08 sit adjacent. direction: in=feed, out=agreement,
  // reverse=stale, repel=veto. tighten = gate pass fraction; open = reach.
  function refluxFor(bot, now, th) {
    th = th || thunderFor(bot, now);
    var botNum = parseInt(String(bot.id).replace('BOT-', ''), 10) || 0;
    var base = { mode: 'none', label: 'NO FIELD', loops: 0, alpha: 0,
                 speed: 0, direction: 'none', tighten: 0, open: 0,
                 dashed: false, gateLit: 0, reachScale: 0,
                 fan: ((botNum % 4) - 1.5) * 0.07,
                 targetAsset: assetBase(bot.asset),
                 targetAssets: botReviewAssets(bot),
                 ageLabel: ageText(bot.updatedAt, now), reason: '' };
    if (bot.uiPaused) { base.label = 'PARKED'; base.reason = 'UI-paused — field parked'; return base; }
    if (!bot.binding) {
      base.label = feedClass(bot) === 'nofeed' ? 'NO FEED' : 'UNBOUND';
      base.reason = base.label + ' — hollow bot/workers, no reflux field, no fake motion';
      return base;
    }
    if (!bot.updatedAt) {
      base.label = 'AWAITING FEED';
      base.reason = 'Bound but no telemetry yet — no field claimed';
      return base;
    }
    var gc = gateCounts(bot);
    var selected = bot.id === selectedBotId;
    var reviewing = isReviewing(bot);
    base.gateLit = gc.pass;
    base.tighten = gc.total ? gc.pass / gc.total : 0;
    if (isStale(bot, now)) {
      base.mode = 'stale'; base.label = 'STALE FIELD';
      base.loops = selected ? 3 : 1; base.alpha = selected ? 0.6 : 0.4;
      base.reachScale = selected ? 0.85 : 0.55;
      base.speed = -0.22; base.direction = 'reverse'; base.dashed = true;
      base.reason = 'Stale ' + base.ageLabel + ' — dashed amber field, slow reverse crawl';
      return base;
    }
    if (gc.block > 0) {
      base.mode = 'veto'; base.label = 'VETO BREAK';
      base.loops = selected ? 3 : 1; base.alpha = selected ? 0.9 : 0.55;
      base.reachScale = selected ? 0.9 : 0.68;
      base.speed = 0.6; base.direction = 'repel';
      base.reason = gc.block + ' gate(s) blocking — loop breaks at veto shield, particles repelled';
      return base;
    }
    if (bot.asset && th.score >= 45) {
      base.mode = 'agreement'; base.label = 'AGREEMENT OUT';
      base.loops = selected ? 3 : 1;
      base.alpha = selected ? (th.tier === 'STRONG' ? 0.95 : 0.8) : 0.38;
      base.reachScale = selected ? 1 : 0.6;
      base.speed = 0.7 + th.score / 125; base.direction = 'out';
      base.open = Math.min(1, th.score / 100);
      base.reason = (selected ? 'Full loops open toward its asset ' :
        'One faint supporter loop toward its asset ') +
        (assetBase(bot.asset) || '—') + ' cluster in the 150+ asset field; thunder ' +
        th.tier + ' ' + th.score + '/100 (same-asset cluster agreement)';
      return base;
    }
    if (reviewing || bot.fetching) {
      var ageFrac = Math.min(1, (now - bot.updatedAt) / STALE_MS);
      base.mode = gc.total ? 'gates' : 'feed';
      base.label = gc.total ? 'GATES CHECKING' : 'FEED IN';
      base.loops = selected ? 3 : 1; base.alpha = selected ? 0.85 : 0.42;
      base.reachScale = selected ? 1 : 0.62;
      base.speed = bot.fetching ? 1.4 : 0.45 + (1 - ageFrac) * 0.55;
      base.direction = 'in';
      base.reason = bot.fetching ? 'Fetch in flight — feed spirals in fast'
        : 'Feed spirals in, speed = freshness; loop tightens as gates pass (' +
          gc.pass + '/' + gc.total + ')';
      return base;
    }
    base.mode = 'idle'; base.label = 'IDLE FIELD';
    base.loops = selected ? 3 : 1; base.alpha = selected ? 0.55 : 0.14;
    base.reachScale = selected ? 0.8 : 0.42;
    base.speed = 0.25; base.direction = 'in';
    base.reason = selected ? 'Selected, fresh telemetry — full idle field'
      : 'Fresh telemetry, not reviewing — one very faint small loop';
    return base;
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
      rail.setAttribute('aria-label', 'Asset universe — 150 plus asset capacity, whole universe default');
      rail.innerHTML = '<span class="swarm-rail-label" id="swarmUniverseCounts">Asset universe · 150+ capacity:</span>' +
        '<input type="search" class="swarm-asset-search" id="swarmAssetSearch" ' +
        'placeholder="Search / drill down…" aria-label="Search asset universe">' +
        '<button type="button" class="swarm-asset-btn" data-asset="">Universe (all)</button>' +
        '<span class="swarm-cluster-chips" id="swarmClusterChips"></span>' +
        ASSETS.map(function (a) {
          return '<button type="button" class="swarm-asset-btn" data-asset="' + a + '">' + a + '</button>';
        }).join('') +
        '<span class="swarm-asset-more" title="Real universe count is not in telemetry">' +
        UNIVERSE_LABEL + ' in universe</span>';
      stageWrap.appendChild(rail);
      rail.addEventListener('click', function (ev) {
        var btn = ev.target.closest('[data-asset]');
        if (!btn) return;
        selectedAsset = btn.getAttribute('data-asset') || null; // null = universe
        renderAll();
      });
      rail.addEventListener('input', function (ev) {
        if (!ev.target.classList.contains('swarm-asset-search')) return;
        var q = ev.target.value.trim().toUpperCase();
        rail.querySelectorAll('[data-asset]').forEach(function (btn) {
          var a = btn.getAttribute('data-asset');
          btn.style.display = (!q || !a || a.indexOf(q) === 0) ? '' : 'none';
        });
      });
    }
    var hint = stageWrap.querySelector('.swarm-canvas-hint');
    if (hint) {
      hint.textContent = 'Centre = KRONOS core · constellation = 150+ asset capacity (dim = unnamed slot) · lit = telemetry asset · clusters thunder · rotation = state';
      hint.removeAttribute('aria-hidden');
    }
    if (!$('swarmThunderLegend')) {
      var legend = document.createElement('div');
      legend.id = 'swarmThunderLegend';
      legend.className = 'swarm-thunder-legend';
      legend.setAttribute('role', 'status');
      stageWrap.appendChild(legend);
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
    var at = assetThunder(Date.now());
    return '<span class="truth-chip truth-paper">PAPER ONLY</span>' +
      '<span class="truth-chip truth-verdict">NO TRADE YET</span>' +
      '<span class="truth-item">Evidence rows: <strong>' +
        (rows.length ? esc(rows.join(' · ')) : '0 proven') + '</strong></span>' +
      '<span class="truth-item">Fee/evidence gates: <strong>' +
        (anyApproved ? 'one bot clear — still paper' : 'BLOCKING') + '</strong></span>' +
      '<span class="truth-item">Telemetry: <strong>' + fresh + '/' + bound.length +
        ' bound bots fresh</strong> · last sync ' + ageText(lastSyncAt) +
        (syncError ? ' · <span class="truth-err">' + esc(syncError) + '</span>' : '') + '</span>' +
      '<span class="truth-item">Universe <strong>' + at.field.counts.capacity +
        ' asset slots</strong> (capacity, live count not in telemetry) · ' +
        at.field.counts.named + ' named in telemetry · ' +
        at.field.counts.reviewing + ' reviewing · ' + at.field.counts.clusters +
        ' cluster(s) · ' + at.field.counts.veto + ' veto · ' +
        at.field.counts.stale + ' stale · top cluster <strong>' +
        esc(at.topAsset || 'none yet') + ' ' + at.tier + ' ' + at.score +
        '/100</strong>' + (at.focusAsset ? ' · drill-down ' + esc(at.focusAsset) : ' · whole universe') +
        ' — UI confluence, not a trade command</span>';
  }

  // --- Rendering (text-only DOM updates; canvas on demand) ---------------
  function statusClass(bot) {
    if (!bot.binding) return feedClass(bot);
    if (bot.fetching) return 'fetching';
    if (!bot.updatedAt) return 'standby';
    if (Date.now() - bot.updatedAt > STALE_MS) return 'stale';
    return isReviewing(bot) ? 'reviewing' : 'live';
  }
  function renderThunderLegend() {
    var el = $('swarmThunderLegend');
    if (!el) return;
    var at = assetThunder(Date.now());
    var c = at.field.counts;
    var top = at.clusters.slice(0, 3).map(function (x) {
      return x.asset + ' ' + x.direction + ' ⚡' + x.score + ' (' + x.agree + ' bot)';
    }).join(' · ');
    el.innerHTML = '<strong>Universe: ' + c.capacity + ' asset slots</strong> · ' +
      c.named + ' named · ' + c.reviewing + ' reviewing · ' + c.clusters +
      ' cluster(s) · ' + c.veto + ' veto · ' + c.stale + ' stale · ' + c.dim + ' dim capacity' +
      '<span>Top clusters: ' + esc(top || 'none yet') + '. Thunder belongs to a ' +
      'same-asset cluster: gates + evidence + freshness + fee clear + agreement. ' +
      'Strong needs all gates pass, fee clear, 50+ evidence, 2+ bots agreeing. Not a trade command.</span>' +
      '<span>Dim dots are unnamed capacity slots (150+ design capacity, live count ' +
      'not in telemetry). Lit dots are real telemetry assets; bots scan subsets, ' +
      'reflux connects bot to its reviewed asset nodes.</span>' +
      '<span>Workers: ⛨ veto · ◆ gate · ● helper. Magnetic reflux: full loops ' +
      'selected bot/cluster only, faint others · feed in · gates tighten · ' +
      'agreement out · veto breaks · stale amber reverse · NO FEED/UNBOUND no field. ' +
      (at.focusAsset ? 'Drill-down: ' + esc(at.focusAsset) + ' (Universe button resets).'
                     : 'Whole-universe view; pick an asset only to drill down.') + '</span>';
    var counts = $('swarmUniverseCounts');
    if (counts) counts.textContent = 'Universe ' + c.capacity + ' slots · ' + c.named +
      ' named · ' + c.clusters + ' clusters · ' + c.veto + ' veto:';
    var chips = $('swarmClusterChips');
    if (chips) chips.innerHTML = at.clusters.slice(0, 4).map(function (x) {
      return '<button type="button" class="swarm-asset-btn swarm-cluster-btn" data-asset="' +
        esc(x.asset) + '">' + esc(x.asset) + ' ⚡' + x.score + '</button>';
    }).join('');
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
      var on = (btn.getAttribute('data-asset') || null) === selectedAsset;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  function botCardHtml(bot) {
    var now = Date.now();
    var th = thunderFor(bot, now);
    var rot = rotationFor(bot, now);
    var wk = workersFor(bot, now);
    var fx = refluxFor(bot, now, th);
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
       '<span class="bot-card-status">' + esc(displayStatus(bot)) + '</span></span>' +
      '<span class="bot-card-row"><span>Assets/stage</span><strong>' +
        esc(botReviewAssets(bot).slice(0, 6).join('·') +
          (botReviewAssets(bot).length > 6 ? ' +' + (botReviewAssets(bot).length - 6) : '')) +
        (bot.asset ? ' · ' : '') + esc(bot.stage) + '</strong></span>' +
      '<span class="bot-card-row"><span>Gates</span><strong>' + gates + '</strong></span>' +
      '<span class="bot-card-row"><span>PnL / WR</span><strong>' +
        esc(bot.pnlText) + ' / ' + esc(bot.winText) + '</strong></span>' +
      '<span class="bot-card-row"><span>Evidence</span><strong>' + esc(bot.evidence) + '</strong></span>' +
      '<span class="bot-card-row bot-card-thunder thunder-' +
        th.tier.toLowerCase().replace(' ', '-') + '"><span>Thunder</span><strong>' +
        th.tier + ' ' + th.score + '/100</strong></span>' +
      '<span class="bot-card-row"><span>Workers</span><strong>' +
        esc(wk.summary) + '</strong></span>' +
      '<span class="bot-card-row"><span>Reflux</span><strong>' +
        fx.label + ' — ' + esc(fx.reason) + '</strong></span>' +
      '<span class="bot-card-row"><span>Rotation</span><strong>' +
        rot.label + ' — ' + esc(rot.reason) + '</strong></span>' +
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
        var th = thunderFor(b, Date.now());
        return '<button type="button" class="roster-chip status-' + statusClass(b) +
          (b.id === selectedBotId ? ' selected' : '') + '" data-roster-bot="' + b.id + '">' +
          b.id.replace('BOT-', '') + ' ' + esc(b.name) + ' · ' +
          (b.gates.length ? gc.pass + '/' + gc.total + ' gates' : displayStatus(b)) +
          ' · thunder ' + th.score + ' · ' + ageText(b.updatedAt) + '</button>';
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
    set('inspectorRole', bot.role + ' · ' + displayStatus(bot) + ' · updated ' + ageText(bot.updatedAt));
    set('inspectorPair', bot.asset || '--');
    set('inspectorPnl', bot.pnlText);
    set('inspectorWinRate', bot.winText);
    var gc = gateCounts(bot);
    var now = Date.now();
    var th = thunderFor(bot, now);
    var at = assetThunder(now);
    var rot = rotationFor(bot, now);
    var wk = workersFor(bot, now);
    var fx = refluxFor(bot, now, th);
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
        '<div><span>Review subset</span><strong>' +
          esc(botReviewAssets(bot).join(' · ') || 'none reported') +
          ' (primary ' + esc(bot.asset || '—') + ', in 150+ universe)</strong></div>' +
        '<div><span>Thunder contribution</span><strong>' +
          th.tier + ' ' + th.score + '/100 on its ' +
          esc(assetBase(bot.asset) || '—') + ' cluster</strong></div>' +
        '<div class="inspector-thunder-breakdown"><span>Thunder breakdown</span><strong>' +
          esc(th.breakdown) + '</strong></div>' +
        '<div><span>Universe clusters</span><strong>' +
          at.field.counts.clusters + ' cluster(s) · top ' +
          esc(at.topAsset || 'none') + ' ⚡' + at.score + ' · ' +
          at.field.counts.named + '/' + at.field.counts.capacity + ' slots named' +
          (at.splitDirection ? ' · split direction somewhere' : '') +
          '</strong></div>' +
        '<div><span>Rotation</span><strong>' +
          rot.label + ' — ' + esc(rot.reason) + '</strong></div>' +
        '<div class="inspector-reflux"><span>Magnetic reflux</span><strong>' +
          fx.label + ' — ' + esc(fx.reason) + '</strong></div>' +
        '<div><span>Blocker / fee hurdle</span><strong>' + esc(bot.blocker) + '</strong></div>' +
        '<div><span>Next action</span><strong>' + esc(bot.next) + '</strong></div>' +
        '<div class="inspector-workers"><span>Inside this bot — workers</span>' +
        wk.list.map(function (w) {
          var glyph = w.type === 'veto' ? '⛨' : (w.type === 'gate' ? '◆' : '●');
          return '<div class="worker-row worker-' + w.type + ' worker-state-' + w.state + '">' +
            '<span class="worker-glyph">' + glyph + '</span>' +
            '<span class="worker-name">' + esc(w.name) + '</span>' +
            '<span class="worker-state">' +
              (w.state === 'pass' ? 'PASS' : w.state === 'block' ? 'BLOCK' :
               w.state === 'active' ? 'ACTIVE' : w.state === 'stale' ? 'STALE' :
               w.state === 'idle' ? 'IDLE' : '?') + '</span>' +
            '<span class="worker-detail">' + esc(w.detail) + '</span></div>';
        }).join('') + '</div>' +
        '<div class="inspector-thunder-note"><span>Meaning</span><strong>' +
          'Thunder/reflux = gates/evidence/freshness/agreement, not a trade command. ' +
          'PAPER ONLY · NO TRADE YET.</strong></div></div>';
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
    renderTruth(); renderThunderLegend(); renderRail();
    renderDash(); renderInspector(); scheduleDraw();
  }

  // --- Canvas: constant rotation, state-encoded; thunder from score ----
  var canvas = null, ctx = null, botPositions = [], lastFrameAt = 0;
  function resizeCanvas() {
    canvas = $('neuralCanvas');
    if (!canvas) return;
    var wrap = $('swarmStageWrap');
    var w = wrap ? wrap.clientWidth : 800;
    var h = 430;
    var dpr = Math.min(window.devicePixelRatio || 1, 1.75); // cap DPR for speed
    canvas.width = w * dpr; canvas.height = h * dpr;
    canvas.style.width = w + 'px'; canvas.style.height = h + 'px';
    ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    scheduleDraw();
  }
  function scheduleDraw() {
    if (rafId != null) return;
    if (document.hidden || !stageVisible) return; // pause hidden/offscreen
    rafId = requestAnimationFrame(function () {
      rafId = null;
      if (document.hidden || !stageVisible) { lastFrameAt = 0; return; }
      draw();
      // Constant living rotation while visible; reduced-motion draws once.
      if (!reducedMotion) scheduleDraw();
    });
  }
  function seededUnit(seed) {
    var h = 2166136261;
    for (var i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return ((h >>> 0) % 10000) / 10000;
  }
  function drawThunderArc(x1, y1, x2, y2, bot, th, now, supporters) {
    // Deterministic jitter: visual texture only, seeded by bot/asset/score
    // bucket and a coarse time bucket. It encodes no data.
    var tier = th.tier;
    var selected = bot.id === selectedBotId;
    var crowded = (supporters || 1) > 1;
    var segments = tier === 'STRONG' ? 11 : (tier === 'MEDIUM' ? 9 : 7);
    var amp = tier === 'STRONG' ? (selected ? 12 : 8)
      : (tier === 'MEDIUM' ? 8 : 6);
    var bucket = reducedMotion ? 0 : Math.floor(now / 130);
    var dx = x2 - x1, dy = y2 - y1;
    var len = Math.hypot(dx, dy) || 1;
    var nx = -dy / len, ny = dx / len;
    var pts = [];
    for (var i = 0; i <= segments; i++) {
      var t = i / segments;
      var taper = Math.sin(t * Math.PI);
      var jitter = (seededUnit(bot.id + (assetBase(bot.asset) || '') + th.score + ':' + i + ':' + bucket) - 0.5) * 2;
      pts.push({ x: x1 + dx * t + nx * jitter * amp * taper,
                 y: y1 + dy * t + ny * jitter * amp * taper });
    }
    function strokePath(points, style, width) {
      ctx.beginPath();
      ctx.moveTo(points[0].x, points[0].y);
      for (var j = 1; j < points.length; j++) ctx.lineTo(points[j].x, points[j].y);
      ctx.strokeStyle = style; ctx.lineWidth = width; ctx.stroke();
    }
    var glow = tier === 'STRONG'
        ? (selected ? 'rgba(125,211,252,0.34)' : 'rgba(125,211,252,0.20)')
      : (tier === 'MEDIUM' ? 'rgba(56,189,248,0.24)' : 'rgba(56,189,248,0.16)');
    // Crowded supporters: selected arc stays readable, others step back
    // so four arcs do not fuse into one knot at the asset.
    strokePath(pts, glow, tier === 'STRONG'
      ? (selected ? 8.5 : (crowded ? 4.5 : 6)) : 3.5);
    strokePath(pts, tier === 'STRONG' ? '#e0f2fe' : bot.accent,
               tier === 'STRONG' ? (selected ? 3.2 : 2)
                 : (tier === 'MEDIUM' ? 1.8 : 1.3));
    // Thunder visibly passes through gate checkpoints: one green diamond
    // per real PASS gate along the arc (strong implies zero blocking).
    bot.gates.forEach(function (g, gi) {
      if (g.state !== 'pass') return;
      var t = (gi + 1) / (bot.gates.length + 1);
      var pt = pts[Math.min(pts.length - 1, Math.round(t * segments))];
      drawWorkerShape(pt.x, pt.y, { type: 'gate', state: 'pass' }, selected ? 4.2 : 3);
    });
    if (tier === 'MEDIUM' || tier === 'STRONG') {
      // Branch forks scale with tier; seeded, purely visual.
      var forks = tier === 'STRONG'
        ? (selected ? 2 : (crowded ? 1 : 2)) : (crowded ? 0 : 1);
      for (var f = 0; f < forks; f++) {
        var idx = 3 + f * 3;
        var base = pts[Math.min(idx, pts.length - 2)];
        var dir = seededUnit(bot.id + 'fork' + f + bucket) > 0.5 ? 1 : -1;
        var fl = (tier === 'STRONG' ? (selected ? 30 : 20) : 20) * (1 - f * 0.18);
        strokePath([
          base,
          { x: base.x + dx / len * fl * 0.55 + nx * dir * fl * 0.45,
            y: base.y + dy / len * fl * 0.55 + ny * dir * fl * 0.45 },
          { x: base.x + dx / len * fl + nx * dir * fl * 0.25,
            y: base.y + dy / len * fl + ny * dir * fl * 0.25 }
        ] , selected ? 'rgba(186,230,253,0.8)' : 'rgba(186,230,253,0.5)', tier === 'STRONG' ? 1.5 : 1.1);
      }
    }
  }
  function workerColor(state) {
    return state === 'pass' || state === 'active' ? '#34d399'
      : state === 'block' ? '#f87171'
      : state === 'stale' ? '#f59e0b'
      : state === 'idle' ? '#94a3b8' : '#64748b';
  }
  function drawWorkerShape(x, y, worker, size) {
    var color = workerColor(worker.state);
    ctx.save();
    if (worker.type === 'veto') {
      // Octagon shield.
      ctx.beginPath();
      for (var i = 0; i < 8; i++) {
        var a = i / 8 * Math.PI * 2 + Math.PI / 8;
        var px = x + Math.cos(a) * size, py = y + Math.sin(a) * size;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = worker.state === 'block' ? 'rgba(248,113,113,0.85)'
        : (worker.state === 'pass' ? 'rgba(52,211,153,0.25)' : 'rgba(100,116,139,0.15)');
      ctx.fill(); ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.stroke();
      if (worker.state === 'block') {
        ctx.beginPath();
        ctx.moveTo(x - size * 0.45, y - size * 0.45);
        ctx.lineTo(x + size * 0.45, y + size * 0.45);
        ctx.moveTo(x + size * 0.45, y - size * 0.45);
        ctx.lineTo(x - size * 0.45, y + size * 0.45);
        ctx.strokeStyle = '#fff1f2'; ctx.lineWidth = 1.4; ctx.stroke();
      }
    } else if (worker.type === 'gate') {
      // Diamond checkpoint.
      ctx.beginPath();
      ctx.moveTo(x, y - size); ctx.lineTo(x + size, y);
      ctx.lineTo(x, y + size); ctx.lineTo(x - size, y);
      ctx.closePath();
      if (worker.state === 'unknown') {
        ctx.strokeStyle = color; ctx.lineWidth = 1.2; ctx.stroke();
      } else {
        ctx.fillStyle = color; ctx.fill();
      }
    } else {
      // Helper circle; hollow when unknown.
      ctx.beginPath();
      ctx.arc(x, y, size * 0.72, 0, Math.PI * 2);
      if (worker.state === 'unknown') {
        ctx.strokeStyle = color; ctx.lineWidth = 1.1; ctx.stroke();
      } else {
        ctx.fillStyle = color; ctx.fill();
      }
    }
    ctx.restore();
  }
  function drawWorkers(p, now) {
    var bot = p.bot, wk = p.wk;
    var selected = bot.id === selectedBotId;
    var gc = gateCounts(bot);
    var botR = 13 + (gc.total ? (gc.pass / gc.total) * 6 : 0);
    var ring = botR + (selected ? 17 : 10);
    wk.list.forEach(function (worker, i) {
      var speed = reducedMotion ? 0
        : worker.state === 'block' ? 0
        : worker.state === 'active' || worker.state === 'pass'
          ? (bot.fetching ? 1.7 : 0.85)
        : worker.state === 'stale' ? -0.12
        : worker.state === 'idle' ? 0.16 : 0.03;
      var phase = (i / wk.list.length) * Math.PI * 2 +
        (reducedMotion ? 0 : (now / 1000) * speed);
      var x = p.x + Math.cos(phase) * ring;
      var y = p.y + Math.sin(phase) * ring * 0.82;
      drawWorkerShape(x, y, worker, selected ? 5.2 : 3.6);
      if (selected && worker.type === 'veto') {
        ctx.font = '700 8.5px system-ui, sans-serif';
        ctx.fillStyle = workerColor(worker.state);
        ctx.fillText(worker.state === 'block' ? 'VETO' : 'VETO ✓', x, y - 10);
      }
    });
  }
  function refluxPoint(p, cx, cy, loopIdx, q, fx) {
    // Teardrop loop: out toward the asset and back into the bot.
    // q 0..1 around the loop; asymmetric side bulge, never a neat ellipse.
    var dx = cx - p.x, dy = cy - p.y;
    var dist = Math.hypot(dx, dy) || 1;
    // Fan each bot's loop axis a few degrees apart so adjacent bound
    // bots' fields spread instead of stacking on the same line to centre.
    var fan = fx.fan || 0, cf = Math.cos(fan), sf = Math.sin(fan);
    var ux = (dx / dist) * cf - (dy / dist) * sf;
    var uy = (dx / dist) * sf + (dy / dist) * cf;
    var vx = -uy, vy = ux;
    var scales = [1, 0.7, 0.48];
    var sides = [1, -1, 0.45];
    var sc = scales[Math.min(loopIdx, 2)];
    var reach = Math.min(dist * (0.28 + fx.open * 0.26), 86) * sc *
      (fx.reachScale || 1);
    var width = reach * (0.36 - fx.tighten * 0.10) * (loopIdx === 2 ? 0.8 : 1);
    var ang = q * Math.PI * 2;
    var along = (1 - Math.cos(ang)) / 2 * reach;
    var side = Math.sin(ang) * width * sides[Math.min(loopIdx, 2)] +
      Math.sin(ang * 2) * width * 0.12; // asymmetry vs atom-logo ellipse
    return { x: p.x + ux * (14 + along) + vx * side,
             y: p.y + uy * (14 + along) + vy * side, along: along, reach: reach };
  }
  function drawChevron(x, y, tx, ty, color, size) {
    var len = Math.hypot(tx, ty) || 1;
    var ux = tx / len, uy = ty / len, vx = -uy, vy = ux;
    ctx.beginPath();
    ctx.moveTo(x - ux * size + vx * size * 0.7, y - uy * size + vy * size * 0.7);
    ctx.lineTo(x + ux * size * 0.6, y + uy * size * 0.6);
    ctx.lineTo(x - ux * size - vx * size * 0.7, y - uy * size - vy * size * 0.7);
    ctx.strokeStyle = color; ctx.lineWidth = 1.6; ctx.stroke();
  }
  function drawReflux(p, cx, cy, now) {
    var fx = p.fx, bot = p.bot;
    if (!fx.loops) return; // NO FEED / UNBOUND / awaiting: no field at all
    var selected = bot.id === selectedBotId;
    var narrow = canvas && canvas.clientWidth < 560;
    if (narrow && !selected) fx = Object.assign({}, fx,
      { reachScale: (fx.reachScale || 1) * 0.8 });
    var color = fx.mode === 'stale' ? 'rgba(245,158,11,'
      : fx.mode === 'veto' ? 'rgba(248,113,113,'
      : fx.mode === 'agreement' ? 'rgba(125,211,252,' : 'rgba(56,189,248,';
    for (var li = 0; li < fx.loops; li++) {
      var steps = 42, pts = [];
      for (var i = 0; i <= steps; i++) pts.push(refluxPoint(p, cx, cy, li, i / steps, fx));
      ctx.save();
      ctx.beginPath();
      if (fx.mode === 'veto') {
        // Loop visibly breaks before the shield: draw only the near arc,
        // leave a gap, then a short repelled stub bouncing back.
        var cut = Math.floor(steps * 0.26);
        ctx.moveTo(pts[0].x, pts[0].y);
        for (var j = 1; j <= cut; j++) ctx.lineTo(pts[j].x, pts[j].y);
        ctx.strokeStyle = color + (fx.alpha * 0.9) + ')';
        ctx.lineWidth = li === 0 ? 1.8 : 1.2; ctx.stroke();
        ctx.beginPath();
        var stub = pts[Math.floor(steps * 0.66)];
        ctx.moveTo(stub.x, stub.y);
        ctx.lineTo(pts[Math.floor(steps * 0.78)].x, pts[Math.floor(steps * 0.78)].y);
        ctx.lineTo(pts[steps].x, pts[steps].y);
        ctx.setLineDash([2, 5]);
        ctx.strokeStyle = color + (fx.alpha * 0.55) + ')'; ctx.stroke();
        ctx.setLineDash([]);
        if (li === 0 && (selected || !narrow)) {
          var bp = pts[Math.floor(steps * 0.44)];
          drawWorkerShape(bp.x, bp.y, p.wk.veto, selected ? 9.5 : 7.5);
        }
      } else {
        ctx.moveTo(pts[0].x, pts[0].y);
        for (var k = 1; k <= steps; k++) ctx.lineTo(pts[k].x, pts[k].y);
        if (fx.dashed) ctx.setLineDash([5, 6]);
        ctx.strokeStyle = color + (fx.alpha * (li === 0 ? 0.95 : 0.55)) + ')';
        ctx.lineWidth = li === 0 ? 1.9 : 1.2; ctx.stroke(); ctx.setLineDash([]);
      }
      // Gate diamonds light in sequence along the outer loop.
      if (li === 0 && (fx.mode === 'gates' || fx.mode === 'agreement' || fx.mode === 'veto')) {
        bot.gates.forEach(function (g, gi) {
          var q = 0.14 + (gi / Math.max(1, bot.gates.length)) * 0.62;
          var gp = refluxPoint(p, cx, cy, 0, q, fx);
          drawWorkerShape(gp.x, gp.y, { type: 'gate', state: g.state }, selected ? 3.8 : 3);
        });
      }
      // Sparse particles + one chevron encode direction of travel.
      var phase = reducedMotion ? 0.3 : ((now / 1000) * Math.abs(fx.speed) + li * 0.37) % 1;
      var pCount = selected ? 3 : 2;
      for (var n = 0; n < pCount; n++) {
        var q0 = (phase + n / pCount) % 1;
        var q = fx.direction === 'in' ? 1 - q0
          : fx.direction === 'reverse' ? 1 - q0 : q0;
        if (fx.mode === 'veto') q = 0.06 + q0 * 0.22; // repelled back toward bot
        var pp = refluxPoint(p, cx, cy, li, q, fx);
        ctx.beginPath(); ctx.arc(pp.x, pp.y, li === 0 ? 2.4 : 1.8, 0, Math.PI * 2);
        ctx.fillStyle = color + Math.min(1, fx.alpha + 0.15) + ')'; ctx.fill();
      }
      if (li === 0) { // one sparse chevron per bot, outer loop only
        var cq = fx.direction === 'in' || fx.direction === 'reverse' ? 0.72 : 0.28;
        var cp = refluxPoint(p, cx, cy, li, cq, fx);
        var cn = refluxPoint(p, cx, cy, li, cq + 0.03, fx);
        var sgn = (fx.direction === 'in' || fx.direction === 'reverse' || fx.mode === 'veto') ? -1 : 1;
        drawChevron(cp.x, cp.y, (cn.x - cp.x) * sgn, (cn.y - cp.y) * sgn,
                    color + '0.9)', selected ? 5.5 : 4.5);
      }
      ctx.restore();
    }
    if (fx.targetAsset && selected) { // tip tag selected only; labels carry others
      var tip = refluxPoint(p, cx, cy, 0, 0.5, fx);
      ctx.font = '700 8.5px system-ui, sans-serif';
      ctx.fillStyle = fx.mode === 'veto' ? '#fca5a5' : '#7dd3fc';
      ctx.fillText(fx.targetAsset, tip.x, tip.y - 8);
    }
    if (fx.mode === 'stale' && bot.id === selectedBotId) {
      ctx.font = '700 9px system-ui, sans-serif'; ctx.fillStyle = '#fbbf24';
      ctx.fillText('STALE ' + fx.ageLabel, p.x, p.y - 34);
    }
  }
  function draw() {
    if (!canvas || !ctx) return;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return;
    var now = Date.now();
    var dt = lastFrameAt ? Math.min(0.05, (now - lastFrameAt) / 1000) : 0;
    lastFrameAt = now;
    ctx.clearRect(0, 0, w, h);
    var cx = w / 2, cy = h / 2 + 8;
    var ringR = Math.min(h * 0.315, w * 0.36);
    var at = assetThunder(now);
    var fetchingAny = bots.some(function (b) { return b.fetching; });

    // Orbit guides: inner reviewing ring, outer unbound ring.
    [0.84, 0.96, 1.12].forEach(function (f) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, ringR * f * (w > h ? 1.42 : 0.92), ringR * f, 0, 0, Math.PI * 2);
      ctx.strokeStyle = f === 0.84 ? 'rgba(56,189,248,0.16)' : 'rgba(100,116,139,0.12)';
      ctx.lineWidth = 1; ctx.stroke();
    });

    botPositions = bots.map(function (bot) {
      var rot = rotationFor(bot, now);
      if (!reducedMotion) bot.angle += rot.speed * dt;
      var rx = ringR * rot.radius * (w > h ? 1.42 : 0.92);
      var ry = ringR * rot.radius;
      var th = thunderFor(bot, now);
      return { bot: bot, rot: rot, th: th, wk: workersFor(bot, now),
               fx: refluxFor(bot, now, th),
               x: cx + Math.cos(bot.angle) * rx,
               y: cy + Math.sin(bot.angle) * ry };
    });

    // Asset constellation: ASSET_CAPACITY (168) slots simultaneous in a
    // phyllotaxis ellipse inside the bot ring. Dim = unnamed capacity
    // slot; lit = asset named in real telemetry. State colour: cluster
    // agreement sky/green glow, reviewing cyan, veto red, stale amber.
    // Mobile: same field aggregated — smaller dots, no per-asset labels
    // except clusters, counts live in legend/truth bar.
    var field = at.field;
    var narrow = w < 560;
    var xScale = w > h ? 1.42 : 0.92;
    function slotPos(i) {
      var golden = Math.PI * (3 - Math.sqrt(5));
      var frac = (i + 0.5) / ASSET_CAPACITY;
      var rr = ringR * (0.22 + 0.60 * Math.sqrt(frac));
      var ang = i * golden - Math.PI / 2;
      return { x: cx + Math.cos(ang) * rr * xScale, y: cy + Math.sin(ang) * rr };
    }
    function assetSlot(asset) {
      return Math.floor(seededUnit('asset:' + asset) * ASSET_CAPACITY) % ASSET_CAPACITY;
    }
    var litBySlot = {};
    Object.keys(field.reviewing).forEach(function (a) { litBySlot[assetSlot(a)] = a; });
    // Density heat rings (aggregate read, esp. mobile).
    [0.45, 0.62, 0.79].forEach(function (f) {
      ctx.beginPath();
      ctx.ellipse(cx, cy, ringR * f * xScale, ringR * f, 0, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(56,189,248,0.07)'; ctx.lineWidth = narrow ? 7 : 10;
      ctx.stroke();
    });
    for (var si = 0; si < ASSET_CAPACITY; si++) {
      var sp = slotPos(si), litAsset = litBySlot[si];
      if (!litAsset) {
        ctx.beginPath(); ctx.arc(sp.x, sp.y, narrow ? 1.1 : 1.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(100,116,139,0.34)'; ctx.fill();
        continue;
      }
      var cl = field.byAsset[litAsset];
      var isVeto = field.veto[litAsset], isStaleA = field.stale[litAsset];
      var drill = selectedAsset && litAsset !== selectedAsset;
      var col = isVeto ? '#f87171' : isStaleA ? '#f59e0b'
        : cl && cl.score >= 45 ? '#7dd3fc' : '#22d3ee';
      ctx.save(); ctx.globalAlpha = drill ? 0.25 : 1;
      if (cl && cl.score >= 45 && !isVeto) {
        ctx.beginPath(); ctx.arc(sp.x, sp.y, narrow ? 6 : 8, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(56,189,248,0.20)'; ctx.fill();
      }
      ctx.beginPath(); ctx.arc(sp.x, sp.y, narrow ? 2.6 : 3.4, 0, Math.PI * 2);
      ctx.fillStyle = col; ctx.fill();
      ctx.strokeStyle = 'rgba(224,242,254,0.8)'; ctx.lineWidth = 0.8; ctx.stroke();
      if (!narrow || (cl && cl.agree >= 2) || litAsset === selectedAsset) {
        ctx.font = '700 8px system-ui, sans-serif'; ctx.fillStyle = col;
        ctx.textAlign = 'center';
        ctx.fillText(litAsset, sp.x, sp.y - 7);
      }
      ctx.restore();
    }
    ctx.font = '700 9px system-ui, sans-serif'; ctx.fillStyle = '#64748b';
    ctx.textAlign = 'right';
    ctx.fillText('ASSET UNIVERSE · ' + ASSET_CAPACITY + ' SLOTS · ' +
      field.counts.named + ' NAMED', w - 14, 16);
    ctx.textAlign = 'center';
    function assetNodePos(asset) { return slotPos(assetSlot(asset)); }
    // Reflux: selected bot full loops to up to 3 of its reviewed asset
    // nodes; other bound bots one faint loop to primary asset node.
    botPositions.forEach(function (p) {
      if (!p.fx.loops) return;
      var targets = botReviewAssets(p.bot);
      if (p.bot.id !== selectedBotId) targets = targets.slice(0, 1);
      else targets = targets.slice(0, 3);
      if (!targets.length) { drawReflux(p, cx, cy, now); return; }
      targets.forEach(function (a, ti) {
        var t = assetNodePos(a);
        if (ti === 0) drawReflux(p, t.x, t.y, now);
        else {
          // Secondary reviewed assets: faint connector loop only.
          var saveFx = p.fx;
          p.fx = Object.assign({}, saveFx, { loops: 1, alpha: 0.30,
            reachScale: 0.7, targetAsset: a });
          drawReflux(p, t.x, t.y, now);
          p.fx = saveFx;
        }
      });
    });
    var supporters = botPositions.filter(function (p) {
      return p.th.tier === 'LIGHT' || p.th.tier === 'MEDIUM' ||
             p.th.tier === 'STRONG';
    }).length;
    botPositions.forEach(function (p) {
      var bot = p.bot, th = p.th;
      var node = assetBase(bot.asset) ? assetNodePos(assetBase(bot.asset))
                                      : { x: cx, y: cy };
      if (th.tier === 'LIGHT' || th.tier === 'MEDIUM' || th.tier === 'STRONG') {
        // Thunder arcs bot -> its asset cluster node, not to centre.
        drawThunderArc(p.x, p.y, node.x, node.y, bot, th, now, supporters);
      } else if (th.tier === 'FAINT SPARK') {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x + (node.x - p.x) * 0.42, p.y + (node.y - p.y) * 0.42);
        ctx.strokeStyle = 'rgba(245,158,11,0.65)';
        ctx.lineWidth = 1.2; ctx.setLineDash([3, 6]); ctx.stroke(); ctx.setLineDash([]);
        var vx = p.x + (node.x - p.x) * 0.42, vy = p.y + (node.y - p.y) * 0.42;
        var flash = !reducedMotion && p.wk.veto.state === 'block'
          ? 7 + Math.sin(now / 140) * 1.2 : 7;
        drawWorkerShape(vx, vy, p.wk.veto, flash);
      }
    });

    // KRONOS core centre (not an asset): glow = top-cluster thunder; split
    // disagreement gets a broken amber/red outer arc, never strong glow.
    var glowR = 38 + at.score * 0.35 +
      (!reducedMotion && fetchingAny ? Math.sin(now / 160) * 2 : 0);
    if (at.score >= 45) {
      ctx.beginPath();
      ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
      ctx.fillStyle = at.tier === 'STRONG' ? 'rgba(56,189,248,0.15)' : 'rgba(56,189,248,0.09)';
      ctx.fill();
    }
    if (at.disagree > 0) {
      ctx.beginPath();
      ctx.arc(cx, cy, 43, -Math.PI * 0.85, -Math.PI * 0.15);
      ctx.strokeStyle = 'rgba(248,113,113,0.75)';
      ctx.lineWidth = 2; ctx.setLineDash([5, 5]); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.beginPath();
    ctx.arc(cx, cy, 31, 0, Math.PI * 2);
    ctx.fillStyle = '#0c2a3d'; ctx.fill();
    ctx.strokeStyle = at.tier === 'STRONG' ? '#e0f2fe' : '#38bdf8';
    ctx.lineWidth = at.tier === 'STRONG' ? 3 : 2; ctx.stroke();
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#e0f2fe';
    ctx.font = w < 560 ? '700 13px system-ui, sans-serif' : '700 15px system-ui, sans-serif';
    ctx.fillText('KRONOS', cx, cy - 13);
    ctx.font = '700 9.5px system-ui, sans-serif';
    ctx.fillStyle = at.tier === 'STRONG' ? '#bae6fd' : '#7dd3fc';
    ctx.fillText(fetchingAny ? 'REVIEWING…' : 'CORE', cx, cy + 1);
    ctx.font = '9.5px system-ui, sans-serif';
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(w < 560
      ? at.field.counts.capacity + ' ASSETS ⚡' + at.score
      : (at.focusAsset ? 'DRILL ' + at.focusAsset : 'UNIVERSE ' +
          at.field.counts.capacity + ' slots') + ' · top ' +
          (at.topAsset || '—') + ' ⚡' + at.score, cx, cy + 14);
    botPositions.forEach(function (p) {
      var bot = p.bot, rot = p.rot;
      var gc = gateCounts(bot);
      var r = 13 + (gc.total ? (gc.pass / gc.total) * 6 : 0);
      var alpha = (rot.state === 'unbound' || rot.state === 'nofeed') ? 0.62
        : (rot.state === 'stale' || rot.state === 'standby' ? 0.72 : 1);
      ctx.save();
      ctx.globalAlpha = alpha;
      // Rotation trail: arc behind the bot, length/direction = speed.
      if (!reducedMotion && rot.speed !== 0 && bot.binding) {
        var rxT = ringR * rot.radius * (w > h ? 1.42 : 0.92);
        var ryT = ringR * rot.radius;
        ctx.beginPath();
        for (var ti = 0; ti <= 10; ti++) {
          var ta = bot.angle - Math.sign(rot.speed) * (ti / 10) *
            Math.min(0.55, Math.abs(rot.speed) * 1.6);
          var txp = cx + Math.cos(ta) * rxT, typ = cy + Math.sin(ta) * ryT;
          if (ti === 0) ctx.moveTo(txp, typ); else ctx.lineTo(txp, typ);
        }
        ctx.strokeStyle = rot.state === 'stale' ? 'rgba(245,158,11,0.45)'
          : 'rgba(125,211,252,0.4)';
        ctx.lineWidth = 2.4; ctx.stroke();
      }
      if ((bot.fetching || p.th.tier === 'STRONG') && !reducedMotion) {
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
      if (!bot.binding) ctx.setLineDash([3, 3]);
      ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = '#e5e7eb';
      ctx.font = '700 10px system-ui, sans-serif';
      ctx.fillText(bot.id.replace('BOT-', ''), p.x, p.y);
      var labelY = p.y + (p.y >= cy ? r + 10 : -r - 10);
      // Narrow stage: numbers + state colour only; names/workers live in
      // cards/inspector, selected bot keeps its label + worker ring.
      if (w < 560 && bot.id !== selectedBotId) {
        ctx.beginPath();
        ctx.arc(p.x, p.y + r + 6, 3, 0, Math.PI * 2);
        ctx.fillStyle = rot.state === 'reviewing' ? '#38bdf8'
          : rot.state === 'stale' ? '#f59e0b'
          : rot.state === 'nofeed' ? '#b45309'
          : rot.state === 'unbound' ? '#475569' : '#34d399';
        ctx.fill();
        ctx.restore();
        if (p.wk.veto.state === 'block') drawWorkerShape(p.x + r + 4, p.y - r - 2, p.wk.veto, 5);
        return;
      }
      ctx.font = '10px system-ui, sans-serif';
      ctx.fillStyle = bot.binding ? '#cbd5e1' : '#7c8aa0';
      ctx.fillText(bot.name, p.x, labelY);
      ctx.font = '8.5px system-ui, sans-serif';
      ctx.fillStyle = rot.state === 'reviewing' ? '#7dd3fc'
        : (rot.state === 'stale' ? '#fbbf24' : '#64748b');
      ctx.fillText(rot.label + (assetBase(bot.asset) ? ' · ' + assetBase(bot.asset) : '') +
                   (p.fx.mode === 'stale' ? ' ' + p.fx.ageLabel : '') +
                   (p.th.score >= 25 ? ' ⚡' + p.th.score : ''),
                   p.x, labelY + (p.y >= cy ? 11 : -11));
      ctx.restore();
      drawWorkers(p, now);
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
          bot.reviewAssets = evals.map(function (e) { return fmtPair(e.symbol); })
            .filter(Boolean);
          if (ev) {
            bot.asset = fmtPair(ev.symbol);
            bot.direction = ev.side || null;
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
            bot.asset = null; bot.direction = null; bot.gates = []; bot.bracket = null;
            bot.status = 'STANDBY'; bot.stage = 'No live evaluations';
            bot.blocker = 'Scanner returned no evaluations';
            bot.next = 'Wait for scanner cycle';
          }
          if (stats && (stats.neon_final_pnl_usd != null || stats.net_pnl_usd != null)) {
            bot.pnlValue = Number(stats.neon_final_pnl_usd != null
              ? stats.neon_final_pnl_usd : stats.net_pnl_usd);
            bot.winValue = stats.win_rate_pct != null ? Number(stats.win_rate_pct) : null;
            bot.evidenceCount = stats.trades_count != null ? Number(stats.trades_count) : null;
            bot.pnlText = fmtUsd(bot.pnlValue);
            bot.winText = bot.winValue != null ? bot.winValue + '% WR' : '--';
            bot.evidence = bot.evidenceCount != null
              ? bot.evidenceCount + ' trades' : 'sample size n/a';
          } else {
            bot.pnlValue = null; bot.winValue = null; bot.evidenceCount = null;
            bot.pnlText = '--'; bot.winText = '--'; bot.evidence = '--';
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
      bot.reviewAssets = t.symbol ? [fmtPair(t.symbol)] : [];
      bot.asset = fmtPair(t.symbol);
      bot.direction = (t.ladder && t.ladder.last_signal &&
        t.ladder.last_signal.direction) || null;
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
        bot.pnlValue = Number(broker.realized_net_pnl_usd);
        bot.winValue = broker.win_rate_pct != null ? Number(broker.win_rate_pct) : null;
        bot.evidenceCount = Number(broker.trades_count);
        bot.pnlText = fmtUsd(bot.pnlValue);
        bot.winText = bot.winValue != null ? bot.winValue + '% WR' : '--';
        bot.evidence = bot.evidenceCount + ' paper trades';
      } else {
        bot.pnlValue = null; bot.winValue = null; bot.evidenceCount = 0;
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
      bot.reviewAssets = watch.map(function (x) { return fmtPair(x.symbol); })
        .filter(Boolean);
      bot.asset = row ? fmtPair(row.symbol) : null;
      bot.direction = row ? (row.direction || null) : null;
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
        bot.pnlValue = Number(cal.net_pnl_usd);
        bot.winValue = cal.win_rate_pct != null ? Number(cal.win_rate_pct) : null;
        bot.evidenceCount = Number(cal.trades_count);
        bot.pnlText = fmtUsd(bot.pnlValue);
        bot.winText = bot.winValue != null ? bot.winValue + '% WR' : '--';
        bot.evidence = bot.evidenceCount + ' paper trades';
      } else {
        bot.pnlValue = null; bot.winValue = null; bot.evidenceCount = 0;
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
      selectedAsset = null; renderAll(); // back to whole universe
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
    syncAll: syncAll,
    // Read-only UI diagnostics: rotation/thunder exactly as rendered.
    // Optional nowOverride lets tests/inspectors preview stale ageing.
    getUiState: function (nowOverride) {
      var now = nowOverride || Date.now();
      var at = assetThunder(now);
      return {
        selectedAsset: selectedAsset, focusAsset: at.focusAsset,
        assetUniverse: { capacity: ASSET_CAPACITY, examples: ASSETS.slice(),
          label: UNIVERSE_LABEL, mode: at.field.mode, counts: at.field.counts,
          clusters: at.clusters, note: at.field.note },
        selectedBotId: selectedBotId,
        reducedMotion: reducedMotion,
        assetThunder: { score: at.score, tier: at.tier, focusAsset: at.focusAsset,
                        topAsset: at.topAsset, agree: at.agree,
                        disagree: at.disagree, splitDirection: at.splitDirection,
                        clusters: at.clusters },
        bots: bots.map(function (b) {
          var th = thunderFor(b, now), rot = rotationFor(b, now), wk = workersFor(b, now);
          return { id: b.id, name: b.name, binding: b.binding, status: b.status,
                   feedClass: feedClass(b), displayStatus: displayStatus(b),
                   reflux: refluxFor(b, now, th),
                   asset: b.asset, direction: b.direction,
                   reviewAssets: botReviewAssets(b),
                   thunder: th, rotation: rot, angle: b.angle,
                   workers: { summary: wk.summary, veto: wk.veto, gates: wk.gates,
                              helpers: wk.helpers, blocking: wk.blocking, list: wk.list },
                   evidenceCount: b.evidenceCount,
                   pnlText: b.pnlText, winText: b.winText };
        })
      };
    }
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
        if (stageVisible) { lastFrameAt = 0; scheduleDraw(); syncAll(); }
      }, { threshold: 0.05 }).observe(wrap);
    }
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeCanvas, 120);
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) { lastFrameAt = 0; scheduleDraw(); syncAll(); }
    });
    syncAll();
    setInterval(syncAll, POLL_MS);          // syncAll itself gates on visibility
    setInterval(function () {                // cheap age/thunder text refresh
      if (!document.hidden && stageVisible) {
        renderTruth(); renderThunderLegend(); renderDash(); renderInspector();
      }
    }, 5000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
