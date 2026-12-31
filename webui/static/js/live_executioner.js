/**
 * live_executioner.js — Live Trading (AWS Headless Executioner v1.0) UI Controller
 * Wires #view-live directly to /api/executioner/status and /api/executioner/policy.
 */
(function () {
    const BOT_CATALOG = [
        { id: "BOT-01", name: "Lightning V2", role: "RS Momentum Scalper", view: "bot01" },
        { id: "BOT-02", name: "Tiger V3", role: "Liquidity Sweep", view: "bot02" },
        { id: "BOT-03", name: "Macro V2", role: "Regime Breadth", view: "bot03" },
        { id: "BOT-04", name: "Storm V2", role: "Volatility Breakout", view: "bot04" },
        { id: "BOT-05", name: "NEON-5", role: "Trend Runner", view: "bot5" },
        { id: "BOT-06", name: "NEON-6", role: "GTX Limit Maker", view: "bot6" },
        { id: "BOT-07", name: "HVN Absorption", role: "Volume Profile / DOM", view: "hvn" },
        { id: "BOT-08", name: "Neural Forecaster", role: "Kronos AI Forecaster", view: "forecaster" },
        { id: "BOT-09", name: "Sigma-Stat", role: "6σ Gaussian / MAD Z-Score", view: "bot09" },
        { id: "BOT-10", name: "Whale-Flow", role: "OI / Top-20% Whales", view: "bot10" },
        { id: "BOT-11", name: "One-Model V2", role: "Multi-Timeframe FSM", view: "bot11" },
    ];

    const BOT_VIEW_MAP = Object.fromEntries(BOT_CATALOG.map((b) => [b.id, b.view]));

    window.openBotDashboardFromLive = function (botId) {
        const viewId = BOT_VIEW_MAP[String(botId || "").toUpperCase()];
        if (viewId && typeof window.switchAppView === "function") {
            window.switchAppView(viewId);
        }
    };

    let _lastState = null;
    let _lastHistory = [];
    let _lastProjAlerts = {};
    let _pollTimer = null;

    // Inject blinking red keyframe CSS for projection-flipped live assets
    (function _injectBlinkCss() {
        if (document.getElementById("exec-flip-blink-style")) return;
        const st = document.createElement("style");
        st.id = "exec-flip-blink-style";
        st.textContent = `
            @keyframes execFlipBlink {
                0%, 100% { background-color: rgba(239, 68, 68, 0.34); box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.9); }
                50% { background-color: rgba(239, 68, 68, 0.08); box-shadow: inset 0 0 0 1px rgba(239, 68, 68, 0.25); }
            }
            .exec-row-flipped { animation: execFlipBlink 1s infinite ease-in-out; }
        `;
        document.head.appendChild(st);
    })();

    function _fmtRemaining(expiresMs) {
        if (!expiresMs || expiresMs <= 0) return "No Expiry";
        const diff = expiresMs - Date.now();
        if (diff <= 0) return "EXPIRED";
        const hrs = Math.floor(diff / 3600000);
        const mins = Math.floor((diff % 3600000) / 60000);
        return `${hrs}h ${mins}m left`;
    }

    function _tierBadgeClass(tier) {
        if (tier === "LIVE") return "badge-live";
        if (tier === "MICRO") return "badge-amber";
        return "badge-info";
    }

    function _renderState(data) {
        _lastState = data;
        const connected = Boolean(data.aws_connected);
        const enabled = Boolean(data.enabled);
        const pol = data.policy || {};
        const tiers = data.bot_tiers || {};
        const leases = data.active_leases || {};
        const leaseKeys = Object.keys(leases);
        const maxConc = pol.max_concurrent_positions || 3;
        const maxLoss = parseFloat(pol.max_daily_loss_usd || "25");
        const pnl = parseFloat(data.daily_realized_pnl || "0");
        const expMs = Number(pol.session_expires_at_ms || 0);

        // 1. Control Bar
        const connEl = document.getElementById("exec-aws-conn-badge");
        if (connEl) {
            connEl.innerHTML = connected
                ? `<span class="pulse-dot" style="background: var(--accent-green);"></span> AWS CONNECTED (${data.instance_tag || "AWS"})`
                : `<span class="pulse-dot" style="background: var(--accent-red);"></span> AWS TUNNEL OFFLINE`;
            connEl.className = "control-metric-value " + (connected ? "text-pos" : "text-neg");
        }

        const winEl = document.getElementById("exec-window-countdown");
        if (winEl) {
            const rem = _fmtRemaining(expMs);
            winEl.textContent = rem;
            winEl.className = "control-metric-value " + (rem === "EXPIRED" ? "text-neg" : "text-cyan");
        }

        const guardEl = document.getElementById("exec-margin-guard");
        if (guardEl) {
            guardEl.textContent = `${pol.margin_type || "ISOLATED"} · ${pol.leverage || 8}x`;
        }

        const killBtn = document.getElementById("btn-exec-killswitch");
        if (killBtn) {
            killBtn.textContent = enabled ? "Executioner: ARMED (Click to Pause)" : "Executioner: PAUSED (Click to Arm)";
            killBtn.className = enabled ? "btn-danger" : "btn-primary";
        }

        // 2. KPI Cards
        const kpiStatus = document.getElementById("exec-kpi-status");
        if (kpiStatus) {
            kpiStatus.textContent = !connected ? "OFFLINE" : (enabled ? "ARMED" : "PAUSED");
            kpiStatus.className = "card-value " + (connected && enabled ? "text-pos" : "text-neg");
        }
        const kpiPnl = document.getElementById("exec-kpi-pnl");
        if (kpiPnl) {
            kpiPnl.textContent = `${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} / -$${maxLoss.toFixed(0)}`;
            kpiPnl.className = "card-value " + (pnl >= 0 ? "text-pos" : "text-neg");
        }
        const kpiLeases = document.getElementById("exec-kpi-leases");
        if (kpiLeases) {
            kpiLeases.textContent = `${leaseKeys.length} / ${maxConc}`;
        }
        const kpiIntentsBadge = document.getElementById("exec-kpi-intents-badge");
        if (kpiIntentsBadge) {
            kpiIntentsBadge.textContent = `${data.seen_intents_count || 0} Intents`;
        }
        const hbBadge = document.getElementById("exec-last-hb-badge");
        if (hbBadge) {
            const rx = Number(data.pc_received_ms || data.last_sync_ms || 0);
            if (rx > 0) {
                const ageSec = Math.max(0, Math.floor((Date.now() - rx) / 1000));
                hbBadge.textContent = `Heartbeat: ${ageSec}s ago`;
            } else {
                hbBadge.textContent = connected ? "Heartbeat: Live" : "Heartbeat: Offline";
            }
        }

        // 3. 11-Bot Promotion Matrix
        const botTbody = document.getElementById("exec-bot-matrix-tbody");
        if (botTbody) {
            botTbody.innerHTML = BOT_CATALOG.map((b) => {
                const tier = (tiers[b.id] || "SHADOW").toUpperCase();
                return `
                <tr>
                    <td style="font-family: var(--font-mono); font-weight: 700;">
                        <a href="#" onclick="event.preventDefault(); window.openBotDashboardFromLive('${b.id}')" style="color: var(--accent-cyan); text-decoration: none;" title="Open ${b.id} ${b.name} Dashboard">${b.id} &#8599;</a>
                    </td>
                    <td>
                        <a href="#" onclick="event.preventDefault(); window.openBotDashboardFromLive('${b.id}')" style="color: var(--text-primary); text-decoration: none; font-weight: 700;" title="Open ${b.id} ${b.name} Dashboard">${b.name}</a>
                        <span class="panel-meta-text" style="margin-left:6px;">${b.role}</span>
                    </td>
                    <td><span class="badge-regime ${_tierBadgeClass(tier)}">${tier}</span></td>
                    <td>
                        <div class="btn-row" style="gap: 6px;">
                            <button type="button" class="btn-sm ${tier === "SHADOW" ? "btn-primary" : "btn-secondary"}" onclick="window.setExecBotTier('${b.id}','SHADOW')">SHADOW</button>
                            <button type="button" class="btn-sm ${tier === "MICRO" ? "btn-primary" : "btn-secondary"}" onclick="window.setExecBotTier('${b.id}','MICRO')">MICRO ($${parseFloat(pol.micro_notional_usd || "25").toFixed(0)})</button>
                            <button type="button" class="btn-sm ${tier === "LIVE" ? "btn-danger-solid" : "btn-secondary"}" onclick="window.setExecBotTier('${b.id}','LIVE')">LIVE (8x)</button>
                        </div>
                    </td>
                </tr>`;
            }).join("");
        }

        // 4. Active Symbol Execution Leases
        const leaseTbody = document.getElementById("exec-leases-tbody");
        if (leaseTbody) {
            if (leaseKeys.length === 0) {
                leaseTbody.innerHTML = `<tr><td colspan="5" class="empty-cell">No active symbol leases on AWS. PC bots are clear to dispatch intents with zero collision.</td></tr>`;
            } else {
                leaseTbody.innerHTML = leaseKeys.map((sym) => {
                    const l = leases[sym] || {};
                    const ts = l.opened_ms ? new Date(l.opened_ms).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "--";
                    const sideCls = l.side === "LONG" ? "text-pos" : "text-neg";
                    const bId = l.bot_id || "--";
                    const botLink = BOT_VIEW_MAP[bId]
                        ? `<a href="#" onclick="event.preventDefault(); window.openBotDashboardFromLive('${bId}')" class="badge-regime badge-info" style="text-decoration:none;">${bId} &#8599;</a>`
                        : `<span class="badge-regime badge-info">${bId}</span>`;
                    const pa = _lastProjAlerts[sym] || null;
                    const isFlipped = Boolean(pa && pa.flipped && !pa.acknowledged);
                    const rowCls = isFlipped ? "exec-row-flipped" : "";
                    const flipBadge = isFlipped
                        ? `<span class="badge-regime badge-live" style="margin-left:8px;">PROJECTION FLIPPED: ${pa.projection}${pa.email_sent ? " · EMAIL SENT" : ""}</span>
                           <button type="button" class="btn-secondary btn-sm" style="margin-left:6px;" onclick="window.ackProjectionFlip('${sym}')">Ack</button>`
                        : (pa ? `<span class="badge-regime regime-bull" style="margin-left:8px;">PROJ: ${pa.projection}</span>` : "");
                    return `
                    <tr class="${rowCls}">
                        <td style="font-family: var(--font-mono); font-weight: 700;">${sym}${flipBadge}</td>
                        <td>${botLink}</td>
                        <td class="${sideCls}" style="font-weight: 700;">${l.side || "--"}</td>
                        <td style="font-family: var(--font-mono); font-size: 11.5px;">${l.order_id || l.intent_id || "--"}</td>
                        <td>${ts}</td>
                    </tr>`;
                }).join("");
            }
        }

        // 5. Recent AWS Executioner Audit Trail
        const auditTbody = document.getElementById("exec-audit-tbody");
        if (auditTbody) {
            const rows = data.recent_audit || [];
            if (rows.length === 0) {
                auditTbody.innerHTML = `<tr><td colspan="7" class="empty-cell">Awaiting signed Trade Intents from PC Bot Fleet...</td></tr>`;
            } else {
                auditTbody.innerHTML = rows.map((r) => {
                    const ts = r.ts_ms ? new Date(r.ts_ms).toISOString().replace("T", " ").slice(11, 19) + " UTC" : "--";
                    const stCls = r.status === "EXECUTED" ? "text-pos" : (r.status === "REJECTED" ? "text-neg" : "text-cyan");
                    const bId = r.bot_id || "--";
                    const botCell = BOT_VIEW_MAP[bId]
                        ? `<a href="#" onclick="event.preventDefault(); window.openBotDashboardFromLive('${bId}')" style="color: var(--accent-cyan); font-weight: 700; text-decoration: none;">${bId} &#8599;</a>`
                        : `<strong>${bId}</strong>`;
                    return `
                    <tr>
                        <td style="font-family: var(--font-mono);">${ts}</td>
                        <td>${botCell}</td>
                        <td style="font-family: var(--font-mono);">${r.symbol || "--"}</td>
                        <td><span class="badge-regime ${_tierBadgeClass(r.tier)}">${r.tier || "SHADOW"}</span></td>
                        <td class="${stCls}" style="font-weight: 700;">${r.status || "--"}</td>
                        <td style="font-size: 11.5px;">${r.reason || "--"}</td>
                        <td style="font-family: var(--font-mono);">${r.notional_usd ? "$" + r.notional_usd : "--"}</td>
                    </tr>`;
                }).join("");
            }
        }
    }

    async function refreshExecutionerStatus() {
        try {
            const [resp, paResp] = await Promise.all([
                fetch("/api/executioner/status"),
                fetch("/api/executioner/projection-alerts").catch(() => null),
            ]);
            if (paResp && paResp.ok) {
                const paData = await paResp.json();
                if (paData && paData.ok) {
                    _lastProjAlerts = paData.alerts || {};
                }
            }
            const data = await resp.json();
            if (data && data.ok) {
                _renderState(data);
            }
        } catch (err) {
            console.warn("[LiveExecutioner] status poll failed:", err);
        }
    }

    window.ackProjectionFlip = async function (symbol) {
        try {
            await fetch("/api/executioner/projection-alerts/ack", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ symbol }),
            });
            refreshExecutionerStatus();
        } catch (err) {
            console.warn("[LiveExecutioner] ack failed:", err);
        }
    };

    async function _pushPolicy(patch) {
        try {
            const resp = await fetch("/api/executioner/policy", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(patch),
            });
            const data = await resp.json();
            if (data && data.ok) {
                _renderState(data);
            } else {
                alert("AWS Policy Update Failed: " + ((data && data.error) || "Unknown error"));
            }
        } catch (err) {
            alert("AWS Policy Request Error: " + err.message);
        }
    }

    window.refreshExecutionerStatus = refreshExecutionerStatus;

    window.renderHistoryTable = function () {
        const tbody = document.getElementById("exec-history-tbody");
        if (!tbody) return;
        const filter = (document.getElementById("exec-history-filter")?.value || "ALL").toUpperCase();
        const rows = (_lastHistory || []).filter((t) => {
            const rpnl = parseFloat(t.realizedPnl ?? t.realized_pnl ?? 0);
            if (filter === "CLOSED") return rpnl !== 0;
            if (filter === "WINS") return rpnl > 0;
            if (filter === "LOSSES") return rpnl < 0;
            return true;
        });
        if (rows.length === 0) {
            tbody.innerHTML = `<tr><td colspan="8" class="empty-cell">No matching Binance Futures fills found for this filter.</td></tr>`;
            return;
        }
        tbody.innerHTML = rows.slice(0, 200).map((t) => {
            const tMs = Number(t.time || t.timestamp_ms || 0);
            const ts = tMs ? new Date(tMs).toISOString().replace("T", " ").slice(0, 19) + " UTC" : "--";
            const side = String(t.side || "--").toUpperCase();
            const sideCls = side === "BUY" ? "text-pos" : "text-neg";
            const px = parseFloat(t.price || 0);
            const qty = parseFloat(t.qty || t.quantity || 0);
            const fee = parseFloat(t.commission || t.fee || 0);
            const rpnl = parseFloat(t.realizedPnl ?? t.realized_pnl ?? 0);
            const pnlCls = rpnl > 0 ? "text-pos" : (rpnl < 0 ? "text-neg" : "panel-meta-text");
            const outcome = rpnl > 0 ? `<span class="badge-regime regime-bull">WIN</span>`
                : (rpnl < 0 ? `<span class="badge-regime badge-live">LOSS</span>` : `<span class="badge-regime badge-info">ENTRY / FILL</span>`);
            return `
            <tr>
                <td style="font-family: var(--font-mono); font-size: 11.5px;">${ts}</td>
                <td style="font-family: var(--font-mono); font-weight: 700;">${t.symbol || "--"}</td>
                <td class="${sideCls}" style="font-weight: 700;">${side}</td>
                <td style="font-family: var(--font-mono);">${px ? px.toFixed(4) : "--"}</td>
                <td style="font-family: var(--font-mono);">${qty}</td>
                <td style="font-family: var(--font-mono);">$${Math.abs(fee).toFixed(4)}</td>
                <td class="${pnlCls}" style="font-family: var(--font-mono); font-weight: 700;">${rpnl >= 0 ? "+" : ""}$${rpnl.toFixed(2)}</td>
                <td>${outcome}</td>
            </tr>`;
        }).join("");
    };

    window.loadExecutionerHistory = async function () {
        try {
            const resp = await fetch("/api/executioner/history?days=90");
            const data = await resp.json();
            if (!data || !data.ok) return;
            _lastHistory = data.trades || [];
            const s = data.summary || {};
            const netPnl = parseFloat(s.net_pnl || "0");
            const wr = s.win_rate_pct || "0.0";
            const kpi90 = document.getElementById("exec-kpi-90d-pnl");
            if (kpi90) {
                kpi90.textContent = `${netPnl >= 0 ? "+" : ""}$${netPnl.toFixed(2)} (${wr}% WR)`;
                kpi90.className = "card-value " + (netPnl >= 0 ? "text-pos" : "text-neg");
            }
            const sub = document.getElementById("exec-kpi-micro-sub");
            if (sub) {
                sub.textContent = `${s.wins || 0}W / ${s.losses || 0}L · Fees: $${s.total_fees || "0.00"} (${data.source || "AWS"})`;
            }
            const hSub = document.getElementById("exec-history-summary-sub");
            if (hSub) {
                hSub.textContent = `90-Day Ledger (${data.count || 0} fills): ${s.wins || 0} Wins · ${s.losses || 0} Losses · Realized: $${s.total_realized_pnl || "0.00"} · Fees: $${s.total_fees || "0.00"} · Net: $${s.net_pnl || "0.00"}`;
            }
            window.renderHistoryTable();
        } catch (err) {
            console.warn("[LiveExecutioner] history load failed:", err);
        }
    };

    window.forceReconcileNow = async function () {
        try {
            const resp = await fetch("/api/executioner/reconcile-now", { method: "POST" });
            const data = await resp.json();
            if (data && data.ok) {
                _renderState(data);
                window.loadExecutionerHistory();
            } else {
                alert("Reconcile failed: " + ((data && data.error) || "AWS unreachable"));
            }
        } catch (err) {
            alert("Reconcile error: " + err.message);
        }
    };

    window.toggleExecutionerKillSwitch = function () {
        const cur = _lastState ? Boolean(_lastState.enabled) : true;
        _pushPolicy({ enabled: !cur });
    };

    window.extendExecutioner48h = function () {
        _pushPolicy({ session_hours: 48 });
    };

    window.setExecBotTier = function (botId, tier) {
        if (tier === "LIVE") {
            const ok = confirm(`Promote ${botId} to LIVE (ISOLATED 8x) on AWS EC2? Real Binance Futures capital will be used.`);
            if (!ok) return;
        }
        const patch = { bot_tiers: {} };
        patch.bot_tiers[botId] = tier;
        _pushPolicy(patch);
    };

    window.loadAwsVitals = async function () {
        try {
            const resp = await fetch("/api/executioner/vitals");
            const v = await resp.json();
            const badge = document.getElementById("aws-vitals-health-badge");
            if (!v || !v.ok || !v.aws_connected) {
                if (badge) { badge.textContent = "AWS OFFLINE"; badge.className = "badge-regime badge-live"; }
                return;
            }
            if (badge) {
                badge.textContent = `${v.instance_type || "t3.micro"} · ${v.service_status || "ACTIVE"}`;
                badge.className = "badge-regime regime-bull";
            }
            const upEl = document.getElementById("aws-vital-uptime");
            if (upEl) upEl.textContent = `${v.uptime_hours || 0}h Up (${v.instance_type || "t3.micro"})`;
            const cpuEl = document.getElementById("aws-vital-cpu");
            if (cpuEl) cpuEl.textContent = `CPU 1m Load: ${v.cpu_load_1m ?? "--"}`;

            const ramEl = document.getElementById("aws-vital-ram");
            if (ramEl) ramEl.textContent = `${v.ram_used_mb || 0} / ${v.ram_total_mb || 0} MB (${v.ram_pct || 0}%)`;
            const diskEl = document.getElementById("aws-vital-disk");
            if (diskEl) diskEl.textContent = `Disk: ${v.disk_used_gb || 0} / ${v.disk_total_gb || 0} GB (${v.disk_pct || 0}%)`;

            const bw = v.bandwidth || {};
            const bwEl = document.getElementById("aws-vital-bw");
            if (bwEl) bwEl.textContent = `${bw.total_gb || 0} GB / ${bw.free_tier_limit_gb || 100} GB`;
            const bwSub = document.getElementById("aws-vital-bw-sub");
            if (bwSub) bwSub.textContent = `RX: ${bw.rx_mb || 0} MB · TX: ${bw.tx_mb || 0} MB (since boot)`;

            const b = v.billing || {};
            const billEl = document.getElementById("aws-vital-bill");
            if (billEl) billEl.textContent = `${b.next_bill_date_utc || "--"} (${b.days_until_next_bill ?? "--"}d)`;
            const billSub = document.getElementById("aws-vital-bill-sub");
            if (billSub) billSub.textContent = `Post-Free: ~$${b.est_post_free_t3_micro_usd || "8.30"}/mo (t3.micro) · ~$${b.est_post_free_t3_medium_usd || "33.00"}/mo (t3.medium)`;
        } catch (err) {
            console.warn("[LiveExecutioner] vitals load failed:", err);
        }
    };

    document.addEventListener("DOMContentLoaded", function () {
        refreshExecutionerStatus();
        window.loadExecutionerHistory();
        window.loadAwsVitals();
        if (!_pollTimer) {
            _pollTimer = setInterval(function () {
                const v = document.getElementById("view-live");
                if (v && v.style.display !== "none") {
                    refreshExecutionerStatus();
                    window.loadAwsVitals();
                }
            }, 5000);
        }
    });
})();
