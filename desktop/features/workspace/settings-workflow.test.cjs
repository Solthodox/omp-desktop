'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { checkStartupEligibility } = require('../settings/startup-eligibility.cjs');
const { createSettingsHostAdapter } = require('../settings/settings-host.cjs');
const { checkSettingsCoverage, manifest } = require('../settings/settings-coverage.cjs');

const scope = {
  executable: '/usr/bin/omp', version: '19.4.7', cwd: '/tmp/project',
  profile: { mode: 'default' }, env: {},
  helper: async () => ({ status: 'ok', setupVersion: 3, currentSetupVersion: 3, setupWizardEnabled: true, requiredSteps: [], skipSetup: false, modelAvailable: null }),
};

test('startup eligibility uses installed setup version and truthy skip semantics without claiming model availability', async () => {
  const result = read => checkStartupEligibility({ ...scope, helper: async () => ({ status: 'ok', currentSetupVersion: 3, setupWizardEnabled: true, requiredSteps: [], modelAvailable: null, skipSetup: false, ...read }) });
  for (const setupVersion of [0, 1, 2]) assert.equal((await result({ setupVersion })).status, 'setup');
  assert.equal((await result({ setupVersion: 3 })).status, 'ready');
  assert.equal((await result({ setupVersion: 0, skipSetup: true })).status, 'ready');
  assert.equal((await result({ setupVersion: 0, setupWizardEnabled: false })).status, 'ready');
  assert.equal((await result({ setupVersion: 3 })).modelAvailable, null);
  assert.equal((await checkStartupEligibility({ ...scope, helper: async () => { throw new Error('private failure'); } })).status, 'unknown');
  assert.equal((await checkStartupEligibility({ ...scope, helper: null })).status, 'unknown');
});

test('pinned settings manifest is exhaustive and rejects drift in both installed inventories', () => {
  const ids = manifest.map(row => row.id);
  assert.equal(ids.length, 689);
  assert.equal(new Set(ids).size, 689);
  assert.equal(checkSettingsCoverage({ version: '19.4.7', orderedSettings: ids, registry: [...ids].reverse() }).ok, true);
  assert.equal(checkSettingsCoverage({ version: '19.4.6', orderedSettings: ids, registry: ids }).reason, 'unsupported-version');
  assert.equal(checkSettingsCoverage({ version: '19.4.8', orderedSettings: [...ids, 'future.setting'], registry: [...ids, 'future.setting'] }).ok, true);
  assert.equal(checkSettingsCoverage({ version: '20.0.0', orderedSettings: [...ids, 'future.setting'], registry: [...ids, 'future.setting'] }).ok, true);
  assert.equal(checkSettingsCoverage({ version: '19.4.7', orderedSettings: [...ids, 'new.setting'], registry: [...ids, 'new.setting'] }).reason, 'ordered-inventory-mismatch');
});

function snapshot(paths) {
  const rows = [];
  const visit = file => {
    const stat = fs.lstatSync(file);
    rows.push([file, stat.mode, stat.size, stat.mtimeMs]);
    if (stat.isDirectory()) for (const entry of fs.readdirSync(file)) visit(path.join(file, entry));
    else if (stat.isFile()) rows.push([file, require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
  };
  for (const file of paths) visit(file);
  return JSON.stringify(rows);
}

test('installed OMP cold reader covers both inventories and reads XDG, env, overlays and legacy config without target writes', { skip: !process.env.OMP_DESKTOP_TEST_CLI }, async () => {
  const executable = path.resolve(process.env.OMP_DESKTOP_TEST_CLI);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-settings-workflow-'));
  try {
    const home = path.join(root, 'home'), xdgConfig = path.join(root, 'xdg-config'), xdgData = path.join(root, 'xdg-data');
    const xdgState = path.join(root, 'xdg-state'), xdgCache = path.join(root, 'xdg-cache'), tmp = path.join(root, 'tmp');
    const project = path.join(root, 'project'), agentDir = path.join(home, '.omp', 'profiles', 'fixture', 'agent');
    const overlay = path.join(root, 'overlay.yml');
    for (const dir of [home, xdgConfig, xdgData, xdgState, xdgCache, tmp, project, agentDir, path.join(project, '.omp')]) fs.mkdirSync(dir, { recursive: true });
    const legacy = path.join(agentDir, 'config.yaml');
    fs.writeFileSync(legacy, `setupVersion: 3
startup:
  setupWizard: false
auth:
  broker:
    url: https://profile.example.invalid
`);
    const projectFile = path.join(project, '.omp', 'config.yml');
    fs.writeFileSync(projectFile, `startup:
  setupWizard: true
`);
    fs.writeFileSync(overlay, `startup:
  setupWizard: true
`);
    const env = { HOME: home, XDG_CONFIG_HOME: xdgConfig, XDG_DATA_HOME: xdgData, XDG_STATE_HOME: xdgState, XDG_CACHE_HOME: xdgCache, TMPDIR: tmp, PI_CONFIG_FILES: overlay, OMP_SKIP_SETUP: '0' };
    const childEnv = { ...env, PATH: process.env.PATH || '/usr/bin:/bin', OMP_OFFLINE: '1', OMP_SKIP_SETUP: '1' };
    const versionText = execFileSync(executable, ['--version'], { cwd: project, env: childEnv, timeout: 15000, encoding: 'utf8' });
    const version = versionText.trim().split('/').at(-1);
    assert.ok(require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(version));
    const protectedPaths = [home, xdgConfig, xdgData, xdgState, xdgCache, project, overlay, tmp];
    const before = snapshot(protectedPaths);
    const token = 'fixture-profile-generation';
    const adapter = createSettingsHostAdapter({
      resolveScope: async () => ({ token, executable, version, cwd: project, agentDir, configFiles: [], profile: { mode: 'named', name: 'fixture' }, profileArgs: ['--profile', 'fixture'], readEnv: env, home }),
    });
    const coverage = await adapter.coverage();
    assert.equal(coverage.status, 'ok', JSON.stringify(coverage).slice(0, 300));
    const checked = checkSettingsCoverage({ version: coverage.version, orderedSettings: coverage.orderedIds, registry: coverage.registryIds });
    assert.equal(checked.ok, true, JSON.stringify(checked));
    const rows = await adapter.listSettings({ query: 'startup.setupWizard' });
    assert.equal(rows.status, 'ok');
    assert.equal(rows.items.length, 1);
    assert.equal(rows.items[0].present, true);
    assert.equal(rows.items[0].value, true);
    const eligibility = await adapter.eligibility();
    assert.equal(eligibility.status, 'ready');
    assert.equal(eligibility.setupVersion, 3);
    assert.equal(eligibility.modelAvailable, null);
    assert.equal(snapshot(protectedPaths), before, 'cold read modified a target profile, project, overlay, XDG, or temporary root');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('role mutation token and setting mutations are bound to the current OMP scope', async () => {
  let generation = 0;
  const bridge = { request: async (name, message) => {
    assert.equal(name, 'settings');
    if (message.operation === 'roleChoices') return { status: 'ok', role: 'custom-reviewer', value: 'provider/old', storage: 'global', choices: [] };
    if (message.operation === 'setRole') {
      assert.equal(message.payload.expected.value, 'provider/old');
      generation++;
      return { status: 'saved' };
    }
    return { status: 'ok', items: [] };
  } };
  const service = createSettingsHostAdapter({
    bridge,
    resolveScope: async () => ({ token: `scope-${generation}`, executable: '/usr/bin/omp', version: '19.4.7', cwd: '/tmp/project', agentDir: '/tmp/agent', configFiles: [] }),
  });
  const choice = await service.roleChoices({ role: 'custom-reviewer' });
  assert.equal(choice.status, 'ok');
  assert.equal((await service.setRole({ role: 'custom-reviewer', token: choice.token, selection: { value: 'provider/new' } })).status, 'stale');
});
