import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from codex_handoff import activity
from codex_handoff.catalog import Entry
from codex_handoff.scan import Process

TID = "11111111-2222-3333-4444-555555555555"
OWNER = Process(77, 42, 1050, "S", "codex", "app-server")
BOOT = 1700000000
NOW = BOOT + 1000
START = BOOT + 20


def event(kind, **fields):
    return json.dumps({"type": "event_msg", "payload": {"type": kind, **fields}}).encode() + b"\n"


class ActivityTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / "sessions" / "rollout.jsonl"
        self.path.parent.mkdir()
        self.path.write_bytes(event("task_started", started_at=START))
        self.entry = Entry(TID, path=str(self.path))
        self.db = sqlite3.connect(self.home / "thread_history_1.sqlite")
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE thread_turns(thread_id, rollout_ordinal, status, started_at, completed_at);
            CREATE TABLE thread_history_projection_state(thread_id PRIMARY KEY, next_rollout_byte_offset);
        """)
        for target, value in (("time.time", NOW), ("_boot_time", BOOT), ("os.sysconf", 100)):
            patcher = patch("codex_handoff.activity." + target, return_value=value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def project(self, status, start=START, end=None, ordinal=1):
        self.db.execute("INSERT INTO thread_turns VALUES(?,?,?,?,?)", (TID, ordinal, status, start, end))
        self.db.execute("REPLACE INTO thread_history_projection_state VALUES(?,?)", (TID, self.path.stat().st_size))
        self.db.commit()

    def read(self, owner=OWNER):
        return activity.read_activity(self.home, self.entry, owner)

    def test_complete_projection_handles_turn_larger_than_tail_without_reading_content(self):
        with self.path.open("ab") as file:
            file.write(event("agent_message", message="x" * (activity._TAIL_LIMIT + 100)))
        self.project("inProgress", ordinal=2)
        self.project("completed", start=BOOT, end=BOOT + 3)
        with patch.object(activity, "_tail", side_effect=AssertionError("unexpected read")):
            self.assertEqual(self.read(), {"state": "inProgress", "at": START, "source": "history"})

    def test_ended_history_keeps_exact_outcome_and_time(self):
        for i, status in enumerate(("completed", "interrupted", "failed")):
            self.project(status, end=NOW - 5, ordinal=i)
            self.assertEqual(self.read(), {"state": status, "at": NOW - 5, "source": "history"})

    def test_stale_and_uncertain_starts_are_never_confirmed_active(self):
        self.project("inProgress", start=BOOT + 9)
        self.assertEqual(self.read()["state"], "unfinished")
        self.project("in_progress", start=BOOT + 10, ordinal=2)
        self.assertEqual(self.read()["state"], "started")
        self.project("in_progress", ordinal=3)
        self.assertEqual(self.read(None)["state"], "started")
        with patch.object(activity, "_boot_time", side_effect=OSError):
            self.assertEqual(self.read()["state"], "started")
        self.project("inProgress", start=NOW + 3600, ordinal=4)
        self.assertEqual(self.read(), {"state": "started", "at": 0, "source": "history"})

    def test_lagging_or_truncated_projection_defers_to_rollout(self):
        self.project("inProgress")
        with self.path.open("ab") as file:
            file.write(event("turn_aborted", completed_at=NOW))
        self.assertEqual(self.read(), {"state": "interrupted", "at": NOW, "source": "rollout"})
        self.project("interrupted", end=NOW, ordinal=2)
        self.path.write_bytes(event("turn_started", started_at=START))
        self.assertEqual(self.read(), {"state": "started", "at": START, "source": "rollout"})

    def test_event_appended_during_projection_lookup_supersedes_history(self):
        def append(*_):
            with self.path.open("ab") as file:
                file.write(event("turn_failed", completed_at=NOW))
            return {"state": "inProgress", "at": START, "source": "history"}

        with patch.object(activity, "_history", side_effect=append):
            self.assertEqual(self.read(), {"state": "failed", "at": NOW, "source": "rollout"})

    def test_unprojected_long_turn_does_not_promote_stale_history(self):
        self.project("completed", end=START)
        with self.path.open("ab") as file:
            file.write(event("task_started", started_at=NOW))
            file.write(event("agent_message", message="task_complete" + "x" * activity._TAIL_LIMIT))
        self.assertEqual(self.read(), {})

    def test_old_schema_only_complete_events_and_no_message_contents(self):
        self.db.execute("DROP TABLE thread_history_projection_state")
        self.db.commit()
        self.path.write_bytes(
            b'{"type":"event_msg","timestamp":"2023-11-14T22:13:40.123Z","payload":{"type":"task_complete"}}\n'
            + event("agent_message", message="task_started")
            + b'{"type":"event_msg","payload":{"type":"turn_started"')
        self.assertEqual(self.read(), {"state": "completed", "at": START, "source": "rollout"})
        self.path.write_bytes(event("turn_started", started_at=BOOT))
        self.assertEqual(self.read()["state"], "unfinished")
        self.path.write_bytes(event("turn_started"))
        self.assertEqual(self.read(), {"state": "started", "at": 0, "source": "rollout"})

    def test_missing_or_external_file_rejects_projected_history(self):
        self.project("inProgress")
        outside = self.home / "outside.jsonl"
        self.path.rename(outside)
        self.assertEqual(self.read(), {})
        self.path.symlink_to(outside)
        self.assertEqual(self.read(), {})
