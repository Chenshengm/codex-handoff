"""Optional smoke tests against an isolated, credential-free Codex binary.

CODEX_HANDOFF_LIVE=1 python3 -m unittest discover -s tests -p test_live.py -v
"""

import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import ExitStack
from pathlib import Path

from codex_handoff.actions import interrupt
from codex_handoff.backend import inspect, live_status
from codex_handoff.conflicts import recent_conflicts
from codex_handoff.rpc import Client
from codex_handoff.scan import scan


@unittest.skipUnless(os.environ.get("CODEX_HANDOFF_LIVE") == "1", "live tests are opt-in")
@unittest.skipUnless(sys.platform == "linux" and shutil.which("codex") and shutil.which("unshare"),
                     "requires Linux, a native Codex executable and unshare")
class LiveTests(unittest.TestCase):
    def setUp(self):
        # Fail closed on hosts that disallow user/network namespaces. Neither
        # model credentials nor the user's Codex configuration are inherited.
        self.isolate = ["unshare", "--user", "--map-root-user", "--net"]
        if subprocess.run([*self.isolate, "true"], stderr=subprocess.DEVNULL).returncode:
            self.skipTest("cannot isolate app-server networking")
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home"
        self.home.mkdir(mode=0o700)
        self.endpoint = self.home / "control.sock"
        (self.home / "config.toml").write_text(
            'thread_unload_delay_secs = 1\n'
            'model_provider = "offline"\n'
            '[model_providers.offline]\n'
            'name = "offline"\n'
            'base_url = "http://127.0.0.1:1/v1"\n'
            'wire_api = "responses"\n'
            '[features]\nplugins = false\napps = false\n'
        )
        self.server = self.start_server(self.endpoint)

    def start_server(self, endpoint):
        env = {"HOME": str(self.home.parent), "CODEX_HOME": str(self.home),
               "PATH": os.environ["PATH"], "SHELL": "/bin/bash"}
        server = subprocess.Popen(
            [*self.isolate, "codex", "app-server", "--listen", f"unix://{endpoint}"],
            env=env, cwd=self.home.parent, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(self.stop_server, server)
        self.wait_for(endpoint.is_socket, "server startup", server)
        return server

    @staticmethod
    def stop_server(server):
        server.terminate()
        try:
            server.wait(timeout=5)
        except subprocess.TimeoutExpired:
            server.kill()
            server.wait(timeout=5)

    def wait_for(self, ready, label, server=None):
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            self.assertIsNone((server or self.server).poll(), "temporary app-server exited")
            if ready():
                return
            time.sleep(0.05)
        self.fail(f"timed out waiting for {label}")

    def client(self):
        return Client(self.endpoint, self.server.pid, timeout=5)

    @staticmethod
    def latest(client, tid):
        return client.rpc("thread/turns/list", {
            "threadId": tid, "itemsView": "full", "limit": 1, "sortDirection": "desc",
        })["data"][0]

    def start_sleep(self, client, seconds):
        # A user shell command yields a real turn without a model request.
        thread = client.rpc("thread/start", {})["thread"]
        tid = thread["id"]
        client.rpc("thread/shellCommand", {"threadId": tid, "command": f"/bin/sleep {seconds}"})
        self.wait_for(lambda: live_status(client, tid) == "active" and Path(thread["path"]).is_file(),
                      "active persisted thread")
        turn = self.latest(client, tid)
        self.assertEqual(turn["status"], "inProgress")
        return tid, turn["id"]

    def test_live_attach_survives_original_client_disconnect(self):
        with ExitStack() as clients:
            with self.client() as first:
                tid, turn_id = self.start_sleep(first, 5)
                report = inspect(self.home)
                target = report.thread(tid)
                self.assertEqual(target.pids, [self.server.pid])
                self.assertEqual((target.route, target.status), ("attach", "active"), report.warnings)
                self.assertEqual(report.endpoints[self.server.pid], self.endpoint)
                second = clients.enter_context(self.client())
                resumed = second.rpc("thread/resume", {"threadId": tid, "excludeTurns": True})["thread"]
                self.assertEqual((resumed["id"], resumed["status"]["type"]), (tid, "active"))
                self.assertEqual(self.latest(second, tid)["id"], turn_id)
            self.wait_for(lambda: live_status(second, tid) == "idle", "completion")
            finished = self.latest(second, tid)
            self.assertEqual((finished["id"], finished["status"]), (turn_id, "completed"))
            self.assertEqual(finished["items"][0]["exitCode"], 0)

    def test_interrupt_targets_one_turn(self):
        with self.client() as first:
            tid, turn_id = self.start_sleep(first, 15)
            other, other_id = self.start_sleep(first, 5)
            interrupt(self.home, tid, yes=True)
            self.wait_for(lambda: live_status(first, tid) == "idle", "interruption")
            stopped = self.latest(first, tid)
            self.assertEqual((stopped["id"], stopped["status"]), (turn_id, "interrupted"))
            self.assertEqual(live_status(first, other), "active")
            self.wait_for(lambda: live_status(first, other) == "idle", "second turn")
            finished = self.latest(first, other)
            self.assertEqual((finished["id"], finished["status"]), (other_id, "completed"))

    def test_handoff_between_servers_preserves_other_writer(self):
        endpoint = self.home / "destination.sock"
        destination = self.start_server(endpoint)
        with self.client() as owner, self.client() as observer, Client(endpoint, destination.pid, timeout=5) as new:
            tid, turn_id = self.start_sleep(owner, 1)
            other, _ = self.start_sleep(owner, 1)
            self.wait_for(lambda: live_status(owner, tid) == "idle", "idle thread")
            params = {"threadId": tid}
            resume = {**params, "excludeTurns": True}
            # A fresh connection cannot unsubscribe the original owner.
            self.assertEqual(observer.rpc("thread/unsubscribe", params)["status"], "notSubscribed")
            with self.assertRaises(RuntimeError):
                new.rpc("thread/resume", resume)
            self.assertEqual(scan(self.home).holders, {tid: [self.server.pid], other: [self.server.pid]})
            self.wait_for(lambda: destination.pid in recent_conflicts(self.home).get(tid, []), "conflict log")
            report = inspect(self.home)
            self.assertEqual([t.id for t in report.threads if t.conflict], [tid])
            self.assertEqual(owner.rpc("thread/unsubscribe", params)["status"], "unsubscribed")
            self.wait_for(lambda: tid not in scan(self.home).holders, "original writer release")
            self.assertEqual(scan(self.home).holders, {other: [self.server.pid]})
            self.assertEqual(new.rpc("thread/resume", resume)["thread"]["id"], tid)
            self.assertEqual(self.latest(new, tid)["id"], turn_id)
            self.assertFalse(inspect(self.home).thread(tid).conflict)
            self.assertEqual(scan(self.home).holders, {tid: [destination.pid], other: [self.server.pid]})

    def test_stop_only_fixture_backend_and_recheck_locks(self):
        from codex_handoff.actions import stop
        with self.client() as first:
            tid, _ = self.start_sleep(first, 1)
            self.wait_for(lambda: live_status(first, tid) == "idle", "idle thread")
            owner = inspect(self.home).backend(self.server.pid)
            self.assertEqual(owner.threads, [tid])
            self.assertTrue(owner.stoppable)
            result = stop(self.home, self.server.pid, start=owner.start, expected={tid}, yes=True)
            self.assertIn("均已释放", result)
