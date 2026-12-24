/**
 * webui/static/js/kronos_bot_dash.js — Dedicated 1-to-1 Controller for the Pure Kronos-AI Dashboard.
 *
 * Guarantees:
 * - Zero fake/hard-coded metrics, zero synthetic fallback candles, zero HVN/BOT-07 coupling.
 * - Single-flight polling + AbortController cancellation on symbol switch + symbol match check.
 * - Pauses all timers/polling when leaving the Neural Forecaster view.
 * - Layered canvas rendering (static candles + real p10-p90 cone + bracket vs RAF crosshair).
 * - Signal-derived confirmation-gated paper order execution.
 */

(function () {
    'use strict';

    const kbState = {
        visible: false,
        activeSymbol: 'BTCUSDT',
        activeTab: 'positions',
        tradeFilter: 'all',
        showSamplePaths: true,
        showBracket: true,
        showPoc: true,
        showActualLine: true,
        botState: null,
        symbolDetail: null,
        replayData: null,
        heartbeatTimer: null,
        clockTimer: null,
        stateAbort: null,
        detailAbort: null,
        stateInFlight: false,
        detailInFlight: false,
        nextCloseSec: 0,
        lastCrosshair: null,
        rafPending: false,
        resizeObserver: null,
        layoutMeta: null,
        yZoom: 1.0,
        yPanFrac: 0.0,
        xZoom: 1.0,
        xPanSlots: 0.0,
        dragMode: null,
        dragStartX: 0,
        dragStartY: 0,
        dragStartZoom: 1.0,
        dragStartPan: 0.0,
        dragStartXZoom: 1.0,
        dragStartXPan: 0.0,
        staticRafPending: false,
        livePrice: null,
        livePricePrev: null,
        livePriceTs: 0,
        formingCandle: null,
        chartTf: '1h',
        klineWs: null,
        klineWsKey: null,
        detailRefreshTimer: null,
        liveWs: null,
        liveWsSym: null,
        pulseRafId: null,
    };

    function $(id) {
        return document.getElementById(id);
    }

    function notify(type, msg) {
        if (typeof window.showStatus === 'function') {
            window.showStatus(type, msg);
        } else {
            console.log(`[KronosBot:${type}]`, msg);
        }
    }

    function fmtNum(val, decimals = 2) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '--';
        if (Math.abs(n) > 0 && Math.abs(n) < 0.01) return n.toFixed(6);
        if (Math.abs(n) > 0 && Math.abs(n) < 1) return n.toFixed(4);
        return n.toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    }

    function fmtPct(frac, digits = 2) {
        const n = Number(frac);
        if (!Number.isFinite(n)) return '--';
        const pct = n * 100;
        return `${pct >= 0 ? '+' : ''}${pct.toFixed(digits)}%`;
    }

    function fmtTimer(sec) {
        const s = Math.max(0, Math.floor(sec));
        const m = Math.floor(s / 60);
        const r = s % 60;
        return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
    }

    function fmtUsdSigned(val) {
        const n = Number(val);
        if (!Number.isFinite(n)) return '$0.00';
        const sign = n > 0 ? '+' : (n < 0 ? '-' : '');
        return `${sign}$${Math.abs(n).toFixed(2)}`;
    }

    function fmtUtcShort(ms) {
        const n = Number(ms);
        if (!Number.isFinite(n) || n <= 0) return '--';
        const d = new Date(n);
        const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(d.getUTCDate()).padStart(2, '0');
        const hh = String(d.getUTCHours()).padStart(2, '0');
        const mi = String(d.getUTCMinutes()).padStart(2, '0');
        return `${mm}-${dd} ${hh}:${mi}`;
    }

    function fmtDuration(openMs, closeMs) {
        const a = Number(openMs), b = Number(closeMs || Date.now());
        if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(b) || b <= a) return '--';
        const totalMin = Math.floor((b - a) / 60000);
        if (totalMin < 1) return '<1m';
        const days = Math.floor(totalMin / 1440);
        const hrs = Math.floor((totalMin % 1440) / 60);
        const mins = totalMin % 60;
        if (days > 0) return `${days}d ${hrs}h`;
        if (hrs > 0) return `${hrs}h ${mins}m`;
        return `${mins}m`;
    }

    window.kbSetTradeFilter = function (f) {
        kbState.tradeFilter = ['all', 'wins', 'losses'].includes(f) ? f : 'all';
        renderActiveTab();
    };

    // -------------------------------------------------------------------------
    // Real-Time Live Price WebSocket (0 REST weight, 0 backend CPU)
    // -------------------------------------------------------------------------
    function stopLivePriceStream() {
        if (kbState.pulseRafId) {
            cancelAnimationFrame(kbState.pulseRafId);
            kbState.pulseRafId = null;
        }
        if (kbState.liveWs) {
            try { kbState.liveWs.close(); } catch (_) {}
            kbState.liveWs = null;
        }
        if (kbState.klineWs) {
            try { kbState.klineWs.close(); } catch (_) {}
            kbState.klineWs = null;
        }
        kbState.klineWsKey = null;
        kbState.liveWsSym = null;
    }

    function connectLiveKlineStream(symbol, tf) {
        const sym = String(symbol || 'BTCUSDT').toUpperCase().trim();
        const interval = String(tf || kbState.chartTf || '1m').toLowerCase();
        const key = `${sym}:${interval}`;
        if (kbState.klineWs && kbState.klineWsKey === key && kbState.klineWs.readyState <= WebSocket.OPEN) {
            return;
        }
        if (kbState.klineWs) {
            try { kbState.klineWs.close(); } catch (_) {}
            kbState.klineWs = null;
        }
        kbState.klineWsKey = key;
        try {
            // Zero-REST-weight Binance Futures live kline WebSocket (1m / 15m / 1h)
            const ws = new WebSocket(`wss://fstream.binance.com/ws/${sym.toLowerCase()}@kline_${interval}`);
            kbState.klineWs = ws;
            ws.onmessage = (evt) => {
                if (!kbState.visible || kbState.klineWsKey !== key || kbState.replayData) return;
                try {
                    const msg = JSON.parse(evt.data);
                    const k = msg && msg.k;
                    if (!k) return;
                    const bar = {
                        time: Math.floor(Number(k.t) / 1000),
                        open_time_ms: Number(k.t),
                        close_time_ms: Number(k.T),
                        open: Number(k.o),
                        high: Number(k.h),
                        low: Number(k.l),
                        close: Number(k.c),
                        volume: Number(k.v),
                        is_forming: !Boolean(k.x),
                    };
                    if (!Number.isFinite(bar.close) || bar.close <= 0) return;
                    kbState.livePricePrev = kbState.livePrice;
                    kbState.livePrice = bar.close;
                    kbState.livePriceTs = Date.now();

                    if (k.x) {
                        // Candle closed live -> append to closed candles array with ZERO REST calls!
                        if (kbState.symbolDetail && Array.isArray(kbState.symbolDetail.candles)) {
                            const arr = kbState.symbolDetail.candles;
                            if (!arr.length || arr[arr.length - 1].time !== bar.time) {
                                arr.push({
                                    time: bar.time,
                                    open: bar.open,
                                    high: bar.high,
                                    low: bar.low,
                                    close: bar.close,
                                    volume: bar.volume,
                                });
                                if (arr.length > 140) arr.shift();
                            } else {
                                arr[arr.length - 1] = {
                                    time: bar.time,
                                    open: bar.open,
                                    high: bar.high,
                                    low: bar.low,
                                    close: bar.close,
                                    volume: bar.volume,
                                };
                            }
                            kbState.formingCandle = null;
                            scheduleStaticRedraw();
                        }
                    } else {
                        kbState.formingCandle = bar;
                    }
                } catch (_) {}
            };
            ws.onerror = () => {};
            ws.onclose = () => {
                if (kbState.klineWs === ws) {
                    kbState.klineWs = null;
                    kbState.klineWsKey = null;
                }
            };
        } catch (_) {}
    }

    window.kbSwitchChartTf = function (tf) {
        const cleanTf = ['1m', '15m', '1h'].includes(String(tf)) ? String(tf) : '1m';
        kbState.chartTf = cleanTf;
        ['1m', '15m', '1h'].forEach((t) => {
            const b = $(`kb-tf-${t}`);
            if (b) b.className = t === cleanTf ? 'kb-btn kb-btn-primary' : 'kb-btn';
        });
        const lbl = $('kb-chart-toolbar-lbl');
        if (lbl) {
            lbl.textContent = cleanTf === '1h'
                ? 'REAL 1H CANDLES + KRONOS p10/p25/p50/p75/p90 CONE · TREND-FOLLOWER · 0.75x CAL'
                : `${cleanTf.toUpperCase()} LIVE STREAM (0-REST WS) · TREND-FOLLOWER · 0.75x CAL · 50% @ +1R`;
        }
        kbState.formingCandle = null;
        fetchSymbolDetail(kbState.activeSymbol);
        connectLiveKlineStream(kbState.activeSymbol, cleanTf);
    };

    function startPulseLoop() {
        if (kbState.pulseRafId) return;
        const tick = () => {
            if (!kbState.visible) {
                kbState.pulseRafId = null;
                return;
            }
            if (!kbState.replayData && kbState.layoutMeta) {
                renderCrosshairLayer();
            }
            kbState.pulseRafId = requestAnimationFrame(tick);
        };
        kbState.pulseRafId = requestAnimationFrame(tick);
    }

    function applyLivePriceTick(sym, price) {
        if (!Number.isFinite(price) || price <= 0) return;
        const clean = String(sym || '').toUpperCase();
        if (clean !== String(kbState.activeSymbol || '').toUpperCase()) return;
        kbState.livePricePrev = kbState.livePrice;
        kbState.livePrice = price;
        kbState.livePriceTs = Date.now();
        if (kbState.formingCandle) {
            kbState.formingCandle.close = price;
            if (price > kbState.formingCandle.high) kbState.formingCandle.high = price;
            if (price < kbState.formingCandle.low) kbState.formingCandle.low = price;
        }
    }

    function connectLivePriceStream(symbol) {
        const sym = String(symbol || 'BTCUSDT').toUpperCase().trim();
        kbState.liveWsSym = sym;

        // Seed only if loaded detail already matches this exact symbol
        const detailSym = String(kbState.symbolDetail?.symbol || '').toUpperCase();
        const candles = kbState.symbolDetail?.candles || [];
        if (detailSym === sym) {
            const mark = Number(kbState.symbolDetail?.live_mark_price);
            if (Number.isFinite(mark) && mark > 0) {
                kbState.livePrice = mark;
            } else if (kbState.formingCandle && Number.isFinite(kbState.formingCandle.close)) {
                kbState.livePrice = Number(kbState.formingCandle.close);
            } else if (candles.length) {
                kbState.livePrice = Number(candles[candles.length - 1].close);
            }
        } else {
            kbState.livePrice = null;
            kbState.livePricePrev = null;
            kbState.formingCandle = null;
        }
        startPulseLoop();
        // Single shared !miniTicker@arr WebSocket updates watchlist + 0-REST @kline_<tf> streams live candles
        ensureSharedMiniTickerWs(sym);
        connectLiveKlineStream(sym, kbState.chartTf);
    }

    // -------------------------------------------------------------------------
    // Lifecycle: Start on view enter, pause cleanly on view exit
    // -------------------------------------------------------------------------
    window.enterPureKronosDash = function () {
        kbState.visible = true;
        bindEventsOnce();
        fetchBotState();
        fetchSymbolDetail(kbState.activeSymbol);
        connectLivePriceStream(kbState.activeSymbol);

        if (kbState.heartbeatTimer) clearInterval(kbState.heartbeatTimer);
        kbState.heartbeatTimer = setInterval(() => {
            if (kbState.visible) fetchBotState();
        }, 5000);

        if (kbState.detailRefreshTimer) clearInterval(kbState.detailRefreshTimer);
        kbState.detailRefreshTimer = setInterval(() => {
            // Skip REST refresh when 0-REST Binance kline WebSocket is live & connected (zero API strain!)
            const wsLive = kbState.klineWs && kbState.klineWs.readyState === WebSocket.OPEN;
            if (kbState.visible && !kbState.replayData && !wsLive) {
                fetchSymbolDetail(kbState.activeSymbol, { silent: true });
            }
        }, 30000);

        if (kbState.clockTimer) clearInterval(kbState.clockTimer);
        kbState.clockTimer = setInterval(() => {
            if (!kbState.visible) return;
            if (kbState.nextCloseSec > 0) {
                kbState.nextCloseSec--;
                if (kbState.nextCloseSec === 0 && !kbState.replayData) {
                    setTimeout(() => {
                        if (kbState.visible && !kbState.replayData) {
                            fetchBotState();
                            fetchSymbolDetail(kbState.activeSymbol, { silent: true });
                        }
                    }, 3000);
                }
            }
            const el = $('kb-next-close');
            if (el) el.textContent = `Next AI refresh: ${fmtTimer(kbState.nextCloseSec)}`;
        }, 1000);
    };

    window.leavePureKronosDash = function () {
        kbState.visible = false;
        stopLivePriceStream();
        if (_kbLiveWs) { try { _kbLiveWs.close(); } catch (_) {} _kbLiveWs = null; }
        if (kbState.heartbeatTimer) { clearInterval(kbState.heartbeatTimer); kbState.heartbeatTimer = null; }
        if (kbState.detailRefreshTimer) { clearInterval(kbState.detailRefreshTimer); kbState.detailRefreshTimer = null; }
        if (kbState.clockTimer) { clearInterval(kbState.clockTimer); kbState.clockTimer = null; }
        if (kbState.stateAbort) { kbState.stateAbort.abort(); kbState.stateAbort = null; }
        if (kbState.detailAbort) { kbState.detailAbort.abort(); kbState.detailAbort = null; }
    };

    window.selectPureKronosSymbol = function (symbol) {
        const clean = String(symbol || 'BTCUSDT').toUpperCase().trim();
        kbState.activeSymbol = clean;
        kbState.replayData = null;
        renderWatchlist();
        connectLivePriceStream(clean);
        fetchSymbolDetail(clean);
    };

    // -------------------------------------------------------------------------
    // API Calls (Single-Flight + Cancellation)
    // -------------------------------------------------------------------------
    async function fetchBotState() {
        if (kbState.stateInFlight) return;
        kbState.stateInFlight = true;
        kbState.stateAbort = new AbortController();
        try {
            const res = await fetch('/api/kronos-bot/state', { signal: kbState.stateAbort.signal });
            const data = await res.json();
            if (data && data.success && data.state) {
                kbState.botState = data.state;
                kbState.nextCloseSec = Number(
                    data.state.next_forecast_refresh_sec !== undefined
                        ? data.state.next_forecast_refresh_sec
                        : (data.state.next_candle_close_sec || 0)
                );
                renderCommandBar();
                renderWatchlist();
                renderActiveTab();
                syncKnobsOnce(data.state.config);
            }
        } catch (err) {
            if (err.name !== 'AbortError') {
                const pill = $('kb-state-pill');
                if (pill) {
                    pill.className = 'kb-state-pill state-danger';
                    pill.innerHTML = '<span class="kb-dot"></span> BACKEND UNREACHABLE';
                }
            }
        } finally {
            kbState.stateInFlight = false;
        }
    }

    async function fetchSymbolDetail(symbol, opts = {}) {
        const silent = Boolean(opts && opts.silent);
        const reqSym = String(symbol || kbState.activeSymbol).toUpperCase();
        if (silent && kbState.detailInFlight) return;
        if (kbState.detailAbort) kbState.detailAbort.abort();
        kbState.detailAbort = new AbortController();
        kbState.detailInFlight = true;
        if (!silent) {
            setChartOverlay('loading', `Loading live shared ${kbState.chartTf} Binance Futures candles for ${reqSym}...`);
        }
        try {
            const res = await fetch(`/api/kronos-bot/symbol/${encodeURIComponent(reqSym)}?chart_tf=${encodeURIComponent(kbState.chartTf)}`, {
                signal: kbState.detailAbort.signal,
            });
            const data = await res.json();
            // Drop stale responses if user switched symbol while in flight
            if (reqSym !== kbState.activeSymbol) return;
            if (!res.ok || !data.success) {
                if (!silent) {
                    kbState.symbolDetail = data;
                    renderHeroCard();
                    setChartOverlay('error', data.error || `Failed to load live candles for ${reqSym}.`);
                }
                return;
            }
            kbState.symbolDetail = data;
            kbState.formingCandle = data.forming_candle ? { ...data.forming_candle } : null;
            const liveMark = Number(data.live_mark_price);
            if (Number.isFinite(liveMark) && liveMark > 0) {
                applyLivePriceTick(reqSym, liveMark);
            } else if (kbState.formingCandle && Number.isFinite(kbState.formingCandle.close)) {
                applyLivePriceTick(reqSym, Number(kbState.formingCandle.close));
            } else if ((!kbState.livePrice || kbState.livePrice <= 0) && Array.isArray(data.candles) && data.candles.length) {
                kbState.livePrice = Number(data.candles[data.candles.length - 1].close);
            }
            setChartOverlay('hidden', '');
            renderHeroCard();
            renderStaticChartLayer();
        } catch (err) {
            if (err.name !== 'AbortError' && !silent) {
                setChartOverlay('error', `Network error loading ${reqSym}: ${err.message}`);
            }
        } finally {
            kbState.detailInFlight = false;
        }
    }

    // -------------------------------------------------------------------------
    // Controls & Actions (Zero Dead Clicks)
    // -------------------------------------------------------------------------
    window.kbStartLivePaper = async function () {
        const btn = $('kb-btn-start-live-paper');
        if (btn) { btn.disabled = true; btn.textContent = 'Starting Bot...'; }
        try {
            notify('info', 'Starting Pure Kronos Live Paper Bot (loading Two-Stage models + scanning live Binance Futures)...');
            const res = await fetch('/api/kronos-bot/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'start_live_paper' }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Could not start live paper bot.');
                return;
            }
            kbState.botState = data.state;
            kbState.replayData = null;
            notify('success', 'Pure Kronos Live Paper Bot is ACTIVE (hourly auto-scan + 15s live mark monitor).');
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            await fetchSymbolDetail(kbState.activeSymbol);
        } catch (err) {
            notify('error', `Start failed: ${err.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '▶ Start Live Paper Bot'; }
        }
    };

    window.kbResetPaper = async function () {
        if (!window.confirm('Reset Pure Kronos PC Paper account cleanly to $200.00?')) return;
        try {
            const res = await fetch('/api/kronos-bot/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'reset_paper' }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Reset failed.');
                return;
            }
            kbState.botState = data.state;
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            notify('success', 'Paper account reset to $200.00.');
        } catch (err) {
            notify('error', err.message);
        }
    };

    window.kbLoadModel = async function () {
        const mode = $('kb-model-mode')?.value || 'two_stage';
        const btn = $('kb-btn-load-model');
        if (btn) { btn.disabled = true; btn.textContent = 'Loading...'; }
        try {
            notify('info', `Loading real Pure Kronos weights (${mode})...`);
            const res = await fetch('/api/kronos-bot/load-model', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model_mode: mode }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Model load failed.');
                return;
            }
            kbState.botState = data.state;
            notify('success', data.message || 'Model loaded.');
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
        } catch (err) {
            notify('error', `Model load error: ${err.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Load Model'; }
        }
    };

    window.kbForecastActiveSymbol = async function () {
        const sym = String(kbState.activeSymbol || 'BTCUSDT').toUpperCase();
        const btn = $('kb-btn-fast-forecast');
        if (btn) { btn.disabled = true; btn.textContent = 'Forecasting...'; }
        try {
            notify('info', `Running fast Kronos AI forward forecast for ${sym}...`);
            const res = await fetch(`/api/kronos-bot/forecast/${encodeURIComponent(sym)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || `Forecast failed for ${sym}.`);
                return;
            }
            if (data.state) kbState.botState = data.state;
            kbState.replayData = null;
            notify('success', `Kronos AI updated ${sym} forecast in ${(Number(data.elapsed_ms || 0) / 1000).toFixed(1)}s.`);
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            await fetchSymbolDetail(sym, { silent: true });
        } catch (err) {
            notify('error', `Forecast error: ${err.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = '⚡ Forecast'; }
        }
    };

    window.kbRunCycle = async function () {
        const btn = $('kb-btn-run-cycle');
        if (btn) { btn.disabled = true; btn.textContent = 'Running Kronos...'; }
        try {
            notify('info', 'Running Pure Kronos multi-path scan across watchlist...');
            const res = await fetch('/api/kronos-bot/cycle', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({}),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Scan cycle failed.');
                return;
            }
            kbState.botState = data.state;
            kbState.replayData = null;
            notify('success', `Pure Kronos scan finished in ${(data.state.last_cycle_ms / 1000).toFixed(1)}s.`);
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            await fetchSymbolDetail(kbState.activeSymbol);
        } catch (err) {
            notify('error', `Cycle error: ${err.message}`);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Run Cycle Now'; }
        }
    };

    window.kbToggleAutoTrade = async function () {
        const cur = Boolean(kbState.botState && kbState.botState.auto_trade);
        try {
            const res = await fetch('/api/kronos-bot/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'auto_trade', enabled: !cur }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Failed to toggle auto-trade.');
                return;
            }
            kbState.botState = data.state;
            renderCommandBar();
            renderActiveTab();
            notify('success', `Hourly Auto-Trade ${!cur ? 'ENABLED' : 'PAUSED'}.`);
        } catch (err) {
            notify('error', err.message);
        }
    };

    window.kbFlattenAll = async function () {
        const openCount = kbState.botState?.account?.open_slots || 0;
        if (openCount === 0) {
            notify('info', 'No open Pure Kronos paper positions to flatten.');
            return;
        }
        if (!window.confirm(`Flatten all ${openCount} active Pure Kronos paper position(s) at current mark?`)) return;
        try {
            const res = await fetch('/api/kronos-bot/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'flatten' }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Flatten failed.');
                return;
            }
            kbState.botState = data.state;
            notify('success', `Flattened ${data.closed_count} position(s).`);
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            fetchSymbolDetail(kbState.activeSymbol);
        } catch (err) {
            notify('error', err.message);
        }
    };

    window.kbExecutePaperTicket = async function () {
        const ev = kbState.symbolDetail?.evaluation;
        if (!ev || !ev.qualified || ev.provenance !== 'NEURAL' || ev.stale) {
            notify('error', 'Order blocked: requires a fresh, qualified NEURAL Kronos signal.');
            return;
        }
        const ok = window.confirm(
            `Confirm Pure Kronos PAPER Ticket?\n\n` +
            `Symbol: ${ev.symbol}\n` +
            `Side: ${ev.direction} (derived from Kronos cone)\n` +
            `Entry: ${ev.entry_price}\n` +
            `Stop-Loss: ${ev.stop_loss}\n` +
            `Take-Profit: ${ev.take_profit}\n` +
            `P(dir): ${ev.p_dir} | Net EV: ${fmtPct(ev.first_passage?.ev_net_pct)} | R:R ${ev.rr_ratio}:1`
        );
        if (!ok) return;

        try {
            const res = await fetch('/api/kronos-bot/paper-order', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: ev.symbol }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Paper order rejected.');
                return;
            }
            kbState.botState = data.state;
            notify('success', data.message || 'Paper ticket executed.');
            renderCommandBar();
            renderWatchlist();
            renderActiveTab();
            fetchSymbolDetail(ev.symbol);
        } catch (err) {
            notify('error', err.message);
        }
    };

    window.kbApplyKnobs = async function () {
        const knobs = {
            model_mode: $('kb-knob-mode')?.value,
            horizon_bars: Number($('kb-knob-horizon')?.value || 12),
            stage_a_samples: Number($('kb-knob-samples')?.value || 16),
            stage_b_samples: Number($('kb-knob-samples')?.value || 16),
            temperature: Number($('kb-knob-temp')?.value || 0.85),
            min_consensus: $('kb-knob-pdir')?.value || '0.68',
            min_net_ev_pct: $('kb-knob-ev')?.value || '0.0050',
            min_rr_ratio: $('kb-knob-rr')?.value || '1.60',
        };
        try {
            const res = await fetch('/api/kronos-bot/control', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ action: 'knobs', knobs }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Failed to update knobs.');
                return;
            }
            kbState.botState = data.state;
            renderCommandBar();
            renderActiveTab();
            notify('success', 'Pure Kronos parameters updated.');
        } catch (err) {
            notify('error', err.message);
        }
    };

    window.kbRunReplay = async function () {
        const startDate = $('kb-replay-date')?.value;
        if (!startDate) {
            notify('error', 'Select a historical UTC date/time first.');
            return;
        }
        const btn = $('kb-btn-replay');
        if (btn) { btn.disabled = true; btn.textContent = 'Replaying...'; }
        try {
            const res = await fetch('/api/kronos-bot/replay', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ symbol: kbState.activeSymbol, start_date: startDate }),
            });
            const data = await res.json();
            if (!res.ok || !data.success) {
                notify('error', data.error || 'Replay failed.');
                return;
            }
            kbState.replayData = data;
            const summary = $('kb-replay-summary');
            if (summary) {
                summary.textContent =
                    `Replay @ ${data.decision_timestamp} UTC | Verdict: ${data.evaluation.direction} ` +
                    `(P=${data.evaluation.p_dir}, EV=${fmtPct(data.evaluation.first_passage?.ev_net_pct)}) | ` +
                    `Actuals inside p10-p90: ${data.actual_inside_p10_p90_count}/${data.actual_total_bars}`;
            }
            renderStaticChartLayer();
            notify('success', 'Historical causal replay rendered on main chart.');
        } catch (err) {
            notify('error', err.message);
        } finally {
            if (btn) { btn.disabled = false; btn.textContent = 'Run Causal Replay'; }
        }
    };

    window.kbClearReplay = function () {
        kbState.replayData = null;
        const summary = $('kb-replay-summary');
        if (summary) summary.textContent = '';
        renderStaticChartLayer();
    };

    window.kbSwitchTab = function (tabName) {
        kbState.activeTab = tabName;
        document.querySelectorAll('.kb-tab-btn').forEach(b => {
            b.classList.toggle('active', b.dataset.tab === tabName);
        });
        renderActiveTab();
    };

    window.kbToggleChartOpt = function (opt) {
        if (opt === 'paths') kbState.showSamplePaths = !kbState.showSamplePaths;
        if (opt === 'bracket') kbState.showBracket = !kbState.showBracket;
        if (opt === 'poc') kbState.showPoc = !kbState.showPoc;
        if (opt === 'actual') kbState.showActualLine = !kbState.showActualLine;
        const btnMap = { paths: 'kb-tog-paths', bracket: 'kb-tog-bracket', poc: 'kb-tog-poc', actual: 'kb-tog-actual' };
        const valMap = { paths: kbState.showSamplePaths, bracket: kbState.showBracket, poc: kbState.showPoc, actual: kbState.showActualLine };
        const btn = $(btnMap[opt]);
        if (btn) btn.style.opacity = valMap[opt] ? '1' : '0.45';
        renderStaticChartLayer();
    };

    // -------------------------------------------------------------------------
    // Rendering: Zone 1 (Command Bar), Zone 2 (Watchlist), Zone 3 (Hero)
    // -------------------------------------------------------------------------
    let knobsSynced = false;
    function syncKnobsOnce(cfg) {
        if (knobsSynced || !cfg) return;
        knobsSynced = true;
        if ($('kb-model-mode')) $('kb-model-mode').value = cfg.model_mode || 'two_stage';
        if ($('kb-knob-mode')) $('kb-knob-mode').value = cfg.model_mode || 'two_stage';
        if ($('kb-knob-horizon')) $('kb-knob-horizon').value = cfg.horizon_bars;
        if ($('kb-knob-samples')) $('kb-knob-samples').value = cfg.stage_a_samples;
        if ($('kb-knob-temp')) $('kb-knob-temp').value = cfg.temperature;
        if ($('kb-knob-pdir')) $('kb-knob-pdir').value = cfg.min_consensus;
        if ($('kb-knob-ev')) $('kb-knob-ev').value = cfg.min_net_ev_pct;
        if ($('kb-knob-rr')) $('kb-knob-rr').value = cfg.min_rr_ratio;
    }

    function renderCommandBar() {
        const st = kbState.botState;
        if (!st) return;

        const pill = $('kb-state-pill');
        if (pill) {
            const clsMap = {
                ACTIVE_LIVE: 'state-active',
                ACTIVE_PAPER: 'state-active',
                READY_STANDBY: 'state-ready',
                UNLOADED_FLAT: 'state-warn',
                DAILY_HALTED: 'state-danger',
            };
            pill.className = `kb-state-pill ${clsMap[st.bot_state] || 'state-warn'}`;
            pill.innerHTML = `<span class="kb-dot"></span> ${st.bot_state.replace(/_/g, ' ')}`;
        }

        const loaded = st.model_status?.loaded_models || [];
        const modelChip = $('kb-model-chip');
        if (modelChip) {
            modelChip.textContent = loaded.length
                ? loaded.map(m => `${m.name} (${m.params} · ${m.device})`).join(' + ')
                : (st.warmup_in_progress ? 'Warming up Kronos weights...' : 'No Model Loaded (Fail-Closed FLAT)');
        }

        const eqChip = $('kb-equity-chip');
        if (eqChip && st.account) {
            eqChip.textContent = `${st.execution_mode} · $${st.account.equity_usd} · Slots ${st.account.open_slots}/${st.account.max_slots}`;
        }

        const autoBtn = $('kb-btn-autotrade');
        if (autoBtn) {
            autoBtn.textContent = st.auto_trade ? 'Auto-Trade: ON' : 'Auto-Trade: OFF';
            autoBtn.className = st.auto_trade ? 'kb-btn kb-btn-success' : 'kb-btn';
        }

        const cycleBtn = $('kb-btn-run-cycle');
        if (cycleBtn) {
            const anyLoaded = Boolean(st.model_status?.any_loaded);
            cycleBtn.disabled = !anyLoaded || st.cycle_running;
            cycleBtn.title = anyLoaded ? 'Run multi-path Kronos scan across watchlist' : 'Load a Kronos model first';
        }

        renderScoreboard();
    }

    function renderScoreboard() {
        const st = kbState.botState;
        if (!st) return;
        const sb = st.scoreboard || st.calibration || {};
        const trades = Number(sb.trades_count || 0);
        const wins = Number(sb.wins || 0);
        const losses = Number(sb.losses || 0);
        const be = Number(sb.breakevens || 0);
        const openCount = (st.active_positions || []).length;

        const loopEl = $('kb-sb-loop-status');
        if (loopEl) {
            if (st.bot_state === 'DAILY_HALTED') {
                loopEl.className = 'kb-sb-loop-pill loop-halt';
                loopEl.textContent = 'DAILY HALTED';
            } else if (st.auto_trade && st.bot_state !== 'UNLOADED_FLAT') {
                loopEl.className = 'kb-sb-loop-pill loop-on';
                loopEl.textContent = 'CONTINUOUS PAPER: ACTIVE (15m + 15s)';
            } else if (st.bot_state === 'UNLOADED_FLAT') {
                loopEl.className = 'kb-sb-loop-pill loop-off';
                loopEl.textContent = 'UNLOADED · FLAT';
            } else {
                loopEl.className = 'kb-sb-loop-pill loop-off';
                loopEl.textContent = 'STANDBY · AUTO-TRADE OFF';
            }
        }

        if ($('kb-sb-wins')) $('kb-sb-wins').textContent = `${wins}W`;
        if ($('kb-sb-losses')) $('kb-sb-losses').textContent = `${losses}L`;
        const beEl = $('kb-sb-be');
        if (beEl) {
            beEl.style.display = be > 0 ? 'inline' : 'none';
            beEl.textContent = `${be}BE`;
        }
        if ($('kb-sb-wr')) $('kb-sb-wr').textContent = `${Number(sb.win_rate_pct || 0).toFixed(1)}% WR`;

        const decided = wins + losses;
        const winPct = decided > 0 ? (wins / decided) * 100 : 0;
        const lossPct = decided > 0 ? (losses / decided) * 100 : 0;
        if ($('kb-sb-bar-win')) $('kb-sb-bar-win').style.width = `${winPct.toFixed(1)}%`;
        if ($('kb-sb-bar-loss')) $('kb-sb-bar-loss').style.width = `${lossPct.toFixed(1)}%`;

        const realNum = Number(sb.net_pnl_usd || 0);
        const realEl = $('kb-sb-realized');
        if (realEl) {
            realEl.textContent = fmtUsdSigned(realNum);
            realEl.style.color = realNum > 0 ? '#34d399' : (realNum < 0 ? '#fb7185' : '#cbd5e1');
        }

        const unrealNum = Number(sb.unrealized_pnl_usd || 0);
        const unrealEl = $('kb-sb-unrealized');
        if (unrealEl) {
            unrealEl.textContent = fmtUsdSigned(unrealNum);
            unrealEl.style.color = unrealNum > 0 ? '#34d399' : (unrealNum < 0 ? '#fb7185' : '#cbd5e1');
        }

        const totNum = Number(sb.total_pnl_usd !== undefined ? sb.total_pnl_usd : (realNum + unrealNum));
        const roiNum = Number(sb.return_pct || 0);
        const totEl = $('kb-sb-total');
        if (totEl) {
            totEl.textContent = `${fmtUsdSigned(totNum)} (${roiNum >= 0 ? '+' : ''}${roiNum.toFixed(2)}%)`;
            totEl.style.color = totNum > 0 ? '#34d399' : (totNum < 0 ? '#fb7185' : '#cbd5e1');
        }

        const pfNum = Number(sb.profit_factor || 0);
        const pfEl = $('kb-sb-pf');
        if (pfEl) {
            pfEl.textContent = pfNum.toFixed(2);
            pfEl.style.color = pfNum >= 1.25 ? '#34d399' : (pfNum > 0 && pfNum < 1.0 ? '#fb7185' : '#f8fafc');
        }

        const avgWlEl = $('kb-sb-avg-wl');
        if (avgWlEl) {
            avgWlEl.textContent = `${fmtUsdSigned(sb.avg_win_usd || 0)} / ${fmtUsdSigned(sb.avg_loss_usd || 0)}`;
        }

        const streakEl = $('kb-sb-streak');
        if (streakEl) {
            const s = String(sb.current_streak || '--');
            streakEl.textContent = `${s} · ${trades}T`;
            streakEl.style.color = s.startsWith('W') ? '#34d399' : (s.startsWith('L') ? '#fb7185' : '#cbd5e1');
        }

        const tabBtn = $('kb-tab-positions-btn');
        if (tabBtn) {
            tabBtn.textContent = `1. Paper Trades (${openCount} Open · ${trades} Closed)`;
        }
    }

    function renderDarwinPill(dr) {
        if (!dr || !dr.condition) return '';
        const cond = String(dr.condition).toUpperCase();
        const palette = {
            TREND: { bg: 'rgba(16,185,129,0.16)', fg: '#34d399', bd: 'rgba(16,185,129,0.45)', label: 'TREND' },
            RANGE: { bg: 'rgba(56,189,248,0.16)', fg: '#38bdf8', bd: 'rgba(56,189,248,0.45)', label: 'RANGE' },
            IMPULSE: { bg: 'rgba(245,158,11,0.18)', fg: '#fbbf24', bd: 'rgba(245,158,11,0.45)', label: 'IMPULSE' },
            TOXIC_CHOP: { bg: 'rgba(244,63,94,0.18)', fg: '#fb7185', bd: 'rgba(244,63,94,0.45)', label: 'TOXIC' },
            COOLDOWN: { bg: 'rgba(244,63,94,0.18)', fg: '#fb7185', bd: 'rgba(244,63,94,0.45)', label: 'BENCH' },
        }[cond] || { bg: 'rgba(148,163,184,0.14)', fg: '#94a3b8', bd: 'rgba(148,163,184,0.3)', label: cond };
        const tip = `Darwin 1st-Defense: ${dr.stage || ''} · ${dr.effective_cell || cond} (score ${dr.opportunity_score || '0'})`;
        return `<span title="${tip}" style="display:inline-block;margin-left:5px;padding:1px 5px;border-radius:4px;font-size:9px;font-weight:700;letter-spacing:0.3px;background:${palette.bg};color:${palette.fg};border:1px solid ${palette.bd};vertical-align:middle;">${palette.label}</span>`;
    }

    function renderWatchlist() {
        const host = $('kb-watchlist-body');
        if (!host) return;
        const rows = kbState.botState?.watchlist || [];
        if (!rows.length) {
            host.innerHTML = '<div style="padding:16px;color:#64748b;font-size:12px;">Awaiting bot state...</div>';
            return;
        }
        const dd = kbState.botState?.darwin_defense;
        const darwinBanner = dd && dd.enabled
            ? `<div class="kb-mono" style="padding:6px 10px;font-size:10px;color:#94a3b8;background:rgba(15,23,42,0.75);border-bottom:1px solid rgba(51,65,85,0.65);display:flex;justify-content:space-between;align-items:center;">
                    <span style="color:${dd.source === 'DARWIN_DYNAMIC' ? '#34d399' : '#38bdf8'};font-weight:700;">🧬 DARWIN 1ST-DEFENSE (${dd.source === 'DARWIN_DYNAMIC' ? 'DYNAMIC' : 'SHIELD'})</span>
                    <span>${dd.selected_count} OK · <span style="color:#fb7185;">${dd.blocked_count} Toxic Shielded</span></span>
               </div>`
            : '';

        host.innerHTML = darwinBanner + rows.map((r, idx) => {
            const isAct = r.symbol === kbState.activeSymbol;
            const dirCls = r.direction === 'LONG' ? 'kb-badge-long' : (r.direction === 'SHORT' ? 'kb-badge-short' : 'kb-badge-flat');
            let statusBadge = `<span class="kb-badge kb-badge-veto">${r.veto_reason}</span>`;
            if (r.in_position) statusBadge = '<span class="kb-badge kb-badge-pos">IN POS</span>';
            else if (r.qualified) statusBadge = `<span class="kb-badge kb-badge-qual">#${idx + 1} QUALIFIED</span>`;

            let pinBadge = '';
            if (r.qualified_pin && Number(r.qualified_pin.remaining_sec) > 0) {
                const remMin = Math.max(1, Math.floor(Number(r.qualified_pin.remaining_sec) / 60));
                const rh = Math.floor(remMin / 60);
                const rm = remMin % 60;
                const remTxt = rh > 0 ? `${rh}h ${rm}m` : `${rm}m`;
                pinBadge = `<span class="kb-badge" style="background:rgba(168,85,247,0.18);color:#e9d5ff;border:1px solid rgba(168,85,247,0.5);" title="Pinned #QUALIFIED H+12 tracker (${r.qualified_pin.direction} @ $${fmtNum(r.qualified_pin.spot_price)}) · stays on list for 13h">📌 TRACK ${remTxt}</span>`;
            }

            const isQualLive = Boolean(r.qualified || r.qualified_pin);
            const liveDot = isQualLive
                ? `<span data-kb-live-dot="${r.symbol}" title="Real-time Binance price feed (QUALIFIED)" style="display:inline-block;width:6px;height:6px;border-radius:50%;background:#10b981;margin-right:4px;box-shadow:0 0 6px #10b981;vertical-align:middle;transition:opacity 180ms ease;"></span>`
                : '';
            const priceAttr = `data-kb-live-price="${r.symbol}"`;
            const priceColor = isQualLive ? '#cbd5e1' : '#64748b';
            const darwinPill = renderDarwinPill(r.darwin_regime);

            return `
                <div class="kb-wl-row ${isAct ? 'active' : ''}" onclick="selectPureKronosSymbol('${r.symbol}')">
                    <div>
                        <div class="kb-wl-sym kb-mono">${r.symbol.replace('USDT', '')}${darwinPill}</div>
                        <div class="kb-mono" style="font-size:10px;color:${priceColor};">${liveDot}<span ${priceAttr}>$${fmtNum(r.spot_price)}</span></div>
                    </div>
                    <div class="kb-wl-metrics kb-mono">
                        <div>P(dir) ${Number(r.p_dir || 0).toFixed(2)} · P(TP) ${Number(r.p_tp || 0).toFixed(2)}</div>
                        <div>EV ${fmtPct(r.ev_net_pct)} · R:R ${Number(r.rr_ratio || 0).toFixed(2)}</div>
                    </div>
                    <div style="display:flex;flex-direction:column;align-items:flex-end;gap:4px;">
                        <span class="kb-badge ${dirCls}">${r.direction}</span>
                        ${statusBadge}
                        ${pinBadge}
                    </div>
                </div>
            `;
        }).join('');
        syncQualifiedLivePrices(rows);
    }

    let _kbLiveWs = null;
    let _kbQualifiedSyms = new Set();

    function ensureSharedMiniTickerWs(extraSym) {
        if (extraSym) _kbQualifiedSyms.add(String(extraSym).toUpperCase());
        if (!kbState.visible) return;
        if (_kbLiveWs && (_kbLiveWs.readyState === WebSocket.OPEN || _kbLiveWs.readyState === WebSocket.CONNECTING)) {
            return;
        }
        try {
            const ws = new WebSocket('wss://fstream.binance.com/ws/!miniTicker@arr');
            _kbLiveWs = ws;
            ws.onmessage = (evt) => {
                if (!kbState.visible) return;
                let tickers;
                try { tickers = JSON.parse(evt.data); } catch (_) { return; }
                if (!Array.isArray(tickers)) return;
                const activeSym = String(kbState.activeSymbol || '').toUpperCase();
                for (let i = 0; i < tickers.length; i++) {
                    const t = tickers[i];
                    if (!t || !t.s) continue;
                    if (t.s === activeSym && t.c) {
                        applyLivePriceTick(t.s, Number(t.c));
                    }
                    if (!_kbQualifiedSyms.has(t.s)) continue;
                    const priceEl = document.querySelector(`[data-kb-live-price="${t.s}"]`);
                    if (priceEl && t.c) {
                        priceEl.textContent = `$${fmtNum(Number(t.c))}`;
                    }
                    const dotEl = document.querySelector(`[data-kb-live-dot="${t.s}"]`);
                    if (dotEl) {
                        dotEl.style.opacity = '0.35';
                        setTimeout(() => { dotEl.style.opacity = '1'; }, 160);
                    }
                }
            };
            ws.onclose = () => {
                if (_kbLiveWs === ws) _kbLiveWs = null;
            };
            ws.onerror = () => {
                try { ws.close(); } catch (_) {}
            };
        } catch (_) {}
    }

    function syncQualifiedLivePrices(rows) {
        // Track all watchlist symbols + active symbol on one single shared WebSocket stream (zero redundant feeds)
        const nextSyms = new Set((rows || []).map((r) => r.symbol).filter(Boolean));
        if (kbState.activeSymbol) nextSyms.add(String(kbState.activeSymbol).toUpperCase());
        _kbQualifiedSyms = nextSyms;

        if (nextSyms.size === 0) {
            if (_kbLiveWs) {
                try { _kbLiveWs.close(); } catch (_) {}
                _kbLiveWs = null;
            }
            return;
        }
        ensureSharedMiniTickerWs(kbState.activeSymbol);
    }

    function renderHeroCard() {
        const det = kbState.symbolDetail;
        const ev = det?.evaluation;
        const sym = kbState.activeSymbol;

        const titleEl = $('kb-hero-title');
        if (titleEl) {
            const lastBar = det?.last_closed_bar_utc ? `Last closed 1h: ${det.last_closed_bar_utc} UTC` : 'No closed bar loaded';
            const srcMap = {
                SHARED_CACHE_HIT: 'SHARED LIVE',
                SHARED_SUPERSET_HIT: 'SHARED LIVE (ZERO-REST)',
                LIVE_BINANCE_FETCH: 'LIVE BINANCE',
                DISK_FALLBACK: 'CACHED',
            };
            const srcTag = det?.data_source ? ` · ${srcMap[det.data_source] || det.data_source}` : '';
            const darwinPill = renderDarwinPill(det?.darwin_regime);
            titleEl.innerHTML = `${sym}${darwinPill} · ${lastBar}<span style="color:#38bdf8;font-weight:600;">${srcTag}</span>`;
        }

        const verdictEl = $('kb-hero-verdict');
        const provEl = $('kb-hero-provenance');
        const orderBtn = $('kb-btn-paper-ticket');

        // Auto-adaptive independent visual-only POC readout (1h→24h, 15m→12h, 1m→4h)
        const poc = kbState.replayData ? kbState.replayData.independent_poc : det?.independent_poc;
        const pocLblEl = $('kb-lbl-poc');
        const pocValEl = $('kb-val-poc');
        const pocRelEl = $('kb-val-poc-rel');
        const pocBoxEl = $('kb-box-poc');
        if (poc && Number(poc.poc) > 0) {
            const winLbl = poc.window_label || '24H (1H)';
            if (pocLblEl) pocLblEl.textContent = `POC · ${winLbl}`;
            const distPct = Number(poc.spot_vs_poc_pct || 0);
            if (pocValEl) {
                pocValEl.textContent = `$${fmtNum(poc.poc)} (${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%)`;
            }
            const rel = String(poc.relation || 'Visual ref only');
            if (pocRelEl) {
                pocRelEl.textContent = rel;
                if (rel.includes('CROSSING ABOVE') || rel.includes('LAUNCHING ABOVE') || rel.includes('AWAY ABOVE')) {
                    pocRelEl.style.color = '#34d399';
                } else if (rel.includes('CROSSING BELOW') || rel.includes('REJECTING BELOW') || rel.includes('AWAY BELOW')) {
                    pocRelEl.style.color = '#fb7185';
                } else if (rel.includes('TOWARD POC') || rel.includes('AT POC')) {
                    pocRelEl.style.color = '#e879f9';
                } else {
                    pocRelEl.style.color = '#94a3b8';
                }
            }
            if (pocBoxEl) {
                pocBoxEl.title = `Independent ${winLbl} (${poc.bars_used || 0} bars) | POC $${fmtNum(poc.poc)} | VAH $${fmtNum(poc.vah)} | VAL $${fmtNum(poc.val)} | Forecast p50 vs POC: ${poc.forecast_vs_poc_pct ?? '--'}% (visual only)`;
            }
        } else {
            if (pocLblEl) pocLblEl.textContent = 'Indep. POC';
            if (pocValEl) pocValEl.textContent = '--';
            if (pocRelEl) {
                pocRelEl.textContent = 'Visual ref only';
                pocRelEl.style.color = '#94a3b8';
            }
            if (pocBoxEl) {
                pocBoxEl.title = 'Auto-adaptive independent Volume Profile POC (1h→24h, 15m→12h, 1m→4h; visual reference only — does not alter Kronos AI signals)';
            }
        }

        if (!ev) {
            if (verdictEl) { verdictEl.className = 'kb-badge kb-badge-flat'; verdictEl.textContent = 'IDLE · AWAITING SCAN'; }
            if (provEl) provEl.textContent = 'Provenance: UNLOADED / IDLE';
            ['kb-val-pdir', 'kb-val-ptp', 'kb-val-ev', 'kb-val-rr', 'kb-val-disp', 'kb-val-age'].forEach(id => {
                if ($(id)) $(id).textContent = '--';
            });
            if ($('kb-gates-row')) $('kb-gates-row').innerHTML = '<span class="kb-gate-pill">Load Kronos model &amp; run scan cycle to evaluate 6 gates</span>';
            if (orderBtn) {
                orderBtn.disabled = true;
                orderBtn.title = 'Run a Pure Kronos scan cycle first';
            }
            return;
        }

        const dirCls = ev.qualified
            ? (ev.direction === 'LONG' ? 'kb-badge-long' : 'kb-badge-short')
            : 'kb-badge-flat';
        if (verdictEl) {
            verdictEl.className = `kb-badge ${dirCls}`;
            verdictEl.textContent = ev.qualified ? `QUALIFIED ${ev.direction}` : `NO TRADE (${ev.veto_reason})`;
        }

        if (provEl) {
            const models = (ev.model_ids || []).join(' + ') || 'none';
            const staleTag = ev.stale ? ' · STALE' : '';
            provEl.textContent = `Source: ${ev.provenance} (${models})${staleTag}`;
            provEl.style.color = ev.provenance === 'NEURAL' && !ev.stale ? '#34d399' : '#fbbf24';
        }

        if ($('kb-val-pdir')) $('kb-val-pdir').textContent = `${(Number(ev.p_dir) * 100).toFixed(1)}% (${ev.direction})`;
        if ($('kb-val-ptp')) {
            const fp = ev.first_passage;
            $('kb-val-ptp').textContent = fp ? `${(Number(fp.p_tp) * 100).toFixed(0)}% / ${(Number(fp.p_sl) * 100).toFixed(0)}%` : '--';
        }
        if ($('kb-val-ev')) {
            const evVal = ev.first_passage ? Number(ev.first_passage.ev_net_pct) : 0;
            $('kb-val-ev').textContent = ev.first_passage ? fmtPct(evVal) : '--';
            $('kb-val-ev').style.color = evVal > 0 ? '#34d399' : '#f87171';
        }
        if ($('kb-val-rr')) $('kb-val-rr').textContent = `${Number(ev.rr_ratio || 0).toFixed(2)}:1`;
        if ($('kb-val-disp')) $('kb-val-disp').textContent = Number(ev.dispersion_ratio || 0).toFixed(2);
        if ($('kb-val-age')) {
            $('kb-val-age').textContent = `${ev.age_sec}s / ${ev.ttl_sec}s`;
            $('kb-val-age').style.color = ev.stale ? '#f87171' : (ev.age_sec > ev.ttl_sec * 0.7 ? '#fbbf24' : '#34d399');
        }

        const gatesEl = $('kb-gates-row');
        if (gatesEl) {
            gatesEl.innerHTML = (ev.gates || []).map(g => `
                <span class="kb-gate-pill ${g.passed ? 'pass' : 'fail'}" title="${g.detail}">
                    ${g.passed ? '✓' : '✕'} ${g.name}
                </span>
            `).join('');
        }

        if (orderBtn) {
            const canExec = Boolean(ev.qualified && ev.provenance === 'NEURAL' && !ev.stale);
            orderBtn.disabled = !canExec;
            orderBtn.textContent = canExec
                ? `Execute Paper ${ev.direction} Ticket (${ev.symbol})`
                : `Paper Ticket Blocked (${ev.stale ? 'STALE' : ev.veto_reason})`;
            orderBtn.title = canExec
                ? `Entry ${ev.entry_price} | SL ${ev.stop_loss} | TP ${ev.take_profit}`
                : `Blocked: ${ev.stale ? 'Signal expired past TTL' : ev.veto_reason}`;
        }
    }

    // -------------------------------------------------------------------------
    // Rendering: Zone 4 Layered Canvas (Real Candles + Real Quantile Cone + Bracket)
    // -------------------------------------------------------------------------
    function setChartOverlay(state, message) {
        const el = $('kb-chart-overlay');
        if (!el) return;
        if (state === 'hidden') {
            el.classList.remove('visible');
            el.textContent = '';
        } else {
            el.classList.add('visible');
            el.innerHTML = `<div style="font-weight:700;color:${state === 'error' ? '#f87171' : '#38bdf8'};">${state.toUpperCase()}</div><div>${message}</div>`;
        }
    }

    function renderStaticChartLayer() {
        const canvas = $('kb-canvas-static');
        const host = $('kb-canvas-host');
        if (!canvas || !host) return;

        const dpr = window.devicePixelRatio || 1;
        const w = host.clientWidth || 760;
        const h = host.clientHeight || 360;
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);

        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, w, h);

        const activeSource = kbState.replayData
            ? {
                candles: kbState.replayData.historical_candles || [],
                actuals: kbState.replayData.actual_candles || [],
                ev: kbState.replayData.evaluation,
                poc: kbState.replayData.independent_poc || null,
            }
            : {
                candles: kbState.symbolDetail?.candles || [],
                actuals: [],
                ev: kbState.symbolDetail?.evaluation,
                poc: kbState.symbolDetail?.independent_poc || null,
            };

        const candles = activeSource.candles.slice(-84);
        const ev = activeSource.ev;
        const pocInfo = activeSource.poc;
        const pocPrice = (kbState.showPoc && pocInfo && Number(pocInfo.poc) > 0) ? Number(pocInfo.poc) : NaN;
        const rawCone = (ev && Array.isArray(ev.cone)) ? ev.cone : [];
        const actuals = activeSource.actuals || [];

        if (!candles.length) {
            setChartOverlay('empty', 'No closed candles available for this symbol.');
            return;
        }

        const parseUtcSec = (iso) => {
            if (!iso) return NaN;
            const s = String(iso).trim();
            const norm = /[zZ]|[+-]\d{2}:?\d{2}$/.test(s) ? s : `${s.replace(' ', 'T')}Z`;
            const ms = Date.parse(norm);
            return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
        };

        const isSubHourlyLive = !kbState.replayData && (kbState.chartTf === '1m' || kbState.chartTf === '15m');
        const chartBarSec = kbState.chartTf === '1m' ? 60 : (kbState.chartTf === '15m' ? 900 : 3600);

        // Build timestamp-aligned projection for 1m / 15m so users can diagnose actual 1m price vs Kronos 1h prediction!
        let cone = rawCone;
        let elapsedOverlay = []; // [{ idx, p10, p25, p50, p75, p90 }] behind already-printed 1m/15m bars
        let projectedPaths = []; // interpolated sample paths on 1m/15m
        let horizonLabel = rawCone.length ? `H+${rawCone.length}` : '';

        if (isSubHourlyLive && rawCone.length > 0 && ev) {
            const firstConeSec = parseUtcSec(rawCone[0].timestamp);
            const anchorPrice = Number(ev.spot_price || candles[candles.length - 1].close);
            if (Number.isFinite(firstConeSec) && Number.isFinite(anchorPrice) && anchorPrice > 0) {
                const anchorSec = firstConeSec - 3600;
                const nodes = [{
                    t: anchorSec,
                    p10: anchorPrice, p25: anchorPrice, p50: anchorPrice, p75: anchorPrice, p90: anchorPrice,
                }];
                rawCone.forEach((pt, idx) => {
                    const tSec = parseUtcSec(pt.timestamp);
                    nodes.push({
                        t: Number.isFinite(tSec) ? tSec : (firstConeSec + idx * 3600),
                        p10: Number(pt.p10), p25: Number(pt.p25), p50: Number(pt.p50), p75: Number(pt.p75), p90: Number(pt.p90),
                    });
                });

                const interpConeAt = (tSec) => {
                    if (tSec < nodes[0].t || tSec > nodes[nodes.length - 1].t) return null;
                    for (let i = 0; i < nodes.length - 1; i++) {
                        const a = nodes[i], b = nodes[i + 1];
                        if (tSec >= a.t && tSec <= b.t) {
                            const frac = b.t > a.t ? (tSec - a.t) / (b.t - a.t) : 0;
                            return {
                                p10: a.p10 + (b.p10 - a.p10) * frac,
                                p25: a.p25 + (b.p25 - a.p25) * frac,
                                p50: a.p50 + (b.p50 - a.p50) * frac,
                                p75: a.p75 + (b.p75 - a.p75) * frac,
                                p90: a.p90 + (b.p90 - a.p90) * frac,
                            };
                        }
                    }
                    return null;
                };

                // 1) Elapsed corridor behind already-printed live 1m/15m candles since forecast anchor
                candles.forEach((c, idx) => {
                    const pt = interpConeAt(Number(c.time));
                    if (pt) elapsedOverlay.push({ idx, ...pt });
                });

                // 2) Forward interpolated cone (+30m on 1m chart, +3h on 15m chart)
                const fwdSteps = kbState.chartTf === '1m' ? 30 : 12;
                const lastBarSec = Number(candles[candles.length - 1].time || Math.floor(Date.now() / 1000));
                const fwdCone = [];
                for (let s = 1; s <= fwdSteps; s++) {
                    const tSec = lastBarSec + s * chartBarSec;
                    const pt = interpConeAt(tSec);
                    if (pt) fwdCone.push(pt);
                }
                if (fwdCone.length > 0) {
                    cone = fwdCone;
                    horizonLabel = kbState.chartTf === '1m' ? `+${fwdCone.length}m` : `+${(fwdCone.length * 15) / 60}h`;
                    // Interpolate sampled paths on the exact same forward timestamps
                    if (Array.isArray(ev.sample_close_paths)) {
                        projectedPaths = ev.sample_close_paths.map((rawPath) => {
                            const pNodes = [{ t: anchorSec, v: anchorPrice }];
                            rawPath.forEach((val, idx) => {
                                pNodes.push({ t: nodes[idx + 1] ? nodes[idx + 1].t : (firstConeSec + idx * 3600), v: Number(val) });
                            });
                            const out = [];
                            for (let s = 1; s <= fwdCone.length; s++) {
                                const tSec = lastBarSec + s * chartBarSec;
                                let val = null;
                                for (let i = 0; i < pNodes.length - 1; i++) {
                                    if (tSec >= pNodes[i].t && tSec <= pNodes[i + 1].t) {
                                        const frac = pNodes[i + 1].t > pNodes[i].t ? (tSec - pNodes[i].t) / (pNodes[i + 1].t - pNodes[i].t) : 0;
                                        val = pNodes[i].v + (pNodes[i + 1].v - pNodes[i].v) * frac;
                                        break;
                                    }
                                }
                                if (val !== null) out.push(val);
                            }
                            return out;
                        }).filter(p => p.length > 0);
                    }
                } else {
                    // Forecast expired past its 12h window -> still show raw cone labeled EXPIRED
                    horizonLabel = `EXPIRED (${rawCone.length}h)`;
                }
            }
        }

        const padL = 12, padR = 74, padT = 18, padB = 26;
        const chartW = Math.max(100, w - padL - padR);
        const chartH = Math.max(100, h - padT - padB);
        const horizonCount = Math.max(cone.length, actuals.length, 12);
        const totalSlots = candles.length + horizonCount + 2;
        const xZoom = Math.max(0.35, Math.min(8.0, kbState.xZoom || 1.0));
        const stepX = (chartW / totalSlots) * xZoom;

        // Compute strict price bounds across real candles, real cone, actuals, and bracket
        let minP = Infinity, maxP = -Infinity;
        candles.forEach(c => { if (c.low < minP) minP = c.low; if (c.high > maxP) maxP = c.high; });
        elapsedOverlay.forEach(pt => {
            if (pt.p10 < minP) minP = pt.p10;
            if (pt.p90 > maxP) maxP = pt.p90;
        });
        cone.forEach(pt => {
            const lo = Number(pt.p10), hi = Number(pt.p90);
            if (lo < minP) minP = lo;
            if (hi > maxP) maxP = hi;
        });
        actuals.forEach(c => { if (c.low < minP) minP = c.low; if (c.high > maxP) maxP = c.high; });
        if (kbState.showBracket && ev && ev.direction !== 'FLAT') {
            [ev.entry_price, ev.stop_loss, ev.take_profit].forEach(v => {
                const n = Number(v);
                if (n > 0) { if (n < minP) minP = n; if (n > maxP) maxP = n; }
            });
        }
        // Smart Y-bounds expansion for independent POC (prevents squishing zoomed 1m/15m candles)
        if (Number.isFinite(pocPrice)) {
            const rawSpan = Math.max(maxP - minP, minP * 0.004);
            const refPrice = Number(candles[candles.length - 1].close || pocPrice);
            const includePoc = (!isSubHourlyLive && refPrice > 0 && Math.abs(pocPrice - refPrice) / refPrice <= 0.15)
                || (isSubHourlyLive && pocPrice >= minP - rawSpan * 1.5 && pocPrice <= maxP + rawSpan * 1.5);
            if (includePoc) {
                if (pocPrice < minP) minP = pocPrice;
                if (pocPrice > maxP) maxP = pocPrice;
            }
        }
        const baseSpan = Math.max(maxP - minP, minP * 0.004) * 1.16;
        const baseMid = (maxP + minP) * 0.5;
        const yZoom = Math.max(0.15, Math.min(12.0, kbState.yZoom || 1.0));
        const zoomedSpan = baseSpan / yZoom;
        const panOffset = (kbState.yPanFrac || 0) * zoomedSpan;
        minP = baseMid - zoomedSpan * 0.5 + panOffset;
        maxP = baseMid + zoomedSpan * 0.5 + panOffset;

        const yOf = (price) => padT + ((maxP - price) / (maxP - minP)) * chartH;
        const xOf = (idx) => (padL + chartW) - (totalSlots - (idx + 0.5) - (kbState.xPanSlots || 0)) * stepX;

        kbState.layoutMeta = { padL, padR, padT, padB, chartW, chartH, minP, maxP, stepX, totalSlots, candles, cone, w, h };

        // Grid + right price axis
        ctx.strokeStyle = 'rgba(30, 41, 59, 0.7)';
        ctx.lineWidth = 1;
        ctx.font = '10.5px JetBrains Mono, monospace';
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'left';
        for (let i = 0; i <= 5; i++) {
            const p = minP + ((maxP - minP) * i) / 5;
            const y = yOf(p);
            ctx.beginPath();
            ctx.moveTo(padL, y);
            ctx.lineTo(padL + chartW, y);
            ctx.stroke();
            ctx.fillText(fmtNum(p, 2), padL + chartW + 6, y + 3);
        }

        // Clip chart content strictly to plot region so zoomed/panned bars never bleed over axes
        ctx.save();
        ctx.beginPath();
        ctx.rect(padL, padT, chartW, chartH);
        ctx.clip();

        // Elapsed Kronos prediction corridor behind already-printed live 1m/15m candles (live diagnostic overlay!)
        if (elapsedOverlay.length >= 2) {
            ctx.beginPath();
            elapsedOverlay.forEach((pt, i) => {
                const x = xOf(pt.idx), y = yOf(pt.p90);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            for (let i = elapsedOverlay.length - 1; i >= 0; i--) {
                ctx.lineTo(xOf(elapsedOverlay[i].idx), yOf(elapsedOverlay[i].p10));
            }
            ctx.closePath();
            ctx.fillStyle = 'rgba(56, 189, 248, 0.10)';
            ctx.fill();

            ctx.save();
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
            ctx.lineWidth = 1.6;
            ctx.setLineDash([4, 3]);
            ctx.beginPath();
            elapsedOverlay.forEach((pt, i) => {
                const x = xOf(pt.idx), y = yOf(pt.p50);
                if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
            });
            ctx.stroke();
            ctx.restore();
        }

        // Divider between historical closed bars and forecast horizon
        const splitX = xOf(candles.length - 0.5);
        ctx.save();
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(splitX, padT);
        ctx.lineTo(splitX, padT + chartH);
        ctx.stroke();
        ctx.restore();

        // Draw real closed candlesticks
        const bodyW = Math.max(2, stepX * 0.62);
        candles.forEach((c, i) => {
            const x = xOf(i);
            const up = c.close >= c.open;
            const col = up ? '#10b981' : '#f43f5e';
            ctx.strokeStyle = col;
            ctx.fillStyle = col;
            ctx.beginPath();
            ctx.moveTo(x, yOf(c.high));
            ctx.lineTo(x, yOf(c.low));
            ctx.stroke();
            const top = yOf(Math.max(c.open, c.close));
            const bot = yOf(Math.min(c.open, c.close));
            ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(1.5, bot - top));
        });

        // Draw REAL Kronos multi-path quantile cone (p10-p90 outer, p25-p75 inner, p50 median)
        const qPin = kbState.replayData ? null : (kbState.symbolDetail?.qualified_pin || null);
        if (cone.length > 0) {
            const lastElapsed = elapsedOverlay.length > 0 ? elapsedOverlay[elapsedOverlay.length - 1] : null;
            const lastX = xOf(candles.length - 1);
            const anchorY50 = lastElapsed ? yOf(lastElapsed.p50) : yOf(candles[candles.length - 1].close);
            const anchorY90 = lastElapsed ? yOf(lastElapsed.p90) : anchorY50;
            const anchorY10 = lastElapsed ? yOf(lastElapsed.p10) : anchorY50;
            const anchorY75 = lastElapsed ? yOf(lastElapsed.p75) : anchorY50;
            const anchorY25 = lastElapsed ? yOf(lastElapsed.p25) : anchorY50;

            // Outer p10-p90 polygon
            ctx.beginPath();
            ctx.moveTo(lastX, anchorY90);
            cone.forEach((pt, i) => ctx.lineTo(xOf(candles.length + i), yOf(Number(pt.p90))));
            for (let i = cone.length - 1; i >= 0; i--) ctx.lineTo(xOf(candles.length + i), yOf(Number(cone[i].p10)));
            ctx.lineTo(lastX, anchorY10);
            ctx.closePath();
            ctx.fillStyle = 'rgba(56, 189, 248, 0.14)';
            ctx.fill();

            // Inner p25-p75 polygon
            ctx.beginPath();
            ctx.moveTo(lastX, anchorY75);
            cone.forEach((pt, i) => ctx.lineTo(xOf(candles.length + i), yOf(Number(pt.p75))));
            for (let i = cone.length - 1; i >= 0; i--) ctx.lineTo(xOf(candles.length + i), yOf(Number(cone[i].p25)));
            ctx.lineTo(lastX, anchorY25);
            ctx.closePath();
            ctx.fillStyle = 'rgba(56, 189, 248, 0.24)';
            ctx.fill();

            // Individual sampled paths (real Kronos rollouts)
            const pathsToDraw = projectedPaths.length > 0
                ? projectedPaths
                : (ev && Array.isArray(ev.sample_close_paths) ? ev.sample_close_paths : []);
            if (kbState.showSamplePaths && pathsToDraw.length > 0) {
                ctx.strokeStyle = 'rgba(250, 204, 21, 0.24)';
                ctx.lineWidth = 1;
                pathsToDraw.forEach(path => {
                    ctx.beginPath();
                    ctx.moveTo(lastX, anchorY50);
                    path.forEach((p, i) => ctx.lineTo(xOf(candles.length + i), yOf(Number(p))));
                    ctx.stroke();
                });
            }

            // Bold p50 median line
            ctx.strokeStyle = '#38bdf8';
            ctx.lineWidth = 2.2;
            ctx.beginPath();
            ctx.moveTo(lastX, anchorY50);
            cone.forEach((pt, i) => ctx.lineTo(xOf(candles.length + i), yOf(Number(pt.p50))));
            ctx.stroke();

            // Horizon vertical time-stop line
            const endX = xOf(candles.length + cone.length - 1);
            ctx.save();
            ctx.strokeStyle = 'rgba(250, 204, 21, 0.45)';
            ctx.setLineDash([3, 3]);
            ctx.beginPath();
            ctx.moveTo(endX, padT);
            ctx.lineTo(endX, padT + chartH);
            ctx.stroke();
            ctx.fillStyle = '#facc15';
            ctx.fillText(horizonLabel || `H+${cone.length}`, endX - 18, padT + 11);
            ctx.restore();
        }

        // Draw Frozen 13h #QUALIFIED H+12 Prediction Overlay + THICK Actual-Price Comparison Line
        if (qPin && Array.isArray(qPin.cone) && qPin.cone.length > 0 && candles.length > 0) {
            const pinNodes = [];
            const pinAnchorSec = Number(qPin.anchor_time_sec || Math.floor(Number(qPin.pinned_at_ms || 0) / 1000));
            const pinAnchorPrice = Number(qPin.spot_price || qPin.entry_price || candles[candles.length - 1].close);
            if (Number.isFinite(pinAnchorSec) && Number.isFinite(pinAnchorPrice) && pinAnchorPrice > 0) {
                pinNodes.push({ t: pinAnchorSec, p10: pinAnchorPrice, p50: pinAnchorPrice, p90: pinAnchorPrice });
            }
            qPin.cone.forEach((pt, idx) => {
                const tSec = parseUtcSec(pt.timestamp);
                const tUse = Number.isFinite(tSec) ? tSec : (pinAnchorSec + (idx + 1) * 3600);
                pinNodes.push({ t: tUse, p10: Number(pt.p10), p50: Number(pt.p50), p90: Number(pt.p90) });
            });

            const lastBarT = Number(candles[candles.length - 1].time || Math.floor(Date.now() / 1000));
            const xOfTime = (tSec) => {
                if (tSec <= candles[0].time) {
                    const deltaSlots = (candles[0].time - tSec) / Math.max(60, chartBarSec);
                    return xOf(-deltaSlots);
                }
                if (tSec >= lastBarT) {
                    const deltaSlots = (tSec - lastBarT) / Math.max(60, chartBarSec);
                    return xOf(candles.length - 1 + deltaSlots);
                }
                for (let i = 0; i < candles.length - 1; i++) {
                    const tA = Number(candles[i].time), tB = Number(candles[i + 1].time);
                    if (tSec >= tA && tSec <= tB) {
                        const frac = tB > tA ? (tSec - tA) / (tB - tA) : 0;
                        return xOf(i + frac);
                    }
                }
                return xOf(candles.length - 1);
            };

            const interpPinP50 = (tSec) => {
                if (pinNodes.length < 2) return null;
                if (tSec < pinNodes[0].t || tSec > pinNodes[pinNodes.length - 1].t) return null;
                for (let i = 0; i < pinNodes.length - 1; i++) {
                    const a = pinNodes[i], b = pinNodes[i + 1];
                    if (tSec >= a.t && tSec <= b.t) {
                        const frac = b.t > a.t ? (tSec - a.t) / (b.t - a.t) : 0;
                        return a.p50 + (b.p50 - a.p50) * frac;
                    }
                }
                return null;
            };

            // 1) Draw frozen #QUALIFIED H+12 p50 predicted trajectory (bright dashed gold-amber)
            if (pinNodes.length >= 2) {
                ctx.save();
                ctx.strokeStyle = 'rgba(250, 204, 21, 0.90)';
                ctx.lineWidth = 2.0;
                ctx.setLineDash([6, 4]);
                ctx.beginPath();
                pinNodes.forEach((nd, i) => {
                    const px = xOfTime(nd.t), py = yOf(nd.p50);
                    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
                });
                ctx.stroke();
                ctx.setLineDash([]);
                ctx.restore();
            }

            // 2) Draw THICK bright-white ACTUAL PRICE line from pin anchor through latest actual candle + live price
            if (kbState.showActualLine && Number.isFinite(pinAnchorSec)) {
                const actualPts = [];
                if (Number.isFinite(pinAnchorPrice) && pinAnchorPrice > 0) {
                    actualPts.push({ x: xOfTime(pinAnchorSec), y: yOf(pinAnchorPrice), p: pinAnchorPrice, t: pinAnchorSec });
                }
                candles.forEach((c, idx) => {
                    const ct = Number(c.time);
                    if (ct >= pinAnchorSec) {
                        actualPts.push({ x: xOf(idx), y: yOf(c.close), p: Number(c.close), t: ct });
                    }
                });
                if (Number.isFinite(kbState.livePrice) && kbState.livePrice > 0) {
                    const liveNowSec = Math.floor(Date.now() / 1000);
                    actualPts.push({
                        x: kbState.formingCandle ? xOf(candles.length) : xOf(candles.length - 0.15),
                        y: yOf(kbState.livePrice),
                        p: Number(kbState.livePrice),
                        t: liveNowSec,
                    });
                }

                if (actualPts.length >= 2) {
                    ctx.save();
                    ctx.lineJoin = 'round';
                    ctx.lineCap = 'round';
                    // Dark casing for crisp contrast over green/red candles & cyan cone
                    ctx.strokeStyle = 'rgba(7, 11, 20, 0.85)';
                    ctx.lineWidth = 5.6;
                    ctx.beginPath();
                    actualPts.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
                    ctx.stroke();

                    // Thick bright-white actual price line
                    ctx.strokeStyle = '#ffffff';
                    ctx.lineWidth = 3.2;
                    ctx.beginPath();
                    actualPts.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
                    ctx.stroke();

                    // Delta badge: ACTUAL vs PRED p50 at current time
                    const lastPt = actualPts[actualPts.length - 1];
                    const predNow = interpPinP50(Math.min(lastPt.t, pinNodes[pinNodes.length - 1].t));
                    if (predNow && predNow > 0) {
                        const diffPct = ((lastPt.p - predNow) / predNow) * 100;
                        const deltaLbl = `ACTUAL $${fmtNum(lastPt.p, 2)} vs PRED $${fmtNum(predNow, 2)} (${diffPct >= 0 ? '+' : ''}${diffPct.toFixed(2)}%)`;
                        ctx.font = 'bold 10px JetBrains Mono, monospace';
                        const dw = ctx.measureText(deltaLbl).width + 12;
                        const dx = Math.max(padL + 8, Math.min(padL + chartW - dw - 8, padL + 8));
                        const dy = padT + 26;
                        ctx.fillStyle = 'rgba(11, 18, 32, 0.92)';
                        ctx.strokeStyle = '#ffffff';
                        ctx.lineWidth = 1;
                        ctx.fillRect(dx, dy, dw, 16);
                        ctx.strokeRect(dx, dy, dw, 16);
                        ctx.fillStyle = '#ffffff';
                        ctx.textAlign = 'left';
                        ctx.fillText(deltaLbl, dx + 6, dy + 11.5);
                    }
                    ctx.restore();
                }
            }
        } else if (kbState.showActualLine && elapsedOverlay.length >= 2) {
            // Even on non-pinned 1m/15m live charts, draw thick bright-white actual close line over elapsed cone
            ctx.save();
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';
            const startIdx = elapsedOverlay[0].idx;
            const pts = [];
            for (let i = startIdx; i < candles.length; i++) {
                pts.push({ x: xOf(i), y: yOf(candles[i].close) });
            }
            if (Number.isFinite(kbState.livePrice) && kbState.livePrice > 0) {
                pts.push({
                    x: kbState.formingCandle ? xOf(candles.length) : xOf(candles.length - 0.15),
                    y: yOf(kbState.livePrice),
                });
            }
            if (pts.length >= 2) {
                ctx.strokeStyle = 'rgba(7, 11, 20, 0.85)';
                ctx.lineWidth = 5.4;
                ctx.beginPath();
                pts.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
                ctx.stroke();

                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 3.0;
                ctx.beginPath();
                pts.forEach((pt, i) => { if (i === 0) ctx.moveTo(pt.x, pt.y); else ctx.lineTo(pt.x, pt.y); });
                ctx.stroke();
            }
            ctx.restore();
        }

        // In Replay Mode: overlay actual realized candles on top of the cone
        if (actuals.length > 0) {
            actuals.forEach((c, i) => {
                const x = xOf(candles.length + i);
                ctx.strokeStyle = '#f59e0b';
                ctx.fillStyle = c.close >= c.open ? 'rgba(245, 158, 11, 0.85)' : 'rgba(234, 88, 12, 0.85)';
                ctx.beginPath();
                ctx.moveTo(x, yOf(c.high));
                ctx.lineTo(x, yOf(c.low));
                ctx.stroke();
                const top = yOf(Math.max(c.open, c.close));
                const bot = yOf(Math.min(c.open, c.close));
                ctx.fillRect(x - bodyW / 2, top, bodyW, Math.max(2, bot - top));
            });
        }

        // Draw Independent Visual-Only Volume Profile POC Line (Magenta-Fuchsia #e879f9)
        const pocY = Number.isFinite(pocPrice) ? yOf(pocPrice) : NaN;
        const pocInPlot = Number.isFinite(pocY) && pocY >= padT + 4 && pocY <= padT + chartH - 4;
        if (Number.isFinite(pocPrice)) {
            const winLbl = pocInfo.window_label || '24H (1H)';
            const distStr = pocInfo.spot_vs_poc_pct !== undefined && pocInfo.spot_vs_poc_pct !== null
                ? ` (${Number(pocInfo.spot_vs_poc_pct) >= 0 ? '+' : ''}${Number(pocInfo.spot_vs_poc_pct).toFixed(2)}%)`
                : '';
            if (pocInPlot) {
                ctx.save();
                ctx.strokeStyle = 'rgba(217, 70, 239, 0.16)';
                ctx.lineWidth = 6;
                ctx.beginPath();
                ctx.moveTo(padL, pocY);
                ctx.lineTo(padL + chartW, pocY);
                ctx.stroke();

                ctx.strokeStyle = '#e879f9';
                ctx.lineWidth = 1.8;
                ctx.setLineDash([10, 4]);
                ctx.beginPath();
                ctx.moveTo(padL, pocY);
                ctx.lineTo(padL + chartW, pocY);
                ctx.stroke();
                ctx.setLineDash([]);

                const pocLabel = `POC ${winLbl} · $${fmtNum(pocPrice, 2)}${pocInfo.relation ? ' · ' + pocInfo.relation : ''}`;
                ctx.font = 'bold 10px JetBrains Mono, monospace';
                const lw = ctx.measureText(pocLabel).width + 12;
                const ly = pocY < padT + 22 ? pocY + 5 : pocY - 19;
                ctx.fillStyle = 'rgba(11, 18, 32, 0.90)';
                ctx.strokeStyle = '#e879f9';
                ctx.lineWidth = 1;
                ctx.fillRect(padL + 8, ly, lw, 15);
                ctx.strokeRect(padL + 8, ly, lw, 15);
                ctx.fillStyle = '#f5d0fe';
                ctx.textAlign = 'left';
                ctx.fillText(pocLabel, padL + 14, ly + 11);
                ctx.restore();
            } else {
                const isAbove = pocPrice > maxP;
                const arrow = isAbove ? '▲' : '▼';
                const offLabel = `${arrow} POC ${winLbl} $${fmtNum(pocPrice, 2)}${distStr}`;
                ctx.save();
                ctx.font = 'bold 10px JetBrains Mono, monospace';
                const lw = ctx.measureText(offLabel).width + 12;
                const ly = isAbove ? padT + 6 : padT + chartH - 21;
                ctx.fillStyle = 'rgba(11, 18, 32, 0.92)';
                ctx.strokeStyle = '#d946ef';
                ctx.lineWidth = 1;
                ctx.fillRect(padL + 8, ly, lw, 15);
                ctx.strokeRect(padL + 8, ly, lw, 15);
                ctx.fillStyle = '#e879f9';
                ctx.textAlign = 'left';
                ctx.fillText(offLabel, padL + 14, ly + 11);
                ctx.restore();
            }
        }

        // Draw Cone-Derived Bracket (Entry / TP / SL)
        if (kbState.showBracket && ev && ev.direction !== 'FLAT' && Number(ev.entry_price) > 0) {
            const startX = xOf(candles.length - 1);
            const endX = padL + chartW;
            const drawLevel = (price, color, label) => {
                const y = yOf(Number(price));
                ctx.save();
                ctx.strokeStyle = color;
                ctx.lineWidth = 1.3;
                ctx.setLineDash([5, 3]);
                ctx.beginPath();
                ctx.moveTo(startX, y);
                ctx.lineTo(endX, y);
                ctx.stroke();
                ctx.fillStyle = color;
                ctx.fillText(`${label} ${fmtNum(price, 2)}`, startX + 6, y - 4);
                ctx.restore();
            };
            drawLevel(ev.take_profit, '#34d399', 'TP');
            drawLevel(ev.entry_price, '#cbd5e1', 'ENTRY');
            drawLevel(ev.stop_loss, '#fb7185', 'SL');
        }
        ctx.restore();

        // Right Y-axis POC Price Pill (static layer so live price pill on crosshair layer renders on top)
        if (pocInPlot) {
            ctx.save();
            ctx.fillStyle = '#d946ef';
            ctx.fillRect(padL + chartW + 2, pocY - 8, 68, 16);
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 9.5px JetBrains Mono, monospace';
            ctx.textAlign = 'left';
            ctx.fillText(fmtNum(pocPrice, 2), padL + chartW + 5, pocY + 3);
            ctx.restore();
        }

        // Bottom Time Axis (TradingView-style adaptive candle timestamps)
        const barSec = candles.length >= 2 && candles[candles.length - 1].time && candles[candles.length - 2].time
            ? Math.max(60, candles[candles.length - 1].time - candles[candles.length - 2].time)
            : 3600;
        const lastCandleTime = candles[candles.length - 1].time || Math.floor(Date.now() / 1000);
        const timeOfIdx = (idx) => {
            if (idx >= 0 && idx < candles.length && candles[idx].time) return candles[idx].time;
            return lastCandleTime + (idx - (candles.length - 1)) * barSec;
        };
        const fmtAxisTime = (epochSec, includeDate) => {
            const d = new Date(epochSec * 1000);
            const mm = String(d.getMonth() + 1).padStart(2, '0');
            const dd = String(d.getDate()).padStart(2, '0');
            const hh = String(d.getHours()).padStart(2, '0');
            const mi = String(d.getMinutes()).padStart(2, '0');
            return includeDate ? `${mm}-${dd} ${hh}:${mi}` : `${hh}:${mi}`;
        };

        ctx.save();
        ctx.strokeStyle = 'rgba(51, 65, 85, 0.75)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, padT + chartH);
        ctx.lineTo(padL + chartW, padT + chartH);
        ctx.stroke();

        ctx.font = '10px JetBrains Mono, monospace';
        ctx.fillStyle = '#64748b';
        ctx.textAlign = 'center';
        const minTickPx = 78;
        const tickStride = Math.max(1, Math.ceil(minTickPx / Math.max(1, stepX)));
        let prevDay = -1;
        for (let idx = 0; idx < totalSlots; idx += tickStride) {
            const x = xOf(idx);
            if (x < padL + 24 || x > padL + chartW - 24) continue;
            const tSec = timeOfIdx(idx);
            const dayNum = new Date(tSec * 1000).getDate();
            const showDate = (prevDay === -1 || dayNum !== prevDay);
            prevDay = dayNum;
            ctx.beginPath();
            ctx.moveTo(x, padT + chartH);
            ctx.lineTo(x, padT + chartH + 4);
            ctx.stroke();
            ctx.fillStyle = idx >= candles.length ? '#38bdf8' : '#64748b';
            ctx.fillText(fmtAxisTime(tSec, showDate), x, padT + chartH + 16);
        }
        ctx.restore();
    }

    function renderCrosshairLayer() {
        kbState.rafPending = false;
        const canvas = $('kb-canvas-crosshair');
        const meta = kbState.layoutMeta;
        if (!canvas || !meta) return;

        const dpr = window.devicePixelRatio || 1;
        if (canvas.width !== Math.floor(meta.w * dpr) || canvas.height !== Math.floor(meta.h * dpr)) {
            canvas.width = Math.floor(meta.w * dpr);
            canvas.height = Math.floor(meta.h * dpr);
        }
        const ctx = canvas.getContext('2d');
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, meta.w, meta.h);

        const { padL, padT, chartW, chartH, minP, maxP, stepX, totalSlots, candles } = meta;

        // -----------------------------------------------------------------
        // Beaming Real-Time Live Price Location Dot (GPS Radar Pulse)
        // -----------------------------------------------------------------
        const detailSym = String(kbState.symbolDetail?.symbol || '').toUpperCase();
        const symMatches = !detailSym || detailSym === String(kbState.activeSymbol || '').toUpperCase();
        const wsMatches = !kbState.liveWsSym || kbState.liveWsSym === String(kbState.activeSymbol || '').toUpperCase();
        if (!kbState.replayData && symMatches && wsMatches && candles && candles.length && Number.isFinite(kbState.livePrice) && kbState.livePrice > 0) {
            const liveP = kbState.livePrice;
            const refClose = Number(candles[candles.length - 1].close || liveP);
            const isUp = liveP >= refClose;
            const coreColor = isUp ? '#10b981' : '#f43f5e';
            const glowRgb = isUp ? '16, 185, 129' : '244, 63, 94';
            const xOf = (idx) => (padL + chartW) - (totalSlots - (idx + 0.5) - (kbState.xPanSlots || 0)) * stepX;
            const yOf = (p) => padT + ((maxP - p) / Math.max(1e-9, maxP - minP)) * chartH;

            // Place live forming candlestick right at slot `candles.length` (H+1 current live hour)
            // and anchor the beaming GPS dot to its live close price
            const fc = kbState.formingCandle;
            const liveX = fc ? xOf(candles.length) : xOf(candles.length - 0.15);
            const rawY = yOf(liveP);
            const liveY = Math.max(padT + 8, Math.min(padT + chartH - 8, rawY));
            const clamped = rawY < padT + 2 || rawY > padT + chartH - 2;

            const tSec = Date.now() / 1000;
            const phase1 = (tSec * 0.85) % 1;
            const phase2 = (tSec * 0.85 + 0.5) % 1;

            ctx.save();
            ctx.beginPath();
            ctx.rect(padL, padT, chartW, chartH);
            ctx.clip();

            // Draw real live forming Binance Futures candlestick (OHLC updated on every WS tick)
            if (fc && Number.isFinite(fc.open) && Number.isFinite(fc.high) && Number.isFinite(fc.low)) {
                const fcClose = liveP;
                const fcHigh = Math.max(Number(fc.high), fcClose);
                const fcLow = Math.min(Number(fc.low), fcClose);
                const fcUp = fcClose >= Number(fc.open);
                const fcCol = fcUp ? '#10b981' : '#f43f5e';
                const fcBodyW = Math.max(2.5, stepX * 0.62);
                ctx.strokeStyle = fcCol;
                ctx.lineWidth = 1.4;
                ctx.beginPath();
                ctx.moveTo(liveX, yOf(fcHigh));
                ctx.lineTo(liveX, yOf(fcLow));
                ctx.stroke();

                const fcTop = yOf(Math.max(Number(fc.open), fcClose));
                const fcBot = yOf(Math.min(Number(fc.open), fcClose));
                ctx.fillStyle = fcUp ? 'rgba(16, 185, 129, 0.72)' : 'rgba(244, 63, 94, 0.72)';
                ctx.fillRect(liveX - fcBodyW / 2, fcTop, fcBodyW, Math.max(2, fcBot - fcTop));
                ctx.strokeStyle = '#ffffff';
                ctx.lineWidth = 0.8;
                ctx.strokeRect(liveX - fcBodyW / 2, fcTop, fcBodyW, Math.max(2, fcBot - fcTop));
            }

            // Subtle horizontal live price dashed guide line
            ctx.strokeStyle = `rgba(${glowRgb}, 0.55)`;
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(padL, liveY);
            ctx.lineTo(padL + chartW, liveY);
            ctx.stroke();
            ctx.setLineDash([]);

            // Expanding sonar/GPS pulse rings
            [phase1, phase2].forEach((ph) => {
                const radius = 5 + ph * 22;
                const alpha = (1 - ph) * 0.62;
                ctx.beginPath();
                ctx.arc(liveX, liveY, radius, 0, Math.PI * 2);
                ctx.strokeStyle = `rgba(${glowRgb}, ${alpha.toFixed(3)})`;
                ctx.lineWidth = 2;
                ctx.stroke();
            });

            // Soft radial beacon halo
            const halo = ctx.createRadialGradient(liveX, liveY, 1, liveX, liveY, 16);
            halo.addColorStop(0, `rgba(${glowRgb}, 0.55)`);
            halo.addColorStop(1, `rgba(${glowRgb}, 0)`);
            ctx.fillStyle = halo;
            ctx.beginPath();
            ctx.arc(liveX, liveY, 16, 0, Math.PI * 2);
            ctx.fill();

            // Crisp GPS location dot + white center pin
            ctx.beginPath();
            ctx.arc(liveX, liveY, 5.2, 0, Math.PI * 2);
            ctx.fillStyle = coreColor;
            ctx.fill();
            ctx.lineWidth = 2;
            ctx.strokeStyle = '#ffffff';
            ctx.stroke();

            ctx.beginPath();
            ctx.arc(liveX, liveY, 1.8, 0, Math.PI * 2);
            ctx.fillStyle = '#ffffff';
            ctx.fill();

            // Show the ACTUAL real-time asset price right beside the beaming dot
            const priceLabel = fmtNum(liveP, 2);
            const badge = `${clamped ? (rawY < padT ? '▲ ' : '▼ ') : ''}${priceLabel}`;
            ctx.font = 'bold 11px JetBrains Mono, monospace';
            const bw = ctx.measureText(badge).width + 12;
            const bx = Math.max(padL + 4, Math.min(padL + chartW - bw - 4, liveX + 12));
            const by = Math.max(padT + 14, liveY - 8);
            ctx.fillStyle = 'rgba(11, 18, 32, 0.92)';
            ctx.strokeStyle = `rgba(${glowRgb}, 0.85)`;
            ctx.lineWidth = 1.2;
            ctx.fillRect(bx, by - 12, bw, 18);
            ctx.strokeRect(bx, by - 12, bw, 18);
            ctx.fillStyle = '#f8fafc';
            ctx.textAlign = 'left';
            ctx.fillText(badge, bx + 6, by + 0.5);
            ctx.restore();

            // Glowing real-time price pill on the right Y-axis
            ctx.fillStyle = coreColor;
            ctx.fillRect(padL + chartW + 2, liveY - 9, 68, 18);
            ctx.fillStyle = '#04110b';
            ctx.font = 'bold 10px JetBrains Mono, monospace';
            ctx.textAlign = 'left';
            ctx.fillText(priceLabel, padL + chartW + 5, liveY + 3.5);
        }

        const pos = kbState.lastCrosshair;
        if (!pos) return;
        if (pos.x < padL || pos.x > padL + chartW || pos.y < padT || pos.y > padT + chartH) return;

        ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
        ctx.lineWidth = 1;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(pos.x, padT);
        ctx.lineTo(pos.x, padT + chartH);
        ctx.moveTo(padL, pos.y);
        ctx.lineTo(padL + chartW, pos.y);
        ctx.stroke();

        const price = maxP - ((pos.y - padT) / chartH) * (maxP - minP);
        ctx.fillStyle = '#1e293b';
        ctx.fillRect(padL + chartW + 2, pos.y - 9, 68, 18);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '10.5px JetBrains Mono, monospace';
        ctx.textAlign = 'left';
        ctx.fillText(fmtNum(price, 2), padL + chartW + 6, pos.y + 3);

        // Bottom time pill for hovered candle slot
        if (candles && candles.length && stepX > 0) {
            const slotFloat = totalSlots - ((padL + chartW - pos.x) / stepX) + (kbState.xPanSlots || 0) - 0.5;
            const slotIdx = Math.round(slotFloat);
            const barSec = candles.length >= 2 && candles[candles.length - 1].time && candles[candles.length - 2].time
                ? Math.max(60, candles[candles.length - 1].time - candles[candles.length - 2].time)
                : 3600;
            const lastT = candles[candles.length - 1].time || Math.floor(Date.now() / 1000);
            const tSec = (slotIdx >= 0 && slotIdx < candles.length && candles[slotIdx].time)
                ? candles[slotIdx].time
                : lastT + (slotIdx - (candles.length - 1)) * barSec;
            const d = new Date(tSec * 1000);
            const label = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
            const pillW = 82;
            const pillX = Math.max(padL, Math.min(padL + chartW - pillW, pos.x - pillW * 0.5));
            ctx.fillStyle = '#1e293b';
            ctx.fillRect(pillX, padT + chartH + 2, pillW, 18);
            ctx.fillStyle = '#f8fafc';
            ctx.font = '10px JetBrains Mono, monospace';
            ctx.textAlign = 'center';
            ctx.fillText(label, pillX + pillW * 0.5, padT + chartH + 14);
        }
    }

    // -------------------------------------------------------------------------
    // Rendering: Zone 5 Bottom 3-Tab Operational Drawer (Lazy-Rendered)
    // -------------------------------------------------------------------------
    function renderActiveTab() {
        const body = $('kb-drawer-body');
        if (!body || !kbState.botState) return;
        const st = kbState.botState;

        if (kbState.activeTab === 'positions') {
            const active = st.active_positions || [];
            const closed = st.closed_trades || [];
            const sb = st.scoreboard || st.calibration || {};
            const totalWins = closed.filter(t => Number(t.net_pnl_usd) > 0).length;
            const totalLosses = closed.filter(t => Number(t.net_pnl_usd) < 0).length;
            const filter = kbState.tradeFilter || 'all';
            const filteredClosed = filter === 'wins'
                ? closed.filter(t => Number(t.net_pnl_usd) > 0)
                : (filter === 'losses' ? closed.filter(t => Number(t.net_pnl_usd) < 0) : closed);

            const activeHtml = active.length
                ? `<div style="font-size:11px;font-weight:700;color:#38bdf8;margin-bottom:4px;">ACTIVE OPEN PAPER POSITIONS (${active.length} / ${st.account.max_slots})</div>
                   <div class="kb-table-wrap"><table class="kb-table kb-mono">
                    <thead><tr><th>Symbol</th><th>Dir</th><th>Opened (UTC)</th><th>Hold</th><th>Entry</th><th>Live Mark</th><th>SL / TP</th><th>Notional</th><th>Protection</th><th>uPnL</th><th>Status</th></tr></thead>
                    <tbody>${active.map(p => {
                        const prot = p.partial_tp_taken
                            ? '<span class="kb-badge kb-badge-win">50% +1R TP · BE</span>'
                            : (p.breakeven_armed ? '<span class="kb-badge kb-badge-pos">BE ARMED</span>' : '<span style="color:#64748b;">Initial SL</span>');
                        const upnlNum = Number(p.unrealized_pnl_usd || 0);
                        return `
                        <tr>
                            <td><button type="button" class="kb-sym-link" onclick="selectPureKronosSymbol('${p.symbol}')">${p.symbol}</button></td>
                            <td><span class="kb-badge ${p.direction === 'LONG' ? 'kb-badge-long' : 'kb-badge-short'}">${p.direction}</span></td>
                            <td>${fmtUtcShort(p.opened_at_ms)}</td>
                            <td>${fmtDuration(p.opened_at_ms, Date.now())}</td>
                            <td>${p.entry_price}</td>
                            <td>${p.last_mark_price}</td>
                            <td>${p.stop_loss} / ${p.take_profit}</td>
                            <td>$${p.notional_usd}</td>
                            <td>${prot}</td>
                            <td style="color:${upnlNum >= 0 ? '#34d399' : '#fb7185'};font-weight:700;">${fmtUsdSigned(upnlNum)}</td>
                            <td>${p.last_alignment_note}</td>
                        </tr>`;
                    }).join('')}
                    </tbody></table></div>`
                : `<div style="color:#64748b;font-size:12px;margin-bottom:4px;">No open Pure Kronos positions (0 / ${st.account.max_slots} slots).</div>`;

            const rowsHtml = filteredClosed.length
                ? filteredClosed.map((t, idx) => {
                    const netNum = Number(t.net_pnl_usd || 0);
                    const retPct = Number(t.net_return_pct || 0) * 100;
                    const resBadge = netNum > 0
                        ? '<span class="kb-badge kb-badge-win">WIN</span>'
                        : (netNum < 0 ? '<span class="kb-badge kb-badge-loss">LOSS</span>' : '<span class="kb-badge kb-badge-be">BE</span>');
                    const dirBadge = `<span class="kb-badge ${t.direction === 'LONG' ? 'kb-badge-long' : 'kb-badge-short'}">${t.direction}</span>`;
                    return `
                        <tr>
                            <td style="color:#64748b;">#${closed.length - closed.indexOf(t)}</td>
                            <td>${fmtUtcShort(t.closed_at_ms)}</td>
                            <td>${fmtDuration(t.opened_at_ms, t.closed_at_ms)}</td>
                            <td><button type="button" class="kb-sym-link" onclick="selectPureKronosSymbol('${t.symbol}')">${t.symbol}</button></td>
                            <td>${dirBadge}</td>
                            <td>${resBadge}</td>
                            <td>${t.entry_price} → ${t.exit_price}</td>
                            <td style="color:#94a3b8;">${t.stop_loss} / ${t.take_profit}</td>
                            <td>$${t.notional_usd}</td>
                            <td>${t.exit_reason}</td>
                            <td>${Number(t.p_dir || 0).toFixed(2)} / ${Number(t.p_tp_predicted || 0).toFixed(2)}</td>
                            <td>$${t.fees_and_funding_usd}</td>
                            <td style="color:${netNum > 0 ? '#34d399' : (netNum < 0 ? '#fb7185' : '#cbd5e1')};font-weight:700;">${fmtUsdSigned(netNum)} (${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%)</td>
                            <td>$${t.equity_after_usd}</td>
                        </tr>`;
                }).join('')
                : `<tr><td colspan="14" style="text-align:center;color:#94a3b8;padding:18px 10px;white-space:normal;">${
                    closed.length === 0
                        ? 'No closed BOT-08 paper trades yet. Click <strong>▶ Start Live Paper Bot</strong> or toggle <strong>Auto-Trade: ON</strong> in the top command bar to enable continuous 24/7 paper trading.'
                        : `No closed trades match the "${filter.toUpperCase()}" filter.`
                }</td></tr>`;

            const closedHtml = `
                <div class="kb-trade-toolbar">
                    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                        <span style="font-size:11px;font-weight:800;color:#e2e8f0;letter-spacing:0.03em;">BOT-08 PAPER TRADE LEDGER</span>
                        <span class="kb-mono" style="font-size:11px;color:#94a3b8;">
                            <strong class="kb-c-win">${sb.wins ?? totalWins}W</strong> - <strong class="kb-c-loss">${sb.losses ?? totalLosses}L</strong> · WR ${Number(sb.win_rate_pct || 0).toFixed(1)}% · Net ${fmtUsdSigned(sb.net_pnl_usd || 0)}
                        </span>
                    </div>
                    <div class="kb-filter-group">
                        <button type="button" class="kb-filter-pill ${filter === 'all' ? 'active' : ''}" onclick="kbSetTradeFilter('all')">All (${closed.length})</button>
                        <button type="button" class="kb-filter-pill ${filter === 'wins' ? 'active' : ''}" onclick="kbSetTradeFilter('wins')">Wins (${totalWins})</button>
                        <button type="button" class="kb-filter-pill ${filter === 'losses' ? 'active' : ''}" onclick="kbSetTradeFilter('losses')">Losses (${totalLosses})</button>
                    </div>
                </div>
                <div class="kb-table-wrap">
                    <table class="kb-table kb-mono">
                        <thead><tr><th>#</th><th>Closed (UTC)</th><th>Hold</th><th>Symbol</th><th>Dir</th><th>Result</th><th>Entry → Exit</th><th>SL / TP</th><th>Notional</th><th>Exit Reason</th><th>P(dir)/P(TP)</th><th>Fees</th><th>Net PnL (%)</th><th>Equity</th></tr></thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>`;

            body.innerHTML = activeHtml + closedHtml;
        } else if (kbState.activeTab === 'audit') {
            const logs = st.audit_log || [];
            body.innerHTML = logs.length
                ? logs.map(e => `
                    <div class="kb-audit-row kb-mono">
                        <span style="color:#64748b;min-width:145px;">${e.ts_utc}</span>
                        <span class="kb-badge kb-badge-flat" style="min-width:110px;text-align:center;">${e.type}</span>
                        <span style="color:#e2e8f0;">${e.message}</span>
                    </div>`).join('')
                : '<div style="color:#64748b;font-size:12px;">No audit events recorded yet.</div>';
        } else if (kbState.activeTab === 'lab') {
            const cal = st.calibration || {};
            const cfg = st.config || {};
            body.innerHTML = `
                <div class="kb-hero-stats" style="margin-bottom:12px;">
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Closed Trades</div><div class="kb-stat-val kb-mono">${cal.trades_count || 0}</div></div>
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Win Rate</div><div class="kb-stat-val kb-mono">${cal.win_rate_pct || '0.00'}%</div></div>
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Profit Factor</div><div class="kb-stat-val kb-mono">${cal.profit_factor || '0.00'}</div></div>
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Net PnL</div><div class="kb-stat-val kb-mono">$${cal.net_pnl_usd || '0.00'}</div></div>
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Brier Score</div><div class="kb-stat-val kb-mono">${cal.brier_score ?? 'N/A'}</div></div>
                    <div class="kb-stat-box"><div class="kb-stat-lbl">Pred vs Real TP</div><div class="kb-stat-val kb-mono">${cal.avg_pred_p_tp} / ${cal.realized_tp_rate}</div></div>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:flex-end;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid #1e293b;">
                    <div class="kb-field">
                        <label>Causal Replay Cutoff (UTC ISO)</label>
                        <input id="kb-replay-date" type="datetime-local" />
                    </div>
                    <button id="kb-btn-replay" class="kb-btn kb-btn-primary" onclick="kbRunReplay()">Run Causal Replay</button>
                    <button class="kb-btn" onclick="kbClearReplay()">Clear Replay</button>
                    <span id="kb-replay-summary" class="kb-mono" style="font-size:11px;color:#facc15;"></span>
                </div>
                <div class="kb-knobs-grid">
                    <div class="kb-field"><label>Model Mode</label>
                        <select id="kb-knob-mode">
                            <option value="two_stage" ${cfg.model_mode === 'two_stage' ? 'selected' : ''}>Two-Stage (Mini→Small)</option>
                            <option value="mini" ${cfg.model_mode === 'mini' ? 'selected' : ''}>Kronos-mini (4.1M)</option>
                            <option value="small" ${cfg.model_mode === 'small' ? 'selected' : ''}>Kronos-small (24.7M)</option>
                        </select>
                    </div>
                    <div class="kb-field"><label>Horizon (bars)</label><input id="kb-knob-horizon" type="number" min="4" max="48" value="${cfg.horizon_bars || 12}"></div>
                    <div class="kb-field"><label>Sample Paths (N)</label><input id="kb-knob-samples" type="number" min="8" max="64" value="${cfg.stage_a_samples || 16}"></div>
                    <div class="kb-field"><label>Temperature (T)</label><input id="kb-knob-temp" type="number" step="0.05" min="0.3" max="1.5" value="${cfg.temperature || 0.85}"></div>
                    <div class="kb-field"><label>Min P(dir)</label><input id="kb-knob-pdir" type="text" value="${cfg.min_consensus || '0.68'}"></div>
                    <div class="kb-field"><label>Min Net EV</label><input id="kb-knob-ev" type="text" value="${cfg.min_net_ev_pct || '0.0050'}"></div>
                    <div class="kb-field"><label>Min R:R</label><input id="kb-knob-rr" type="text" value="${cfg.min_rr_ratio || '1.60'}"></div>
                </div>
                <button class="kb-btn kb-btn-primary" onclick="kbApplyKnobs()">Apply Pure Kronos Knobs</button>
            `;
        }
    }

    // -------------------------------------------------------------------------
    // Bind Canvas Pointer & Resize Observers Once
    // -------------------------------------------------------------------------
    let eventsBound = false;
    function bindEventsOnce() {
        if (eventsBound) return;
        eventsBound = true;

        const scheduleStaticRender = () => {
            if (!kbState.staticRafPending) {
                kbState.staticRafPending = true;
                requestAnimationFrame(() => {
                    kbState.staticRafPending = false;
                    renderStaticChartLayer();
                    renderCrosshairLayer();
                });
            }
        };

        const host = $('kb-canvas-host');
        const cross = $('kb-canvas-crosshair');
        if (cross) {
            cross.addEventListener('mousedown', (e) => {
                if (!kbState.visible || !kbState.layoutMeta || e.button !== 0) return;
                const rect = cross.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                const { padL, padT, chartW, chartH } = kbState.layoutMeta;
                kbState.dragStartX = e.clientX;
                kbState.dragStartY = e.clientY;
                kbState.dragStartZoom = kbState.yZoom || 1.0;
                kbState.dragStartPan = kbState.yPanFrac || 0.0;
                kbState.dragStartXZoom = kbState.xZoom || 1.0;
                kbState.dragStartXPan = kbState.xPanSlots || 0.0;
                if (mx >= padL + chartW) {
                    kbState.dragMode = 'yzoom';
                    cross.style.cursor = 'ns-resize';
                } else if (my >= padT + chartH) {
                    kbState.dragMode = 'xzoom';
                    cross.style.cursor = 'ew-resize';
                } else {
                    kbState.dragMode = 'pan';
                    cross.style.cursor = 'grabbing';
                }
                e.preventDefault();
            });

            window.addEventListener('mousemove', (e) => {
                if (!kbState.dragMode || !kbState.layoutMeta) return;
                const dx = e.clientX - kbState.dragStartX;
                const dy = e.clientY - kbState.dragStartY;
                if (kbState.dragMode === 'yzoom') {
                    // Drag UP zooms in vertically, drag DOWN zooms out
                    const factor = Math.exp(-dy * 0.008);
                    kbState.yZoom = Math.max(0.15, Math.min(12.0, kbState.dragStartZoom * factor));
                    scheduleStaticRender();
                } else if (kbState.dragMode === 'xzoom') {
                    // Drag RIGHT zooms in horizontally (wider candles), drag LEFT zooms out
                    const factor = Math.exp(dx * 0.006);
                    kbState.xZoom = Math.max(0.35, Math.min(8.0, kbState.dragStartXZoom * factor));
                    scheduleStaticRender();
                } else if (kbState.dragMode === 'pan') {
                    // TradingView style: drag left/right + up/down pans both axes smoothly
                    const chartH = Math.max(100, kbState.layoutMeta.chartH);
                    const stepX = Math.max(1, kbState.layoutMeta.stepX);
                    kbState.xPanSlots = kbState.dragStartXPan + (dx / stepX);
                    kbState.yPanFrac = kbState.dragStartPan + (dy / chartH);
                    scheduleStaticRender();
                }
            });

            window.addEventListener('mouseup', () => {
                if (!kbState.dragMode) return;
                kbState.dragMode = null;
                cross.style.cursor = 'crosshair';
            });

            cross.addEventListener('wheel', (e) => {
                if (!kbState.visible || !kbState.layoutMeta) return;
                const rect = cross.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const { padL, chartW } = kbState.layoutMeta;
                e.preventDefault();
                const factor = Math.exp(-e.deltaY * 0.0015);
                if (mx >= padL + chartW || e.shiftKey) {
                    // Vertical zoom on right price axis or Shift+Wheel
                    kbState.yZoom = Math.max(0.15, Math.min(12.0, (kbState.yZoom || 1.0) * factor));
                } else {
                    // Horizontal zoom anywhere on main chart or bottom axis (TradingView style)
                    kbState.xZoom = Math.max(0.35, Math.min(8.0, (kbState.xZoom || 1.0) * factor));
                }
                scheduleStaticRender();
            }, { passive: false });

            cross.addEventListener('dblclick', () => {
                if (!kbState.visible) return;
                kbState.xZoom = 1.0;
                kbState.xPanSlots = 0.0;
                kbState.yZoom = 1.0;
                kbState.yPanFrac = 0.0;
                scheduleStaticRender();
            });

            cross.addEventListener('mousemove', (e) => {
                if (!kbState.visible) return;
                const rect = cross.getBoundingClientRect();
                const mx = e.clientX - rect.left;
                const my = e.clientY - rect.top;
                if (!kbState.dragMode && kbState.layoutMeta) {
                    const { padL, padT, chartW, chartH } = kbState.layoutMeta;
                    if (mx >= padL + chartW) {
                        cross.style.cursor = 'ns-resize';
                    } else if (my >= padT + chartH) {
                        cross.style.cursor = 'ew-resize';
                    } else {
                        cross.style.cursor = 'crosshair';
                    }
                }
                kbState.lastCrosshair = { x: mx, y: my };
                if (!kbState.rafPending) {
                    kbState.rafPending = true;
                    requestAnimationFrame(renderCrosshairLayer);
                }
            });
            cross.addEventListener('mouseleave', () => {
                kbState.lastCrosshair = null;
                if (!kbState.rafPending) {
                    kbState.rafPending = true;
                    requestAnimationFrame(renderCrosshairLayer);
                }
            });
        }
        if (host && window.ResizeObserver) {
            kbState.resizeObserver = new ResizeObserver(() => {
                if (kbState.visible) {
                    requestAnimationFrame(() => {
                        renderStaticChartLayer();
                        renderCrosshairLayer();
                    });
                }
            });
            kbState.resizeObserver.observe(host);
        }

        // Draggable downward chart frame resizer (persists height in localStorage)
        const resizeHandle = $('kb-chart-resize-handle');
        if (host && resizeHandle) {
            const MIN_H = 260;
            const MAX_H = 1200;
            const DEFAULT_H = 360;
            const STORAGE_KEY = 'kb_chart_height_px';

            const applyChartHeight = (px, persist = false) => {
                const clamped = Math.max(MIN_H, Math.min(MAX_H, Math.round(px)));
                host.style.height = `${clamped}px`;
                if (persist) {
                    try { localStorage.setItem(STORAGE_KEY, String(clamped)); } catch (_) {}
                }
                if (kbState.visible) {
                    scheduleStaticRedraw();
                    if (!kbState.rafPending) {
                        kbState.rafPending = true;
                        requestAnimationFrame(renderCrosshairLayer);
                    }
                }
            };

            try {
                const saved = Number(localStorage.getItem(STORAGE_KEY));
                if (Number.isFinite(saved) && saved >= MIN_H && saved <= MAX_H) {
                    host.style.height = `${Math.round(saved)}px`;
                }
            } catch (_) {}

            let resizing = false;
            let startY = 0;
            let startH = DEFAULT_H;

            resizeHandle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                resizing = true;
                startY = e.clientY;
                startH = host.getBoundingClientRect().height || DEFAULT_H;
                resizeHandle.classList.add('dragging');
                document.body.style.cursor = 'ns-resize';
                document.body.style.userSelect = 'none';
                try { resizeHandle.setPointerCapture(e.pointerId); } catch (_) {}
                e.preventDefault();
            });

            resizeHandle.addEventListener('pointermove', (e) => {
                if (!resizing) return;
                applyChartHeight(startH + (e.clientY - startY), false);
            });

            const finishResize = (e) => {
                if (!resizing) return;
                resizing = false;
                resizeHandle.classList.remove('dragging');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
                const curH = host.getBoundingClientRect().height || DEFAULT_H;
                applyChartHeight(curH, true);
                try {
                    if (e && e.pointerId !== undefined) resizeHandle.releasePointerCapture(e.pointerId);
                } catch (_) {}
            };

            resizeHandle.addEventListener('pointerup', finishResize);
            resizeHandle.addEventListener('pointercancel', finishResize);
            resizeHandle.addEventListener('dblclick', () => applyChartHeight(DEFAULT_H, true));
        }

        // Draggable top-edge resizer for the bottom operational table drawer
        const drawerBody = $('kb-drawer-body');
        const drawerHandle = $('kb-drawer-resize-handle');
        if (drawerBody && drawerHandle) {
            const MIN_DH = 160;
            const MAX_DH = 960;
            const DEFAULT_DH = 290;
            const DRAWER_STORAGE_KEY = 'kb_drawer_height_px';

            const applyDrawerHeight = (px, persist = false) => {
                const clamped = Math.max(MIN_DH, Math.min(MAX_DH, Math.round(px)));
                drawerBody.style.height = `${clamped}px`;
                drawerBody.style.maxHeight = 'none';
                if (persist) {
                    try { localStorage.setItem(DRAWER_STORAGE_KEY, String(clamped)); } catch (_) {}
                }
            };

            try {
                const savedD = Number(localStorage.getItem(DRAWER_STORAGE_KEY));
                if (Number.isFinite(savedD) && savedD >= MIN_DH && savedD <= MAX_DH) {
                    applyDrawerHeight(savedD, false);
                }
            } catch (_) {}

            let dResizing = false;
            let dStartY = 0;
            let dStartH = DEFAULT_DH;

            drawerHandle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                dResizing = true;
                dStartY = e.clientY;
                dStartH = drawerBody.getBoundingClientRect().height || DEFAULT_DH;
                drawerHandle.classList.add('dragging');
                document.body.style.cursor = 'ns-resize';
                document.body.style.userSelect = 'none';
                try { drawerHandle.setPointerCapture(e.pointerId); } catch (_) {}
                e.preventDefault();
            });

            drawerHandle.addEventListener('pointermove', (e) => {
                if (!dResizing) return;
                // Dragging upward (clientY decreases) enlarges the bottom table frame
                applyDrawerHeight(dStartH + (dStartY - e.clientY), false);
            });

            const finishDrawerResize = (e) => {
                if (!dResizing) return;
                dResizing = false;
                drawerHandle.classList.remove('dragging');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
                const curH = drawerBody.getBoundingClientRect().height || DEFAULT_DH;
                applyDrawerHeight(curH, true);
                try {
                    if (e && e.pointerId !== undefined) drawerHandle.releasePointerCapture(e.pointerId);
                } catch (_) {}
            };

            drawerHandle.addEventListener('pointerup', finishDrawerResize);
            drawerHandle.addEventListener('pointercancel', finishDrawerResize);
            drawerHandle.addEventListener('dblclick', () => applyDrawerHeight(DEFAULT_DH, true));
        }

        // Coordinated Left/Right Column Splitter (Left Watchlist Rail <-> Right Chart Frame)
        const mainGrid = $('kb-main-grid');
        const colHandle = $('kb-col-resize-handle');
        if (mainGrid && colHandle) {
            const MIN_LEFT_W = 220;
            const MIN_RIGHT_W = 440;
            const DEFAULT_LEFT_W = 310;
            const COL_STORAGE_KEY = 'kb_left_width_px';

            const computeMaxLeft = () => {
                const gridW = mainGrid.getBoundingClientRect().width || window.innerWidth || 1200;
                return Math.max(MIN_LEFT_W, Math.min(560, Math.floor(gridW - MIN_RIGHT_W - 10)));
            };

            const applyLeftWidth = (px, persist = false) => {
                const clamped = Math.max(MIN_LEFT_W, Math.min(computeMaxLeft(), Math.round(px)));
                mainGrid.style.setProperty('--kb-left-w', `${clamped}px`);
                if (persist) {
                    try { localStorage.setItem(COL_STORAGE_KEY, String(clamped)); } catch (_) {}
                }
                if (kbState.visible) {
                    scheduleStaticRedraw();
                    if (!kbState.rafPending) {
                        kbState.rafPending = true;
                        requestAnimationFrame(renderCrosshairLayer);
                    }
                }
            };

            try {
                const savedW = Number(localStorage.getItem(COL_STORAGE_KEY));
                if (Number.isFinite(savedW) && savedW >= MIN_LEFT_W) {
                    applyLeftWidth(savedW, false);
                }
            } catch (_) {}

            let cResizing = false;
            let cStartX = 0;
            let cStartW = DEFAULT_LEFT_W;

            colHandle.addEventListener('pointerdown', (e) => {
                if (e.button !== 0 && e.pointerType === 'mouse') return;
                cResizing = true;
                cStartX = e.clientX;
                const curVar = parseFloat(getComputedStyle(mainGrid).getPropertyValue('--kb-left-w'));
                cStartW = Number.isFinite(curVar) && curVar > 0 ? curVar : DEFAULT_LEFT_W;
                colHandle.classList.add('dragging');
                document.body.style.cursor = 'ew-resize';
                document.body.style.userSelect = 'none';
                try { colHandle.setPointerCapture(e.pointerId); } catch (_) {}
                e.preventDefault();
            });

            colHandle.addEventListener('pointermove', (e) => {
                if (!cResizing) return;
                applyLeftWidth(cStartW + (e.clientX - cStartX), false);
            });

            const finishColResize = (e) => {
                if (!cResizing) return;
                cResizing = false;
                colHandle.classList.remove('dragging');
                document.body.style.cursor = '';
                document.body.style.userSelect = '';
                const curVar = parseFloat(getComputedStyle(mainGrid).getPropertyValue('--kb-left-w'));
                applyLeftWidth(Number.isFinite(curVar) ? curVar : DEFAULT_LEFT_W, true);
                try {
                    if (e && e.pointerId !== undefined) colHandle.releasePointerCapture(e.pointerId);
                } catch (_) {}
            };

            colHandle.addEventListener('pointerup', finishColResize);
            colHandle.addEventListener('pointercancel', finishColResize);
            colHandle.addEventListener('dblclick', () => applyLeftWidth(DEFAULT_LEFT_W, true));

            // Keep left rail safely clamped if the browser window shrinks
            window.addEventListener('resize', () => {
                if (!kbState.visible) return;
                const curVar = parseFloat(getComputedStyle(mainGrid).getPropertyValue('--kb-left-w'));
                if (Number.isFinite(curVar) && curVar > computeMaxLeft()) {
                    applyLeftWidth(curVar, false);
                }
            });
        }
    }
})();
