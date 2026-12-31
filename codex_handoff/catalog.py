"""Read local Codex metadata. Never write a rollout or modify a lock."""

from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

ID = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")


@dataclass
class Entry:
    id: str
    title: str = ""
    cwd: str = ""
    updated: int = 0
    path: str = ""
    agent: bool = False


def clean(value: str, length: int = 140) -> str:
    value = "".join(" " if unicodedata.category(c) in ("Cc", "Cf") else c for c in value)
    return " ".join(value.split())[:length]


def _database(home: Path, name: str) -> Path | None:
    versions = [(int(p.stem.rsplit("_", 1)[1]), p) for p in home.glob(name + "_*.sqlite")
                if p.stem.rsplit("_", 1)[1].isdigit()]
    return max(versions)[1] if versions else None


def _readonly(path: Path):
    return closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.5))


def catalog(home: Path) -> tuple[dict[str, Entry], list[str]]:
    entries, warnings = {}, []
    db = _database(home, "state")
    if db:
        try:
            with _readonly(db) as con:
                columns = {r[1] for r in con.execute("PRAGMA table_info(threads)")}
                if "id" not in columns:
                    raise sqlite3.DatabaseError("缺少 threads.id")
                fields = ["id", "name", "title", "cwd", "updated_at", "rollout_path", "source"]
                select = ", ".join(k if k in columns else "NULL" for k in fields)
                where = " WHERE archived=0" if "archived" in columns else ""
                for tid, name, title, cwd, ts, path, source in con.execute("SELECT " + select + " FROM threads" + where):
                    if not isinstance(tid, str) or not ID.fullmatch(tid):
                        continue
                    agent = "subagent" in str(source).lower()
                    entries[tid] = Entry(tid, clean(str(name or title or "")), str(cwd or ""),
                                         int(ts or 0), str(path or ""), agent)
            return entries, warnings
        except (sqlite3.Error, ValueError, OSError) as exc:
            warnings.append(f"会话数据库读取不完整，尝试读取会话索引。{exc}")
    index = home / "session_index.jsonl"
    try:
        with index.open("rb") as f:
            for line in f:
                try:
                    data = json.loads(line)
                    tid = data["id"]
                    if isinstance(tid, str) and ID.fullmatch(tid):
                        entries.pop(tid, None)
                        entries[tid] = Entry(tid, clean(str(data.get("thread_name") or "")))
                except (KeyError, ValueError, TypeError):
                    continue
        entries = dict(reversed(entries.items()))
    except FileNotFoundError:
        pass
    except OSError as exc:
        warnings.append(f"会话索引不可读。{exc}")
    return entries, warnings


def _tail_status(home: Path, entry: Entry) -> str:
    # Only a recent lifecycle event is evidence, and only while the lock exists.
    if not entry.path:
        return "unknown"
    try:
        path = Path(entry.path).resolve()
        if not path.is_relative_to((home / "sessions").resolve()) or not path.is_file():
            return "unknown"
        with path.open("rb") as f:
            size = f.seek(0, 2)
            f.seek(max(0, size - 1024 * 1024))
            lines = f.read(1024 * 1024).splitlines()
        for line in reversed(lines):
            if b'event_msg' not in line:
                continue
            try:
                event = json.loads(line)
                if event["type"] != "event_msg":
                    continue
                kind = event["payload"]["type"]
            except (KeyError, TypeError, ValueError, RecursionError):
                continue
            if kind in ("task_started", "turn_started"):
                return "active"
            if kind in ("task_complete", "turn_completed", "turn_aborted"):
                return "idle"
    except (OSError, RuntimeError, ValueError):
        pass
    return "unknown"


def estimate(home: Path, entry: Entry) -> tuple[str, str]:
    status = _tail_status(home, entry)
    if status != "unknown":
        return status, "rollout"
    db = _database(home, "thread_history")
    if db:
        try:
            with _readonly(db) as con:
                row = con.execute("SELECT status FROM thread_turns WHERE thread_id=? "
                                  "ORDER BY rollout_ordinal DESC LIMIT 1", (entry.id,)).fetchone()
                if row and row[0] in ("inProgress", "in_progress"):
                    return "active", "history"
                if row and row[0] in ("completed", "failed", "interrupted"):
                    return "idle", "history"
        except (sqlite3.Error, OSError):
            pass
    return "unknown", "unknown"
