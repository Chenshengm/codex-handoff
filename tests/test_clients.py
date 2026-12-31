import tempfile
import unittest
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from codex_handoff import scan
from codex_handoff.clients import client_kind
from codex_handoff.scan import Process


OWNER = Process(81, 72, 131, "S", "codex", "app-server")
EXTENSION = "/editor/extensions/openai.chatgpt-26.1218.102019-linux-x64/bin/linux-x86_64/codex"


class ClientTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.proc = Path(tmp.name)
        override = patch.object(scan, "_PROC", self.proc)
        override.start()
        self.addCleanup(override.stop)

    def process(self, path, pid=81, ppid=72, start=131):
        root = self.proc / str(pid)
        root.mkdir(exist_ok=True)
        (root / "stat").write_text(f"{pid} (worker) S {ppid} " + "0 " * 17 + str(start))
        (root / "exe").unlink(missing_ok=True)
        (root / "exe").symlink_to(path)

    def test_bundled_editor_and_shared_daemon(self):
        self.process(EXTENSION)
        self.assertEqual(client_kind(OWNER, "stdio"), "vscode")
        self.assertEqual(client_kind(OWNER, "unix"), "shared")
        self.assertEqual(client_kind(OWNER, "other"), "unknown")
        self.process(EXTENSION.replace("linux-x64", "linux-arm64").replace("x86_64", "aarch64") + " (deleted)")
        self.assertEqual(client_kind(OWNER, "stdio"), "vscode")

    def test_cli_writer_and_generic_server_differ(self):
        self.process("/bin/codex")
        self.process("/usr/bin/bash", 72, 1, 112)
        self.assertEqual(client_kind(replace(OWNER, kind="cli"), "cli"), "cli")
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")
        self.assertEqual(client_kind(replace(OWNER, kind="other"), "other"), "unknown")

    def test_desktop_bundle_or_identifiable_parent(self):
        for path in ["/opt/codex-desktop/resources/codex", "/Applications/Codex.app/Contents/Resources/codex"]:
            self.process(path)
            self.assertEqual(client_kind(OWNER, "stdio"), "desktop")
        self.process("/usr/bin/codex")
        self.process("/opt/codex-desktop/current/Codex", 72, 1, 112)
        self.assertEqual(client_kind(OWNER, "stdio"), "desktop")
        self.process("/tmp/Codex", 72, 1, 112)
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")

    def test_bridge_and_editor_host_are_both_required_for_custom_binary(self):
        self.process("/bin/codex")
        self.process("/bin/python3", 72, 51, 126)
        self.process("/usr/bin/node", 51, 1, 112)
        self.assertEqual(client_kind(OWNER, "stdio", 72), "unknown")
        self.process("/home/user/.vscode-server/bin/" + "1" * 40 + "/node", 51, 1, 112)
        self.assertEqual(client_kind(OWNER, "stdio", 72), "vscode")
        self.assertEqual(client_kind(OWNER, "stdio", 71), "unknown")
        self.assertEqual(client_kind(OWNER, "stdio", 0), "unknown")

    def test_stale_missing_or_unrecognized_evidence(self):
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")
        self.process(EXTENSION, start=888)
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")
        self.process(EXTENSION.replace("openai.chatgpt-", "openai.chatgpt-fake-"))
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")
        self.process("/tmp/resources/codex")
        self.assertEqual(client_kind(OWNER, "stdio"), "unknown")
