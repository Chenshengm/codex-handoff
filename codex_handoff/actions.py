"""Explicit actions. An interrupt never falls back to a process signal."""

from __future__ import annotations

import os
import signal
import time
from pathlib import Path

from . import bridge, ipc
from .backend import Backend, Report, Thread, inspect, live_status, loaded, turn_id
from .rpc import Client
from .scan import process, scan


def confirm(question: str) -> bool:
    try:
        with open("/dev/tty", "r", encoding="utf-8") as tty:
            print(question + " [y/N] ", end="", flush=True)
            return tty.readline().strip().lower() in {"y", "yes"}
    except (OSError, EOFError):
        raise RuntimeError("没有可交互的终端，未执行操作。") from None


def state(t: Thread) -> str:
    if t.source != "app-server":
        return "未核实"
    return {"active": "运行中", "idle": "空闲"}.get(t.status, "未核实")


def interrupt(home: Path, tid: str, *, yes: bool, expected_pid: int | None = None,
              start: int | None = None, turn: str | None = None) -> str:
    report = inspect(home, limit=0, target=tid)
    t = report.thread(tid)
    if t.current or t.agent or t.route == "blocked" or len(t.pids) != 1:
        raise RuntimeError("当前会话、子任务受保护或无法确认唯一持锁后台，未中断。")
    pid = t.pids[0]
    backend = report.backend(pid)
    if backend.protected:
        raise RuntimeError("当前后台受保护，未中断。")
    if ((expected_pid is not None and expected_pid != pid) or
            (start is not None and start != backend.start) or (turn is not None and turn != t.turn)):
        raise RuntimeError("后台或任务已变化，请刷新后重试。")
    if t.status == "idle" and t.source == "app-server":
        return "后台报告会话空闲，无需中断。"
    if not yes and not confirm(f"仅中断 {t.title} ({tid}) 正在运行的任务，保留后台？"):
        return "已取消。"
    now = scan(home)
    owner = now.processes.get(pid)
    if now.warnings or now.holders.get(tid) != [pid] or not owner or owner.start != backend.start:
        raise RuntimeError("持锁后台已变化，未中断。")
    try:
        if backend.transport == "unix":
            if pid not in report.endpoints:
                raise RuntimeError("无法核实共享后台连接。")
            with Client(report.endpoints[pid], pid, timeout=5) as client:
                if tid not in loaded(client) or live_status(client, tid) != "active":
                    raise RuntimeError("无法确认此会话仍有运行中的任务。")
                if not t.turn or turn_id(client, tid) != t.turn:
                    raise RuntimeError("当前轮次无法核实或已变化，未发送中断请求。")
                client.rpc("turn/interrupt", {"threadId": tid, "turnId": t.turn})
            return "后台已接受此轮中断请求。共享后台保留，会话仍可能持锁。"
        return ipc.interrupt(home, tid)
    except (OSError, RuntimeError) as exc:
        raise RuntimeError(f"{exc} 未终止共享后台。") from None


def _validate(report: Report, pid: int, start: int | None, expected: set[str] | None,
              allow_active: bool, allow_unknown: bool) -> Backend:
    b = report.backend(pid)
    if not b.stoppable:
        raise RuntimeError("后台受保护、没有持锁会话或无法确认影响范围，未发送信号。")
    if start is not None and start != b.start:
        raise RuntimeError("PID 已被复用，未发送信号。")
    if expected is not None and expected != set(b.threads):
        raise RuntimeError("共享会话列表已变化，请重新检查。")
    if not allow_active and any("active" in (t.status, t.last_status)
                                for t in (report.thread(tid) for tid in b.threads)):
        raise RuntimeError("后台报告有任务运行，或最近记录仅显示任务开始。确认可中断后显式使用 --allow-active。")
    if not allow_unknown and any(report.thread(tid).source != "app-server" or
                                 report.thread(tid).status == "unknown" for tid in b.threads):
        raise RuntimeError("后台有任务状态无法实时核实，确认可中断后显式使用 --allow-unknown。")
    return b


def _signal(home: Path, b: Backend, sig: int):
    # Bind to the process before the final start-time check if supported.
    fd = None
    try:
        if hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal"):
            fd = os.pidfd_open(b.pid)
        s = scan(home)
        actual = {tid for tid, pids in s.holders.items() if b.pid in pids}
        if s.warnings or actual != set(b.threads) or any(s.holders[tid] != [b.pid] for tid in actual):
            raise RuntimeError("写锁已变化，未发送信号。请刷新。")
        p = process(b.pid)
        if not p or p.start != b.start or p.kind != "app-server" or p.protected:
            raise RuntimeError("后台身份已变化或属于当前进程，未发送信号。")
        if fd is None:
            os.kill(b.pid, sig)
        else:
            signal.pidfd_send_signal(fd, sig)
    finally:
        if fd is not None:
            os.close(fd)


def _outcome(home: Path, b: Backend, timeout: float) -> tuple[bool, str, bool]:
    """Poll actual ownership, including reassignment. Never infer it from liveness."""
    deadline = time.monotonic() + timeout
    while True:
        s = scan(home)
        p = s.processes.get(b.pid)
        alive = p is not None and p.start == b.start
        remaining = {tid for tid, pids in s.holders.items() if b.pid in pids} if alive else set()
        if not remaining or time.monotonic() >= deadline or s.warnings:
            break
        time.sleep(0.18)
    status = f"PID {b.pid} " + ("仍在运行" if alive else "已退出或已不再是原后台")
    if s.warnings:
        return False, status + "，写锁状态未能完整核实。请刷新。", False
    held = {tid: s.holders[tid] for tid in b.threads if tid in s.holders}
    if not held:
        return True, status + "，原会话写锁均已释放，可以重新打开。", False
    owners = "、".join(f"{tid} → {','.join(map(str, pids))}" for tid, pids in held.items())
    forceable = alive and remaining == set(b.threads) and all(pids == [b.pid] for pids in held.values())
    return False, status + f"。仍有写锁（会话 → PID）{owners}。", forceable


def stop(home: Path, pid: int, *, start: int | None = None, expected: set[str] | None = None,
         yes: bool = False, allow_active: bool = False, allow_unknown: bool = False, force: bool = False) -> str:
    if yes and (start is None or not expected):
        raise RuntimeError("非交互终止需要 --start 和 --expect，请先查看 list --json。")
    initial = inspect(home, limit=0)
    b = _validate(initial, pid, start, expected, allow_active, allow_unknown or not yes)
    if not yes:
        for tid in b.threads:
            t = initial.thread(tid)
            print(f"  {tid}  {state(t)}  {'子任务' if t.agent else t.title}", flush=True)
        if not allow_unknown and any(initial.thread(tid).source != "app-server" or
                                     initial.thread(tid).status == "unknown" for tid in b.threads):
            if not confirm("至少一个任务的实时状态无法核实，仍要继续？"):
                return "已取消。"
            allow_unknown = True
        escalation = "若全部原锁仍由它占用，将强制结束。" if force else ""
        if not confirm(f"请先回到聊天总览。PID {pid} 的全部会话会受影响，未知状态也可能在运行。"
                       f"{escalation}确认终止整个后台？"):
            return "已取消。"
    for sig, wait in [(signal.SIGTERM, 3.0), (signal.SIGKILL, 2.0)]:
        _validate(inspect(home, limit=0), pid, b.start, set(b.threads), allow_active, allow_unknown)
        try:
            _signal(home, b, sig)
        except ProcessLookupError:
            pass
        success, message, forceable = _outcome(home, b, wait)
        if success:
            return message
        if not force or not forceable or sig == signal.SIGKILL:
            raise RuntimeError(message)
    raise RuntimeError("无法核实终止结果，请刷新。")


def release(home: Path, tid: str, *, yes: bool, expected_pid: int | None = None,
            start: int | None = None) -> str:
    """Unsubscribe one idle thread through its own opt-in client connection."""
    if yes and (expected_pid is None or start is None):
        raise RuntimeError("非交互解除需要同时提供 --pid 和 --start。")
    report = inspect(home, limit=0, target=tid)
    t = report.thread(tid)
    if t.current or t.agent or t.route == "blocked" or len(t.pids) != 1:
        raise RuntimeError("目标受保护或没有唯一可核实的持锁方。")
    b = report.backend(t.pids[0])
    if b.protected or (expected_pid is not None and b.pid != expected_pid) or (start is not None and b.start != start):
        raise RuntimeError("后台受保护或持锁方已变化，未解除占用。")
    if not b.bridge_pid:
        raise RuntimeError("原连接未启用单会话解锁。请在原窗口运行「配置单会话解锁」。")
    if t.status != "idle" or t.source != "app-server":
        raise RuntimeError("任务仍在运行或无法确认空闲，未解除占用。")
    if not yes and not confirm(f"仅解除 {t.title}（{tid}）的占用，保留后台 PID {b.pid}？"):
        return "已取消。"
    current = scan(home)
    owner = current.processes.get(b.pid)
    if (current.warnings or current.holders.get(tid) != [b.pid] or not owner or owner.protected
            or owner.start != b.start or owner.ppid != b.bridge_pid):
        raise RuntimeError("持锁方已变化，未解除占用。")
    bridge.request(home, b.bridge_pid, b.pid, tid, "release")
    deadline = time.monotonic() + 6
    while True:
        now = scan(home)
        holders = now.holders.get(tid, [])
        if now.warnings:
            raise RuntimeError("已请求退订，写锁状态暂时无法核实。请刷新。")
        if not holders:
            return f"已确认会话 {tid[-8:]} 的写锁释放。其他会话未操作，回 CLI 按 R 重试。若切回旧窗口时只看到缓存，等其他任务完成后重载窗口。"
        if holders != [b.pid]:
            raise RuntimeError("写锁归属已变化，请刷新查看当前持锁方。")
        if time.monotonic() >= deadline:
            raise RuntimeError("已请求退订，但原后台仍持锁。请检查订阅该会话的窗口，稍后刷新。")
        time.sleep(0.25)
