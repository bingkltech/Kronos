"""
scripts/run_kronos_ai_challengers.py — Standalone CLI Runner for BOT-09 · SIGMA-STAT AI.

Note:
- Inside the Kronos Web UI (`webui/app.py`), BOT-09 (`Bot09SigmaStatRunner`) and BOT-10
  (`Bot10WhaleFlowRunner`) run natively in-process via independent 24/7 Watchdog threads.
- This script is kept as an optional standalone CLI entry point for headless BOT-09 paper testing
  with a single-instance TCP lock (port 7076) so duplicate runners can never collide.
"""

from __future__ import annotations

import logging
import os
import signal
import socket
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from src.quant.alpha.experience_recorder import AlphaExperienceRecorder
from src.quant.bot09_sigma_stat.bot09_runner import Bot09SigmaStatRunner

logging.basicConfig(
    level=logging.INFO,
    format="[%(asctime)s UTC] [%(levelname)s] [%(name)s] %(message)s",
)
logger = logging.getLogger("kronos.bot09_cli")


def main() -> None:
    lock_sock = None
    if os.getenv("KRONOS_DISABLE_INSTANCE_LOCK", "0") != "1":
        lock_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            lock_sock.bind(("127.0.0.1", 7076))
            lock_sock.listen(1)
        except OSError:
            try:
                lock_sock.close()
            except Exception:
                pass
            logger.info("[SINGLE-INSTANCE] Another BOT-09 CLI runner holds lock port 7076. Exiting cleanly.")
            return
    try:
        logger.info("Booting standalone BOT-09 · SIGMA-STAT AI Paper Runner...")
        recorder = AlphaExperienceRecorder()
        bot09 = Bot09SigmaStatRunner(experience_recorder=recorder)
        bot09.load_required_models(model_mode=bot09.cfg.model_mode, local_files_only=False)
        bot09.auto_trade = True
        bot09.start_daemon()
        logger.info("[BOT-09 SIGMA-STAT] Live 24/7 paper daemon started -> %s", bot09.data_dir)
        try:
            bot09.run_cycle_now(allow_auto_entry=True)
        except Exception as exc:
            logger.warning("[BOT-09 SIGMA-STAT] initial cycle notice: %s", exc)

        stop_flag = False

        def _handle_sig(_sig, _frame):
            nonlocal stop_flag
            stop_flag = True

        signal.signal(signal.SIGINT, _handle_sig)
        signal.signal(signal.SIGTERM, _handle_sig)
        while not stop_flag:
            time.sleep(5.0)
        logger.info("Shutting down standalone BOT-09 · SIGMA-STAT AI...")
        bot09.stop_daemon()
    finally:
        if lock_sock is not None:
            try:
                lock_sock.close()
            except Exception:
                pass


if __name__ == "__main__":
    main()
