'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let storeDir;
test.before(async () => {
  storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-hunt-store-'));
  process.env.OMP_AUDIT_STORE_DIR = storeDir;
});
test.after(async () => {
  await fs.rm(storeDir, { recursive: true, force: true });
});

const hunt = require('./audit-hunt.cjs');
const { writeScope, postLead, readFindings, buildSituationReport, readScope } = require('./audit-schema.cjs');
const { saveReconSnapshot, getReconStatus, computeSourceRevision } = require('./audit-recon.cjs');
const { importAderynArtifact, runStatic } = require('./audit-static.cjs');
const { readAuditState } = require('./audit-store.cjs');
const { buildPlaybookPrompt, buildHuntDirectorPrompt } = require('./audit-playbooks.js');

const VAULT_SOURCE = [
  'pragma solidity ^0.8.20;',
  'contract Vault {',
  '  mapping(address => uint256) balances;',
  '  address public owner;',
  '',
  '  function deposit() external payable {',
  '    balances[msg.sender] += msg.value;',
  '  }',
  '',
  '  function bumpA() external {',
  '    uint256 a = 1;',
  '    a += 2;',
  '    a += 3;',
  '  }',
  '',
  '  function sweep(address to) external {',
  '    payable(to).transfer(address(this).balance);',
  '  }',
  '}',
  '',
].join('\n');

const ORACLE_SOURCE = [
  'pragma solidity ^0.8.20;',
  'contract Oracle {',
  '  function read() external view returns (uint256) { return 1; }',
  '}',
  '',
].join('\n');

function fakePi() {
  const tools = new Map();
  const handlers = new Map();
  const state = { active: null };
  const pi = {
    registerTool: def => { tools.set(def.name, def); },
    on: (name, fn) => {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
    getAllTools: () => [...tools.keys(), 'read', 'grep', 'glob', 'find', 'ast_grep', 'write', 'edit', 'bash', 'task', 'eval'],
    setActiveTools: async names => { state.active = names; },
  };
  return { pi, tools, handlers, state };
}

async function createFixture(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-hunt-fixture-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, '.git', 'info'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'Vault.sol'), VAULT_SOURCE, 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'Oracle.sol'), ORACLE_SOURCE, 'utf8');
  await writeScope(repo, { programName: 'Hunt Fixture', include: ['src/'], exclude: [] });
  const status0 = await getReconStatus(repo);
  assert.equal(status0.scopeStatus, 'confirmed');

  const needle = 'payable(to).transfer';
  const index = VAULT_SOURCE.indexOf(needle);
  const before = VAULT_SOURCE.slice(0, index);
  const start = Buffer.byteLength(before);
  const length = Buffer.byteLength(needle);
  const lineNo = before.split('\n').length;
  const chars = `${before.length}:${needle.length}`;
  const reportText = JSON.stringify({
    files_summary: { total_source_units: 2, total_sloc: 24 },
    files_details: {
      files_details: [
        { file_path: 'src/Vault.sol', n_sloc: 19 },
        { file_path: 'src/Oracle.sol', n_sloc: 4 },
      ],
    },
    issue_count: { high: 1, low: 0 },
    high_issues: {
      issues: [{
        title: 'Unprotected sweep',
        description: 'Sweep has no access control.',
        detector_name: 'unprotected-sweep',
        instances: [{
          contract_path: 'src/Vault.sol',
          line_no: lineNo,
          src: `${start}:${length}`,
          src_char: chars,
        }],
      }],
    },
    low_issues: { issues: [] },
    detectors_used: ['unprotected-sweep'],
  });
  const artifact = await importAderynArtifact(repo, {
    expectedScopeRevision: status0.scopeRevision,
    expectedSourceRevision: status0.sourceRevision,
    manifestDigest: status0.manifestDigest,
    reportText,
  });
  const batch = await runStatic(repo, {
    engines: ['aderyn'],
    expectedScopeRevision: status0.scopeRevision,
    expectedSourceRevision: status0.sourceRevision,
    reportArtifactId: artifact.artifactId,
  });
  assert.equal(batch.status, 'success');
  const obsId = batch.observationIds[0];
  assert.match(obsId, /^[a-f0-9]{64}$/);

  const status1 = await getReconStatus(repo);
  const published = await saveReconSnapshot(repo, {
    summary: 'Hunt fixture',
    components: [
      { id: 'CMP-1', name: 'Vault', file: 'src/Vault.sol', summary: 'Holds ETH', assetFlows: ['ETH deposits and sweep'] },
      { id: 'CMP-2', name: 'Oracle', file: 'src/Oracle.sol', summary: 'Price oracle' },
    ],
    actors: [
      { id: 'ACT-1', name: 'user', role: 'depositor', privileges: ['deposit'], trustLevel: 'untrusted', sourceSpan: { file: 'src/Vault.sol', startLine: 6, endLine: 8 } },
    ],
    trustBoundaries: [
      { id: 'TB-1', from: 'user', to: 'Vault', assumption: 'Vault funds are safe', sourceSpan: { file: 'src/Vault.sol', startLine: 16, endLine: 17 } },
    ],
    entryPoints: [
      { id: 'EP-1', contract: 'Vault', fn: 'sweep', visibility: 'external', file: 'src/Vault.sol', line: 17, modifiers: [] },
      { id: 'EP-2', contract: 'Oracle', fn: 'read', visibility: 'external', file: 'src/Oracle.sol', line: 3, modifiers: ['view'] },
    ],
    externalCalls: [
      { id: 'EXT-1', contract: 'Vault', fn: 'sweep', target: 'to', kind: 'native-transfer', file: 'src/Vault.sol', line: 17 },
    ],
    upgradeability: [],
    invariants: [
      { id: 'INV-1', category: 'enforced-guard', description: 'Only owner can sweep', sourceSpan: { file: 'src/Vault.sol', startLine: 16, endLine: 17 } },
      { id: 'INV-2', category: 'economic', description: 'Deposits remain redeemable' },
    ],
    coverage: { hasTests: false, testFiles: [], measuredCoverage: null, notes: 'No tests' },
    unknowns: [
      { id: 'UNK-1', question: 'Is sweep intended to be permissionless?', area: 'access-control', blocking: true },
    ],
    publish: true,
    expectedScopeRevision: status1.scopeRevision,
    expectedSourceRevision: status1.sourceRevision,
  });
  assert.equal(published.ok, true, JSON.stringify(published.errors));
  assert.ok(published.snapshot.staticBatchIds.includes(batch.runId));
  return { repo, snapshot: published.snapshot, obsId, batch };
}

function reportFromPacket(packet, {
  skipComponentIds = new Set(),
  skipEntryPointIds = new Set(),
  skipFiles = new Set(),
  skipStaticObservationIds = new Set(),
  unknownInvariantIds = new Set(),
  unresolvedUnknownIds = new Set(),
  coverageGaps = [],
  status = 'completed',
  notes = 'lane coverage',
} = {}) {
  const a = packet.assigned;
  return {
    status,
    componentsReviewed: a.componentIds.filter(id => !skipComponentIds.has(id)),
    entryPointsReviewed: a.entryPointIds.filter(id => !skipEntryPointIds.has(id)),
    filesReviewed: a.files.filter(file => !skipFiles.has(file)),
    invariantIdsChecked: a.invariantIds.map(id => ({
      id,
      verdict: unknownInvariantIds.has(id) ? 'unknown' : 'holds',
      findingIds: [],
    })),
    unknownIdsResolved: a.unknownIds.map(id => ({
      id,
      verdict: unresolvedUnknownIds.has(id) ? 'unresolved' : 'resolved',
      note: 'checked',
    })),
    staticObservationIdsTriaged: a.staticObservationIds.filter(id => !skipStaticObservationIds.has(id)),
    postedFindingIds: [],
    coverageGaps,
    notes,
  };
}

async function beginAllPrimary(repo, runId) {
  const packets = {};
  for (const laneId of hunt.PRIMARY_LANE_IDS) {
    packets[laneId] = await hunt.beginHuntLane(repo, { runId, laneId, workerId: `worker-${laneId}` });
  }
  return packets;
}

async function reportAllPrimary(repo, runId, packets, options) {
  for (const laneId of hunt.PRIMARY_LANE_IDS) {
    const report = reportFromPacket(packets[laneId], options);
    await hunt.reportHuntLane(repo, { runId, laneId, workerId: `worker-${laneId}`, report });
  }
}

test('startHunt plans deterministic 9-lane coverage, reuses active run, and rejects stale writes', async t => {
  const { repo, snapshot, obsId } = await createFixture(t);
  const started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  assert.equal(started.reused, false);
  assert.equal(started.hunt.lanes.length, 9);
  const primary = started.hunt.lanes.filter(lane => lane.kind === 'primary');
  const closure = started.hunt.lanes.find(lane => lane.kind === 'closure');
  assert.deepEqual(primary.map(lane => lane.id), hunt.PRIMARY_LANE_IDS);
  assert.equal(closure.id, 'gap-closure');
  assert.equal(started.hunt.version, 1);
  assert.equal(started.hunt.runId, `H-${started.hunt.runId.slice(2)}`);
  assert.match(started.hunt.planDigest, /^[a-f0-9]{16}$/);

  // Every snapshot item and pinned static observation has a primary owner.
  const union = key => new Set(primary.flatMap(lane => lane.assignments[key]));
  const ids = list => list.map(item => item.id).sort();
  assert.deepEqual([...union('componentIds')].sort(), ids(snapshot.components));
  assert.deepEqual([...union('entryPointIds')].sort(), ids(snapshot.entryPoints));
  assert.deepEqual([...union('invariantIds')].sort(), ids(snapshot.invariants));
  assert.deepEqual([...union('unknownIds')].sort(), ids(snapshot.unknowns));
  assert.deepEqual([...union('files')].sort(), snapshot.inScopeFiles.map(f => f.path).sort());
  assert.deepEqual([...union('staticObservationIds')].sort(), [obsId]);
  for (const lane of primary) {
    assert.deepEqual(lane.staticObservationIds, lane.assignments.staticObservationIds);
    assert.ok(lane.assignments.files.every(file => snapshot.inScopeFiles.some(row => row.path === file)));
  }
  // Domain assignments are deterministic and include the expected specialists.
  const byId = Object.fromEntries(primary.map(lane => [lane.id, lane.assignments]));
  assert.deepEqual(byId['access-control'].actorIds, ['ACT-1']);
  assert.deepEqual(byId['invariants-coverage'].unknownIds, ['UNK-1']);
  assert.ok(byId['oracle-price'].externalCallIds.includes('EXT-1'));
  assert.ok(byId['reentrancy-state'].componentIds.includes('CMP-1'));
  assert.deepEqual(primary.find(lane => lane.id === 'invariants-coverage').staticObservationIds, [obsId]);

  // Director prompt embeds run id, all eight lane briefs, and gap-closure instructions.
  const prompt = started.prompt;
  assert.match(prompt, new RegExp(`Hunt run: ${started.hunt.runId}`));
  assert.match(prompt, /Spawn one vibe_spawn worker per primary lane/);
  for (const laneId of hunt.PRIMARY_LANE_IDS) {
    assert.match(prompt, new RegExp(`Stage 2 Web3 audit lane ${laneId} for hunt ${started.hunt.runId}`));
    assert.match(prompt, new RegExp(`vibe_spawn\\(\\{ cli: "good", name: "audit-${laneId}"`));
  }
  assert.match(prompt, /audit-gap-closure-2/);
  assert.match(prompt, /never spawn a third closure worker/i);
  assert.equal(buildHuntDirectorPrompt(started.hunt, { cwd: repo }), prompt);
  assert.equal(buildPlaybookPrompt('vibe-hunt', { hunt: started.hunt, cwd: repo }), prompt);

  // Second start while active reuses the exact run and same plan.
  const reused = await hunt.startHunt(repo, { approvedBy: 'warroom-human', surface: 'warroom' });
  assert.equal(reused.reused, true);
  assert.equal(reused.hunt.runId, started.hunt.runId);
  assert.equal(reused.hunt.planDigest, started.hunt.planDigest);
  assert.equal(hunt.computePlanDigest(reused.hunt), started.hunt.planDigest);

  // Cancel + restart creates a new run sequence but a stable deterministic plan.
  const cancelled = await hunt.cancelHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  assert.equal(cancelled.state, 'cancelled');
  assert.ok(cancelled.completedAt);
  const restarted = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  assert.equal(restarted.reused, false);
  assert.equal(restarted.hunt.runSeq, 2);
  assert.notEqual(restarted.hunt.runId, started.hunt.runId);
  assert.equal(restarted.hunt.planDigest, started.hunt.planDigest);

  // Stale source edit: read-only status reports stale; begin/report reject with no DB mutation.
  const runId = restarted.hunt.runId;
  await hunt.beginHuntLane(repo, { runId, laneId: 'access-control', workerId: 'stale-worker' });
  const generation = (await readAuditState(repo)).generation;
  await fs.appendFile(path.join(repo, 'src', 'Vault.sol'), '\n// revision changed\n');
  const staleStatus = await hunt.getHuntStatus(repo);
  assert.equal(staleStatus.state, 'stale');
  assert.ok(staleStatus.reasons.some(reason => /sources changed/i.test(reason)));
  assert.equal((await readAuditState(repo)).generation, generation);
  await assert.rejects(
    () => hunt.beginHuntLane(repo, { runId, laneId: 'accounting-rounding', workerId: 'w2' }),
    /Hunt is stale/,
  );
  const staleReport = reportFromPacket({
    assigned: { componentIds: [], entryPointIds: [], files: [], invariantIds: [], unknownIds: [], staticObservationIds: [] },
  });
  await assert.rejects(
    () => hunt.reportHuntLane(repo, {
      runId, laneId: 'access-control', workerId: 'stale-worker', report: staleReport,
    }),
    /Hunt is stale/,
  );
  assert.equal((await readAuditState(repo)).generation, generation);
});

async function loadExtension() {
  const mod = await import(pathToFileURL(path.join(__dirname, 'audit-extension.mjs')).href);
  const fake = fakePi();
  mod.default(fake.pi);
  return fake;
}

test('hunt leads use exact anchors, preserve recall across lanes, and reject disallowed provenance or location', async t => {
  const { repo, snapshot, obsId } = await createFixture(t);
  const started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  const runId = started.hunt.runId;
  const { tools, handlers } = await loadExtension();
  void handlers;
  const baselineFindings = (await readFindings(repo)).findings.length;

  // Non-subagent callers cannot begin or report lanes or post hunt leads.
  await assert.rejects(
    () => tools.get('audit_hunt_lane_begin').execute('begin-main', { runId, laneId: 'access-control', cwd: repo }),
    /Only a read-only Stage 2 lane worker can begin a hunt lane/,
  );
  await assert.rejects(
    () => tools.get('audit_post_lead').execute('post-main', {
      title: 'x', file: 'src/Vault.sol', line: 10, vulnClass: 'access-control',
      summary: 's', impact: 'i', huntRunId: runId, laneId: 'access-control', cwd: repo,
    }),
    /Only a read-only Stage 2 lane worker can post hunt leads/,
  );

  const ctxA = { agent: { kind: 'sub', id: 'worker-a' } };
  const ctxB = { agent: { kind: 'sub', id: 'worker-b' } };
  const packetA = await tools.get('audit_hunt_lane_begin').execute('begin-a', {
    runId, laneId: 'access-control', cwd: repo,
  }, undefined, undefined, ctxA);
  assert.equal(packetA.details.ok, true);
  assert.equal(packetA.details.readOnly, true);
  assert.ok(packetA.details.instructions.some(text => /Missing\/wrong caller-role-owner checks/.test(text)));
  assert.equal(packetA.details.staticObservationIds.includes(obsId), true);
  assert.equal(packetA.details.staticObservations.find(o => o.id === obsId).file, 'src/Vault.sol');
  const packetA2 = await tools.get('audit_hunt_lane_begin').execute('begin-a2', {
    runId, laneId: 'access-control', cwd: repo,
  }, undefined, undefined, ctxA);
  assert.equal(packetA2.details.runId, runId);
  await tools.get('audit_hunt_lane_begin').execute('begin-b', {
    runId, laneId: 'accounting-rounding', cwd: repo,
  }, undefined, undefined, ctxB);
  // Replacing a dead worker bumps the claim; the superseded worker can neither post nor report.
  const ctxC = { agent: { kind: 'sub', id: 'worker-c' } };
  const ctxD = { agent: { kind: 'sub', id: 'worker-d' } };
  await tools.get('audit_hunt_lane_begin').execute('begin-c', {
    runId, laneId: 'dos-limits', cwd: repo,
  }, undefined, undefined, ctxC);
  await tools.get('audit_hunt_lane_begin').execute('begin-d', {
    runId, laneId: 'dos-limits', cwd: repo,
  }, undefined, undefined, ctxD);
  const replacedLane = (await readAuditState(repo)).hunt.lanes.find(lane => lane.id === 'dos-limits');
  assert.equal(replacedLane.workerId, 'worker-d');
  assert.equal(replacedLane.claimVersion, 2);
  await assert.rejects(
    () => tools.get('audit_post_lead').execute('post-old', {
      title: 'Old worker lead', file: 'src/Vault.sol', line: 17, vulnClass: 'dos',
      summary: 's', impact: 'i', huntRunId: runId, laneId: 'dos-limits', cwd: repo,
    }, undefined, undefined, ctxC),
    /claim is held by another worker/,
  );
  await assert.rejects(
    () => tools.get('audit_hunt_lane_report').execute('report-old', {
      runId, laneId: 'dos-limits', status: 'failed', cwd: repo,
    }, undefined, undefined, ctxC),
    /claim is held by another worker/,
  );

  // Same 15-line bucket but different exact lines -> distinct finding IDs.
  const post = (ctx, params) => tools.get('audit_post_lead').execute('post', {
    huntRunId: runId, laneId: ctx === ctxA ? 'access-control' : 'accounting-rounding',
    file: 'src/Vault.sol', severity: 'high', cwd: repo, ...params,
  }, undefined, undefined, ctx);
  const line10 = await post(ctxA, {
    title: 'First bucket lead', line: 10, vulnClass: 'rounding',
    summary: 'line ten summary', impact: 'line ten impact', note: 'line ten note',
  });
  const line13 = await post(ctxA, {
    title: 'Second bucket lead', line: 13, vulnClass: 'rounding',
    summary: 'line thirteen summary', impact: 'line thirteen impact', note: 'line thirteen note',
  });
  assert.notEqual(line10.details.finding.id, line13.details.finding.id);
  assert.equal((await readFindings(repo)).findings.length, baselineFindings + 2);

  // Same file/exact line/vulnClass from two lanes -> one row, smoke=2, two contributions, preservation.
  const first = await post(ctxA, {
    title: 'Sweep reentrancy', line: 17, vulnClass: 'reentrancy',
    summary: 'first summary', impact: 'first impact', recommendation: 'first rec', note: 'first note',
    provenance: 'source-anchored',
  });
  assert.equal(first.details.action, 'created');
  assert.equal(first.details.finding.smoke, 1);
  const second = await post(ctxB, {
    title: 'Sweep reentrancy from lane B', line: 17, vulnClass: 'reentrancy',
    summary: 'second summary', impact: 'second impact', note: 'second note',
    provenance: 'source-anchored',
  });
  assert.equal(second.details.action, 'updated');
  const merged = second.details.finding;
  assert.equal(merged.id, first.details.finding.id);
  assert.equal(merged.smoke, 2);
  assert.equal(merged.title, 'Sweep reentrancy');
  assert.equal(merged.summary, 'first summary');
  assert.equal(merged.laneContributions.length, 2);
  assert.deepEqual(
    merged.laneContributions.map(entry => entry.laneId).sort(),
    ['access-control', 'accounting-rounding'],
  );
  assert.deepEqual(
    merged.laneContributions.map(entry => entry.summary).sort(),
    ['first summary', 'second summary'],
  );
  assert.ok(merged.notes.join('\n').includes('first note'));
  assert.ok(merged.notes.join('\n').includes('second note'));
  assert.ok(merged.lanes.includes('access-control'));
  assert.ok(merged.lanes.includes('accounting-rounding'));

  // Same lane repeat is not a new contribution and does not inflate smoke.
  const repeat = await post(ctxA, {
    title: 'Sweep reentrancy', line: 17, vulnClass: 'reentrancy',
    summary: 'first summary again', impact: 'first impact', note: 'first note',
  });
  assert.equal(repeat.details.finding.smoke, 2);
  assert.equal(repeat.details.finding.laneContributions.length, 2);

  // Hunt provenance and location gates reject before any board mutation.
  const beforeReject = baselineFindings + 3;
  assert.equal((await readFindings(repo)).findings.length, beforeReject);
  await assert.rejects(
    () => post(ctxA, { title: 'Refute attempt', line: 17, vulnClass: 'reentrancy', summary: 's', impact: 'i', provenance: 'refuted' }),
    /Stage 2 lanes submit hypotheses or cited leads; leave refutation and PoC proof to later stages/,
  );
  await assert.rejects(
    () => post(ctxA, { title: 'PoC attempt', line: 17, vulnClass: 'reentrancy', summary: 's', impact: 'i', provenance: 'poc-proven' }),
    /Stage 2 lanes submit hypotheses or cited leads; leave refutation and PoC proof to later stages/,
  );
  await assert.rejects(
    () => post(ctxA, { title: 'No line', line: 0, vulnClass: 'reentrancy', summary: 's', impact: 'i' }),
    /Stage 2 hunt leads require an exact file and positive line/,
  );
  await assert.rejects(
    () => post(ctxA, { title: 'No file', file: '', line: 17, vulnClass: 'reentrancy', summary: 's', impact: 'i' }),
    /Stage 2 hunt leads require an exact file and positive line/,
  );
  await assert.rejects(
    () => tools.get('audit_post_lead').execute('post-missing', {
      title: 'Missing fields', file: 'src/Vault.sol', line: 17, vulnClass: 'x', summary: 's',
      huntRunId: runId, laneId: 'access-control', cwd: repo,
    }, undefined, undefined, ctxA),
    /require title, summary, and impact/,
  );
  assert.equal((await readFindings(repo)).findings.length, beforeReject);

  // Situation report surfaces hunt status as a leading line.
  const status = await hunt.getHuntStatus(repo);
  const sitrep = buildSituationReport({ scope: { programName: 'Hunt Fixture' }, findings: (await readFindings(repo)).findings, huntStatus: status });
  assert.match(sitrep.split('\n')[0], new RegExp(`^Hunt: in_progress run=${runId} lanes=\\d+/9 gaps=\\d+$`));
  assert.ok(sitrep.length <= 4000);
  assert.ok(snapshot);
});

test('coverage gaps flow through two gap-closure attempts to complete or needs_attention; coverageGaps block completion', async t => {
  const { repo, obsId } = await createFixture(t);
  const skip = {
    skipComponentIds: new Set(['CMP-2']),
    skipEntryPointIds: new Set(['EP-2']),
    skipFiles: new Set(['src/Oracle.sol']),
    skipStaticObservationIds: new Set([obsId]),
    unknownInvariantIds: new Set(['INV-1']),
    unresolvedUnknownIds: new Set(['UNK-1']),
  };

  // Scenario 1: primary leaves residuals; attempt 1 covers most; attempt 2 closes everything.
  let started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  let runId = started.hunt.runId;
  assert.match(started.prompt, /Call vibe_wait on the gap-closure session, then call audit_hunt_status/);
  assert.match(started.prompt, /name "audit-gap-closure-2"/);
  let packets = await beginAllPrimary(repo, runId);
  await reportAllPrimary(repo, runId, packets, skip);
  let status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'awaiting_gap_closure');
  assert.deepEqual(status.gaps.componentIds, ['CMP-2']);
  assert.deepEqual(status.gaps.entryPointIds, ['EP-2']);
  assert.deepEqual(status.gaps.invariantIds, ['INV-1']);
  assert.deepEqual(status.gaps.unknownIds, ['UNK-1']);
  assert.deepEqual(status.gaps.files, ['src/Oracle.sol']);
  assert.deepEqual(status.gaps.staticObservationIds, [obsId]);
  assert.equal(status.remainingGapCount, 6);
  assert.equal(status.lanes.find(lane => lane.id === 'gap-closure').status, 'pending');

  // Reopening an awaiting hunt yields a gap-closure continuation prompt, not a second primary spawn.
  const resumedBeforeGap = await hunt.startHunt(repo, { approvedBy: 'warroom-human', surface: 'warroom' });
  assert.equal(resumedBeforeGap.reused, true);
  assert.equal(resumedBeforeGap.hunt.runId, runId);
  assert.match(resumedBeforeGap.prompt, /Primary lanes are terminal/);
  assert.match(resumedBeforeGap.prompt, /name: "audit-gap-closure"/);
  assert.doesNotMatch(resumedBeforeGap.prompt, /vibe_spawn once per primary lane/);

  // Gap-closure packet contains exactly the residuals, never caller-supplied lists.
  const gap1 = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-worker-1' });
  assert.equal(gap1.attempt, 1);
  assert.deepEqual(gap1.assigned.componentIds, ['CMP-2']);
  assert.deepEqual(gap1.assigned.entryPointIds, ['EP-2']);
  assert.deepEqual(gap1.assigned.invariantIds, ['INV-1']);
  assert.deepEqual(gap1.assigned.unknownIds, ['UNK-1']);
  assert.deepEqual(gap1.assigned.files, ['src/Oracle.sol']);
  assert.deepEqual(gap1.assigned.staticObservationIds, [obsId]);
  assert.deepEqual(gap1.files, ['src/Oracle.sol']);
  assert.deepEqual(gap1.staticObservationIds, [obsId]);
  assert.equal(gap1.previousReports.length, 0);

  const report1 = reportFromPacket(gap1, {
    skipStaticObservationIds: new Set([obsId]),
    notes: 'gap attempt 1 covers all but observation',
  });
  const r1 = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-worker-1', report: report1,
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'awaiting_gap_closure');
  assert.equal(r1.remainingGapCount, 1);
  assert.equal(r1.attempt, 1);
  assert.equal(r1.nextAction, 'gap');
  assert.deepEqual(r1.residual.staticObservationIds, [obsId]);
  const resumedAfterGap = await hunt.startHunt(repo, { approvedBy: 'warroom-human', surface: 'warroom' });
  assert.equal(resumedAfterGap.reused, true);
  assert.equal(resumedAfterGap.hunt.runId, runId);
  assert.match(resumedAfterGap.prompt, /Primary lanes are terminal/);
  assert.match(resumedAfterGap.prompt, /name: "audit-gap-closure-2"/);
  assert.doesNotMatch(resumedAfterGap.prompt, /vibe_spawn once per primary lane/);
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'awaiting_gap_closure');
  assert.equal(status.lanes.find(lane => lane.id === 'gap-closure').attempt, 1);

  const gap2 = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-worker-2' });
  assert.equal(gap2.attempt, 2);
  assert.deepEqual(gap2.assigned.staticObservationIds, [obsId]);
  assert.deepEqual(gap2.assigned.componentIds, []);
  assert.equal(gap2.previousReports.length, 1);
  const report2 = reportFromPacket(gap2, { notes: 'gap attempt 2 closes observation' });
  const r2 = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-worker-2', report: report2,
  });
  assert.equal(r2.status, 'complete');
  assert.equal(r2.remainingGapCount, 0);
  assert.equal(r2.nextAction, 'none');
  assert.equal(r2.attempt, 2);
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'complete');
  assert.ok(status.completedAt);
  assert.equal(status.remainingGapCount, 0);

  // Scenario 2: incomplete second report -> needs_attention with residual remaining.
  started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  runId = started.hunt.runId;
  assert.equal(started.reused, false);
  packets = await beginAllPrimary(repo, runId);
  await reportAllPrimary(repo, runId, packets, skip);
  const gapA = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-a' });
  const rA = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-a',
    report: reportFromPacket(gapA, { skipStaticObservationIds: new Set([obsId]) }),
  });
  assert.equal(rA.status, 'awaiting_gap_closure');
  assert.equal(rA.remainingGapCount, 1);
  const gapB = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-b' });
  const rB = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-b',
    report: reportFromPacket(gapB, { skipStaticObservationIds: new Set([obsId]) }),
  });
  assert.equal(rB.status, 'needs_attention');
  assert.equal(rB.remainingGapCount, 1);
  assert.equal(rB.nextAction, 'none');
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'needs_attention');
  await assert.rejects(
    () => hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-c' }),
    /already needs_attention|start a new hunt/,
  );

  // Scenario 3: coverageGaps with no remaining artifacts terminalize after attempt 1.
  started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  runId = started.hunt.runId;
  packets = await beginAllPrimary(repo, runId);
  await reportAllPrimary(repo, runId, packets, {});
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'awaiting_gap_closure');
  assert.equal(status.remainingGapCount, 0);
  const gapC = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-c' });
  const rC = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-c',
    report: reportFromPacket(gapC, { coverageGaps: [{ area: 'fuzz', detail: 'no fuzz harness available' }] }),
  });
  assert.equal(rC.status, 'needs_attention');
  assert.equal(rC.remainingGapCount, 1);
  assert.equal(rC.nextAction, 'none');
  await assert.rejects(
    () => hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-d' }),
    /already needs_attention|start a new hunt/,
  );
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'needs_attention');
  assert.ok(status.gaps.priorCoverageGaps.some(gap => gap.area === 'fuzz'));
});

test('failed primary lane items flow into gap closure and terminal hunt needs attention rather than complete', async t => {
  const { repo } = await createFixture(t);
  const started = await hunt.startHunt(repo, { approvedBy: 'desktop-ui', surface: 'desktop' });
  const runId = started.hunt.runId;
  const packets = await beginAllPrimary(repo, runId);
  for (const laneId of hunt.PRIMARY_LANE_IDS) {
    const workerId = `worker-${laneId}`;
    if (laneId === 'invariants-coverage') {
      await hunt.reportHuntLane(repo, {
        runId, laneId, workerId,
        report: {
          status: 'failed', componentsReviewed: [], entryPointsReviewed: [], filesReviewed: [],
          invariantIdsChecked: [], unknownIdsResolved: [], staticObservationIdsTriaged: [],
          postedFindingIds: [], coverageGaps: [], notes: 'worker failed before checking unknowns',
        },
      });
    } else {
      await hunt.reportHuntLane(repo, {
        runId, laneId, workerId,
        report: reportFromPacket(packets[laneId]),
      });
    }
  }
  let status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'awaiting_gap_closure');
  assert.deepEqual(status.gaps.unknownIds, ['UNK-1']);
  const gap = await hunt.beginHuntLane(repo, { runId, laneId: 'gap-closure', workerId: 'gap-failed-lane' });
  assert.deepEqual(gap.assigned.unknownIds, ['UNK-1']);
  assert.deepEqual(gap.assigned.componentIds, []);
  const closed = await hunt.reportHuntLane(repo, {
    runId, laneId: 'gap-closure', workerId: 'gap-failed-lane',
    report: reportFromPacket(gap),
  });
  assert.equal(closed.remainingGapCount, 0);
  assert.equal(closed.status, 'needs_attention');
  status = await hunt.getHuntStatus(repo);
  assert.equal(status.state, 'needs_attention');
  assert.equal(status.remainingGapCount, 0);
});

test('read-only subagent gate filters tools and blocks writes while leaving main agents unchanged', async () => {
  const { handlers, state } = await loadExtension();
  const sessionStart = handlers.get('session_start');
  const toolCall = handlers.get('tool_call');
  assert.ok(Array.isArray(sessionStart) && sessionStart.length >= 1);
  assert.ok(Array.isArray(toolCall) && toolCall.length >= 1);

  // Main agent sessions are untouched.
  await sessionStart[0]({}, { agent: { kind: 'main', id: 'main-1' } });
  assert.equal(state.active, null);
  assert.equal(await toolCall[0]({ toolName: 'write' }, { agent: { kind: 'main', id: 'main-1' } }), undefined);

  // Subagent sessions keep only read-only and audit lane tools.
  await sessionStart[0]({}, { agent: { kind: 'sub', id: 'sub-1' } });
  const active = new Set(state.active);
  for (const name of ['read', 'grep', 'glob', 'find', 'ast_grep', 'audit_situation_report',
    'audit_recon_status', 'audit_recon_get', 'audit_post_lead', 'audit_cite_check',
    'audit_hunt_status', 'audit_hunt_lane_begin', 'audit_hunt_lane_report']) {
    assert.equal(active.has(name), true, `expected ${name} to stay active for subagents`);
  }
  for (const name of ['write', 'edit', 'bash', 'task', 'eval', 'audit_recon_save',
    'audit_run_static', 'audit_run_slither', 'audit_run_poc', 'audit_export_report']) {
    assert.equal(active.has(name), false, `expected ${name} to be filtered out for subagents`);
    const verdict = await toolCall[0]({ toolName: name }, { agent: { kind: 'sub', id: 'sub-1' } });
    assert.equal(verdict?.block, true, `expected tool_call to block ${name}`);
    assert.match(verdict.reason, /read-only/);
  }
  assert.equal(await toolCall[0]({ toolName: 'read' }, { agent: { kind: 'sub', id: 'sub-1' } }), undefined);
  assert.equal(await toolCall[0]({ toolName: 'audit_hunt_lane_begin' }, { agent: { kind: 'sub', id: 'sub-1' } }), undefined);
});


