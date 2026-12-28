"""
webui/darwin_blueprint.py — Dedicated Flask Blueprint for /darwin-arena Natural Selection UI.

Exposes live Darwin 50 -> 12 Funnel, Dual-Plane 2D (x_t, y_t) Regime Grid, Bot-to-Habitat
Alignment Matrix (Macro, Apex, Tiger, HVN + ALPHA Brain; NEON Air-Gapped), Stream Guard,
and MAP-Elites Champion Genomes.
"""

from __future__ import annotations

from typing import Optional
from flask import Blueprint, jsonify, render_template, request

from src.quant.darwin.live_arena_daemon import DarwinLiveArenaDaemon


def create_darwin_blueprint(
    daemon: Optional[DarwinLiveArenaDaemon] = None,
    auto_start_ws: bool = True,
) -> Blueprint:
    """Factory creating the isolated Flask Blueprint for /darwin-arena and /api/darwin/*."""
    dm = daemon or DarwinLiveArenaDaemon()
    if auto_start_ws:
        dm.start()

    bp = Blueprint("darwin_arena", __name__)
    bp.darwin_daemon = dm  # type: ignore[attr-defined]

    @bp.route("/darwin-arena")
    def darwin_arena_page():
        return render_template("darwin_arena.html")

    @bp.route("/api/darwin/state", methods=["GET"])
    def api_darwin_state():
        return jsonify(dm.build_dashboard_payload())

    @bp.route("/api/darwin/allocations/<bot_id>", methods=["GET"])
    def api_darwin_bot_allocations(bot_id: str):
        limit = request.args.get("limit", default=8, type=int)
        return jsonify(dm.get_allocated_assets(bot_id, limit=max(1, min(36, limit))))

    @bp.route("/api/darwin/control/mode", methods=["POST"])
    def api_darwin_mode():
        payload = request.get_json(silent=True) or {}
        mode = str(payload.get("mode") or ("ENFORCE" if dm.enforcement_mode == "ADVISORY" else "ADVISORY")).upper()
        try:
            updated = dm.set_enforcement_mode(mode)
            dm.persist_snapshot()
            return jsonify({"ok": True, "enforcement_mode": updated, "enforcement_active": dm.should_enforce()})
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    @bp.route("/api/darwin/control/bot-mode", methods=["POST"])
    def api_darwin_bot_mode():
        payload = request.get_json(silent=True) or {}
        bot_id = str(payload.get("bot_id") or "").strip().upper()
        mode = str(payload.get("mode") or "").strip().upper()
        if not bot_id or mode not in ("ENFORCE", "ADVISORY"):
            return jsonify({"error": "bot_id and mode (ENFORCE|ADVISORY) are required"}), 400
        try:
            applied = dm.set_bot_enforcement_mode(bot_id, mode)
            dm.persist_snapshot()
            return jsonify({"ok": True, "bot_id": bot_id, "mode": applied})
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    @bp.route("/api/darwin/control/symbol", methods=["POST"])
    def api_darwin_symbol_control():
        payload = request.get_json(silent=True) or {}
        symbol = str(payload.get("symbol") or "").strip().upper()
        action = str(payload.get("action") or "").strip().upper()
        try:
            res = dm.set_symbol_control(symbol, action)
            return jsonify({"ok": True, **res})
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400

    @bp.route("/api/darwin/control/bot-push", methods=["POST"])
    def api_darwin_bot_push():
        """Habitat-strict operator push/unpush of an asset to a compatible bot (with TTL auto-expiry)."""
        payload = request.get_json(silent=True) or {}
        bot_id = str(payload.get("bot_id") or "").strip().upper()
        symbol = str(payload.get("symbol") or "").strip().upper()
        action = str(payload.get("action") or "PUSH").strip().upper()
        ttl_hours = float(payload.get("ttl_hours") or 4.0)
        if not bot_id or not symbol:
            return jsonify({"error": "bot_id and symbol are required"}), 400
        try:
            if action in ("REMOVE", "UNPUSH", "UNPIN"):
                res = dm.unpush_symbol_from_bot(bot_id, symbol)
            else:
                res = dm.push_symbol_to_bot(bot_id, symbol, ttl_hours=ttl_hours)
            return jsonify({"ok": True, **res})
        except ValueError as exc:
            return jsonify({"ok": False, "error": str(exc)}), 400

    @bp.route("/api/darwin/control/calibrate", methods=["POST"])
    def api_darwin_calibrate():
        try:
            res = dm.run_map_elites_calibration()
            return jsonify(res)
        except RuntimeError as exc:
            return jsonify({"ok": False, "error": str(exc)}), 403

    @bp.route("/api/darwin/control/advance", methods=["POST"])
    def api_darwin_advance():
        res = dm.advance_bar_now()
        return jsonify({"ok": True, **res})

    return bp
