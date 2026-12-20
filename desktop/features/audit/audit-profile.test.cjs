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
    for (const f of ['index.js', 'package.json', 'audit-schema.cjs', 'solidity-verify.cjs', 'web3-tools.cjs', 'bounty-report.cjs']) {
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

test('installed omp CLI auto-discovers all 6 audit_* tools in a disposable security profile', async t => {
  const { spawn, spawnSync } = require('node:child_process');
  const probe = spawnSync('omp', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    t.skip('omp CLI not available in PATH');
    return;
  }

  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-live-disc-'));
  try {
    const setup = await setupSecurityProfile({ env: { HOME: home } });
    assert.equal(setup.ok, true);

    const runEnv = { ...process.env, HOME: home, OPENAI_API_KEY: 'sk-test-discovery-only' };
    delete runEnv.PI_CONFIG_DIR;

    const stdout = await new Promise((resolve, reject) => {
      const child = spawn('omp', ['--profile', 'security', '--mode', 'rpc', '--no-session'], {
        cwd: os.tmpdir(),
        env: runEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let sent = false;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`Timed out waiting for omp get_state response. stderr=${err}`));
      }, 15000);

      child.stdout.on('data', chunk => {
        out += chunk.toString('utf8');
        if (!sent && out.includes('"type":"ready"')) {
          sent = true;
          child.stdin.write('{"type":"get_state"}\n');
        }
        const lines = out.split('\n');
        // Check only complete (newline-terminated) lines so large JSON responses aren't truncated mid-chunk
        for (let i = 0; i < lines.length - 1; i++) {
          if (lines[i].includes('"command":"get_state"')) {
            clearTimeout(timer);
            child.stdin.end();
            child.kill('SIGTERM');
            resolve(lines[i]);
            return;
          }
        }
      });
      child.stderr.on('data', chunk => { err += chunk.toString('utf8'); });
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', () => { clearTimeout(timer); resolve(out); });
    });

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.success, true);
    const dumpNames = new Set((parsed.data?.dumpTools || []).map(tool => tool.name));
    const systemPrompt = typeof parsed.data?.systemPrompt === 'string'
      ? parsed.data.systemPrompt
      : JSON.stringify(parsed.data?.systemPrompt || '');

    for (const toolName of [
      'audit_post_lead',
      'audit_situation_report',
      'audit_cite_check',
      'audit_run_slither',
      'audit_run_poc',
      'audit_export_report',
    ]) {
      const registered = dumpNames.has(toolName) || systemPrompt.includes(`\`${toolName}\` —`);
      assert.ok(registered, `expected omp auto-discovery to register ${toolName}`);
    }
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
