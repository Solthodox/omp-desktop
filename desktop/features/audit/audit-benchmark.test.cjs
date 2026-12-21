'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  loadCase,
  listCases,
  scaffoldCase,
  scoreFindings,
  compareReports,
} = require('./audit-benchmark.cjs');

let tempRoot;
test.before(async () => {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-benchmark-test-'));
});
test.after(async () => {
  await fs.rm(tempRoot, { recursive: true, force: true });
});

const VAULT_CASE = {
  id: 'temp-vault',
  kind: 'vulnerable',
  scopeInclude: ['src/'],
  scopeExclude: ['test/'],
  truth: [
    {
      id: 'TRUTH-VAULT',
      severity: 'high',
      file: 'src/Vault.sol',
      lineStart: 20,
      lineEnd: 40,
      keywords: ['rounding'],
    },
  ],
};

const CLEAN_CASE = {
  id: 'temp-clean',
  kind: 'clean',
  scopeInclude: ['src/'],
  scopeExclude: ['test/'],
  truth: [],
};

async function writeCase(name, manifest) {
  const dir = path.join(tempRoot, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'case.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return dir;
}

function makeFinding(id, overrides = {}) {
  return {
    id,
    source: 'lane',
    provenance: 'source-anchored',
    title: 'Vault rounding overpayment',
    summary: 'convertToAssets rounding overpays redeem path',
    impact: 'Redeem transfers too many assets',
    vulnClass: 'rounding',
    file: 'src/Vault.sol',
    line: 22,
    claimedSeverity: 'high',
    effectiveSeverity: 'high',
    smoke: 2,
    enclosing: { functionName: 'redeem' },
    validation: null,
    ...overrides,
  };
}

test('raw scoring counts duplicates, false positives, and excludes refuted/scanner rows', async () => {
  const caseDir = await writeCase('raw-case', VAULT_CASE);
  const caseData = await loadCase(caseDir);
  assert.equal(caseData.id, 'temp-vault');

  const findings = [
    makeFinding('A-1', { line: 22 }),
    makeFinding('A-2', {
      line: 28,
      title: 'Vault rounding overpayment duplicate',
      summary: 'convertToAssets rounding overpays redeem path duplicate',
    }),
    makeFinding('A-3', {
      line: 5,
      file: 'src/Oracle.sol',
      title: 'Oracle stale price',
      summary: 'Manipulated oracle price enables liquidation',
      impact: 'Borrowers liquidated unfairly',
      vulnClass: 'oracle-manipulation',
    }),
    makeFinding('A-4', { line: 24, provenance: 'refuted' }),
    makeFinding('A-5', { line: 25, source: 'scanner' }),
  ];

  const scored = scoreFindings(findings, caseData);
  assert.equal(scored.validation, null);
  assert.equal(scored.raw.truthTotal, 1);
  assert.deepEqual(scored.raw.detectedTruthIds, ['TRUTH-VAULT']);
  assert.equal(scored.raw.truePositives, 2);
  assert.equal(scored.raw.falsePositives, 1);
  assert.equal(scored.raw.activeFindings, 3);
  assert.equal(scored.raw.duplicateObservations, 1);
  assert.equal(scored.raw.recall, 1);
  assert.equal(scored.raw.precision, 2 / 3);
  assert.equal(scored.raw.f1, 0.8);
  assert.equal(scored.raw.severityWeightedCoverage, 1);
  assert.equal(scored.raw.cleanPass, false);

  const scoped = scoreFindings(findings, caseData, { huntRunId: 'H-deadbeef' });
  assert.equal(scoped.raw.activeFindings, 0);
  assert.equal(scoped.raw.cleanPass, true);
});

test('raw scoring respects huntRunId lane contributions', async () => {
  const caseDir = await writeCase('run-case', VAULT_CASE);
  const caseData = await loadCase(caseDir);
  const findings = [
    makeFinding('R-1', { line: 22, laneContributions: [{ huntRunId: 'H-aaaaaaaa', laneId: 'L-1' }] }),
    makeFinding('R-2', { line: 23, laneContributions: [{ huntRunId: 'H-bbbbbbbb', laneId: 'L-1' }] }),
  ];
  const scored = scoreFindings(findings, caseData, { huntRunId: 'H-aaaaaaaa' });
  assert.equal(scored.raw.activeFindings, 1);
  assert.equal(scored.raw.truePositives, 1);
  assert.equal(scored.raw.falsePositives, 0);
});

test('clean case scores recall null and precision 1', async () => {
  const caseDir = await writeCase('clean-case', CLEAN_CASE);
  const caseData = await loadCase(caseDir);
  const scored = scoreFindings([], caseData);
  assert.equal(scored.raw.truthTotal, 0);
  assert.deepEqual(scored.raw.detectedTruthIds, []);
  assert.equal(scored.raw.recall, null);
  assert.equal(scored.raw.precision, 1);
  assert.equal(scored.raw.f1, null);
  assert.equal(scored.raw.severityWeightedCoverage, null);
  assert.equal(scored.raw.truePositives, 0);
  assert.equal(scored.raw.falsePositives, 0);
  assert.equal(scored.raw.duplicateObservations, 0);
  assert.equal(scored.raw.cleanPass, true);
});

test('validation scoring counts supported and refuted clusters', async () => {
  const { clusterFindings } = require('./audit-validation.cjs');
  const caseDir = await writeCase('validation-case', VAULT_CASE);
  const caseData = await loadCase(caseDir);

  const rows = [
    makeFinding('B-1', { line: 22 }),
    makeFinding('B-2', {
      line: 28,
      title: 'Vault rounding overpayment duplicate',
      summary: 'convertToAssets rounding overpays redeem path duplicate',
    }),
    makeFinding('B-3', {
      provenance: 'refuted',
      line: 5,
      file: 'src/Oracle.sol',
      title: 'Oracle stale price',
      summary: 'Manipulated oracle price enables liquidation',
      impact: 'Borrowers liquidated unfairly',
      vulnClass: 'oracle-manipulation',
      enclosing: { functionName: 'readPrice' },
      smoke: 0,
      effectiveSeverity: 'info',
    }),
  ];

  const initialClusters = clusterFindings(rows);
  assert.equal(initialClusters.length, 2);
  const supportedCluster = initialClusters.find(cluster => cluster.findingIds.includes('B-1'));
  const refutedCluster = initialClusters.find(cluster => cluster.findingIds.includes('B-3'));
  assert.ok(supportedCluster && refutedCluster);

  const now = new Date().toISOString();
  const validatedRows = rows.map(row => {
    if (row.id === 'B-1' || row.id === 'B-2') {
      return {
        ...row,
        validation: {
          clusterId: supportedCluster.clusterId,
          verdict: 'supported',
          reason: 'Citation matches the asymmetric virtual offset.',
          evidence: 'src/Vault.sol:20-41',
          validatorId: 'test-validator',
          at: now,
        },
      };
    }
    return {
      ...row,
      validation: {
        clusterId: refutedCluster.clusterId,
        verdict: 'refuted',
        reason: 'Stale oracle is out of scope and cannot be manipulated.',
        evidence: 'src/Oracle.sol:5',
        validatorId: 'test-validator',
        at: now,
      },
    };
  });

  const scored = scoreFindings(validatedRows, caseData);
  assert.ok(scored.validation);
  assert.equal(scored.validation.candidateClusters, 2);
  assert.equal(scored.validation.supportedClusters, 1);
  assert.equal(scored.validation.refutedClusters, 1);
  assert.equal(scored.validation.inconclusiveClusters, 0);
  assert.equal(scored.validation.validatedRecall, 1);
  assert.equal(scored.validation.validatedPrecision, 1);
  assert.equal(scored.validation.validatedF1, 1);
  assert.equal(scored.validation.rejectionRate, 0.5);
  assert.equal(scored.validation.validatedCleanPass, false);
});

test('scaffoldCase copies fixture sources and writes an unapproved scope proposal', async () => {
  const sourceDir = path.join(tempRoot, 'source-case');
  await fs.mkdir(path.join(sourceDir, 'src'), { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'case.json'), `${JSON.stringify(VAULT_CASE, null, 2)}\n`, 'utf8');
  await fs.writeFile(path.join(sourceDir, 'src', 'Vault.sol'), 'pragma solidity ^0.8.20;\n', 'utf8');
  await fs.writeFile(path.join(sourceDir, 'SPEC.md'), '# spec\n', 'utf8');

  const targetDir = path.join(tempRoot, 'scaffold-target');
  const destination = await scaffoldCase(sourceDir, targetDir);
  assert.equal(destination, path.resolve(targetDir));
  assert.equal(await fs.readFile(path.join(targetDir, 'src', 'Vault.sol'), 'utf8'), 'pragma solidity ^0.8.20;\n');
  assert.equal(await fs.readFile(path.join(targetDir, 'SPEC.md'), 'utf8'), '# spec\n');
  await assert.rejects(fs.access(path.join(targetDir, 'case.json')));

  const scope = JSON.parse(await fs.readFile(path.join(targetDir, '.omp-audit', 'scope.json'), 'utf8'));
  assert.equal(scope.version, 1);
  assert.equal(scope.programName, 'temp-vault');
  assert.equal(scope.platform, 'immunefi');
  assert.deepEqual(scope.include, ['src/']);
  assert.deepEqual(scope.exclude, ['test/']);
  assert.deepEqual(scope.invariants, []);
  assert.equal(scope.forkUrl, '');
  assert.equal(scope.forkBlock, null);
  assert.ok(!Number.isNaN(Date.parse(scope.updatedAt)));
  assert.deepEqual(await fs.readdir(path.join(targetDir, '.omp-audit')), ['scope.json']);

  await assert.rejects(scaffoldCase(sourceDir, targetDir), /non-empty/);
});

test('compareReports computes numeric deltas and nulls', () => {
  const baseline = { raw: { recall: 0.5, precision: null }, validation: null };
  const candidate = { raw: { recall: 1, precision: null }, validation: null };
  const result = compareReports(baseline, candidate);
  assert.deepEqual(result, {
    baseline,
    candidate,
    delta: {
      raw: { recall: 0.5, precision: null },
      validation: null,
    },
  });
});

test('listCases includes fixture cases when present', async () => {
  const cases = await listCases();
  assert.ok(Array.isArray(cases));
  for (const entry of cases) {
    assert.equal(typeof entry.id, 'string');
    assert.ok(entry.kind === 'vulnerable' || entry.kind === 'clean');
  }
});
