import base64
import hashlib
import json
import os
import socket
import struct
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from codex_handoff.rpc import Client


@contextmanager
def peer(handler):
    with tempfile.TemporaryDirectory() as tmp, socket.socket(socket.AF_UNIX) as sock:
        path = Path(tmp) / "test.sock"
        sock.bind(str(path))
        sock.listen()
        sock.settimeout(2)

        def run():
            conn, _ = sock.accept()
            with conn, conn.makefile("rb") as stream:
                conn.settimeout(2)
                handler(conn, stream)

        with ThreadPoolExecutor(max_workers=1) as pool:
            task = pool.submit(run)
            yield path
            task.result()


def upgrade(conn, stream):
    assert stream.readline() == b"GET / HTTP/1.1\r\n"
    headers = {}
    while (line := stream.readline()) and line != b"\r\n":
        key, value = line.split(b": ", 1)
        headers[key] = value
    key = headers[b"Sec-WebSocket-Key"].strip()
    magic = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    accept = base64.b64encode(hashlib.sha1(key + magic, usedforsecurity=False).digest())
    conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\n"
                 b"Upgrade: websocket\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")


def read(stream, opcode=1):
    first, length = stream.read(2)
    assert first == 128 + opcode and length & 128
    n = int.from_bytes(stream.read(2), "big") if length == 254 else length - 128
    mask = stream.read(4)
    payload = bytes(c ^ mask[i % 4] for i, c in enumerate(stream.read(n)))
    return json.loads(payload) if opcode == 1 else payload


def frame(payload, first=129):
    n = len(payload)
    if n < 126:
        return bytes([first, n]) + payload
    return struct.pack("!BBH", first, 126, n) + payload


def initialize(conn, stream):
    upgrade(conn, stream)
    request = read(stream)
    assert request["method"] == "initialize"
    conn.sendall(frame(json.dumps({"id": request["id"], "result": {}}).encode()))
    assert read(stream) == {"method": "initialized"}


@unittest.skipUnless(hasattr(socket, "SO_PEERCRED"), "Linux peer credentials required")
class ClientTests(unittest.TestCase):
    def test_initialized_rpc_with_notifications_fragmentation_and_ping(self):
        def handler(conn, stream):
            initialize(conn, stream)
            request = read(stream)
            self.assertEqual(request["method"], "thread/loaded/list")
            self.assertEqual(request["params"], {"cursor": "q" * 200})
            reply = json.dumps({"id": request["id"], "result": {"data": ["a" * 200]}}).encode()
            conn.sendall(frame(b'{"method":"event"}') + frame(b'{"id":999,"result":{}}')
                         + frame(reply[:4], 1) + frame(b"hey", 137) + frame(reply[4:], 128))
            self.assertEqual(read(stream, 10), b"hey")
            self.assertEqual(read(stream, 8), b"\x03\xe8")

        with peer(handler) as path, Client(path, os.getpid()) as client:
            result = client.rpc("thread/loaded/list", {"cursor": "q" * 200})
            self.assertEqual(result, {"data": ["a" * 200]})

    def test_refuses_wrong_identity_before_handshake(self):
        def handler(conn, stream):
            self.assertEqual(stream.read(1), b"")

        for pid, uid in [(os.getpid() + 1, os.getuid()), (os.getpid(), os.getuid() + 1)]:
            with self.subTest(pid=pid), peer(handler) as path, patch("os.getuid", return_value=uid):
                with self.assertRaisesRegex(RuntimeError, "PID"), Client(path, pid):
                    self.fail("accepted an unrelated peer")

    def test_bad_handshake(self):
        def handler(conn, stream):
            while (line := stream.readline()) and line != b"\r\n":
                pass
            conn.sendall(b"HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: bad\r\n\r\n")

        with peer(handler) as path, self.assertRaisesRegex(RuntimeError, "握手"), Client(path, os.getpid()):
            self.fail("accepted an invalid handshake")

    def test_rejects_errors_and_invalid_frames_without_leaking_contents(self):
        for response in (
            frame(b'{"id":2,"error":{"message":"private"}}'),
            frame(b'{"id":2,"result": ["private"]}'),
            frame(b'private'),
            frame(b'private', 128),  # Continuation before a text frame.
            b"\x81\x7f" + struct.pack("!Q", 1 << 30),
            b"",  # EOF.
        ):
            def handler(conn, stream):
                initialize(conn, stream)
                read(stream)
                conn.sendall(response)

            with self.subTest(reply=response), peer(handler) as path, Client(path, os.getpid()) as client:
                with self.assertRaises(RuntimeError) as error:
                    client.rpc("thread/read", {})
                self.assertNotIn("private", str(error.exception))

    def test_timeout_waiting_for_reply(self):
        def handler(conn, stream):
            initialize(conn, stream)
            read(stream)
            self.assertEqual(stream.read(1), b"")

        with peer(handler) as path, Client(path, os.getpid(), timeout=0.2) as client:
            with self.assertRaises(TimeoutError):
                client.rpc("thread/read", {})
