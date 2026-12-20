'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { createSettingsHostAdapter } = require('./settings-host.cjs');

const executable = process.env.OMP_DESKTOP_TEST_CLI;

test('installed RPC settings bridge persists OMP setting/role API changes and refuses same-key races', { skip: !executable }, async () => {
  const binary = path.resolve(executable);
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const installed = version.trim().split('/').at(-1);
  assert.ok(require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(installed));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-live-settings-'));
  const home = path.join(root, 'home'), project = path.join(root, 'project');
  const agentDir = path.join(home, '.omp', 'profiles', 'fixture', 'agent');
  fs.mkdirSync(agentDir, { recursive: true }); fs.mkdirSync(project, { recursive: true });
  const models = require('../../test/helpers/model-fixture.cjs').writeModelFixture(root, 1, { vision: true });
  fs.copyFileSync(path.join(models, 'models.yml'), path.join(agentDir, 'models.yml'));
  const configPath = path.join(agentDir, 'config.yml');
  const sentinel = 'unrelatedSentinel: leave-this-exactly';
  fs.writeFileSync(configPath, `setupVersion: 3\nstartup:\n  setupWizard: false\nadvisor:\n  enabled: false\nmodelRoles:\n  default: localfixture/test-local\n  task: '@vision'\n${sentinel}\n`);
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, OMP_PROFILE: 'fixture', OMP_OFFLINE: '1', OMP_SKIP_SETUP: '1',
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_STATE_HOME: path.join(root, 'xdg-state'), XDG_CACHE_HOME: path.join(root, 'xdg-cache'), TMPDIR: path.join(root, 'tmp'),
  };
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) fs.mkdirSync(env[key], { recursive: true });

  const child = spawn(binary, [
    '--profile', 'fixture', '--mode', 'rpc', '--no-ui', '--offline', '--no-prewalk', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp',
    '--extension', path.join(__dirname, 'live-settings-bridge.mjs'),
  ], { cwd: project, env, shell: false, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  child.on('error', () => {});
  let rpcText = '', stderrText = '';
  child.stdout.on('data', chunk => { if (rpcText.length < 16384) rpcText += chunk.toString('utf8'); });
  child.stderr.on('data', chunk => { if (stderrText.length < 1024) stderrText += chunk.toString('utf8'); });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('OMP RPC writer did not become ready')), 20000);
    child.stdout.on('data', chunk => {
      if (chunk.toString('utf8').includes('"type":"ready"')) { clearTimeout(timer); resolve(); }
    });
    child.once('close', () => { clearTimeout(timer); reject(new Error('OMP RPC writer exited before ready')); });
  });
  const pending = new Map();
  let sequence = 0;
  const sideband = createInterface({ input: child.stdio[4], crlfDelay: Infinity });
  sideband.on('line', line => {
    let frame; try { frame = JSON.parse(line); } catch { return; }
    const settle = pending.get(frame.id); if (!settle) return;
    pending.delete(frame.id); settle.resolve(frame.result);
  });
  child.stdio[3].on('error', () => {}); child.stdio[4].on('error', () => {});
  const bridge = { request: (name, message) => {
    if (name !== 'settings') return Promise.resolve({ status: 'unavailable' });
    const id = `settings-${++sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('OMP settings sideband timed out')); }, 15000);
      pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); } });
      child.stdio[3].write(JSON.stringify({ id, ...message }) + '\n', error => { if (error) { clearTimeout(timer); pending.delete(id); reject(error); } });
    });
  } };
  const scope = { token: 'fixture-root-generation', executable: binary, version: installed, cwd: project, agentDir, configFiles: [], sessionId: undefined, profile: { mode: 'named', name: 'fixture' }, readEnv: env, home };
  const adapter = createSettingsHostAdapter({ resolveScope: async () => scope, bridge });
  const offlineAdapter = createSettingsHostAdapter({ resolveScope: async () => scope });
  try {
    const offlineRoles = await offlineAdapter.roleChoices();
    assert.equal(offlineRoles.status, 'ok', JSON.stringify(offlineRoles));
    assert.equal(offlineRoles.writable, false);
    assert.equal(offlineRoles.roleChoices.task.value, '@vision');
    assert.equal(offlineRoles.roleChoices.task.assignmentPresent, true);
    await ready;
    const get = async id => {
      const page = await adapter.listSettings({ query: id });
      assert.equal(page.status, 'ok', `${id}: ${page.status}`);
      const item = page.items.find(row => row.id === id); assert.ok(item, `missing ${id}`); return item;
    };
    const start = await get('startup.setupWizard');
    assert.equal(start.writable, true);
    const firstSave = await adapter.applySetting({ token: start.token, edit: { kind: 'set', value: true } });
    assert.equal(firstSave.status, 'saved', JSON.stringify(firstSave));
    const startAgain = await get('startup.setupWizard');
    assert.equal(startAgain.persistedValue, true);
    assert.equal((await adapter.applySetting({ token: startAgain.token, edit: { kind: 'unset' } })).status, 'saved');

    const advisor = await get('advisor.enabled');
    const enabled = await adapter.applySetting({ token: advisor.token, edit: { kind: 'set', value: true } });
    assert.equal(enabled.status, 'saved', JSON.stringify(enabled));
    const advisorOn = await get('advisor.enabled'); assert.equal(advisorOn.value, true);
    assert.equal((await adapter.applySetting({ token: advisorOn.token, edit: { kind: 'set', value: false } })).status, 'saved');

    for (const role of ['advisor', 'smol', 'vision', 'plan', 'task']) {
      const choice = await adapter.roleChoices({ role });
      assert.equal(choice.status, 'ok', `${role}: ${JSON.stringify(choice)}`);
      assert.ok(choice.choices.some(item => !item.value.startsWith('@')), `${role} has no eligible model candidates`);
      assert.ok(choice.choices.some(item => item.value.startsWith('@')), `${role} has no role aliases`);
    }
    for (const [role, selected] of [['plan', '@vision'], ['vision', '@task']]) {
      const choice = await adapter.roleChoices({ role });
      assert.equal(choice.status, 'ok');
      assert.ok(choice.choices.some(item => item.value === selected));
      assert.equal((await adapter.setRole({ role, token: choice.token, selection: { value: selected } })).status, 'saved');
      assert.equal((await adapter.roleChoices({ role })).value, selected);
    }

    const stale = await get('startup.setupWizard');
    const prior = fs.readFileSync(configPath, 'utf8');
    const lines = prior.split(String.fromCharCode(10)), kept = [];
    let skippingStartup = false;
    for (const line of lines) {
      if (line === 'startup:') { skippingStartup = true; continue; }
      if (skippingStartup && (line.startsWith(' ') || line.startsWith(String.fromCharCode(9)) || line === '')) continue;
      skippingStartup = false;
      kept.push(line);
    }
    fs.writeFileSync(configPath, ['startup:', '  setupWizard: true', ...kept].join(String.fromCharCode(10)));
    const conflict = await adapter.applySetting({ token: stale.token, edit: { kind: 'set', value: true } });
    assert.equal(conflict.status, 'conflict', JSON.stringify(conflict));
    const persisted = fs.readFileSync(configPath, 'utf8');
    assert.match(persisted, /unrelatedSentinel: leave-this-exactly/);
    assert.match(persisted, /modelRoles:/);
    assert.equal((await adapter.roleChoices({ role: 'plan' })).value, '@vision');
  } finally {
    sideband.close();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const ended = await Promise.race([closed, new Promise(resolve => setTimeout(() => resolve(null), 3000))]);
    if (!ended && child.exitCode === null) child.kill('SIGKILL');
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
    void rpcText; void stderrText;
  }
});
