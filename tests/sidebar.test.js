'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { groups, backendActions, sessionActions, message } = require('../extension/sidebar');

const local = { pid: 98, start: 234, threads: ['a', 'b'], isLocal: true, canReleaseBackend: true };
const other = { pid: 35, start: 190, threads: ['c'], isLocal: false, stoppable: true };
const locked = { pid: 98, start: 234, id: 'a', isLocal: true, conflict: true, needsBridge: true };
const sibling = { pid: 98, start: 234, id: 'b', isLocal: true };
const external = { pid: 35, start: 190, id: 'c', canTakeOver: true };

test('sidebar groups keep conflict order, deduplicate and isolate uncertain owners', () => {
  const unassigned = { id: 'd' };
  const stale = { ...external, id: 'e', start: 155 };
  const missing = { ...sibling, id: 'f' };
  const result = groups([locked, external, sibling, locked, unassigned, stale, missing],
    [{ ...other, threads: ['c', 'e'] }, local]);
  assert.deepEqual(result.map(g => [g.key, g.rows.map(t => t.id)]), [
    ['98-234', ['a', 'b']], ['35-190', ['c']], ['unresolved', ['d', 'e', 'f']]
  ]);
  assert.deepEqual(backendActions(result[2].backend), ['dashboard', 'help']);
  assert.deepEqual(groups([], [local, other]), []);
});

test('unconfigured and bridged rows both request just the selected conversation', () => {
  for (const row of [locked, { ...locked, needsBridge: false, canRelease: true }]) {
    assert.equal(sessionActions(row)[0], 'release');
    assert.deepEqual(message('release', row), { type: 'release', id: 'a', pid: 98, start: 234 });
  }
  for (const row of [locked, sibling, external]) {
    for (const op of ['stop', 'releaseBackend', 'reload']) {
      assert.equal(sessionActions(row).includes(op), false);
      assert.equal(message(op, row), undefined);
    }
  }
  assert.equal(message('release', sibling), undefined);
  assert.equal(message('release', external), undefined);
  assert.equal(message('handoff', external).id, 'c');
});

test('only backend menus can request whole-process actions, without a thread ID', () => {
  assert.deepEqual(message('releaseBackend', local), { type: 'releaseBackend', pid: 98, start: 234 });
  assert.deepEqual(message('stop', other), { type: 'stop', pid: 35, start: 190 });
  assert.equal(message('release', local), undefined);
  assert.deepEqual(backendActions(local, 1), ['dashboard', 'help']);
  assert.equal(message('stop', { ...local, stoppable: true }), undefined);
  assert.equal(message('releaseBackend', { ...other, canReleaseBackend: true }), undefined);
  for (const b of [local, other]) {
    assert.deepEqual(backendActions({ ...b, protected: true }), ['dashboard', 'help']);
  }
});
