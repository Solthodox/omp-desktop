const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
test('control checks capability, mode conflicts, command injection and confirmed stop ordering', async () => {
  const { controlAutoresearch } = await import('./control.mjs');
  let mode = 'off', calls = [];
  const ctx = { isIdle: () => true, sessionManager: { getBranch: () => [{ type: 'custom', customType: 'autoresearch-control', data: { mode } }] } };
  const session = { abort: async () => calls.push('abort'), extensionRunner: {
    getCommand: () => ({ handler: async arg => { calls.push(arg); mode = arg === 'off' ? 'off' : 'on'; } }),
    createCommandContext: () => ctx, runScoped: fn => fn(),
  } };
  assert.equal((await controlAutoresearch({ ctx, session: {} }, 'state')).status, 'unavailable');
  assert.equal((await controlAutoresearch({ ctx, session }, 'start', 'clear --reset-tree')).status, 'refused');
  assert.equal((await controlAutoresearch({ ctx, session }, 'start', 'Optimize latency')).enabled, true);
  assert.equal((await controlAutoresearch({ ctx, session }, 'stop')).enabled, false);
  assert.deepEqual(calls, ['Optimize latency', 'off', 'abort']);
  await controlAutoresearch({ ctx, session }, 'stop');
  assert.deepEqual(calls, ['Optimize latency', 'off', 'abort']);
  ctx.sessionModes = { getState: () => ({ plan: { status: 'active' } }) };
  assert.equal((await controlAutoresearch({ ctx, session }, 'start', 'Optimize')).status, 'refused');
  ctx.isIdle = () => false;
  assert.equal((await controlAutoresearch({ ctx, session }, 'start', 'Optimize')).status, 'refused');
});
test('installed interactive OMP enables its native experiment branch and confirms disable', {
  skip: !process.env.OMP_DESKTOP_TEST_CLI, timeout: 45000,
}, async t => {
  const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
  const { createInteractiveOwner } = require('../chat/interactive/interactive-owner.cjs');
  const fixture = await createResumeFixture(process.env.OMP_DESKTOP_TEST_CLI);
  let owner;
  t.after(async () => { await owner?.close(); await fixture.close(); });
  const cwd = fixture.project('research-control');
  const { execFileSync } = require('node:child_process');
  const git = args => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'baseline']);
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  owner = createInteractiveOwner({ executable: process.env.OMP_DESKTOP_TEST_CLI,
    selection: { cwd, profile: fixture.profile, mode: 'tools' }, newSession: true,
    version: fixture.version, env: { ...fixture.env, OMP_SKIP_SETUP: '1', OMP_OFFLINE: '1' },
    validateIdentity: async scope => scope.cwd === cwd && scope.path.startsWith(fixture.root + path.sep),
    onTerminal: () => true, onEvent: () => {} });
  assert.equal((await owner.start()).status, 'ready');
  assert.equal((await owner.autoresearch('state')).status, 'ready');
  const started = await owner.autoresearch('start');
  assert.equal(started.enabled, true, JSON.stringify(started));
  assert.match(git(['branch', '--show-current']), /^autoresearch\//);
  assert.equal((await owner.autoresearch('stop')).enabled, false);
});

test('real OMP initializes, measures, keeps and discards iterations read by the journal', {
  skip: !process.env.OMP_DESKTOP_TEST_CLI, timeout: 90000,
}, async t => {
  const { execFileSync } = require('node:child_process');
  const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
  const { createInteractiveOwner } = require('../chat/interactive/interactive-owner.cjs');
  const { inspectAutoresearch } = require('./host.cjs');
  const { until } = require('../../test/helpers/electron-window.cjs');
  const fixture = await createResumeFixture(process.env.OMP_DESKTOP_TEST_CLI);
  let owner;
  t.after(async () => { await owner?.close(); await fixture.close(); });
  const cwd = fixture.project('research-iterations');
  const git = args => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(['init', '-q']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
  const harness = path.join(cwd, 'autoresearch.sh');
  fs.writeFileSync(harness, "count=$(cat count.txt)\ncount=$((count+1))\nprintf '%s' \"$count\" > count.txt\nprintf 'METRIC latency=%s\\n' \"$((8+count*2))\"\n");
  fs.writeFileSync(path.join(cwd, 'count.txt'), '0');
  git(['add', '.']); git(['commit', '-qm', 'benchmark']);
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const updates = [];
  owner = createInteractiveOwner({ executable: process.env.OMP_DESKTOP_TEST_CLI,
    selection: { cwd, profile: fixture.profile, mode: 'tools' }, newSession: true,
    version: fixture.version, env: { ...fixture.env, OMP_SKIP_SETUP: '1', OMP_OFFLINE: '1' },
    validateIdentity: async scope => scope.cwd === cwd && scope.path.startsWith(fixture.root + path.sep),
    onTerminal: () => true, onEvent: () => {}, onTurn: update => updates.push(update),
  });
  assert.equal((await owner.start()).status, 'ready');
  assert.equal((await owner.autoresearch('start')).enabled, true);
  assert.equal((await owner.send('fixture autoresearch sequence')).status, 'admitted');
  await until(() => updates.some(update => update.kind === 'message' && update.text.includes('AUTORESEARCH-SEQUENCE-COMPLETE')), 30000);
  await until(async () => (await owner.autoresearch('state')).idle, 20000);
  assert.equal((await owner.autoresearch('stop')).enabled, false);
  const result = await inspectAutoresearch({ cwd, executable: process.env.OMP_DESKTOP_TEST_CLI, version: fixture.version,
    profile: fixture.profile, env: fixture.env, helper: path.join(__dirname, 'read-bridge.mjs') });
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.deepEqual(result.runs.map(run => run.status), ['keep', 'discard']);
  assert.deepEqual(result.runs.map(run => run.metric), [10, 12]);
  assert.match(result.experiment.notes, /two fixture iterations/, JSON.stringify(fixture.server.toolReceipts));
  assert.equal(fs.readFileSync(path.join(cwd, 'count.txt'), 'utf8'), '1');
  assert.equal((await owner.autoresearch('start')).enabled, true);
  await until(async () => (await owner.autoresearch('state')).idle, 20000);
  fs.writeFileSync(harness, "sleep 30\nprintf 'METRIC latency=10\\n'\n");
  const beforeStop = updates.length;
  assert.equal((await owner.send('fixture research run')).status, 'admitted');
  await until(() => updates.slice(beforeStop).some(update => update.name === 'run_experiment' && update.state === 'running'), 20000);
  assert.equal((await owner.autoresearch('stop')).enabled, false);
  await until(async () => (await owner.autoresearch('state')).idle, 20000);
  assert.equal((await owner.autoresearch('state')).enabled, false);

});
