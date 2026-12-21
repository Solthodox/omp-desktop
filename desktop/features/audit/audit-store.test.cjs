'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { readAuditState, mutateAuditState, readAuditView, exportLegacyState } = require('./audit-store.cjs');
const { readScope, writeScope, postLead, readFindings } = require('./audit-schema.cjs');
const { getReconStatus, saveReconSnapshot } = require('./audit-recon.cjs');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-sqlite-audit-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const legacy = path.join(repo, '.omp-audit');
  await fs.mkdir(legacy, { recursive: true });
  const store = path.join(dir, 'store');
  const last = process.env.OMP_AUDIT_STORE_DIR;
  process.env.OMP_AUDIT_STORE_DIR = store;
  t.after(() => { if (last === undefined) delete process.env.OMP_AUDIT_STORE_DIR; else process.env.OMP_AUDIT_STORE_DIR = last; });
  return { dir, repo, store, legacy };
}

test('legacy scope, findings, Recon, and Slither receipt migrate transactionally; old files lose authority', async t => {
  const { repo, legacy } = await workspace(t);
  const scope = { include: ['src/'], exclude: [] };
  const finding = { id: 'legacy', file: 'src/A.sol', title: 'Legacy', line: 1, provenance: 'refuted', effectiveSeverity: 'info', smoke: 2 };
  const recon = { version: 1, snapshotId: 'R-123456ab', status: 'draft', coverage: {} };
  for (const key of ['components','actors','trustBoundaries','entryPoints','externalCalls','upgradeability','invariants','unknowns','inScopeFiles','dependencyContext']) recon[key] = [];
  const receipt = { runId: 'SR-8', runSeq: 8, status: 'skipped', ranAt: '2026-01-01T00:00:00.000Z' };
  const files = { 'scope.json': scope, 'findings.json': { version: 1, findings: [finding] }, 'recon.json': recon,
    'slither-receipt.json': receipt, 'slither-seq.json': { seq: 8 } };
  for (const [name, value] of Object.entries(files)) await fs.writeFile(path.join(legacy, name), JSON.stringify(value));
  assert.equal((await readScope(repo)).status, 'proposal');
  await mutateAuditState(repo, () => {});
  const state = await readAuditState(repo);
  assert.equal(state.generation, 0);
  assert.deepEqual(state.scope, scope);
  assert.deepEqual(state.findings, files['findings.json']);
  assert.deepEqual(state.recon, recon);
  assert.deepEqual(state.slitherReceipt, receipt);
  assert.equal(state.slitherSeq, 8);
  assert.equal(state.approval, null);
  await fs.writeFile(path.join(legacy, 'findings.json'), 'corrupt export');
  assert.deepEqual((await readFindings(repo)).findings, [finding]);
  const exported = await exportLegacyState(repo);
  assert.deepEqual(exported, { generation:0, exported:['findings.json','recon.json','slither-receipt.json'] });
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(legacy,'findings.json'),'utf8')),files['findings.json']);
  assert.equal((await readAuditState(repo)).generation, 0);
});

test('a pinned view does not see concurrent commits and obsolete finding versions cannot overwrite evidence', async t => {
  const { repo } = await workspace(t);
  const row = (await postLead(repo,{title:'one',file:'src/A.sol',line:1,provenance:'hypothesis'})).finding;
  let proceed, captured;
  const released = new Promise(r => { proceed = r; });
  const started = new Promise(r => { captured = r; });
  const view = readAuditView(repo, async generation => {
    captured();
    await released;
    const state = await readFindings(repo);
    assert.equal(state.generation, generation);
    assert.equal(state.findings[0].title, 'one');
  });
  await started;
  const update = await postLead(repo,{id:row.id,title:'two',expectedRowVersion:row.rowVersion});
  proceed();
  await view;
  assert.equal(update.finding.rowVersion, row.rowVersion + 1);
  await assert.rejects(postLead(repo,{id:row.id,title:'old',expectedRowVersion:row.rowVersion}), /Finding changed/);
  assert.equal((await readFindings(repo)).findings[0].title, 'two');
});

test('filesystem scope edits are proposals; approval is tied to exact revision and publish fails closed', async t => {
  const { repo, legacy } = await workspace(t);
  const scope = { include: ['src/'] };
  await writeScope(repo, scope, { approvedBy: 'fixture human' });
  const approved = await readScope(repo);
  assert.equal(approved.status, 'confirmed');
  assert.equal(approved.approval.approvedBy, 'fixture human');
  await fs.writeFile(path.join(legacy, 'scope.json'), JSON.stringify({ include: ['contracts/'] }));
  const proposal = await readScope(repo);
  assert.equal(proposal.status, 'proposal');
  assert.equal(proposal.approval, null);
  await assert.rejects(writeScope(repo, scope, { expectedScopeRevision: approved.scopeRevision }), /Scope proposal changed/);
  const status = await getReconStatus(repo);
  assert.equal(status.state, 'blocked');
  const result = await saveReconSnapshot(repo, { publish:true, expectedScopeRevision:proposal.scopeRevision, expectedSourceRevision:status.sourceRevision });
  assert.equal(result.ok, false);
  await writeScope(repo, proposal.scope, { expectedScopeRevision: proposal.scopeRevision });
  assert.equal((await readScope(repo)).approval.scopeRevision, proposal.scopeRevision);
});

test('corrupt authoritative state and redirected SQLite files refuse legacy fallback', async t => {
  const { repo, store } = await workspace(t);
  await writeScope(repo, { include: ['src/'] });
  const filename = (await fs.readdir(store)).find(name => name.endsWith('.sqlite'));
  const full = path.join(store, filename);
  const db = new DatabaseSync(full);
  db.exec("UPDATE audit_state SET payload='{}'");
  db.close();
  await assert.rejects(mutateAuditState(repo, () => {}), /corrupt or invalid/);
  assert.equal((await readScope(repo)).status, 'invalid');
  await fs.rename(full, full + '.original');
  await assert.rejects(readAuditState(repo), /refusing legacy fallback/);
  await fs.symlink(full + '.original', full);
  await assert.rejects(readAuditState(repo), /symlinked audit database/);
});

test('concurrent SQLite writers in distinct processes serialize through durable generations', async t => {
  const { repo } = await workspace(t);
  const modulePath = require.resolve('./audit-store.cjs');
  const worker = `const {mutateAuditState}=require(process.argv[1]); (async()=>{for(let i=0;i<10;i++) await mutateAuditState(process.argv[2],s=>{s.slitherSeq++});})().catch(e=>{console.error(e);process.exitCode=1;})`;
  await Promise.all(Array.from({length:4}, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e',worker,modulePath,repo], { stdio:['ignore','ignore','pipe'] });
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(error)));
  })));
  const state = await readAuditState(repo);
  assert.equal(state.generation, 40);
  assert.equal(state.slitherSeq, 40);
});

test('a crash during staged SQLite initialization leaves no broken authority and the next approval recovers', async t => {
  const { repo, store, legacy } = await workspace(t);
  await fs.writeFile(path.join(legacy,'scope.json'),JSON.stringify({include:['src/']}));
  const mod = require.resolve('./audit-store.cjs');
  // Kill the child after the staged database has been written and verified,
  // but before it can replace the authoritative path or unwind cleanup.
  const worker = [
    "const fs=require('node:fs');",
    "const rename=fs.renameSync; fs.renameSync=(from,to)=>{if(from.endsWith('/state.sqlite'))process.exit(97);return rename(from,to);};",
    "require(process.argv[1]).mutateAuditState(process.argv[2],()=>{}).catch(e=>{console.error(e);process.exitCode=1;});"
  ].join(' ');
  const code = await new Promise((resolve,reject) => {
    const child=spawn(process.execPath,['-e',worker,mod,repo],{stdio:['ignore','ignore','inherit']});
    child.on('error',reject); child.on('close',resolve);
  });
  assert.equal(code,97);
  const names = await fs.readdir(store);
  assert.ok(names.some(name=>name.includes('.sqlite.init-')));
  assert.ok(!names.some(name=>name.endsWith('.sqlite') || name.endsWith('.migrated')));
  assert.equal((await readScope(repo)).status,'proposal');
  await writeScope(repo,{include:['src/']});
  assert.equal((await readScope(repo)).status,'confirmed');
  assert.ok((await fs.readdir(store)).some(name=>name.endsWith('.sqlite')));
});
