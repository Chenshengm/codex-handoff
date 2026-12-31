'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groups, summarize, actions, statusHint, badges } = require('../extension/dashboard');

const first = { id: 'a', title: 'Run tests', cwd: '/work/project', status: 'active', source: 'app-server',
  route: 'attach', turn: 'one', pids: [11], canTakeOver: true, conflict: true, agentCount: 3 };
const second = { id: 'b', title: 'Run tests', cwd: '/work/docs', status: 'unknown', source: 'rollout',
  last_status: 'idle', route: 'wait', pids: [11], canTakeOver: true };
const orphan = { id: 'c', status: 'unknown', route: 'blocked', pids: [-1], conflict: true };
const local = { id: 'd', status: 'idle', source: 'app-server', route: 'wait', pids: [22], isLocal: true, conflict: true };
const recent = { id: 'e', status: 'unknown', route: 'resume', pids: [] };
const remote = { pid: 11, start: 100, transport: 'unix', threads: ['a', 'b'], stoppable: true, agentCount: 3 };
const here = { pid: 22, start: 112, transport: 'stdio', isLocal: true, threads: ['d'] };
const snapshot = { backends: [remote, here, { pid: 33, start: 200, threads: [] }],
  threads: [first, second, orphan, local, recent] };
const rows = (data, filter) => groups(data, '', filter).flatMap(g => g.rows);

test('default dashboard shows only confirmed conflicts, including local locks blocking a CLI', () => {
  assert.deepEqual(rows(snapshot), [first, local]);
  assert.deepEqual(rows(snapshot, 'external'), [first, second]);
  assert.deepEqual(rows({ ...snapshot, threads: [second, orphan, recent] }), []);
  assert.deepEqual(groups(snapshot, '', 'all').map(g => g.key), ['11-100', '22-112', '33-200', 'unresolved']);
  assert.deepEqual(summarize(snapshot), { conflict: 2, external: 2, all: 3, active: 1, idle: 1, unknown: 2 });
});

test('filters combine PID, directory, title and real-time status without hiding the shared count', () => {
  const [match] = groups(snapshot, ' 11 PROject   tests ', 'active');
  assert.equal(match.total, 2);
  assert.equal(match.backend.agentCount, 3);
  assert.equal(match.canStop, true);
  assert.deepEqual(match.rows, [first]);
  assert.deepEqual(groups(snapshot, '当前窗口', 'all').flatMap(g => g.rows), [local]);
  assert.deepEqual(groups(snapshot, '33', 'external'), []);
});

test('only live server states count, including with older snapshots carrying inferred labels', () => {
  const data = { ...snapshot, threads: [
    { ...first, source: 'history' }, { ...second, status: 'idle' }, { ...local, status: 'unknown' }] };
  assert.equal(summarize(data).unknown, 3);
  assert.deepEqual(rows(data, 'active'), []);
  assert.deepEqual(rows(data, 'idle'), []);
  assert.deepEqual(rows(snapshot, 'unknown'), [second, orphan]);
  assert.match(statusHint(second), /任务结束/);
  assert.match(statusHint({ ...second, source: 'history', last_status: 'active' }), /任务开始/);
  assert.match(statusHint(first), /实时报告/);
});

test('group once by session ID, keeping identically titled main sessions distinct', () => {
  const data = { ...snapshot, threads: [...snapshot.threads, first],
    backends: [{ ...remote, threads: ['a', 'b', 'a'] }, here] };
  assert.deepEqual(rows(data, 'external'), [first, second]);
  assert.equal(summarize(data).external, 2);
  const multi = { ...first, pids: [11, 22] };
  const ambiguous = { threads: [multi], backends: [remote, { ...here, threads: ['a'] }] };
  assert.deepEqual(rows(ambiguous, 'all'), [multi]);
  assert.deepEqual(rows(ambiguous), []);
  assert.equal(groups(ambiguous, '', 'all').some(g => g.canStop), false);
});

test('local, protected and current sessions never expose interrupt, takeover or stop', () => {
  assert.deepEqual(actions(local, here), ['copy']);
  assert.deepEqual(actions({ ...local, conflict: false }, here), ['copy']);
  for (const [t, b] of [
    [{ ...first, current: true }, remote], [{ ...first, isLocal: true }, remote],
    [first, { ...remote, isLocal: true }], [first, { ...remote, protected: true }]
  ]) {
    assert.deepEqual(actions(t, b), ['copy']);
    const data = { threads: [t, second], backends: [b] };
    assert.equal(groups(data, 'docs', 'all')[0].canStop, false);
    assert.ok(!rows(data, 'external').includes(t));
  }
});

test('only verified external owners can be taken over and only live tasks can be interrupted', () => {
  assert.deepEqual(actions(first, remote), ['handoff', 'attach', 'interrupt', 'copy']);
  assert.deepEqual(actions({ ...first, turn: '' }, remote), ['handoff', 'attach', 'copy']);
  assert.deepEqual(actions(second, remote), ['handoff', 'copy']);
  assert.deepEqual(actions({ ...first, canTakeOver: false }, remote), ['copy']);
  assert.deepEqual(actions(orphan, null), ['copy']);
  assert.deepEqual(actions({ ...first, pids: [11, 22] }, remote), ['copy']);
  assert.equal(groups({ ...snapshot, backends: [{ ...remote, stoppable: false }] }, '')[0].canStop, false);
});

test('badge order is client, backend ownership, then the real-time task state', () => {
  const tags = badges({ ...first, client: 'cli' }, { ...remote, client: 'shared' });
  assert.deepEqual(tags.map(b => b.text), ['Codex CLI', '其他后台', '运行中']);
  assert.deepEqual(tags.map(b => b.kind), ['client-cli', 'other', 'active']);
  assert.match(tags[1].title, /无法据此判断/);
  assert.deepEqual(badges(local, { ...here, client: 'vscode' }).map(b => b.text),
    ['Codex 扩展', '当前后台', '空闲']);
  assert.equal(badges(second, { ...remote, client: 'desktop' })[0].text, 'Codex 桌面端');
  assert.equal(badges(first, { ...remote, client: 'shared' })[0].text, '共享后台');
  assert.equal(badges({ ...first, client: 'constructor' }, remote)[0].text, '客户端未知');
  assert.equal(badges({ ...first, source: 'history' }, remote)[2].text, '持锁中');
  assert.deepEqual(badges(orphan, null).map(b => b.text), ['客户端未知', '归属未知', '状态未知']);
});

test('client, owner and task badges are searchable together', () => {
  const data = { ...snapshot, backends: [{ ...remote, client: 'cli' }, here] };
  assert.deepEqual(groups(data, 'cLI 其他后台 运行中', 'all')[0].rows, [first]);
  assert.deepEqual(groups(data, '当前后台 空闲', 'all')[0].rows, [local]);
  assert.deepEqual(groups(data, '桌面端', 'all'), []);
});

test('the same row action offers single-session release or setup without widening the scope', () => {
  const ready = { ...local, canRelease: true };
  const unconfigured = { ...local, status: 'unknown', source: 'history', needsBridge: true };
  const enabled = { ...here, bridge_pid: 321 };
  for (const [thread, backend] of [[ready, enabled], [unconfigured, here]]) {
    assert.deepEqual(actions(thread, { ...backend, canReleaseBackend: true }), ['release', 'copy']);
    for (const t of [{ current: true }, { status: 'active' }, { last_status: 'active' }, { agent: true },
      { route: 'blocked' }, { canRelease: false, needsBridge: false }, { conflict: false }, { pids: [11, 22] }]) {
      assert.deepEqual(actions({ ...thread, ...t }, backend), ['copy']);
    }
    for (const b of [null, remote, { ...backend, protected: true }, { ...backend, isLocal: false }]) {
      assert.deepEqual(actions(thread, b), ['copy']);
    }
  }
  assert.deepEqual(actions(ready, here), ['copy']);
  assert.deepEqual(actions(unconfigured, enabled), ['copy']);
  assert.deepEqual(actions({ ...ready, source: 'history' }, enabled), ['copy']);
});

test('only the verified local PID header offers backend release and filtering preserves its full scope', () => {
  const b = { ...here, canReleaseBackend: true, threads: ['d', 'f'], agentCount: 2 };
  const sibling = { ...local, id: 'f', conflict: false, status: 'active' };
  const data = { threads: [local, sibling], backends: [b] };
  const [group] = groups(data, '');
  assert.deepEqual(group.rows, [local]);
  assert.equal(group.total, 2);
  assert.equal(group.backend.agentCount, 2);
  assert.equal(group.canReleaseBackend, true);
  assert.equal(group.canStop, false);
  assert.deepEqual(actions(local, b), ['copy']);
  for (const change of [{ protected: true }, { isLocal: false }, { canReleaseBackend: false },
    { threads: ['d', 'f', 'missing'] }]) {
    assert.equal(groups({ ...data, backends: [{ ...b, ...change }] }, '', 'all')[0].canReleaseBackend, false);
  }
  for (const change of [{ current: true }, { route: 'blocked' }, { pids: [22, 23] }]) {
    assert.equal(groups({ ...data, threads: [local, { ...sibling, ...change }] }, '')[0].canReleaseBackend, false);
  }
});

test('turn record labels explain observed activity, while only live status can enable interrupts', () => {
  for (const [state, label, group] of [
    ['inProgress', '运行中·记录', 'active'], ['completed', '上轮完成', 'idle'],
    ['interrupted', '上轮中断', 'idle'], ['failed', '上轮失败', 'idle'],
    ['unfinished', '上轮未结束', 'unknown'], ['started', '已记录开始', 'unknown']
  ]) {
    const t = { ...first, status: 'unknown', source: 'history', activity: { state, at: 1700000000, source: 'history' } };
    const [,, tag] = badges(t, remote);
    assert.equal(tag.text, label);
    assert.match(tag.title, /轮次记录/);
    assert.match(tag.title, /2023/);
    const data = { threads: [t], backends: [remote] };
    assert.deepEqual(rows(data, group), [t]);
    assert.equal(summarize(data)[group], 1);
    assert.equal(actions(t, remote).includes('interrupt'), false);
    const live = { ...t, status: 'idle', source: 'app-server' };
    assert.equal(badges(live, remote)[2].text, '空闲');
    assert.equal(statusHint(live), '由持锁后台实时报告。');
  }
});
