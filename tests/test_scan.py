import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import codex_handoff.scan as scanner

if sys.platform == "linux":
    import fcntl


class ParsingTests(unittest.TestCase):
    def test_server_only(self):
        for argv in (
            ["codex", "app-server"],
            ["codex", "-c", "a=1", "--config=b=2", "app-server", "--analytics-default-enabled"],
            ["codex", "app-server", "--listen", "unix://"],
            ["codex", "app-server", "--listen=unix:///tmp/test.sock"],
        ):
            self.assertEqual(scanner._kind("codex", argv), "app-server")
        for tail in (
            ["app-server", "proxy"],
            ["app-server", "daemon", "stop"],
            ["app-server", "--listen", "unix://", "proxy"],
            ["app-server", "generate-json-schema"],
            ["exec", "app-server"],
            ["-c", "app-server"],
            ["--", "app-server"],
            ["resume", "some-thread"],
        ):
            self.assertEqual(scanner._kind("codex", ["codex", *tail]), "cli")
        self.assertEqual(scanner._kind("python", ["codex", "app-server"]), "other")

    def test_only_granted_write_locks(self):
        line = "10: FLOCK ADVISORY WRITE 233 9a1:42b38:192837 0 EOF"
        self.assertEqual(scanner._writer(line), ((0x9A1, 0x42B38, 192837), 233))
        self.assertIsNone(scanner._writer(line.replace("WRITE", "READ")))
        self.assertIsNone(scanner._writer(line.replace("FLOCK", "-> FLOCK")))
        self.assertIsNone(scanner._writer(line.replace("233", "bad-pid")))
        self.assertIsNone(scanner._writer("incomplete"))

    def test_non_linux_is_explicit(self):
        with patch.object(sys, "platform", "darwin"):
            snap = scanner.scan(Path("/unused"))
        self.assertEqual(snap.processes, {})
        self.assertEqual(snap.holders, {})
        self.assertTrue(snap.warnings)


@unittest.skipUnless(sys.platform == "linux", "requires Linux /proc")
class ScanTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.locks = self.home / "thread-writer-locks"
        self.locks.mkdir()
        self.pid = os.getpid()

    def lockfile(self, name):
        file = (self.locks / f"{name}.lock").open("w")
        self.addCleanup(file.close)
        return file

    def test_real_lock_release_while_process_lives(self):
        first = self.lockfile("a")
        second = self.lockfile("b")
        self.lockfile("open")
        fcntl.flock(self.lockfile("read"), fcntl.LOCK_SH)
        fcntl.flock(self.lockfile(".internal"), fcntl.LOCK_EX)
        fcntl.flock(first, fcntl.LOCK_EX)
        fcntl.flock(second, fcntl.LOCK_EX)
        snap = scanner.scan(self.home)
        self.assertEqual(snap.holders, {"a": [self.pid], "b": [self.pid]})
        p = snap.processes[self.pid]
        self.assertTrue(p.protected)
        self.assertGreater(p.start, 0)
        self.assertEqual(p.kind, "other")
        fcntl.flock(first, fcntl.LOCK_UN)
        self.assertEqual(scanner.scan(self.home).holders, {"b": [self.pid]})
        self.assertEqual(scanner.process(self.pid).start, p.start)

    def test_replaced_path_is_visible_through_fdinfo(self):
        old = self.lockfile("replaced")
        fcntl.flock(old, fcntl.LOCK_EX)
        Path(old.name).unlink()
        self.lockfile("replaced")
        self.assertEqual(scanner.scan(self.home).holders, {"replaced": [self.pid]})

    def test_kernel_fallback_and_unverified_pid(self):
        data = self.lockfile("target")
        dev, minor, ino = scanner._key(os.fstat(data.fileno()))
        proc = self.home / "proc"
        proc.mkdir()
        pid = 321
        root = proc / str(pid)
        root.mkdir()
        # Simulate a readable server with no lock info in fdinfo.
        (root / "exe").symlink_to("/bin/codex")
        (root / "cmdline").write_bytes(b"codex\x00app-server\x00")
        (root / "stat").write_text(f"{pid} (foo (bar)) S 1 " + "0 " * 17 + "123")
        (root / "fd").mkdir()
        entry = f"1: FLOCK ADVISORY WRITE {pid} {dev:x}:{minor:x}:{ino} 0 EOF\n"
        (proc / "locks").write_text(entry)
        with patch.object(scanner, "_PROC", proc):
            snap = scanner.scan(self.home)
            self.assertEqual(snap.holders, {"target": [pid]})
            self.assertEqual(snap.processes[pid].kind, "app-server")
            self.assertEqual(snap.processes[pid].start, 123)
            (proc / "locks").write_text("")
            snap = scanner.scan(self.home)
            self.assertEqual(snap.holders, {})
            self.assertIn(pid, snap.processes)
            (proc / "locks").write_text(entry.replace(f" {pid} ", " -1 "))
            snap = scanner.scan(self.home)
            self.assertEqual(snap.holders, {"target": [-1]})
            self.assertTrue(snap.warnings)
            (proc / "locks").unlink()
            self.assertTrue(scanner.scan(self.home).warnings)

    def test_invalid_processes(self):
        self.assertIsNone(scanner.process(-1))
        self.assertIsNone(scanner.process(0))
        self.assertIsNone(scanner.process(2**31))


if __name__ == "__main__":
    unittest.main()
