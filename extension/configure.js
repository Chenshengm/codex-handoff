'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const execFile = require('node:util').promisify(require('node:child_process').execFile);

const key = 'cliExecutable';
const stateKey = 'codexHandoff.singleSession';
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// Only the registered extension and its versioned siblings are candidates.
// Never resolve a bare codex command or a path relative to the workspace.
const selectCli = String.raw`
import json, os, pathlib, re, sys
cli = pathlib.Path(sys.argv[1])
root = cli.parents[2]
base = root.parent
def valid(directory):
    target = directory / cli.relative_to(root)
    if target.resolve() != target or not target.is_file() or not os.access(target, os.X_OK):
        return False
    try:
        meta = json.loads((directory / 'package.json').read_text(encoding='utf-8'))
        return meta.get('publisher') == 'openai' and meta.get('name') == 'chatgpt'
    except (OSError, ValueError, AttributeError):
        return False
if not valid(root):
    candidates = []
    for directory in base.glob('openai.chatgpt-*'):
        match = re.fullmatch(r'openai\.chatgpt-(\d+)\.(\d+)\.(\d+)(?:-linux-(?:x64|arm64))?', directory.name)
        if match and valid(directory):
            candidates.append((tuple(map(int, match.groups())), directory))
    if not candidates:
        sys.exit("Codex Handoff 找不到官方 Codex 可执行文件，请重新配置单会话解锁。")
    cli = max(candidates)[1] / cli.relative_to(root)
os.environ["CODEX_HANDOFF_CLI"] = str(cli)
os.execv(sys.executable, [sys.executable, "-I", *sys.argv[2:]])
`;

async function pythonPath(vscode) {
  const cmd = vscode.workspace.getConfiguration('codexHandoff').get('pythonPath', 'python3');
  if (!path.isAbsolute(cmd) && !/^[\w.-]+$/.test(cmd)) {
    throw new Error('请为 codexHandoff.pythonPath 配置 Python 3.10+ 的绝对路径。');
  }
  const search = (process.env.PATH || '').split(':').filter(p => path.isAbsolute(p)).join(':');
  const probe = 'import sys; assert sys.version_info >= (3,10); print(sys.executable)';
  try {
    const { stdout } = await execFile(cmd, ['-I', '-c', probe], {
      cwd: '/', env: { ...process.env, PATH: search }, timeout: 5000
    });
    const executable = stdout.trim();
    if (path.isAbsolute(executable) && !/[\r\n]/.test(executable)) {
      await fs.access(executable, fs.constants.X_OK);
      return executable;
    }
  } catch {}
  throw new Error('未找到可运行的 Python 3.10+。请检查 codexHandoff.pythonPath。');
}

async function officialCli(vscode) {
  const location = vscode.extensions.getExtension('openai.chatgpt')?.extensionPath;
  const platform = { x64: 'linux-x86_64', arm64: 'linux-aarch64' }[process.arch];
  if (!platform || !location || !path.isAbsolute(location)) throw new Error('请在此 Linux 主机安装官方 Codex 扩展。');
  const root = await fs.realpath(location);
  const cli = path.join(root, 'bin', platform, 'codex');
  const meta = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (meta.publisher !== 'openai' || meta.name !== 'chatgpt' || await fs.realpath(cli) !== cli ||
      !(await fs.stat(cli)).isFile()) throw new Error('无法核实官方 Codex 可执行文件。');
  await fs.access(cli, fs.constants.X_OK);
  return cli;
}

async function replace(file, content, mode) {
  const temp = file + '.' + randomUUID();
  await fs.writeFile(temp, content, { flag: 'wx', mode });
  try { await fs.rename(temp, file); }
  finally { await fs.rm(temp, { force: true }); }
}

async function install(context, vscode, launcher, cli) {
  const python = await pythonPath(vscode);
  const dir = path.dirname(launcher);
  const bridge = path.join(dir, 'bridge.py');
  const source = await fs.readFile(context.asAbsolutePath('codex_handoff/bridge.py'));
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error('启动器目录需要为当前用户所有，且只有该用户可以访问。');
  }
  const script = '#!/bin/sh\nexec ' + quote(python) + ' -I -c ' + quote(selectCli) + ' ' +
    quote(cli) + ' ' + quote(bridge) + ' "$@"\n';
  await replace(bridge, source, 0o600);
  await replace(launcher, script, 0o700);
}

function settings(vscode) {
  const config = vscode.workspace.getConfiguration('chatgpt');
  const entries = config.inspect(key);
  if (!entries) throw new Error('无法读取 chatgpt.cliExecutable，请先启用官方 Codex 扩展。');
  if (entries.workspaceValue != null || entries.workspaceFolderValue != null ||
      (config.get(key) ?? null) !== (entries.globalValue ?? null)) {
    throw new Error('检测到额外的 Codex 可执行文件设置，已保留现有配置。');
  }
  return { config, value: entries.globalValue };
}

async function configure(context, vscode) {
  const { window } = vscode;
  if (process.platform !== 'linux') throw new Error('单会话解锁需要在运行 Codex 的 Linux 主机上配置。');
  const launcher = path.join(context.globalStorageUri.fsPath, 'single-session', 'codex-handoff');
  const prior = context.globalState.get(stateKey);
  const { value } = settings(vscode);
  const enabled = value === launcher && prior?.launcher === launcher;
  if (!enabled && value != null) throw new Error('已有自定义 chatgpt.cliExecutable，已保留原设置。');
  const enable = enabled ? '更新启动器' : '启用单会话解锁';
  const disable = '撤销设置';
  const detail = [
    '将修改官方扩展的开发设置 chatgpt.cliExecutable。此全局设置会影响其他窗口和远程主机。在无法访问以下路径的环境中，Codex 可能无法启动。',
    launcher,
    '启动器需要 Python 3.10+，在本机转发标准输入输出（stdio），不会将对话写入文件。仅此模式将退订后的空闲卸载等待调为 1 秒。',
    '下次启动 Codex 后台时生效。请等本窗口所有会话和子任务结束后再重载窗口。再次运行此命令可撤销，卸载扩展前请先撤销。'
  ].join('\n\n');
  const choice = await window.showWarningMessage('配置单会话解锁', { modal: true, detail },
    enable, ...(enabled ? [disable] : []));
  const update = async next => {
    const current = settings(vscode);
    if (current.value !== value) throw new Error('设置已变化，已保留最新配置。');
    await current.config.update(key, next, vscode.ConfigurationTarget.Global);
  };
  if (enabled && choice === disable) {
    const confirm = '确认撤销';
    if (await window.showWarningMessage('恢复配置前的 Codex 启动设置？', {
      modal: true, detail: '只撤销本扩展设置的启动器路径，重载窗口后生效。'
    }, confirm) !== confirm) return;
    await update(prior.wasNull ? null : undefined);
    await context.globalState.update(stateKey, undefined);
  } else if (choice === enable) {
    await install(context, vscode, launcher, await officialCli(vscode));
    if (!enabled) {
      await context.globalState.update(stateKey, { launcher, wasNull: value === null });
      await update(launcher);
    }
  } else return;
  window.showInformationMessage('已' + (choice === disable ? '撤销设置' : enable) +
    '。下次启动 Codex 后台时生效。请等本窗口所有会话和子任务结束后再重载窗口。');
}

module.exports = { configure };
