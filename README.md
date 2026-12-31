# Codex Handoff

从另一台电脑连回同一台 Linux 开发机，找到原来的 Codex 会话，查看它和哪些会话共用后台，然后继续工作。提供 **VS Code 伴侣扩展** 和 **CLI**，两者使用同一套检查逻辑。

[下载 VSIX](https://github.com/Chenshengm/codex-handoff/releases/latest) · [安装 CLI](#安装-cli) · [切换设备](#切换设备) · [处理占用](#处理占用) · [MITNC-1.0](LICENSE)

## 切换设备

在新设备上用同一个 Linux 账号连接原开发机，保持相同的 `CODEX_HOME`（默认为 `~/.codex`），先照常打开原会话。看到占用提示时，展开 **Codex → 最近遇到占用**，或点击侧栏上方的仪表盘图标打开 **后台总控**。

- **在 VS Code 中继续**。若会话由其他客户端持有，右键该行选择「检查占用并接管到当前 Codex 窗口…」。选「等待释放后接管」，然后在旧客户端等任务完成，返回聊天总览或关闭原会话标签。扩展会在写锁释放后打开同一个会话。
- **在 CLI 中继续**。若终端显示 `This conversation is open in another app`，总控标了「当前窗口」，说明本窗口的 Codex 正持有这条会话。等任务完成并离开原会话，锁释放后回到原终端按 **R** 重试。要继续原会话，请使用重试，`F` 会创建分支。
- **跟进长任务**。若显示「连回原后台」，可在终端连接仍在运行的共享后台，继续查看同一轮任务。独立连接可选择等待，扩展每 3 秒复查一次，取消等待会保留任务。

## 后台总控

![总控示例，其他后台可接管，本窗口仅显示 CLI 重试提示](docs/dashboard.png)

上图使用示例数据。点击筛选项或将指针停在按钮上可以查看用途。总控搜索框旁的 **操作说明** 和侧栏的 **？** 也提供简短指引。面板可见时每 7 秒刷新。

| 筛选项 | 显示内容 |
| --- | --- |
| 最近遇到占用 | 默认视图。最近 30 分钟有 Codex 打开失败的占用记录，且目前仍可确认其他写入方的主会话。多次重试合并为一行 |
| 其他客户端占用 | 其他客户端持有写锁、可选择接管的主会话，包括尚未尝试打开的会话 |
| 全部后台 | 按进程编号 PID 分组，包含仅供查看的本窗口和未持锁后台 |
| 运行中 / 空闲 | 持锁后台实时确认的主会话状态 |
| 未核实 | 持锁后台没有提供实时状态。悬停可查看最近一次任务开始或结束的记录 |

每个主会话按完整 UUID 识别。子任务可能继承标题和目录，工具根据 Codex 的父子关系和子任务标记折叠它们。独立的同名会话保留各自的 ID，可以用显示的末 8 位区分。后台上的主会话数、子任务数和本次筛选匹配数分别显示。

| 按钮 | 用途 |
| --- | --- |
| 接管到此窗口 | 检查写锁，先选择等待、重连或结束旧后台 |
| 连回原后台 | 在终端连接原共享后台，保留正在进行的任务 |
| 中断任务 | 仅请求中断已核实的当前轮次，后台仍可能持锁 |
| 终止后台 | 查看同一 PID 下全部受影响的主会话和子任务数量，确认后结束整个旧后台 |
| 复制图标 | 复制完整会话 ID，便于在 CLI 里核对 |
| 刷新 | 重新检查近期报错、当前写锁和实时状态 |

还可以右键 Codex 本地聊天标签页检查占用，或在资源管理器右键项目文件夹，筛选该目录和子目录中的外部持锁会话。聊天区无法取得唯一会话 ID 时会显示选择列表。命令面板搜索 `Codex Handoff` 可直接打开总控。侧栏的 **＋** 在共享后台新建终端会话，**搜索** 用于在终端继续历史会话。

## 安装 VS Code 扩展

1. 从 [Releases](https://github.com/Chenshengm/codex-handoff/releases/latest) 下载 `.vsix`。
2. 在连接开发机的 VS Code 窗口运行 [Extensions: Install from VSIX…](https://code.visualstudio.com/docs/configure/extensions/extension-marketplace#_install-from-a-vsix)。使用 Remote-SSH 时，确认扩展安装在 SSH 主机端。
3. 启用官方 Codex 扩展并展开侧栏下方的「最近遇到占用」。如只想保留独立总控，可关闭 `codexHandoff.showInCodex`。
4. 若主机默认 Python 过旧，在主机设置里将 `codexHandoff.pythonPath` 指向 Python 3.10+ 的绝对路径。用终端重连时，请确保主机端 PATH 能找到 `codex`。

扩展自带 Python 后端，无需另装本项目的 CLI。在 VS Code 1.151.1 和官方 Codex 扩展 26.1218.102019 上测试。官方侧栏的原会话列表没有向第三方菜单提供每一行的 UUID，所以同一侧栏内另设了可右键的「最近遇到占用」目录。扩展使用官方注册的会话编辑器打开本地聊天，不改动官方扩展文件。

## 安装 CLI

需要 Linux、Python 3.10+、可用的 Codex CLI。Python 代码只用标准库。共享后台及重连功能在 Codex CLI 0.180.0 上验证。

```bash
git clone https://github.com/Chenshengm/codex-handoff.git
cd codex-handoff
./check_codex_lock.sh

# 可选，将命令加入用户目录，保留源码目录
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/check_codex_lock.sh" "$HOME/.local/bin/codex-handoff"
export PATH="$HOME/.local/bin:$PATH"
```

也可以在虚拟环境中运行 `python3 -m pip install .`。下列命令中的 `codex-handoff` 均可换成项目内的 `./check_codex_lock.sh`。

| 命令 | 用途 |
| --- | --- |
| `codex-handoff` 或 `codex-handoff list --conflicts` | 查看近 30 分钟打开失败且仍被占用的主会话 |
| `codex-handoff list --locked` | 查看全部持锁主会话和各后台的子任务数 |
| `codex-handoff list` | 额外显示最近 80 条主会话 |
| `codex-handoff list --all` | 额外显示全部未归档主会话 |
| `codex-handoff list --json` | 输出完整快照，包括子任务 UUID、父子关系、写锁、状态来源和告警 |
| `codex-handoff list --pid 4210` | 只看指定 PID |
| `codex-handoff new` | 连接当前用户的默认共享后台 |
| `codex-handoff open UUID --dry-run` | 仅检查可用路径并显示命令 |
| `codex-handoff open UUID --wait` | 有条件时立即重连，否则等待释放 |
| `codex-handoff watch UUID` | 只读显示持锁和运行状态变化 |
| `codex-handoff interrupt UUID` | 请求中断此会话的当前轮次，保留后台 |
| `codex-handoff stop 4210` | 检查并确认终止整个后台 |

将来需要跨设备持续跟进的长任务，可以先在开发机运行 `codex app-server daemon start`，再用 `codex-handoff new` 或 Handoff 侧栏的 **＋** 开始。换设备后用 `codex-handoff open UUID` 连回原后台。看到进度后再离开旧客户端，保留原进程。

把 UUID 和示例 PID 换成列表中的实际值。兼容原脚本的 `--list`、`--thread UUID`、`--kill-backend --pid PID`。默认入口改为只读，移除了绕过当前后台保护的 `--include-current`。

## 处理占用

**为什么明明有锁却没出现在列表中？** 正常打开会话时 Codex 也会持有写锁。默认视图会比对本地 Codex 日志中的 `thread/resume` 写入冲突和 Linux 的实时写锁，排除已释放的会话，以及重试方已经持锁的会话。日志可能晚几秒写入。刚看到提示时可以按 R 重试，稍后刷新。日志缺失、格式不支持或报错超出 30 分钟时，请到「其他客户端占用」或「全部后台」按 ID 查看。

**长任务优先重连。** 如果显示等待释放，保持旧后台运行。任务结束后，在原客户端离开该会话，回到聊天总览并观察写锁是否释放。最后一个订阅者离开后，Codex 可能要经过一段空闲时间才卸载会话。独立客户端无法替旧客户端取消订阅，详见 [Codex app-server 协议](https://developers.openai.com/codex/app-server/)。

**只停止当前轮次。** 对可核实的运行中任务，右键选择「仅中断当前任务，保留后台…」。Unix 后台使用 `turn/interrupt` 定向到具体轮次。CLI 对独立后台可尝试原脚本的本地 follower IPC。该 IPC 在部分新版 IDE 中不可用。若接口不可用或请求未获确认，工具会报告结果，不升级成终止进程。停止一轮后，后台仍可能持锁。

**确实需要结束旧后台时，先在旧窗口回到聊天总览。** 右键 PID 分组，核对所有受影响的会话，再确认终止。原聊天页可能仍绑定旧连接，直接终止后台会让它断连。直接在总控终止后，等锁释放再重新进入会话。通过「结束旧后台并接管」则会自动打开。如后台只服务一个会话，该操作仍会结束整个后台。

工具分别复查进程身份和内核写锁。若 PID 仍在、原锁已释放，会直接报告可以重新打开。若其他 PID 接手，会列出新的持锁者。无锁进程、当前命令的祖先后台和无法核实身份的进程均不可终止。VS Code 还会保护当前扩展宿主直接启动的后台，并标记「当前窗口」。

### 自动化和测试

- 整后台操作默认发送 `SIGTERM`。CLI 使用 `--allow-active` 才允许结束检测出活动任务的后台。最近记录只有任务开始时也需要这个参数。非交互的 `stop PID --yes` 要求同时提供 `--start` 和 `--expect`（快照中的启动时钟值、逗号分隔的全部持锁 UUID）。未核实实时状态时还需 `--allow-unknown`。
- 只有 CLI 显式加 `--force` 且等待后所有原锁仍由原 PID 独占、会话集合完全一致时，才会尝试 `SIGKILL`。扩展不使用强杀。
- 在项目根目录执行以下命令。可选集成测试使用独立临时目录和无网络命名空间启动 app-server，以本地 sleep 模拟长任务，验证跨客户端重连、跨后台接管、定向中断和整后台释放。

```bash
python3 -m unittest discover -s tests -v
node --test tests/*.test.js
CODEX_HANDOFF_LIVE=1 python3 -m unittest discover -s tests -p test_live.py -v
npx --yes @vscode/vsce@3.9.2 package --no-dependencies
```

打包建议使用 Node.js 24。集成测试需要 Linux 原生 codex 可执行文件、unshare 和用户命名空间。

## 兼容范围与数据

- 重连保留原进程、原主机和原任务。若旧后台只开放 `stdio`，当前实现无法把执行中的模型请求、工具进程和审批状态热迁到另一个后台。等待可能持续到旧客户端断开并释放写锁。恢复历史不会重放上一轮操作。
- 检测范围为当前用户在本机 PID 命名空间内可见的 Linux 进程，读取 `/proc/locks` 和 `fdinfo`，不会删除锁文件。不同主机只共享家目录时，另一台机器的持锁情况可能不可见。请连接实际运行任务的主机。当前仅自动识别默认和绝对路径 Unix socket。
- Unix 接口校验对端 UID、PID 和已加载的会话。JSON 中 `status` 只在后台实时确认后为 `active` 或 `idle`。本地 `rollout` 和 `history` 仅用于 `last_status` 及终止前的额外保护。写锁本身不能说明任务正在运行。内部数据库和旧版 IPC 格式可能随 Codex 版本变化。
- 工具本地读取会话索引、SQLite 元数据、近期占用报错和必要的会话日志末尾，列表可能包含私密标题、目录和 UUID。分享截图或 JSON 前请脱敏。扩展不会上传这些数据。启动的 Codex 客户端沿用用户原有配置。

## 许可证

[MITNC-1.0 · MIT + NO CLAUDE License](LICENSE)，标识符为 `LicenseRef-MITNC-1.0`。
