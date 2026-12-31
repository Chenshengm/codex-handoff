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

from codex_handoff import ipc


def read(stream):
    size, = struct.unpack("<I", stream.read(4))
    return json.loads(stream.read(size))


def send(stream, **message):
    payload = json.dumps(message).encode()
    stream.write(struct.pack("<I", len(payload)) + payload)
    stream.flush()


def reply(stream, request, **message):
    send(stream, type="response", resultType="success", requestId=request["requestId"], **message)


@unittest.skipUnless(hasattr(socket, "SO_PEERCRED"), "requires Unix peer credentials")
class IPCTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.path = self.home / "ipc" / "ipc.sock"
        self.path.parent.mkdir()

    @contextmanager
    def serve(self, handler):
        with socket.socket(socket.AF_UNIX) as listener, ThreadPoolExecutor(1) as pool:
            listener.settimeout(2)
            listener.bind(str(self.path))
            listener.listen()

            def run():
                peer, _ = listener.accept()
                with peer, peer.makefile("rwb") as stream:
                    peer.settimeout(2)
                    handler(stream)

            future = pool.submit(run)
            try:
                yield
            finally:
                future.result()
                self.path.unlink()

    def owner(self, stream, owner="owner"):
        init = read(stream)
        self.assertEqual((init["method"], init["version"]), ("initialize", 0))
        send(stream, type="response", requestId="unrelated", resultType="error")
        send(stream, type="client-discovery-request", requestId="probe")
        self.assertEqual(read(stream), {"type": "client-discovery-response", "requestId": "probe",
                                       "response": {"canHandle": False}})
        reply(stream, init, result={"clientId": "new"})
        discover = read(stream)
        self.assertEqual(discover["sourceClientId"], "new")
        self.assertEqual(discover["method"], "thread-owner-discovery")
        self.assertEqual(discover["params"], {"hostId": "local", "conversationId": "thread"})
        reply(stream, discover, handledByClientId=owner)

    def respond(self, result):
        def handle(stream):
            self.owner(stream)
            stop = read(stream)
            self.assertEqual(stop["targetClientId"], "owner")
            self.assertEqual((stop["method"], stop["version"]), ("thread-follower-interrupt-turn", 3))
            self.assertEqual(stop["params"], {"conversationId": "thread", "mode": "user-stop"})
            reply(stream, stop, result=result, handledByClientId="owner")
        return self.serve(handle)

    def test_targeted_interruption_and_idle(self):
        with self.respond({"ok": True, "interruptedTurnId": "turn-1"}):
            self.assertIn("已中断当前任务 turn-1", ipc.interrupt(self.home, "thread"))
        with self.respond({"ok": True, "interruptedTurnId": None}):
            self.assertIn("没有可中断", ipc.interrupt(self.home, "thread"))

    def test_partial_confirmation_and_failure(self):
        with self.respond({"ok": True, "interruptedTurnId": "turn-2", "goalPauseError": "private"}):
            with self.assertRaisesRegex(RuntimeError, "已中断当前任务.*暂停目标失败") as err:
                ipc.interrupt(self.home, "thread")
            self.assertNotIn("private", str(err.exception))
        with self.respond({"ok": False}), self.assertRaisesRegex(RuntimeError, "成功回执"):
            ipc.interrupt(self.home, "thread")

    def test_no_fallback_when_owner_missing(self):
        def handle(stream):
            self.owner(stream, None)
            self.assertEqual(stream.read(1), b"")

        with self.serve(handle), self.assertRaisesRegex(RuntimeError, "未发送中断"):
            ipc.interrupt(self.home, "thread")

    def test_excessive_frame_and_timeout(self):
        def oversized(stream):
            read(stream)
            stream.write(struct.pack("<I", 0xFFFFFFFF))
            stream.flush()

        def silent(stream):
            read(stream)
            self.assertEqual(stream.read(1), b"")

        with self.serve(oversized), self.assertRaisesRegex(RuntimeError, "长度异常"):
            ipc.interrupt(self.home, "thread")
        with self.serve(silent), patch.object(ipc, "_TIMEOUT", 0.1), self.assertRaises(TimeoutError):
            ipc.interrupt(self.home, "thread")

    def test_refuse_wrong_peer_and_non_socket(self):
        self.path.touch()
        with self.assertRaisesRegex(RuntimeError, "套接字"):
            ipc.interrupt(self.home, "thread")
        self.path.unlink()
        uid = os.getuid()
        with self.serve(lambda stream: self.assertEqual(stream.read(1), b"")):
            with patch.object(ipc.os, "getuid", side_effect=[uid, uid + 1]):
                with self.assertRaisesRegex(RuntimeError, "对端"):
                    ipc.interrupt(self.home, "thread")


if __name__ == "__main__":
    unittest.main()
