"""Conservative display labels for the local writer, independent of release permissions."""

from __future__ import annotations

import os
import re
from pathlib import Path

from . import scan
from .scan import Process

_EXTENSION = re.compile(
    r"/extensions/openai\.chatgpt(?:-\d+\.\d+\.\d+(?:-linux-(?:x64|arm64))?)?"
    r"/bin/linux-(?:x86_64|aarch64|x64|arm64)/codex$"
)
_DESKTOP = re.compile(
    r"/(?:Codex\.app/Contents/(?:Resources/codex|MacOS/Codex)"
    r"|codex-desktop/(?:current/)?(?:resources/codex|Codex|codex-desktop))$"
)
_EDITOR = re.compile(
    r"/(?:\.vscode-server(?:-insiders)?/(?:bin/[0-9a-f]{40}|cli/servers/(?:Stable|Insiders)-[0-9a-f]{40}/server)/node"
    r"|usr/share/(?:code/code|code-insiders/code-insiders))$"
)


def _executable(pid: int) -> tuple[str, int, int]:
    root = scan._PROC / str(pid)
    if pid <= 0 or root.stat().st_uid != os.getuid():
        raise OSError("unverified process owner")
    _, ppid, start = scan._stat(root)
    path = os.readlink(root / "exe").removesuffix(" (deleted)")
    if not os.path.isabs(path) or scan._stat(root)[1:] != (ppid, start):
        raise OSError("process identity changed")
    return path, ppid, start


def client_kind(proc: Process, transport: str, bridge_pid: int = 0) -> str:
    """Identify a CLI writer or stdio launcher, never guess a shared daemon's clients."""
    if proc.kind == "app-server" and transport == "unix":
        return "shared"
    if proc.kind == "cli" and scan._CODEX.fullmatch(proc.exe):
        return "cli"
    if proc.kind != "app-server" or transport != "stdio":
        return "unknown"
    try:
        path, ppid, start = _executable(proc.pid)
        if (ppid, start) != (proc.ppid, proc.start) or os.path.basename(path) != proc.exe:
            return "unknown"
        if _EXTENSION.search(path):
            return "vscode"
        if _DESKTOP.search(path):
            return "desktop"
        parent, host_pid, parent_start = _executable(ppid)
        if parent_start > start:
            return "unknown"
        if _DESKTOP.search(parent):
            return "desktop"
        if bridge_pid and bridge_pid == ppid:
            # Only trust a known Handoff bridge with an identifiable editor host.
            host, _, host_start = _executable(host_pid)
            if host_start <= parent_start and _EDITOR.search(host):
                return "vscode"
    except (OSError, IndexError, ValueError):
        pass
    return "unknown"
