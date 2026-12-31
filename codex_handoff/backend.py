"""Match kernel writer PIDs to Codex's Unix-socket app servers."""

from __future__ import annotations

import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

from . import bridge
from .clients import client_kind
from .activity import read_activity
from .catalog import ID, Entry, catalog, history_hint
from .conflicts import recent_conflicts
from .rpc import Client
from .scan import Process, Snapshot, process, scan


@dataclass
class Thread:
    id: str
    title: str
    cwd: str
    updated: int
    status: str
    source: str
    pids: list[int]
    route: str
    current: bool
    turn: str = ""
    agent: bool = False
    parent: str = ""
    root: str = ""
    conflict: bool = False
    last_status: str = "unknown"
    activity: dict = field(default_factory=dict)


@dataclass
class Backend:
    pid: int
    start: int
    kind: str
    protected: bool
    threads: list[str]
    stoppable: bool
    transport: str
    ppid: int = 0
    client: str = "unknown"
    bridge_pid: int = 0
    host_pid: int = 0


@dataclass
class Report:
    threads: list[Thread]
    backends: list[Backend]
    warnings: list[str]
    endpoints: dict[int, Path] = field(default_factory=dict)

    def public(self) -> dict:
        return {"threads": [asdict(t) for t in self.threads],
                "backends": [asdict(b) for b in self.backends], "warnings": self.warnings}

    def thread(self, tid: str) -> Thread:
        for t in self.threads:
            if t.id == tid:
                return t
        raise RuntimeError("没有在本机找到该会话。请检查 ID、CODEX_HOME 和连接的主机。")

    def backend(self, pid: int) -> Backend:
        for b in self.backends:
            if b.pid == pid:
                return b
        raise RuntimeError(f"没有找到 PID {pid} 对应的后台，请刷新。")


def default_socket(home: Path) -> Path:
    return home / "app-server-control" / "app-server-control.sock"


def listener(home: Path, proc: Process) -> tuple[str, Path | None]:
    if proc.kind != "app-server":
        return proc.kind, None
    try:
        argv = os.fsdecode(Path(f"/proc/{proc.pid}/cmdline").read_bytes()).rstrip("\0").split("\0")
    except OSError:
        return "unknown", None
    for i, arg in enumerate(argv):
        if arg == "--listen" and i + 1 < len(argv):
            addr = argv[i+1]
        elif arg.startswith("--listen="):
            addr = arg.partition("=")[2]
        else:
            continue
        if addr == "unix://":
            return "unix", default_socket(home)
        if addr.startswith("unix:///"):
            return "unix", Path(addr[7:])
        return "other", None
    return "stdio", None


def loaded(client: Client) -> set[str]:
    ids = set()
    params = {}
    for _ in range(32):
        page = client.rpc("thread/loaded/list", params)
        if not isinstance(page.get("data"), list) or not all(isinstance(t, str) for t in page["data"]):
            raise RuntimeError("无法确认后台加载的会话。")
        ids.update(page["data"])
        cursor = page.get("nextCursor")
        if not cursor:
            return ids
        params = {"cursor": cursor}
    raise RuntimeError("加载中的会话数量超出检查范围。")


def live_status(client: Client, tid: str) -> str:
    result = client.rpc("thread/read", {"threadId": tid, "includeTurns": False})
    thread = result.get("thread")
    if isinstance(thread, dict) and thread.get("id") == tid and isinstance(thread.get("status"), dict):
        status = thread["status"].get("type")
        if status in ("active", "idle"):
            return status
    return "unknown"


def turn_id(client: Client, tid: str) -> str:
    page = client.rpc("thread/turns/list", {"threadId": tid, "limit": 1,
                                           "sortDirection": "desc", "itemsView": "notLoaded"})
    turns = page.get("data")
    if isinstance(turns, list) and turns and isinstance(turns[0], dict):
        turn = turns[0]
        if turn.get("status") == "inProgress" and isinstance(turn.get("id"), str) and turn["id"]:
            return turn["id"]
    raise RuntimeError("未找到可核实的运行中轮次，未发送中断请求。")


def shared_endpoint(home: Path) -> Path:
    """Only open a new session on an already running, verified default daemon."""
    path = default_socket(home)
    if path.exists():
        for p in scan(home).processes.values():
            if listener(home, p)[1] == path:
                try:
                    with Client(path, p.pid) as client:
                        loaded(client)
                    return path
                except (OSError, RuntimeError):
                    continue
    raise RuntimeError("无法连接默认共享后台。请先在此主机执行 codex app-server daemon start，再重试。")


def inspect(home: Path, *, limit: int | None = 80, target: str = "") -> Report:
    return build(home, scan(home), limit=limit, target=target)


def build(home: Path, snapshot: Snapshot, *, limit: int | None, target: str = "") -> Report:
    holders = snapshot.holders
    entries, notes = catalog(home, locked=set(holders))
    current = os.environ.get("CODEX_THREAD_ID") or os.environ.get("CODEX_SESSION_ID")
    report = Report([], [], snapshot.warnings + notes)
    live, turns = {}, {}
    for pid, p in sorted(snapshot.processes.items(), key=lambda pair: pair[1].start):
        threads = sorted(tid for tid, pids in holders.items() if pid in pids)
        protected = p.protected or current in threads
        safe = bool(threads) and not protected and p.kind == "app-server" and not snapshot.warnings
        safe = safe and all(ID.fullmatch(t) and holders[t] == [pid] for t in threads)
        transport, path = listener(home, p)
        bridge_pid, host_pid = 0, p.ppid
        if transport == "stdio":
            parent = process(p.ppid)
            if parent and parent.exe.startswith("python"):
                # Protect a launcher-owned process even if its socket is down.
                host_pid = parent.ppid
                if bridge.endpoint(home, p.ppid).is_socket():
                    bridge_pid = p.ppid
                    for tid in threads:
                        if not ID.fullmatch(tid) or holders[tid] != [pid]:
                            continue
                        try:
                            live[tid] = bridge.request(home, bridge_pid, pid, tid, "status")
                        except (OSError, RuntimeError):
                            safe = False
                            report.warnings.append(f"PID {pid} 的单会话解锁接口不可用，请刷新。")
                            break
        if path and threads:
            try:
                with Client(path, pid) as client:
                    loaded_ids = loaded(client)
                    if loaded_ids != set(threads):
                        safe = False
                        report.warnings.append(f"PID {pid} 的已加载会话与写锁不一致，已禁用整后台终止。")
                    for tid in threads:
                        if tid in loaded_ids and holders[tid] == [pid]:
                            live[tid] = live_status(client, tid)
                            if live[tid] == "active":
                                try:
                                    turns[tid] = turn_id(client, tid)
                                except (OSError, RuntimeError):
                                    # Older versions can still attach without turn pagination.
                                    pass
                    report.endpoints[pid] = path
            except (OSError, RuntimeError):
                safe = False
                report.warnings.append(f"PID {pid} 的 Unix 接口不可用，已保留原后台。")
        report.backends.append(Backend(
            pid, p.start, p.kind, protected, threads, safe, transport, p.ppid,
            client_kind(p, transport, bridge_pid), bridge_pid, host_pid))

    attempts = recent_conflicts(home) if holders else {}
    recent = sorted((e for e in entries.values() if e.id not in holders and not e.agent),
                    key=lambda e: -e.updated)
    wanted = list(holders) + [e.id for e in recent[:limit]]
    if target in entries and target not in wanted:
        wanted.append(target)
    for tid in wanted:
        entry = entries.get(tid, Entry(tid))
        pids = holders.get(tid, [])
        status, source, last_status = "unknown", "unknown", "unknown"
        activity = {}
        if tid in live and (pids[0] in report.endpoints or report.backend(pids[0]).bridge_pid):
            status, source = live[tid], "app-server"
        if pids and status == "unknown":
            # Activity is display evidence. Never promote it to a live status,
            # an attach route, or authorization to interrupt or unsubscribe.
            owner = snapshot.processes.get(pids[0]) if len(pids) == 1 and not snapshot.warnings else None
            activity = read_activity(home, entry, owner)
            if activity:
                source = activity["source"]
                last_status = "idle" if activity["state"] in {"completed", "failed", "interrupted"} else "active"
            else:
                last_status, source = history_hint(home, entry)
        if (not ID.fullmatch(tid) or snapshot.warnings or len(pids) > 1 or
                (pids and pids[0] not in snapshot.processes)):
            route = "blocked"
        elif not pids:
            route = "resume"
        elif source == "app-server" and status != "unknown" and pids[0] in report.endpoints:
            route = "attach"
        else:
            route = "wait"
        # A failed resume alone is historical. A writer alone is normal. Require
        # both for the same main thread, excluding a successful retry by the last requester.
        failed = attempts.get(tid.lower(), [])
        conflict = bool(failed and not entry.agent and route in {"attach", "wait"}
                        and pids[0] != failed[0])
        report.threads.append(Thread(
            tid, entry.title or tid, entry.cwd, entry.updated, status, source, pids, route,
            tid == current, turns.get(tid, ""), agent=entry.agent, parent=entry.parent,
            root=entry.root, conflict=conflict, last_status=last_status, activity=activity))
    return report
