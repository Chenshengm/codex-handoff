"""Command line for Codex Handoff and the companion extension."""

from __future__ import annotations

import argparse
import json
import os
import shlex
import sys
import time
from collections import Counter
from pathlib import Path

from . import __version__
from .actions import interrupt, release, state, stop
from .backend import Report, Thread, inspect, shared_endpoint
from .catalog import ID

ROUTES = {"attach": "重连原后台", "resume": "恢复", "wait": "等待释放", "blocked": "仅观察"}


def _tid(value: str) -> str:
    if not ID.fullmatch(value):
        raise argparse.ArgumentTypeError("请提供完整的 Codex 会话 UUID")
    return value.lower()


def parser() -> argparse.ArgumentParser:
    app = argparse.ArgumentParser(prog="codex-handoff", description="查看 Codex 共享后台并继续会话。默认只读。")
    app.add_argument("--version", action="version", version=__version__)
    commands = app.add_subparsers(dest="command")
    listing = commands.add_parser("list", help="列出后台、持锁会话和最近历史")
    listing.add_argument("--json", action="store_true", help="输出机器可读的快照")
    mode = listing.add_mutually_exclusive_group()
    mode.add_argument("--conflicts", action="store_true", help="仅列出近 30 分钟内打开失败且仍有其他写入方的主会话")
    mode.add_argument("--all", action="store_true", help="显示所有未归档主会话")
    mode.add_argument("--locked", action="store_true", help="只列持锁会话及后台")
    listing.add_argument("--pid", type=int, help="仅显示指定后台")
    listing.add_argument("--thread", type=_tid, help="仅显示指定会话")
    new = commands.add_parser("new", help="连接已启动的共享后台，新建会话")
    new.add_argument("--dry-run", action="store_true", help="仅显示将执行的命令")
    opening = commands.add_parser("open", help="重连原共享后台或恢复未持锁的会话")
    opening.add_argument("thread", type=_tid)
    opening.add_argument("--wait", action="store_true", help="不可重连时等待释放，按 Ctrl+C 退出")
    opening.add_argument("--dry-run", action="store_true", help="仅显示将执行的命令")
    watch = commands.add_parser("watch", help="只读观察一个会话的后台和状态变化")
    watch.add_argument("thread", type=_tid)
    one = commands.add_parser("interrupt", help="中断指定会话的当前任务，保留进程")
    one.add_argument("thread", type=_tid)
    one.add_argument("--pid", type=int, help="预期的持锁 PID")
    one.add_argument("--start", type=int, help="预期的后台启动时间")
    one.add_argument("--turn", help="预期的活动轮次 ID")
    one.add_argument("--yes", action="store_true", help="跳过中断确认")
    unlock = commands.add_parser("release", help="通过已启用单会话解锁的原连接释放指定空闲会话")
    unlock.add_argument("thread", type=_tid)
    unlock.add_argument("--pid", type=int, help="预期的持锁 PID")
    unlock.add_argument("--start", type=int, help="预期的后台启动时间")
    unlock.add_argument("--yes", action="store_true", help="跳过确认，需要 --pid 和 --start")
    end = commands.add_parser("stop", help="终止整个后台，影响同 PID 的全部会话")
    end.add_argument("pid", type=int)
    end.add_argument("--start", type=int, help="后台启动时间（list --json 中的 start）")
    end.add_argument("--expect", help="预期的全部持锁会话 ID，以逗号分隔")
    end.add_argument("--yes", action="store_true", help="跳过交互确认，需提供 --start 与 --expect")
    end.add_argument("--allow-active", action="store_true", help="允许中断后台上仍在运行的任务")
    end.add_argument("--allow-unknown", action="store_true", help="接受未能核实实时状态的风险")
    end.add_argument("--force", action="store_true", help="仅在全部原锁仍由原进程持有时升级为 SIGKILL")
    return app


def _legacy(args: list[str]) -> list[str]:
    if not args:
        return ["list", "--conflicts"]
    if not args[0].startswith("--") or args[0] in ("--version", "--help"):
        return args
    tail = args.copy()
    if "--list" in tail:
        tail.remove("--list")
        return ["list", "--locked", *tail]
    if "--kill-backend" in tail and "--pid" in tail:
        tail.remove("--kill-backend")
        tail.remove("--pid")
        return ["stop", *tail]
    if "--thread" in tail:
        tail.remove("--thread")
        return ["interrupt", *tail]
    return ["list", "--locked", *tail]


def summary(t: Thread) -> str:
    owners = ", ".join(str(i) if i > 0 else "未知" for i in t.pids)
    ownership = f"PID {owners}" if owners else "未发现本机写锁"
    if not t.pids:
        return f"{ownership} · {ROUTES[t.route]}"
    activity = state(t)
    if t.status == "unknown":
        activity = {
            "inProgress": "运行中·记录", "started": "已记录开始", "unfinished": "上轮未结束",
            "completed": "上轮完成", "interrupted": "上轮中断", "failed": "上轮失败"
        }.get(t.activity.get("state"), "持锁中" if len(t.pids) == 1 and t.pids[0] > 0 else "状态未知")
    route = "当前会话（受保护）" if t.current else ROUTES[t.route]
    return f"{ownership} · {activity} · {route}"


def listing(home: Path, args):
    limit = None if args.all else (0 if args.locked or args.conflicts else 80)
    report = inspect(home, limit=limit, target=args.thread or "")
    by_id = {t.id: t for t in report.threads}
    if args.pid is not None:
        report.backends = [report.backend(args.pid)]
        report.threads = [t for t in report.threads if args.pid in t.pids]
    if args.thread:
        t = report.thread(args.thread)
        report.threads = [t]
        report.backends = [b for b in report.backends if b.pid in t.pids]
    if args.conflicts:
        report.threads = [t for t in report.threads if t.conflict]
        owners = {pid for t in report.threads for pid in t.pids}
        report.backends = [b for b in report.backends if b.pid in owners]
    if args.json:
        print(json.dumps(report.public(), ensure_ascii=False))
        return
    for note in report.warnings:
        print(note, file=sys.stderr)
    children = Counter(t.root for t in by_id.values() if t.agent and t.pids and t.root)
    if not args.conflicts:
        for b in report.backends:
            mode = " · 受保护" if b.protected else ""
            agents = sum(by_id[i].agent for i in b.threads)
            print(f"PID {b.pid} · {b.kind} ({b.transport}) · {len(b.threads)-agents} 个持锁主会话"
                  f" · {agents} 个子任务{mode}")
    kinds = {"vscode": "Codex 扩展", "cli": "Codex CLI", "desktop": "Codex 桌面端", "shared": "共享后台"}
    owners = {b.pid: kinds.get(b.client, "客户端未知") for b in report.backends}
    visible = [t for t in report.threads if not t.agent or args.thread]
    for t in visible:
        extra = f" · {children[t.id]} 个子任务" if children[t.id] else ""
        marker = " · 近期打开时遇到占用" if t.conflict else ""
        label = owners.get(t.pids[0], "客户端未知") + " · " if len(t.pids) == 1 else ""
        print(f"  {t.id}  {label}{summary(t)}{extra}{marker}\n    {t.title}")
    if any(t.conflict for t in visible):
        print("返回总览后若仍持锁，请在持锁窗口的后台总控选择解除方式。已启用单会话解锁时可执行 release UUID，释放后回 CLI 按 R 重试。")
    if not visible:
        if args.conflicts:
            print("未查到近 30 分钟内打开失败且仍被占用的主会话。可在 CLI 按 R 重试，稍后刷新，或用 list --locked 查看全部持锁主会话。")
        else:
            print("没有找到匹配的会话。")


def resume_args(report: Report, t: Thread) -> list[str]:
    if t.route not in {"attach", "resume"}:
        raise RuntimeError("暂时不能直接打开。可使用 watch 观察，或 open UUID --wait 等待释放。")
    cmd = ["codex", "resume"]
    if t.route == "attach":
        cmd.extend(["--remote", "unix://" + str(report.endpoints[t.pids[0]])])
    return cmd + [t.id]


def launch(cmd: list[str], dry_run: bool):
    if dry_run:
        print(shlex.join(cmd))
        return
    try:
        os.execvp("codex", cmd)
    except FileNotFoundError:
        raise RuntimeError("找不到 codex，请把 Codex CLI 加入主机端 PATH。") from None


def follow(home: Path, args):
    last = ""
    while True:
        report = inspect(home, limit=0, target=args.thread)
        t = report.thread(args.thread)
        opening = args.command == "open"
        if opening and t.route in {"resume", "attach"}:
            return launch(resume_args(report, t), args.dry_run)
        if opening and (not args.wait or t.route == "blocked"):
            raise RuntimeError(summary(t) + "。请检查后台或使用 open UUID --wait 等待释放。"
                               + " ".join(report.warnings))
        line = summary(t)
        if line != last:
            print(f"{time.strftime('%H:%M:%S')}  {line} · Ctrl+C 退出", flush=True)
            last = line
        time.sleep(3)


def main(argv: list[str] | None = None) -> int:
    args = parser().parse_args(_legacy(sys.argv[1:] if argv is None else argv))
    if sys.platform != "linux":
        print("请在 Codex 所在的 Linux 主机上运行，可使用 SSH 或 VS Code Remote-SSH。", file=sys.stderr)
        return 1
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser().resolve()
    try:
        if args.command == "list":
            listing(home, args)
        elif args.command in ("open", "watch"):
            follow(home, args)
        elif args.command == "new":
            launch(["codex", "--remote", "unix://" + str(shared_endpoint(home))], args.dry_run)
        elif args.command == "interrupt":
            print(interrupt(home, args.thread, yes=args.yes, expected_pid=args.pid,
                            start=args.start, turn=args.turn))
        elif args.command == "release":
            print(release(home, args.thread, yes=args.yes, expected_pid=args.pid, start=args.start))
        elif args.command == "stop":
            expected = set(args.expect.split(",")) if args.expect else None
            print(stop(home, args.pid, start=args.start, expected=expected, yes=args.yes,
                       allow_active=args.allow_active, allow_unknown=args.allow_unknown, force=args.force))
        return 0
    except KeyboardInterrupt:
        print("\n已退出。", file=sys.stderr)
        return 130
    except (OSError, RuntimeError) as exc:
        print(exc, file=sys.stderr)
        return 1
