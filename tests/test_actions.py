from pathlib import Path
import signal
import unittest
from unittest.mock import patch

from codex_handoff import actions as api
from codex_handoff.backend import Backend, Report, Thread
from codex_handoff.scan import Process, Snapshot

A = "11111111-2222-3333-4444-555555555555"
B = "22222222-2222-3333-4444-555555555555"
P = Process(77, 42, 123, "S", "codex", "app-server")


def report(ids=(A, B), *, start=123, status="idle", safe=True):
    threads = [Thread(i, i, "", 0, status, "app-server", [77], "wait", False) for i in ids]
    backend = Backend(77, start, "app-server", False, list(ids), safe, "stdio")
    return Report(threads, [backend], [])


class Actions(unittest.TestCase):
    def setUp(self):
        self.home = Path("/unused")
        for name in ("_signal", "scan", "inspect", "confirm"):
            patcher = patch.object(api, name)
            setattr(self, name, patcher.start())
            self.addCleanup(patcher.stop)
        self.inspect.return_value = report()
        self.confirm.return_value = True
        self.scan.return_value = Snapshot({77: P}, {}, [])

    def stop(self, **opts):
        return api.stop(self.home, 77, expected={A, B}, start=123, yes=True, **opts)

    def test_released_while_alive_never_escalates(self):
        result = self.stop(force=True)
        self.assertIn("仍在运行", result)
        self.assertIn("均已释放", result)
        self._signal.assert_called_once_with(self.home, report().backends[0], signal.SIGTERM)

    def test_dead_process_does_not_imply_release(self):
        self.scan.return_value = Snapshot({}, {A: [311]}, [])
        with self.assertRaisesRegex(RuntimeError, "311"):
            self.stop(force=True)
        self.assertEqual(self._signal.call_count, 1)

    def test_refuse_when_ids_or_start_change(self):
        for changed in (report(start=124), report((B,)), report(safe=False), report(status="active")):
            self.inspect.side_effect = [report(), changed]
            with self.assertRaises(RuntimeError):
                self.stop()
        self._signal.assert_not_called()

    def test_force_only_on_same_complete_set(self):
        self.scan.side_effect = [Snapshot({77: P}, {A: [77], B: [77]}, []), Snapshot({}, {}, [])]
        with patch.object(api.time, "monotonic", side_effect=[0, 5, 5]):
            self.assertIn("均已释放", self.stop(force=True))
        self.assertEqual([c.args[2] for c in self._signal.call_args_list], [signal.SIGTERM, signal.SIGKILL])

    def test_partial_release_or_scan_error_never_escalates(self):
        for s in (Snapshot({77: P}, {B: [77]}, []), Snapshot({77: P}, {}, ["no /proc"])):
            self.scan.return_value = s
            with patch.object(api.time, "monotonic", side_effect=[0, 5]), self.assertRaises(RuntimeError):
                self.stop(force=True)
        self.assertEqual([c.args[2] for c in self._signal.call_args_list], [signal.SIGTERM] * 2)

    def test_noninteractive_requires_an_explicit_snapshot(self):
        with self.assertRaises(RuntimeError):
            api.stop(self.home, 77, yes=True)
        self._signal.assert_not_called()

    def test_cancel_and_protect_current(self):
        self.confirm.return_value = False
        self.assertIn("取消", api.stop(self.home, 77))
        self.inspect.return_value.thread(A).current = True
        with self.assertRaises(RuntimeError):
            api.interrupt(self.home, A, yes=True)
        self._signal.assert_not_called()

    def test_ipc_failure_never_signals(self):
        self.inspect.return_value.thread(A).source = "rollout"
        self.scan.return_value = Snapshot({77: P}, {A: [77], B: [77]}, [])
        with patch.object(api.ipc, "interrupt", side_effect=OSError("failed")), self.assertRaises(RuntimeError):
            api.interrupt(self.home, A, yes=True)
        self._signal.assert_not_called()

    def test_unknown_status_requires_extra_permission(self):
        self.inspect.return_value.thread(A).source = "rollout"
        with self.assertRaisesRegex(RuntimeError, "allow-unknown"):
            self.stop()
        self._signal.assert_not_called()

    def test_hidden_agent_with_unfinished_history_still_requires_active_permission(self):
        t = self.inspect.return_value.thread(B)
        t.agent, t.status, t.source, t.last_status = True, "unknown", "rollout", "active"
        with self.assertRaisesRegex(RuntimeError, "allow-active"):
            self.stop(allow_unknown=True)
        self._signal.assert_not_called()

    def test_protected_backend_and_child_threads_cannot_be_interrupted(self):
        self.inspect.return_value.backend(77).protected = True
        with self.assertRaises(RuntimeError):
            api.interrupt(self.home, A, yes=True)
        self.inspect.return_value = report()
        self.inspect.return_value.thread(A).agent = True
        with self.assertRaises(RuntimeError):
            api.interrupt(self.home, A, yes=True)
        self.scan.assert_not_called()

    def test_refuse_to_interrupt_a_new_owner_or_turn(self):
        for expected in ({"start": 124}, {"expected_pid": 88}, {"turn": "outdated"}):
            with self.assertRaisesRegex(RuntimeError, "已变化"):
                api.interrupt(self.home, A, yes=True, **expected)
        self.scan.assert_not_called()
        self._signal.assert_not_called()


class SignalChecks(unittest.TestCase):
    def test_late_added_thread_cancels_signal(self):
        p = Process(77, 42, 123, "S", "codex", "app-server")
        changed = Snapshot({77: p}, {A: [77], B: [77]}, [])
        with patch.object(api, "scan", return_value=changed), \
                patch.object(api.os, "pidfd_open", create=True, return_value=None), \
                patch.object(api.os, "kill") as kill, self.assertRaisesRegex(RuntimeError, "写锁已变化"):
            api._signal(Path("/unused"), report((A,)).backend(77), signal.SIGTERM)
        kill.assert_not_called()
