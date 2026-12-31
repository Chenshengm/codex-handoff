'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationId, editorTarget, identify, dashboardSnapshot, heldSessions, within, createHandoff } = require('../extension/handoff');
const { canStop, stopPlan } = require('../extension/model');

const id = '11111111-2222-3333-4444-555555555555';
const uri = { scheme: 'openai-codex', authority: 'route', path: '/local/' + id };
const editor = 'chatgpt.conversationEditor';

function sample(pid, start = 2500) {
  return identify({
    backends: pid ? [{ pid, ppid: pid === 200 ? 20 : 10, start, kind: 'app-server',
      threads: [id], stoppable: true }] : [],
    threads: [{ id, title: 'Test', cwd: '/work/a', status: 'idle',
      pids: pid ? [pid] : [], route: pid ? 'wait' : 'resume' }], warnings: []
  }, 20);
}

function fixture(snapshots, choice) {
  const calls = [];
  const vscode = {
    extensions: { getExtension: () => ({ packageJSON: { contributes: { customEditors: [{ viewType: editor }] } },
      activate: async () => {} }) },
    Uri: { from: obj => obj }, ProgressLocation: { Notification: 15 },
    window: {
      showWarningMessage: async (msg, detail, ...buttons) => {
        calls.push(['modal', msg, buttons, detail.detail]);
        return choice;
      },
      showInformationMessage: msg => calls.push(['info', msg]),
      withProgress: (_, cb) => cb({ report() {} }, { isCancellationRequested: false }),
      showQuickPick: async list => { calls.push(['pick', list]); return list[0]; }
    },
    commands: { executeCommand: async (...args) => calls.push(args) }
  };
  const service = createHandoff({ vscode,
    refresh: async () => {
      if (!snapshots.length) throw Error('unexpected refresh');
      return snapshots.shift();
    },
    terminal: () => calls.push(['terminal']), delay: async () => {}
  });
  return { service, calls, vscode };
}

test('only native Codex local chat resources identify a target', () => {
  assert.equal(conversationId(uri), id);
  for (const patch of [{ scheme: 'file' }, { authority: 'untrusted' }, { path: '/local/' + id + '/other' },
    { path: '/cloud/' + id }, { path: '/local/not-a-uuid' }]) {
    assert.equal(conversationId({ ...uri, ...patch }), undefined);
  }
  assert.equal(within('/work/a', '/work/a/test'), true);
  assert.equal(within('/work/a', '/work/ab'), false);
  assert.equal(within('/work/a', '/work/a/../other'), false);
});

test('current host shows only the retry instructions, a free conversation opens normally', async () => {
  const local = sample(200);
  assert.equal(local.backends[0].isLocal, true);
  assert.equal(canStop(local.backends[0], new Map([[id, local.threads[0]]])), false);
  const { calls, service } = fixture([local, sample()]);
  await service.takeover(uri);
  assert.deepEqual(calls.map(c => c[0]), ['info']);
  assert.match(calls[0][1], /无需接管.*总控/);
  await service.takeover(uri);
  assert.deepEqual(calls[1], ['vscode.openWith', uri, editor, { preview: false, preserveFocus: false }]);
});

test('an unspecified webview target always prompts instead of guessing from another tab', async () => {
  const { calls, service } = fixture([sample(100), sample(100)]);
  await service.takeover({});
  assert.deepEqual(calls.map(c => c[0]), ['pick', 'modal']);
});

test('wait for the old owner to release, then verify the new local PID', async () => {
  const { service, calls } = fixture([sample(100), sample(100), sample(), sample(), sample(200)], '等待释放后接管');
  await service.takeover(uri);
  assert.deepEqual(calls.map(c => c[0]), ['modal', 'vscode.openWith', 'info']);
  assert.match(calls.at(-1)[1], /200/);
});

test('waiting is cancellable and cannot signal an old process', async () => {
  const { service, calls, vscode } = fixture([sample(100)], '等待释放后接管');
  vscode.window.withProgress = (_, cb) => cb({ report() {} }, { isCancellationRequested: true });
  await service.takeover(uri);
  assert.deepEqual(calls.map(c => c[0]), ['modal']);
});

test('a session takeover only offers wait or reconnect, even for a stoppable backend', async () => {
  const data = sample(100);
  assert.equal(data.backends[0].stoppable, true);
  const retired = fixture([data], '结束旧后台并接管…');
  await retired.service.takeover(uri);
  assert.deepEqual(retired.calls.map(c => c[0]), ['modal']);
  assert.deepEqual(retired.calls[0][2], ['等待释放后接管']);
  assert.match(retired.calls[0][3], /PID 分组/);
  data.threads[0].route = 'attach';
  const attach = fixture([data], '连回原后台');
  await attach.service.takeover(uri);
  assert.deepEqual(attach.calls.map(c => c[0]), ['modal', 'terminal']);
  assert.deepEqual(attach.calls[0][2], ['等待释放后接管', '连回原后台']);
});

test('takeover never follows a lock reacquired by a different backend after waiting', async () => {
  const stale = fixture([sample(100), sample(), sample(300)], '等待释放后接管');
  await assert.rejects(stale.service.takeover(uri), /PID 300/);
  assert.deepEqual(stale.calls.map(c => c[0]), ['modal']);
});

test('a replaced backend, blocked target or missing official extension cannot trigger takeover', async () => {
  const changed = fixture([sample(100, 4500)], '等待释放后接管');
  await assert.rejects(changed.service.takeover({ thread: { id }, backend: sample(100).backends[0] }), /更换/);
  assert.deepEqual(changed.calls, []);
  const conflict = sample(100);
  conflict.threads[0].route = 'blocked';
  const blocked = fixture([conflict]);
  await assert.rejects(blocked.service.takeover(uri), /归属/);
  assert.deepEqual(blocked.calls, []);
  const missing = fixture([]);
  missing.vscode.extensions.getExtension = () => undefined;
  await assert.rejects(missing.service.takeover(uri), /官方/);
  assert.deepEqual(missing.calls, []);
});

test('chat body targets only one visible Codex custom editor, never a background tab', () => {
  const group = { activeTab: { input: { viewType: editor, uri } } };
  const window = { tabGroups: { activeTabGroup: group, all: [group] } };
  assert.equal(editorTarget(window, { webviewId: editor }), uri);
  assert.equal(editorTarget(window, { webviewId: 'chatgpt.sidebarView' }), undefined);
  window.tabGroups.all.push(group);
  assert.equal(editorTarget(window, { webviewId: editor }), undefined);
  assert.equal(editorTarget(window, uri), uri);
});

test('recent conflicts are distinct from locks and current sessions are protected even with another PPID', async () => {
  const here = sample(200);
  const current = sample(100);
  current.threads[0].current = true;
  identify(current, 20);
  for (const data of [here, current]) {
    assert.equal(data.threads[0].canTakeOver, false);
    assert.equal(data.backends[0].stoppable, false);
    assert.deepEqual(heldSessions(data), data.threads);
    const { service, calls } = fixture([data]);
    await service.pickLocked();
    assert.deepEqual(calls.map(c => c[0]), ['info']);
  }
  const other = sample(100);
  assert.deepEqual(heldSessions(other), other.threads);
  other.threads[0].conflict = true;
  here.threads[0].conflict = true;
  assert.deepEqual(heldSessions(other), other.threads);
  assert.deepEqual(heldSessions(here), here.threads);
});

test('child tasks are folded by ancestry only and remain protected during a stop', () => {
  const data = sample(100);
  const primary = data.threads[0];
  const b = data.backends[0];
  const child = { ...primary, id: 'child', root: id, agent: true, conflict: true,
    last_status: 'active', status: 'unknown', source: 'rollout' };
  const unrelated = { ...primary, id: 'same-title' };
  data.threads.push(child, unrelated);
  b.threads.push(child.id, unrelated.id);
  identify(data, 20);
  const view = dashboardSnapshot(data);
  assert.equal(view.threads.length, 2);
  assert.equal(view.threads[0].agentCount, 1);
  assert.deepEqual(view.backends[0].threads, [id, unrelated.id]);
  assert.equal(view.backends[0].agentCount, 1);
  assert.equal(child.canTakeOver, false);
  assert.deepEqual(heldSessions(data), [primary, unrelated]);
  const plan = stopPlan(b, data);
  assert.equal(plan.active, 1);
  assert.equal(plan.uncertain, true);
  assert.ok(plan.args.includes([id, child.id, unrelated.id].join(',')));
  assert.match(plan.affected, /1 个子任务/);
  assert.throws(() => stopPlan(view.backends[0], data));
});

test('a bridged server remains local and only a recent idle conflict allows single-thread release', () => {
  const { sidebarRows } = require('../extension/main');
  const make = patch => identify({
    backends: [{ pid: 111, start: 500, ppid: 110, bridge_pid: 110, host_pid: 109, kind: 'app-server',
      client: 'vscode', threads: [id], stoppable: true }],
    threads: [{ id, pids: [111], route: 'wait', status: 'idle', source: 'app-server', conflict: true, ...patch }]
  }, 109);
  const snapshot = make();
  const [row] = sidebarRows(snapshot);
  assert.equal(row.isLocal, true);
  assert.equal(row.canRelease, true);
  assert.equal(snapshot.threads[0].needsBridge, false);
  assert.equal(snapshot.backends[0].canReleaseBackend, true);
  assert.equal(row.canTakeOver, false);
  assert.equal(row.interrupt, false);
  assert.equal(snapshot.backends[0].stoppable, false);
  assert.deepEqual(row.badges.map(b => b.text), ['Codex 扩展', '当前后台', '空闲']);
  for (const patch of [{ current: true }, { agent: true }, { conflict: false }, { status: 'active' }, { last_status: 'active' },
    { source: 'history' }, { status: 'unknown' }, { pids: [] }, { route: 'blocked' }]) {
    const t = make(patch).threads[0];
    assert.equal(t.canRelease, false);
    assert.equal(t.needsBridge, false);
  }
});

test('a local conflict without a bridge offers setup only, never release permission', () => {
  const make = patch => {
    const data = sample(200);
    Object.assign(data.threads[0], { conflict: true, status: 'unknown', source: 'history', ...patch });
    return identify(data, 20);
  };
  const data = make();
  assert.equal(data.threads[0].needsBridge, true);
  assert.equal(data.threads[0].canRelease, false);
  assert.equal(dashboardSnapshot(data).backends[0].canReleaseBackend, true);
  for (const patch of [{ current: true }, { agent: true }, { conflict: false }, { status: 'active' },
    { last_status: 'active' }, { pids: [200, 100] }, { route: 'blocked' }]) {
    const t = make(patch).threads[0];
    assert.equal(t.canRelease, false);
    assert.equal(t.needsBridge, false);
  }
});

test('only local unprotected backend groups with known main sessions expose backend release', () => {
  assert.equal(sample(100).backends[0].canReleaseBackend, false);
  assert.equal(sample(200).backends[0].canReleaseBackend, true);
  for (const mutate of [
    d => { d.backends[0].protected = true; },
    d => { d.threads[0].agent = true; },
    d => { d.threads[0].current = true; },
    d => { d.threads = []; },
    d => { d.backends[0].threads = []; }
  ]) {
    const data = sample(200);
    mutate(data);
    assert.equal(identify(data, 20).backends[0].canReleaseBackend, false);
  }
});

test('inventory lists all matched owners once, including ordinary local sessions, with conflicts first', () => {
  const { sidebarRows } = require('../extension/main');
  const data = sample(200);
  const ordinary = data.threads[0];
  ordinary.updated = 50;
  const extra = { ...ordinary, id: 'other', pids: [201], conflict: true, updated: 1 };
  const multi = { ...ordinary, id: 'multi', pids: [200, 201], route: 'blocked', updated: 4 };
  const old = { ...ordinary, id: 'old', pids: [] };
  const child = { ...ordinary, id: 'child', agent: true, root: id };
  data.threads.push(extra, multi, old, child, { ...ordinary }, { ...ordinary, id: 'no-owner', pids: [-1] });
  data.backends[0].threads.push(multi.id, child.id);
  data.backends.push({ pid: 201, start: 3512, ppid: 70, threads: [extra.id, multi.id] });
  const rows = sidebarRows(identify(data, 20));
  assert.deepEqual(rows.map(r => r.id), ['other', id, 'multi']);
  assert.equal(rows[0].conflict, true);
  assert.equal(rows[1].agentCount, 1);
  assert.equal(rows[1].conflict, false);
  assert.equal(rows[1].isLocal, true);
  assert.equal(rows[2].badges[1].text, '归属未知');
  for (const row of rows.slice(1)) {
    assert.equal(row.canRelease, false);
    assert.equal(row.canTakeOver, false);
    assert.equal(row.interrupt, false);
  }
});
