'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { clean, describe, terminalArgs, canStop, stopPlan } = require('../extension/model');

const first = { id: 'first', turn: 'turn-1', conflict: true, title: '模型训练', pids: [42], route: 'attach', status: 'active', source: 'app-server' };
const second = { id: 'second', conflict: true, title: '分析', pids: [42], route: 'wait', status: 'unknown' };
const backend = { pid: 42, start: 173, threads: ['first', 'second'], stoppable: true };
const snapshot = { threads: [first, second], backends: [backend] };

test('open, wait, watch and blocked routes never imply termination', () => {
  assert.deepEqual(terminalArgs(first), ['open', 'first']);
  assert.deepEqual(terminalArgs({ ...first, route: 'resume' }), ['open', 'first']);
  assert.deepEqual(terminalArgs(second), ['open', 'second', '--wait']);
  const blocked = { ...second, route: 'blocked' };
  assert.deepEqual(terminalArgs(blocked, true), ['watch', 'second']);
  assert.throws(() => terminalArgs(blocked));
  assert.throws(() => terminalArgs({ ...blocked, route: 'unexpected' }));
});

test('distinguishes estimates from live status and removes misleading control characters', () => {
  assert.equal(describe(first).state, '运行中');
  assert.equal(describe(second).state, '未核实');
  for (const source of ['rollout', 'history']) {
    assert.equal(describe({ ...first, source }).state, '未核实');
  }
  assert.equal(clean(' A\n\tB\u202e$(play) '), 'A B ＄(play)');
});

test('only a verified external owner with a known running turn gets an interrupt action', () => {
  assert.equal(describe(first).contextValue, 'threadOpenInterrupt');
  assert.equal(describe(second).contextValue, 'threadWait');
  for (const override of [{ current: true }, { isLocal: true }, { agent: true }, { turn: '' }, { source: 'rollout' }, { pids: [] }, { pids: [42, 43] }, { status: 'idle' }, { route: 'blocked' }]) {
    assert.equal(describe({ ...first, ...override }).interrupt, false);
  }
});

test('a backend requires its complete, unambiguous set of threads and explicit eligibility', () => {
  const threads = new Map(snapshot.threads.map(t => [t.id, t]));
  assert.equal(canStop(backend, threads), true);
  for (const patch of [{ protected: true }, { stoppable: false }, { threads: [] }, { threads: ['missing'] }]) {
    assert.equal(canStop({ ...backend, ...patch }, threads), false);
  }
  for (const patch of [{ current: true }, { pids: [43] }, { pids: [42, 43] }]) {
    threads.set(first.id, { ...first, ...patch });
    assert.equal(canStop(backend, threads), false);
  }
});

test('backend stop requires fresh process identity and the original set of threads', () => {
  for (const patch of [{ pid: 40 }, { start: 172 }, { threads: ['second'] }, { threads: ['first', 'third'] }]) {
    assert.throws(() => stopPlan({ ...backend, ...patch }, snapshot));
  }
  const plan = stopPlan({ ...backend, threads: ['second', 'first'] }, snapshot);
  assert.equal(plan.active, 1);
  assert.match(plan.affected, /模型训练 · first\n.*分析 · second/);
  assert.deepEqual(plan.args, ['stop', '42', '--start', '173', '--expect', 'first,second', '--yes']);
});

test('VS Code commands launch terminals directly and require both active-stop confirmations',
  { skip: process.platform !== 'linux' }, async t => {
    const { install } = require('../extension/main');
    const context = { subscriptions: [], asAbsolutePath: p => '/app dir/' + p };
    t.after(() => context.subscriptions.forEach(d => d?.dispose?.()));
    const handlers = {}, terminals = [], writes = [], errors = [];
    const approvals = [false, true, false, true, true, true];
    let tree;
    const api = {
      commands: { registerCommand: (cmd, fn) => { handlers[cmd] = fn; } },
      workspace: {
        getConfiguration: () => ({ get: () => 'python3' }),
        workspaceFolders: [{ uri: '/workspace dir' }]
      },
      TreeItem: class { constructor(label) { this.label = label; } },
      ThemeIcon: class {}, TreeItemCollapsibleState: {}, EventEmitter: class { fire() {} },
      ProgressLocation: {},
      window: {
        createTreeView: (_, opts) => {
          tree = opts.treeDataProvider;
          return { onDidChangeVisibility() {} };
        },
        createTerminal: opts => ({ show: () => terminals.push(opts) }),
        onDidCloseTerminal() {},
        showWarningMessage: async (_, opts, action) => {
          assert(opts.modal);
          if (approvals.shift()) return action;
        },
        showErrorMessage: message => errors.push(message),
        showInformationMessage() {},
        withProgress: (_, fn) => fn()
      }
    };
    install(context, api, async (exe, args) => {
      assert.equal(exe, 'python3');
      assert.deepEqual(args.slice(0, 2), ['-I', '/app dir/handoff.py']);
      if (args[2] === 'list') return { stdout: JSON.stringify({ ...snapshot, warnings: [] }) };
      writes.push(args.slice(2));
      return { stdout: 'ok' };
    });
    const commands = require('../package.json').contributes.commands;
    assert.deepEqual(Object.keys(handlers).sort(), commands.map(c => c.command).sort());
    const run = (name, item) => handlers['codexHandoff.' + name](item);
    await run('refresh');
    const [group] = tree.getChildren();
    assert.equal(group.contextValue, 'stoppable');
    const [a, b] = group.children;
    await run('new');
    await run('open', a);
    await run('wait', b);
    await run('watch', b);
    assert.deepEqual(terminals.map(s => s.shellArgs.slice(2)), [
      ['new'], ['open', 'first'], ['open', 'second', '--wait'], ['watch', 'second']
    ]);
    assert(terminals.every(s => s.cwd === '/workspace dir' && s.shellPath === 'python3'));
    await run('stop', group);
    await run('stop', group);
    assert.equal(writes.length, 0);
    await run('stop', group);
    await run('interrupt', a);
    assert.equal(approvals.length, 0);
    assert.deepEqual(errors, []);
    assert.deepEqual(writes, [
      ['stop', '42', '--start', '173', '--expect', 'first,second', '--yes', '--allow-active', '--allow-unknown'],
      ['interrupt', 'first', '--pid', '42', '--start', '173', '--turn', 'turn-1', '--yes']
    ]);
  });

test('tree and webviews reject mixed scopes and never reload from a single-row request',
  { skip: process.platform !== 'linux' }, async t => {
    const { install } = require('../extension/main');
    const context = { subscriptions: [], asAbsolutePath: p => p };
    t.after(() => context.subscriptions.forEach(d => d?.dispose?.()));
    const handlers = {}, actions = [], errors = [], dialogs = [], messages = [];
    let tree, receive;
    const api = {
      commands: {
        registerCommand: (cmd, fn) => { handlers[cmd] = fn; },
        executeCommand: cmd => { if (cmd !== 'setContext') actions.push(cmd); }
      },
      Uri: { joinPath: (_, name) => name },
      ViewColumn: { Active: 1 },
      workspace: { getConfiguration: () => ({ get: () => 'python3' }) },
      TreeItem: class {}, ThemeIcon: class {}, TreeItemCollapsibleState: {}, EventEmitter: class { fire() {} },
      window: {
        createTreeView: (_, opts) => { tree = opts.treeDataProvider; return { onDidChangeVisibility() {} }; },
        createWebviewPanel: () => ({
          onDidDispose() {}, dispose() {},
          webview: {
            asWebviewUri: uri => uri, onDidReceiveMessage: fn => { receive = fn; },
            postMessage: msg => messages.push(msg)
          }
        }),
        onDidCloseTerminal() {},
        showInformationMessage: (msg, opts, ...buttons) => { dialogs.push([msg, ...buttons]); },
        showWarningMessage: async (msg, opts, button) => { dialogs.push([msg, button]); return button; },
        showErrorMessage: msg => errors.push(msg)
      }
    };
    const data = {
      backends: [{ ...backend, kind: 'app-server', ppid: process.pid, bridge_pid: 0 }],
      threads: [{ ...first, route: 'wait', status: 'unknown', source: 'history', last_status: 'idle' },
        { ...second, conflict: false, last_status: 'active' }],
      warnings: []
    };
    install(context, api, async (_, args) => {
      if (args[2] === 'list') return { stdout: JSON.stringify(data) };
      actions.push(args.slice(2));
      return { stdout: 'ok' };
    });
    await handlers['codexHandoff.dashboard']();
    await receive({ type: 'ready' });
    const [group] = tree.getChildren(), [row] = group.children;
    assert.equal(group.contextValue, 'localBackend');
    assert.equal(row.contextValue, 'threadRelease');
    assert.equal(row.command.command, 'codexHandoff.release');
    const target = { pid: 42, start: 173 };
    for (const type of ['releaseBackend', 'stop']) {
      await handlers['codexHandoff.' + type](row);
      await receive({ type, ...target, id: 'first' });
    }
    assert.equal(errors.length, 4);
    assert(errors.every(msg => /PID 分组/.test(msg)));
    assert.deepEqual(dialogs, []);
    await handlers['codexHandoff.release'](row);
    await receive({ type: 'release', id: 'first', ...target });
    assert.equal(dialogs.length, 2);
    for (const [msg, ...buttons] of dialogs) {
      assert.match(msg, /单独解锁/);
      assert.deepEqual(buttons, ['等待释放后在终端继续', '配置单会话解锁']);
    }
    assert.deepEqual(actions, []);
    await handlers['codexHandoff.releaseBackend'](group);
    await receive({ type: 'releaseBackend', ...target });
    assert.equal(errors.length, 6);
    assert(errors.slice(-2).every(msg => /已取消重载.*\n分析/.test(msg)));
    data.backends[0].bridge_pid = 40;
    Object.assign(data.threads[0], { source: 'app-server', status: 'idle' });
    await receive({ type: 'refresh' });
    assert.equal(messages.at(-1).snapshot.threads[0].canRelease, true);
    await receive({ type: 'release', id: 'first', ...target });
    assert.deepEqual(actions, [['release', 'first', '--pid', '42', '--start', '173', '--yes']]);
    assert.equal(errors.length, 6);
  });
