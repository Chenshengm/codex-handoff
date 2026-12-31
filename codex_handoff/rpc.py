"""Small synchronous JSON-RPC client for Codex's local Unix WebSocket."""

import base64
import hashlib
import json
import os
import socket
import struct
import time
from pathlib import Path

from . import __version__

_GUID = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
_MAX_MESSAGE = 16 * 1024 * 1024


class Client:
    """One in-flight request. The timeout covers the entire reply, including notifications."""

    def __init__(self, path: Path, pid: int, timeout: float = 2.0):
        self.path, self.pid, self.timeout = path, pid, timeout
        self._buffer = bytearray()
        self._seq = 0

    def __enter__(self):
        if not hasattr(socket, "SO_PEERCRED"):
            raise RuntimeError("系统不支持 Unix 套接字对端身份校验")
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self._deadline = time.monotonic() + self.timeout
            self._set_timeout()
            self._sock.connect(os.fsencode(self.path))
            creds = self._sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
            pid, uid, _ = struct.unpack("iII", creds)
            if pid <= 0 or pid != self.pid or uid != os.getuid():
                raise RuntimeError("连接的后台 PID 或用户身份与预期不符")
            self._upgrade()
            self.rpc("initialize", {"clientInfo": {"name": "codex_handoff", "version": __version__}})
            self._send(1, b'{"method":"initialized"}')
            return self
        except BaseException:
            self._sock.close()
            raise

    def __exit__(self, *exc):
        try:
            self._send(8, b"\x03\xe8")  # Normal WebSocket close (1000).
        except OSError:
            pass
        finally:
            self._sock.close()

    def _set_timeout(self):
        remaining = self._deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("后台响应超时")
        self._sock.settimeout(remaining)

    def _receive(self, limit):
        self._set_timeout()
        chunk = self._sock.recv(limit)
        if not chunk:
            raise RuntimeError("后台连接已关闭")
        self._buffer.extend(chunk)

    def _read(self, n):
        while len(self._buffer) < n:
            self._receive(min(65536, n - len(self._buffer)))
        out = self._buffer[:n]
        del self._buffer[:n]
        return out

    def _upgrade(self):
        key = base64.b64encode(os.urandom(16))
        self._sock.sendall(
            b"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n"
            b"Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n"
            b"Sec-WebSocket-Key: " + key + b"\r\n\r\n"
        )
        while b"\r\n\r\n" not in self._buffer:
            if len(self._buffer) >= 16384:
                raise RuntimeError("WebSocket 握手响应过长")
            self._receive(min(4096, 16384 - len(self._buffer)))
        raw, _, self._buffer = self._buffer.partition(b"\r\n\r\n")
        status, *lines = bytes(raw).split(b"\r\n")
        headers = {}
        for line in lines:
            name, _, value = line.partition(b":")
            headers[name.lower()] = value.strip()
        expected = hashlib.sha1(key + _GUID, usedforsecurity=False).digest()
        if (status.split()[:2] != [b"HTTP/1.1", b"101"]
                or headers.get(b"upgrade", b"").lower() != b"websocket"
                or b"upgrade" not in headers.get(b"connection", b"").lower().replace(b",", b" ").split()
                or headers.get(b"sec-websocket-accept") != base64.b64encode(expected)):
            raise RuntimeError("后台 WebSocket 握手失败")

    def _send(self, opcode, data):
        n = len(data)
        if n > 65535:
            raise RuntimeError("后台请求过大")
        size = bytes([128 + n]) if n < 126 else struct.pack("!BH", 254, n)
        mask = os.urandom(4)
        body = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        self._set_timeout()
        self._sock.sendall(bytes([128 + opcode]) + size + mask + body)

    def _message(self):
        data = bytearray()
        expected = 1  # First text frame, then continuations.
        while True:
            first, size = self._read(2)
            opcode, final = first & 15, first & 128
            if first & 112 or size & 128 or (opcode >= 8 and (not final or size > 125)):
                raise RuntimeError("无效的 WebSocket 帧")
            if size >= 126:
                size = int.from_bytes(self._read(2 if size == 126 else 8), "big")
            if opcode in (9, 10):
                control = self._read(size)
                if opcode == 9:
                    self._send(10, control)
                continue
            if opcode != expected or len(data) + size > _MAX_MESSAGE:
                raise RuntimeError("后台连接关闭、帧异常或消息过大")
            data.extend(self._read(size))
            if final:
                return data
            expected = 0

    def rpc(self, method: str, params: dict) -> dict:
        self._deadline = time.monotonic() + self.timeout
        self._seq += 1
        try:
            request = {"id": self._seq, "method": method, "params": params}
            self._send(1, json.dumps(request, allow_nan=False).encode())
            while True:
                msg = json.loads(self._message().decode("utf-8"))
                if not isinstance(msg, dict):
                    raise RuntimeError("无效的后台响应")
                if "method" in msg or type(msg.get("id")) is not int or msg["id"] != self._seq:
                    continue
                # Server errors and unsolicited events may contain user messages.
                if "error" in msg or not isinstance(msg.get("result"), dict):
                    raise RuntimeError("后台请求未获成功确认")
                return msg["result"]
        except (ValueError, TypeError, RecursionError, OverflowError):
            raise RuntimeError("后台请求或响应格式错误") from None
