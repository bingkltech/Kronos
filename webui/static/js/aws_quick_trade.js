/* =====================================================================
 * Kronos Universal Right-Click Context Menu & 1-Click AWS Live Bracket Modal
 * Reusable across ALL Kronos bots (BOT-01, BOT-08, BOT-09, BOT-10, etc.)
 *   - Right-click any asset row or chart -> choose LONG/SHORT to AWS (with TP/SL)
 *   - Pre-fills bot's exact Entry / Stop-Loss / Take-Profit / Leverage / Margin
 *   - Live RR & Max SL ROI validation (blocks inverted brackets & >8% SL ROI)
 *   - Posts to /api/aws/dispatch-live-order (PC signs & forwards via SSH tunnel to AWS)
 * ===================================================================== */
(function () {
    'use strict';

    let menuEl = null;
    let modalEl = null;
    let currentCtx = null;

    const FROZEN_STORAGE_KEY = 'kronos_aws_frozen_symbols_v1';
    function _loadFrozenSet() {
        try {
            const raw = sessionStorage.getItem(FROZEN_STORAGE_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return new Set(Array.isArray(arr) ? arr.map((s) => String(s).toUpperCase()) : []);
        } catch (_) {
            return new Set();
        }
    }
    const frozenSymbols = _loadFrozenSet();
    function _saveFrozenSet() {
        try { sessionStorage.setItem(FROZEN_STORAGE_KEY, JSON.stringify(Array.from(frozenSymbols))); } catch (_) {}
    }
    function freezeSymbol(sym) {
        const s = String(sym || '').toUpperCase().trim();
        if (!s) return;
        frozenSymbols.add(s);
        _saveFrozenSet();
    }
    function unfreezeSymbol(sym) {
        const s = String(sym || '').toUpperCase().trim();
        if (!s) return;
        if (frozenSymbols.delete(s)) _saveFrozenSet();
    }
    async function fetchAwsActiveSymbols() {
        try {
            const r = await fetch('/api/aws/active-positions', { cache: 'no-store' });
            if (r.ok) {
                const j = await r.json();
                if (j && j.success && Array.isArray(j.symbols)) {
                    return { ok: true, symbols: new Set(j.symbols.map((s) => String(s).toUpperCase())) };
                }
            }
        } catch (_) {}
        return { ok: false, symbols: new Set() };
    }

    function esc(s) {
        return String(s ?? '').replace(/[&<>"']/g, (m) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[m]));
    }

    function notify(type, msg) {
        if (typeof window.showStatus === 'function') {
            window.showStatus(type, msg);
        } else {
            console.log(`[AWS-QuickTrade:${type}]`, msg);
        }
    }

    function fmtPrice(v) {
        const n = Number(v);
        if (!Number.isFinite(n) || n <= 0) return '';
        const a = Math.abs(n);
        if (a >= 1000) return n.toFixed(2);
        if (a >= 1) return n.toFixed(4);
        return n.toFixed(6);
    }

    function ensureMenu() {
        if (menuEl) return menuEl;
        menuEl = document.createElement('div');
        menuEl.id = 'kronos-aws-ctx-menu';
        menuEl.style.cssText = [
            'display:none', 'position:fixed', 'z-index:99999', 'min-width:235px',
            'background:#0b101d', 'border:1px solid rgba(245,200,105,0.45)',
            'border-radius:8px', 'box-shadow:0 14px 36px rgba(0,0,0,0.65)',
            'padding:6px', 'font-family:Inter,system-ui,sans-serif', 'color:#e2e8f0',
        ].join(';');
        document.body.appendChild(menuEl);

        document.addEventListener('click', (e) => {
            if (menuEl && !menuEl.contains(e.target)) hideMenu();
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { hideMenu(); closeModal(); }
        });
        return menuEl;
    }

    function hideMenu() {
        if (menuEl) menuEl.style.display = 'none';
    }

    function ensureModal() {
        if (modalEl) return modalEl;
        modalEl = document.createElement('div');
        modalEl.id = 'kronos-aws-live-modal';
        modalEl.style.cssText = [
            'display:none', 'position:fixed', 'inset:0', 'z-index:100000',
            'background:rgba(2,6,14,0.78)', 'backdrop-filter:blur(4px)',
            'align-items:center', 'justify-content:center',
            'font-family:Inter,system-ui,sans-serif',
        ].join(';');
        modalEl.innerHTML = `
            <div style="width:420px;max-width:94vw;background:#0b1120;border:1px solid rgba(245,200,105,0.5);border-radius:12px;box-shadow:0 24px 60px rgba(0,0,0,0.75);overflow:hidden;color:#e2e8f0;">
                <div style="display:flex;justify-content:space-between;align-items:center;padding:12px 16px;background:linear-gradient(90deg,rgba(120,82,18,0.45),rgba(11,17,32,0.98));border-bottom:1px solid rgba(245,200,105,0.28);">
                    <div>
                        <div style="font-size:13px;font-weight:800;color:#fde68a;letter-spacing:0.04em;" id="kqt-title">⚡ PUSH LIVE ORDER TO AWS EC2</div>
                        <div style="font-size:10px;color:#cbd5e1;margin-top:2px;" id="kqt-sub">Signed SSH Tunnel · AWS-Only Real Execution</div>
                    </div>
                    <button type="button" id="kqt-close" style="background:none;border:none;color:#94a3b8;font-size:18px;cursor:pointer;line-height:1;">&times;</button>
                </div>
                <div style="padding:14px 16px;">
                    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">
                        <button type="button" id="kqt-side-buy" style="padding:7px;border-radius:6px;font-weight:800;font-size:12px;cursor:pointer;border:1px solid rgba(52,211,153,0.55);background:rgba(16,185,129,0.22);color:#6ee7b7;">LONG (BUY)</button>
                        <button type="button" id="kqt-side-sell" style="padding:7px;border-radius:6px;font-weight:800;font-size:12px;cursor:pointer;border:1px solid rgba(148,163,184,0.25);background:rgba(15,23,42,0.8);color:#94a3b8;">SHORT (SELL)</button>
                    </div>
                    <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:10px;">
                        <label style="font-size:10px;color:#94a3b8;">Entry Price
                            <input id="kqt-entry" type="number" step="any" style="width:100%;margin-top:3px;background:#060a14;border:1px solid rgba(148,163,184,0.3);border-radius:6px;color:#f8fafc;padding:6px;font-family:'JetBrains Mono',monospace;font-size:12px;">
                        </label>
                        <label style="font-size:10px;color:#fb7185;">Stop Loss (SL)
                            <input id="kqt-sl" type="number" step="any" style="width:100%;margin-top:3px;background:#060a14;border:1px solid rgba(251,113,133,0.45);border-radius:6px;color:#fda4af;padding:6px;font-family:'JetBrains Mono',monospace;font-size:12px;">
                        </label>
                        <label style="font-size:10px;color:#34d399;">Take Profit (TP)
                            <input id="kqt-tp" type="number" step="any" style="width:100%;margin-top:3px;background:#060a14;border:1px solid rgba(52,211,153,0.45);border-radius:6px;color:#6ee7b7;padding:6px;font-family:'JetBrains Mono',monospace;font-size:12px;">
                        </label>
                    </div>
                    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px;">
                        <label style="font-size:10px;color:#94a3b8;">Margin (USDT)
                            <input id="kqt-margin" type="number" step="1" min="5" max="250" value="15" style="width:100%;margin-top:3px;background:#060a14;border:1px solid rgba(148,163,184,0.3);border-radius:6px;color:#f8fafc;padding:6px;font-family:'JetBrains Mono',monospace;font-size:12px;">
                        </label>
                        <label style="font-size:10px;color:#94a3b8;">Isolated Leverage (1×–5×)
                            <input id="kqt-lev" type="number" step="1" min="1" max="5" value="3" style="width:100%;margin-top:3px;background:#060a14;border:1px solid rgba(148,163,184,0.3);border-radius:6px;color:#f8fafc;padding:6px;font-family:'JetBrains Mono',monospace;font-size:12px;">
                        </label>
                    </div>
                    <div id="kqt-metrics" style="background:rgba(6,10,20,0.85);border:1px solid rgba(148,163,184,0.18);border-radius:7px;padding:8px 10px;font-family:'JetBrains Mono',monospace;font-size:11px;color:#cbd5e1;margin-bottom:12px;">
                        Calculating bracket risk...
                    </div>
                    <div style="display:flex;gap:8px;justify-content:flex-end;">
                        <button type="button" id="kqt-cancel" style="padding:7px 14px;border-radius:6px;border:1px solid rgba(148,163,184,0.3);background:rgba(15,23,42,0.9);color:#cbd5e1;font-size:11px;font-weight:700;cursor:pointer;">Cancel</button>
                        <button type="button" id="kqt-submit" style="padding:7px 16px;border-radius:6px;border:1px solid rgba(251,191,36,0.75);background:linear-gradient(90deg,#d97706,#b45309);color:#fffbeb;font-size:11.5px;font-weight:800;cursor:pointer;">⚡ Confirm &amp; Push to AWS</button>
                    </div>
                </div>
            </div>`;
        document.body.appendChild(modalEl);

        modalEl.addEventListener('click', (e) => { if (e.target === modalEl) closeModal(); });
        modalEl.querySelector('#kqt-close').onclick = closeModal;
        modalEl.querySelector('#kqt-cancel').onclick = closeModal;
        modalEl.querySelector('#kqt-side-buy').onclick = () => setModalSide('BUY');
        modalEl.querySelector('#kqt-side-sell').onclick = () => setModalSide('SELL');
        ['kqt-entry', 'kqt-sl', 'kqt-tp', 'kqt-margin', 'kqt-lev'].forEach((id) => {
            modalEl.querySelector(`#${id}`).addEventListener('input', updateModalMetrics);
        });
        modalEl.querySelector('#kqt-submit').onclick = submitToAws;
        return modalEl;
    }

    function closeModal() {
        if (modalEl) modalEl.style.display = 'none';
    }

    function setModalSide(side) {
        if (!currentCtx || !modalEl) return;
        const prevSide = currentCtx.side;
        currentCtx.side = side;
        const bBuy = modalEl.querySelector('#kqt-side-buy');
        const bSell = modalEl.querySelector('#kqt-side-sell');
        if (side === 'BUY') {
            bBuy.style.background = 'rgba(16,185,129,0.25)'; bBuy.style.borderColor = 'rgba(52,211,153,0.7)'; bBuy.style.color = '#6ee7b7';
            bSell.style.background = 'rgba(15,23,42,0.8)'; bSell.style.borderColor = 'rgba(148,163,184,0.25)'; bSell.style.color = '#94a3b8';
        } else {
            bSell.style.background = 'rgba(244,63,94,0.25)'; bSell.style.borderColor = 'rgba(251,113,133,0.7)'; bSell.style.color = '#fda4af';
            bBuy.style.background = 'rgba(15,23,42,0.8)'; bBuy.style.borderColor = 'rgba(148,163,184,0.25)'; bBuy.style.color = '#94a3b8';
        }
        // Auto-mirror SL/TP distances around entry if user flips side
        if (prevSide && prevSide !== side) {
            const ep = Number(modalEl.querySelector('#kqt-entry').value);
            const sl = Number(modalEl.querySelector('#kqt-sl').value);
            const tp = Number(modalEl.querySelector('#kqt-tp').value);
            if (ep > 0 && sl > 0 && tp > 0) {
                const slD = Math.abs(ep - sl);
                const tpD = Math.abs(tp - ep);
                modalEl.querySelector('#kqt-sl').value = fmtPrice(side === 'BUY' ? ep - slD : ep + slD);
                modalEl.querySelector('#kqt-tp').value = fmtPrice(side === 'BUY' ? ep + tpD : ep - tpD);
            }
        }
        updateModalMetrics();
    }

    function updateModalMetrics() {
        if (!modalEl || !currentCtx) return;
        const ep = Number(modalEl.querySelector('#kqt-entry').value);
        const sl = Number(modalEl.querySelector('#kqt-sl').value);
        const tp = Number(modalEl.querySelector('#kqt-tp').value);
        const margin = Number(modalEl.querySelector('#kqt-margin').value);
        const lev = Number(modalEl.querySelector('#kqt-lev').value);
        const side = currentCtx.side || 'BUY';
        const box = modalEl.querySelector('#kqt-metrics');
        const btn = modalEl.querySelector('#kqt-submit');

        const validBracket = ep > 0 && sl > 0 && tp > 0 && (side === 'BUY' ? (sl < ep && ep < tp) : (tp < ep && ep < sl));
        if (!validBracket) {
            box.innerHTML = `<span style="color:#fb7185;font-weight:700;">✕ Invalid ${side} bracket: require ${side === 'BUY' ? 'SL < Entry < TP' : 'TP < Entry < SL'}</span>`;
            btn.disabled = true; btn.style.opacity = '0.45';
            return;
        }
        const slPct = (Math.abs(ep - sl) / ep) * 100;
        const tpPct = (Math.abs(tp - ep) / ep) * 100;
        const rr = tpPct / slPct;
        const notl = margin * lev;
        const slRoi = slPct * lev;
        const tpRoi = tpPct * lev;
        const roiOk = slRoi <= 8.0 && margin >= 5;

        box.innerHTML = `Notional: <b style="color:#f8fafc;">$${notl.toFixed(2)}</b> · RR: <b style="color:#67e8f9;">${rr.toFixed(2)}:1</b><br>`
            + `SL: <span style="color:${roiOk ? '#fb7185' : '#ef4444'};">-${slPct.toFixed(2)}% (-${slRoi.toFixed(1)}% ROI)</span> · `
            + `TP: <span style="color:#34d399;">+${tpPct.toFixed(2)}% (+${tpRoi.toFixed(1)}% ROI)</span>`
            + (!roiOk ? `<br><span style="color:#fb7185;font-weight:700;">✕ SL ROI exceeds 8.0% safety ceiling</span>` : '');

        if (frozenSymbols.has(currentCtx.symbol)) {
            box.innerHTML += `<br><span style="color:#fbbf24;font-weight:700;">🔒 ${esc(currentCtx.symbol)} already committed / active on AWS — button frozen to prevent duplicate trade.</span>`;
            btn.disabled = true;
            btn.style.opacity = '0.45';
            btn.textContent = `🔒 ${currentCtx.symbol} Active on AWS`;
            return;
        }
        btn.textContent = '⚡ Confirm & Push to AWS';
        btn.disabled = !roiOk;
        btn.style.opacity = roiOk ? '1' : '0.45';
    }

    async function submitToAws() {
        if (!modalEl || !currentCtx) return;
        const sym = String(currentCtx.symbol || '').toUpperCase();
        const btn = modalEl.querySelector('#kqt-submit');
        if (frozenSymbols.has(sym)) {
            notify('warning', `⚠️ ${sym} is already active on AWS — locked to prevent duplicate trade.`);
            updateModalMetrics();
            return;
        }

        btn.disabled = true;
        btn.style.opacity = '0.65';
        btn.textContent = 'Checking AWS active positions...';
        try {
            // 1. Immediately check AWS if the same asset is already committed/active
            const activeCheck = await fetchAwsActiveSymbols();
            if (activeCheck.ok && activeCheck.symbols.has(sym)) {
                freezeSymbol(sym);
                notify('warning', `⚠️ ${sym} already has an active committed position on AWS! Duplicate trade blocked.`);
                updateModalMetrics();
                return;
            }

            // 2. Proceed to dispatch live bracket order to AWS
            btn.textContent = 'Pushing to AWS...';
            const payload = {
                symbol: sym,
                side: currentCtx.side,
                bot_id: currentCtx.bot_id || 'BOT-01',
                entry_price: modalEl.querySelector('#kqt-entry').value,
                stop_loss: modalEl.querySelector('#kqt-sl').value,
                take_profit: modalEl.querySelector('#kqt-tp').value,
                margin_usd: modalEl.querySelector('#kqt-margin').value,
                leverage: Number(modalEl.querySelector('#kqt-lev').value || 3),
            };
            const resp = await fetch('/api/aws/dispatch-live-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });
            const data = await resp.json();
            if (data && data.already_active) {
                freezeSymbol(sym);
                notify('warning', data.error || `⚠️ ${sym} already has an active position on AWS!`);
                updateModalMetrics();
                return;
            }
            if (data && data.success) {
                freezeSymbol(sym);
                notify('success', data.message || `AWS Live ${payload.side} executed on ${sym}! Button locked to prevent re-trade.`);
                updateModalMetrics();
                setTimeout(() => closeModal(), 900);
            } else {
                notify('error', (data && data.error) || 'AWS Live dispatch failed.');
                updateModalMetrics();
            }
        } catch (err) {
            notify('error', `AWS Dispatch error: ${err.message || err}`);
            updateModalMetrics();
        }
    }

    async function _fetchLiveMarkPriceFallback(sym) {
        try {
            const r = await fetch(`https://fapi.binance.com/fapi/v1/ticker/price?symbol=${encodeURIComponent(sym)}`);
            if (r.ok) {
                const j = await r.json();
                const p = Number(j && j.price);
                if (Number.isFinite(p) && p > 0) return p;
            }
        } catch (_) {}
        return 0;
    }

    function openModal(payload) {
        hideMenu();
        ensureModal();
        const sym = String(payload.symbol || 'SOLUSDT').toUpperCase();
        const ep = Number(payload.entry_price || payload.mark_price || 0);
        const side = (payload.side === 'BUY' || payload.side === 'SELL') ? payload.side : 'BUY';
        const defaultSl = payload.stop_loss ? Number(payload.stop_loss) : (ep > 0 ? (side === 'BUY' ? ep * 0.985 : ep * 1.015) : 0);
        const defaultTp = payload.take_profit ? Number(payload.take_profit) : (ep > 0 ? (side === 'BUY' ? ep * 1.035 : ep * 0.965) : 0);

        currentCtx = { symbol: sym, side, bot_id: payload.bot_id || 'BOT-01' };
        modalEl.querySelector('#kqt-title').textContent = `⚡ ${sym} · PUSH LIVE ORDER TO AWS`;
        modalEl.querySelector('#kqt-sub').textContent = `${currentCtx.bot_id} · Signed SSH Tunnel · Entry + TP + SL Bracket`;
        modalEl.querySelector('#kqt-entry').value = fmtPrice(ep);
        modalEl.querySelector('#kqt-sl').value = fmtPrice(defaultSl);
        modalEl.querySelector('#kqt-tp').value = fmtPrice(defaultTp);
        modalEl.querySelector('#kqt-margin').value = Number(payload.margin_usd || 15);
        modalEl.querySelector('#kqt-lev').value = Math.max(1, Math.min(5, Number(payload.leverage || 3)));
        setModalSide(side);
        modalEl.style.display = 'flex';

        // Sync live AWS active positions so already-open symbols show frozen immediately,
        // and closed symbols automatically unfreeze.
        fetchAwsActiveSymbols().then((res) => {
            if (!res.ok) return;
            if (res.symbols.has(sym)) {
                freezeSymbol(sym);
            } else if (frozenSymbols.has(sym)) {
                unfreezeSymbol(sym);
            }
            if (modalEl && modalEl.style.display !== 'none' && currentCtx && currentCtx.symbol === sym) {
                updateModalMetrics();
            }
        });

        if (ep <= 0) {
            const box = modalEl.querySelector('#kqt-metrics');
            if (box) box.innerHTML = `<span style="color:#38bdf8;">Fetching live ${esc(sym)} mark price...</span>`;
            _fetchLiveMarkPriceFallback(sym).then((livePx) => {
                if (!livePx || !modalEl || modalEl.style.display === 'none' || !currentCtx || currentCtx.symbol !== sym) return;
                const s = currentCtx.side || 'BUY';
                modalEl.querySelector('#kqt-entry').value = fmtPrice(livePx);
                modalEl.querySelector('#kqt-sl').value = fmtPrice(s === 'BUY' ? livePx * 0.985 : livePx * 1.015);
                modalEl.querySelector('#kqt-tp').value = fmtPrice(s === 'BUY' ? livePx * 1.035 : livePx * 0.965);
                updateModalMetrics();
            });
        }
    }

    function openMenu(ev, payload) {
        ev.preventDefault();
        ev.stopPropagation();
        ensureMenu();
        const sym = String(payload.symbol || 'SOLUSDT').toUpperCase();
        const botId = payload.bot_id || 'BOT-01';
        const ep = Number(payload.entry_price || payload.mark_price || 0);
        const sl = Number(payload.stop_loss || 0);
        const tp = Number(payload.take_profit || 0);
        const lev = Number(payload.leverage || 3);

        const itemStyle = 'display:flex;align-items:center;gap:8px;width:100%;text-align:left;background:transparent;border:none;color:#e2e8f0;padding:7px 10px;border-radius:6px;font-size:11.5px;font-weight:600;cursor:pointer;';
        menuEl.innerHTML = `
            <div style="padding:5px 10px 7px;border-bottom:1px solid rgba(148,163,184,0.16);margin-bottom:4px;">
                <div style="font-size:11.5px;font-weight:800;color:#fde68a;font-family:'JetBrains Mono',monospace;">⚡ ${esc(sym)} · ${esc(botId)}</div>
                <div style="font-size:10px;color:#94a3b8;font-family:'JetBrains Mono',monospace;">Mark: $${fmtPrice(ep) || '--'}${payload.verdict ? ` · ${esc(payload.verdict)}` : ''}</div>
            </div>
            <button type="button" data-act="aws_buy" style="${itemStyle}" onmouseover="this.style.background='rgba(16,185,129,0.18)'" onmouseout="this.style.background='transparent'">
                <span style="color:#34d399;">🚀</span> <span>Push <b>LONG</b> to AWS (with TP/SL)</span>
            </button>
            <button type="button" data-act="aws_sell" style="${itemStyle}" onmouseover="this.style.background='rgba(244,63,94,0.18)'" onmouseout="this.style.background='transparent'">
                <span style="color:#fb7185;">🔻</span> <span>Push <b>SHORT</b> to AWS (with TP/SL)</span>
            </button>
            <div style="height:1px;background:rgba(148,163,184,0.14);margin:4px 0;"></div>
            <button type="button" data-act="paper" style="${itemStyle}" onmouseover="this.style.background='rgba(56,189,248,0.16)'" onmouseout="this.style.background='transparent'">
                <span style="color:#38bdf8;">📝</span> <span>Open Paper Order (Local PC)</span>
            </button>
            <button type="button" data-act="inspect" style="${itemStyle}" onmouseover="this.style.background='rgba(245,200,105,0.14)'" onmouseout="this.style.background='transparent'">
                <span style="color:#f5c869;">🔍</span> <span>Inspect ${esc(sym)} on Chart</span>
            </button>`;

        const calcBracketFor = (targetSide) => {
            if (ep > 0 && sl > 0 && tp > 0) {
                const isSame = (targetSide === 'BUY' && sl < ep && tp > ep) || (targetSide === 'SELL' && sl > ep && tp < ep);
                if (isSame) return { stop_loss: sl, take_profit: tp };
                const slD = Math.abs(ep - sl);
                const tpD = Math.abs(tp - ep);
                return targetSide === 'BUY'
                    ? { stop_loss: ep - slD, take_profit: ep + tpD }
                    : { stop_loss: ep + slD, take_profit: ep - tpD };
            }
            return {};
        };

        menuEl.querySelector('[data-act="aws_buy"]').onclick = () => openModal({ ...payload, side: 'BUY', ...calcBracketFor('BUY'), leverage: lev });
        menuEl.querySelector('[data-act="aws_sell"]').onclick = () => openModal({ ...payload, side: 'SELL', ...calcBracketFor('SELL'), leverage: lev });
        menuEl.querySelector('[data-act="paper"]').onclick = () => {
            hideMenu();
            if (typeof payload.onPaperOrder === 'function') payload.onPaperOrder(sym);
        };
        menuEl.querySelector('[data-act="inspect"]').onclick = () => {
            hideMenu();
            if (typeof payload.onInspect === 'function') payload.onInspect(sym);
        };

        const vw = window.innerWidth, vh = window.innerHeight;
        const left = Math.min(ev.clientX, vw - 250);
        const top = Math.min(ev.clientY, vh - 190);
        menuEl.style.left = `${Math.max(8, left)}px`;
        menuEl.style.top = `${Math.max(8, top)}px`;
        menuEl.style.display = 'block';
    }

    const FLEET_VIEW_CONFIG = {
        'view-bot02':      { botId: 'BOT-02', stateUrl: '/api/bot02/state', leverage: 3, selectFn: 'selectBot02Symbol' },
        'view-bot03':      { botId: 'BOT-03', stateUrl: '/api/bot03/state', leverage: 3, selectFn: 'selectBot03Symbol' },
        'view-bot04':      { botId: 'BOT-04', stateUrl: '/api/bot04/state', leverage: 2, selectFn: 'selectBot04Symbol' },
        'view-hvn':        { botId: 'BOT-07', stateUrl: '/api/hvn-absorption/status', leverage: 3 },
        'view-bot':        { botId: 'BOT-08', stateUrl: '/api/kronos-bot/state', leverage: 3, selectFn: 'selectPureKronosSymbol' },
        'view-bot09':      { botId: 'BOT-09', stateUrl: '/api/bot09/state', leverage: 3, selectFn: 'selectBot09Symbol' },
        'view-bot10':      { botId: 'BOT-10', stateUrl: '/api/bot10/state', leverage: 3, selectFn: 'selectBot10Symbol' },
        'view-bot11':      { botId: 'BOT-11', stateUrl: '/api/bot11/state', leverage: 3 },
        'view-tiger':      { botId: 'BOT-02', stateUrl: '/api/bot02/state', leverage: 3 },
        'view-scalper':    { botId: 'BOT-01', stateUrl: '/api/bot01/state', leverage: 3 },
        'view-forecaster': { botId: 'BOT-08', stateUrl: '/api/kronos-bot/state', leverage: 3 },
        'view-live':       { botId: 'LIVE',   stateUrl: '/api/kronos-bot/state', leverage: 3 },
        'view-dashboard':  { botId: 'FLEET',  stateUrl: '/api/kronos-bot/state', leverage: 3 },
    };

    const _fleetStateCache = {};

    function _extractSymbolFromNode(el) {
        if (!el) return '';
        const attrSym = el.getAttribute && (el.getAttribute('data-symbol') || el.getAttribute('data-sym') || '');
        if (attrSym) return attrSym.toUpperCase().replace(/[^A-Z0-9]/g, '');
        const onclickAttr = el.getAttribute && (el.getAttribute('onclick') || '');
        if (onclickAttr) {
            const om = onclickAttr.toUpperCase().match(/['"]([A-Z0-9]{2,12}USDT)['"]/);
            if (om) return om[1];
        }
        if (el.value && /^[A-Z0-9]{2,12}[\/\-]?USDT$/i.test(String(el.value).trim())) {
            return String(el.value).toUpperCase().replace(/[^A-Z0-9]/g, '');
        }
        const txt = (el.textContent || '').toUpperCase();
        const m = txt.match(/\b([A-Z0-9]{2,12})[\/\-]?(USDT)\b/);
        return m ? (m[1] + m[2]) : '';
    }

    function _findSelectedSymbolInView(viewEl, rawTarget) {
        const target = (rawTarget && rawTarget.nodeType === 1) ? rawTarget : (rawTarget && rawTarget.parentElement);
        // 1. Direct clicked row/card/chip (including .b10-wl-row and .kb-wl-row used by BOT-02..10)
        const row = target && target.closest ? target.closest('.b10-wl-row, .kb-wl-row, tr, [data-symbol], [data-sym], [onclick*="USDT"], .watchlist-row, .scanner-row, .symbol-card, .asset-card, .kb-row') : null;
        let sym = _extractSymbolFromNode(row);
        if (sym) return { sym, row };

        // 2. Currently selected/active row or symbol selector in the view
        const selectors = [
            '.b10-wl-row.active', '.kb-wl-row.active', 'tr.active', 'tr.selected', '.watchlist-row.active', '.scanner-row.active',
            '[data-symbol].active', '[data-sym].active', '[onclick*="USDT"].active',
            'select[id*="symbol"]', 'select[id*="sym"]',
            '[id*="chart-sym"]', '[id*="selected-sym"]', '[id*="active-sym"]',
            '[id*="hero-sym"]', '[id*="sym-title"]', '[id*="asset-title"]',
            '.chart-symbol-title', '.active-symbol', 'h2', 'h3'
        ];
        for (const sel of selectors) {
            const els = viewEl.querySelectorAll(sel);
            for (const el of els) {
                sym = _extractSymbolFromNode(el);
                if (sym) return { sym, row: el };
            }
        }
        // 3. Fallback: first USDT symbol anywhere in the view
        sym = _extractSymbolFromNode(viewEl);
        return { sym: sym || 'BTCUSDT', row: null };
    }

    async function _hydrateBracketFromState(cfg, sym) {
        try {
            const now = Date.now();
            let snap = _fleetStateCache[cfg.botId];
            if (!snap || (now - snap._ts) > 15000) {
                const res = await fetch(cfg.stateUrl);
                if (res.ok) {
                    const data = await res.json();
                    snap = { data, _ts: now };
                    _fleetStateCache[cfg.botId] = snap;
                }
            }
            const raw = snap && snap.data ? snap.data : {};
            const st = (raw && typeof raw.state === 'object' && raw.state) ? raw.state : raw;
            const lists = [
                st.watchlist, st.golden_assets, st.candidates, st.evaluations,
                st.latest_evaluations, st.qualified_pins, st.open_positions, st.active_positions,
                st.scanner && st.scanner.evaluations,
                raw.watchlist, raw.candidates, raw.evaluations,
            ].filter(Array.isArray);
            for (const arr of lists) {
                const hit = arr.find((r) => String((r && (r.symbol || r.sym)) || '').toUpperCase() === sym);
                if (hit) {
                    const ep = Number(hit.live_price || hit.mark_price || hit.entry_price || hit.entry_ref_price || hit.price || hit.last_price || hit.current_price || 0);
                    let sl = Number(hit.stop_loss || hit.sl_price || 0);
                    let tp = Number(hit.take_profit || hit.tp_price || 0);
                    const rawSide = String(hit.signal_side || hit.side || hit.direction || '').toUpperCase();
                    const side = (rawSide === 'SELL' || rawSide === 'SHORT') ? 'SELL' : 'BUY';
                    if (ep > 0 && sl <= 0 && Number(hit.sl_pct || 0) > 0) {
                        const sp = Number(hit.sl_pct);
                        sl = side === 'BUY' ? ep * (1 - sp) : ep * (1 + sp);
                    }
                    if (ep > 0 && tp <= 0 && Number(hit.tp_pct || 0) > 0) {
                        const tpP = Number(hit.tp_pct);
                        tp = side === 'BUY' ? ep * (1 + tpP) : ep * (1 - tpP);
                    }
                    if (ep > 0) {
                        return {
                            entry_price: ep,
                            mark_price: ep,
                            stop_loss: sl,
                            take_profit: tp,
                            side,
                            verdict: hit.verdict || (hit.approved ? 'GO' : (hit.veto_reason || '')),
                        };
                    }
                }
            }
        } catch (_) {}
        const fallbackPx = await _fetchLiveMarkPriceFallback(sym);
        return fallbackPx > 0 ? { entry_price: fallbackPx, mark_price: fallbackPx } : {};
    }

    function attachFleetDelegation() {
        if (!document.body || document.body.dataset.kronosFleetQtBound === '1') return;
        document.body.dataset.kronosFleetQtBound = '1';
        document.addEventListener('contextmenu', (ev) => {
            const targetEl = (ev.target && ev.target.nodeType === 1) ? ev.target : (ev.target && ev.target.parentElement);
            if (!targetEl) return;
            if (targetEl.closest('input, textarea, #kronos-aws-ctx-menu, #kronos-aws-live-modal')) return;
            const viewEl = targetEl.closest('.app-view');
            if (!viewEl) return;
            const cfg = FLEET_VIEW_CONFIG[viewEl.id];
            if (!cfg) return;

            const { sym, row } = _findSelectedSymbolInView(viewEl, targetEl);
            if (!sym) return;

            const ep = Number((row && row.getAttribute && row.getAttribute('data-price')) || 0);
            const sl = Number((row && row.getAttribute && row.getAttribute('data-sl')) || 0);
            const tp = Number((row && row.getAttribute && row.getAttribute('data-tp')) || 0);
            const lev = Number((row && row.getAttribute && row.getAttribute('data-leverage')) || cfg.leverage || 3);
            const sideAttr = (row && row.getAttribute && (row.getAttribute('data-side') || '')).toUpperCase();

            const basePayload = {
                bot_id: cfg.botId,
                symbol: sym,
                side: sideAttr === 'SELL' || sideAttr === 'SHORT' ? 'SELL' : 'BUY',
                entry_price: ep,
                stop_loss: sl,
                take_profit: tp,
                leverage: lev,
                onInspect: cfg.selectFn && typeof window[cfg.selectFn] === 'function'
                    ? (s) => window[cfg.selectFn](s)
                    : undefined,
            };

            openMenu(ev, basePayload);

            // Hydrate live mark/SL/TP in background if not present on DOM attributes
            if (ep <= 0) {
                _hydrateBracketFromState(cfg, sym).then((live) => {
                    if (!live || !live.entry_price) return;
                    const menu = document.getElementById('kronos-aws-ctx-menu');
                    if (!menu || menu.style.display === 'none') return;
                    const merged = { ...basePayload, ...live };
                    const sub = menu.querySelector('div > div:nth-child(2)');
                    if (sub) {
                        sub.textContent = `Mark: $${fmtPrice(live.entry_price)}${live.verdict ? ` · ${live.verdict}` : ''}`;
                    }
                    const buyBtn = menu.querySelector('[data-act="aws_buy"]');
                    const sellBtn = menu.querySelector('[data-act="aws_sell"]');
                    if (buyBtn) buyBtn.onclick = () => openModal({ ...merged, side: 'BUY', leverage: lev });
                    if (sellBtn) sellBtn.onclick = () => openModal({ ...merged, side: 'SELL', leverage: lev });
                });
            }
        }, true);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', attachFleetDelegation);
    } else {
        attachFleetDelegation();
    }

    window.KronosAwsQuickTrade = { openMenu, openModal, hideMenu, closeModal, attachFleetDelegation };
})();
