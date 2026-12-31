import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from codex_handoff import backend, cli
from codex_handoff.catalog import Entry, catalog, estimate
from codex_handoff.scan import Process, Snapshot

A = "11111111-2222-3333-4444-555555555555"
B = "22222222-2222-3333-4444-555555555555"
OWNER = Process(77, 42, 123, "S", "codex", "app-server")


class BackendTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.index = self.home / "session_index.jsonl"
        self.index.write_text(json.dumps({"id": A, "thread_name": "one"}) + "\n{truncated")
        self.snapshot = Snapshot({77: OWNER}, {A: [77]}, [])
        patcher = patch.object(backend, "listener", return_value=("stdio", None))
        self.listener = patcher.start()
        self.addCleanup(patcher.stop)

    def build(self):
        return backend.build(self.home, self.snapshot, limit=80)

    def test_verify_loaded_and_status_before_attach(self):
        self.listener.return_value = "unix", self.home / "with spaces"
        with patch.object(backend, "Client") as mock:
            rpc = mock.return_value.__enter__.return_value.rpc
            rpc.side_effect = [{"data": [A]}, {"thread": {"id": A, "status": {"type": "active"}}}, {"data": []}]
            r = self.build()
            self.assertEqual(cli.resume_args(r, r.thread(A)),
                             ["codex", "resume", "--remote", "unix://" + str(self.home / "with spaces"), A])
            self.assertEqual(r.thread(A).source, "app-server")
            self.assertNotIn("endpoints", r.public())
            rpc.side_effect = [{"data": [B]}]
            r = self.build()
            self.assertEqual(r.thread(A).route, "wait")
            self.assertFalse(r.backend(77).stoppable)

    def test_watch_wait_release(self):
        busy = self.build()
        self.assertEqual(busy.thread(A).status, "unknown")
        with self.assertRaises(RuntimeError):
            cli.resume_args(busy, busy.thread(A))
        self.snapshot.holders.clear()
        ready = self.build()
        self.assertFalse(ready.backend(77).stoppable)
        args = cli.parser().parse_args(["open", A, "--wait"])
        with patch.object(cli, "inspect", side_effect=[busy, ready]), patch.object(cli, "launch") as launch, \
                patch.object(cli.time, "sleep"), patch("builtins.print"):
            cli.follow(self.home, args)
        launch.assert_called_once_with(["codex", "resume", A], False)

    def test_ambiguous_writer_or_incomplete_scan_blocks_actions(self):
        self.snapshot.holders[A].append(78)
        for _ in range(2):
            r = self.build()
            self.assertEqual(r.thread(A).route, "blocked")
            self.assertFalse(r.backend(77).stoppable)
            self.snapshot.holders[A] = [77]
            self.snapshot.warnings.append("incomplete")

    def test_current_session_prevents_backend_stop(self):
        with patch.dict(os.environ, CODEX_THREAD_ID=A):
            r = self.build()
            self.assertTrue(r.thread(A).current)
            self.assertTrue(r.backend(77).protected)
            self.assertFalse(r.backend(77).stoppable)

    def test_newest_schema_and_filtered_history(self):
        for version in (5, 10):
            con = sqlite3.connect(self.home / f"state_{version}.sqlite")
            con.execute("CREATE TABLE threads(id, title, source, archived)")
            con.executemany("INSERT INTO threads VALUES(?,?,?,?)", [
                (A, f"line\n{version}\x1b", "cli", 0), (B, "archived", "cli", 1)])
            con.commit()
            con.close()
        entries, warnings = catalog(self.home)
        self.assertFalse(warnings)
        self.assertEqual(list(entries), [A])
        self.assertEqual(entries[A].title, "line 10")

    def test_stale_lock_file_does_not_mean_busy(self):
        self.snapshot.holders.clear()
        locks = self.home / "thread-writer-locks"
        locks.mkdir()
        (locks / f"{A}.lock").touch()
        self.assertEqual(self.build().thread(A).route, "resume")

    def test_estimates_use_lifecycle_events_not_message_text(self):
        path = self.home / "sessions" / "rollout.jsonl"
        path.parent.mkdir()
        path.write_text('{"type":"event_msg","payload":{"type":"task_started"}}\n'
                        '{"type":"event_msg","payload":{"type":"agent_message","message":"task_complete"}}\n')
        entry = Entry(A, path=str(path))
        self.assertEqual(estimate(self.home, entry), ("active", "rollout"))
        with path.open("a") as f:
            f.write('{"type":"event_msg","payload":{"type":"turn_aborted"}}\n')
        self.assertEqual(estimate(self.home, entry), ("idle", "rollout"))

    def test_legacy_list_cannot_interrupt(self):
        parsed = cli.parser().parse_args(cli._legacy(["--thread", A, "--list"]))
        self.assertEqual(parsed.command, "list")
        self.assertEqual(cli._legacy([]), ["list", "--locked"])
