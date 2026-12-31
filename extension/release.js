'use strict';

const { conversationId } = require('./handoff');
const { describe } = require('./model');

const pendingKey = 'codexHandoff.pendingRelease';

function checkTarget(snapshot, item, window) {
  const id = item?.thread?.id;
  const expected = item?.backend;
  const thread = snapshot.threads.find(t => t.id === id);
  const backend = snapshot.backends.find(b => b.pid === expected?.pid && b.start === expected.start);
  if (!backend?.isLocal || backend.protected || !backend.threads.includes(id) ||
      (backend.bridge_pid || 0) !== (expected.bridge_pid || 0) ||
      thread?.canRelease !== true || !thread.conflict || thread.current || thread.agent || thread.route === 'blocked' ||
      thread.pids.length !== 1 || thread.pids[0] !== backend.pid) {
    throw new Error('会话已受保护，或持锁后台已变化。请刷新后重新选择。');
  }
  if (window.tabGroups?.all.some(group => group.tabs.some(tab => conversationId(tab.input?.uri) === id))) {
    throw new Error('请先关闭这条会话的所有 Codex 标签页，再解除占用。');
  }
  if (thread.status === 'active') throw new Error('该会话仍在运行，请等任务完成后再解除占用。');
  return { thread, backend };
}

// Reload affects every local server in this window, including hidden children.
function reloadPlan(snapshot) {
  const threads = new Map(snapshot.threads.map(t => [t.id, t]));
  const detail = [];
  const owners = [];
  let uncertain = false;
  for (const b of snapshot.backends.filter(b => b.isLocal && b.threads.length)) {
    const affected = b.threads.map(id => threads.get(id));
    if (b.protected || affected.some(t => !t || t.current || t.route === 'blocked' ||
        t.pids.length !== 1 || t.pids[0] !== b.pid)) {
      throw new Error('本窗口有受保护或无法核实归属的会话，已取消重载。');
    }
    if (affected.some(t => t.status === 'active' || t.last_status === 'active')) {
      throw new Error(`PID ${b.pid} 有运行中的任务或未结束的任务记录，已取消重载。可用「配置单会话解锁」设置后续会话。`);
    }
    if (affected.some(t => t.status !== 'idle' || t.source !== 'app-server')) uncertain = true;
    const main = affected.filter(t => !t.agent);
    detail.push(`PID ${b.pid} · ${main.length} 个主会话 · ${affected.length - main.length} 个子任务`);
    for (const t of main) detail.push(`  ${describe(t).title} · ${t.id.slice(-8)}`);
    owners.push([b.pid, b.start, [...b.threads].sort()]);
  }
  owners.sort((a, b) => a[0] - b[0]);
  return { detail: detail.join('\n'), owners: JSON.stringify(owners), uncertain };
}

function createRelease({ context, vscode, refresh, run }) {
  const { window } = vscode;
  const state = context.workspaceState;

  async function confirm(message, detail, action) {
    return await window.showWarningMessage(message, { modal: true, detail }, action) === action;
  }

  async function release(item) {
    const snapshot = await refresh();
    const { thread, backend } = checkTarget(snapshot, item, window);
    const { id } = thread;
    const { pid, start } = backend;
    const target = `${describe(thread).title}\n${id}`;
    if (backend.bridge_pid > 0) {
      const detail = target + '\n\n请先在 Codex 侧栏返回聊天总览。将核实任务已空闲，仅取消这条会话的订阅，保留后台及其他任务。';
      if (!await confirm('解除这条会话的占用？', detail, '解除占用')) return false;
      checkTarget(await refresh(), item, window);
      const result = await run(['release', id, '--pid', String(pid), '--start', String(start), '--yes']);
      window.showInformationMessage([result.stdout, result.stderr].filter(Boolean).join('\n').trim() || '请刷新核对写锁。');
      return true;
    }

    const plan = reloadPlan(snapshot);
    const detail = [
      target, plan.detail,
      '本窗口未启用单会话解锁。可用「配置单会话解锁」为后续会话启用。',
      '请先保存工作并在 Codex 返回总览。重载会重启本窗口的所有扩展，可能中断上述任务。重载后会复查目标写锁。'
    ].join('\n\n');
    if (!await confirm('重载整个 VS Code 窗口以解除占用？', detail, plan.uncertain ? '下一步' : '重载窗口解除')) return false;
    if (plan.uncertain && !await confirm('部分任务的运行状态无法核实',
      '请确认本窗口的任务均已结束。重载可能使运行中的任务丢失进度。', '已确认，重载窗口解除')) return false;

    const fresh = await refresh();
    checkTarget(fresh, item, window);
    const current = reloadPlan(fresh);
    if (current.owners !== plan.owners || (current.uncertain && !plan.uncertain)) {
      throw new Error('本窗口的后台、持锁会话或运行状态已变化，已取消重载。');
    }
    await state.update(pendingKey, { id, pid, start });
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
      // Consume before checking. Startup only observes locks, never retries the action.
      await state.update(pendingKey, undefined);
      const snapshot = await refresh();
      const thread = snapshot.threads.find(t => t.id === pending.id);
      const label = '会话 ' + pending.id.slice(-8);
      if (snapshot.warnings?.length || !thread || thread.route === 'blocked') {
        window.showWarningMessage(label + ' 的写锁状态无法核实，请刷新后台总控。');
      } else if (!thread.pids.length) {
        window.showInformationMessage(label + ' 的写锁已释放，可回 CLI 按 R 重试。');
      } else {
        const same = snapshot.backends.some(b => b.pid === pending.pid && b.start === pending.start &&
          thread.pids.includes(b.pid));
        window.showWarningMessage(label + (same ? ' 仍由原后台持有' : ' 目前由其他后台持有') +
          '（PID ' + thread.pids.join(', ') + '）。请在后台总控中查看。');
      }
    } catch (error) {
      window.showWarningMessage('重载后未能复查会话写锁。' + error.message);
    }
  }

  return { release, verifyPending };
}

module.exports = { createRelease };
