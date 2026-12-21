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

// Installed profile modules and the source checkout must share the same test DB,
// including child runtimes, without ever using the developer's real data directory.
let storeDir, previousStore;
test.before(async () => {
  previousStore = process.env.OMP_AUDIT_STORE_DIR;
  storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-managed-profile-store-'));
  process.env.OMP_AUDIT_STORE_DIR = storeDir;
});
test.after(async () => {
  if (previousStore === undefined) delete process.env.OMP_AUDIT_STORE_DIR;
  else process.env.OMP_AUDIT_STORE_DIR = previousStore;
  await fs.rm(storeDir, { recursive: true, force: true });
});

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
    for (const f of ['index.js', 'package.json', 'audit-schema.cjs', 'audit-recon.cjs', 'audit-store.cjs', 'audit-static.cjs', 'audit-hunt.cjs', 'static-adapters/aderyn.cjs', 'static-adapters/slither.cjs', 'static-adapters/normalize.cjs', 'audit-playbooks.js', 'audit-validation.cjs', 'solidity-verify.cjs', 'web3-tools.cjs', 'bounty-report.cjs']) {
      const stat = await fs.lstat(path.join(paths.extensionDir, f));
      assert.equal(stat.isFile(), true);
    }
    const skillContent = await fs.readFile(paths.skillFile, 'utf8');
    assert.match(skillContent, /omp-desktop-managed: web3-audit/);

    // Old managed profiles are eligible for upgrade, not silently considered current.
    const entry = await fs.readFile(paths.extensionEntry, 'utf8');
    await fs.writeFile(paths.extensionEntry, entry.replace('web3-audit v6','web3-audit v4'));
    assert.equal((await getSecurityProfileStatus({env})).status, 'needs-setup');
    assert.equal((await setupSecurityProfile({env})).security.installed, true);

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
      'audit_hunt_lane_begin',
      'audit_hunt_lane_report',
      'audit_hunt_status',
      'audit_post_lead',
      'audit_recon_get',
      'audit_recon_save',
      'audit_recon_status',
      'audit_run_poc',
      'audit_run_slither',
      'audit_run_static',
      'audit_situation_report',
      'audit_validation_begin',
      'audit_validation_queue',
      'audit_validation_verdict',
    ]);

    assert.equal(registered.has('audit_approve_scope'), false);
    const unified = registered.get('audit_run_static');
    assert.deepEqual(unified.parameters.required, ['expectedScopeRevision','expectedSourceRevision']);
    assert.deepEqual(unified.parameters.properties.engines.items.enum, ['slither','aderyn']);
    assert.equal(unified.parameters.additionalProperties, false);
    await assert.rejects(() => unified.execute('missing-rev', { cwd: repo }), /expectedScopeRevision/);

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

test('installed security profile extension executes recon snapshot, citation-gated leads, and slither receipts end-to-end', async () => {
  const { pathToFileURL } = require('node:url');
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-ext-recon-home-'));
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-ext-recon-repo-'));
  const env = { HOME: home };
  try {
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.mkdir(path.join(repo, '.git', 'info'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'Vault.sol'),
      [
        'pragma solidity ^0.8.20;',
        'contract Vault {',
        '  // comment-only line with no code',
        '  function sweep(address to) external {',
        '    payable(to).transfer(address(this).balance);',
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const setup = await setupSecurityProfile({ env });
    assert.equal(setup.ok, true);
    const paths = securityProfilePaths(env);
    const mod = await import(pathToFileURL(paths.extensionEntry).href);
    const tools = new Map();
    mod.default({ registerTool: def => tools.set(def.name, def) });

    // Missing scope: audit_run_slither refuses and records skipped receipt; recon is blocked.
    await assert.rejects(() => tools.get('audit_run_slither').execute('s1', { cwd: repo }), /scope/i);
    const skippedStatus = await tools.get('audit_recon_status').execute('s2', { cwd: repo });
    assert.equal(skippedStatus.details.state, 'blocked');
    assert.equal(skippedStatus.details.scopeStatus, 'missing');
    assert.equal(skippedStatus.details.slitherReceipt.status, 'skipped');

    // An externally authored valid proposal is not authority, even for model-supplied flags.
    await fs.writeFile(path.join(repo, '.omp-audit', 'scope.json'), JSON.stringify({ include: ['src/'], exclude: [] }));
    const proposal = (await tools.get('audit_recon_status').execute('proposal', { cwd: repo })).details;
    assert.equal(proposal.scopeStatus, 'proposal');
    const refused = (await tools.get('audit_run_static').execute('blocked', {
      cwd: repo, engines: ['aderyn'], expectedScopeRevision: proposal.scopeRevision,
      expectedSourceRevision: proposal.sourceRevision, requestId: 'blocked-proposal', approved: true,
    })).details;
    assert.equal(refused.status, 'skipped');
    assert.equal((await tools.get('audit_recon_status').execute('after', {cwd: repo})).details.scopeStatus, 'proposal');

    // Confirm scope through core save scope
    const { writeScope } = require('./audit-schema.cjs');
    await writeScope(repo, { include: ['src/'], exclude: ['test/'] });

    // Without a human-imported artifact, Aderyn must not execute or claim coverage.
    const readyScope = (await tools.get('audit_recon_status').execute('approved', {cwd: repo})).details;
    const skippedRequest = {cwd: repo, engines: ['aderyn'], requestId: 'fixture-retired',
      expectedSourceRevision: readyScope.sourceRevision, expectedScopeRevision: readyScope.scopeRevision};
    const skippedAderyn = (await tools.get('audit_run_static').execute('no-artifact', skippedRequest)).details;
    assert.equal(skippedAderyn.status, 'skipped');
    assert.equal(skippedAderyn.engines[0].engine, 'aderyn');
    assert.equal(skippedAderyn.engines[0].checkedFiles, null);
    assert.equal((await tools.get('audit_run_static').execute('retry', skippedRequest)).details.runId, skippedAderyn.runId);

    // Citation-gated provenance: citing a comment-only line caps to hypothesis
    const badCite = await tools.get('audit_post_lead').execute('p1', {
      title: 'Comment-only citation',
      file: 'src/Vault.sol',
      line: 3,
      vulnClass: 'comment-only-citation',
      severity: 'high',
      provenance: 'source-anchored',
      cwd: repo,
    });
    assert.equal(badCite.details.finding.provenance, 'hypothesis');
    const badId = badCite.details.finding.id;

    // Valid source-anchored lead
    const goodLead = await tools.get('audit_post_lead').execute('p2', {
      title: 'Unprotected sweep',
      file: 'src/Vault.sol',
      line: 5,
      vulnClass: 'access-control',
      severity: 'high',
      provenance: 'source-anchored',
      cwd: repo,
    });
    assert.equal(goodLead.details.finding.provenance, 'source-anchored');
    const goodId = goodLead.details.finding.id;

    // Cite-check against a mismatched location must NOT update the stored finding
    const mismatch = await tools.get('audit_cite_check').execute('c1', {
      findingId: goodId,
      file: 'src/Vault.sol',
      line: 2,
      cwd: repo,
    });
    assert.equal(mismatch.details.locationMismatch, true);
    assert.equal(mismatch.details.findingNotUpdated, true);

    // Recon draft + publish + status + handoff
    const snapshotBody = {
      summary: 'Single-vault protocol.',
      components: [{ name: 'Vault', file: 'src/Vault.sol', summary: 'Holds ETH and sweeps to `to`.' }],
      actors: [{ name: 'sweeper', role: 'any caller', privileges: ['sweep'], trustLevel: 'untrusted' }],
      trustBoundaries: [{ from: 'caller', to: 'Vault', assumption: 'anyone can sweep funds' }],
      entryPoints: [{ contract: 'Vault', fn: 'sweep', visibility: 'external', file: 'src/Vault.sol', line: 4, modifiers: [] }],
      invariants: [{ category: 'enforced-guard', description: 'Only owner should be able to sweep.' }],
      coverage: { hasTests: false, notes: 'No tests present' },
      unknowns: [{ question: 'Is sweep intended to be permissionless?', area: 'access-control', blocking: true }],
    };

    const draft = await tools.get('audit_recon_save').execute('r1', { ...snapshotBody, publish: false, cwd: repo });
    assert.equal(draft.details.ok, true);
    assert.equal(draft.details.state, 'draft');

    const prePublish = await tools.get('audit_recon_status').execute('r1b', { cwd: repo });
    const published = await tools.get('audit_recon_save').execute('r2', {
      ...snapshotBody,
      publish: true,
      expectedScopeRevision: prePublish.details.scopeRevision,
      expectedSourceRevision: prePublish.details.sourceRevision,
      cwd: repo,
    });
    assert.equal(published.details.ok, true);
    assert.equal(published.details.state, 'ready');

    const status = await tools.get('audit_recon_status').execute('r3', { cwd: repo });
    assert.equal(status.details.state, 'ready');
    assert.equal(status.details.scopeStatus, 'confirmed');

    const handoff = await tools.get('audit_recon_get').execute('r4', { section: 'handoff', lane: 'access-control', cwd: repo });
    assert.equal(handoff.details.ok, true);
    assert.equal(handoff.details.readOnly, true);
    assert.equal(handoff.details.lane, 'access-control');
    assert.equal(handoff.details.components.length, 1);

    const sitrep = await tools.get('audit_situation_report').execute('r5', { cwd: repo });
    assert.ok(sitrep.content[0].text.length <= 4000);
    assert.match(sitrep.content[0].text, /Aderyn/i);
    assert.match(sitrep.content[0].text, /Recon: READY/);
    // Initial Slither skip was for the previous missing scope, not current coverage.
    assert.match(sitrep.content[0].text, /Static slither: no current receipt/i);
    assert.match(sitrep.content[0].text, /Latest static attempt: aderyn=skipped/i);
    assert.ok(sitrep.content[0].text.includes(skippedAderyn.runId));

    // Confirm badId remains hypothesis and goodId remains anchored
    const { readFindings } = require('./audit-schema.cjs');
    const { findings } = await readFindings(repo);
    assert.equal(findings.find(f => f.id === badId).provenance, 'hypothesis');
    assert.equal(findings.find(f => f.id === goodId).provenance, 'source-anchored');
  } finally {
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('legacy OMP Slither tool throws when the coordinator discards stale or superseded results', async t => {
  const { pathToFileURL } = require('node:url');
  const { writeScope, readFindings } = require('./audit-schema.cjs');
  const { getStaticView } = require('./audit-static.cjs');
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-slither-contract-'));
  t.after(() => fs.rm(fixture, { recursive: true, force: true }));
  const env = { HOME: path.join(fixture, 'home') };
  const cwd = path.join(fixture, 'workspace');
  await fs.mkdir(path.join(cwd, 'src'), { recursive: true });
  const file = path.join(cwd, 'src', 'Fixture.sol');
  await fs.writeFile(file, 'contract Fixture {}\n');
  await writeScope(cwd, { include: ['src/'] });
  assert.ok((await setupSecurityProfile({ env })).ok);

  const { extensionEntry, extensionDir } = securityProfilePaths(env);
  const adapter = require(path.join(extensionDir, 'static-adapters', 'slither.cjs'));
  const { default: register } = await import(pathToFileURL(extensionEntry).href);
  const tools = new Map();
  register({ registerTool: tool => tools.set(tool.name, tool) });
  const slither = tools.get('audit_run_slither');
  const successfulOutcome = { status: 'success', observations: [], checkedFiles: null, coverage: 'unknown' };

  // Mock the analyzer only; use the actual installed tool and coordinator.
  t.mock.method(adapter, 'run', async () => {
    await fs.appendFile(file, '// changed during scan\n');
    return successfulOutcome;
  });
  await assert.rejects(slither.execute('stale', { cwd }), { message: 'Approved inputs changed before commit.' });
  let view = await getStaticView(cwd);
  assert.equal(view.attempt.status, 'stale');
  assert.equal(view.latest, null);

  let started;
  let release;
  const running = new Promise(resolve => { started = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  adapter.run.mock.mockImplementationOnce(async () => {
    started();
    await wait;
    return successfulOutcome;
  });
  const older = assert.rejects(slither.execute('older', { cwd }), { message: 'A newer batch was reserved.' });
  try {
    // Surface an unexpected early tool failure instead of waiting forever.
    await Promise.race([running, older.then(() => { throw new Error('Older run exited before the analyzer started.'); })]);
    adapter.run.mock.mockImplementation(async () => ({ ...successfulOutcome, status: 'partial' }));
    const newer = await slither.execute('newer', { cwd });
    assert.equal(newer.details.ok, true);
    assert.equal(newer.details.status, 'partial');
  } finally {
    release();
    await older;
  }

  view = await getStaticView(cwd);
  assert.equal(view.attempt.status, 'partial');
  assert.ok(view.batches.some(b => b.status === 'superseded'));
  assert.equal(view.observations.length, 0);
  assert.deepEqual((await readFindings(cwd)).findings, []);
});

test('Node and the Bun OMP host share the same committed workspace and approval', async t => {
  const { spawnSync } = require('node:child_process');
  const { pathToFileURL } = require('node:url');
  const probe = spawnSync('bun', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error?.code === 'ENOENT') return t.skip('optional Bun host unavailable; Node integration tested separately');
  assert.equal(probe.status, 0, probe.stderr);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-two-hosts-'));
  try {
    const home = path.join(root, 'home');
    const repo = path.join(root, 'repo');
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(path.join(repo,'src','A.sol'), 'contract A {}\n');
    const env = { HOME: home, OMP_AUDIT_STORE_DIR: storeDir };
    const setup = await setupSecurityProfile({ env });
    assert.ok(setup.ok);
    const entry = securityProfilePaths(env).extensionEntry;
    const { readFindings, writeScope } = require('./audit-schema.cjs');
    await writeScope(repo, {include:['src/'], exclude:[]});
    const script = [
      'const profile = await import(process.argv[1]);',
      'const tools = new Map(); profile.default({registerTool: t => tools.set(t.name, t)});',
      'const cwd = process.argv[2];',
      'const status = await tools.get("audit_recon_status").execute("status", {cwd});',
      'const posted = await tools.get("audit_post_lead").execute("local", {cwd, title:"Runtime fixture", severity:"info"});',
      'process.stdout.write(JSON.stringify({status:status.details.scopeStatus, id:posted.details.finding.id, count:tools.size}));',
    ].join('\n');
    const res = spawnSync('bun', ['-e',script,pathToFileURL(entry).href,repo], {
      env: {PATH: process.env.PATH, ...env}, encoding:'utf8',timeout:20000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(res.stdout.trim(), 'Bun produced no confirmation: ' + res.stderr);
    const result = JSON.parse(res.stdout);
    assert.equal(result.status, 'confirmed');
    assert.equal(result.count, 16);
    assert.ok((await readFindings(repo)).findings.some(f => f.id === result.id && f.title === 'Runtime fixture'));
  } finally { await fs.rm(root, {recursive:true,force:true}); }
});

test('installed omp CLI auto-discovers all 16 audit_* tools in a disposable security profile', async t => {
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
      'audit_hunt_status',
      'audit_hunt_lane_begin',
      'audit_hunt_lane_report',
      'audit_situation_report',
      'audit_recon_status',
      'audit_recon_get',
      'audit_recon_save',
      'audit_cite_check',
      'audit_validation_queue',
      'audit_validation_begin',
      'audit_validation_verdict',
      'audit_run_slither',
      'audit_run_static',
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
