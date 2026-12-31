'use strict';

const { posix } = require('node:path');
const { clean, describe, canStop } = require('./model');

const editor = 'chatgpt.conversationEditor';
const pattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// These names are contributed by openai.chatgpt. Never infer a target from a
// chat title, a clipboard value or an unrelated tab behind the sidebar.
function conversationId(uri) {
  if (uri?.scheme !== 'openai-codex' || uri.authority !== 'route') return;
  const id = /^\/local\/([^/]+)\/?$/.exec(uri.path)?.[1];
  if (pattern.test(id)) return id.toLowerCase();
}

function editorTarget(window, item) {
  if (conversationId(item)) return item;
  if (item?.webviewId !== editor) return;
  const tabs = window.tabGroups;
  const active = tabs?.activeTabGroup?.activeTab?.input;
  if (active?.viewType !== editor || !conversationId(active.uri)) return;
  const visible = tabs.all.filter(g => g.activeTab?.input?.viewType === editor);
  if (visible.length === 1) return active.uri;
}

function within(folder, cwd) {
  if (!folder) return true;
  if (!cwd || !posix.isAbsolute(cwd)) return false;
  const path = posix.relative(folder, cwd);
  return path !== '..' && !path.startsWith('../') && !posix.isAbsolute(path);
}

function identify(snapshot, hostPid) {
  // The stdio server launched by Codex is a child of this extension host.
  // A daemon reached through an SSH proxy has no such parent relationship.
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  const byPid = new Map(snapshot.backends.map(b => [b.pid, b]));
  const counts = new Map();
  for (const t of snapshot.threads) {
    if (t.agent && t.root && t.pids.length) counts.set(t.root, (counts.get(t.root) || 0) + 1);
  }
  for (const b of snapshot.backends) {
    b.isLocal = b.kind === 'app-server' && hostPid > 0 && (b.ppid === hostPid || b.host_pid === hostPid);
    b.agentCount = b.threads.filter(id => byId.get(id)?.agent).length;
    if (b.threads.some(id => byId.get(id)?.current)) b.protected = true;
    if (b.isLocal || b.protected || b.threads.length === b.agentCount) b.stoppable = false;
  }
  for (const t of snapshot.threads) {
    const b = t.pids.length === 1 && byPid.get(t.pids[0]);
    t.isLocal = !!b?.isLocal;
    t.agentCount = counts.get(t.id) || 0;
    t.canRelease = !!(t.conflict && t.isLocal && !t.current && !t.agent && !b.protected &&
      b.threads.includes(t.id) && t.route === 'wait' && t.status !== 'active' && t.last_status !== 'active' &&
      (!b.bridge_pid || (t.status === 'idle' && t.source === 'app-server')));
    t.canTakeOver = !!(b && b.threads.includes(t.id) && !b.isLocal && !b.protected &&
      !t.current && !t.agent && ['wait', 'attach'].includes(t.route));
  }
  return snapshot;
}

// Fold children only in the presentation layer. Keep the complete set of
// writer IDs in the host for stop confirmation and the final --expect check.
function dashboardSnapshot(snapshot) {
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  return {
    threads: snapshot.threads.filter(t => !t.agent && t.pids.length),
    backends: snapshot.backends.map(b => ({
      ...b, stoppable: canStop(b, byId), threads: b.threads.filter(id => !byId.get(id)?.agent)
    })),
    warnings: snapshot.warnings
  };
}

// The sidebars are an inventory, not a history of failed resume attempts.
// A thread may appear in more than one PID group during an ownership change.
function heldSessions(snapshot) {
  const known = new Map(snapshot.backends.filter(b => b.pid > 0).map(b => [b.pid, new Set(b.threads)]));
  const rows = new Map();
  for (const t of snapshot.threads) {
    if (!t.agent && t.pids.some(pid => known.get(pid)?.has(t.id))) rows.set(t.id, t);
  }
  return [...rows.values()].sort((a, b) =>
    Number(!!b.conflict) - Number(!!a.conflict) || (b.updated || 0) - (a.updated || 0));
}

function getTarget(snapshot, id) {
  const thread = snapshot.threads.find(t => t.id === id);
  if (thread?.agent) throw new Error('这是子任务，请在主会话中继续。');
  if (!thread || thread.route === 'blocked' || thread.pids.length > 1) {
    throw new Error('会话不可见或写锁归属不明确，请刷新总控检查。');
  }
  const backend = snapshot.backends.find(b => b.pid === thread.pids[0]);
  if (thread.pids.length && !backend) throw new Error('无法确认持锁后台。');
  return { thread, backend };
}

function verifyOwner(expected, actual) {
  if (actual && (!expected || expected.pid !== actual.pid || expected.start !== actual.start)) {
    throw new Error('持锁后台已更换，请刷新后重新选择。');
  }
}

function createHandoff({ vscode, refresh, change, stop, terminal, delay = sleep }) {
  const { window } = vscode;

  async function openEditor(id, verify) {
    const uri = vscode.Uri.from({ scheme: 'openai-codex', authority: 'route', path: '/local/' + id });
    // A failed resume can leave an existing editor displaying an error.
    // Keep its unsent draft and give the fresh editor a distinct resource URI.
    const existing = window.tabGroups?.all.some(g => g.tabs.some(t => conversationId(t.input?.uri) === id));
    const target = existing && verify ? uri.with({ query: 'handoff=' + Date.now() }) : uri;
    await vscode.commands.executeCommand('vscode.openWith', target, editor, { preview: false, preserveFocus: false });
    if (!verify) return;
    for (const ms of [350, 900, 1800]) {
      await delay(ms);
      const target = getTarget(await refresh(), id);
      if (target.backend?.isLocal) {
        window.showInformationMessage('已确认本窗口接管会话，当前后台 PID ' + target.backend.pid + '。');
        return;
      }
      if (target.backend) {
        window.showWarningMessage('会话已打开，目前写锁属于 PID ' + target.backend.pid + '，尚未确认由本窗口接管。');
        return;
      }
    }
    window.showInformationMessage('已在 Codex 中打开会话，尚未检测到新的写锁。可在后台总控中复查。');
  }

  async function pickLocked(folder) {
    const snapshot = await refresh();
    const options = snapshot.threads.filter(t => t.canTakeOver && within(folder, t.cwd))
      .sort((a, b) => Number(!!b.conflict) - Number(!!a.conflict) || b.updated - a.updated)
      .map(t => {
        const info = describe(t);
        return { label: info.title, description: info.owner + (t.conflict ? ' · 近期报过占用' : ' · 仅持锁') + ' · ' + info.state,
          detail: clean(t.cwd) + '  ' + t.id, thread: t, backend: snapshot.backends.find(b => b.pid === t.pids[0]) };
      });
    if (!options.length) {
      window.showInformationMessage(snapshot.warnings.join('\n') || (folder ? '此目录下没有其他客户端持锁的主会话。' : '没有其他客户端持锁的主会话。本窗口占用时，请在后台总控查看处理步骤。'));
      return;
    }
    const item = await window.showQuickPick(options, { title: '其他客户端持锁的主会话 · 近期打开失败的排在最前',
      placeHolder: '选择目标会话，可搜索标题、项目目录、PID 或 UUID', matchOnDescription: true, matchOnDetail: true });
    if (item) return takeover(item);
  }

  async function waitForRelease(id, previous) {
    return window.withProgress({ title: '等待旧窗口释放会话写锁', location: vscode.ProgressLocation.Notification,
      cancellable: true }, async (progress, token) => {
      progress.report({ message: '请在原窗口离开该会话。取消等待不会中断任务。' });
      while (!token.isCancellationRequested) {
        const { backend } = getTarget(await refresh(), id);
        if (token.isCancellationRequested) return false;
        if (!backend || backend.isLocal) return true;
        verifyOwner(previous, backend);
        await delay(3000);
      }
      return false;
    });
  }

  const pending = new Set();
  async function takeover(item) {
    const id = item?.thread?.id ?? conversationId(editorTarget(window, item));
    if (!id) return pickLocked();
    if (!pattern.test(id)) throw new Error('请使用有效的本地 Codex 会话 ID。');
    if (pending.has(id)) throw new Error('此会话已有接管操作进行中。');
    const codex = vscode.extensions.getExtension('openai.chatgpt');
    if (!codex?.packageJSON?.contributes?.customEditors?.some(c => c.viewType === editor)) {
      throw new Error('请在本窗口启用支持会话编辑器的官方 Codex 扩展，未操作后台。');
    }
    pending.add(id);
    try {
      await codex.activate();
      const snapshot = await refresh();
      const { thread, backend } = getTarget(snapshot, id);
      if (thread.current || backend?.isLocal || backend?.protected) {
        window.showInformationMessage('此会话已由本窗口或当前后台持有，无需接管。要转到 CLI，请在任务完成后回总览，再到后台总控查看解除选项。');
        return;
      }
      if (!backend) return await openEditor(id, false);
      if (!thread.canTakeOver) throw new Error('未能确认可接管的其他后台。');
      if (item?.thread) verifyOwner(item.backend, backend);

      const info = describe(thread);
      const wait = '等待释放后接管';
      const end = '结束旧后台并接管…';
      const attach = '连回原后台';
      const buttons = [wait];
      if (thread.route === 'attach') buttons.push(attach);
      if (canStop(backend, new Map(snapshot.threads.map(t => [t.id, t])))) buttons.push(end);
      const detail = [info.title, id, '',
        `PID ${backend.pid} · ${info.state} · 共持有 ${backend.threads.length - backend.agentCount} 个主会话和 ${backend.agentCount} 个子任务`,
        '等待时可在原窗口离开此会话。结束整个旧后台会影响它持有的所有会话。',
        thread.route === 'attach' ? '要保留运行中的任务，可在终端连回原后台。' : ''
      ].filter((s, i) => s || i === 2).join('\n');
      const choice = await window.showWarningMessage('将此会话接管到当前 Codex 窗口？', { modal: true, detail }, ...buttons);
      if (choice === attach && buttons.includes(attach)) return terminal(thread);
      if (choice === wait) {
        if (!await waitForRelease(id, backend)) return;
      } else if (choice === end && buttons.includes(end)) {
        if (!await change({ backend }, stop)) return;
      } else return;

      // Never follow a lock that moved to a third backend during confirmation.
      const after = getTarget(await refresh(), id);
      if (after.backend && !after.backend.isLocal) {
        throw new Error(`当前写锁属于 PID ${after.backend.pid}，已暂停接管。请在总控中复查。`);
      }
      await openEditor(id, !after.backend?.isLocal);
    } finally {
      pending.delete(id);
    }
  }

  return { takeover, pickLocked };
}

module.exports = { createHandoff, conversationId, editorTarget, identify, dashboardSnapshot, heldSessions, within, getTarget };
