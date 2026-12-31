"""Read local Linux writer locks without opening any Codex lock file for writing."""

from __future__ import annotations

import os
import re
import stat
import sys
from dataclasses import dataclass
from pathlib import Path

_PROC = Path("/proc")
_CODEX = re.compile(r"codex(?:-(?:x86_64|aarch64)-unknown-linux-(?:gnu|musl))?")
_LOCK = re.compile(r"([a-zA-Z0-9_-]+)\.lock")
Key = tuple[int, int, int]


@dataclass(frozen=True)
class Process:
    pid: int
    ppid: int
    start: int  # Clock ticks from field 22 in /proc/<pid>/stat.
    state: str
    exe: str
    kind: str
    protected: bool = False


@dataclass
class Snapshot:
    processes: dict[int, Process]
    holders: dict[str, list[int]]  # -1 denotes a writer without a verified PID.
    warnings: list[str]


def _kind(exe: str, argv: list[str]) -> str:
    if not _CODEX.fullmatch(exe):
        return "other"
    # Match a server invocation conservatively. A proxy, a daemon-management
    # command, and a prompt containing the word "app-server" are not servers.
    options = {
        "-c", "--config", "--enable", "--disable", "--listen", "--forced-login-method",
        "--log-dir", "--startup-client-info", "--cloud-skills-snapshot", "--code-mode-host",
        "--ws-auth", "--ws-token-file", "--ws-token-sha256", "--ws-shared-secret-file",
        "--ws-issuer", "--ws-audience", "--ws-max-clock-skew-seconds",
    }
    flags = {"--strict-config", "--analytics-default-enabled", "--stdio"}
    server = False
    args = iter(argv[1:])
    for token in args:
        if token == "app-server" and not server:
            server = True
        elif token in options:
            if next(args, None) is None:
                return "cli"
        elif token in flags or ("=" in token and token.split("=", 1)[0] in options):
            continue
        else:
            return "cli"
    return "app-server" if server else "cli"


def _stat(root: Path) -> tuple[str, int, int]:
    # A process name can itself contain spaces or parentheses.
    fields = (root / "stat").read_bytes().rsplit(b")", 1)[1].split()
    return fields[0].decode("ascii"), int(fields[1]), int(fields[19])


def _ancestors() -> set[int]:
    pid = os.getpid()
    seen = set()
    while pid and pid not in seen:
        seen.add(pid)
        try:
            _, pid, _ = _stat(_PROC / str(pid))
        except (OSError, ValueError, IndexError):
            break
    return seen


def _process(pid: int, ancestors: set[int]) -> Process | None:
    root = _PROC / str(pid)
    try:
        if pid <= 0 or root.stat().st_uid != os.getuid():
            return None
        _, _, start = _stat(root)
        exe = os.path.basename(os.readlink(root / "exe")).removesuffix(" (deleted)")
        argv = []
        if _CODEX.fullmatch(exe):
            argv = os.fsdecode((root / "cmdline").read_bytes()).rstrip("\0").split("\0")
        state, ppid, now = _stat(root)
        if start != now or state in {"Z", "X"}:
            return None
        return Process(pid, ppid, start, state, exe, _kind(exe, argv), pid in ancestors)
    except (OSError, ValueError, IndexError):
        return None


def process(pid: int) -> Process | None:
    """Check a current-user PID again before acting on an earlier snapshot."""
    return _process(pid, _ancestors())


def _key(info: os.stat_result) -> Key:
    return os.major(info.st_dev), os.minor(info.st_dev), info.st_ino


def _writer(line: str) -> tuple[Key, int] | None:
    # Both /proc/locks and the part after "lock:" in fdinfo have this format.
    fields = line.split()
    if len(fields) < 6 or fields[1] == "->" or fields[3] != "WRITE":
        return None
    try:
        major, minor, inode = fields[5].split(":")
        return (int(major, 16), int(minor, 16), int(inode)), int(fields[4])
    except ValueError:
        return None


def _fd_writers(root: Path, directory: str):
    # fdinfo can still identify a writer if the pathname has been unlinked
    # or now points to a new inode. Merely having the file open proves nothing.
    for fd in (root / "fd").iterdir():
        try:
            target = os.readlink(fd).removesuffix(" (deleted)")
            parent, name = os.path.split(target)
            if parent != directory or not (match := _LOCK.fullmatch(name)):
                continue
            key = _key(fd.stat())
            info = (root / "fdinfo" / fd.name).read_text()
            for line in info.splitlines():
                if line.startswith("lock:") and (writer := _writer(line[5:])):
                    # Ignore inherited descriptors belonging to a different PID.
                    if writer[0] == key and writer[1] in {-1, int(root.name)}:
                        yield key, match[1]
        except (FileNotFoundError, ProcessLookupError):
            continue


def scan(home: Path) -> Snapshot:
    """Return a best-effort snapshot for the caller's user and PID namespace."""
    if sys.platform != "linux":
        return Snapshot({}, {}, ["本机写锁检测需要 Linux /proc，请在运行 Codex 的 Linux 主机上执行。"])
    warnings: list[str] = []
    processes: dict[int, Process] = {}
    holders: dict[str, set[int]] = {}
    names: dict[Key, set[str]] = {}
    owners: dict[Key, set[int]] = {}
    directory = (home / "thread-writer-locks").resolve()
    try:
        for path in directory.iterdir():
            if not (match := _LOCK.fullmatch(path.name)):
                continue
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if stat.S_ISREG(info.st_mode):
                names.setdefault(_key(info), set()).add(match[1])
    except FileNotFoundError:
        pass
    except OSError as error:
        warnings.append(f"无法完整读取写锁目录，{error}")

    ancestors = _ancestors()
    try:
        roots = list(_PROC.iterdir())
    except OSError as error:
        return Snapshot({}, {}, [f"无法扫描进程，{error}"])
    for root in roots:
        if not root.name.isdecimal():
            continue
        pid = int(root.name)
        p = _process(pid, ancestors)
        if p is None:
            continue
        if p.kind == "app-server":
            processes[pid] = p
        try:
            for key, thread in _fd_writers(root, str(directory)):
                processes[pid] = p
                holders.setdefault(thread, set()).add(pid)
                owners.setdefault(key, set()).add(pid)
        except (FileNotFoundError, ProcessLookupError):
            continue
        except OSError as error:
            if p.kind in {"app-server", "cli"}:
                warnings.append(f"无法完整检查 PID {pid} 的文件描述符，{error}")

    try:
        lines = (_PROC / "locks").read_text().splitlines()
    except OSError as error:
        warnings.append(f"无法读取内核锁记录，仅使用 fdinfo，{error}")
        lines = []
    for line in lines:
        writer = _writer(line)
        if not writer:
            continue
        key, pid = writer
        if key not in names:
            continue
        if pid == -1 and owners.get(key):
            # OFD locks have no PID in /proc/locks. Use the verified fdinfo.
            pids = owners[key]
        elif pid > 0 and (p := _process(pid, ancestors)) is not None:
            processes[pid] = p
            pids = {pid}
        else:
            pids = {-1}
            warnings.append("存在无法确认所属进程的会话写锁。")
        for thread in names[key]:
            holders.setdefault(thread, set()).update(pids)

    return Snapshot(processes, {k: sorted(v) for k, v in holders.items()}, list(dict.fromkeys(warnings)))
