'use strict';

const { activityBadge } = require('./dashboard');

function clean(value) {
  return String(value || '').replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').replace(/\$\(/g, '＄(').trim();
}

function describe(thread) {
  const { id, pids, current, route, status } = thread;
  const title = clean(thread.title) || id;
  const state = (thread.source === 'app-server' && ({ active: '运行中', idle: '空闲' })[status]) || '未核实';
  const action = ({ attach: '重连原后台', resume: '恢复', wait: '等待释放' })[route] || '仅观察';
  const owner = pids.length ? 'PID ' + pids.map(pid => pid > 0 ? pid : '未知').join(', ') : '未发现写锁';
  const summary = [current && '当前', pids.length && activityBadge(thread).text, action].filter(Boolean).join(' · ');
  const context = route === 'wait' ? 'Wait' : ['attach', 'resume'].includes(route) ? 'Open' : '';
  const interrupt = !current && !thread.agent && !thread.isLocal && thread.canTakeOver !== false &&
    state === '运行中' && pids.length === 1 && route === 'attach' && !!thread.turn;
  return {
    title, state, action, owner, summary, interrupt,
    contextValue: 'thread' + context + (interrupt ? 'Interrupt' : '')
  };
}

function terminalArgs(thread, watch = false) {
  if (watch) return ['watch', thread.id];
  if (thread.route === 'wait') return ['open', thread.id, '--wait'];
  if (['attach', 'resume'].includes(thread.route)) return ['open', thread.id];
  throw new Error('无法确认接管路径。请刷新或使用“在终端观察状态”。');
}

function canStop(backend, threads) {
  return backend.stoppable === true && !backend.isLocal && !backend.protected && backend.threads.length > 0 &&
    backend.threads.every(id => {
      const t = threads.get(id);
      return t && !t.current && !t.isLocal && t.pids.length === 1 && t.pids[0] === backend.pid;
    });
}

// Revalidate the selected process and its complete set of locks before showing
// the confirmation. The CLI checks them again after the user confirms.
function stopPlan(selected, snapshot) {
  const backend = snapshot.backends.find(b => b.pid === selected.pid && b.start === selected.start);
  const byId = new Map(snapshot.threads.map(t => [t.id, t]));
  if (!backend || !canStop(backend, byId) ||
      selected.threads.length !== backend.threads.length ||
      !backend.threads.every(id => selected.threads.includes(id))) {
    throw new Error('后台或持锁会话已变化，请重新选择。');
  }
  const affected = backend.threads.map(id => byId.get(id));
  const details = affected.filter(t => !t.agent).map(t => {
    const { title, state } = describe(t);
    return `[${state}] ${title} · ${t.id}`;
  });
  const agents = affected.filter(t => t.agent);
  if (agents.length) {
    const active = agents.filter(t => describe(t).state === '运行中').length;
    const unknown = agents.filter(t => describe(t).state === '未核实').length;
    details.push(`另有 ${agents.length} 个子任务（${active} 个运行中，${unknown} 个未核实）`);
  }
  return {
    affected: details.join('\n'),
    active: affected.filter(t => t.status === 'active' || t.last_status === 'active').length,
    uncertain: affected.some(t => t.source !== 'app-server' || t.status === 'unknown'),
    args: ['stop', String(backend.pid), '--start', String(backend.start),
      '--expect', backend.threads.join(','), '--yes']
  };
}

module.exports = { clean, describe, terminalArgs, canStop, stopPlan };
