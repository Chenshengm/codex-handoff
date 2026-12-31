"""Exercise the optional stdio launcher with offline, temporary Codex servers."""

import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

from codex_handoff.backend import live_status
from codex_handoff.scan import scan


class Stdio:
    """Stand in for the VS Code client on its original JSON Lines stream."""

    def __init__(self, process):
        self.process = process
        self.responses = queue.Queue()
        self.seq = 0
        self.reader = threading.Thread(target=self.read, daemon=True)
        self.reader.start()

    def read(self):
        try:
            for line in self.process.stdout:
                msg = json.loads(line)
                if "method" not in msg and "id" in msg:
                    self.responses.put(msg)
        finally:
            self.responses.put(None)

    def send(self, msg):
        self.process.stdin.write(json.dumps(msg) + "\n")
        self.process.stdin.flush()

    def rpc(self, method, params):
        self.seq += 1
        self.send({"id": self.seq, "method": method, "params": params})
        msg = self.responses.get(timeout=8)
        # An internal release or status reply leaking to the IDE is a failure.
        if not msg or msg["id"] != self.seq or "result" not in msg:
            raise AssertionError(f"unexpected stdio reply to {method}: {msg}")
        return msg["result"]

    def close(self):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            self.process.wait(timeout=5)
        self.reader.join(timeout=2)
        self.process.stdout.close()


@unittest.skipUnless(os.environ.get("CODEX_HANDOFF_LIVE") == "1", "live tests are opt-in")
@unittest.skipUnless(sys.platform == "linux" and shutil.which("codex") and shutil.which("unshare"),
                     "requires Linux, a native Codex executable and unshare")
class BridgeLiveTests(unittest.TestCase):
    def setUp(self):
        self.isolate = ["unshare", "--user", "--map-root-user", "--net"]
        if subprocess.run([*self.isolate, "true"], stderr=subprocess.DEVNULL).returncode:
            self.skipTest("cannot isolate app-server networking")
        tmp = tempfile.TemporaryDirectory(dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "home"
        self.home.mkdir(mode=0o700)
        # Leave the default unload delay intact to exercise the launcher override.
        (self.home / "config.toml").write_text(
            'model_provider = "offline"\n'
            '[model_providers.offline]\n'
            'name = "offline"\nbase_url = "http://127.0.0.1:1/v1"\nwire_api = "responses"\n'
            '[features]\nplugins = false\napps = false\n'
        )

    def server(self, launched):
        cli = str(Path(shutil.which("codex")).resolve())
        launcher = Path(__file__).resolve().parents[1] / "bridge.sh"
        env = {"HOME": str(self.home.parent), "CODEX_HOME": str(self.home),
               "PATH": os.environ["PATH"], "SHELL": "/bin/bash", "CODEX_HANDOFF_CLI": cli}
        process = subprocess.Popen([*self.isolate, launcher if launched else cli, "app-server"],
                                   cwd=self.home.parent, env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        client = Stdio(process)
        self.addCleanup(client.close)
        client.rpc("initialize", {"clientInfo": {"name": "codex_vscode", "version": "0.1"}})
        client.send({"method": "initialized"})
        return client

    def wait_for(self, ready):
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if ready():
                return
            time.sleep(.1)
        self.fail("timed out waiting for a temporary server")

    def start(self, client, seconds):
        tid = client.rpc("thread/start", {})["thread"]["id"]
        client.rpc("thread/shellCommand", {"threadId": tid, "command": f"/bin/sleep {seconds}"})
        self.wait_for(lambda: live_status(client, tid) == "active")
        return tid

    @staticmethod
    def latest(client, tid):
        return client.rpc("thread/turns/list", {
            "threadId": tid, "limit": 1, "sortDirection": "desc", "itemsView": "notLoaded",
        })["data"][0]

    def test_release_one_idle_conversation_preserves_other_turn(self):
        from codex_handoff.bridge import request
        from codex_handoff.backend import inspect
        from codex_handoff.actions import release

        owner = self.server(launched=True)
        dest = self.server(launched=False)
        idle = self.start(owner, 1)
        self.wait_for(lambda: live_status(owner, idle) == "idle")
        saved = self.latest(owner, idle)["id"]
        busy = self.start(owner, 9)
        running = self.latest(owner, busy)["id"]
        snapshot = scan(self.home)
        pid, = snapshot.holders[idle]
        self.assertEqual(snapshot.processes[pid].ppid, owner.process.pid)
        self.assertEqual(snapshot.holders[busy], [pid])

        def control(tid, action):
            return request(self.home, owner.process.pid, pid, tid, action)

        self.assertEqual(control(idle, "status"), "idle")
        self.assertEqual(control(busy, "status"), "active")
        with self.assertRaises(RuntimeError):
            control(busy, "release")
        report = inspect(self.home)
        self.assertEqual(report.thread(idle).status, "idle")
        self.assertEqual(report.thread(idle).route, "wait")
        self.assertEqual(report.thread(busy).status, "active")
        self.assertEqual(report.backend(pid).bridge_pid, owner.process.pid)
        self.assertEqual(report.backend(pid).host_pid, os.getpid())
        with self.assertRaises(RuntimeError):
            release(self.home, idle, yes=True, expected_pid=pid, start=0)
        result = release(self.home, idle, yes=True, expected_pid=pid, start=report.backend(pid).start)
        self.assertIn("写锁释放", result)
        self.wait_for(lambda: idle not in scan(self.home).holders)
        self.assertEqual(live_status(owner, busy), "active")
        self.assertEqual(owner.rpc("thread/loaded/list", {})["data"], [busy])
        resumed = dest.rpc("thread/resume", {"threadId": idle, "excludeTurns": True})["thread"]
        self.assertEqual(resumed["id"], idle)
        self.assertEqual(self.latest(dest, idle)["id"], saved)
        self.assertEqual(scan(self.home).holders, {busy: [pid], idle: [dest.process.pid]})
        self.wait_for(lambda: live_status(owner, busy) == "idle")
        finished = self.latest(owner, busy)
        self.assertEqual((finished["id"], finished["status"]), (running, "completed"))
