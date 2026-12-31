"""Read lifecycle evidence for a writer. This is never a live RPC status."""

from __future__ import annotations

import json
import os
import sqlite3
import stat
import time
from datetime import datetime
from functools import lru_cache
from pathlib import Path

from .catalog import Entry, _database, _readonly
from .scan import Process

_TAIL_LIMIT = 1024 * 1024
_ENDED = {"completed", "interrupted", "failed"}
_EVENTS = {
    "task_started": "started", "turn_started": "started",
    "task_complete": "completed", "turn_completed": "completed",
    "turn_aborted": "interrupted", "task_aborted": "interrupted",
    "turn_failed": "failed", "task_failed": "failed",
}


@lru_cache(maxsize=1)
def _boot_time() -> int:
    # /proc/uptime can be virtualized independently of the process start
    # ticks in a container. Use the same /proc/stat clock as ps.
    with Path("/proc/stat").open() as stream:
        return next(int(line.split()[1]) for line in stream if line.startswith("btime "))


def _owner_start(owner: Process | None) -> float | None:
    if owner is None or owner.start <= 0:
        return None
    try:
        ticks = os.sysconf("SC_CLK_TCK")
        boot = _boot_time()
        if ticks > 0 and boot > 0:
            start = boot + owner.start / ticks
            if start <= time.time() + 1:
                return start
    except (OSError, ValueError, IndexError, OverflowError, StopIteration):
        pass
    return None


def _seconds(value: object) -> int:
    return value if type(value) is int and 0 < value <= time.time() + 1 else 0


def _start_state(at: int, owner: Process | None, projected: bool) -> str:
    start = _owner_start(owner)
    # The history timestamp has second precision. A same-second restart
    # cannot establish which process actually began the turn.
    if not at or start is None:
        return "started"
    if at + 1 <= start:
        return "unfinished"
    return "inProgress" if projected and at > start else "started"


def _history(home: Path, tid: str, size: int, owner: Process | None) -> dict:
    try:
        db = _database(home, "thread_history")
        if db is None:
            return {}
        with _readonly(db) as con:
            row = con.execute("""
                SELECT t.status, t.started_at, t.completed_at
                FROM thread_turns AS t JOIN thread_history_projection_state AS p
                  ON p.thread_id = t.thread_id
                WHERE t.thread_id = ? AND p.next_rollout_byte_offset = ?
                ORDER BY t.rollout_ordinal DESC LIMIT 1
            """, (tid, size)).fetchone()
    except (OSError, ValueError, sqlite3.Error):
        return {}
    if not row:
        return {}
    status, started, completed = row
    if status in _ENDED:
        at = _seconds(completed)
    elif status in ("inProgress", "in_progress") and completed is None:
        at = _seconds(started)
        status = _start_state(at, owner, projected=True)
    else:
        return {}
    return {"state": status, "at": at, "source": "history"}


def _event_time(event: dict, state: str) -> int:
    field = "completed_at" if state in _ENDED else "started_at"
    at = _seconds(event["payload"].get(field))
    if at:
        return at
    stamp = event.get("timestamp")
    if isinstance(stamp, str):
        try:
            dt = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            if dt.tzinfo:
                return _seconds(int(dt.timestamp()))
        except (OSError, ValueError, OverflowError):
            pass
    return 0


def _tail(path: Path, size: int, owner: Process | None) -> dict:
    # Read only a bounded suffix and discard partial records on either edge.
    start = max(0, size - _TAIL_LIMIT - 1)
    with path.open("rb") as stream:
        stream.seek(start)
        data = stream.read(size - start)
    if start:
        data = data.partition(b"\n")[2]
    for line in reversed(data.split(b"\n")[:-1]):
        if b"event_msg" not in line:
            continue
        try:
            event = json.loads(line)
            if event["type"] != "event_msg":
                continue
            state = _EVENTS.get(event["payload"]["type"])
        except (ValueError, KeyError, TypeError, RecursionError):
            continue
        if state:
            at = _event_time(event, state)
            if state == "started":
                state = _start_state(at, owner, projected=False)
            return {"state": state, "at": at, "source": "rollout"}
    return {}


def read_activity(home: Path, entry: Entry, owner: Process | None) -> dict:
    """Prefer a synchronized history projection even for turns larger than the tail."""
    if not entry.path:
        return {}
    try:
        path = Path(entry.path).resolve()
        if not path.is_relative_to((home / "sessions").resolve()):
            return {}
        initial = path.stat()
        if not stat.S_ISREG(initial.st_mode) or initial.st_size == 0:
            return {}
        result = _history(home, entry.id, initial.st_size, owner)
        current = path.stat()
        if not os.path.samestat(initial, current):
            return {}
        if (result and initial.st_size == current.st_size
                and initial.st_mtime_ns == current.st_mtime_ns):
            return result
        # Missing projection or the writer advanced during our query.
        return _tail(path, current.st_size, owner)
    except (OSError, RuntimeError, ValueError):
        pass
    return {}
