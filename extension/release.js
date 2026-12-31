'use strict';

const { conversationId } = require('./handoff');
const { describe } = require('./model');

const pendingKey = 'codexHandoff.pendingRelease';

function selectedBackend(snapshot, item) {
  const expected = item?.backend;
  const b = snapshot.backends.find(b => b.pid === expected?.pid && b.start === expected?.start);
  if (!b?.isLocal || b.protected || (b.bridge_pid || 0) !== (expected.bridge_pid || 0)) {
    throw new Error('持锁后台已变化或受保护。请刷新后重新选择。');
  }
  return b;
}

function checkTabs(window, ids) {
  if (window.tabGroups?.all.some(g => g.tabs.some(tab => ids.includes(conversationId(tab.input?.uri))))) {
    throw new Error('请先关闭要解锁的 Codex 会话标签页，再解除占用。');
  }
}

function checkTarget(snapshot, item, window) {
  const id = item?.thread?.id;
  const backend = selectedBackend(snapshot, item);
  const thread = snapshot.threads.find(t => t.id === id);
  if (!thread?.conflict || thread.current || thread.agent || thread.route !== 'wait' ||
      !backend.threads.includes(id) || thread.pids.length !== 1 || thread.pids[0] !== backend.pid) {
    throw new Error('会话已受保护或写锁已变化。请刷新后重新选择。');
  }
  if (thread.status === 'active' || thread.last_status === 'active') {
    throw new Error('这条会话仍有未结束的任务，请等任务完成再单独解锁。');
  }
  if (backend.bridge_pid > 0) {
    if (!thread.canRelease || thread.source !== 'app-server' || thread.status !== 'idle') {
      throw new Error('无法实时确认这条会话空闲，已取消单独解锁。');
    }
  } else if (!thread.needsBridge) {
    throw new Error('当前会话无法单独解锁，请刷新后检查。');
  }
  checkTabs(window, [id]);
  return { thread, backend };
}

// A window reload must never spill over into a second local backend. Check the
// complete lock set, including children and matches hidden by the current filter.
function reloadPlan(snapshot, item, window) {
  const b = selectedBackend(snapshot, item);
  if (!b.canReleaseBackend || !b.threads.length || snapshot.warnings?.length ||
      snapshot.backends.some(other => other !== b && other.isLocal)) {
    throw new Error('无法确认重载只影响选中的 Codex 后台，已取消重载。请在总控检查本窗口的后台和告警。');
  }
  const original = new Set(item.backend.threads);
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  const affected = b.threads.map(id => byId.get(id));
  if (original.size !== affected.length || affected.some(t => !t || !original.has(t.id) ||
      t.current || t.route === 'blocked' || t.pids.length !== 1 || t.pids[0] !== b.pid)) {
    throw new Error('后台的会话已变化或有受保护的会话，已取消重载。');
  }
  const running = affected.filter(t => t.status === 'active' || t.last_status === 'active');
  if (running.length) {
    const tasks = running.map(t => (t.agent ? '子任务' : describe(t).title) + ' · ' + t.id.slice(-8));
    throw new Error(`PID ${b.pid} 仍有运行中或未结束的任务，已取消重载。请等全部任务结束。\n${tasks.join('\n')}`);
  }
  checkTabs(window, b.threads);
  const main = affected.filter(t => !t.agent);
  const detail = [
    `PID ${b.pid} · ${main.length} 个主会话 · ${affected.length - main.length} 个子任务`,
    ...main.map(t => `  ${describe(t).title} · ${t.id.slice(-8)}`)
  ].join('\n');
  return { detail, backend: b, uncertain: affected.some(t => t.status !== 'idle' || t.source !== 'app-server') };
}

function createRelease({ context, vscode, refresh, run, terminal }) {
  const { window } = vscode;
  const state = context.workspaceState;

  async function confirm(message, detail, action) {
    return await window.showWarningMessage(message, { modal: true, detail }, action) === action;
  }

  // Session-level actions never call the backend release or stop paths.
  async function release(item) {
    const { thread, backend } = checkTarget(await refresh(), item, window);
    const { id } = thread;
    const { pid, start } = backend;
    const target = `${describe(thread).title}\n${id}`;
    if (!(backend.bridge_pid > 0)) {
      const wait = '等待释放后在终端继续';
      const configure = '配置单会话解锁';
      const detail = target + '\n\n这个后台启动时未启用单会话解锁。离开这条会话后，可以等待原连接释放写锁。' +
        '配置将在下次启动 Codex 后台时生效。本次不会重载窗口或结束其他任务。';
      const choice = await window.showInformationMessage('当前连接暂时无法单独解锁', { modal: true, detail }, wait, configure);
      if (choice === wait) {
        const fresh = checkTarget(await refresh(), item, window);
        terminal(fresh.thread);
      } else if (choice === configure) {
        await vscode.commands.executeCommand('codexHandoff.configure');
      }
      return false;
    }

    const detail = target + '\n\n请先在 Codex 侧栏返回聊天总览。只退订这条空闲会话，保留后台及其他任务。';
    if (!await confirm('单独解锁这条会话？', detail, '单独解锁')) return false;
    checkTarget(await refresh(), item, window);
    const result = await run(['release', id, '--pid', String(pid), '--start', String(start), '--yes']);
    window.showInformationMessage([result.stdout, result.stderr].filter(Boolean).join('\n').trim() || '请刷新核对写锁。');
    return true;
  }

  async function releaseBackend(item) {
    if (!item?.backend || item.thread || item.id !== undefined) {
      throw new Error('只能从 PID 分组解锁整个后台。');
    }
    const plan = reloadPlan(await refresh(), item, window);
    const { pid, start } = plan.backend;
    const detail = plan.detail + '\n\n这会重载整个 VS Code 窗口，重启所有扩展，释放以上全部会话。' +
      '请先保存工作，确认窗口内所有任务都已结束，并在 Codex 返回总览。重载后会复查写锁。';
    if (!await confirm(`解锁整个后台 PID ${pid} 并重载窗口？`, detail,
      plan.uncertain ? '下一步' : '解锁整个后台并重载')) return false;
    if (plan.uncertain && !await confirm('部分任务的运行状态无法核实',
      '请确认本窗口的任务均已结束。重载可能使运行中的任务丢失进度。', '已确认，解锁整个后台并重载')) return false;

    const current = reloadPlan(await refresh(), item, window);
    if (current.uncertain && !plan.uncertain) {
      throw new Error('后台的运行状态已变化，已取消重载。');
    }
    await state.update(pendingKey, { ids: current.backend.threads, pid, start });
    try {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (error) {
      await state.update(pendingKey, undefined);
      throw error;
    }
    return true;
  }

  async function verifyPending() {
    const pending = state?.get(pendingKey);
    if (!pending) return;
    try {
      // Consume once. Versions before 0.6 stored a single id here.
      await state.update(pendingKey, undefined);
      const snapshot = await refresh();
      const ids = pending.ids || [pending.id];
      const byId = new Map(snapshot.threads.map(t => [t.id, t]));
      const remaining = [];
      for (const id of ids) {
        const t = byId.get(id);
        const label = id.slice(-8);
        if (snapshot.warnings?.length || !t || t.route === 'blocked') {
          remaining.push(label + ' 写锁状态无法核实');
        } else if (t.pids.length) {
          const same = snapshot.backends.some(b => b.pid === pending.pid && b.start === pending.start &&
            t.pids.includes(b.pid));
          remaining.push(label + (same ? ' 仍由原后台持有' : ' 目前由其他后台持有') + '（PID ' + t.pids.join(', ') + '）');
        }
      }
      if (remaining.length) {
        window.showWarningMessage('请在后台总控中复查。\n' + remaining.join('\n'));
      } else {
        window.showInformationMessage(`已确认 ${ids.length} 条会话的写锁已释放，可回 CLI 按 R 重试。`);
      }
    } catch (error) {
      window.showWarningMessage('重载后未能复查会话写锁。' + error.message);
    }
  }

  return { release, releaseBackend, verifyPending };
}

module.exports = { createRelease };
