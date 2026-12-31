"""Optional owner-side stdio launcher. Standalone, standard library only.

Forward Codex lines unchanged. Only replies to our own two RPC methods are
consumed here. The local control socket never exposes a generic RPC interface,
thread contents, or the client's data stream.
"""

from __future__ import annotations

import json
import os
import queue
import re
import secrets
import signal
import socket
import stat
import struct
import subprocess
import sys
import threading
from pathlib import Path

_ID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", re.I)
_RESULTS = {"status": {"active", "idle", "unknown"},
            "release": {"unsubscribed", "notSubscribed", "notLoaded"}}


def endpoint(home: Path, bridge_pid: int) -> Path:
    return home / "handoff" / f"{bridge_pid}.sock"


def _peer(conn: socket.socket) -> int:
    pid, uid, _ = struct.unpack("iII", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid() or pid <= 0:
        raise RuntimeError("解锁接口用户身份不匹配。")
    return pid


def _message(conn: socket.socket) -> list:
    data = bytearray()
    while len(data) <= 256:
        chunk = conn.recv(256)
        if not chunk:
            break
        data.extend(chunk)
        if data.endswith(b"\n") and len(data) <= 256:
            msg = json.loads(data)
            if isinstance(msg, list):
                return msg
            break
    raise ValueError("invalid control message")


def _send(conn: socket.socket, data: list):
    conn.sendall(json.dumps(data).encode() + b"\n")


def request(home: Path, bridge_pid: int, server_pid: int, tid: str, action: str) -> str:
    if action not in _RESULTS or not _ID.fullmatch(tid) or min(server_pid, bridge_pid) <= 0:
        raise RuntimeError("无效的解锁请求。")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
        conn.settimeout(5 if action == "release" else 2)
        conn.connect(os.fsencode(endpoint(home, bridge_pid)))
        if _peer(conn) != bridge_pid:
            raise RuntimeError("解锁接口 PID 已变化。")
        _send(conn, [server_pid, tid, action])
        try:
            result, = _message(conn)
        except (ValueError, RecursionError):
            raise RuntimeError("无法确认单会话解锁结果。") from None
    if result == "busy":
        raise RuntimeError("会话正在运行或状态未核实，未取消订阅。")
    if not isinstance(result, str) or result not in _RESULTS[action]:
        raise RuntimeError("原连接未确认请求，请刷新检查。")
    return result


def _is_stdio(argv: list[str]) -> bool:
    # Leave CLI, daemon, startup authentication and non-stdio modes untouched.
    args = iter(argv)
    server = False
    for arg in args:
        if arg == "app-server" and not server:
            server = True
        elif arg in {"-c", "--config", "--enable", "--disable", "--log-dir",
                     "--startup-client-info", "--code-mode-host", "--cloud-skills-snapshot"}:
            if next(args, None) is None:
                return False
        elif arg == "--listen":
            if next(args, None) != "stdio://":
                return False
        elif arg not in {"--listen=stdio://", "--analytics-default-enabled", "--stdio", "--strict-config"}:
            return False
    return server


class Relay:
    def __init__(self, proc):
        self.proc = proc
        self.lock = threading.Lock()
        self.prefix = "codex-handoff-" + secrets.token_hex(16) + "-"
        self.pending = {}

    def forward(self):
        # Do not hold the interpreter's buffered stdin lock at shutdown.
        try:
            with os.fdopen(os.dup(0), "rb") as source:
                for line in source:
                    with self.lock:
                        self.proc.stdin.write(line)
                        self.proc.stdin.flush()
        except (OSError, ValueError):
            pass
        finally:
            with self.lock:
                self.proc.stdin.close()

    def reply(self, line: bytes) -> bool:
        if self.prefix.encode() not in line:
            return False
        try:
            message = json.loads(line)
            rid = message.get("id") if isinstance(message, dict) else None
            if not isinstance(rid, str) or not rid.startswith(self.prefix) or "method" in message:
                return False
            # Suppress late replies to timed out internal requests as well.
            slot = self.pending.get(rid)
            if slot is not None:
                slot.put(message.get("result"))
            return True
        except (ValueError, RecursionError):
            return False

    def rpc(self, method: str, params: dict) -> dict:
        rid = self.prefix + secrets.token_hex(10)
        slot = self.pending[rid] = queue.SimpleQueue()
        try:
            self.proc.stdin.write(json.dumps({"id": rid, "method": method, "params": params}).encode() + b"\n")
            self.proc.stdin.flush()
            data = slot.get(timeout=1.5)
            return data if isinstance(data, dict) else {}
        finally:
            self.pending.pop(rid, None)

    def command(self, payload: list) -> str:
        pid, tid, action = payload
        if (pid != self.proc.pid or not isinstance(tid, str) or not _ID.fullmatch(tid)
                or not isinstance(action, str) or action not in _RESULTS):
            return "invalid"
        # Serialize with the owner client's next write. Never interrupt a turn.
        with self.lock:
            result = self.rpc("thread/read", {"threadId": tid, "includeTurns": False})
            thread = result.get("thread") or {}
            state = (thread.get("status") or {}).get("type") if thread.get("id") == tid else None
            if action == "status":
                return state if state in ("active", "idle") else "unknown"
            if state != "idle":
                return "busy"
            status = self.rpc("thread/unsubscribe", {"threadId": tid}).get("status")
            return status if status in _RESULTS["release"] else "invalid"

    def serve(self, listener: socket.socket):
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                break
            with conn:
                try:
                    conn.settimeout(2)
                    _peer(conn)
                    _send(conn, [self.command(_message(conn))])
                except (RuntimeError, ValueError, OSError, TypeError, AttributeError, RecursionError, queue.Empty):
                    continue

    def relay(self, listener):
        threading.Thread(target=self.forward, daemon=True).start()
        threading.Thread(target=self.serve, args=(listener,), daemon=True).start()
        for line in self.proc.stdout:
            if not self.reply(line):
                sys.stdout.buffer.write(line)
                sys.stdout.buffer.flush()


def main(argv):
    cli = os.environ.pop("CODEX_HANDOFF_CLI", "")
    if not os.path.isabs(cli) or not os.access(cli, os.X_OK):
        sys.exit("请为 CODEX_HANDOFF_CLI 指定实际 Codex 可执行文件的绝对路径。")
    if not _is_stdio(argv):
        os.execv(cli, [cli, *argv])
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()
    path = endpoint(home, os.getpid())
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        try:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            info = path.parent.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise OSError("unsafe control directory")
            if path.is_socket():
                path.unlink()
            listener.bind(os.fsencode(path))
            listener.listen(8)
        except OSError:
            # A long home path or unavailable private socket must not prevent
            # Codex from starting. No shortened unload delay in this case.
            print("单会话解锁接口不可用，使用原连接。", file=sys.stderr)
            os.execv(cli, [cli, *argv])
        try:
            with subprocess.Popen([cli, *argv, "-c", "thread_unload_delay_secs=1"],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE) as child:
                def relay_signal(sig, _frame):
                    child.send_signal(sig)
                for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
                    signal.signal(sig, relay_signal)
                try:
                    Relay(child).relay(listener)
                except BrokenPipeError:
                    child.terminate()
                return child.wait()
        finally:
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
