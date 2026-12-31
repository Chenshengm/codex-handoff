"""Read recent Codex resume failures without trying to acquire a writer lock."""

from __future__ import annotations

import re
import sqlite3
import stat
import time
from pathlib import Path

from .catalog import ID, _database, _readonly

_WINDOW = 30 * 60
_PROCESS = re.compile(rf"pid:([1-9][0-9]{{0,6}}):{ID.pattern}")
# A failed resume emits two records, often with NULL thread_id. The UUID
# in the precise store error identifies the thread that could not be opened.
_CONFLICT = re.compile(
    r'app_server\.request\{(?:[^}\r\n]* )?rpc\.method="thread/resume"[ }][^\r\n]*'
    r': (?:failed to initialize thread persistence|Failed to create session)'
    rf': thread-store conflict: thread ({ID.pattern}) already has an active writer'
)


def recent_conflicts(home: Path) -> dict[str, list[int]]:
    """Return distinct failed requesters per UUID, newest first. Zero means unknown.

    The PID in the log is the requesting server. Callers must separately
    verify the current lock owner before treating an old failure as relevant.
    """
    seen: dict[str, list[int]] = {}
    try:
        path = _database(home, "logs")
        if path is None or not stat.S_ISREG(path.lstat().st_mode):
            return {}
        with _readonly(path) as db:
            # Bound the work even on a large log store missing its ts index.
            deadline = time.monotonic() + 0.15
            db.set_progress_handler(lambda: time.monotonic() >= deadline, 2000)
            columns = {row[1] for row in db.execute("PRAGMA table_info(logs)")}
            source = "substr(process_uuid, 1, 64)" if "process_uuid" in columns else "NULL"
            order = ", ".join(f"{name} DESC" for name in ("ts", "ts_nanos", "id") if name in columns)
            if "ts" not in columns:
                return {}
            now = int(time.time())
            rows = db.execute(f"""
                SELECT {source}, feedback_log_body FROM logs
                WHERE ts BETWEEN ? AND ? AND typeof(ts) = 'integer'
                  AND level = 'ERROR'
                  AND target IN ('codex_core::session::session', 'codex_core::session')
                  AND typeof(feedback_log_body) = 'text'
                  AND length(CAST(feedback_log_body AS BLOB)) <= 4096
                  AND feedback_log_body GLOB '* already has an active writer'
                ORDER BY {order} LIMIT 512
            """, (now - _WINDOW, now))
            for source_id, body in rows:
                if match := _CONFLICT.fullmatch(body):
                    proc = _PROCESS.fullmatch(source_id) if isinstance(source_id, str) else None
                    pid = int(proc[1]) if proc else 0
                    requesters = seen.setdefault(match[1].lower(), [])
                    if pid not in requesters:
                        requesters.append(pid)
    except (OSError, sqlite3.Error, ValueError):
        # Missing, busy or incompatible logs provide no conflict evidence.
        return {}
    return seen
