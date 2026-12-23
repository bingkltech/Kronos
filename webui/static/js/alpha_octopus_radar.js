/**
 * webui/static/js/alpha_octopus_radar.js — ALPHA BRAIN Neural Octopus Radar (60 FPS HiDPI Canvas)
 *
 * Adapts Stalking Tiger's signature dynamic octopus representation (breathing hexagonal core,
 * undulating S-curve cubic Bézier tentacles, fractal lightning discharges, 30s sonar sweep,
 * and barbed electric quarantine perimeter) directly to ALPHA Brain's live Sleeve-1 paper
 * positions, dynamic genome signals, and Sovereign Learner bleeder quarantines.
 *
 * Zero extra API polling: fed directly by alpha_brain.js -> window.alphaOctopusRadar.ingestAlphaState(data).
 */

(function () {
  'use strict';

  class AlphaAudioSynth {
    constructor() {
      this.ctx = null;
      this.isMuted = true;
    }
    init() {
      if (!this.ctx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) this.ctx = new AC();
      }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    }
    toggle() {
      this.init();
      this.isMuted = !this.isMuted;
      return !this.isMuted;
    }
    ping() {
      if (this.isMuted || !this.ctx) return;
      try {
        const now = this.ctx.currentTime;
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(480, now);
        osc.frequency.exponentialRampToValueAtTime(960, now + 0.14);
        gain.gain.setValueAtTime(0.05, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.34);
        osc.connect(gain);
        gain.connect(this.ctx.destination);
        osc.start(now);
        osc.stop(now + 0.35);
      } catch (_) {}
    }
    zap() {
      if (this.isMuted || !this.ctx) return;
      try {
        const now = this.ctx.currentTime;
        const len = Math.floor(this.ctx.sampleRate * 0.10);
        const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
        const ch = buf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (len * 0.25));
        }
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        const flt = this.ctx.createBiquadFilter();
        flt.type = 'bandpass';
        flt.frequency.setValueAtTime(1650, now);
        flt.Q.setValueAtTime(2.8, now);
        const gain = this.ctx.createGain();
        gain.gain.setValueAtTime(0.07, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.10);
        src.connect(flt);
        flt.connect(gain);
        gain.connect(this.ctx.destination);
        src.start(now);
      } catch (_) {}
    }
  }

  class AlphaOctopusRadar {
    constructor(canvasId) {
      this.canvas = document.getElementById(canvasId);
      if (!this.canvas) return;
      this.ctx = this.canvas.getContext('2d');
      this.audio = new AlphaAudioSynth();

      this.width = 700;
      this.height = 430;
      this.centerX = 350;
      this.centerY = 215;
      this.maxRadius = 155;

      // Live ALPHA telemetry nodes
      this.nodes = [];
      this.quarantined = ['DOGEUSDT', 'SUIUSDT', 'ADAUSDT'];
      this.macroRegime = 'SYNCING';
      this.mtmEquity = '200.00';
      this.netRetPct = '0.00';
      this.genomeFormula = 'Donchian(20/40d):100%';
      this.canaryTag = '';

      this.selectedSymbol = null;
      this.hoveredSymbol = null;

      // Physics & animations
      this.sonarAngle = 0;
      this.sweepDurationSec = 28.0;
      this.corePulse = 0;
      this.lightningBolts = [];
      this.particles = [];
      this.nextZapTimer = 2.5;

      // Pan & zoom camera
      this.camX = 0;
      this.camY = 0;
      this.camZoom = 1.0;
      this.minZoom = 0.65;
      this.maxZoom = 2.3;
      this.isPanning = false;
      this.didDrag = false;
      this.panSX = 0;
      this.panSY = 0;
      this.camSX = 0;
      this.camSY = 0;

      this.lastTs = performance.now();
      this.resize();
      this.bindEvents();
      this.start();
    }

    resize() {
      if (!this.canvas || !this.canvas.parentElement) return;
      const rect = this.canvas.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      this.width = rect.width > 60 ? rect.width : 820;
      this.height = rect.height > 60 ? rect.height : 420;
      this.canvas.width = Math.round(this.width * dpr);
      this.canvas.height = Math.round(this.height * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.centerX = this.width * 0.5;
      this.centerY = this.height * 0.5;
      this.maxRadius = Math.min(this.centerX, this.centerY) * 0.74;
    }

    screenToWorld(sx, sy) {
      return {
        x: (sx - this.centerX - this.camX) / this.camZoom + this.centerX,
        y: (sy - this.centerY - this.camY) / this.camZoom + this.centerY
      };
    }

    setZoom(nextZ, px, py) {
      const clamped = Math.max(this.minZoom, Math.min(this.maxZoom, nextZ));
      const pivX = px !== undefined ? px : this.centerX;
      const pivY = py !== undefined ? py : this.centerY;
      const before = this.screenToWorld(pivX, pivY);
      this.camZoom = clamped;
      const afterX = (before.x - this.centerX) * this.camZoom + this.centerX + this.camX;
      const afterY = (before.y - this.centerY) * this.camZoom + this.centerY + this.camY;
      this.camX += pivX - afterX;
      this.camY += pivY - afterY;
      const zEl = document.getElementById('alphaOctoZoom');
      if (zEl) zEl.textContent = `${Math.round(this.camZoom * 100)}%`;
    }

    resetCamera() {
      this.camX = 0;
      this.camY = 0;
      this.camZoom = 1.0;
      const zEl = document.getElementById('alphaOctoZoom');
      if (zEl) zEl.textContent = '100%';
    }

    bindEvents() {
      window.addEventListener('resize', () => this.resize());

      this.canvas.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        this.isPanning = true;
        this.didDrag = false;
        this.panSX = e.clientX;
        this.panSY = e.clientY;
        this.camSX = this.camX;
        this.camSY = this.camY;
      });

      window.addEventListener('mousemove', (e) => {
        if (!this.canvas) return;
        const rect = this.canvas.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;

        if (this.isPanning) {
          const dx = e.clientX - this.panSX;
          const dy = e.clientY - this.panSY;
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) this.didDrag = true;
          if (this.didDrag) {
            this.camX = this.camSX + dx;
            this.camY = this.camSY + dy;
          }
          return;
        }

        if (sx >= 0 && sy >= 0 && sx <= rect.width && sy <= rect.height) {
          const w = this.screenToWorld(sx, sy);
          let hit = null;
          for (const n of this.nodes) {
            if (n._x !== undefined && Math.hypot(w.x - n._x, w.y - n._y) <= (n._radius || 18) + 6) {
              hit = n.symbol;
              break;
            }
          }
          this.hoveredSymbol = hit;
          this.canvas.style.cursor = hit ? 'pointer' : 'grab';
        }
      });

      window.addEventListener('mouseup', (e) => {
        if (!this.isPanning) return;
        this.isPanning = false;
        if (!this.didDrag && this.canvas) {
          const rect = this.canvas.getBoundingClientRect();
          const sx = e.clientX - rect.left;
          const sy = e.clientY - rect.top;
          const w = this.screenToWorld(sx, sy);
          let clicked = null;
          for (const n of this.nodes) {
            if (n._x !== undefined && Math.hypot(w.x - n._x, w.y - n._y) <= (n._radius || 18) + 6) {
              clicked = n;
              break;
            }
          }
          this.selectedSymbol = clicked ? clicked.symbol : null;
          this.updateInspectorStrip(clicked);
          if (clicked) this.triggerLightning(clicked);
        }
      });

      this.canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const factor = e.deltaY < 0 ? 1.12 : 0.89;
        this.setZoom(this.camZoom * factor, e.clientX - rect.left, e.clientY - rect.top);
      }, { passive: false });

      const btnIn = document.getElementById('alphaOctoZoomIn');
      const btnOut = document.getElementById('alphaOctoZoomOut');
      const btnRst = document.getElementById('alphaOctoReset');
      const btnAud = document.getElementById('alphaOctoAudio');
      if (btnIn) btnIn.addEventListener('click', () => this.setZoom(this.camZoom * 1.18));
      if (btnOut) btnOut.addEventListener('click', () => this.setZoom(this.camZoom * 0.84));
      if (btnRst) btnRst.addEventListener('click', () => this.resetCamera());
      if (btnAud) {
        btnAud.addEventListener('click', () => {
          const on = this.audio.toggle();
          btnAud.textContent = on ? '🔊 Sonar ON' : '🔇 Muted';
        });
      }
    }

    ingestAlphaState(data) {
      if (!data) return;
      const s1p = data.sleeve_1_paper || {};
      const sigs = data.sleeve_1_signals || {};
      const sov = data.sovereign_learner || {};
      const dg = data.dynamic_genome || {};
      const lgm = data.live_gold_mine || {};

      this.macroRegime = sov.current_macro_regime || 'NEUTRAL';
      this.mtmEquity = s1p.mtm_equity_usd || '200.00';
      this.netRetPct = s1p.net_return_pct || '0.00';
      if (dg.champion && dg.champion.formula) {
        this.genomeFormula = dg.champion.formula;
      }
      if (dg.canary) {
        this.canaryTag = `CANARY ${Math.round(Number(dg.canary.blend_weight || 0.25) * 100)}%: ${dg.canary.formula}`;
      } else {
        this.canaryTag = '';
      }

      // Build quarantined / bleeding perimeter symbols from Sovereign & Live Gold Mine
      const bleedSet = new Set();
      (sov.bleeding_symbols || []).slice(0, 4).forEach((b) => {
        if (b && b.symbol && Number(b.shrunk_ev_bps || 0) < -5) bleedSet.add(b.symbol);
      });
      (lgm.top_live_bleeders || []).slice(0, 4).forEach((b) => {
        if (b && b.symbol && parseFloat(b.sum_net_return_pct || '0') < -0.5) bleedSet.add(b.symbol);
      });

      const openMap = {};
      (s1p.open_positions || []).forEach((p) => { openMap[p.symbol] = p; });

      // Merge open Sleeve-1 positions + active signals into tentacle targets
      const syms = Array.from(new Set([...Object.keys(openMap), ...Object.keys(sigs)])).sort();
      // Keep active Sleeve-1 symbols inside tentacles, exclude them from outer quarantine ring
      syms.forEach((s) => bleedSet.delete(s));
      this.quarantined = bleedSet.size ? Array.from(bleedSet).slice(0, 6) : ['DOGEUSDT', 'SUIUSDT', 'ADAUSDT'];

      const prevPhase = {};
      this.nodes.forEach((n) => { prevPhase[n.symbol] = n._phase; });

      const count = Math.max(1, syms.length);
      this.nodes = syms.map((sym, idx) => {
        const pos = openMap[sym] || null;
        const sig = sigs[sym] || {};
        const conv = Number(sig.conviction !== undefined ? sig.conviction : (pos ? 0.85 : 0.35));
        const mult = parseFloat((pos && pos.alpha_multiplier) || sig.alpha_risk_multiplier || '1.0');
        const uPnl = pos ? parseFloat(pos.unrealized_pnl_usd || '0') : 0;
        const side = pos ? pos.side : (sig.direction || 'FLAT');
        // Higher conviction / open positions pull closer into the Strike Zone
        const rRatio = pos ? (uPnl >= 0 ? 0.46 : 0.60) : (conv >= 0.5 ? 0.68 : 0.82);
        const baseAngle = (idx / count) * Math.PI * 2 - Math.PI / 2;
        return {
          symbol: sym,
          isOpen: Boolean(pos),
          side: side,
          conviction: conv,
          multiplier: Number.isFinite(mult) ? mult : 1.0,
          uPnl: Number.isFinite(uPnl) ? uPnl : 0,
          notional: pos ? pos.notional_usd : '0.00',
          entryPrice: pos ? pos.entry_price : null,
          lastPrice: pos ? pos.last_price : null,
          stopLoss: pos ? pos.stop_loss : null,
          dailyVolPct: sig.daily_vol_pct || '--',
          _angle: baseAngle,
          _rRatio: rRatio,
          _phase: prevPhase[sym] !== undefined ? prevPhase[sym] : (idx * 1.37 + 0.4)
        };
      });

      if (this.selectedSymbol) {
        const sel = this.nodes.find((n) => n.symbol === this.selectedSymbol) || null;
        this.updateInspectorStrip(sel);
      } else if (this.nodes.length > 0) {
        this.updateInspectorStrip(null);
      }
    }

    updateInspectorStrip(node) {
      const strip = document.getElementById('alphaOctoInspector');
      if (!strip) return;
      if (!node) {
        const openCnt = this.nodes.filter((n) => n.isOpen).length;
        strip.innerHTML =
          `<span style="color:#e879f9;font-weight:700;">🧠 ALPHA OCTOPUS CORE</span> · ` +
          `Regime: <strong>${this.macroRegime}</strong> · ` +
          `Formula: <strong>${this.genomeFormula}</strong>${this.canaryTag ? ` · <span style="color:#34d399;">${this.canaryTag}</span>` : ''} · ` +
          `Active Tentacles: <strong>${openCnt} Open / ${this.nodes.length} Tracked</strong> <span style="color:#8b9bb8;">(Click any tentacle node to inspect)</span>`;
        return;
      }
      const sideCol = node.side === 'LONG' ? '#34d399' : (node.side === 'SHORT' ? '#f87171' : '#94a3b8');
      const pnlCol = node.uPnl >= 0 ? '#34d399' : '#f87171';
      const pnlSign = node.uPnl >= 0 ? '+' : '-';
      strip.innerHTML =
        `<strong style="color:#fbbf24;">${node.symbol}</strong> ` +
        `<strong style="color:${sideCol};">${node.isOpen ? `OPEN ${node.side}` : `SIGNAL ${node.side}`}</strong> · ` +
        (node.isOpen
          ? `Entry: <strong>$${Number(node.entryPrice).toFixed(4)}</strong> · Last: <strong>$${Number(node.lastPrice).toFixed(4)}</strong> · SL: <strong style="color:#f87171;">$${Number(node.stopLoss).toFixed(4)}</strong> · Notional: <strong>$${node.notional}</strong> · uPnL: <strong style="color:${pnlCol};">${pnlSign}$${Math.abs(node.uPnl).toFixed(2)}</strong> · `
          : `Daily Vol: <strong>${node.dailyVolPct}%</strong> · `) +
        `Conviction: <strong>${Math.round(node.conviction * 100)}%</strong> · Alpha Mult: <strong style="color:#e879f9;">${node.multiplier.toFixed(4)}x</strong>`;
    }

    triggerLightning(target) {
      if (!target || target._x === undefined) return;
      this.audio.zap();
      const segs = [];
      this.buildBolt(this.centerX, this.centerY, target._x, target._y, 5, 22, segs);
      const col = target.uPnl >= 0 && target.isOpen ? '#34d399' : '#e879f9';
      this.lightningBolts.push({ segments: segs, alpha: 1.0, color: col, width: 2.3 });
      for (let i = 0; i < 7; i++) {
        const t = Math.random();
        this.particles.push({
          x: this.centerX + (target._x - this.centerX) * t + (Math.random() - 0.5) * 16,
          y: this.centerY + (target._y - this.centerY) * t + (Math.random() - 0.5) * 16,
          vx: (Math.random() - 0.5) * 1.8,
          vy: (Math.random() - 0.5) * 1.8,
          alpha: 1.0,
          decay: 0.035 + Math.random() * 0.03,
          color: col,
          size: 1.8 + Math.random() * 1.8
        });
      }
    }

    buildBolt(x1, y1, x2, y2, depth, disp, out) {
      if (depth <= 0) {
        out.push({ x1, y1, x2, y2 });
        return;
      }
      const mx = (x1 + x2) * 0.5;
      const my = (y1 + y2) * 0.5;
      const dx = x2 - x1;
      const dy = y2 - y1;
      const len = Math.hypot(dx, dy) || 1;
      const off = (Math.random() - 0.5) * disp;
      const cx = mx + (-dy / len) * off;
      const cy = my + (dx / len) * off;
      this.buildBolt(x1, y1, cx, cy, depth - 1, disp * 0.58, out);
      this.buildBolt(cx, cy, x2, y2, depth - 1, disp * 0.58, out);
    }

    start() {
      const loop = (ts) => {
        const dt = Math.min(0.1, (ts - this.lastTs) / 1000.0);
        this.lastTs = ts;
        this.stepPhysics(dt, ts);
        this.draw(ts);
        requestAnimationFrame(loop);
      };
      requestAnimationFrame(loop);
    }

    stepPhysics(dt, ts) {
      const prev = this.sonarAngle;
      this.sonarAngle = (this.sonarAngle + ((Math.PI * 2) / this.sweepDurationSec) * dt) % (Math.PI * 2);
      if (prev > this.sonarAngle) this.audio.ping();

      this.corePulse = Math.sin(ts * 0.0032) * 0.5 + 0.5;

      // Periodic autonomous synaptic lightning along an active open tentacle
      this.nextZapTimer -= dt;
      if (this.nextZapTimer <= 0) {
        this.nextZapTimer = 2.8 + Math.random() * 2.5;
        const activePool = this.nodes.filter((n) => n.isOpen && n._x !== undefined);
        if (activePool.length > 0) {
          const pick = activePool[Math.floor(Math.random() * activePool.length)];
          this.triggerLightning(pick);
        }
      }

      for (let i = this.lightningBolts.length - 1; i >= 0; i--) {
        this.lightningBolts[i].alpha -= dt * 3.4;
        if (this.lightningBolts[i].alpha <= 0) this.lightningBolts.splice(i, 1);
      }
      for (let i = this.particles.length - 1; i >= 0; i--) {
        const p = this.particles[i];
        p.x += p.vx;
        p.y += p.vy;
        p.alpha -= p.decay;
        if (p.alpha <= 0) this.particles.splice(i, 1);
      }
    }

    draw(ts) {
      const ctx = this.ctx;
      ctx.clearRect(0, 0, this.width, this.height);

      ctx.save();
      ctx.translate(this.centerX + this.camX, this.centerY + this.camY);
      ctx.scale(this.camZoom, this.camZoom);
      ctx.translate(-this.centerX, -this.centerY);

      this.drawPolarGrid(ctx);
      this.drawSonarSweep(ctx);
      this.drawQuarantineFence(ctx, ts);
      this.drawOctopusTentacles(ctx, ts);
      this.drawLightning(ctx);
      this.drawTargetNodes(ctx, ts);
      this.drawParticles(ctx);
      this.drawAlphaCore(ctx, ts);

      ctx.restore();
    }

    drawPolarGrid(ctx) {
      ctx.save();
      ctx.strokeStyle = 'rgba(232, 121, 249, 0.10)';
      ctx.lineWidth = 1;
      const rings = [
        { r: 0.45, lbl: 'STRIKE RING (OPEN PROFIT / HIGH CONV)' },
        { r: 0.68, lbl: 'SLEEVE-1 ALLOCATION ORBIT' },
        { r: 0.90, lbl: 'OBSERVATION HORIZON' }
      ];
      rings.forEach((rg) => {
        const rad = this.maxRadius * rg.r;
        ctx.beginPath();
        ctx.arc(this.centerX, this.centerY, rad, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = 'rgba(232, 121, 249, 0.30)';
        ctx.font = '9px monospace';
        ctx.fillText(rg.lbl, this.centerX + 8, this.centerY - rad + 11);
      });

      ctx.beginPath();
      ctx.moveTo(this.centerX - this.maxRadius * 1.12, this.centerY);
      ctx.lineTo(this.centerX + this.maxRadius * 1.12, this.centerY);
      ctx.moveTo(this.centerX, this.centerY - this.maxRadius * 1.12);
      ctx.lineTo(this.centerX, this.centerY + this.maxRadius * 1.12);
      ctx.stroke();
      ctx.restore();
    }

    drawSonarSweep(ctx) {
      ctx.save();
      const sr = this.maxRadius * 1.02;
      const wedge = Math.PI / 6.5;
      const grad = ctx.createRadialGradient(this.centerX, this.centerY, 10, this.centerX, this.centerY, sr);
      grad.addColorStop(0, 'rgba(232, 121, 249, 0.24)');
      grad.addColorStop(0.65, 'rgba(34, 211, 238, 0.10)');
      grad.addColorStop(1, 'rgba(34, 211, 238, 0.0)');

      ctx.beginPath();
      ctx.moveTo(this.centerX, this.centerY);
      ctx.arc(this.centerX, this.centerY, sr, this.sonarAngle - wedge, this.sonarAngle, false);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();

      const lx = this.centerX + Math.cos(this.sonarAngle) * sr;
      const ly = this.centerY + Math.sin(this.sonarAngle) * sr;
      ctx.beginPath();
      ctx.moveTo(this.centerX, this.centerY);
      ctx.lineTo(lx, ly);
      ctx.strokeStyle = '#e879f9';
      ctx.lineWidth = 1.7;
      ctx.shadowColor = '#e879f9';
      ctx.shadowBlur = 10;
      ctx.stroke();
      ctx.restore();
    }

    drawQuarantineFence(ctx, ts) {
      ctx.save();
      const qr = this.maxRadius * 1.08;
      ctx.strokeStyle = 'rgba(255, 34, 85, 0.42)';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([6, 6]);
      ctx.lineDashOffset = -ts * 0.02;
      ctx.beginPath();
      ctx.arc(this.centerX, this.centerY, qr, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Electric barbs
      ctx.strokeStyle = '#ff2255';
      ctx.lineWidth = 1.1;
      for (let i = 0; i < 14; i++) {
        const a = (i / 14) * Math.PI * 2 + Math.sin(ts * 0.002 + i) * 0.04;
        const bx = this.centerX + Math.cos(a) * qr;
        const by = this.centerY + Math.sin(a) * qr;
        const s = 3.5 + Math.sin(ts * 0.01 + i) * 2;
        ctx.beginPath();
        ctx.moveTo(bx - s, by - s);
        ctx.lineTo(bx + s, by + s);
        ctx.stroke();
      }

      // Orbiting quarantined bleeders outside fence
      this.quarantined.forEach((sym, idx) => {
        const a = (idx / Math.max(1, this.quarantined.length)) * Math.PI * 2 + ts * 0.00014;
        const r = qr + 18 + (idx % 2) * 10;
        const qx = this.centerX + Math.cos(a) * r;
        const qy = this.centerY + Math.sin(a) * r;
        ctx.fillStyle = 'rgba(255, 34, 85, 0.22)';
        ctx.strokeStyle = '#ff2255';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.arc(qx, qy, 7, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = '#fda4af';
        ctx.font = 'bold 8.5px monospace';
        ctx.fillText(`⛔ ${sym.replace('USDT', '')}`, qx + 10, qy + 3);
      });
      ctx.restore();
    }

    drawOctopusTentacles(ctx, ts) {
      ctx.save();
      this.nodes.forEach((n) => {
        const slowDrift = Math.sin(ts * 0.0005 + n._phase) * 0.045;
        const ang = n._angle + slowDrift;
        const rad = this.maxRadius * n._rRatio;
        const px = this.centerX + Math.cos(ang) * rad;
        const py = this.centerY + Math.sin(ang) * rad;
        n._x = px;
        n._y = py;

        const dx = px - this.centerX;
        const dy = py - this.centerY;
        const dist = Math.hypot(dx, dy) || 1;
        const nx = -dy / dist;
        const ny = dx / dist;

        // Organic octopus S-curve transverse undulation
        const w1 = Math.sin(ts * 0.0026 + n._phase) * 24;
        const w2 = Math.cos(ts * 0.0033 + n._phase * 1.4) * 20;
        const cp1x = this.centerX + dx * 0.33 + nx * w1;
        const cp1y = this.centerY + dy * 0.33 + ny * w1;
        const cp2x = this.centerX + dx * 0.67 - nx * w2;
        const cp2y = this.centerY + dy * 0.67 - ny * w2;

        const isSel = this.selectedSymbol === n.symbol;
        let outerCol = 'rgba(232, 121, 249, 0.36)';
        let innerCol = '#f5d0fe';
        let glowCol = '#e879f9';

        if (isSel) {
          outerCol = 'rgba(251, 191, 36, 0.58)';
          innerCol = '#ffffff';
          glowCol = '#fbbf24';
        } else if (n.isOpen && n.uPnl >= 0) {
          outerCol = 'rgba(52, 211, 153, 0.44)';
          innerCol = '#d1fae5';
          glowCol = '#34d399';
        } else if (n.isOpen && n.uPnl < 0) {
          outerCol = 'rgba(34, 211, 238, 0.38)';
          innerCol = '#cffafe';
          glowCol = '#22d3ee';
        } else if (n.side === 'FLAT') {
          outerCol = 'rgba(148, 163, 184, 0.22)';
          innerCol = '#94a3b8';
          glowCol = '#64748b';
        }

        // 1. Outer Bioluminescent Tentacle Sheath
        ctx.beginPath();
        ctx.moveTo(this.centerX, this.centerY);
        ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, px, py);
        ctx.strokeStyle = outerCol;
        ctx.lineWidth = isSel ? 5.0 : (n.isOpen ? 3.4 : 2.0);
        ctx.shadowColor = glowCol;
        ctx.shadowBlur = isSel ? 16 : 10;
        ctx.stroke();

        // 2. Bright Neural Axon Filament
        ctx.beginPath();
        ctx.moveTo(this.centerX, this.centerY);
        ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, px, py);
        ctx.strokeStyle = innerCol;
        ctx.lineWidth = isSel ? 2.0 : (n.isOpen ? 1.3 : 0.8);
        ctx.shadowBlur = 0;
        ctx.stroke();

        // 3. Traveling Synaptic Impulse Orb along the Bézier curve
        if (n.isOpen || n.side !== 'FLAT') {
          const t = ((ts * 0.00055 + n._phase * 0.31) % 1.0);
          const mt = 1 - t;
          const bx = mt * mt * mt * this.centerX + 3 * mt * mt * t * cp1x + 3 * mt * t * t * cp2x + t * t * t * px;
          const by = mt * mt * mt * this.centerY + 3 * mt * mt * t * cp1y + 3 * mt * t * t * cp2y + t * t * t * py;
          ctx.beginPath();
          ctx.arc(bx, by, 2.8, 0, Math.PI * 2);
          ctx.fillStyle = innerCol;
          ctx.shadowColor = glowCol;
          ctx.shadowBlur = 8;
          ctx.fill();
          ctx.shadowBlur = 0;
        }
      });
      ctx.restore();
    }

    drawLightning(ctx) {
      if (!this.lightningBolts.length) return;
      ctx.save();
      this.lightningBolts.forEach((b) => {
        ctx.strokeStyle = b.color;
        ctx.lineWidth = b.width;
        ctx.shadowColor = b.color;
        ctx.shadowBlur = 13;
        ctx.globalAlpha = Math.max(0, b.alpha);
        ctx.beginPath();
        b.segments.forEach((s, i) => {
          if (i === 0) ctx.moveTo(s.x1, s.y1);
          ctx.lineTo(s.x2, s.y2);
        });
        ctx.stroke();
      });
      ctx.restore();
    }

    drawTargetNodes(ctx) {
      ctx.save();
      this.nodes.forEach((n) => {
        if (n._x === undefined) return;
        const px = n._x;
        const py = n._y;
        const isSel = this.selectedSymbol === n.symbol;
        const isHov = this.hoveredSymbol === n.symbol;
        const rad = n.isOpen ? 16 : 12;
        n._radius = rad;

        const isPos = n.uPnl >= 0;
        const ringCol = !n.isOpen
          ? (n.side === 'LONG' ? '#34d399' : (n.side === 'SHORT' ? '#f87171' : '#64748b'))
          : (isPos ? '#34d399' : '#f87171');

        // Outer halo
        ctx.beginPath();
        ctx.arc(px, py, rad + (isHov ? 6 : 3), 0, Math.PI * 2);
        ctx.fillStyle = isSel
          ? 'rgba(251, 191, 36, 0.25)'
          : (isPos && n.isOpen ? 'rgba(52, 211, 153, 0.18)' : 'rgba(232, 121, 249, 0.15)');
        ctx.fill();

        // Core circle
        ctx.beginPath();
        ctx.arc(px, py, rad, 0, Math.PI * 2);
        ctx.fillStyle = '#090e1a';
        ctx.strokeStyle = isSel ? '#fbbf24' : (isHov ? '#22d3ee' : ringCol);
        ctx.lineWidth = isSel ? 2.5 : 1.8;
        ctx.shadowColor = ctx.strokeStyle;
        ctx.shadowBlur = isHov ? 14 : 8;
        ctx.fill();
        ctx.stroke();
        ctx.shadowBlur = 0;

        // Center direction tag
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 9px monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(n.side === 'LONG' ? 'LONG' : (n.side === 'SHORT' ? 'SHRT' : 'FLAT'), px, py);

        // Symbol above
        ctx.fillStyle = isSel ? '#fbbf24' : '#f8fafc';
        ctx.font = 'bold 10.5px monospace';
        ctx.fillText(n.symbol.replace('USDT', ''), px, py - rad - 7);

        // PnL & Multiplier below
        if (n.isOpen) {
          const sign = n.uPnl >= 0 ? '+' : '-';
          ctx.fillStyle = n.uPnl >= 0 ? '#34d399' : '#f87171';
          ctx.font = 'bold 9px monospace';
          ctx.fillText(`${sign}$${Math.abs(n.uPnl).toFixed(2)} · $${n.notional}`, px, py + rad + 10);
          ctx.fillStyle = '#e879f9';
          ctx.font = '8.5px monospace';
          ctx.fillText(`${n.multiplier.toFixed(2)}x α`, px, py + rad + 20);
        } else {
          ctx.fillStyle = '#94a3b8';
          ctx.font = '8.5px monospace';
          ctx.fillText(`${Math.round(n.conviction * 100)}% · ${n.multiplier.toFixed(2)}x`, px, py + rad + 10);
        }
      });
      ctx.restore();
    }

    drawParticles(ctx) {
      if (!this.particles.length) return;
      ctx.save();
      this.particles.forEach((p) => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fillStyle = p.color;
        ctx.globalAlpha = Math.max(0, p.alpha);
        ctx.shadowColor = p.color;
        ctx.shadowBlur = 6;
        ctx.fill();
      });
      ctx.restore();
    }

    drawAlphaCore(ctx, ts) {
      ctx.save();
      const cx = this.centerX;
      const cy = this.centerY;
      const coreR = 27 + this.corePulse * 4;

      // Radiant Violet-Cyan Nebula Aura
      const aura = ctx.createRadialGradient(cx, cy, 8, cx, cy, 78);
      aura.addColorStop(0, 'rgba(232, 121, 249, 0.40)');
      aura.addColorStop(0.55, 'rgba(34, 211, 238, 0.18)');
      aura.addColorStop(1, 'rgba(34, 211, 238, 0.0)');
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(cx, cy, 78, 0, Math.PI * 2);
      ctx.fill();

      // Counter-rotating Reticle Rings
      ctx.strokeStyle = 'rgba(232, 121, 249, 0.55)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([7, 7]);
      ctx.lineDashOffset = ts * 0.03;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR + 10, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(34, 211, 238, 0.45)';
      ctx.lineDashOffset = -ts * 0.04;
      ctx.beginPath();
      ctx.arc(cx, cy, coreR + 18, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Hexagonal Sovereign Core
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2 - Math.PI / 6;
        const hx = cx + Math.cos(a) * coreR;
        const hy = cy + Math.sin(a) * coreR;
        if (i === 0) ctx.moveTo(hx, hy);
        else ctx.lineTo(hx, hy);
      }
      ctx.closePath();
      ctx.fillStyle = '#070b16';
      ctx.strokeStyle = '#e879f9';
      ctx.lineWidth = 2.2;
      ctx.shadowColor = '#e879f9';
      ctx.shadowBlur = 16;
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      ctx.fillStyle = '#ffffff';
      ctx.font = '17px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('🧠', cx, cy - 1);

      ctx.fillStyle = '#e879f9';
      ctx.font = 'bold 8.5px monospace';
      ctx.fillText(`ALPHA CORE · ${this.macroRegime}`, cx, cy + coreR + 28);

      const retN = parseFloat(this.netRetPct || '0');
      ctx.fillStyle = retN >= 0 ? '#34d399' : '#f87171';
      ctx.font = 'bold 8.5px monospace';
      ctx.fillText(`$${this.mtmEquity} (${retN >= 0 ? '+' : ''}${retN.toFixed(2)}%)`, cx, cy + coreR + 39);

      ctx.restore();
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (document.getElementById('alphaOctopusCanvas')) {
      window.alphaOctopusRadar = new AlphaOctopusRadar('alphaOctopusCanvas');
    }
  });
})();
