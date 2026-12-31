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
    parent: str = ""
    root: str = ""

    def __post_init__(self) -> None:
        if not self.agent:
            self.root = self.id


def clean(value: str, length: int = 140) -> str:
    value = "".join(" " if unicodedata.category(c) in ("Cc", "Cf") else c for c in value)
    return " ".join(value.split())[:length]


def _database(home: Path, name: str) -> Path | None:
    versions = [(int(p.stem.rsplit("_", 1)[1]), p) for p in home.glob(name + "_*.sqlite")
                if p.stem.rsplit("_", 1)[1].isdigit()]
    return max(versions)[1] if versions else None


def _readonly(path: Path):
    return closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, timeout=0.5))


def _agent_source(source: object) -> tuple[bool, str]:
    if isinstance(source, str):
        if source.lower() == "subagent":
            return True, ""
        if not source.lstrip().startswith("{"):
            return False, ""
        try:
            source = json.loads(source)
        except (ValueError, RecursionError):
            return False, ""
    if not isinstance(source, dict) or not ("subagent" in source or "subAgent" in source):
        return False, ""
    info = source.get("subagent", source.get("subAgent"))
    if isinstance(info, dict):
        spawn = info.get("thread_spawn", info.get("threadSpawn", info))
        if isinstance(spawn, dict):
            parent = spawn.get("parent_thread_id", spawn.get("parentThreadId"))
            return True, parent if isinstance(parent, str) else ""
    return True, ""


def _families(entries: dict[str, Entry], parents: dict[str, set[str]]) -> None:
    # Keep unresolved children distinct. Titles, paths and shared PIDs are not ancestry.
    links = {tid: next(iter(ids)) if len(ids) == 1 else "" for tid, ids in parents.items()}
    roots = {tid: tid for tid, entry in entries.items() if not entry.agent and tid not in links}
    for tid, entry in entries.items():
        if tid in links:
            entry.agent = True
            entry.parent = links[tid]
        if entry.agent:
            chain = set()
            node = tid
            while node in links and node not in roots and node not in chain:
                chain.add(node)
                node = links[node]
            entry.root = roots.get(node, "")
            roots.update(dict.fromkeys(chain, entry.root))


def _threads(con: sqlite3.Connection, locked: set[str]) -> dict[str, Entry]:
    entries, archived = {}, set()
    parents: dict[str, set[str]] = {}

    def link(child: object, parent: object) -> None:
        if (isinstance(child, str) and ID.fullmatch(child)
                and isinstance(parent, str) and ID.fullmatch(parent)):
            parents.setdefault(child, set()).add(parent)

    # Keep the thread rows and spawn edges in the same read-only snapshot.
    con.execute("BEGIN")
    columns = {r[1] for r in con.execute("PRAGMA table_info(threads)")}
    if "id" not in columns:
        raise sqlite3.DatabaseError("缺少 threads.id")
    fields = ("id", "name", "title", "cwd", "updated_at", "rollout_path", "archived",
              "source", "thread_source", "agent_path", "agent_nickname", "agent_role",
              "parent_thread_id", "attached_thread_parent_id")
    select = ", ".join(k if k in columns else "NULL" for k in fields)
    for row in con.execute("SELECT " + select + " FROM threads"):
        (tid, name, title, cwd, ts, path, hidden, source, thread_source, agent_path,
         nickname, role, parent, attached) = row
        if not isinstance(tid, str) or not ID.fullmatch(tid):
            continue
        agent, spawn = _agent_source(source)
        internal, origin = _agent_source(thread_source)
        agent = bool(agent or internal or nickname or role
                     or (agent_path and agent_path != "/root"))
        link(tid, spawn)
        link(tid, origin)
        link(tid, parent)
        if agent:
            link(tid, attached)
        if hidden and hidden != "0":
            archived.add(tid)
            entries[tid] = Entry(tid, agent=agent)
        else:
            entries[tid] = Entry(tid, clean(str(name or title or "")), str(cwd or ""),
                                 int(ts or 0), str(path or ""), agent)
    columns = {r[1] for r in con.execute("PRAGMA table_info(thread_spawn_edges)")}
    for child, parent in (("child_thread_id", "parent_thread_id"), ("child_id", "parent_id")):
        if {child, parent} <= columns:
            for row in con.execute(f"SELECT {child}, {parent} FROM thread_spawn_edges"):
                link(*row)
            break
    # A still-locked child may have been archived or removed from the thread
    # table before the server releases its writer. Preserve its role, not its title.
    for tid in locked.intersection(parents):
        entries.setdefault(tid, Entry(tid))
    # Archived ancestors and edges through missing intermediate rows still identify a root.
    _families(entries, parents)
    return {tid: entry for tid, entry in entries.items() if tid not in archived or tid in locked}


def catalog(home: Path, *, locked: set[str] | None = None) -> tuple[dict[str, Entry], list[str]]:
    entries, warnings = {}, []
    db = _database(home, "state")
    if db:
        try:
            with _readonly(db) as con:
                return _threads(con, locked or set()), warnings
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
