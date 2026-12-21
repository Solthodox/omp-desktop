'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  capSeverityForProvenance,
  computeDedupKey,
  computeLeadDedupKey,
  writeScope,
  readScope,
  postLead,
  readFindings,
  buildSituationReport,
  withAuditLock,
} = require('./audit-schema.cjs');

async function makeTempRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-schema-'));
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
  return dir;
}

test('capSeverityForProvenance enforces hard provenance caps', () => {
  const hyp = capSeverityForProvenance('critical', 'hypothesis');
  assert.equal(hyp.effectiveSeverity, 'medium');
  assert.equal(hyp.severityCapped, true);

  const anch = capSeverityForProvenance('critical', 'source-anchored');
  assert.equal(anch.effectiveSeverity, 'high');
  assert.equal(anch.severityCapped, true);

  const proven = capSeverityForProvenance('critical', 'poc-proven');
  assert.equal(proven.effectiveSeverity, 'critical');
  assert.equal(proven.severityCapped, false);

  const ref = capSeverityForProvenance('high', 'refuted');
  assert.equal(ref.effectiveSeverity, 'info');
  assert.equal(ref.severityCapped, true);
});

test('postLead deduplicates by exact anchor, increments smoke, and adds .omp-audit/ to .git/info/exclude', async () => {
  const cwd = await makeTempRepo();
  try {
    const first = await postLead(cwd, {
      title: 'Missing access control on sweep()',
      file: 'src/Vault.sol',
      line: 47,
      vulnClass: 'Access Control',
      severity: 'critical',
      provenance: 'hypothesis',
      lane: 'access-control',
      note: 'Initial lead',
    });
    assert.equal(first.action, 'created');
    assert.equal(first.finding.smoke, 1);
    assert.equal(first.finding.effectiveSeverity, 'medium');
    assert.equal(first.finding.severityCapped, true);

    // Scanner bucket compatibility remains; manual leads deduplicate on the exact line.
    assert.equal(computeDedupKey('src/Vault.sol', 'access-control', 47), computeDedupKey('./src/Vault.sol', 'Access Control', 55));
    assert.equal(
      computeLeadDedupKey('src/Vault.sol', 'access-control', 47, undefined, 'x', 'y'),
      computeLeadDedupKey('./src/Vault.sol', 'Access Control', 47, undefined, 'other', 'text'),
    );
    assert.notEqual(
      computeLeadDedupKey('src/Vault.sol', 'access-control', 47, undefined, 'x', 'y'),
      computeLeadDedupKey('src/Vault.sol', 'access-control', 55, undefined, 'x', 'y'),
    );

    const second = await postLead(cwd, {
      title: 'Missing access control on sweep()',
      file: './src/Vault.sol',
      line: 47,
      vulnClass: 'access-control',
      severity: 'critical',
      provenance: 'poc-proven',
      internalEvidence: true,
      lane: 'poc-builder',
      note: 'Confirmed via fork test',
    });
    assert.equal(second.action, 'updated');
    assert.equal(second.total, 1);
    assert.equal(second.finding.smoke, 2);
    assert.equal(second.finding.provenance, 'poc-proven');
    assert.equal(second.finding.effectiveSeverity, 'critical');
    assert.equal(second.finding.severityCapped, false);
    assert.deepEqual(second.finding.lanes, ['access-control', 'poc-builder']);

    // Moving the exact line via the finding id invalidates PoC evidence and clears metadata
    const moved = await postLead(cwd, {
      id: first.finding.id,
      title: 'Missing access control on sweep()',
      file: 'src/Vault.sol',
      line: 55,
      vulnClass: 'access-control',
      severity: 'critical',
      provenance: 'poc-proven',
      internalEvidence: true,
      lane: 'poc-builder',
    });
    assert.equal(moved.action, 'updated');
    assert.equal(moved.finding.provenance, 'hypothesis');
    assert.equal(moved.finding.poc, null);
    assert.equal(moved.finding.effectiveSeverity, 'medium');

    // Verify .git/info/exclude was updated without creating .gitignore
    const exclude = await fs.readFile(path.join(cwd, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\.omp-audit\/$/m);
    await assert.rejects(() => fs.lstat(path.join(cwd, '.gitignore')));
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('writeScope rejects malformed scope payloads and generic leads cannot self-grant PoC provenance', async () => {
  const cwd = await makeTempRepo();
  try {
    await assert.rejects(() => writeScope(cwd, { programName: 'no include' }), /must declare an "include"/);
    await assert.rejects(() => writeScope(cwd, { include: ['/abs/path'] }), /project-relative/);
    await assert.rejects(() => writeScope(cwd, { include: ['src/'], exclude: 42 }), /"exclude"/);
    await assert.rejects(() => writeScope(cwd, { include: ['src/'], exclude: ['../escape'] }), /project-relative/);

    const lead = await postLead(cwd, {
      title: 'Claimed proof without PoC',
      file: 'src/Vault.sol',
      line: 10,
      vulnClass: 'reentrancy',
      severity: 'critical',
      provenance: 'poc-proven',
    });
    assert.equal(lead.finding.provenance, 'source-anchored');
    assert.equal(lead.finding.effectiveSeverity, 'high');

    const unclear = await postLead(cwd, {
      title: 'No location PoC claim',
      severity: 'critical',
      provenance: 'poc-proven',
    });
    assert.equal(unclear.finding.provenance, 'hypothesis');
    assert.equal(unclear.finding.effectiveSeverity, 'medium');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('postLead refuses to overwrite corrupt or schema-invalid findings.json and rejects symlinked .omp-audit', async () => {
  const cwd = await makeTempRepo();
  try {
    await fs.mkdir(path.join(cwd, '.omp-audit'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.omp-audit', 'findings.json'), '{broken json', 'utf8');
    await assert.rejects(() => postLead(cwd, { title: 'x', file: 'src/A.sol', line: 1, vulnClass: 'x' }), /unreadable or invalid/);
    assert.equal(await fs.readFile(path.join(cwd, '.omp-audit', 'findings.json'), 'utf8'), '{broken json');

    // Valid JSON without a findings array must also be preserved
    await fs.writeFile(path.join(cwd, '.omp-audit', 'findings.json'), JSON.stringify({ version: 1, findings: 'nope' }), 'utf8');
    await assert.rejects(() => postLead(cwd, { title: 'x', file: 'src/A.sol', line: 1, vulnClass: 'x' }), /unreadable or invalid/);
    assert.equal(await fs.readFile(path.join(cwd, '.omp-audit', 'findings.json'), 'utf8'), JSON.stringify({ version: 1, findings: 'nope' }));

    // Parsed rows must have a string id and valid provenance
    await fs.writeFile(path.join(cwd, '.omp-audit', 'findings.json'), JSON.stringify({ version: 1, findings: [{ id: 1, provenance: 'bogus' }] }), 'utf8');
    await assert.rejects(() => postLead(cwd, { title: 'x', file: 'src/A.sol', line: 1, vulnClass: 'x' }), /unreadable or invalid/);

    // Symlinked .omp-audit directory must be refused (no writes outside the canonical workspace root)
    const symRepo = await makeTempRepo();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-outside-'));
    try {
      await fs.symlink(outside, path.join(symRepo, '.omp-audit'), 'dir');
      await assert.rejects(() => writeScope(symRepo, { include: ['src/'] }), /symlinks are refused|outside the canonical workspace root/);
      await assert.rejects(() => postLead(symRepo, { title: 'x', file: 'src/A.sol', line: 1, vulnClass: 'x' }), /symlinks are refused|outside the canonical workspace root/);
      const outsideEntries = await fs.readdir(outside);
      assert.deepEqual(outsideEntries, []);
    } finally {
      await fs.rm(symRepo, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('anchor or source-hash changes invalidate evidence even on refuted findings', async () => {
  const cwd = await makeTempRepo();
  try {
    const ref = await postLead(cwd, {
      title: 'Refuted bug',
      file: 'src/Vault.sol',
      line: 10,
      vulnClass: 'reentrancy',
      provenance: 'refuted',
      refutationReason: 'No external call',
    });
    assert.equal(ref.finding.provenance, 'refuted');
    const moved = await postLead(cwd, {
      id: ref.finding.id,
      title: ref.finding.title,
      file: 'src/Vault.sol',
      line: 40,
      vulnClass: 'reentrancy',
      provenance: 'source-anchored',
    });
    assert.equal(moved.finding.provenance, 'hypothesis');
    assert.equal(moved.finding.refutationReason, null);

    const anchored = await postLead(cwd, {
      title: 'Anchored bug',
      file: 'src/Vault.sol',
      line: 20,
      vulnClass: 'access-control',
      severity: 'high',
      provenance: 'source-anchored',
      citeCheck: { file: 'src/Vault.sol', line: 20, fileSha256: 'aaaa', verified: true },
    });
    assert.equal(anchored.finding.provenance, 'source-anchored');
    const edited = await postLead(cwd, {
      id: anchored.finding.id,
      title: anchored.finding.title,
      file: 'src/Vault.sol',
      line: 20,
      vulnClass: 'access-control',
      severity: 'high',
      provenance: 'source-anchored',
      citeCheck: { file: 'src/Vault.sol', line: 20, fileSha256: 'bbbb', verified: true },
    });
    assert.equal(edited.finding.provenance, 'hypothesis');
    assert.equal(edited.finding.effectiveSeverity, 'medium');
    assert.equal(edited.finding.citeCheck, null);

    // A digest change on a refuted finding invalidates the stale refutation too
    const refCited = await postLead(cwd, {
      title: 'Refuted with digest',
      file: 'src/Vault.sol',
      line: 30,
      vulnClass: 'rounding',
      provenance: 'refuted',
      refutationReason: 'Checked old file',
      citeCheck: { file: 'src/Vault.sol', line: 30, fileSha256: 'cccc', verified: true },
    });
    assert.equal(refCited.finding.provenance, 'refuted');
    const refEdited = await postLead(cwd, {
      id: refCited.finding.id,
      title: refCited.finding.title,
      file: 'src/Vault.sol',
      line: 30,
      vulnClass: 'rounding',
      provenance: 'refuted',
      refutationReason: 'Checked old file',
      citeCheck: { file: 'src/Vault.sol', line: 30, fileSha256: 'dddd', verified: true },
    });
    assert.equal(refEdited.finding.provenance, 'hypothesis');
    assert.equal(refEdited.finding.refutationReason, null);
    assert.equal(refEdited.finding.citeCheck, null);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('readFindings rejects null rows, missing required fields, and symlinked findings.json', async () => {
  const cwd = await makeTempRepo();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-outfile-'));
  try {
    await fs.mkdir(path.join(cwd, '.omp-audit'), { recursive: true });
    await fs.writeFile(path.join(cwd, '.omp-audit', 'findings.json'), JSON.stringify({ version: 1, findings: [null] }), 'utf8');
    const nullRow = await readFindings(cwd);
    assert.ok(nullRow.error);

    await fs.writeFile(path.join(cwd, '.omp-audit', 'findings.json'), JSON.stringify({
      version: 1,
      findings: [{ id: 'F-1', provenance: 'hypothesis' }],
    }), 'utf8');
    const missingFields = await readFindings(cwd);
    assert.ok(missingFields.error);

    const outsideFile = path.join(outside, 'findings.json');
    await fs.writeFile(outsideFile, JSON.stringify({ version: 1, findings: [] }), 'utf8');
    await fs.rm(path.join(cwd, '.omp-audit', 'findings.json'), { force: true });
    await fs.symlink(outsideFile, path.join(cwd, '.omp-audit', 'findings.json'));
    const symlinked = await readFindings(cwd);
    assert.ok(symlinked.error);
    assert.match(symlinked.error, /non-regular or symlinked/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test('lock recovery reclaims dead-owner locks but never steals a live owner lock', async () => {
  const cwd = await makeTempRepo();
  try {
    const dir = path.join(cwd, '.omp-audit');
    await fs.mkdir(dir, { recursive: true });
    const lockFile = path.join(dir, '.lock');
    const old = new Date(Date.now() - 120_000);

    // Dead PID + stale mtime -> reclaimed and write succeeds
    await fs.writeFile(lockFile, JSON.stringify({ pid: 999999, token: 'dead-token', createdAt: 1 }), 'utf8');
    await fs.utimes(lockFile, old, old);
    const saved = await writeScope(cwd, { include: ['src/'] });
    assert.deepEqual(saved.include, ['src/']);
    await assert.rejects(() => fs.lstat(lockFile), /ENOENT/);

    // Live PID + stale mtime -> not stolen; caller times out quickly
    await fs.writeFile(lockFile, JSON.stringify({ pid: process.pid, token: 'live-token', createdAt: 1 }), 'utf8');
    await fs.utimes(lockFile, old, old);
    await assert.rejects(() => withAuditLock(cwd, async () => 'nope', { timeoutMs: 80 }), /Timed out acquiring/);
    const still = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    assert.equal(still.token, 'live-token');
    await fs.rm(lockFile, { force: true });
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('writeScope + readScope + buildSituationReport stay bounded <= 4000 chars', async () => {
  const cwd = await makeTempRepo();
  try {
    await writeScope(cwd, {
      programName: 'Test Vault Protocol',
      platform: 'immunefi',
      include: 'src/, contracts/',
      exclude: 'test/, lib/',
      forkBlock: 19500000,
      invariants: 'totalAssets >= totalSupply',
    });
    const { exists, scope } = await readScope(cwd);
    assert.equal(exists, true);
    assert.equal(scope.forkBlock, 19500000);
    assert.deepEqual(scope.include, ['src/', 'contracts/']);

    for (let i = 0; i < 30; i++) {
      await postLead(cwd, {
        title: `Finding ${i} ${'x'.repeat(80)}`,
        file: `src/Contract${i}.sol`,
        line: i * 20 + 1,
        vulnClass: `vuln-${i}`,
        severity: 'high',
        provenance: i % 5 === 0 ? 'refuted' : 'source-anchored',
        summary: 'Detailed summary '.repeat(20),
        refutationReason: i % 5 === 0 ? 'Protected by onlyOwner' : '',
      });
    }

    const { findings } = await readFindings(cwd);
    const report = buildSituationReport({ scope, findings });
    assert.ok(report.length <= 4000, `expected <= 4000 chars, got ${report.length}`);
    assert.match(report, /Test Vault Protocol/);
    assert.match(report, /Active Leads/);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});
