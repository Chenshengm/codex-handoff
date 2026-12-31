import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from codex_handoff.conflicts import recent_conflicts


A = "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb"
B = "bbbbbbbb-1111-2222-3333-cccccccccccc"
NOW = 1800000000
SESSION = "codex_core::session"
INIT = SESSION + "::session"


def error(tid=A, transport="unix_socket", client="codex-tui", init=True):
    event = "failed to initialize thread persistence" if init else "Failed to create session"
    return (
        'app_server.request{otel.kind="server" otel.name="thread/resume" '
        'rpc.system="jsonrpc" rpc.method="thread/resume" '
        f'rpc.transport="{transport}" rpc.request_id=7 app_server.connection_id=1 '
        f'app_server.api_version="v2" app_server.client_name="{client}"'
        '}:thread_spawn{otel.name="thread_spawn"}'
        + (":session_init" if init else "")
        + f": {event}: thread-store conflict: thread {tid} already has an active writer"
    )


class ConflictTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.path = self.home / "logs_2.sqlite"
        self.db = sqlite3.connect(self.path)
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE logs(ts, level, target, process_uuid, feedback_log_body)")
        clock = patch("codex_handoff.conflicts.time.time", return_value=NOW)
        clock.start()
        self.addCleanup(clock.stop)

    def add(self, body, pid=42, target=INIT, level="ERROR", age=0):
        source = f"pid:{pid}:{B}" if isinstance(pid, int) else pid
        self.db.execute("INSERT INTO logs VALUES (?, ?, ?, ?, ?)",
                        (NOW - age, level, target, source, body))
        self.db.commit()

    def test_distinct_requesters_across_retries_daemon_embedded_and_stdio(self):
        self.add(error(A.upper()))
        self.add(error(init=False), target=SESSION)
        self.add(error(), age=1)
        self.add(error(transport="in-process"), pid=65, age=2)
        self.add(error(B, transport="stdio", client="codex_vscode"), pid=101)
        before = self.path.read_bytes()
        self.assertEqual(recent_conflicts(self.home), {A: [42, 65], B: [101]})
        self.assertEqual(before, self.path.read_bytes())

    def test_latest_requester_first_even_if_the_same_thread_changed_hands(self):
        self.add(error(), pid=41, age=30)
        self.add(error(), pid=88, age=1)
        self.add(error(), pid=41, age=10)
        self.assertEqual(recent_conflicts(self.home), {A: [88, 41]})

    def test_time_window_and_missing_or_malformed_requester(self):
        self.add(error(), age=1800, pid=None)
        self.add(error(), age=1801, pid=51)
        self.add(error(), age=-1, pid=52)
        self.add(error(B), pid="pid:123:invalid")
        self.add(error(B), pid=f"pid:-2:{A}")
        self.assertEqual(recent_conflicts(self.home), {A: [0], B: [0]})

    def test_ignore_text_mentions_unsupported_events_and_invalid_ids(self):
        self.add(error(), target="codex_core::exec")
        self.add(error(), level="INFO")
        self.add(error().replace('rpc.method="thread/resume"', 'rpc.method="thread/start"'))
        self.add(error("bad-id"))
        self.add("user message " + error())
        self.add(error() + " quoted")
        self.add(error().replace("thread-store conflict", "other failure"))
        self.add(error().replace("session_init", "a" * 5000))
        self.add(error().encode())
        self.add(None)
        self.assertEqual(recent_conflicts(self.home), {})

    def test_newest_version_without_process_column(self):
        self.add(error())
        db = sqlite3.connect(self.home / "logs_10.sqlite")
        try:
            db.execute("CREATE TABLE logs(ts, level, target, feedback_log_body)")
            db.execute("INSERT INTO logs VALUES (?, 'ERROR', ?, ?)", (NOW, INIT, error(B)))
            db.commit()
        finally:
            db.close()
        self.assertEqual(recent_conflicts(self.home), {B: [0]})

    def test_missing_incompatible_corrupt_and_symlink_databases(self):
        self.db.execute("DROP TABLE logs")
        self.db.close()
        self.assertEqual(recent_conflicts(self.home), {})
        self.path.write_bytes(b"corrupt")
        self.assertEqual(recent_conflicts(self.home), {})
        self.path.unlink()
        self.assertEqual(recent_conflicts(self.home), {})
        self.assertFalse(self.path.exists())
        self.path.symlink_to(self.home / "elsewhere")
        self.assertEqual(recent_conflicts(self.home), {})
