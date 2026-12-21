'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let storeDir;
test.before(async () => {
  storeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-validation-store-'));
  process.env.OMP_AUDIT_STORE_DIR = storeDir;
});
test.after(async () => {
  await fs.rm(storeDir, { recursive: true, force: true });
});

const {
  VALIDATION_VERDICTS,
  tokenizeFinding,
  clusterFindings,
  getValidationQueue,
  getValidationPacket,
  recordValidationVerdict,
} = require('./audit-validation.cjs');
const { isValidFindingRow, postLead, readFindings } = require('./audit-schema.cjs');
const { citeCheckFinding } = require('./solidity-verify.cjs');
const { buildPlaybookPrompt } = require('./audit-playbooks.js');

const VAULT_SOURCE = [
  'pragma solidity ^0.8.20;',
  'contract Vault {',
  '  mapping(address => uint256) balances;',
  '  function withdraw() external {',
  '    (bool ok,) = msg.sender.call{value: balances[msg.sender]}("");',
  '    require(ok);',
  '    balances[msg.sender] = 0;',
  '  }',
  '}',
  '',
].join('\n');

const ORACLE_SOURCE = [
  'pragma solidity ^0.8.20;',
  'contract Oracle {',
  '  function read() external view returns (uint256) {',
  '    return 1;',
  '  }',
  '}',
  '',
].join('\n');

async function createRepo(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-audit-validation-repo-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'Vault.sol'), VAULT_SOURCE, 'utf8');
  await fs.writeFile(path.join(repo, 'src', 'Oracle.sol'), ORACLE_SOURCE, 'utf8');
  return repo;
}

async function postCited(repo, overrides) {
  const check = await citeCheckFinding(repo, { file: overrides.file, line: overrides.line });
  return postLead(repo, {
    provenance: 'source-anchored',
    citeCheck: check,
    enclosing: check.enclosing,
    ...overrides,
  });
}

test('tokenizeFinding removes stopwords and clusterFindings groups duplicates deterministically', () => {
  const tokens = tokenizeFinding({
    title: 'Reentrancy in withdraw',
    summary: 'withdraw external call before balance reset enables reentrancy',
    impact: 'vault funds drained',
    vulnClass: 'reentrancy',
    enclosing: { functionName: 'withdraw' },
  });
  assert.equal(tokens.has('reentrancy'), true);
  assert.equal(tokens.has('withdraw'), true);
  assert.equal(tokens.has('vault'), false);

  const base = {
    source: 'manual', provenance: 'source-anchored', effectiveSeverity: 'high', smoke: 1,
    file: 'src/Vault.sol', line: 5, vulnClass: 'reentrancy', enclosing: { functionName: 'withdraw' },
  };
  const clusters = clusterFindings([
    { ...base, id: 'F-2', line: 6, title: 'Reentrancy withdraw balance bug',
      summary: 'withdraw external call before balance reset allows reentrancy drain',
      impact: 'vault funds drained' },
    { ...base, id: 'F-1', title: 'Reentrancy in withdraw',
      summary: 'withdraw external call before balance reset enables reentrancy',
      impact: 'vault funds drained' },
    { ...base, id: 'F-3', file: 'src/Oracle.sol', line: 4, vulnClass: 'oracle-manipulation',
      title: 'Oracle stale price', summary: 'Manipulated oracle price enables liquidation',
      impact: 'Borrowers liquidated unfairly', enclosing: { functionName: 'read' } },
  ]);
  assert.equal(clusters.length, 2);
  const duplicate = clusters.find(cluster => cluster.findingIds.includes('F-1'));
  const oracle = clusters.find(cluster => cluster.findingIds.includes('F-3'));
  assert.deepEqual(duplicate.findingIds, ['F-1', 'F-2']);
  assert.deepEqual(duplicate.functions, ['withdraw']);
  assert.equal(duplicate.lineRange[0], 5);
  assert.equal(duplicate.lineRange[1], 6);
  assert.equal(duplicate.verdict, null);
  assert.equal(oracle.findingIds.length, 1);
  const reversed = clusterFindings([
    { ...base, id: 'F-2', line: 6, title: 'Reentrancy withdraw balance bug',
      summary: 'withdraw external call before balance reset allows reentrancy drain', impact: 'vault funds drained' },
    { ...base, id: 'F-1', title: 'Reentrancy in withdraw',
      summary: 'withdraw external call before balance reset enables reentrancy', impact: 'vault funds drained' },
  ]);
  assert.equal(reversed[0].clusterId, duplicate.clusterId);
});

test('validation queue clusters leads, packet cites source, and verdicts update provenance and generation', async t => {
  const repo = await createRepo(t);
  const first = await postCited(repo, {
    title: 'Reentrancy in withdraw',
    file: 'src/Vault.sol', line: 5, vulnClass: 'reentrancy', severity: 'high',
    summary: 'withdraw external call before balance reset enables reentrancy',
    impact: 'vault funds drained', recommendation: 'use CEI',
  });
  const second = await postCited(repo, {
    title: 'Reentrancy withdraw balance bug',
    file: 'src/Vault.sol', line: 6, vulnClass: 'reentrancy', severity: 'high',
    summary: 'withdraw external call before balance reset allows reentrancy drain',
    impact: 'vault funds drained', recommendation: 'use CEI',
  });
  const oracle = await postCited(repo, {
    title: 'Oracle stale price',
    file: 'src/Oracle.sol', line: 4, vulnClass: 'oracle-manipulation', severity: 'medium',
    summary: 'Manipulated oracle price enables liquidation',
    impact: 'Borrowers liquidated unfairly', recommendation: 'check freshness',
  });

  assert.deepEqual(VALIDATION_VERDICTS, ['supported', 'refuted', 'inconclusive']);
  let queue = await getValidationQueue(repo);
  assert.equal(queue.ok, true);
  assert.equal(queue.totalClusters, 2);
  assert.equal(queue.pendingClusters, 2);
  const vaultCluster = queue.clusters.find(cluster => cluster.findingIds.includes(first.finding.id));
  const oracleCluster = queue.clusters.find(cluster => cluster.findingIds.includes(oracle.finding.id));
  assert.ok(vaultCluster && oracleCluster);
  assert.deepEqual(vaultCluster.findingIds, [first.finding.id, second.finding.id].sort());
  assert.equal(vaultCluster.mechanical.ok, true);
  assert.deepEqual(vaultCluster.mechanical.issues, []);

  const packet = await getValidationPacket(repo, vaultCluster.clusterId);
  assert.equal(packet.ok, true);
  assert.equal(packet.findings.length, 2);
  assert.equal(packet.findings.every(row => row.citeCheck?.verified === true), true);
  assert.match(packet.instruction, /disprove/i);

  const before = queue.generation;
  const supported = await recordValidationVerdict(repo, {
    clusterId: vaultCluster.clusterId,
    verdict: 'supported',
    reason: 'External call precedes the balance reset.',
    evidence: 'src/Vault.sol:5-7',
    validatorId: 'validator-1',
  });
  assert.equal(supported.ok, true);
  assert.equal(supported.verdict, 'supported');
  assert.ok(supported.generation > before);
  assert.deepEqual(supported.updatedFindings.map(row => row.provenance), ['survived', 'survived']);

  const rows = (await readFindings(repo)).findings;
  for (const id of vaultCluster.findingIds) {
    const row = rows.find(item => item.id === id);
    assert.equal(row.provenance, 'survived');
    assert.equal(row.validation.clusterId, vaultCluster.clusterId);
    assert.equal(row.validation.verdict, 'supported');
    assert.equal(row.validation.evidence, 'src/Vault.sol:5-7');
    assert.equal(isValidFindingRow(row), true);
  }

  queue = await getValidationQueue(repo);
  assert.equal(queue.pendingClusters, 1);
  assert.equal(queue.clusters[0].clusterId, oracleCluster.clusterId);
  const rejected = await recordValidationVerdict(repo, {
    clusterId: oracleCluster.clusterId,
    verdict: 'refuted',
    reason: 'The fixture has no oracle dependency.',
    evidence: 'src/Oracle.sol:4',
    validatorId: 'validator-2',
  });
  assert.equal(rejected.updatedFindings[0].provenance, 'refuted');
  const refutedRow = (await readFindings(repo)).findings.find(item => item.id === oracle.finding.id);
  assert.equal(refutedRow.validation.verdict, 'refuted');
  assert.match(refutedRow.refutationReason, /no oracle dependency/);
  queue = await getValidationQueue(repo);
  assert.equal(queue.pendingClusters, 0);
});

test('mechanical validation blocks supported verdicts and inconclusive preserves provenance', async t => {
  const repo = await createRepo(t);
  const uncited = await postLead(repo, {
    title: 'Uncited withdraw issue',
    file: 'src/Vault.sol', line: 5, vulnClass: 'reentrancy', severity: 'high',
    summary: 'withdraw external call before balance reset', impact: 'funds drained',
    provenance: 'source-anchored',
  });
  const queue = await getValidationQueue(repo);
  assert.equal(queue.pendingClusters, 1);
  const cluster = queue.clusters[0];
  assert.equal(cluster.mechanical.ok, false);
  assert.ok(cluster.mechanical.issues.some(issue => issue.startsWith('missing-citation:')));
  const packet = await getValidationPacket(repo, cluster.clusterId);
  assert.equal(packet.mechanical.ok, false);
  await assert.rejects(
    () => recordValidationVerdict(repo, {
      clusterId: cluster.clusterId,
      verdict: 'supported',
      reason: 'Looks real.',
      evidence: 'src/Vault.sol:5',
      validatorId: 'validator-3',
    }),
    /Mechanical validation failed/,
  );
  const inconclusive = await recordValidationVerdict(repo, {
    clusterId: cluster.clusterId,
    verdict: 'inconclusive',
    reason: 'Need a live execution environment.',
    evidence: 'src/Vault.sol:5',
    validatorId: 'validator-3',
  });
  assert.equal(inconclusive.updatedFindings[0].provenance, 'source-anchored');
  const row = (await readFindings(repo)).findings.find(item => item.id === uncited.finding.id);
  assert.equal(row.provenance, 'source-anchored');
  assert.equal(row.validation.verdict, 'inconclusive');
  assert.equal((await getValidationQueue(repo)).pendingClusters, 0);
});

test('Stage 3 prompt and managed extension expose validation tools to main agents only', async t => {
  const repo = await createRepo(t);
  await postCited(repo, {
    title: 'Reentrancy in withdraw',
    file: 'src/Vault.sol', line: 5, vulnClass: 'reentrancy', severity: 'high',
    summary: 'withdraw external call before balance reset enables reentrancy',
    impact: 'vault funds drained', recommendation: 'use CEI',
  });
  const prompt = buildPlaybookPrompt('refute', {
    scope: { include: ['src/'], exclude: [] }, scopeStatus: 'confirmed',
    reconStatus: { state: 'ready', snapshot: { snapshotId: 'R-deadbeef' } },
  });
  assert.match(prompt, /audit_validation_queue/);
  assert.match(prompt, /audit_validation_begin/);
  assert.match(prompt, /audit_validation_verdict/);
  assert.doesNotMatch(prompt, /audit_post_lead/);

  const mod = await import(pathToFileURL(path.join(__dirname, 'audit-extension.mjs')).href);
  const tools = new Map();
  const handlers = new Map();
  let active = null;
  mod.default({
    registerTool: def => { tools.set(def.name, def); },
    on: (name, fn) => {
      const list = handlers.get(name) || [];
      list.push(fn);
      handlers.set(name, list);
    },
    getAllTools: () => [...tools.keys(), 'read', 'grep', 'glob', 'find', 'ast_grep', 'write'],
    setActiveTools: async names => { active = names; },
  });
  for (const name of ['audit_validation_queue', 'audit_validation_begin', 'audit_validation_verdict']) {
    assert.equal(tools.has(name), true);
  }
  const queued = await tools.get('audit_validation_queue').execute('q1', { cwd: repo });
  assert.equal(queued.details.pendingClusters, 1);
  await handlers.get('session_start')[0]({}, { agent: { kind: 'sub', id: 'sub-validation' } });
  assert.equal(active.includes('audit_validation_queue'), false);
  assert.equal(active.includes('audit_validation_verdict'), false);
  const blocked = await handlers.get('tool_call')[0]({ toolName: 'audit_validation_verdict' }, { agent: { kind: 'sub', id: 'sub-validation' } });
  assert.equal(blocked?.block, true);
});

test('finding schema rejects malformed validation payloads', () => {
  const row = {
    id: 'F-1', provenance: 'source-anchored', title: 'x', file: 'src/Vault.sol', line: 1,
    effectiveSeverity: 'high', smoke: 1,
  };
  assert.equal(isValidFindingRow({ ...row, validation: null }), true);
  assert.equal(isValidFindingRow({
    ...row,
    validation: {
      clusterId: 'VC-deadbeef', verdict: 'supported', reason: 'ok', evidence: 'src/Vault.sol:1',
      validatorId: 'validator', at: new Date().toISOString(),
    },
  }), true);
  for (const validation of [
    { clusterId: 'bad', verdict: 'supported', reason: 'ok', evidence: 'x', validatorId: 'v', at: new Date().toISOString() },
    { clusterId: 'VC-deadbeef', verdict: 'maybe', reason: 'ok', evidence: 'x', validatorId: 'v', at: new Date().toISOString() },
    { clusterId: 'VC-deadbeef', verdict: 'supported', reason: '', evidence: 'x', validatorId: 'v', at: new Date().toISOString() },
    { clusterId: 'VC-deadbeef', verdict: 'supported', reason: 'ok', evidence: '', validatorId: 'v', at: new Date().toISOString() },
    { clusterId: 'VC-deadbeef', verdict: 'supported', reason: 'ok', evidence: 'x', validatorId: 'v', at: 'not-a-date' },
  ]) {
    assert.equal(isValidFindingRow({ ...row, validation }), false);
  }
});
