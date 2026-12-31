"""Ask the owning Codex UI to interrupt a turn via its local follower IPC."""

from __future__ import annotations

import json
import os
import socket
import stat
import struct
import time
import uuid
from pathlib import Path

_TIMEOUT = 10.0
_MAX_FRAME = 16 * 1024 * 1024


class _Client:
    def __init__(self, sock: socket.socket):
        self.sock = sock
        self.deadline = time.monotonic() + _TIMEOUT
        self.client_id = "initializing-client"

    def _remaining(self) -> float:
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Codex IPC 请求超时")
        return remaining

    def _send(self, message: dict) -> None:
        payload = json.dumps(message).encode()
        self.sock.settimeout(self._remaining())
        self.sock.sendall(struct.pack("<I", len(payload)) + payload)

    def _read(self, size: int) -> bytes:
        data = bytearray()
        while len(data) < size:
            self.sock.settimeout(self._remaining())
            chunk = self.sock.recv(min(65536, size - len(data)))
            if not chunk:
                raise RuntimeError("Codex IPC 在返回完整回执前已断开")
            data.extend(chunk)
        return bytes(data)

    def _receive(self) -> dict:
        size = struct.unpack("<I", self._read(4))[0]
        if not 0 < size <= _MAX_FRAME:
            raise RuntimeError("Codex IPC 消息长度异常")
        try:
            message = json.loads(self._read(size))
        except (ValueError, RecursionError) as error:
            raise RuntimeError("无法解析 Codex IPC 消息") from error
        if not isinstance(message, dict):
            raise RuntimeError("Codex IPC 消息格式异常")
        return message

    def request(self, method: str, params: dict, version: int, target: str | None = None) -> dict:
        request_id = str(uuid.uuid4())
        request = dict(type="request", requestId=request_id, sourceClientId=self.client_id,
                       version=version, method=method, params=params,
                       timeoutMs=min(8000, max(1, int(self._remaining() * 1000))))
        if target:
            request["targetClientId"] = target
        self._send(request)
        while True:
            message = self._receive()
            if message.get("type") == "client-discovery-request":
                self._send(dict(type="client-discovery-response", requestId=message.get("requestId"),
                                response={"canHandle": False}))
                continue
            if message.get("type") != "response" or message.get("requestId") != request_id:
                continue
            if message.get("resultType") != "success":
                # A backend error can contain part of a conversation.
                raise RuntimeError(f"{method} 请求未获成功确认")
            if target and message.get("handledByClientId", target) != target:
                raise RuntimeError("回执来源与会话所属客户端不一致")
            return message


def interrupt(home: Path, thread: str) -> str:
    """Request a single turn interruption. Never signal or shut down a process."""
    if not isinstance(thread, str) or not thread.strip():
        raise RuntimeError("需要指定会话 ID")
    endpoint = home / "ipc" / "ipc.sock"
    info = endpoint.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise RuntimeError("Codex IPC 路径必须是当前用户拥有的 Unix 套接字")
    if not hasattr(socket, "SO_PEERCRED"):
        raise RuntimeError("当前平台不支持验证 Codex IPC 对端身份")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        client = _Client(sock)
        sock.settimeout(_TIMEOUT)
        sock.connect(str(endpoint))
        credentials = struct.Struct("iII")
        peer = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, credentials.size)
        if credentials.unpack(peer)[1] != os.getuid():
            raise RuntimeError("Codex IPC 对端不属于当前用户")

        init = client.request("initialize", {"clientType": "codex-lock-check"}, 0).get("result")
        if not isinstance(init, dict) or not isinstance(init.get("clientId"), str) or not init["clientId"]:
            raise RuntimeError("Codex IPC 初始化未获得客户端 ID")
        client.client_id = init["clientId"]
        owner = client.request("thread-owner-discovery",
                               {"hostId": "local", "conversationId": thread}, 1).get("handledByClientId")
        if not isinstance(owner, str) or not owner:
            raise RuntimeError("未找到此会话的所属客户端，未发送中断请求")
        result = client.request("thread-follower-interrupt-turn",
                                {"conversationId": thread, "mode": "user-stop"}, 3, owner).get("result")
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise RuntimeError("未收到会话中断的成功回执")
        turn = result.get("interruptedTurnId")
        status = "已中断当前任务" if turn else "该会话没有可中断的当前任务"
        if isinstance(turn, str) and turn and turn.isascii() and turn.isprintable():
            status += f" {turn[:80]}"
        if result.get("goalPauseError"):
            raise RuntimeError(f"{status}，但暂停目标失败")
        return f"{status}。共享后台保留，会话仍可能持锁。"
