'use strict';

const { clean, describe, terminalArgs, canStop, stopPlan } = require('./model');
const { createHandoff, identify, dashboardSnapshot, heldSessions, conversationId } = require('./handoff');
const { panelController, sidebarController } = require('./panel');
const { badges } = require('./dashboard');
const { createRelease } = require('./release');
const { configure } = require('./configure');
const viewId = 'codexHandoff.sessions';

const emptyMessage = '当前未检测到后台持有的主会话。';
const cliHint = '等这条会话的任务完成，返回总览并关闭对应标签页，再选择「单独解锁」。确认写锁释放后再到 CLI 按 R。';

function sidebarRows(snapshot) {
  const owners = new Map(snapshot.backends.map(b => [b.pid, b]));
  return heldSessions(snapshot).map(t => {
    const b = t.pids.length === 1 ? owners.get(t.pids[0]) : undefined;
    return { id: t.id, title: clean(t.title), cwd: clean(t.cwd), agentCount: t.agentCount, badges: badges(t, b),
      pid: b?.pid, start: b?.start, conflict: !!t.conflict, canTakeOver: t.canTakeOver,
      canRelease: t.canRelease, needsBridge: t.needsBridge,
      interrupt: describe(t).interrupt, attach: t.canTakeOver && t.route === 'attach', isLocal: t.isLocal };
  });
}

function sessionItem(thread, group, { TreeItem, ThemeIcon }, backend) {
  const info = describe(thread);
  const item = new TreeItem(info.title);
  item.id = group + '/' + thread.id;
  item.thread = thread;
  item.backend = backend;
  const local = thread.isLocal;
  const single = thread.canRelease || thread.needsBridge;
  item.contextValue = thread.canTakeOver ? info.contextValue.replace(/^thread(Open|Wait)/, '$&Locked') :
    (single ? 'threadRelease' : 'threadProtected');
  const tags = badges(thread, backend);
  item.description = [thread.conflict && '已报占用', ...tags.map(x => x.text),
    thread.agentCount && thread.agentCount + ' 个子任务', thread.id.slice(-8)].filter(Boolean).join(' · ');
  const action = single ? 'release' : thread.conflict && thread.canTakeOver ? 'takeover' : 'detail';
  item.command = { command: 'codexHandoff.' + action, title: '查看会话详情和操作', arguments: [{ thread, backend }] };
  item.iconPath = new ThemeIcon(local ? 'shield' : 'lock');
  item.tooltip = [
    info.title, thread.conflict && local ? cliHint : '单击查看详情，右键查看更多操作。',
    info.owner + ' · ' + tags.map(x => x.text).join(' · '), tags[2].title,
    thread.agentCount && thread.agentCount + ' 个子任务已折叠', clean(thread.cwd), thread.id
  ].filter(Boolean).join('\n');
  return item;
}

function tree(snapshot, visible, vscode) {
  const { TreeItem, TreeItemCollapsibleState: Collapse, ThemeIcon } = vscode;
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  const result = [];
  for (const backend of snapshot.backends) {
    const { pid, start, kind, threads, transport, agentCount } = backend;
    const matches = visible.filter(t => t.pids.length === 1 && t.pids[0] === pid);
    if (!matches.length) continue;
    const name = ['unix', 'stdio'].includes(transport) ? `${kind} (${transport})` : kind;
    const parent = new TreeItem(`PID ${pid} · ${name}`, Collapse.Expanded);
    parent.id = `pid/${pid}/${start}`;
    parent.backend = backend;
    parent.iconPath = new ThemeIcon(backend.isLocal ? 'shield' : 'server-process');
    parent.description = backend.isLocal ? '当前后台' : `${matches.length} 个主会话`;
    parent.tooltip = `后台共持有 ${threads.length - agentCount} 个主会话和 ${agentCount} 个子任务。`;
    if (backend.canReleaseBackend) {
      parent.contextValue = 'localBackend';
      parent.tooltip += '右键解锁整个后台会重载窗口。只解锁一条时，请右键对应会话。';
    } else if (canStop(backend, byId)) {
      parent.contextValue = 'stoppable';
      parent.tooltip += '右键终止会影响整个后台，确认前可查看完整范围。';
    }
    parent.children = matches.map(t => sessionItem(t, parent.id, vscode, backend));
    result.push(parent);
  }
  for (const t of visible.filter(t => t.pids.length > 1)) result.push(sessionItem(t, 'ambiguous', vscode));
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
  let roots = [], latest, busy = false;
  const panel = panelController(context, vscode, receive);
  const handoff = createHandoff({ vscode, refresh, terminal });
  context.subscriptions.push(panel);
  const codexViews = [];
  const unlock = createRelease({ context, vscode, refresh, run, terminal });
  function integrate() {
    const config = vscode.workspace.getConfiguration('codexHandoff');
    const enabled = !!vscode.extensions?.getExtension('openai.chatgpt') && config.get('showInCodex', true);
    return vscode.commands.executeCommand?.('setContext', 'codexHandoff.integrated', enabled);
  }
  if (vscode.extensions) {
    integrate();
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(integrate), vscode.extensions.onDidChange(integrate));
    for (const id of ['codexHandoff.locks', 'codexHandoff.secondaryLocks']) {
      const sidebar = sidebarController(context, vscode, id, receive, autoRefresh);
      codexViews.push(sidebar);
      context.subscriptions.push(sidebar);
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

  function activeChat() {
    return conversationId(window.tabGroups?.activeTabGroup?.activeTab?.input?.uri);
  }

  let showAction;
  function updateAction() {
    const id = activeChat();
    const enabled = !!id && !!latest?.threads.some(t => t.id === id && t.canTakeOver);
    if (showAction === enabled) return;
    showAction = enabled;
    vscode.commands.executeCommand?.('setContext', 'codexHandoff.canTakeOverTab', enabled);
  }

  function publish() {
    if (!latest) return;
    const snapshot = dashboardSnapshot(latest);
    panel.send({ type: 'snapshot', snapshot, time: Date.now(), busy });
    const msg = { type: 'snapshot', rows: sidebarRows(latest), backends: snapshot.backends, warnings: latest.warnings, busy };
    for (const sidebar of codexViews) sidebar.send(msg);
  }

  let loading;
  function refresh() {
    if (!loading) {
      loading = run(['list', '--json', '--all']).then(({ stdout }) => {
        const snapshot = identify(JSON.parse(stdout), process.pid);
        latest = snapshot;
        // Build this directory within the Codex view, independently of its webview DOM.
        const visible = heldSessions(snapshot);
        const message = snapshot.warnings.join('\n') || (visible.length ? undefined : emptyMessage);
        publish();
        roots = tree(snapshot, visible, vscode);
        view.message = message;
        return snapshot;
      }).catch(error => {
        roots = [];
        latest = undefined;
        panel.send({ type: 'error', message: error.message });
        for (const sidebar of codexViews) sidebar.send({ type: 'error', message: error.message });
        view.message = error.message;
        throw error;
      }).finally(() => {
        loading = undefined;
        updateAction();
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
    launch(`Codex · ${thread.id.slice(-8)}`, terminalArgs(thread, watch),
      watch ? '按 Ctrl+C 退出观察。' : undefined);
  }

  async function pick() {
    const { threads } = await refresh();
    const choices = threads.filter(t => !t.agent && !t.current && (t.canTakeOver || !t.pids.length)).map(thread => {
      const info = describe(thread);
      return { label: info.title, description: info.owner + ' · ' + info.summary,
        detail: thread.id + ' · ' + clean(thread.cwd), thread };
    });
    const item = await window.showQuickPick(choices, {
      placeHolder: '按标题、目录、ID 或 PID 搜索，在终端继续。已隐藏本窗口会话和子任务',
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
    if (!thread?.canTakeOver || !describe(thread).interrupt || thread.pids[0] !== item.thread.pids[0]) {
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
      const warning = plan.active ? `${plan.active} 个任务仍在运行或只有开始记录` : '有任务的实时状态无法核实';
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

  async function release(item, action = unlock.release) {
    if (busy) throw new Error('请等待当前操作完成。');
    busy = true;
    publish();
    try { return await action(item); }
    finally { busy = false; publish(); autoRefresh(); }
  }

  async function detail(item) {
    const snapshot = await refresh();
    const t = snapshot.threads.find(t => t.id === item.thread.id && !t.agent);
    if (!t?.pids.length) return window.showInformationMessage('此会话已释放写锁。');
    const b = t.pids.length === 1 ? snapshot.backends.find(b => b.pid === t.pids[0]) : undefined;
    const tags = badges(t, b);
    const lines = [
      [describe(t).owner, ...tags.map(tag => tag.text)].join(' · '), tags[2].title,
      t.conflict && '近 30 分钟内打开这条会话时遇到了写锁冲突。',
      t.agentCount && t.agentCount + ' 个子任务已折叠', clean(t.cwd), t.id
    ].filter(Boolean);
    const answer = await window.showInformationMessage(describe(t).title,
      { modal: true, detail: lines.join('\n\n') }, '打开后台总控', '复制会话 ID');
    if (answer === '打开后台总控') panel.show();
    if (answer === '复制会话 ID') return vscode.env.clipboard.writeText(t.id);
  }

  async function receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready' || msg.type === 'refresh') return refresh();
    if (msg.type === 'dashboard') return panel.show();
    if (msg.type === 'help' || msg.type === 'configure') return vscode.commands.executeCommand('codexHandoff.' + msg.type);
    if (!latest) throw new Error('请先刷新会话。');
    const backend = latest.backends.find(b => b.pid === msg.pid && b.start === msg.start);
    const thread = latest.threads.find(t => t.id === msg.id);
    if (msg.type === 'stop' || msg.type === 'releaseBackend') {
      if ('id' in msg || !backend) throw new Error('请刷新后在 PID 分组选择整后台操作。');
      return msg.type === 'stop' ? change({ backend }, stop) : release({ backend }, unlock.releaseBackend);
    }
    if (msg.type === 'detail' && thread && !thread.agent) return detail({ thread });
    if (msg.type === 'copy' && thread && !thread.agent) return vscode.env.clipboard.writeText(thread.id);
    if (!thread || thread.agent || (thread.pids.length && (!backend || !backend.threads.includes(thread.id)))) {
      throw new Error('目标会话或后台已变化，请刷新。');
    }
    const item = { backend, thread };
    switch (msg.type) {
      case 'handoff': return handoff.takeover(item);
      case 'release': return release(item);
      case 'watch': return terminal(thread, true);
      case 'interrupt': return change(item, interrupt);
      case 'attach':
        if (thread.canTakeOver && thread.route === 'attach') return terminal(thread);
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
  function groupCommand(contextValue, fn) {
    return item => {
      if (item?.contextValue !== contextValue || item.thread || !item.backend) {
        throw new Error('整后台操作只能从对应的 PID 分组发起。');
      }
      return fn({ backend: item.backend });
    };
  }

  register('dashboard', panel.show);
  register('detail', detail);
  register('release', release);
  register('releaseBackend', groupCommand('localBackend', item => release(item, unlock.releaseBackend)));
  register('configure', () => configure(context, vscode));
  register('help', async () => {
    const detail = [
      '侧栏按后台 PID 分组，子任务折叠到主会话中。「已报占用」表示近 30 分钟打开时曾遇到冲突。',
      '若 CLI 提示占用且标注「当前后台」，' + cliHint,
      '会话行的「单独解锁」只退订选中的空闲会话。旧连接未启用时，可等待写锁释放，或为下次启动配置。',
      '接管会先让你选择如何处理旧锁。等待释放会保留旧后台。连回原后台可在终端跟进任务。',
      '中断任务只停止正在执行的一轮。整后台操作仅在 PID 分组中提供。「解锁整个后台」会重载本窗口，「终止整个后台」会停止其他后台的全部会话和子任务。',
      '「运行中」和「空闲」由后台实时报告。带「记录」或「上轮」的标签来自最近一轮任务，点击会话可查看来源与时间。'
    ].join('\n\n');
    const open = '打开后台总控';
    if (await window.showInformationMessage('会话占用与按钮说明', { modal: true, detail }, open) === open) panel.show();
  });
  register('takeover', handoff.takeover);
  register('pickLocked', () => handoff.pickLocked());
  register('folder', uri => handoff.pickLocked(uri?.fsPath));
  register('new', () => newSessions.add(launch('Codex · 共享后台', ['new'])));
  register('refresh', refresh);
  register('pick', pick);
  register('open', item => terminal(item.thread));
  register('wait', item => terminal(item.thread));
  register('watch', item => terminal(item.thread, true));
  register('copy', item => vscode.env.clipboard.writeText(item.thread.id));
  register('interrupt', item => change(item, interrupt));
  register('stop', groupCommand('stoppable', item => change(item, stop)));

  function autoRefresh() {
    if (!busy && (activeChat() || view.visible || codexViews.some(v => v.visible) || panel.visible)) refresh().catch(() => {}); // Errors are displayed in the view.
  }
  if (window.tabGroups) {
    const changed = () => { updateAction(); if (activeChat() && !busy) refresh().catch(() => {}); };
    context.subscriptions.push(window.tabGroups.onDidChangeTabs(changed), window.tabGroups.onDidChangeTabGroups(changed));
  }
  const timer = setInterval(autoRefresh, 7000);
  context.subscriptions.push(view.onDidChangeVisibility(autoRefresh), { dispose: () => clearInterval(timer) });
  unlock.verifyPending();
  autoRefresh();
}

module.exports = { activate, install, sidebarRows };
