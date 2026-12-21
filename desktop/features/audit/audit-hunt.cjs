'use strict';

// Coordinator-owned Stage 2 Vibe Hunt state: deterministic lane planning,
// read-only lane packets, coverage/gap accounting, and stale-write rejection.
const crypto = require('node:crypto');
const { readAuditState, mutateAuditState, readAuditView } = require('./audit-store.cjs');
const { withAuditLock, readScope } = require('./audit-schema.cjs');
const { computeSourceRevision } = require('./audit-recon.cjs');

const LANE_DEFINITIONS = Object.freeze([
  {
    id: 'access-control',
    title: 'Access control, roles & signatures',
    checklist:
      'Missing/wrong caller-role-owner checks; `tx.origin`; uninitialized/initializer takeover; unprotected setters/admin actions; signature replay/malleability/nonces/deadlines/domain separator/signer recovery/permit; ERC-2771/meta-tx spoofing; role grant/revoke/renounce and 2-step ownership; pause/unpause/delegatecall authorization.',
  },
  {
    id: 'accounting-rounding',
    title: 'Accounting, shares & rounding',
    checklist:
      'Share/asset conversion and first-depositor inflation/donation; rounding direction and precision/decimals; fee-on-transfer/rebasing tokens; `totalAssets`/`totalSupply` invariants; mint/burn/caps; yield/loss accrual and dust; unchecked math/casting; internal balance vs actual balance; liquidation/health-factor arithmetic.',
  },
  {
    id: 'oracle-price',
    title: 'Oracles, pricing & flash loans',
    checklist:
      'Oracle trust/owner/staleness/roundId/decimals/sequencer; spot vs TWAP; LP price; flash-loan and same-block manipulation; zero/negative price; fallback oracle; decimal scaling; slippage/deadline; price-impact/arbitrage.',
  },
  {
    id: 'reentrancy-state',
    title: 'Reentrancy & state machines',
    checklist:
      'CEI violations; cross-function/cross-contract/read-only reentrancy; ERC-777/721/1155/677 callbacks; state transition/order flaws; request-settle-claim queues; pause/recovery; lock scope; external call before state update; reentrant upgrade/state.',
  },
  {
    id: 'external-integration',
    title: 'External calls, tokens & integrations',
    checklist:
      'Arbitrary target/`delegatecall`/selector collision; unchecked return values; non-standard ERC-20 (`USDT`, false/no return); fee/rebasing tokens; hooks/callbacks; allowance/permit race; interface/decimal mismatch; zero address/contract-vs-EOA; recipient validation; multicall/calldata handling.',
  },
  {
    id: 'upgrade-init',
    title: 'Upgradeability, proxies & initialization',
    checklist:
      'UUPS/transparent/beacon/diamond patterns; constructor/initializer double-init; `onlyProxy`/`onlyDelegateCall`; storage layout/gap/collision/namespaced slots; upgrade admin/auth; selector clashes; delegatecall target validation; migration/rollback and initialization order.',
  },
  {
    id: 'dos-limits',
    title: 'DoS, limits, loops & griefing',
    checklist:
      'Unbounded loops/arrays/strings and block-gas limits; loop reverts/failing transfers; push/pop refund griefing; `selfdestruct`/forced ETH; callback reverts blocking flows; pause/freeze/blacklist lockout; timestamp/block-number assumptions; limit underflow/overflow/bypass; queue starvation/stuck claim/retry.',
  },
  {
    id: 'invariants-coverage',
    title: 'Invariants, economics & assumptions',
    checklist:
      'Check every published invariant (`enforced-guard`, `spec-claim`, `single-contract`, `cross-contract`, `economic`) as `holds`/`violated`/`unknown` with source evidence; trust-boundary assumptions; unresolved unknowns; economic/game-theory/multi-step attacks; cross-contract composition; coverage gaps; scanner observations and refuted dead-ends.',
  },
]);

const PRIMARY_LANE_IDS = LANE_DEFINITIONS.map(def => def.id);
const GAP_LANE_ID = 'gap-closure';
const GAP_LANE_TITLE = 'Gap closure';
const GAP_CHECKLIST =
  'Cover every residual item listed in assigned: review every residual component, entry point, invariant, unknown, source file, and pinned static observation; resolve or report coverage gaps; post any concrete leads with audit_post_lead and report exact residual coverage.';

const HUNT_STATUSES = ['pending', 'in_progress', 'awaiting_gap_closure', 'complete', 'needs_attention', 'cancelled'];
const LANE_STATUSES = ['pending', 'in_progress', 'completed', 'failed'];
const REPORT_STATUSES = ['completed', 'failed'];
const INVARIANT_VERDICTS = ['holds', 'violated', 'unknown'];
const UNKNOWN_VERDICTS = ['resolved', 'unresolved', 'not-applicable'];
const APPROVED_BY = ['desktop-ui', 'warroom-human'];

const MAX_COMPONENTS = 200;
const MAX_ENTRY_POINTS = 400;
const MAX_INVARIANTS = 200;
const MAX_ACTORS = 100;
const MAX_EXTERNAL_CALLS = 300;
const MAX_UPGRADES = 100;
const MAX_UNKNOWNS = 100;
const MAX_FILES = 400;
const MAX_STATIC_OBSERVATIONS = 400;
const MAX_FINDINGS_REPORTED = 400;
const MAX_COVERAGE_GAPS = 20;
const MAX_NOTES_CHARS = 4000;

const UNIVERSAL_INSTRUCTIONS = [
  'Read every assigned file in full; never edit files or run shell commands; use only read-only/audit tools.',
  'Follow call paths across in-scope files. Use static observations and existing active leads as leads to verify, not proof. Do not repeat refuted leads unless you have new evidence.',
  'Check every assigned component, entry point, invariant, unknown, and file against your lane checklist. For every assigned invariant record holds|violated|unknown with source evidence. For every assigned static observation either triage it or list it as a coverage gap.',
  'For each candidate call audit_cite_check where appropriate and post it with audit_post_lead including huntRunId and laneId, exact file/line/vulnClass/title/summary/impact. Do not fabricate citations; if uncertain use hypothesis; never mark refuted and never claim PoC provenance.',
  'Finish by calling audit_hunt_lane_report exactly once with exact coverage arrays and postedFindingIds. If unfinished, use status "failed" and fill coverageGaps instead of silently omitting assigned items.',
].join(' ');

const obj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const nowIso = () => new Date().toISOString();
const isTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const isRevision = value => typeof value === 'string' && /^[a-f0-9]{16,64}$/.test(value);
const isHexDigest = value => typeof value === 'string' && /^[a-f0-9]{16,64}$/.test(value);
const normalizeWorkerId = value => (typeof value === 'string' ? value.trim().slice(0, 200) : '');
const uniqueSorted = values => [...new Set(values)].sort(byString);

function spanFile(span) {
  if (typeof span === 'string') return span;
  if (obj(span) && typeof span.file === 'string') return span.file;
  return '';
}

function emptyAssignments() {
  return {
    componentIds: [],
    entryPointIds: [],
    invariantIds: [],
    trustBoundaryIds: [],
    actorIds: [],
    externalCallIds: [],
    upgradeIds: [],
    unknownIds: [],
    files: [],
    staticObservationIds: [],
  };
}

function pinnedObservationIds(snapshot, staticState) {
  const ids = new Set();
  const batchIds = new Set(Array.isArray(snapshot?.staticBatchIds) ? snapshot.staticBatchIds : []);
  const observed = new Map((staticState?.observations || []).map(o => [o.id, o]));
  for (const batch of staticState?.batches || []) {
    if (!batchIds.has(batch.runId)) continue;
    for (const engine of batch.engines || []) {
      if (!['success', 'partial'].includes(engine.status)) continue;
      for (const id of engine.observationIds || []) {
        if (observed.has(id)) ids.add(id);
      }
    }
  }
  return ids;
}

function snapshotIdSets(snapshot, staticState, findingsIds = null) {
  const snap = snapshot || {};
  const files = new Set((snap.inScopeFiles || []).map(f => f?.path).filter(Boolean));
  return {
    components: new Set((snap.components || []).map(c => c.id)),
    entryPoints: new Set((snap.entryPoints || []).map(e => e.id)),
    invariants: new Set((snap.invariants || []).map(i => i.id)),
    unknownIds: new Set((snap.unknowns || []).map(u => u.id)),
    files,
    pinnedObs: pinnedObservationIds(snap, staticState),
    findings: findingsIds,
  };
}

// Deterministic planning: lexical partition guarantees every snapshot item has
// a primary owner; domain rules add secondary coverage without prose guesses.
function planLaneAssignments(snapshot, staticState) {
  const snap = snapshot || {};
  const manifest = new Set((snap.inScopeFiles || []).map(f => f?.path).filter(Boolean));
  const sets = new Map(PRIMARY_LANE_IDS.map(id => [id, {
    componentIds: new Set(), entryPointIds: new Set(), invariantIds: new Set(),
    trustBoundaryIds: new Set(), actorIds: new Set(), externalCallIds: new Set(),
    upgradeIds: new Set(), unknownIds: new Set(), files: new Set(),
  }]));

  const laneSets = id => sets.get(id);
  const addId = (laneId, key, value) => { if (typeof value === 'string' && value) laneSets(laneId)[key].add(value); };
  const addFile = (laneId, file) => { if (typeof file === 'string' && manifest.has(file)) laneSets(laneId).files.add(file); };
  const addComponent = (laneId, c) => { addId(laneId, 'componentIds', c.id); addFile(laneId, c.file); };
  const addEntry = (laneId, e) => { addId(laneId, 'entryPointIds', e.id); addFile(laneId, e.file); };
  const addExternal = (laneId, x) => { addId(laneId, 'externalCallIds', x.id); addFile(laneId, x.file); };
  const addUpgrade = (laneId, u) => { addId(laneId, 'upgradeIds', u.id); addFile(laneId, u.file); };
  const addInvariant = (laneId, inv) => { addId(laneId, 'invariantIds', inv.id); addFile(laneId, spanFile(inv.sourceSpan)); };
  const addBoundary = (laneId, tb) => { addId(laneId, 'trustBoundaryIds', tb.id); addFile(laneId, spanFile(tb.sourceSpan)); };

  const files = [...manifest].sort(byString);
  const components = [...(snap.components || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const entryPoints = [...(snap.entryPoints || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const invariants = [...(snap.invariants || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const trustBoundaries = [...(snap.trustBoundaries || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const unknowns = [...(snap.unknowns || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const actors = [...(snap.actors || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const externalCalls = [...(snap.externalCalls || [])].sort((a, b) => byString(String(a.id), String(b.id)));
  const upgradeability = [...(snap.upgradeability || [])].sort((a, b) => byString(String(a.id), String(b.id)));

  files.forEach((file, i) => addFile(PRIMARY_LANE_IDS[i % PRIMARY_LANE_IDS.length], file));
  components.forEach((c, i) => addComponent(PRIMARY_LANE_IDS[i % PRIMARY_LANE_IDS.length], c));
  entryPoints.forEach((ep, i) => addEntry(PRIMARY_LANE_IDS[i % PRIMARY_LANE_IDS.length], ep));

  const assetComponents = components.filter(c => Array.isArray(c.assetFlows) && c.assetFlows.length > 0);
  const assetFiles = new Set(assetComponents.map(c => c.file).filter(f => manifest.has(f)));
  const externalFiles = new Set(externalCalls.map(x => x.file).filter(f => manifest.has(f)));
  const upgradeFiles = new Set(upgradeability.map(u => u.file).filter(f => manifest.has(f)));
  const entryFiles = new Set(entryPoints.map(e => e.file).filter(f => manifest.has(f)));
  const accountingCategories = new Set(['enforced-guard', 'single-contract', 'cross-contract', 'economic']);

  for (const actor of actors) addId('access-control', 'actorIds', actor.id);
  for (const tb of trustBoundaries) addBoundary('access-control', tb);
  for (const ep of entryPoints) addEntry('access-control', ep);

  for (const c of assetComponents) addComponent('accounting-rounding', c);
  for (const inv of invariants) {
    if (accountingCategories.has(inv.category)) addInvariant('accounting-rounding', inv);
  }
  for (const file of assetFiles) addFile('accounting-rounding', file);
  for (const ep of entryPoints) if (assetFiles.has(ep.file)) addEntry('accounting-rounding', ep);

  for (const x of externalCalls) addExternal('oracle-price', x);
  for (const file of externalFiles) addFile('oracle-price', file);
  for (const c of components) if (externalFiles.has(c.file)) addComponent('oracle-price', c);
  for (const ep of entryPoints) if (externalFiles.has(ep.file)) addEntry('oracle-price', ep);

  for (const x of externalCalls) addExternal('reentrancy-state', x);
  for (const c of assetComponents) addComponent('reentrancy-state', c);
  for (const file of assetFiles) addFile('reentrancy-state', file);
  for (const ep of entryPoints) if (assetFiles.has(ep.file)) addEntry('reentrancy-state', ep);

  for (const x of externalCalls) addExternal('external-integration', x);
  for (const file of externalFiles) addFile('external-integration', file);
  for (const c of components) if (externalFiles.has(c.file)) addComponent('external-integration', c);
  for (const ep of entryPoints) if (externalFiles.has(ep.file)) addEntry('external-integration', ep);

  for (const u of upgradeability) addUpgrade('upgrade-init', u);
  for (const file of upgradeFiles) addFile('upgrade-init', file);
  for (const c of components) if (upgradeFiles.has(c.file)) addComponent('upgrade-init', c);
  for (const ep of entryPoints) if (upgradeFiles.has(ep.file)) addEntry('upgrade-init', ep);

  for (const ep of entryPoints) addEntry('dos-limits', ep);
  for (const file of entryFiles) addFile('dos-limits', file);
  for (const c of components) if (entryFiles.has(c.file)) addComponent('dos-limits', c);

  for (const inv of invariants) addInvariant('invariants-coverage', inv);
  for (const tb of trustBoundaries) addBoundary('invariants-coverage', tb);
  for (const unk of unknowns) addId('invariants-coverage', 'unknownIds', unk.id);
  for (const c of assetComponents) addComponent('invariants-coverage', c);
  for (const file of assetFiles) addFile('invariants-coverage', file);

  // Every lane also inherits invariants/trust boundaries anchored in its files.
  for (const laneId of PRIMARY_LANE_IDS) {
    const lane = laneSets(laneId);
    for (const inv of invariants) {
      if (!lane.invariantIds.has(inv.id) && lane.files.has(spanFile(inv.sourceSpan))) addInvariant(laneId, inv);
    }
    for (const tb of trustBoundaries) {
      if (!lane.trustBoundaryIds.has(tb.id) && lane.files.has(spanFile(tb.sourceSpan))) addBoundary(laneId, tb);
    }
  }

  const pinnedIds = pinnedObservationIds(snap, staticState);
  const pinnedObservations = (staticState?.observations || []).filter(o => pinnedIds.has(o.id));
  const out = {};
  for (const laneId of PRIMARY_LANE_IDS) {
    const lane = laneSets(laneId);
    const observationIds = new Set();
    for (const o of pinnedObservations) {
      if (lane.files.has(o.file)) observationIds.add(o.id);
    }
    out[laneId] = {
      componentIds: uniqueSorted(lane.componentIds),
      entryPointIds: uniqueSorted(lane.entryPointIds),
      invariantIds: uniqueSorted(lane.invariantIds),
      trustBoundaryIds: uniqueSorted(lane.trustBoundaryIds),
      actorIds: uniqueSorted(lane.actorIds),
      externalCallIds: uniqueSorted(lane.externalCallIds),
      upgradeIds: uniqueSorted(lane.upgradeIds),
      unknownIds: uniqueSorted(lane.unknownIds),
      files: uniqueSorted(lane.files),
      staticObservationIds: uniqueSorted(observationIds),
    };
  }
  return out;
}

function computePlanDigest(huntLike) {
  const lanes = (huntLike?.lanes || [])
    .filter(lane => lane.kind === 'primary')
    .map(lane => ({ id: lane.id, assignments: lane.assignments }));
  return sha256(JSON.stringify({
    snapshotId: huntLike?.snapshotId,
    scopeRevision: huntLike?.scopeRevision,
    sourceRevision: huntLike?.sourceRevision,
    lanes,
  })).slice(0, 16);
}

function isUniqueStringArray(value, maxItems) {
  return Array.isArray(value) && value.length <= maxItems &&
    value.every(item => typeof item === 'string' && item.length > 0) &&
    new Set(value).size === value.length;
}

function validateAssignmentsShape(assignments) {
  if (!obj(assignments)) return false;
  const limits = {
    componentIds: MAX_COMPONENTS, entryPointIds: MAX_ENTRY_POINTS, invariantIds: MAX_INVARIANTS,
    trustBoundaryIds: MAX_ACTORS, actorIds: MAX_ACTORS, externalCallIds: MAX_EXTERNAL_CALLS,
    upgradeIds: MAX_UPGRADES, unknownIds: MAX_UNKNOWNS, files: MAX_FILES,
    staticObservationIds: MAX_STATIC_OBSERVATIONS,
  };
  for (const [key, limit] of Object.entries(limits)) {
    if (!isUniqueStringArray(assignments[key], limit)) return false;
  }
  const keys = Object.keys(assignments);
  return keys.length === Object.keys(limits).length && keys.every(key => Object.hasOwn(limits, key));
}

function validateReportShape(report) {
  if (!obj(report)) return false;
  if (!REPORT_STATUSES.includes(report.status)) return false;
  if (!isTimestamp(report.submittedAt)) return false;
  if (typeof report.workerId !== 'string' || !report.workerId.trim()) return false;
  if (typeof report.notes !== 'string' || report.notes.length > MAX_NOTES_CHARS) return false;
  if (!isUniqueStringArray(report.componentsReviewed, MAX_COMPONENTS)) return false;
  if (!isUniqueStringArray(report.entryPointsReviewed, MAX_ENTRY_POINTS)) return false;
  if (!isUniqueStringArray(report.filesReviewed, MAX_FILES)) return false;
  if (!isUniqueStringArray(report.staticObservationIdsTriaged, MAX_STATIC_OBSERVATIONS)) return false;
  if (!isUniqueStringArray(report.postedFindingIds, MAX_FINDINGS_REPORTED)) return false;
  if (!Array.isArray(report.invariantIdsChecked) || report.invariantIdsChecked.length > MAX_INVARIANTS) return false;
  const invIds = new Set();
  for (const row of report.invariantIdsChecked) {
    if (!obj(row) || typeof row.id !== 'string' || !row.id || invIds.has(row.id)) return false;
    if (!INVARIANT_VERDICTS.includes(row.verdict)) return false;
    if (!isUniqueStringArray(row.findingIds, MAX_FINDINGS_REPORTED)) return false;
    invIds.add(row.id);
  }
  if (!Array.isArray(report.unknownIdsResolved) || report.unknownIdsResolved.length > MAX_UNKNOWNS) return false;
  const unkIds = new Set();
  for (const row of report.unknownIdsResolved) {
    if (!obj(row) || typeof row.id !== 'string' || !row.id || unkIds.has(row.id)) return false;
    if (!UNKNOWN_VERDICTS.includes(row.verdict)) return false;
    if (typeof row.note !== 'string' || row.note.length > MAX_NOTES_CHARS) return false;
    unkIds.add(row.id);
  }
  if (!Array.isArray(report.coverageGaps) || report.coverageGaps.length > MAX_COVERAGE_GAPS) return false;
  for (const gap of report.coverageGaps) {
    if (!obj(gap) || typeof gap.area !== 'string' || !gap.area.trim() ||
        typeof gap.detail !== 'string' || gap.detail.length > MAX_NOTES_CHARS) return false;
  }
  return true;
}

function validateHuntState(hunt, root, context = {}) {
  if (hunt === null || hunt === undefined) return;
  const fail = message => { throw new Error(`Audit hunt state is invalid: ${message}.`); };
  if (!obj(hunt)) fail('hunt must be an object');
  if (hunt.version !== 1) fail('version');
  if (!Number.isSafeInteger(hunt.runSeq) || hunt.runSeq < 1) fail('runSeq');
  if (typeof hunt.runId !== 'string' || !/^H-[a-f0-9]{8}$/.test(hunt.runId)) fail('runId');
  if (!HUNT_STATUSES.includes(hunt.status)) fail('status');
  if (hunt.canonicalRoot !== root) fail('canonicalRoot');
  if (typeof hunt.snapshotId !== 'string' || !/^R-[a-f0-9]{8}$/.test(hunt.snapshotId)) fail('snapshotId');
  if (!isRevision(hunt.scopeRevision)) fail('scopeRevision');
  if (!isRevision(hunt.sourceRevision)) fail('sourceRevision');
  if (!isHexDigest(hunt.manifestDigest)) fail('manifestDigest');
  if (!isHexDigest(hunt.planDigest)) fail('planDigest');
  if (!APPROVED_BY.includes(hunt.approvedBy)) fail('approvedBy');
  for (const key of ['approvedAt', 'createdAt', 'updatedAt']) {
    if (!isTimestamp(hunt[key])) fail(key);
  }
  if (hunt.completedAt !== null && !isTimestamp(hunt.completedAt)) fail('completedAt');
  if (!Array.isArray(hunt.lanes) || hunt.lanes.length !== PRIMARY_LANE_IDS.length + 1) fail('lanes');
  const seen = new Set();
  for (const lane of hunt.lanes) {
    if (!obj(lane)) fail('lane must be an object');
    if (lane.kind === 'primary') {
      const def = LANE_DEFINITIONS.find(item => item.id === lane.id);
      if (!def || seen.has(lane.id)) fail('primary lane id');
      if (lane.title !== def.title) fail(`${lane.id} title`);
      if (!LANE_STATUSES.includes(lane.status)) fail(`${lane.id} status`);
      if (lane.workerId !== null && typeof lane.workerId !== 'string') fail(`${lane.id} workerId`);
      if (!Number.isSafeInteger(lane.claimVersion) || lane.claimVersion < 0) fail(`${lane.id} claimVersion`);
      if (lane.startedAt !== null && !isTimestamp(lane.startedAt)) fail(`${lane.id} startedAt`);
      if (lane.completedAt !== null && !isTimestamp(lane.completedAt)) fail(`${lane.id} completedAt`);
      if (!validateAssignmentsShape(lane.assignments)) fail(`${lane.id} assignments`);
      if (!isUniqueStringArray(lane.staticObservationIds, MAX_STATIC_OBSERVATIONS)) fail(`${lane.id} staticObservationIds`);
      if (JSON.stringify(lane.staticObservationIds) !== JSON.stringify(lane.assignments.staticObservationIds)) {
        fail(`${lane.id} staticObservationIds mismatch`);
      }
      if (lane.status === 'pending' || lane.status === 'in_progress') {
        if (lane.report !== null) fail(`${lane.id} unexpected report`);
      } else {
        if (!lane.report || !validateReportShape(lane.report)) fail(`${lane.id} report`);
        if (lane.report.status !== lane.status) fail(`${lane.id} report status`);
      }
    } else if (lane.kind === 'closure') {
      if (lane.id !== GAP_LANE_ID || seen.has(lane.id)) fail('closure lane id');
      if (lane.title !== GAP_LANE_TITLE) fail('closure title');
      if (!LANE_STATUSES.includes(lane.status)) fail('closure status');
      if (![1, 2].includes(lane.attempt)) fail('closure attempt');
      if (lane.workerId !== null && typeof lane.workerId !== 'string') fail('closure workerId');
      if (lane.startedAt !== null && !isTimestamp(lane.startedAt)) fail('closure startedAt');
      if (lane.completedAt !== null && !isTimestamp(lane.completedAt)) fail('closure completedAt');
      if (!Array.isArray(lane.reports) || lane.reports.length > 2) fail('closure reports');
      for (const report of lane.reports) {
        if (!validateReportShape(report)) fail('closure report shape');
      }
      if (lane.reports.length > lane.attempt) fail('closure attempt/reports');
      if (lane.reports.length > 0 && lane.status !== 'in_progress') {
        const last = lane.reports[lane.reports.length - 1];
        if (lane.status !== last.status) fail('closure report status');
      }
      if (lane.reports.length === 0 && !['pending', 'in_progress'].includes(lane.status)) {
        fail('closure empty report status');
      }
    } else {
      fail('lane kind');
    }
    seen.add(lane.id);
  }
  for (const id of PRIMARY_LANE_IDS) if (!seen.has(id)) fail(`missing lane ${id}`);
  if (!seen.has(GAP_LANE_ID)) fail('missing gap-closure lane');
  if (computePlanDigest(hunt) !== hunt.planDigest) fail('planDigest mismatch');
  const pinned = context.pinnedSnapshot;
  if (pinned) {
    if (pinned.snapshotId !== hunt.snapshotId || pinned.scopeRevision !== hunt.scopeRevision ||
        pinned.sourceRevision !== hunt.sourceRevision || pinned.status !== 'ready') {
      fail('pinned snapshot mismatch');
    }
  }
}

function normalizeUniqueStrings(value, field, maxItems) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`Lane report "${field}" must be an array of strings.`);
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw new Error(`Lane report "${field}" entries must be non-empty strings.`);
    const trimmed = item.trim();
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  if (out.length > maxItems) throw new Error(`Lane report "${field}" exceeds ${maxItems} entries.`);
  return out;
}

function assertSubset(values, allowed, message) {
  for (const value of values) {
    if (!allowed.has(value)) throw new Error(`${message}: ${value}`);
  }
}

function normalizeReport(report, { snapshot, staticState, findingsIds, workerId, now }) {
  if (!obj(report)) throw new Error('Lane report must be an object.');
  if (!REPORT_STATUSES.includes(report.status)) throw new Error('Lane report status must be "completed" or "failed".');
  const allowed = snapshotIdSets(snapshot, staticState, findingsIds);
  const componentsReviewed = normalizeUniqueStrings(report.componentsReviewed, 'componentsReviewed', MAX_COMPONENTS);
  assertSubset(componentsReviewed, allowed.components, 'Unknown component id in report');
  const entryPointsReviewed = normalizeUniqueStrings(report.entryPointsReviewed, 'entryPointsReviewed', MAX_ENTRY_POINTS);
  assertSubset(entryPointsReviewed, allowed.entryPoints, 'Unknown entry point id in report');
  const filesReviewed = normalizeUniqueStrings(report.filesReviewed, 'filesReviewed', MAX_FILES);
  assertSubset(filesReviewed, allowed.files, 'Unknown file in report');
  const staticObservationIdsTriaged = normalizeUniqueStrings(report.staticObservationIdsTriaged, 'staticObservationIdsTriaged', MAX_STATIC_OBSERVATIONS);
  assertSubset(staticObservationIdsTriaged, allowed.pinnedObs, 'Unknown static observation id in report');
  const postedFindingIds = normalizeUniqueStrings(report.postedFindingIds, 'postedFindingIds', MAX_FINDINGS_REPORTED);
  for (const id of postedFindingIds) {
    if (!findingsIds.has(id)) throw new Error(`Reported finding id does not exist on the findings board: ${id}`);
  }
  if (report.invariantIdsChecked !== undefined && !Array.isArray(report.invariantIdsChecked)) {
    throw new Error('Lane report "invariantIdsChecked" must be an array.');
  }
  const invariantSeen = new Set();
  const invariantIdsChecked = [];
  for (const row of report.invariantIdsChecked || []) {
    if (!obj(row) || typeof row.id !== 'string' || !row.id.trim()) throw new Error('Invalid invariantIdsChecked entry.');
    const id = row.id.trim();
    if (invariantSeen.has(id)) throw new Error(`Duplicate invariant verdict for ${id}.`);
    if (!allowed.invariants.has(id)) throw new Error(`Unknown invariant id in report: ${id}`);
    if (!INVARIANT_VERDICTS.includes(row.verdict)) throw new Error(`Invalid invariant verdict for ${id}.`);
    const findingIds = normalizeUniqueStrings(row.findingIds, 'invariantIdsChecked.findingIds', MAX_FINDINGS_REPORTED);
    for (const findingId of findingIds) {
      if (!findingsIds.has(findingId)) throw new Error(`Invariant finding id does not exist on the findings board: ${findingId}`);
    }
    invariantSeen.add(id);
    invariantIdsChecked.push({ id, verdict: row.verdict, findingIds });
  }
  if (invariantIdsChecked.length > MAX_INVARIANTS) throw new Error('Too many invariant verdicts in report.');
  if (report.unknownIdsResolved !== undefined && !Array.isArray(report.unknownIdsResolved)) {
    throw new Error('Lane report "unknownIdsResolved" must be an array.');
  }
  const unknownSeen = new Set();
  const unknownIdsResolved = [];
  for (const row of report.unknownIdsResolved || []) {
    if (!obj(row) || typeof row.id !== 'string' || !row.id.trim()) throw new Error('Invalid unknownIdsResolved entry.');
    const id = row.id.trim();
    if (unknownSeen.has(id)) throw new Error(`Duplicate unknown resolution for ${id}.`);
    if (!allowed.unknownIds.has(id)) throw new Error(`Unknown unknown id in report: ${id}`);
    if (!UNKNOWN_VERDICTS.includes(row.verdict)) throw new Error(`Invalid unknown resolution verdict for ${id}.`);
    const note = typeof row.note === 'string' ? row.note.slice(0, MAX_NOTES_CHARS) : '';
    if (row.note !== undefined && typeof row.note !== 'string') throw new Error(`Invalid unknown note for ${id}.`);
    unknownSeen.add(id);
    unknownIdsResolved.push({ id, verdict: row.verdict, note });
  }
  if (unknownIdsResolved.length > MAX_UNKNOWNS) throw new Error('Too many unknown resolutions in report.');
  if (report.coverageGaps !== undefined && !Array.isArray(report.coverageGaps)) throw new Error('Lane report "coverageGaps" must be an array.');
  if ((report.coverageGaps || []).length > MAX_COVERAGE_GAPS) throw new Error(`Lane report "coverageGaps" exceeds ${MAX_COVERAGE_GAPS} entries.`);
  const coverageGaps = [];
  for (const gap of report.coverageGaps || []) {
    if (!obj(gap) || typeof gap.area !== 'string' || !gap.area.trim() || typeof gap.detail !== 'string') {
      throw new Error('Invalid coverageGaps entry.');
    }
    if (gap.detail.length > MAX_NOTES_CHARS) throw new Error('Coverage gap detail exceeds 4000 characters.');
    coverageGaps.push({ area: gap.area.trim().slice(0, 200), detail: gap.detail.trim().slice(0, MAX_NOTES_CHARS) });
  }
  if (report.notes !== undefined && typeof report.notes !== 'string') throw new Error('Lane report "notes" must be a string.');
  const notes = typeof report.notes === 'string' ? report.notes : '';
  if (notes.length > MAX_NOTES_CHARS) throw new Error('Lane report "notes" exceeds 4000 characters.');
  return {
    status: report.status,
    submittedAt: now,
    workerId,
    componentsReviewed,
    entryPointsReviewed,
    filesReviewed,
    invariantIdsChecked,
    unknownIdsResolved,
    staticObservationIdsTriaged,
    postedFindingIds,
    coverageGaps,
    notes,
  };
}

function collectReports(hunt) {
  const primary = hunt.lanes.filter(lane => lane.kind === 'primary');
  const closure = hunt.lanes.find(lane => lane.kind === 'closure');
  return [
    ...primary.map(lane => lane.report).filter(Boolean),
    ...(closure?.reports || []),
  ];
}

function computeResidualGaps(snapshot, primaryLanes, reports) {
  const snap = snapshot || {};
  const components = uniqueSorted((snap.components || []).map(c => c.id).filter(Boolean));
  const entryPoints = uniqueSorted((snap.entryPoints || []).map(e => e.id).filter(Boolean));
  const invariants = uniqueSorted((snap.invariants || []).map(i => i.id).filter(Boolean));
  const unknowns = uniqueSorted((snap.unknowns || []).map(u => u.id).filter(Boolean));
  const files = uniqueSorted((snap.inScopeFiles || []).map(f => f?.path).filter(Boolean));
  const pinnedObservationIds = uniqueSorted((primaryLanes || []).flatMap(lane =>
    Array.isArray(lane?.staticObservationIds) ? lane.staticObservationIds
      : (Array.isArray(lane?.assignments?.staticObservationIds) ? lane.assignments.staticObservationIds : [])));

  const reviewed = {
    components: new Set(), entryPoints: new Set(), files: new Set(), staticObservations: new Set(),
  };
  const invariantVerdicts = new Map();
  const unknownVerdicts = new Map();
  const gapsSeen = new Set();
  const priorCoverageGaps = [];
  for (const report of reports || []) {
    if (!obj(report)) continue;
    for (const gap of report.coverageGaps || []) {
      if (!obj(gap)) continue;
      const key = `${gap.area}\u0000${gap.detail}`;
      if (gapsSeen.has(key)) continue;
      gapsSeen.add(key);
      priorCoverageGaps.push({ area: gap.area, detail: gap.detail });
    }
    if (report.status !== 'completed') continue;
    for (const id of report.componentsReviewed || []) reviewed.components.add(id);
    for (const id of report.entryPointsReviewed || []) reviewed.entryPoints.add(id);
    for (const id of report.filesReviewed || []) reviewed.files.add(id);
    for (const id of report.staticObservationIdsTriaged || []) reviewed.staticObservations.add(id);
    for (const row of report.invariantIdsChecked || []) if (obj(row)) invariantVerdicts.set(row.id, row.verdict);
    for (const row of report.unknownIdsResolved || []) if (obj(row)) unknownVerdicts.set(row.id, row.verdict);
  }
  return {
    componentIds: components.filter(id => !reviewed.components.has(id)),
    entryPointIds: entryPoints.filter(id => !reviewed.entryPoints.has(id)),
    invariantIds: invariants.filter(id => !['holds', 'violated'].includes(invariantVerdicts.get(id))),
    unknownIds: unknowns.filter(id => !['resolved', 'not-applicable'].includes(unknownVerdicts.get(id))),
    files: files.filter(file => !reviewed.files.has(file)),
    staticObservationIds: pinnedObservationIds.filter(id => !reviewed.staticObservations.has(id)),
    priorCoverageGaps,
  };
}

function countResidual(gaps) {
  if (!obj(gaps)) return 0;
  return ['componentIds', 'entryPointIds', 'invariantIds', 'unknownIds', 'files', 'staticObservationIds', 'priorCoverageGaps']
    .reduce((total, key) => total + (Array.isArray(gaps[key]) ? gaps[key].length : 0), 0);
}

function pinnedSnapshotFor(state, hunt) {
  return state?.reconHistory?.[hunt.snapshotId] || (state?.recon?.snapshotId === hunt.snapshotId ? state.recon : state?.recon) || null;
}

function residualForHuntState(state, hunt) {
  const snapshot = pinnedSnapshotFor(state, hunt);
  const primaryLanes = hunt.lanes.filter(lane => lane.kind === 'primary');
  return computeResidualGaps(snapshot, primaryLanes, collectReports(hunt));
}

function deriveHuntStatus(hunt, residual) {
  if (hunt.status === 'cancelled') return 'cancelled';
  const primary = hunt.lanes.filter(lane => lane.kind === 'primary');
  const closure = hunt.lanes.find(lane => lane.kind === 'closure');
  const primaryTerminal = primary.every(lane => ['completed', 'failed'].includes(lane.status));
  if (!primaryTerminal) {
    return primary.some(lane => lane.status !== 'pending') ? 'in_progress' : 'pending';
  }
  const primaryFailed = primary.some(lane => lane.status === 'failed');
  const reports = closure?.reports || [];
  const residualArtifacts = countResidual({ ...(residual || {}), priorCoverageGaps: [] });
  const allReports = [ ...primary.map(lane => lane.report).filter(Boolean), ...reports ];
  const hasCoverageGaps = allReports.some(report => Array.isArray(report.coverageGaps) && report.coverageGaps.length > 0);
  const latest = reports.length ? reports[reports.length - 1] : null;
  const inProgress = closure?.status === 'in_progress';
  const attempted = reports.length;

  if (!primaryFailed && latest && latest.status === 'completed' && residualArtifacts === 0 && !hasCoverageGaps) {
    return 'complete';
  }
  if (inProgress || attempted === 0) return 'awaiting_gap_closure';
  if (primaryFailed) {
    if (attempted >= 2) return 'needs_attention';
    return residualArtifacts > 0 ? 'awaiting_gap_closure' : 'needs_attention';
  }
  if (attempted >= 2) return 'needs_attention';
  return residualArtifacts > 0 ? 'awaiting_gap_closure' : 'needs_attention';
}

function compactObservation(observation) {
  return {
    id: observation.id,
    engine: observation.engine,
    nativeRule: observation.nativeRule,
    claim: observation.claim ?? null,
    title: observation.title || observation.claim || observation.nativeRule || '',
    file: observation.file,
    line: observation.line,
    start: observation.start,
    length: observation.length,
    vulnClass: observation.vulnClass,
  };
}

function compactLead(row) {
  return {
    id: row.id,
    title: row.title,
    file: row.file,
    line: row.line,
    vulnClass: row.vulnClass,
    provenance: row.provenance,
    effectiveSeverity: row.effectiveSeverity,
    smoke: row.smoke,
  };
}

function buildLanePacket(state, hunt, lane, residual) {
  const snapshot = pinnedSnapshotFor(state, hunt) || state.recon || {};
  const closure = lane.kind === 'closure';
  const assigned = closure ? {
    componentIds: [...(residual?.componentIds || [])],
    entryPointIds: [...(residual?.entryPointIds || [])],
    invariantIds: [...(residual?.invariantIds || [])],
    trustBoundaryIds: [],
    actorIds: [],
    externalCallIds: [],
    upgradeIds: [],
    unknownIds: [...(residual?.unknownIds || [])],
    files: [...(residual?.files || [])],
    staticObservationIds: [...(residual?.staticObservationIds || [])],
    priorCoverageGaps: (residual?.priorCoverageGaps || []).map(gap => ({ ...gap })),
  } : {
    componentIds: [...lane.assignments.componentIds],
    entryPointIds: [...lane.assignments.entryPointIds],
    invariantIds: [...lane.assignments.invariantIds],
    trustBoundaryIds: [...lane.assignments.trustBoundaryIds],
    actorIds: [...lane.assignments.actorIds],
    externalCallIds: [...lane.assignments.externalCallIds],
    upgradeIds: [...lane.assignments.upgradeIds],
    unknownIds: [...lane.assignments.unknownIds],
    files: [...lane.assignments.files],
    staticObservationIds: [...lane.assignments.staticObservationIds],
  };
  const select = (list, ids, key = 'id') => {
    const wanted = new Set(ids);
    return (list || []).filter(item => wanted.has(item[key]));
  };
  const filesWanted = new Set(assigned.files);
  const files = (snapshot.inScopeFiles || []).map(f => f.path).filter(path => filesWanted.has(path)).sort(byString);
  const observationsById = new Map((state.staticAnalysis?.observations || []).map(o => [o.id, o]));
  const staticObservations = assigned.staticObservationIds
    .map(id => observationsById.get(id))
    .filter(Boolean)
    .map(compactObservation);
  const allFindings = state.findings?.findings || [];
  const activeLeads = allFindings
    .filter(row => row.provenance !== 'refuted')
    .slice(0, 200)
    .map(compactLead);
  const refutedLeads = allFindings
    .filter(row => row.provenance === 'refuted' && (filesWanted.has(row.file) || assigned.files.includes(row.file)))
    .slice(0, 100)
    .map(row => ({
      id: row.id, title: row.title, file: row.file, line: row.line,
      vulnClass: row.vulnClass, refutationReason: row.refutationReason || 'refuted',
    }));
  const definition = closure
    ? { id: GAP_LANE_ID, title: GAP_LANE_TITLE, checklist: GAP_CHECKLIST }
    : LANE_DEFINITIONS.find(item => item.id === lane.id) || { id: lane.id, title: lane.title, checklist: '' };
  const previousReports = closure
    ? (lane.reports || []).slice(-2).map(report => ({ ...report }))
    : [];
  return {
    ok: true,
    readOnly: true,
    runId: hunt.runId,
    laneId: lane.id,
    attempt: closure ? lane.attempt : null,
    snapshotId: hunt.snapshotId,
    scopeRevision: hunt.scopeRevision,
    sourceRevision: hunt.sourceRevision,
    manifestDigest: hunt.manifestDigest,
    instructions: [
      `Lane ${definition.id}: ${definition.title}. ${UNIVERSAL_INSTRUCTIONS}`,
      definition.checklist,
    ],
    assigned,
    components: select(snapshot.components, assigned.componentIds),
    actors: select(snapshot.actors, assigned.actorIds),
    trustBoundaries: select(snapshot.trustBoundaries, assigned.trustBoundaryIds),
    entryPoints: select(snapshot.entryPoints, assigned.entryPointIds),
    externalCalls: select(snapshot.externalCalls, assigned.externalCallIds),
    upgradeability: select(snapshot.upgradeability, assigned.upgradeIds),
    invariants: select(snapshot.invariants, assigned.invariantIds),
    unknowns: select(snapshot.unknowns, assigned.unknownIds),
    files,
    staticObservations,
    staticObservationIds: [...assigned.staticObservationIds],
    activeLeads,
    refutedLeads,
    previousReports,
  };
}

function huntStaleReasons(hunt, { state, scopeRes, sourceInfo }) {
  const reasons = [];
  if (hunt.canonicalRoot !== state?.canonicalRoot) reasons.push('Audit workspace changed.');
  if (!scopeRes || scopeRes.status !== 'confirmed' || scopeRes.scopeRevision !== hunt.scopeRevision) {
    reasons.push('Scope changed since the hunt started.');
  }
  if (!sourceInfo || sourceInfo.sourceRevision !== hunt.sourceRevision) {
    reasons.push('In-scope sources changed since the hunt started.');
  }
  if (sourceInfo?.incomplete) reasons.push('Source inventory is incomplete.');
  const snapshot = state?.recon;
  if (!snapshot || snapshot.snapshotId !== hunt.snapshotId || snapshot.status !== 'ready' ||
      snapshot.scopeRevision !== hunt.scopeRevision || snapshot.sourceRevision !== hunt.sourceRevision) {
    reasons.push('Recon snapshot changed or is not ready.');
  }
  const pinned = state?.reconHistory?.[hunt.snapshotId];
  if (pinned && (pinned.status !== 'ready' || pinned.scopeRevision !== hunt.scopeRevision ||
      pinned.sourceRevision !== hunt.sourceRevision)) {
    reasons.push('Pinned Recon snapshot no longer matches the hunt.');
  }
  return reasons;
}

function buildHuntPrompt(hunt, cwd) {
  const { buildHuntDirectorPrompt } = require('./audit-playbooks.js');
  return buildHuntDirectorPrompt(hunt, { cwd });
}

async function startHunt(cwd, { approvedBy, surface } = {}) {
  if (!APPROVED_BY.includes(approvedBy)) {
    throw new Error('Stage 2 Vibe Hunt requires human approval from Desktop or War Room.');
  }
  void surface;
  return withAuditLock(cwd, async () => {
    const reconStatus = await (require('./audit-recon.cjs').getReconStatus)(cwd);
    if (reconStatus.scopeStatus !== 'confirmed') {
      throw new Error('Stage 2 Vibe Hunt requires a human-approved, confirmed scope.');
    }
    if (reconStatus.state !== 'ready' || !reconStatus.snapshot || reconStatus.snapshot.status !== 'ready') {
      const reasons = Array.isArray(reconStatus.reasons) && reconStatus.reasons.length
        ? ` (${reconStatus.reasons.join(' ')})` : '';
      throw new Error(`Stage 2 Vibe Hunt requires a ready Recon snapshot${reasons}. Publish Stage 1 Recon first.`);
    }
    if (reconStatus.sourceIncomplete) throw new Error('Stage 2 Vibe Hunt requires a complete source inventory.');
    const snapshot = reconStatus.snapshot;
    if (snapshot.scopeRevision !== reconStatus.scopeRevision || snapshot.sourceRevision !== reconStatus.sourceRevision) {
      throw new Error('Stage 2 Vibe Hunt requires Recon snapshot revisions to match the current approved scope and sources.');
    }
    return mutateAuditState(cwd, state => {
      const current = state.recon;
      if (!current || current.snapshotId !== snapshot.snapshotId || current.status !== 'ready' ||
          current.scopeRevision !== reconStatus.scopeRevision || current.sourceRevision !== reconStatus.sourceRevision) {
        throw new Error('Stage 2 Vibe Hunt requires a ready Recon snapshot pinned to the current revisions.');
      }
      const existing = state.hunt;
      if (existing) {
        const matches = existing.snapshotId === snapshot.snapshotId &&
          existing.scopeRevision === snapshot.scopeRevision && existing.sourceRevision === snapshot.sourceRevision &&
          existing.canonicalRoot === state.canonicalRoot && existing.status !== 'cancelled';
        if (matches) {
          const residual = residualForHuntState(state, existing);
          const stateName = deriveHuntStatus(existing, residual);
          if (['pending', 'in_progress', 'awaiting_gap_closure'].includes(stateName)) {
            return { hunt: existing, prompt: buildHuntPrompt(existing, state.canonicalRoot), reused: true };
          }
        }
      }
      const runSeq = (Number.isSafeInteger(state.huntSeq) ? state.huntSeq : 0) + 1;
      const assignments = planLaneAssignments(snapshot, state.staticAnalysis);
      const lanes = LANE_DEFINITIONS.map(def => ({
        id: def.id,
        title: def.title,
        kind: 'primary',
        status: 'pending',
        workerId: null,
        claimVersion: 0,
        startedAt: null,
        completedAt: null,
        assignments: assignments[def.id],
        staticObservationIds: [...assignments[def.id].staticObservationIds],
        report: null,
      }));
      lanes.push({
        id: GAP_LANE_ID,
        title: GAP_LANE_TITLE,
        kind: 'closure',
        status: 'pending',
        attempt: 1,
        workerId: null,
        startedAt: null,
        completedAt: null,
        reports: [],
      });
      const planDigest = computePlanDigest({
        snapshotId: snapshot.snapshotId,
        scopeRevision: snapshot.scopeRevision,
        sourceRevision: snapshot.sourceRevision,
        lanes,
      });
      const runId = 'H-' + sha256(`${state.canonicalRoot}:${runSeq}:${snapshot.snapshotId}:${planDigest}`).slice(0, 8);
      const now = nowIso();
      const hunt = {
        version: 1,
        runSeq,
        runId,
        status: 'pending',
        canonicalRoot: state.canonicalRoot,
        snapshotId: snapshot.snapshotId,
        scopeRevision: snapshot.scopeRevision,
        sourceRevision: snapshot.sourceRevision,
        manifestDigest: reconStatus.manifestDigest,
        planDigest,
        approvedBy,
        approvedAt: now,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        lanes,
      };
      state.hunt = hunt;
      state.huntSeq = runSeq;
      return { hunt, prompt: buildHuntPrompt(hunt, state.canonicalRoot), reused: false };
    });
  });
}

function emptyHuntStatus() {
  return {
    ok: true,
    state: 'none',
    reasons: [],
    runId: null,
    runSeq: null,
    snapshotId: null,
    scopeRevision: null,
    sourceRevision: null,
    manifestDigest: null,
    planDigest: null,
    approvedBy: null,
    approvedAt: null,
    createdAt: null,
    updatedAt: null,
    completedAt: null,
    lanes: [],
    gaps: {
      componentIds: [], entryPointIds: [], invariantIds: [], unknownIds: [],
      files: [], staticObservationIds: [], priorCoverageGaps: [],
    },
    remainingGapCount: 0,
  };
}

function compactLaneStatus(lane, residual) {
  const reports = lane.kind === 'closure' ? (lane.reports || []) : (lane.report ? [lane.report] : []);
  const components = new Set();
  const entryPoints = new Set();
  const files = new Set();
  const invariants = new Set();
  const unknowns = new Set();
  const staticObservationIds = new Set();
  const postedFindingIds = new Set();
  let coverageGapsCount = 0;
  for (const report of reports) {
    for (const id of report.componentsReviewed || []) components.add(id);
    for (const id of report.entryPointsReviewed || []) entryPoints.add(id);
    for (const id of report.filesReviewed || []) files.add(id);
    for (const id of report.staticObservationIdsTriaged || []) staticObservationIds.add(id);
    for (const row of report.invariantIdsChecked || []) invariants.add(row.id);
    for (const row of report.unknownIdsResolved || []) unknowns.add(row.id);
    for (const id of report.postedFindingIds || []) postedFindingIds.add(id);
    coverageGapsCount += Array.isArray(report.coverageGaps) ? report.coverageGaps.length : 0;
  }
  let assignedCounts;
  if (lane.kind === 'primary') {
    const a = lane.assignments;
    assignedCounts = {
      components: a.componentIds.length, entryPoints: a.entryPointIds.length,
      invariants: a.invariantIds.length, unknowns: a.unknownIds.length,
      files: a.files.length, staticObservationIds: a.staticObservationIds.length,
    };
  } else {
    const gaps = residual || {};
    assignedCounts = {
      components: (gaps.componentIds || []).length, entryPoints: (gaps.entryPointIds || []).length,
      invariants: (gaps.invariantIds || []).length, unknowns: (gaps.unknownIds || []).length,
      files: (gaps.files || []).length, staticObservationIds: (gaps.staticObservationIds || []).length,
    };
  }
  return {
    id: lane.id,
    title: lane.title,
    kind: lane.kind,
    status: lane.status,
    attempt: lane.kind === 'closure' ? lane.attempt : null,
    workerId: lane.workerId,
    assignedCounts,
    reviewedCounts: {
      components: components.size, entryPoints: entryPoints.size, invariants: invariants.size,
      unknowns: unknowns.size, files: files.size, staticObservationIds: staticObservationIds.size,
    },
    postedFindingIds: uniqueSorted(postedFindingIds),
    coverageGapsCount,
  };
}

async function getHuntStatus(cwd) {
  return readAuditView(cwd, async (_generation, state) => {
    const hunt = state.hunt;
    if (!hunt) return emptyHuntStatus();
    let scopeRes = null;
    let sourceInfo = null;
    try { scopeRes = await readScope(cwd); } catch {}
    try { sourceInfo = scopeRes ? await computeSourceRevision(cwd, scopeRes) : null; } catch {}
    const reasons = huntStaleReasons(hunt, { state, scopeRes, sourceInfo });
    const stale = reasons.length > 0 && hunt.status !== 'cancelled';
    const residual = residualForHuntState(state, hunt);
    const stateName = hunt.status === 'cancelled'
      ? 'cancelled'
      : (stale ? 'stale' : deriveHuntStatus(hunt, residual));
    return {
      ok: true,
      state: stateName,
      reasons: stale ? reasons : [],
      runId: hunt.runId,
      runSeq: hunt.runSeq,
      snapshotId: hunt.snapshotId,
      scopeRevision: hunt.scopeRevision,
      sourceRevision: hunt.sourceRevision,
      manifestDigest: hunt.manifestDigest,
      planDigest: hunt.planDigest,
      approvedBy: hunt.approvedBy,
      approvedAt: hunt.approvedAt,
      createdAt: hunt.createdAt,
      updatedAt: hunt.updatedAt,
      completedAt: hunt.completedAt,
      lanes: hunt.lanes.map(lane => compactLaneStatus(lane, residual)),
      gaps: residual,
      remainingGapCount: countResidual(residual),
    };
  });
}

async function beginHuntLane(cwd, { runId, laneId, workerId } = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('runId is required.');
  if (typeof laneId !== 'string' || !laneId.trim()) throw new Error('laneId is required.');
  const worker = normalizeWorkerId(workerId);
  if (!worker) throw new Error('A lane worker ID is required.');
  return withAuditLock(cwd, async () => {
    const scopeRes = await readScope(cwd);
    let sourceInfo = null;
    try { sourceInfo = await computeSourceRevision(cwd, scopeRes); } catch {}
    return mutateAuditState(cwd, state => {
      const hunt = state.hunt;
      if (!hunt) throw new Error('No Stage 2 hunt run exists. Start one from Desktop or War Room.');
      if (hunt.runId !== runId) throw new Error('Hunt run mismatch.');
      if (hunt.status === 'cancelled') throw new Error('Hunt has been cancelled.');
      const reasons = huntStaleReasons(hunt, { state, scopeRes, sourceInfo });
      if (reasons.length) throw new Error(`Hunt is stale: ${reasons.join(' ')}`);
      const residual = residualForHuntState(state, hunt);
      const derived = deriveHuntStatus(hunt, residual);
      if (derived === 'complete' || derived === 'needs_attention') {
        throw new Error(`Hunt run is already ${derived}; start a new hunt.`);
      }
      const lane = hunt.lanes.find(item => item.id === laneId);
      if (!lane) throw new Error(`Unknown hunt lane "${laneId}".`);
      const now = nowIso();
      if (lane.kind === 'primary') {
        if (lane.status === 'completed' || lane.status === 'failed') {
          throw new Error(`Lane ${lane.id} already reported; start a new hunt or use gap closure.`);
        }
        if (lane.status === 'pending') {
          lane.status = 'in_progress';
          lane.workerId = worker;
          lane.claimVersion = (lane.claimVersion || 0) + 1;
          lane.startedAt = now;
          lane.completedAt = null;
        } else if (lane.workerId !== worker) {
          lane.workerId = worker;
          lane.claimVersion = (lane.claimVersion || 0) + 1;
          lane.startedAt = now;
          lane.completedAt = null;
          lane.report = null;
        }
      } else {
        if (derived !== 'awaiting_gap_closure') {
          throw new Error('Gap closure is not available until all primary lanes have terminal reports and gaps remain.');
        }
        if (lane.status === 'in_progress') {
          if (lane.workerId !== worker) throw new Error('Gap closure is already in progress for another worker.');
        } else {
          if ((lane.reports || []).length >= 2) throw new Error('Gap closure has already used both attempts.');
          lane.attempt = (lane.reports || []).length + 1;
          lane.status = 'in_progress';
          lane.workerId = worker;
          lane.startedAt = now;
          lane.completedAt = null;
        }
      }
      hunt.updatedAt = now;
      const nextResidual = residualForHuntState(state, hunt);
      const nextStatus = deriveHuntStatus(hunt, nextResidual);
      hunt.status = nextStatus;
      if (['complete', 'needs_attention'].includes(nextStatus) && !hunt.completedAt) hunt.completedAt = now;
      return buildLanePacket(state, hunt, lane, residual);
    });
  });
}

async function reportHuntLane(cwd, { runId, laneId, workerId, report, currentSourceRevision, currentScopeRevision } = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('runId is required.');
  if (typeof laneId !== 'string' || !laneId.trim()) throw new Error('laneId is required.');
  const worker = normalizeWorkerId(workerId);
  if (!worker) throw new Error('A lane worker ID is required.');
  return withAuditLock(cwd, async () => {
    const scopeRes = await readScope(cwd);
    let sourceInfo = null;
    try { sourceInfo = await computeSourceRevision(cwd, scopeRes); } catch {}
    return mutateAuditState(cwd, state => {
      const hunt = state.hunt;
      if (!hunt) throw new Error('No Stage 2 hunt run exists.');
      if (hunt.runId !== runId) throw new Error('Hunt run mismatch.');
      if (hunt.status === 'cancelled') throw new Error('Hunt has been cancelled.');
      const reasons = huntStaleReasons(hunt, { state, scopeRes, sourceInfo });
      if (reasons.length) throw new Error(`Hunt is stale: ${reasons.join(' ')}`);
      if (typeof currentScopeRevision === 'string' && currentScopeRevision !== hunt.scopeRevision) {
        throw new Error('Hunt is stale: caller scope revision does not match the hunt.');
      }
      if (typeof currentSourceRevision === 'string' && currentSourceRevision !== hunt.sourceRevision) {
        throw new Error('Hunt is stale: caller source revision does not match the hunt.');
      }
      const lane = hunt.lanes.find(item => item.id === laneId);
      if (!lane) throw new Error(`Unknown hunt lane "${laneId}".`);
      if (lane.workerId !== worker) throw new Error(`Lane ${laneId} claim is held by another worker.`);
      if (lane.status !== 'in_progress') throw new Error(`Lane ${laneId} is not in progress.`);
      const snapshot = pinnedSnapshotFor(state, hunt);
      const findingsIds = new Set((state.findings?.findings || []).map(row => row.id));
      const now = nowIso();
      const normalized = normalizeReport(report, {
        snapshot, staticState: state.staticAnalysis, findingsIds, workerId: worker, now,
      });
      if (lane.kind === 'primary') {
        if (lane.report) throw new Error(`Lane ${laneId} already reported; start a new hunt or use gap closure.`);
        lane.report = normalized;
        lane.status = normalized.status;
        lane.completedAt = now;
      } else {
        if ((lane.reports || []).length >= 2) throw new Error('Gap closure has already used both attempts.');
        if (lane.attempt !== (lane.reports || []).length + 1) throw new Error('Gap closure attempt mismatch.');
        lane.reports.push(normalized);
        lane.status = normalized.status;
        lane.completedAt = now;
        lane.attempt = lane.reports.length;
      }
      const residual = residualForHuntState(state, hunt);
      const nextStatus = deriveHuntStatus(hunt, residual);
      hunt.status = nextStatus;
      hunt.updatedAt = now;
      if (['complete', 'needs_attention'].includes(nextStatus)) {
        if (!hunt.completedAt) hunt.completedAt = now;
      } else {
        hunt.completedAt = null;
      }
      return {
        ok: true,
        status: nextStatus,
        remainingGapCount: countResidual(residual),
        residual,
        attempt: lane.kind === 'closure' ? lane.attempt : undefined,
        nextAction: nextStatus === 'awaiting_gap_closure' ? 'gap' : 'none',
      };
    });
  });
}

async function cancelHunt(cwd, { approvedBy, surface } = {}) {
  void approvedBy;
  void surface;
  await withAuditLock(cwd, async () => {
    await mutateAuditState(cwd, state => {
      if (!state.hunt) return;
      const now = nowIso();
      if (state.hunt.status !== 'cancelled') {
        state.hunt.status = 'cancelled';
        state.hunt.completedAt = now;
        state.hunt.updatedAt = now;
      } else if (!state.hunt.completedAt) {
        state.hunt.completedAt = now;
        state.hunt.updatedAt = now;
      }
    });
  });
  return getHuntStatus(cwd);
}

function validateHuntLead(state, { huntRunId, laneId, workerId, currentScopeRevision, currentSourceRevision } = {}) {
  const hunt = state?.hunt;
  if (!hunt) throw new Error('No Stage 2 hunt run exists.');
  if (hunt.runId !== huntRunId) throw new Error('Hunt run mismatch.');
  if (hunt.status === 'cancelled') throw new Error('Hunt has been cancelled.');
  if (typeof currentScopeRevision !== 'string' || hunt.scopeRevision !== currentScopeRevision ||
      typeof currentSourceRevision !== 'string' || hunt.sourceRevision !== currentSourceRevision) {
    throw new Error('Hunt is stale: scope or source revision changed since the hunt started.');
  }
  const snapshot = state.recon;
  if (!snapshot || snapshot.snapshotId !== hunt.snapshotId || snapshot.status !== 'ready' ||
      snapshot.scopeRevision !== hunt.scopeRevision || snapshot.sourceRevision !== hunt.sourceRevision) {
    throw new Error('Hunt is stale: Recon snapshot changed or is not ready.');
  }
  const residual = residualForHuntState(state, hunt);
  const derived = deriveHuntStatus(hunt, residual);
  if (derived === 'complete' || derived === 'needs_attention') throw new Error(`Hunt run is already ${derived}.`);
  const lane = hunt.lanes?.find(item => item.id === laneId);
  if (!lane) throw new Error(`Unknown hunt lane "${laneId}".`);
  if (lane.status !== 'in_progress') throw new Error(`Lane ${lane.id} is not in progress; begin the lane before posting leads.`);
  if (lane.workerId !== normalizeWorkerId(workerId)) throw new Error(`Lane ${lane.id} claim is held by another worker.`);
  if (lane.kind === 'closure' && derived !== 'awaiting_gap_closure') throw new Error('Gap closure is not active.');
  return lane;
}

module.exports = {
  LANE_DEFINITIONS,
  PRIMARY_LANE_IDS,
  GAP_LANE_ID,
  HUNT_STATUSES,
  planLaneAssignments,
  computePlanDigest,
  computeResidualGaps,
  countResidual,
  validateHuntState,
  startHunt,
  getHuntStatus,
  beginHuntLane,
  reportHuntLane,
  cancelHunt,
  validateHuntLead,
  buildLanePacket,
  deriveHuntStatus,
};
