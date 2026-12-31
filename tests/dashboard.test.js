'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groups, summarize, actions, statusHint } = require('../extension/dashboard');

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
