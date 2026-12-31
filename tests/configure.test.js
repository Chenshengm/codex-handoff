'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const execute = require('node:util').promisify(require('node:child_process').execFile);
const { configure } = require('../extension/configure');

const linux = { skip: process.platform !== 'linux' };
async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "handoff ' $ test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const info = { writes: [], prompts: [], answers: [], messages: [] };
  async function extension(version, publisher = 'openai') {
    const root = path.join(dir, 'extensions', 'openai.chatgpt-' + version + '-linux-' + process.arch);
    const cli = path.join(root, 'bin', process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64', 'codex');
    await fs.mkdir(path.dirname(cli), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ publisher, name: 'chatgpt' }));
    await fs.writeFile(cli, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    return { root, cli };
  }
  const current = await extension('26.9.1');
  const state = new Map();
  info.source = path.join(dir, 'codex_handoff/bridge.py');
  await fs.mkdir(path.dirname(info.source));
  await fs.writeFile(info.source, 'import json, sys, os\nprint(json.dumps([os.environ["CODEX_HANDOFF_CLI"], *sys.argv]))\n');
  const context = {
    globalStorageUri: { fsPath: path.join(dir, 'storage') },
    globalState: { get: k => state.get(k), update: async (k, v) => state.set(k, v) },
    asAbsolutePath: f => path.join(dir, f)
  };
  const vscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: { getConfiguration: group => group === 'chatgpt' ? {
      inspect: () => ({ globalValue: info.value, workspaceValue: info.workspace }),
      get: () => info.workspace ?? info.value ?? null,
      update: async (key, value, scope) => { info.writes.push([key, value, scope]); info.value = value; }
    } : { get: (_, fallback) => info.python ?? fallback } },
    extensions: { getExtension: () => ({ extensionPath: current.root }) },
    window: {
      showWarningMessage: async (msg, options, ...actions) => {
        assert.equal(options.modal, true);
        info.prompts.push(options.detail);
        const answer = info.answers.shift();
        return typeof answer === 'function' ? answer() : actions[answer];
      },
      showInformationMessage: msg => info.messages.push(msg)
    }
  };
  return Object.assign(info, { dir, current, extension, run: (...answers) => {
    info.answers.push(...answers);
    return configure(context, vscode);
  } });
}

test('the single-session launcher is opt-in and preserves custom global or workspace settings', linux, async t => {
  const s = await setup(t);
  await s.run();
  assert.match(s.prompts[0], /开发设置.*全局.*远程主机/);
  assert.match(s.prompts[0], /Python 3\.10.*stdio.*1 秒/);
  await assert.rejects(fs.stat(path.join(s.dir, 'storage')), { code: 'ENOENT' });
  s.value = '/already/configured';
  await assert.rejects(s.run(), /自定义/);
  s.value = undefined;
  s.workspace = '/also/custom';
  await assert.rejects(s.run(), /设置/);
  assert.deepEqual(s.writes, []);
});

test('private launcher survives upgrades and preserves exact arguments, including in paths with quotes', linux, async t => {
  const s = await setup(t);
  await s.run(0);
  const bridge = path.join(path.dirname(s.value), 'bridge.py');
  assert.deepEqual(s.writes, [['cliExecutable', s.value, 1]]);
  for (const [file, mode] of [[bridge, 0o600], [path.dirname(bridge), 0o700], [s.value, 0o700]]) {
    assert.equal((await fs.stat(file)).mode & 0o777, mode);
  }
  const args = ['app-server', "a ' $HOME", '$(exit 1)'];
  const check = async cli => {
    const { stdout } = await execute(s.value, args, { cwd: s.dir, env: { CODEX_HANDOFF_CLI: './codex' } });
    assert.deepEqual(JSON.parse(stdout), [cli, bridge, ...args]);
  };
  await check(s.current.cli);
  await s.run(0);
  assert.equal(s.writes.length, 1);
  await fs.rm(s.source);
  await fs.rm(s.current.root, { recursive: true });
  await fs.writeFile(path.join(s.dir, 'codex'), '#!/bin/sh\nexit 0', { mode: 0o700 });
  await s.extension('30.1.1', 'untrusted');
  await assert.rejects(check(''), /找不到官方/);
  await s.extension('26.9.2');
  const newer = await s.extension('26.10.1');
  await check(newer.cli);
});

test('revert only touches the original managed setting after explicit confirmation', linux, async t => {
  for (const initial of [undefined, null]) {
    const s = await setup(t);
    s.value = initial;
    await s.run(0);
    const pathBefore = s.value;
    await s.run(1);
    assert.equal(s.value, pathBefore);
    await assert.rejects(s.run(1, () => { s.value = '/another/cli'; return '确认撤销'; }), /已变化/);
    assert.equal(s.value, '/another/cli');
    s.value = pathBefore;
    await s.run(1, 0);
    assert.equal(s.value, initial);
    assert.equal(s.writes.length, 2);
  }
});

test('invalid Python or a symlinked target cannot enable the launcher', linux, async t => {
  const s = await setup(t);
  s.python = './python3';
  await assert.rejects(s.run(0), /绝对路径/);
  s.python = '/bin/false';
  await assert.rejects(s.run(0), /Python/);
  s.python = 'python3';
  await fs.rm(s.current.cli);
  await fs.symlink('/bin/true', s.current.cli);
  await assert.rejects(s.run(0), /官方 Codex/);
  assert.deepEqual(s.writes, []);
});
