'use strict';

// Desktop IPC and loopback HTTP have different authentication. Both enter the
// same coordinator only after their transport has authenticated the caller.
const { readAuditView, readScope, readFindings, writeScope } = require('./audit-schema.cjs');
const { computeSourceRevision, getReconStatus } = require('./audit-recon.cjs');
const { runStatic, runLegacySlither, getStaticView, importAderynArtifact } = require('./audit-static.cjs');
const { getHuntStatus } = require('./audit-hunt.cjs');

function refreshMarker(generation, scopeStatus, scopeRevision, sourceRevision, sourceIncomplete) {
  return JSON.stringify([generation,scopeStatus,scopeRevision,sourceRevision,Boolean(sourceIncomplete)]);
}

async function readRefreshMarker(cwd) {
  return readAuditView(cwd, async generation => {
    const scope = await readScope(cwd);
    const source = await computeSourceRevision(cwd,scope);
    return {generation, refreshMarker:refreshMarker(generation,scope.status,scope.scopeRevision,source.sourceRevision,source.incomplete)};
  });
}

async function readState(cwd) {
  return readAuditView(cwd, async (generation) => {
    const [scope, board, reconStatus, analysis, huntStatus] = await Promise.all([
      readScope(cwd), readFindings(cwd), getReconStatus(cwd), getStaticView(cwd), getHuntStatus(cwd),
    ]);
    const committed = board.slitherReceipt || null;
    const attempt = reconStatus.slitherReceipt;
    const current = b => scope.status === 'confirmed' && !reconStatus.sourceIncomplete && b.scopeRevision === scope.scopeRevision && b.sourceRevision === reconStatus.sourceRevision;
    const latest = analysis.batches.find(b => current(b) && b.committedGeneration != null &&
      b.engines.some(e => ['success','partial'].includes(e.status))) || null;
    // Keep bounded history in each live frame, plus each engine's most recent
    // attempt and current usable receipt even when another engine is very busy.
    const selected = new Map();
    for (const b of analysis.batches.slice(0, 16)) selected.set(b.runId,b);
    for (const engine of ['slither','aderyn']) {
      const includes = b => b.engines.some(e => e.engine === engine);
      const usable = b => current(b) && b.engines.some(e => e.engine === engine && ['success','partial'].includes(e.status));
      for (const b of [analysis.batches.find(includes),analysis.batches.find(usable)]) if (b) selected.set(b.runId,b);
    }
    return {
      generation, refreshMarker: refreshMarker(generation,scope.status,scope.scopeRevision,reconStatus.sourceRevision,reconStatus.sourceIncomplete),
      scope: scope.scope, scopeStatus: scope.status, scopeExists: scope.exists,
      scopeError: scope.error || null, scopeRevision: scope.scopeRevision,
      scopeApproval: scope.approval || null, findings: board.findings,
      findingsUpdatedAt: board.updatedAt, reconStatus, huntStatus, slitherReceipt: committed,
      slitherAttempt: attempt && attempt.runId !== committed?.runId ? attempt : null,
      staticAnalysis: {latest, attempt: analysis.attempt, batches: [...selected.values()].sort((a,b) => b.runSeq - a.runSeq)},
    };
  });
}
async function approveScope(cwd, scope, approvedBy, expectedScopeRevision) {
  const saved = await writeScope(cwd, scope, { approvedBy, expectedScopeRevision });
  const now = await readScope(cwd);
  return {scope: saved, scopeStatus: now.status, scopeRevision: now.scopeRevision, scopeApproval: now.approval || null};
}
function bad(message) { return Object.assign(new Error(message), {statusCode: 400}); }
function checkRequest(input, fields) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key)))
    throw bad('Unexpected static analysis request fields.');
}
function createStaticRunGroup() {
  const active = new Map();
  return {
    run(work) {
      const controller = new AbortController();
      const running = Promise.resolve().then(() => work(controller.signal));
      active.set(controller, running);
      const forget = () => active.delete(controller);
      running.then(forget, forget);
      return running;
    },
    abort() {
      const pending = [...active];
      for (const [controller] of pending) controller.abort();
      return Promise.allSettled(pending.map(([, running]) => running));
    }
  };
}
async function startStatic(cwd, request, options) {
  checkRequest(request, ['engines','expectedScopeRevision','expectedSourceRevision','requestId','reportArtifactId']);
  return runStatic(cwd, request, options);
}
async function registerReport(cwd, request) {
  // Only user-selected file CONTENTS enter here. A path, shell flags, claims of
  // machine verification or renderer-supplied privileges are not accepted.
  checkRequest(request, ['reportText', 'attestation']);
  let binding = {};
  if (request.attestation !== undefined) {
    const a = request.attestation;
    checkRequest(a, ['expectedScopeRevision','expectedSourceRevision','manifestDigest','confirmedByHuman']);
    if (a.confirmedByHuman !== true || !['expectedScopeRevision','expectedSourceRevision','manifestDigest']
        .every(k => typeof a[k] === 'string' && /^[0-9a-f]{16,64}$/.test(a[k])))
      throw bad('Review the scope, source revision and manifest before attesting.');
    binding = {expectedScopeRevision:a.expectedScopeRevision, expectedSourceRevision:a.expectedSourceRevision,
      manifestDigest:a.manifestDigest};
  }
  if (typeof request.reportText !== 'string' || !request.reportText.length || Buffer.byteLength(request.reportText) > 2 * 1024 * 1024)
    throw bad('Choose a nonempty Aderyn JSON file of at most 2 MiB.');
  return importAderynArtifact(cwd, {reportText: request.reportText, toolVersion:'0.6.8', ...binding});
}
function registerStaticIpc({ipcMain, trusted, activeAuditCwd, stale, staticRuns=createStaticRunGroup()}) {
  for (const [channel, operation] of [
    ['omp:audit-run-static', startStatic],
    ['omp:audit-import-aderyn', registerReport],
  ]) {
    ipcMain.handle(channel, async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || request.cwd !== cwd) return stale();
      try {
        const {cwd: _cwd, ...payload} = request;
        const result = operation === startStatic ? await staticRuns.run(signal => operation(cwd, payload, {signal})) : await operation(cwd, payload);
        return {status:'ready', result};
      } catch (err) {
        return {status:'error', message:err?.message || 'Static analysis unavailable.'};
      }
    });
  }
}

module.exports = {createStaticRunGroup, registerStaticIpc, readRefreshMarker, readState, approveScope, startStatic, registerReport, runLegacySlither};
