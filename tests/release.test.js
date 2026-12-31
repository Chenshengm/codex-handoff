'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRelease } = require('../extension/release');

const id = '11111111-2222-3333-4444-555555555555';
const other = '22222222-3333-4444-5555-666666666666';
const child = '33333333-4444-5555-6666-777777777777';

function sample(bridge = 0) {
  const common = { pids: [42], status: 'idle', source: 'app-server', isLocal: true, route: 'wait' };
  const threads = [
    { ...common, id, title: '目标', canRelease: !!bridge, needsBridge: !bridge, conflict: true },
    { ...common, id: other, title: '另一会话' },
    { ...common, id: child, agent: true, title: '目标' }
  ];
  const backend = { pid: 42, start: 73, isLocal: true, canReleaseBackend: true, bridge_pid: bridge, threads: [id, other, child] };
  return { threads, backends: [backend], warnings: [] };
}

function fixture(first, approvals = [true], ...snapshots) {
  const records = { dialogs: [], actions: [], terminals: [], messages: [], state: new Map(), tabs: [] };
  const context = { workspaceState: {
    get: key => records.state.get(key),
    update: async (key, value) => value ? records.state.set(key, value) : records.state.delete(key)
  } };
  const vscode = {
    window: {
      tabGroups: { all: [{ tabs: records.tabs }] },
      showInformationMessage: (msg, options, ...buttons) => {
        records.messages.push(msg);
        if (options) {
          assert(options.modal);
          records.dialogs.push([msg, options.detail, ...buttons].join('\n'));
          return buttons[approvals.shift()];
        }
      },
      showWarningMessage: async (message, options, button) => {
        if (!options) return records.messages.push(message);
        assert(options.modal);
        records.dialogs.push([message, options.detail, button].join('\n'));
        if (approvals.shift()) return button;
      }
    },
    commands: { executeCommand: async cmd => records.actions.push(cmd) }
  };
  const data = [first, ...snapshots];
  const service = createRelease({ context, vscode,
    refresh: async () => data.shift() || first,
    terminal: t => records.terminals.push(t.id),
    run: async args => { records.actions.push(args); return { stdout: '已核实写锁释放。' }; }
  });
  const item = { thread: first.threads[0], backend: first.backends[0] };
  return { ...records, ...service, item, group: { backend: item.backend }, vscode };
}

test('a bridge releases one selected idle conversation and leaves a sibling task running', async () => {
  const data = sample(17);
  data.threads[1].status = 'active';
  const f = fixture(data);
  assert.equal(await f.release(f.item), true);
  assert.deepEqual(f.actions, [['release', id, '--pid', '42', '--start', '73', '--yes']]);
  assert.equal(f.dialogs.length, 1);
  assert.match(f.messages[0], /已核实/);
  assert.equal(f.state.size, 0);
});

test('unconfigured single release offers setup or wait, never a reload even with all tasks idle', async () => {
  for (const active of [false, true]) {
    for (const choice of [0, 1, undefined]) {
      const data = sample();
      if (active) data.threads[1].last_status = 'active';
      const f = fixture(data, [choice]);
      assert.equal(await f.release(f.item), false);
      assert.equal(f.dialogs.length, 1);
      assert.match(f.dialogs[0], /单独解锁/);
      assert.deepEqual(f.terminals, choice === 0 ? [id] : []);
      assert.deepEqual(f.actions, choice === 1 ? ['codexHandoff.configure'] : []);
      assert.equal(f.state.size, 0);
    }
  }
});

test('a group cannot be used as a session or a session as a group', async () => {
  for (const bridge of [17, 0]) {
    const f = fixture(sample(bridge));
    await assert.rejects(f.releaseBackend(f.item), /PID/);
    await assert.rejects(f.release(f.group));
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.dialogs, []);
  }
});

test('cancellation and failure to confirm never release or reload', async () => {
  for (const [pid, approvals] of [[17, [false]], [0, [false]], [0, [true, false]]]) {
    const data = sample(pid);
    data.threads[2].source = 'history';
    const f = fixture(data, approvals);
    assert.equal(await (pid ? f.release(f.item) : f.releaseBackend(f.group)), false);
    assert.deepEqual(f.actions, []);
    assert.equal(f.state.size, 0);
  }
});

test('refuse unsafe targets and identity changes during confirmation', async () => {
  for (const mutate of [
    s => { s.threads[0].source = 'history'; }, s => { s.threads[0].status = 'unknown'; },
    s => { s.threads[0].last_status = 'active'; }, s => { s.threads[0].conflict = false; },
    s => { s.threads[0].canRelease = false; }, s => { s.threads[0].agent = true; },
    s => { s.threads[0].current = true; }, s => { s.threads[0].status = 'active'; },
    s => { s.threads[0].pids = [42, 43]; }, s => { s.threads[0].id = child; },
    s => { s.backends[0].pid++; }, s => { s.backends[0].start++; },
    s => { s.backends[0].isLocal = false; }, s => { s.backends[0].protected = true; },
    s => { s.backends[0].bridge_pid = 0; }
  ]) {
    const changed = sample(17);
    mutate(changed);
    const f = fixture(sample(17), [true], changed);
    await assert.rejects(f.release(f.item));
    assert.deepEqual(f.actions, []);
  }
});

test('an open conversation tab blocks both modes even if the tab is not focused', async () => {
  for (const bridge of [17, 0]) {
    const f = fixture(sample(bridge));
    f.tabs.push({ input: { uri: { scheme: 'openai-codex', authority: 'route', path: '/local/' + id } } });
    await assert.rejects(f.release(f.item), /关闭/);
    await assert.rejects(f.releaseBackend(f.group), /关闭/);
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.dialogs, []);
  }
});

test('reload blocks active or newly uncertain tasks, including children, and changed lock sets', async () => {
  for (const mutate of [
    s => { s.warnings.push('scan incomplete'); },
    s => { s.backends[0].canReleaseBackend = false; },
    s => { s.backends.push({ ...s.backends[0], pid: 43, threads: [] }); },
    s => { s.threads[1].status = 'active'; }, s => { s.threads[2].last_status = 'active'; },
    s => { s.threads[2].status = 'unknown'; }, s => { s.backends[0].threads.pop(); },
    s => { s.threads[2].current = true; }
  ]) {
    const changed = sample();
    mutate(changed);
    const f = fixture(sample(), [true], changed);
    await assert.rejects(f.releaseBackend(f.group), /重载/);
    assert.equal(f.state.size, 0);
    assert.deepEqual(f.actions, []);
  }
});

test('full scope is confirmed before reload and startup verifies once without repeating', async () => {
  const data = sample();
  data.threads[1].source = 'history';
  const free = sample();
  for (const t of free.threads) t.pids = [];
  const f = fixture(data, [true, true], data, free);
  assert.equal(await f.releaseBackend(f.group), true);
  assert.equal(f.dialogs.length, 2);
  assert.match(f.dialogs[0], /2 个主会话 · 1 个子任务/);
  assert.match(f.dialogs[0], /另一会话/);
  assert.match(f.dialogs[0], /整个后台 PID 42/);
  assert.deepEqual([...f.state.values()], [{ ids: [id, other, child], pid: 42, start: 73 }]);
  await f.verifyPending();
  await f.verifyPending();
  assert.equal(f.state.size, 0);
  assert.deepEqual(f.actions, ['workbench.action.reloadWindow']);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0], /已释放.*按 R/);
});

test('a reload error clears the pending check, and a new owner is never reported as unlocked', async () => {
  const failed = fixture(sample());
  failed.vscode.commands.executeCommand = async () => { throw new Error('cancelled'); };
  await assert.rejects(failed.releaseBackend(failed.group), /cancelled/);
  assert.equal(failed.state.size, 0);
  const changed = sample();
  changed.backends[0].start++;
  const f = fixture(sample(), [true], sample(), changed);
  await f.releaseBackend(f.group);
  await f.verifyPending();
  assert.match(f.messages[0], /其他后台/);
  assert.deepEqual(f.actions, ['workbench.action.reloadWindow']);
});

test('backend action names the blocking sibling, but never reaches a confirmation', async () => {
  const data = sample();
  data.threads[1].last_status = 'active';
  const f = fixture(data);
  await assert.rejects(f.releaseBackend(f.group), /另一会话 · 66666666/);
  assert.deepEqual(f.dialogs, []);
  assert.deepEqual(f.actions, []);
});

test('a partial backend release and an older single pending check are reported separately', async () => {
  const changed = sample();
  changed.threads[0].pids = [];
  changed.threads[1].pids = [];
  const f = fixture(sample(), [true], sample(), changed, changed);
  await f.releaseBackend(f.group);
  await f.verifyPending();
  assert.match(f.messages[0], /77777777 仍由原后台持有/);
  assert.doesNotMatch(f.messages[0], /按 R/);
  f.state.set('codexHandoff.pendingRelease', { id, pid: 42, start: 73 });
  await f.verifyPending();
  assert.match(f.messages[1], /按 R/);
  assert.deepEqual(f.actions, ['workbench.action.reloadWindow']);
});
