'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  listOmpProfiles,
  getSecurityProfileStatus,
  setupSecurityProfile,
  removeSecurityPlugin,
  securityProfilePaths,
} = require('./audit-profile.cjs');

test('security profile setup installs managed extension & skill strictly in security profile and filters fixture profiles', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-profile-'));
  const env = { HOME: home };
  try {
    // Create one real profile and one fixture profile
    await fs.mkdir(path.join(home, '.omp', 'profiles', 'qa', 'agent'), { recursive: true });
    await fs.mkdir(path.join(home, '.omp', 'profiles', 'pngfixture-123', 'agent'), { recursive: true });

    const before = await listOmpProfiles({ env });
    assert.deepEqual(before.profiles.map(p => p.name), ['qa']);
    assert.equal(before.security.status, 'needs-setup');
    assert.equal(before.security.installed, false);

    const setup = await setupSecurityProfile({ env });
    assert.equal(setup.ok, true);
    assert.equal(setup.security.installed, true);
    assert.equal(setup.security.status, 'ready');
    assert.equal(setup.security.hasAgentDb, false);

    // Verify self-contained extension files exist in security profile only
    const paths = securityProfilePaths(env);
    for (const f of ['index.mjs', 'audit-schema.cjs', 'solidity-verify.cjs', 'web3-tools.cjs', 'bounty-report.cjs']) {
      const stat = await fs.lstat(path.join(paths.extensionDir, f));
      assert.equal(stat.isFile(), true);
    }
    const skillContent = await fs.readFile(paths.skillFile, 'utf8');
    assert.match(skillContent, /omp-desktop-managed: web3-audit/);

    // Verify qa profile was untouched
    await assert.rejects(() => fs.lstat(path.join(home, '.omp', 'profiles', 'qa', 'agent', 'extensions')));

    // Clean removal works for managed files
    const removed = await removeSecurityPlugin({ env });
    assert.equal(removed.ok, true);
    assert.equal(removed.security.installed, false);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('setupSecurityProfile refuses to overwrite unmanaged user-authored files', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-conflict-'));
  const env = { HOME: home };
  try {
    const paths = securityProfilePaths(env);
    await fs.mkdir(paths.extensionDir, { recursive: true });
    await fs.writeFile(paths.extensionEntry, '// user custom extension\nexport default function() {}\n', 'utf8');

    const status = await getSecurityProfileStatus({ env });
    assert.equal(status.status, 'conflict');
    assert.equal(status.conflict, true);

    const setup = await setupSecurityProfile({ env });
    assert.equal(setup.ok, false);
    assert.equal(setup.status, 'conflict');

    const removed = await removeSecurityPlugin({ env });
    assert.equal(removed.ok, false);
    assert.equal(removed.status, 'conflict');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test('installed security profile extension loads via ESM and executes native audit_* tools end-to-end', async () => {
  const { pathToFileURL } = require('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-ext-home-'));
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-ext-repo-'));
  const env = { HOME: home };
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'Vault.sol'),
      'pragma solidity ^0.8.20;\ncontract Vault {\n  function sweep(address to) external {\n    payable(to).transfer(address(this).balance);\n  }\n}\n',
      'utf8',
    );
    const setup = await setupSecurityProfile({ env });
    assert.equal(setup.ok, true);

    const paths = securityProfilePaths(env);
    const mod = await import(pathToFileURL(paths.extensionEntry).href);
    const registered = new Map();
    mod.default({ registerTool: def => registered.set(def.name, def) });

    assert.deepEqual([...registered.keys()].sort(), [
      'audit_cite_check',
      'audit_export_report',
      'audit_post_lead',
      'audit_run_poc',
      'audit_run_slither',
      'audit_situation_report',
    ]);

    const posted = await registered.get('audit_post_lead').execute('t1', {
      title: 'Unprotected sweep()',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'access-control',
      severity: 'critical',
      cwd: repo,
    });
    const findingId = posted.details.finding.id;
    assert.equal(posted.details.finding.enclosing.functionName, 'sweep');
    assert.equal(posted.details.finding.effectiveSeverity, 'high');

    const sitrep = await registered.get('audit_situation_report').execute('t2', { cwd: repo });
    assert.match(sitrep.content[0].text, /Unprotected sweep\(\)/);

    const exported = await registered.get('audit_export_report').execute('t3', {
      findingId,
      format: 'immunefi',
      cwd: repo,
    });
    assert.match(exported.details.relPath, /^\.omp-audit\/reports\/F-/);
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});
