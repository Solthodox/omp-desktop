'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  capSeverityForProvenance,
  computeDedupKey,
  writeScope,
  readScope,
  postLead,
  readFindings,
  buildSituationReport,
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

test('postLead deduplicates within 15-line bucket, increments smoke, and adds .omp-audit/ to .git/info/exclude', async () => {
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

    // Same 15-line bucket (45..59) + same vulnClass -> deduplicated
    assert.equal(computeDedupKey('src/Vault.sol', 'access-control', 47), computeDedupKey('./src/Vault.sol', 'Access Control', 55));

    const second = await postLead(cwd, {
      title: 'Missing access control on sweep()',
      file: './src/Vault.sol',
      line: 55,
      vulnClass: 'access-control',
      severity: 'critical',
      provenance: 'poc-proven',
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

    // Verify .git/info/exclude was updated without creating .gitignore
    const exclude = await fs.readFile(path.join(cwd, '.git', 'info', 'exclude'), 'utf8');
    assert.match(exclude, /^\.omp-audit\/$/m);
    await assert.rejects(() => fs.lstat(path.join(cwd, '.gitignore')));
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
