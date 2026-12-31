'use strict';

const { clean, describe, terminalArgs, canStop, stopPlan } = require('./model');
const { createHandoff, identify } = require('./handoff');
const { panelController } = require('./panel');
const viewId = 'codexHandoff.sessions';

function sessionItem(thread, group, { TreeItem, ThemeIcon }, backend) {
  const info = describe(thread);
  const item = new TreeItem(info.title);
  item.id = group + '/' + thread.id;
  item.thread = thread;
  item.backend = backend;
  const suffix = !thread.pids.length ? 'Free' : thread.isLocal ? 'Local' : 'Locked';
  item.contextValue = info.contextValue.replace(/^thread(Open|Wait)/, '$&' + suffix);
  item.description = thread.isLocal ? info.state + ' · 当前窗口' : info.summary;
  if (group === 'locked') {
    item.description = info.owner + ' · ' + (thread.isLocal ? '当前窗口 · ' : '') + info.state;
    item.command = { command: 'codexHandoff.takeover', title: '接管到本窗口', arguments: [{ thread, backend }] };
  }
  item.iconPath = new ThemeIcon(({ active: 'play-circle', idle: 'circle-outline' })[thread.status] || 'question');
  item.tooltip = [
    info.title, thread.isLocal ? info.state + ' · 当前窗口' : info.summary, info.owner, clean(thread.cwd), thread.id,
    thread.updated && new Date(thread.updated * 1000).toLocaleString()
  ].filter(Boolean).join('\n');
  return item;
}

function tree(snapshot, vscode) {
  const { TreeItem, TreeItemCollapsibleState: Collapse, ThemeIcon } = vscode;
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  const result = [];
  const grouped = new Set();
  for (const backend of snapshot.backends) {
    const { pid, start, kind, threads, transport } = backend;
    const name = ['unix', 'stdio'].includes(transport) ? `${kind} (${transport})` : kind;
    const parent = new TreeItem(`PID ${pid} · ${name}`, threads.length ? Collapse.Expanded : Collapse.None);
    parent.id = `pid/${pid}/${start}`;
    parent.backend = backend;
    parent.iconPath = new ThemeIcon(backend.protected ? 'shield' : 'server-process');
    parent.description = threads.length ? `${threads.length} 个会话${threads.length > 1 ? '共享' : ''}` : '未持锁';
    if (backend.isLocal) parent.description += ' · 当前窗口';
    else if (backend.protected) parent.description += ' · 受保护';
    if (canStop(backend, byId)) {
      parent.contextValue = 'stoppable';
      parent.tooltip = '终止前，请先在 Codex 中返回聊天总览。右键可查看操作。';
    }
    parent.children = threads.filter(id => byId.has(id)).map(id => {
      grouped.add(id);
      return sessionItem(byId.get(id), parent.id, vscode, backend);
    });
    result.push(parent);
  }
  const other = snapshot.threads.filter(t => !grouped.has(t.id));
  if (other.length) {
    const parent = new TreeItem('其他会话', grouped.size ? Collapse.Collapsed : Collapse.Expanded);
    parent.id = 'recent';
    parent.description = String(other.length);
    parent.iconPath = new ThemeIcon('history');
    parent.children = other.map(t => sessionItem(t, parent.id, vscode));
    result.push(parent);
  }
  return result;
}

function activate(context) {
  const execFile = require('node:util').promisify(require('node:child_process').execFile);
  install(context, require('vscode'), execFile);
}

function install(context, vscode, execFile) {
  const { window } = vscode;
  const script = context.asAbsolutePath('handoff.py');
  const python = () => vscode.workspace.getConfiguration('codexHandoff').get('pythonPath', 'python3');
  const changes = new vscode.EventEmitter();
  let roots = [], locks = [], latest, busy = false;
  const panel = panelController(context, vscode, receive);
  const handoff = createHandoff({ vscode, refresh, change, stop, terminal });
  context.subscriptions.push(panel);
  const codexViews = [];
  function integrate() {
    const config = vscode.workspace.getConfiguration('codexHandoff');
    const enabled = !!vscode.extensions?.getExtension('openai.chatgpt') && config.get('showInCodex', true);
    return vscode.commands.executeCommand?.('setContext', 'codexHandoff.integrated', enabled);
  }
  if (vscode.extensions) {
    integrate();
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(integrate), vscode.extensions.onDidChange(integrate));
    for (const id of ['codexHandoff.locks', 'codexHandoff.secondaryLocks']) {
      const list = window.createTreeView(id, {
        treeDataProvider: {
          onDidChangeTreeData: changes.event, getTreeItem: item => item, getChildren: () => locks
        }
      });
      codexViews.push(list);
      context.subscriptions.push(list, list.onDidChangeVisibility(autoRefresh));
    }
  }
  const view = window.createTreeView(viewId, {
    treeDataProvider: {
      onDidChangeTreeData: changes.event,
      getTreeItem: item => item,
      getChildren: item => item ? item.children || [] : roots
    }
  });
  context.subscriptions.push(changes, view);

  async function run(args) {
    checkHost();
    try {
      return await execFile(python(), ['-I', script, ...args], { timeout: 30000, maxBuffer: 4194304 });
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('找不到 Python。请配置 codexHandoff.pythonPath。');
      throw new Error([error.stdout, error.stderr].filter(Boolean).join('\n').trim() || error.message);
    }
  }

  function publish() {
    if (latest) panel.send({ type: 'snapshot', snapshot: latest, time: Date.now(), busy });
  }

  let loading;
  function refresh() {
    if (!loading) {
      loading = run(['list', '--json', '--all']).then(({ stdout }) => {
        const snapshot = identify(JSON.parse(stdout), process.pid);
        latest = snapshot;
        // Build this directory within the Codex view, independently of its webview DOM.
        locks = snapshot.threads.filter(t => t.pids.length)
          .sort((a, b) => Number(a.isLocal) - Number(b.isLocal) || b.updated - a.updated)
          .map(t => sessionItem(t, 'locked', vscode, snapshot.backends.find(b => b.pid === t.pids[0])));
        for (const list of codexViews) {
          list.message = snapshot.warnings.join('\n') || (locks.length ? undefined : '未发现持锁会话。');
        }
        publish();
        roots = tree(snapshot, vscode);
        view.message = snapshot.warnings.join('\n') || (roots.length ? undefined : '没有找到会话或后台。');
        return snapshot;
      }).catch(error => {
        roots = [];
        locks = [];
        latest = undefined;
        panel.send({ type: 'error', message: error.message });
        for (const list of codexViews) list.message = error.message;
        view.message = error.message;
        throw error;
      }).finally(() => {
        loading = undefined;
        changes.fire();
      });
    }
    return loading;
  }

  function checkHost() {
    if (process.platform !== 'linux') throw new Error('请在运行 Codex 的 Linux 主机上启用扩展，可通过 Remote-SSH 连接。');
  }

  function launch(name, args, message) {
    checkHost();
    const folders = vscode.workspace.workspaceFolders;
    const terminal = window.createTerminal({
      name, message,
      isTransient: true,
      cwd: folders?.length === 1 ? folders[0].uri : undefined,
      shellPath: python(),
      shellArgs: ['-I', script, ...args]
    });
    terminal.show();
    return terminal;
  }

  function terminal(thread, watch = false) {
    launch(`Codex · ${thread.id.slice(0, 8)}`, terminalArgs(thread, watch),
      watch ? '按 Ctrl+C 退出观察。' : undefined);
  }

  async function pick() {
    const { threads } = await refresh();
    const choices = threads.map(thread => {
      const info = describe(thread);
      return { label: info.title, description: info.owner + ' · ' + info.summary,
        detail: thread.id + ' · ' + clean(thread.cwd), thread };
    });
    const item = await window.showQuickPick(choices, {
      placeHolder: '按标题、目录、会话 ID 或后台 PID 搜索',
      matchOnDescription: true, matchOnDetail: true
    });
    if (item) terminal(item.thread, item.thread.route === 'blocked');
  }

  function confirmed(message, detail, action) {
    return window.showWarningMessage(message, { modal: true, detail }, action)
      .then(answer => answer === action);
  }

  async function interrupt(item, snapshot) {
    const thread = snapshot.threads.find(t => t.id === item.thread.id);
    if (!thread || !describe(thread).interrupt || thread.pids[0] !== item.thread.pids[0]) {
      throw new Error('会话状态已变化或受保护，请刷新后重试。');
    }
    const owner = snapshot.backends.find(b => b.pid === thread.pids[0]);
    if (!owner || (item.backend && item.backend.start !== owner.start) || thread.turn !== item.thread.turn) {
      throw new Error('当前后台或运行轮次已变化，请刷新后重试。');
    }
    const detail = `${describe(thread).title}\n${thread.id}\n\n保留共享后台。写锁可能继续保留。`;
    if (await confirmed('仅中断此会话的当前任务？', detail, '中断任务')) {
      return ['interrupt', thread.id, '--pid', String(owner.pid), '--start', String(owner.start),
        '--turn', thread.turn || '', '--yes'];
    }
  }

  async function stop(item, snapshot) {
    const plan = stopPlan(item.backend, snapshot);
    const title = `终止 PID ${item.backend.pid} 的整个后台？`;
    const detail = '请先在旧窗口返回聊天总览，否则原聊天页可能断连。' +
      '以下会话都会受影响，状态未知的会话也可能在运行。\n\n' + plan.affected;
    if (!await confirmed(title, detail, (plan.active || plan.uncertain) ? '已回总览，下一步' : '已回总览，终止后台')) return;
    if (plan.active || plan.uncertain) {
      const warning = plan.active ? `检测到 ${plan.active} 个可能正在运行的任务` : '有任务的实时状态无法核实';
      if (!await confirmed(warning, '长任务的进度可能丢失。', '仍要中断并终止后台')) return;
      if (plan.active) plan.args.push('--allow-active');
      if (plan.uncertain) plan.args.push('--allow-unknown');
    }
    return plan.args;
  }

  async function change(item, prepare) {
    if (busy) throw new Error('请等待当前操作完成。');
    busy = true;
    publish();
    try {
      const args = await prepare(item, await refresh());
      if (!args) return false;
      const result = await window.withProgress({ location: vscode.ProgressLocation.Notification,
        title: 'Codex Handoff 正在等待后台确认' }, () => run(args));
      window.showInformationMessage([result.stdout, result.stderr].filter(Boolean).join('\n').trim() || '操作完成。');
      return true;
    } finally {
      busy = false;
      publish();
      autoRefresh();
    }
  }

  async function receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready' || msg.type === 'refresh') return refresh();
    if (!latest) throw new Error('请先刷新会话。');
    const backend = latest.backends.find(b => b.pid === msg.pid && b.start === msg.start);
    const thread = latest.threads.find(t => t.id === msg.id);
    if (msg.type === 'stop' && backend) return change({ backend }, stop);
    if (!thread || (thread.pids.length && (!backend || !backend.threads.includes(thread.id)))) {
      throw new Error('目标会话或后台已变化，请刷新。');
    }
    const item = { backend, thread };
    switch (msg.type) {
      case 'handoff':
      case 'open': return handoff.takeover(item);
      case 'copy': return vscode.env.clipboard.writeText(thread.id);
      case 'interrupt': return change(item, interrupt);
      case 'attach':
        if (thread.route === 'attach') return terminal(thread);
        throw new Error('原后台暂时无法重连。');
    }
  }

  function register(name, fn) {
    context.subscriptions.push(vscode.commands.registerCommand('codexHandoff.' + name, async item => {
      try { await fn(item); }
      catch (error) { window.showErrorMessage(error.message); }
    }));
  }
  const newSessions = new WeakSet();
  context.subscriptions.push(window.onDidCloseTerminal(terminal => {
    if (newSessions.has(terminal) && [1, 2].includes(terminal.exitStatus?.code)) {
      window.showWarningMessage('新会话已退出。请检查 Codex CLI 和默认共享后台，可在终端运行 codex app-server daemon start。');
    }
  }));
  register('dashboard', panel.show);
  register('takeover', handoff.takeover);
  register('pickLocked', () => handoff.pickLocked());
  register('folder', uri => handoff.pickLocked(uri?.fsPath));
  register('openCodex', handoff.takeover);
  register('new', () => newSessions.add(launch('Codex · 共享后台', ['new'])));
  register('refresh', refresh);
  register('pick', pick);
  register('open', item => terminal(item.thread));
  register('wait', item => terminal(item.thread));
  register('watch', item => terminal(item.thread, true));
  register('copy', item => vscode.env.clipboard.writeText(item.thread.id));
  register('interrupt', item => change(item, interrupt));
  register('stop', item => change(item, stop));

  function autoRefresh() {
    if (!busy && (view.visible || codexViews.some(v => v.visible) || panel.visible)) refresh().catch(() => {}); // Errors are displayed in the view.
  }
  const timer = setInterval(autoRefresh, 7000);
  context.subscriptions.push(view.onDidChangeVisibility(autoRefresh), { dispose: () => clearInterval(timer) });
  autoRefresh();
}

module.exports = { activate, install };
