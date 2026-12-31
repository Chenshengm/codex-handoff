import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from codex_handoff import bridge

ID = "11111111-2222-3333-4444-555555555555"


class BridgeTests(unittest.TestCase):
    def test_only_default_stdio_launch_is_wrapped(self):
        self.assertTrue(bridge._is_stdio(["-c", "test=true", "app-server", "--analytics-default-enabled"]))
        self.assertTrue(bridge._is_stdio(["app-server", "--listen", "stdio://"]))
        for args in (["app-server", "daemon", "start"], ["app-server", "--listen", "unix://"],
                     ["app-server", "--startup-oauth"], ["resume", ID], ["app-server", "proxy"],
                     ["app-server", "generate-ts"], ["app-server", "--version"], ["-c", "app-server"]):
            self.assertFalse(bridge._is_stdio(args))

    def test_relay_forwards_all_client_replies_and_swallows_own_late_results(self):
        relay = bridge.Relay(Mock())
        for message in ({"id": 77, "result": {}}, {"id": "other", "error": {}},
                        {"method": "turn/started", "id": relay.prefix + "42"}):
            self.assertFalse(relay.reply(json.dumps(message).encode()))
        self.assertTrue(relay.reply(json.dumps({"id": relay.prefix + "42", "result": {}}).encode()))

    def test_control_is_not_a_generic_rpc_and_checks_pid_and_thread(self):
        relay = bridge.Relay(Mock(pid=23))
        with patch.object(relay, "rpc") as rpc:
            for payload in ([24, ID, "release"], [23, "other", "status"], [23, ID, "turn/start"]):
                self.assertEqual(relay.command(payload), "invalid")
            rpc.assert_not_called()
            for target, status in ((ID, "active"), (ID, "notLoaded"), ("other", "idle")):
                rpc.return_value = {"thread": {"id": target, "status": {"type": status}}}
                self.assertEqual(relay.command([23, ID, "release"]), "busy")
            self.assertTrue(all(c.args[0] == "thread/read" for c in rpc.call_args_list))

    def test_wrong_socket_peer_never_receives_a_request(self):
        with tempfile.TemporaryDirectory(dir="/tmp") as tmp, socket.socket(socket.AF_UNIX) as server:
            home = Path(tmp)
            pid = os.getpid() + 1
            address = bridge.endpoint(home, pid)
            address.parent.mkdir(mode=0o700)
            server.bind(os.fsencode(address))
            server.listen(1)
            with self.assertRaisesRegex(RuntimeError, "PID"):
                bridge.request(home, pid, 99, ID, "release")
            conn, _ = server.accept()
            with conn:
                self.assertEqual(conn.recv(1), b"")
