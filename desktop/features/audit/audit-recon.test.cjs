'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  writeScope,
  readScope,
  postLead,
  readFindings,
} = require('./audit-schema.cjs');
const {
  computeSourceRevision,
  reserveSlitherRun,
  writeSlitherReceipt,
  readSlitherReceipt,
  commitSlitherRunBatch,
  saveReconSnapshot,
  getReconStatus,
  getReconSection,
} = require('./audit-recon.cjs');
const { buildPlaybookPrompt } = require('./audit-playbooks.js');

async function makeRepo() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-recon-'));
  await fs.mkdir(path.join(dir, '.git', 'info'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'lib'), { recursive: true });
  await fs.mkdir(path.join(dir, 'test'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'src', 'Vault.sol'),
    'pragma solidity ^0.8.20;\ncontract Vault {\n  function deposit() external payable {}\n  function sweep(address to) external { payable(to).transfer(address(this).balance); }\n}\n',
    'utf8',
  );
  await fs.writeFile(path.join(dir, 'lib', 'Math.sol'), 'pragma solidity ^0.8.20;\nlibrary Math {}\n', 'utf8');
  await fs.writeFile(path.join(dir, 'test', 'Vault.t.sol'), 'pragma solidity ^0.8.20;\ncontract VaultTest {}\n', 'utf8');
  return dir;
}

const SAMPLE_SNAPSHOT = {
  summary: 'Vault protocol with a single payable vault contract.',
  components: [
    { name: 'Vault', file: 'src/Vault.sol', summary: 'Holds deposits and allows owner sweep.', assetFlows: ['ETH deposits in, ETH out on sweep'] },
  ],
  actors: [
    { name: 'owner', role: 'admin', privileges: ['sweep'], trustLevel: 'trusted' },
    { name: 'depositor', role: 'user', privileges: ['deposit'], trustLevel: 'untrusted' },
  ],
  trustBoundaries: [
    { from: 'depositor', to: 'owner', assumption: 'owner cannot arbitrarily sweep user funds' },
  ],
  entryPoints: [
    { contract: 'Vault', fn: 'deposit', visibility: 'external', stateMutability: 'payable', file: 'src/Vault.sol', line: 3, modifiers: [] },
    { contract: 'Vault', fn: 'sweep', visibility: 'external', stateMutability: 'nonpayable', file: 'src/Vault.sol', line: 4, modifiers: ['onlyOwner'] },
  ],
  externalCalls: [
    { contract: 'Vault', fn: 'sweep', target: 'address(to)', kind: 'native-transfer', file: 'src/Vault.sol', line: 4 },
  ],
  upgradeability: [],
  invariants: [
    { category: 'enforced-guard', description: 'Only owner can sweep Vault balance.', enforcedBy: 'onlyOwner', sourceSpan: { file: 'src/Vault.sol', startLine: 4, endLine: 4 } },
    { category: 'economic', description: 'Total user deposits are always redeemable.', enforcedBy: 'accounting invariant' },
  ],
  coverage: { hasTests: true, testFiles: ['test/Vault.t.sol'], measuredCoverage: null, notes: 'test presence only, coverage not measured' },
  unknowns: [
    { question: 'Is sweep intended to be unconditional for owner?', area: 'access-control', blocking: true },
  ],
};

test('scope resolver distinguishes missing, invalid, explicitly-empty, and confirmed scope', async () => {
  const repo = await makeRepo();
  try {
    const missing = await readScope(repo);
    assert.equal(missing.status, 'missing');
    assert.equal(missing.valid, false);

    // Corrupt scope.json -> invalid, must not silently fall back to default include paths
    await fs.mkdir(path.join(repo, '.omp-audit'), { recursive: true });
    await fs.writeFile(path.join(repo, '.omp-audit', 'scope.json'), '{not json', 'utf8');
    const invalid = await readScope(repo);
    assert.equal(invalid.status, 'invalid');
    assert.equal(invalid.valid, false);
    assert.deepEqual(invalid.scope.include, []);

    // Wrong type for include -> invalid
    await fs.writeFile(path.join(repo, '.omp-audit', 'scope.json'), JSON.stringify({ include: 42 }), 'utf8');
    const wrongType = await readScope(repo);
    assert.equal(wrongType.status, 'invalid');

    // Missing include field must not silently broaden to default include paths
    await fs.writeFile(path.join(repo, '.omp-audit', 'scope.json'), JSON.stringify({ programName: 'x' }), 'utf8');
    const missingInclude = await readScope(repo);
    assert.equal(missingInclude.status, 'invalid');
    assert.deepEqual(missingInclude.scope.include, []);

    // Explicit empty include is preserved and not broadened to defaults
    await writeScope(repo, { include: [], exclude: ['test/'] });
    const empty = await readScope(repo);
    assert.equal(empty.status, 'explicitly-empty');
    assert.equal(empty.valid, true);
    assert.deepEqual(empty.scope.include, []);

    // Confirmed scope
    const saved = await writeScope(repo, { include: ['src/'], exclude: ['test/', 'lib/'] });
    const confirmed = await readScope(repo);
    assert.equal(confirmed.status, 'confirmed');
    assert.equal(confirmed.scopeRevision.length, 16);
    assert.deepEqual(confirmed.scope.include, ['src/']);
    assert.equal(saved.include[0], 'src/');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('concurrent postLead writes serialize without losing findings', async () => {
  const repo = await makeRepo();
  try {
    const writes = [];
    for (let i = 0; i < 18; i++) {
      writes.push(postLead(repo, {
        title: `Concurrent lead ${i}`,
        file: `src/Contract${i}.sol`,
        line: i * 20 + 1,
        vulnClass: `vuln-${i}`,
        severity: 'high',
        provenance: 'source-anchored',
      }));
    }
    const results = await Promise.all(writes);
    assert.equal(results.length, 18);
    const { findings } = await readFindings(repo);
    assert.equal(findings.length, 18);
    const ids = new Set(findings.map(f => f.id));
    assert.equal(ids.size, 18);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('scanner re-imports are idempotent, never inflate smoke, and never reopen refuted leads', async () => {
  const repo = await makeRepo();
  try {
    const first = await postLead(repo, {
      title: 'Slither: reentrancy-eth',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      severity: 'high',
      provenance: 'source-anchored',
      source: 'scanner',
      note: 'detector run 1',
    });
    assert.equal(first.action, 'created');
    const id = first.finding.id;
    const createdUpdatedAt = first.finding.updatedAt;

    const second = await postLead(repo, {
      title: 'Slither: reentrancy-eth',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      severity: 'high',
      provenance: 'source-anchored',
      source: 'scanner',
      note: 'detector run 2',
    });
    assert.equal(second.action, 'unchanged');
    assert.equal(second.finding.smoke, 1);
    assert.equal(second.finding.updatedAt, createdUpdatedAt);
    assert.equal(second.finding.notes.length, 1);

    // Refute the lead manually, then a scanner re-import must keep it refuted and not bump smoke
    await postLead(repo, {
      id,
      title: first.finding.title,
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      provenance: 'refuted',
      refutationReason: 'No external call before state update',
    });
    const afterRefute = (await readFindings(repo)).findings.find(f => f.id === id);
    assert.equal(afterRefute.provenance, 'refuted');
    assert.equal(afterRefute.smoke, 2);

    const scannerAfterRefute = await postLead(repo, {
      title: 'Slither: reentrancy-eth',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      severity: 'high',
      provenance: 'source-anchored',
      source: 'scanner',
      note: 'detector run 3',
    });
    assert.equal(scannerAfterRefute.action, 'unchanged');
    assert.equal(scannerAfterRefute.finding.provenance, 'refuted');
    assert.equal(scannerAfterRefute.finding.smoke, 2);

    // Reopening without linked evidence stays refuted
    const reopenNoEvidence = await postLead(repo, {
      id,
      title: first.finding.title,
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      provenance: 'source-anchored',
      reopenReason: 'Just a hunch',
    });
    assert.equal(reopenNoEvidence.finding.provenance, 'refuted');

    // Reopening requires explicit new linked evidence (reopenReason + reopenEvidence)
    const reopened = await postLead(repo, {
      id,
      title: first.finding.title,
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      provenance: 'source-anchored',
      reopenReason: 'New external call path added',
      reopenEvidence: 'src/Vault.sol:4 commit abc123',
      note: 'Re-examined after source change',
    });
    assert.equal(reopened.finding.provenance, 'source-anchored');
    assert.match(reopened.finding.notes.join('\n'), /Reopened: New external call path added \[src\/Vault\.sol:4 commit abc123\]/);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('Recon workflow: blocked on missing/invalid scope, draft/publish validation, ready, stale on source/scope drift, and read-only handoff', async () => {
  const repo = await makeRepo();
  try {
    // Missing scope -> blocked
    const missingStatus = await getReconStatus(repo);
    assert.equal(missingStatus.state, 'blocked');

    // Saving/publishing with missing scope fails validation
    await writeScope(repo, { include: ['src/'], exclude: ['lib/', 'test/'] });
    const scopeRes = await readScope(repo);
    assert.equal(scopeRes.status, 'confirmed');

    // Publish without expected revisions is refused before validation
    const badPublish = await saveReconSnapshot(repo, { publish: true, summary: 'incomplete' });
    assert.equal(badPublish.ok, false);
    assert.equal(badPublish.state, 'stale');
    assert.match(badPublish.errors.join(' '), /expectedScopeRevision and expectedSourceRevision/);

    // Empty publish with matching revisions fails structural validation
    const beforeDraft = await getReconStatus(repo);
    const emptyPublish = await saveReconSnapshot(repo, {
      publish: true,
      summary: 'incomplete',
      expectedScopeRevision: beforeDraft.scopeRevision,
      expectedSourceRevision: beforeDraft.sourceRevision,
    });
    assert.equal(emptyPublish.ok, false);
    assert.equal(emptyPublish.state, 'draft');
    assert.ok(emptyPublish.errors.length >= 3);

    // Draft save succeeds
    const draft = await saveReconSnapshot(repo, { ...SAMPLE_SNAPSHOT, publish: false });
    assert.equal(draft.ok, true);
    assert.equal(draft.state, 'draft');
    assert.equal(draft.snapshot.status, 'draft');
    assert.match(draft.snapshot.snapshotId, /^R-[a-f0-9]{8}$/);
    assert.equal(draft.snapshot.scopeRevision, scopeRes.scopeRevision);
    assert.deepEqual(draft.snapshot.dependencyContext.sort(), ['lib/Math.sol', 'test/Vault.t.sol']);
    assert.deepEqual(draft.snapshot.inScopeFiles.map(f => f.path), ['src/Vault.sol']);

    const draftStatus = await getReconStatus(repo);
    assert.equal(draftStatus.state, 'draft');

    // Publish without expected revisions is refused
    const missingExpected = await saveReconSnapshot(repo, { ...SAMPLE_SNAPSHOT, publish: true });
    assert.equal(missingExpected.ok, false);
    assert.equal(missingExpected.state, 'stale');
    assert.match(missingExpected.errors.join(' '), /expectedScopeRevision and expectedSourceRevision/);

    // Publish with drifted expected revisions is refused
    const wrongExpected = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: '0000000000000000',
    });
    assert.equal(wrongExpected.ok, false);
    assert.equal(wrongExpected.state, 'stale');
    assert.match(wrongExpected.errors.join(' '), /changed since the revisions/);

    // Duplicate entry point IDs fail publish validation
    const dupEntry = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      entryPoints: [
        { id: 'EP-DUP', contract: 'Vault', fn: 'deposit', file: 'src/Vault.sol', line: 3 },
        { id: 'EP-DUP', contract: 'Vault', fn: 'sweep', file: 'src/Vault.sol', line: 4 },
      ],
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(dupEntry.ok, false);
    assert.match(dupEntry.errors.join(' '), /Duplicate entry point id "EP-DUP"/);

    // Out-of-bounds component span fails publish validation
    const badSpan = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      components: [{
        name: 'Vault',
        file: 'src/Vault.sol',
        span: { file: 'src/Vault.sol', startLine: 1, endLine: 999 },
        summary: 'span too large',
      }],
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(badSpan.ok, false);
    assert.match(badSpan.errors.join(' '), /span 1-999 is out of bounds/);

    // Zero/negative span bounds fail publish validation
    const zeroSpan = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      components: [{
        name: 'Vault',
        file: 'src/Vault.sol',
        span: { file: 'src/Vault.sol', startLine: 0, endLine: 2 },
        summary: 'zero start',
      }],
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(zeroSpan.ok, false);
    assert.match(zeroSpan.errors.join(' '), /span 0-2 is out of bounds/);

    // Fractional span bounds are rejected rather than silently rounded
    const fractionalSpan = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      components: [{
        name: 'Vault',
        file: 'src/Vault.sol',
        span: { file: 'src/Vault.sol', startLine: 1.5, endLine: 2 },
        summary: 'fractional start',
      }],
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(fractionalSpan.ok, false);
    assert.match(fractionalSpan.errors.join(' '), /out of bounds/);

    // Out-of-range entry point citations fail publish validation
    const outOfRange = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      entryPoints: [{ ...SAMPLE_SNAPSHOT.entryPoints[0], line: 999 }],
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(outOfRange.ok, false);
    assert.match(outOfRange.errors.join(' '), /exceeds src\/Vault\.sol/);

    // Operational handoff is refused while snapshot is only a draft
    const draftHandoff = await getReconSection(repo, { section: 'handoff', lane: 'access-control' });
    assert.equal(draftHandoff.ok, false);
    assert.equal(draftHandoff.state, 'draft');
    assert.match(draftHandoff.error, /not "ready"/);

    // Publish succeeds once required sections are present and expected revisions match
    const published = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      publish: true,
      expectedScopeRevision: draftStatus.scopeRevision,
      expectedSourceRevision: draftStatus.sourceRevision,
    });
    assert.equal(published.ok, true);
    assert.equal(published.state, 'ready');
    assert.equal(published.snapshot.status, 'ready');
    assert.ok(published.snapshot.publishedAt);

    const readyStatus = await getReconStatus(repo);
    assert.equal(readyStatus.state, 'ready');
    assert.equal(readyStatus.reasons.length, 0);
    assert.equal(readyStatus.snapshot.snapshotId, published.snapshot.snapshotId);

    // Situation report reflects recon + scope state
    const sitrepPrompt = buildPlaybookPrompt('recon', { scope: scopeRes.scope, scopeStatus: scopeRes.status, reconStatus: readyStatus });
    assert.match(sitrepPrompt, /Scope: src\//);
    assert.match(sitrepPrompt, /audit_recon_save/);
    assert.throws(() => buildPlaybookPrompt('vibe-hunt', {
      scope: scopeRes.scope, scopeStatus: scopeRes.status, reconStatus: readyStatus,
    }), /Hunt run required/);

    // Read-only lane handoff
    const handoff = await getReconSection(repo, { section: 'handoff', lane: 'accounting' });
    assert.equal(handoff.ok, true);
    assert.equal(handoff.readOnly, true);
    assert.equal(handoff.lane, 'accounting');
    assert.equal(handoff.snapshotId, published.snapshot.snapshotId);
    assert.equal(handoff.components.length, 1);
    assert.equal(handoff.invariantIds.length, 2);
    assert.equal(handoff.slitherReceipt, null);

    // Read-only handoff filtered to unknown componentIds is rejected (no fallback to all entry points)
    const emptyHandoff = await getReconSection(repo, { section: 'handoff', lane: 'accounting', componentIds: ['CMP-DOES-NOT-EXIST'] });
    assert.equal(emptyHandoff.ok, false);
    assert.deepEqual(emptyHandoff.unknownComponentIds, ['CMP-DOES-NOT-EXIST']);

    // Filtering by a real component includes only its file's entry points
    const componentHandoff = await getReconSection(repo, { section: 'handoff', lane: 'vault', componentIds: ['CMP-1'] });
    assert.equal(componentHandoff.components.length, 1);
    assert.equal(componentHandoff.entryPointIds.length, 2);

    // Compute source revision changes when an in-scope file changes -> snapshot becomes stale
    const revBefore = (await computeSourceRevision(repo, scopeRes)).sourceRevision;
    await fs.appendFile(path.join(repo, 'src', 'Vault.sol'), '\n// touched\n', 'utf8');
    const revAfter = (await computeSourceRevision(repo, await readScope(repo))).sourceRevision;
    assert.notEqual(revBefore, revAfter);
    const staleSource = await getReconStatus(repo);
    assert.equal(staleSource.state, 'stale');
    assert.match(staleSource.reasons.join(' '), /In-scope Solidity sources/);

    // Merging from a stale snapshot must be refused
    const staleMerge = await saveReconSnapshot(repo, { ...SAMPLE_SNAPSHOT, merge: true, publish: false });
    assert.equal(staleMerge.ok, false);
    assert.equal(staleMerge.state, 'stale');
    assert.match(staleMerge.errors.join(' '), /Cannot merge from a stale Recon snapshot/);

    // Republish after source change -> ready again with a new revision-bound snapshot ID
    const revNow = await getReconStatus(repo);
    const republished = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      publish: true,
      expectedScopeRevision: revNow.scopeRevision,
      expectedSourceRevision: revNow.sourceRevision,
    });
    assert.equal(republished.ok, true);
    assert.notEqual(republished.snapshot.snapshotId, published.snapshot.snapshotId);
    assert.equal((await getReconStatus(repo)).state, 'ready');

    // Dependency source changes also invalidate readiness -> stale
    await fs.appendFile(path.join(repo, 'lib', 'Math.sol'), '\n// dep touched\n', 'utf8');
    const staleDep = await getReconStatus(repo);
    assert.equal(staleDep.state, 'stale');
    assert.match(staleDep.reasons.join(' '), /In-scope Solidity sources/);
    const revDep = await getReconStatus(repo);
    const republished2 = await saveReconSnapshot(repo, {
      ...SAMPLE_SNAPSHOT,
      publish: true,
      expectedScopeRevision: revDep.scopeRevision,
      expectedSourceRevision: revDep.sourceRevision,
    });
    assert.equal(republished2.ok, true);

    // Changing scope invalidates readiness -> stale
    await writeScope(repo, { include: ['src/'], exclude: ['lib/', 'test/', 'script/'] });
    const staleScope = await getReconStatus(repo);
    assert.equal(staleScope.state, 'stale');
    assert.match(staleScope.reasons.join(' '), /Scope changed/);

    // Explicitly-empty scope blocks recon again
    await writeScope(repo, { include: [] });
    const blockedEmpty = await getReconStatus(repo);
    assert.equal(blockedEmpty.state, 'blocked');
    assert.match(blockedEmpty.reasons.join(' '), /explicitly empty/);

    // Once migrated, a malformed compatibility copy cannot replace committed Recon.
    await fs.writeFile(path.join(repo, '.omp-audit', 'recon.json'), JSON.stringify({ version: 1, snapshotId: 'bad', status: 'ready' }), 'utf8');
    await writeScope(repo, { include: ['src/'], exclude: ['lib/', 'test/'] });
    const unchangedState = await getReconStatus(repo);
    assert.equal(unchangedState.state, 'ready');
    assert.equal(unchangedState.snapshot.snapshotId, republished2.snapshot.snapshotId);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('reserveSlitherRun allocates monotonic run sequence, persists pending receipt before launch, and rejects older overwrites', async () => {
  const repo = await makeRepo();
  try {
    await writeScope(repo, { include: ['src/'], exclude: ['lib/', 'test/'] });
    const status = await getReconStatus(repo);
    const base = {
      scopeStatus: 'confirmed',
      scopeRevision: status.scopeRevision,
      sourceRevision: status.sourceRevision,
      eligibleFiles: ['src/Vault.sol'],
      totalDetectors: 0,
    };
    const r1 = await reserveSlitherRun(repo, base);
    const r2 = await reserveSlitherRun(repo, base);
    assert.equal(r1.runSeq, 1);
    assert.equal(r2.runSeq, 2);
    assert.equal(r1.runId, 'SR-000001');
    assert.equal(r2.runId, 'SR-000002');
    assert.equal(r2.receipt.status, 'pending');

    const latest = await readSlitherReceipt(repo);
    assert.equal(latest.receipt.runSeq, 2);
    assert.equal(latest.receipt.status, 'pending');

    // Older run cannot overwrite newer pending receipt
    const staleWrite = await writeSlitherReceipt(repo, {
      ...base,
      runId: r1.runId,
      runSeq: r1.runSeq,
      ranAt: r1.ranAt,
      status: 'success',
      checkedFiles: [],
      totalDetectors: 0,
    });
    assert.equal(staleWrite.runId, r2.runId);
    assert.equal(staleWrite.status, 'pending');

    // Commit of the reserved newer run replaces pending with final receipt
    const commit = await commitSlitherRunBatch(repo, {
      leads: [{
        title: 'Slither: test',
        file: 'src/Vault.sol',
        line: 4,
        vulnClass: 'test-detector',
        severity: 'high',
        provenance: 'source-anchored',
      }],
      expectedScopeRevision: status.scopeRevision,
      expectedSourceRevision: status.sourceRevision,
      receiptBase: {
        ...base,
        runId: r2.runId,
        runSeq: r2.runSeq,
        ranAt: r2.ranAt,
        status: 'success',
        checkedFiles: [],
        totalDetectors: 1,
      },
    });
    assert.equal(commit.ok, true);
    assert.equal(commit.receipt.runSeq, 2);
    assert.equal(commit.receipt.status, 'success');
    assert.equal((await readSlitherReceipt(repo)).receipt.status, 'success');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('commitSlitherRunBatch imports atomically only when expected revisions match and preserves corrupt boards', async () => {
  const repo = await makeRepo();
  try {
    await writeScope(repo, { include: ['src/'], exclude: ['lib/', 'test/'] });
    const before = await getReconStatus(repo);
    const baseReceipt = {
      runId: 'SR-test-1',
      ranAt: new Date().toISOString(),
      status: 'success',
      scopeStatus: 'confirmed',
      scopeRevision: before.scopeRevision,
      sourceRevision: before.sourceRevision,
      eligibleFiles: ['src/Vault.sol'],
      checkedFiles: [],
      totalDetectors: 1,
    };
    const lead = {
      title: 'Slither: reentrancy-eth',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'reentrancy-eth',
      severity: 'high',
      provenance: 'source-anchored',
      summary: 'detector',
      lane: 'slither',
    };

    const first = await commitSlitherRunBatch(repo, {
      leads: [lead],
      expectedScopeRevision: before.scopeRevision,
      expectedSourceRevision: before.sourceRevision,
      receiptBase: baseReceipt,
    });
    assert.equal(first.ok, true);
    assert.equal(first.created, 1);
    assert.equal(first.receipt.status, 'success');
    assert.deepEqual(first.receipt.checkedFiles, []);
    assert.deepEqual(first.receipt.eligibleFiles, ['src/Vault.sol']);
    assert.equal((await readFindings(repo)).findings.length, 1);
    const embedded = await readSlitherReceipt(repo);
    assert.equal(embedded.exists, true);
    assert.equal(embedded.receipt.status, 'success');
    assert.equal(embedded.receipt.runId, 'SR-test-1');

    // An older overlapping run finishing late is superseded before mutating findings
    const superseded = await commitSlitherRunBatch(repo, {
      leads: [{ ...lead, vulnClass: 'late-older-run', line: 3 }],
      expectedScopeRevision: before.scopeRevision,
      expectedSourceRevision: before.sourceRevision,
      receiptBase: {
        ...baseReceipt,
        runId: 'SR-test-older',
        ranAt: new Date(Date.now() - 5000).toISOString(),
      },
    });
    assert.equal(superseded.ok, false);
    assert.equal(superseded.superseded, true);
    assert.equal(superseded.created, 0);
    assert.equal(superseded.receipt.runId, 'SR-test-1');
    assert.equal((await readFindings(repo)).findings.length, 1);

    // Identical re-import is a true no-op
    const second = await commitSlitherRunBatch(repo, {
      leads: [lead],
      expectedScopeRevision: before.scopeRevision,
      expectedSourceRevision: before.sourceRevision,
      receiptBase: { ...baseReceipt, runId: 'SR-test-2', ranAt: new Date(Date.now() + 1000).toISOString() },
    });
    assert.equal(second.ok, true);
    assert.equal(second.created, 0);
    assert.equal(second.unchanged, 1);
    assert.equal((await readFindings(repo)).findings.length, 1);

    // Scope drift before commit: no leads imported and receipt is partial
    await writeScope(repo, { include: ['src/', 'contracts/'], exclude: ['lib/', 'test/'] });
    const drifted = await commitSlitherRunBatch(repo, {
      leads: [{ ...lead, vulnClass: 'new-detector', line: 3 }],
      expectedScopeRevision: before.scopeRevision,
      expectedSourceRevision: before.sourceRevision,
      receiptBase: { ...baseReceipt, runId: 'SR-test-3', ranAt: new Date(Date.now() + 2000).toISOString() },
    });
    assert.equal(drifted.ok, false);
    assert.equal(drifted.stale, true);
    assert.equal(drifted.created, 0);
    assert.equal(drifted.receipt.status, 'partial');
    assert.match(drifted.receipt.error, /changed before Slither commit/);
    assert.equal((await readFindings(repo)).findings.length, 1);

    // A malformed legacy export is not a second write authority after cutover.
    const afterScope = await readScope(repo);
    const afterSource = await computeSourceRevision(repo, afterScope);
    await fs.writeFile(path.join(repo, '.omp-audit', 'findings.json'), '{broken', 'utf8');
    const corrupt = await commitSlitherRunBatch(repo, {
      leads: [{ ...lead, vulnClass: 'another-detector', line: 3 }],
      expectedScopeRevision: afterScope.scopeRevision,
      expectedSourceRevision: afterSource.sourceRevision,
      receiptBase: { ...baseReceipt, runId: 'SR-test-4', ranAt: new Date(Date.now() + 3000).toISOString() },
    });
    assert.equal(corrupt.ok, true);
    assert.equal(corrupt.created, 1);
    assert.equal((await readFindings(repo)).findings.length, 2);
    assert.equal(await fs.readFile(path.join(repo, '.omp-audit', 'findings.json'), 'utf8'), '{broken');
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('Slither receipt persists skipped/failed/success distinctly and refuted section is retrievable', async () => {
  const repo = await makeRepo();
  try {
    const missingReceipt = await readSlitherReceipt(repo);
    assert.equal(missingReceipt.exists, false);
    assert.equal(missingReceipt.receipt, null);

    const written = await writeSlitherReceipt(repo, {
      status: 'skipped',
      scopeStatus: 'missing',
      checkedFiles: [],
      totalDetectors: 0,
      inScopeCount: 0,
      error: 'scope missing',
    });
    assert.equal(written.status, 'skipped');
    const readBack = await readSlitherReceipt(repo);
    assert.equal(readBack.exists, true);
    assert.equal(readBack.receipt.status, 'skipped');
    assert.equal(readBack.receipt.error, 'scope missing');

    const successZero = await writeSlitherReceipt(repo, {
      status: 'success',
      scopeStatus: 'confirmed',
      checkedFiles: ['src/Vault.sol'],
      totalDetectors: 0,
      inScopeCount: 0,
    });
    assert.equal(successZero.status, 'success');
    assert.notEqual(successZero.status, readBack.receipt.status);

    // Refuted findings are retrievable via audit_recon_get section="refuted"
    const refuted = await postLead(repo, {
      title: 'Refuted lead',
      file: 'src/Vault.sol',
      line: 4,
      vulnClass: 'access-control',
      provenance: 'refuted',
      refutationReason: 'Protected by onlyOwner modifier',
    });
    const section = await getReconSection(repo, { section: 'refuted' });
    assert.equal(section.ok, true);
    assert.equal(section.section, 'refuted');
    assert.equal(section.total, 1);
    assert.equal(section.items[0].id, refuted.finding.id);
    assert.match(section.items[0].refutationReason, /onlyOwner/);

    // Playbook prompts block on invalid/explicitly-empty scope and never broaden to defaults
    const invalidPrompt = buildPlaybookPrompt('recon', { scope: { include: [] }, scopeStatus: 'invalid' });
    assert.match(invalidPrompt, /BLOCKED: .*invalid/);
    assert.doesNotMatch(invalidPrompt, /In-scope: src\/, contracts\//);
    assert.throws(() => buildPlaybookPrompt('vibe-hunt', { scope: { include: [] }, scopeStatus: 'explicitly-empty' }), /Hunt run required/);
    const missingPrompt = buildPlaybookPrompt('recon', { scope: { include: ['src/', 'contracts/'] }, scopeStatus: 'missing' });
    assert.match(missingPrompt, /UNCONFIRMED/);
    assert.doesNotMatch(missingPrompt, /In-scope: src\/, contracts\//);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
});

test('published handoff pins only matching static receipts, with truthful unknown coverage', async t => {
  const repo = await makeRepo();
  t.after(() => fs.rm(repo,{recursive:true,force:true}));
  await writeScope(repo,{include:['src/'],exclude:['test/','lib/']});
  const { importAderynArtifact, runStatic } = require('./audit-static.cjs');
  const status = await getReconStatus(repo);
  const revisions = {expectedScopeRevision:status.scopeRevision,expectedSourceRevision:status.sourceRevision};
  const reportText = JSON.stringify({files_summary:{total_source_units:1,total_sloc:4},
    files_details:{files_details:[{file_path:'src/Vault.sol',n_sloc:4}]},
    issue_count:{high:0,low:0},high_issues:{issues:[]},low_issues:{issues:[]},detectors_used:[]});
  const artifact = await importAderynArtifact(repo,{...revisions,manifestDigest:status.manifestDigest,reportText});
  const options = {...revisions,engines:['aderyn'],reportArtifactId:artifact.artifactId};
  const first = await runStatic(repo,options);
  assert.equal(first.status,'success');
  assert.equal(first.engines[0].checkedFiles,null);
  const done = await saveReconSnapshot(repo,{...SAMPLE_SNAPSHOT,...revisions,publish:true});
  assert.equal(done.ok,true);
  const newer = await runStatic(repo,options);
  assert.notEqual(first.runId,newer.runId);
  const packet = await getReconSection(repo,{section:'handoff'});
  assert.deepEqual(packet.staticBatchIds,[first.runId]);
  assert.equal(packet.staticBatches[0].engines[0].checkedCount,null);
  const list = await getReconSection(repo,{section:'staticBatches'});
  assert.equal(list.items[0].runId,newer.runId);
  await fs.appendFile(path.join(repo,'src','Vault.sol'),'\n// changed\n');
  assert.equal((await getReconSection(repo,{section:'handoff'})).ok,false);
  assert.equal((await getReconSection(repo,{section:'staticBatches'})).total,0);
});

test('Recon freshness includes transitive node_modules, relative and remapped imports without expanding assessment scope', async t => {
  const repo = await makeRepo();
  t.after(() => fs.rm(repo,{recursive:true,force:true}));
  await fs.mkdir(path.join(repo,'node_modules','@sample','pkg'),{recursive:true});
  const lib = path.join(repo,'node_modules','@sample','pkg');
  await fs.writeFile(path.join(lib,'A.sol'), "import './B.sol';\nlibrary A {}\n");
  await fs.writeFile(path.join(lib,'B.sol'), "library B {}\n");
  await fs.writeFile(path.join(repo,'lib','Extra.sol'), "library Extra {}\n");
  await fs.writeFile(path.join(repo,'foundry.toml'), '[profile.default]\nremappings = ["@lib/=lib/"]\n');
  await fs.appendFile(path.join(repo,'src','Vault.sol'), `
    // import "nonexistent/ignored.sol";
    /* import "also-ignored.sol"; */
    import {A as Linked} from "@sample/pkg/A.sol";
    import '@lib/Extra.sol';
    contract Literal { string constant sample = "import 'fake.sol';"; }
  `);
  await writeScope(repo,{include:['src/'],exclude:['lib/','test/','node_modules/']});
  const raw = await computeSourceRevision(repo);
  assert.equal(raw.incomplete,false,JSON.stringify(raw.readErrors));
  assert.deepEqual(raw.inScopeFiles.map(f=>f.path),['src/Vault.sol']);
  assert.deepEqual(raw.dependencyInputs.map(f=>f.path),['lib/Extra.sol','node_modules/@sample/pkg/A.sol','node_modules/@sample/pkg/B.sol']);
  assert.deepEqual(raw.remappings,['@lib/=lib/']);
  const r = await readScope(repo);
  const published = await saveReconSnapshot(repo,{...SAMPLE_SNAPSHOT,publish:true,
    expectedScopeRevision:r.scopeRevision,expectedSourceRevision:raw.sourceRevision});
  assert.equal(published.ok,true,JSON.stringify(published.errors));
  await fs.appendFile(path.join(lib,'B.sol'),'\n// dependency changed\n');
  assert.notEqual((await computeSourceRevision(repo)).sourceRevision,raw.sourceRevision);
  assert.equal((await getReconStatus(repo)).state,'stale');
  assert.equal((await getReconSection(repo,{section:'handoff'})).ok,false);
  await fs.rm(path.join(lib,'B.sol'));
  const broken = await computeSourceRevision(repo);
  assert.equal(broken.incomplete,true);
  assert.ok(broken.readErrors.some(e=>e.path.endsWith('/A.sol') && /Unresolved/.test(e.error)));
  await fs.symlink(path.join(repo,'lib','Extra.sol'),path.join(lib,'B.sol'));
  assert.ok((await computeSourceRevision(repo)).readErrors.some(e=>/Symlinked/.test(e.error)));
});

test('handoff pins matching failed and skipped outcomes but not mismatched or running receipts', async t => {
  const repo = await makeRepo();
  t.after(() => fs.rm(repo,{recursive:true,force:true}));
  const {runStatic} = require('./audit-static.cjs');
  const setScope = (programName) => writeScope(repo,{programName,include:['src/'],exclude:['test/','lib/']});
  const revisions = async () => {
    const s = await getReconStatus(repo);
    return {expectedScopeRevision:s.scopeRevision,expectedSourceRevision:s.sourceRevision};
  };
  await setScope('old');
  const old = await runStatic(repo,{...await revisions(),engines:['aderyn']});
  await setScope('current');
  const rev = await revisions();
  const skipped = await runStatic(repo,{...rev,engines:['aderyn']});
  assert.equal(skipped.status,'skipped');
  const failed = await runStatic(repo,{...rev,engines:['aderyn'],reportArtifactId:'art-'+'f'.repeat(64)});
  assert.equal(failed.status,'failed');
  const slither = require('./static-adapters/slither.cjs');
  const original = slither.run;
  let begin, finish;
  const started = new Promise(resolve=>{begin=resolve;});
  const paused = new Promise(resolve=>{finish=resolve;});
  slither.run = async () => {begin(); await paused; return {status:'skipped',error:'fixture'};};
  const running = runStatic(repo,{...rev,engines:['slither']});
  try {
    await Promise.race([started,running.then(()=>{throw Error('Fixture analyzer did not reach its pause.');})]);
    const mid = await getReconStatus(repo);
    assert.equal(mid.staticAttempt.status,'running');
    assert.deepEqual(mid.staticAttempts.map(b=>b.runId),[failed.runId,skipped.runId]);
    const sealed = await saveReconSnapshot(repo,{...SAMPLE_SNAPSHOT,...rev,publish:true});
    assert.equal(sealed.ok,true);
    const packet = await getReconSection(repo,{section:'handoff'});
    assert.deepEqual(packet.staticBatchIds,[failed.runId,skipped.runId]);
    assert.equal(packet.staticBatches.some(b=>b.runId===old.runId || b.runId===mid.staticAttempt.runId),false);
    const rows = packet.staticBatches.flatMap(b=>b.engines);
    assert.deepEqual(rows.map(e=>e.status).sort(),['failed','skipped']);
    assert.ok(rows.every(e=>e.receiptId && e.error));
    assert.ok(packet.staticBatches.every(b=>b.observationIds.length===0));
  } finally { finish(); await running; slither.run=original; }
});
