'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conversationId, editorTarget, identify, within, createHandoff } = require('../extension/handoff');
const { canStop } = require('../extension/model');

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

function fixture(snapshots, choice, change = true) {
  const calls = [];
  const vscode = {
    extensions: { getExtension: () => ({ packageJSON: { contributes: { customEditors: [{ viewType: editor }] } },
      activate: async () => {} }) },
    Uri: { from: obj => obj }, ProgressLocation: { Notification: 15 },
    window: {
      showWarningMessage: async (msg, detail, ...buttons) => {
        calls.push(['modal', msg, buttons]);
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
    change: async item => { calls.push(['stop', item.backend.pid]); return change; },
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

test('current host is protected and opens in the official editor without a stop prompt', async () => {
  const local = sample(200);
  assert.equal(local.backends[0].isLocal, true);
  assert.equal(canStop(local.backends[0], new Map([[id, local.threads[0]]])), false);
  for (const snapshot of [local, sample()]) {
    const { calls, service } = fixture([snapshot]);
    await service.takeover(uri);
    assert.deepEqual(calls, [['vscode.openWith', uri, editor, { preview: false, preserveFocus: false }]]);
  }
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

test('stop path requires follow-up confirmation and fresh evidence of release', async () => {
  const end = '结束旧后台并接管…';
  const cancelled = fixture([sample(100)], end, false);
  await cancelled.service.takeover(uri);
  assert.deepEqual(cancelled.calls.map(c => c[0]), ['modal', 'stop']);
  const stale = fixture([sample(100), sample(300)], end);
  await assert.rejects(stale.service.takeover(uri), /PID 300/);
  assert.deepEqual(stale.calls.map(c => c[0]), ['modal', 'stop']);
  const released = fixture([sample(100), sample(), sample(200)], end);
  await released.service.takeover(uri);
  assert.deepEqual(released.calls.map(c => c[0]), ['modal', 'stop', 'vscode.openWith', 'info']);
});

test('a replaced backend, blocked target or missing official extension cannot trigger termination', async () => {
  const changed = fixture([sample(100, 4500)], '结束旧后台并接管…');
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
