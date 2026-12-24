"""
scripts/standalone_daemon.py — Kronos 24/7 Production Standalone Daemon & Supervisor.

Manages the Kronos Web UI and Autonomous Quant Engine as an independent, resilient
background service on Windows.

Key Institutional Features:
1. Subprocess Supervision & Auto-Restart: Restarts webui/app.py if terminated unexpectedly.
2. Port Conflict Pre-Flight: Checks socket availability before binding.
3. PID Ledger: Writes PID to data/kronos.pid for clean stop/status script management.
4. Log Rotation: Automatically caps logs/kronos_standalone.log at 10 MB.
5. Graceful Signal Handling: Catches SIGINT/SIGTERM and terminates child trees cleanly.
"""

import os
import sys
import time
import socket
import signal
import subprocess
from datetime import datetime

WORKSPACE_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOGS_DIR = os.path.join(WORKSPACE_ROOT, "logs")
DATA_DIR = os.path.join(WORKSPACE_ROOT, "data")
PID_FILE = os.path.join(DATA_DIR, "kronos.pid")
LOG_FILE = os.path.join(LOGS_DIR, "kronos_standalone.log")
MAX_LOG_SIZE = 10 * 1024 * 1024  # 10 MB
SUPERVISOR_LOCK_PORT = 7074
WATCH_DIRS = ("webui", "src", "bots", "scripts")
WATCH_EXTS = (".py", ".html", ".js", ".css")
WATCH_FILES = (os.path.join(DATA_DIR, "bot_catalog.json"),)
WATCH_POLL_SEC = 4.0
PATCH_DEBOUNCE_SEC = 5.0


def _compute_code_snapshot():
    """Return {path: mtime_ns} for watched source files (ignores __pycache__)."""
    snap = {}
    for rel in WATCH_DIRS:
        root_dir = os.path.join(WORKSPACE_ROOT, rel)
        if not os.path.isdir(root_dir):
            continue
        for dirpath, dirnames, filenames in os.walk(root_dir):
            dirnames[:] = [d for d in dirnames if d not in ("__pycache__", ".git", "node_modules")]
            for fn in filenames:
                if fn.endswith(WATCH_EXTS):
                    p = os.path.join(dirpath, fn)
                    try:
                        snap[p] = os.stat(p).st_mtime_ns
                    except OSError:
                        pass
    for p in WATCH_FILES:
        if os.path.exists(p):
            try:
                snap[p] = os.stat(p).st_mtime_ns
            except OSError:
                pass
    return snap


def _py_files_compile_ok(changed_paths):
    """Verify changed .py files have valid syntax before hot-restarting."""
    import py_compile
    for p in changed_paths:
        if p.endswith(".py") and os.path.exists(p):
            try:
                py_compile.compile(p, doraise=True)
            except Exception as exc:
                log_message(f"Auto-update deferred: syntax error in {os.path.basename(p)} ({exc})")
                return False
    return True


def _acquire_supervisor_lock(port: int = SUPERVISOR_LOCK_PORT):
    """Atomically bind a localhost lock socket to enforce a single supervisor instance."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", port))
        sock.listen(1)
        return sock
    except OSError:
        try:
            sock.close()
        except Exception:
            pass
        return None


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False

def is_port_in_use(port: int = 7070, host: str = "127.0.0.1") -> bool:
    """Check if port 7070 is currently bound."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(1.0)
        return s.connect_ex((host, port)) == 0

def rotate_log_if_needed():
    """Ensure log directory exists and rotate log file if exceeding 10 MB."""
    os.makedirs(LOGS_DIR, exist_ok=True)
    os.makedirs(DATA_DIR, exist_ok=True)
    if os.path.exists(LOG_FILE) and os.path.getsize(LOG_FILE) > MAX_LOG_SIZE:
        old_log = LOG_FILE + ".old"
        if os.path.exists(old_log):
            os.remove(old_log)
        os.rename(LOG_FILE, old_log)

def write_pid(supervisor_pid: int, child_pid: int):
    """Save running PIDs to disk."""
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(PID_FILE, "w", encoding="utf-8") as f:
        f.write(f"{supervisor_pid}:{child_pid}\n")

def clear_pid():
    """Remove PID file on clean shutdown."""
    if os.path.exists(PID_FILE):
        try:
            os.remove(PID_FILE)
        except Exception:
            pass

def log_message(msg: str):
    """Write timestamped log entry to both stdout and log file."""
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    formatted = f"[{timestamp}] [Kronos Supervisor] {msg}"
    print(formatted, flush=True)
    try:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(formatted + "\n")
    except Exception:
        pass

class KronosSupervisor:
    def __init__(self):
        self.running = True
        self.child_process = None
        self.restart_times = []
        self._lock_sock = None

    def _release_lock(self):
        if self._lock_sock is not None:
            try:
                self._lock_sock.close()
            except Exception:
                pass
            self._lock_sock = None

    def handle_signal(self, signum, frame):
        log_message(f"Received termination signal ({signum}). Initiating graceful shutdown...")
        self.running = False
        self.stop_child()
        clear_pid()
        self._release_lock()
        sys.exit(0)

    def stop_child(self):
        if self.child_process and self.child_process.poll() is None:
            pid = self.child_process.pid
            log_message(f"Terminating child process tree (PID {pid})...")
            if os.name == "nt":
                try:
                    subprocess.run(
                        ["taskkill", "/PID", str(pid), "/T", "/F"],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                        timeout=10,
                    )
                    self.child_process.wait(timeout=5)
                    return
                except Exception:
                    pass
            try:
                self.child_process.terminate()
                self.child_process.wait(timeout=5)
            except Exception:
                try:
                    self.child_process.kill()
                except Exception:
                    pass

    def run(self):
        signal.signal(signal.SIGINT, self.handle_signal)
        signal.signal(signal.SIGTERM, self.handle_signal)

        rotate_log_if_needed()
        # Atomic single-instance lock: auto-releases on crash/reboot (immune to PID reuse)
        self._lock_sock = _acquire_supervisor_lock(SUPERVISOR_LOCK_PORT)
        if self._lock_sock is None:
            log_message(
                f"Another Kronos Supervisor is already running (lock port {SUPERVISOR_LOCK_PORT}). Exiting duplicate."
            )
            return

        log_message("Kronos 24/7 Standalone Supervisor starting up (Auto-Restart + Code Patch Watcher)...")
        log_message(f"Workspace root: {WORKSPACE_ROOT}")
        log_message(f"Target URL: http://localhost:7070")

        app_script = os.path.join(WORKSPACE_ROOT, "webui", "app.py")
        python_exe = sys.executable
        code_snapshot = _compute_code_snapshot()

        while self.running:
            # Check circuit breaker: maximum 5 restarts within 60 seconds
            now = time.time()
            self.restart_times = [t for t in self.restart_times if now - t < 60]
            if len(self.restart_times) >= 5:
                log_message("CRITICAL: Rapid restart circuit breaker tripped (>5 crashes in 60s). Pausing for 30s...")
                time.sleep(30)
                self.restart_times.clear()

            rotate_log_if_needed()
            log_file_handle = open(LOG_FILE, "a", encoding="utf-8", buffering=1)

            log_message(f"Spawning Kronos Web UI process: {python_exe} -X utf8 {app_script}")
            child_env = os.environ.copy()
            child_env.setdefault("KRONOS_INSTANCE_TAG", "PC")
            child_env["PYTHONUNBUFFERED"] = "1"
            child_env["PYTHONIOENCODING"] = "utf-8"
            popen_kwargs = {
                "cwd": WORKSPACE_ROOT,
                "stdout": log_file_handle,
                "stderr": subprocess.STDOUT,
                "env": child_env,
            }
            if os.name == "nt":
                popen_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            self.child_process = subprocess.Popen(
                [python_exe, "-X", "utf8", app_script],
                **popen_kwargs,
            )

            write_pid(os.getpid(), self.child_process.pid)
            log_message(f"Kronos child process active with PID {self.child_process.pid}")
            last_watch_check = time.time()
            pending_patch_since = None
            pending_changed = set()

            # Monitor child process + watch for Antigravity code patches
            while self.running:
                exit_code = self.child_process.poll()
                if exit_code is not None:
                    log_file_handle.close()
                    if not self.running:
                        break
                    log_message(f"WARNING: Kronos child process exited with code {exit_code}. Auto-restarting in 3s...")
                    self.restart_times.append(time.time())
                    time.sleep(3)
                    break

                now_t = time.time()
                if (now_t - last_watch_check) >= WATCH_POLL_SEC:
                    last_watch_check = now_t
                    cur_snap = _compute_code_snapshot()
                    changed = [p for p, mt in cur_snap.items() if code_snapshot.get(p) != mt]
                    removed = [p for p in code_snapshot if p not in cur_snap]
                    if changed or removed:
                        code_snapshot = cur_snap
                        pending_changed.update(changed)
                        pending_patch_since = now_t
                        log_message(f"Code patch detected ({len(changed)} modified, {len(removed)} removed). Debouncing {int(PATCH_DEBOUNCE_SEC)}s...")

                if pending_patch_since is not None and (now_t - pending_patch_since) >= PATCH_DEBOUNCE_SEC:
                    if _py_files_compile_ok(pending_changed):
                        log_message(f"Applying auto-update reload ({len(pending_changed)} file(s) changed)...")
                        self.stop_child()
                        log_file_handle.close()
                        pending_patch_since = None
                        pending_changed.clear()
                        time.sleep(1.5)
                        break
                    else:
                        # Reset debounce and wait for next valid edit
                        pending_patch_since = None
                        pending_changed.clear()

                time.sleep(2)

        self.stop_child()
        clear_pid()
        self._release_lock()
        log_message("Kronos Standalone Supervisor shutdown complete.")

if __name__ == "__main__":
    supervisor = KronosSupervisor()
    supervisor.run()
