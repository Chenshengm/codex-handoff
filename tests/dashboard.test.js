'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groups, summarize, actions } = require('../extension/dashboard');

const first = { id: 'a', title: 'Run tests', cwd: '/work/project', status: 'active', source: 'app-server', route: 'attach', pids: [11] };
const second = { id: 'b', title: 'Draft', status: 'idle', source: 'rollout', route: 'wait', pids: [11] };
const orphan = { id: 'c', status: 'unknown', route: 'blocked', pids: [-1] };
const local = { id: 'd', status: 'idle', source: 'app-server', route: 'wait', pids: [22] };
const recent = { id: 'e', status: 'unknown', route: 'resume', pids: [] };
const remote = { pid: 11, start: 100, transport: 'unix', threads: ['a', 'b'] };
const here = { pid: 22, start: 112, transport: 'stdio', isLocal: true, threads: ['d'] };
const snapshot = { backends: [remote, here, { pid: 33, start: 200, threads: [] }],
  threads: [first, second, orphan, local, recent] };

test('dashboard counts locked threads once and keeps unknown writers separate from history', () => {
  assert.deepEqual(summarize(snapshot), { all: 3, locked: 4, active: 1, idle: 2, unknown: 1, estimated: 1 });
  assert.deepEqual(groups(snapshot, '', 'all').map(g => g.key),
    ['11-100', '22-112', '33-200', 'unresolved', 'history']);
  assert.deepEqual(groups(snapshot, '', 'unknown').flatMap(g => g.rows), [orphan]);
});

test('dashboard supports combined PID, directory and status searches without shrinking the shared count', () => {
  const [match] = groups(snapshot, ' 11 PROject   tests ', 'active');
  assert.equal(match.total, 2);
  assert.deepEqual(match.rows, [first]);
  assert.deepEqual(groups(snapshot, '当前窗口', 'locked').flatMap(g => g.rows), [local]);
  assert.deepEqual(groups(snapshot, '33', 'locked'), []);
});

test('actions distinguish current, remote, available and ambiguous threads', () => {
  assert.deepEqual(actions(first, remote), ['handoff', 'attach', 'interrupt', 'copy']);
  assert.deepEqual(actions(second, remote), ['handoff', 'interrupt', 'copy']);
  assert.deepEqual(actions(local, here), ['open', 'copy']);
  assert.deepEqual(actions(orphan, null), ['copy']);
  assert.deepEqual(actions(recent, null), ['open', 'copy']);
  assert.deepEqual(actions({ ...first, pids: [11, 22] }, remote), ['copy']);
  assert.deepEqual(actions({ ...first, current: true }, remote), ['open', 'attach', 'copy']);
});
