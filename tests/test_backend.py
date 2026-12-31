import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from codex_handoff import backend, cli
from codex_handoff.catalog import Entry, catalog
from codex_handoff.activity import read_activity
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
        self.assertEqual(read_activity(self.home, entry, OWNER)["state"], "started")
        with path.open("a") as f:
            f.write('{"type":"event_msg","payload":{"type":"turn_aborted"}}\n')
        self.assertEqual(read_activity(self.home, entry, OWNER)["state"], "interrupted")

    def test_legacy_list_cannot_interrupt(self):
        parsed = cli.parser().parse_args(cli._legacy(["--thread", A, "--list"]))
        self.assertEqual(parsed.command, "list")
        self.assertEqual(cli._legacy([]), ["list", "--conflicts"])

    def test_failed_resume_requires_a_different_live_writer(self):
        self.assertFalse(self.build().thread(A).conflict)
        for attempts, expected in (({A: [99]}, True), ({A: [77]}, False), ({B: [99]}, False),
                                   ({A: [99, 77]}, True), ({A: [77, 99]}, False)):
            with patch.object(backend, "recent_conflicts", return_value=attempts):
                self.assertEqual(self.build().thread(A).conflict, expected)
        with patch.object(backend, "recent_conflicts", return_value={A: [99]}):
            self.snapshot.holders[A].append(78)
            self.assertFalse(self.build().thread(A).conflict)
            self.snapshot.holders.clear()
            self.assertFalse(self.build().thread(A).conflict)

    def test_sidebar_and_cli_keep_agent_locks_out_of_conflicts_and_preserve_raw_ids(self):
        self.snapshot.holders[B] = [77]
        entries = {A: Entry(A, "shared"), B: Entry(B, "shared", agent=True, parent=A, root=A)}
        with patch.object(backend, "recent_conflicts", return_value={A: [99], B: [99]}), \
                patch.object(backend, "catalog", return_value=(entries, [])), \
                patch.object(backend, "read_activity", return_value={"state": "started", "source": "rollout", "at": 0}):
            report = self.build()
        self.assertEqual([t.id for t in report.threads if t.conflict], [A])
        self.assertEqual(report.backend(77).threads, [A, B])
        self.assertTrue(report.thread(B).agent)
        self.assertEqual(report.thread(B).root, A)
        self.assertEqual(report.thread(A).status, "unknown")
        self.assertEqual(report.thread(A).last_status, "active")
        with patch.object(cli, "inspect", return_value=report), patch("builtins.print") as output:
            cli.listing(self.home, cli.parser().parse_args(cli._legacy([])))
        text = " ".join(c.args[0] for c in output.call_args_list)
        self.assertEqual(text.count("shared"), 1)
        self.assertIn("1 个子任务", text)
        self.assertIn("按 R", text)
        self.assertNotIn(B, text)
        self.assertNotIn("运行中", text)

    def test_recorded_in_progress_is_display_only_and_keeps_stop_protection(self):
        activity = {"source": "history", "state": "inProgress", "at": 1700000000}
        with patch.object(backend, "read_activity", return_value=activity):
            report = self.build()
        t = report.thread(A)
        self.assertEqual(t.activity, activity)
        self.assertEqual(t.status, "unknown")
        self.assertEqual(t.last_status, "active")
        self.assertEqual(t.route, "wait")
        self.assertIn("运行中·记录", cli.summary(t))
        with self.assertRaises(RuntimeError):
            cli.resume_args(report, t)
