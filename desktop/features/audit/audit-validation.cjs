'use strict';

const crypto = require('node:crypto');
const {
  normalizeRelPath,
  normalizeVulnClass,
  SEVERITY_RANK,
  capSeverityForProvenance,
  withAuditLock,
} = require('./audit-schema.cjs');
const { readAuditView, readAuditState, mutateAuditState } = require('./audit-store.cjs');
const { citeCheckFinding } = require('./solidity-verify.cjs');

const VALIDATION_VERDICTS = Object.freeze(['supported', 'refuted', 'inconclusive']);
const VALIDATION_CLUSTER_RE = /^VC-[a-f0-9]{8}$/;
const MAX_REASON = 2000;
const MAX_EVIDENCE = 4000;
const MAX_VALIDATOR = 120;
const STOPWORDS = new Set([
  'contract', 'function', 'public', 'external', 'internal', 'private', 'view', 'pure',
  'returns', 'return', 'address', 'uint', 'uint256', 'bool', 'require', 'revert', 'event',
  'emit', 'memory', 'storage', 'calldata', 'mapping', 'struct', 'modifier', 'override',
  'import', 'pragma', 'solidity', 'vulnerability', 'vulnerable', 'issue', 'bug', 'finding',
  'allows', 'allow', 'attacker', 'attack', 'user', 'users', 'token', 'tokens', 'vault',
  'vaults', 'contracts', 'amount', 'amounts', 'value', 'values', 'line', 'code', 'path',
  'root', 'cause', 'impact', 'summary', 'recommendation', 'should', 'can', 'could', 'will',
  'when', 'with', 'from', 'into', 'this', 'that', 'the', 'and', 'for', 'are', 'not', 'has',
  'have', 'due',
]);

function uniqueSorted(values) {
  return [...new Set(values.filter(value => typeof value === 'string' && value))].sort();
}

function tokenizeFinding(row) {
  const text = [row?.title, row?.summary, row?.impact, row?.vulnClass, row?.enclosing?.functionName]
    .filter(value => typeof value === 'string' && value)
    .join(' ')
    .toLowerCase();
  const tokens = new Set();
  for (const token of text.match(/[a-z][a-z0-9_]{3,}/g) || []) {
    if (!STOPWORDS.has(token)) tokens.add(token);
  }
  return tokens;
}

function clusterFindings(findings) {
  const rows = (Array.isArray(findings) ? findings : [])
    .filter(row => row && typeof row === 'object' && typeof row.id === 'string' && row.id && row.source !== 'scanner');
  const parent = rows.map((_, index) => index);
  const find = index => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const tokenSets = rows.map(tokenizeFinding);
  const files = rows.map(row => normalizeRelPath(row.file || ''));
  const tokenIndex = new Map();
  tokenSets.forEach((set, index) => {
    for (const token of set) {
      const list = tokenIndex.get(token) || [];
      list.push(index);
      tokenIndex.set(token, list);
    }
  });
  const seenPairs = new Set();
  for (const list of tokenIndex.values()) {
    for (let a = 0; a < list.length; a += 1) {
      for (let b = a + 1; b < list.length; b += 1) {
        const i = Math.min(list[a], list[b]);
        const j = Math.max(list[a], list[b]);
        const key = `${i}:${j}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        const left = tokenSets[i];
        const right = tokenSets[j];
        const [small, large] = left.size <= right.size ? [left, right] : [right, left];
        let shared = 0;
        for (const token of small) if (large.has(token)) shared += 1;
        if (!shared) continue;
        const unionSize = left.size + right.size - shared;
        const jaccard = unionSize > 0 ? shared / unionSize : 0;
        const sameFile = Boolean(files[i]) && files[i] === files[j];
        if ((sameFile && shared >= 2 && jaccard >= 0.30 - 1e-9) ||
            (!sameFile && shared >= 3 && jaccard >= 0.50 - 1e-9)) {
          union(i, j);
        }
      }
    }
  }
  const groups = new Map();
  rows.forEach((row, index) => {
    const root = find(index);
    const list = groups.get(root) || [];
    list.push(row);
    groups.set(root, list);
  });
  const clusters = [];
  for (const members of groups.values()) {
    const sorted = [...members].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const findingIds = sorted.map(row => row.id);
    const clusterId = 'VC-' + crypto.createHash('sha256').update(findingIds.join('\n')).digest('hex').slice(0, 8);
    const lineValues = sorted.map(row => Number(row.line)).filter(Number.isFinite);
    const lineRange = lineValues.length ? [Math.min(...lineValues), Math.max(...lineValues)] : [0, 0];
    const representative = [...sorted].sort((a, b) => {
      const sev = (SEVERITY_RANK[b.effectiveSeverity] ?? -1) - (SEVERITY_RANK[a.effectiveSeverity] ?? -1);
      if (sev !== 0) return sev;
      const smoke = (Number(b.smoke) || 0) - (Number(a.smoke) || 0);
      if (smoke !== 0) return smoke;
      return String(a.id).localeCompare(String(b.id));
    })[0];
    const severities = sorted.map(row => row.effectiveSeverity).filter(value => Object.hasOwn(SEVERITY_RANK, value));
    const maxSeverity = severities.sort((a, b) => SEVERITY_RANK[b] - SEVERITY_RANK[a])[0] || 'info';
    const verdicts = sorted.map(row => (
      row.validation && row.validation.clusterId === clusterId && VALIDATION_VERDICTS.includes(row.validation.verdict)
        ? row.validation.verdict
        : null
    ));
    const verdict = verdicts.every(value => value && value === verdicts[0]) ? verdicts[0] : null;
    clusters.push({
      clusterId,
      findingIds,
      files: uniqueSorted(sorted.map(row => normalizeRelPath(row.file || ''))),
      functions: uniqueSorted(sorted.map(row => row.enclosing?.functionName)),
      lineRange,
      representativeId: representative.id,
      title: representative.title || '',
      vulnClasses: uniqueSorted(sorted.map(row => normalizeVulnClass(row.vulnClass))),
      maxSeverity,
      verdict,
    });
  }
  return clusters.sort((a, b) => a.clusterId.localeCompare(b.clusterId));
}

function isQueueCandidate(row) {
  return Boolean(row) && row.source !== 'scanner' && !['refuted', 'poc-compiled', 'poc-proven'].includes(row.provenance);
}

function inScopeFiles(state, cwd) {
  const snapshot = state?.recon;
  if (!snapshot || snapshot.status !== 'ready' || !Array.isArray(snapshot.inScopeFiles)) return null;
  return new Set(snapshot.inScopeFiles
    .map(entry => normalizeRelPath(typeof entry === 'string' ? entry : entry?.path || '', cwd))
    .filter(Boolean));
}

async function mechanicalFor(cwd, state, cluster, { fresh = false } = {}) {
  const rows = new Map((state?.findings?.findings || []).map(row => [row.id, row]));
  const scope = inScopeFiles(state, cwd);
  const issues = new Set();
  const freshChecks = new Map();
  for (const id of cluster.findingIds) {
    const row = rows.get(id);
    if (!row) {
      issues.add(`missing-finding:${id}`);
      continue;
    }
    const file = normalizeRelPath(row.file || '', cwd);
    if (!file) issues.add(`missing-file:${id}`);
    if (!(Number(row.line) > 0)) issues.add(`missing-line:${id}`);
    if (typeof row.summary !== 'string' || !row.summary.trim()) issues.add(`missing-summary:${id}`);
    if (typeof row.impact !== 'string' || !row.impact.trim()) issues.add(`missing-impact:${id}`);
    if (scope && file && !scope.has(file)) issues.add(`out-of-scope:${file}`);
    if (!fresh) {
      if (row.citeCheck?.verified !== true) issues.add(`missing-citation:${id}`);
      continue;
    }
    if (!row.citeCheck) issues.add(`missing-citation:${id}`);
    let check = null;
    try {
      if (file && Number(row.line) > 0) check = await citeCheckFinding(cwd, { file, line: row.line });
    } catch {
      check = null;
    }
    if (!check) {
      issues.add(`missing-citation:${id}`);
      continue;
    }
    freshChecks.set(id, check);
    if (check.verified !== true) issues.add(`citation-mismatch:${id}`);
    if (row.citeCheck) {
      if (row.citeCheck.file && normalizeRelPath(row.citeCheck.file, cwd) !== file) issues.add(`citation-mismatch:${id}`);
      if (Number(row.citeCheck.line) !== Number(row.line)) issues.add(`citation-mismatch:${id}`);
      if (row.citeCheck.fileSha256 && check.fileSha256 && row.citeCheck.fileSha256 !== check.fileSha256) {
        issues.add(`citation-mismatch:${id}`);
      }
      if (row.citeCheck.verified !== true) issues.add(`citation-mismatch:${id}`);
    }
  }
  return { mechanical: { ok: issues.size === 0, issues: [...issues].sort() }, freshChecks };
}

function queueItem(cluster, mechanical) {
  return {
    ...cluster,
    verdict: null,
    mechanical,
  };
}

async function getValidationQueue(cwd) {
  return readAuditView(cwd, async (generation, state) => {
    const candidates = (state.findings?.findings || []).filter(isQueueCandidate);
    const clusters = clusterFindings(candidates);
    const pending = [];
    for (const cluster of clusters) {
      if (cluster.verdict !== null) continue;
      const { mechanical } = await mechanicalFor(cwd, state, cluster, { fresh: false });
      pending.push(queueItem(cluster, mechanical));
    }
    return {
      ok: true,
      generation,
      totalClusters: clusters.length,
      pendingClusters: pending.length,
      clusters: pending.sort((a, b) => a.clusterId.localeCompare(b.clusterId)),
    };
  });
}

async function getValidationPacket(cwd, clusterId) {
  if (typeof clusterId !== 'string' || !VALIDATION_CLUSTER_RE.test(clusterId.trim())) {
    throw new Error('Invalid validation cluster ID.');
  }
  const id = clusterId.trim();
  return readAuditView(cwd, async (generation, state) => {
    const candidates = (state.findings?.findings || []).filter(isQueueCandidate);
    const cluster = clusterFindings(candidates).find(item => item.clusterId === id);
    if (!cluster || cluster.verdict !== null) throw new Error('Unknown or already-validated cluster.');
    const { mechanical, freshChecks } = await mechanicalFor(cwd, state, cluster, { fresh: true });
    const byId = new Map((state.findings?.findings || []).map(row => [row.id, row]));
    const findings = cluster.findingIds.map(findingId => {
      const row = byId.get(findingId);
      return {
        id: row.id,
        title: row.title,
        file: row.file,
        line: row.line,
        vulnClass: row.vulnClass,
        claimedSeverity: row.claimedSeverity,
        effectiveSeverity: row.effectiveSeverity,
        provenance: row.provenance,
        summary: row.summary || '',
        impact: row.impact || '',
        recommendation: row.recommendation || '',
        enclosing: row.enclosing || null,
        citeCheck: freshChecks.get(findingId) || row.citeCheck || null,
        notes: Array.isArray(row.notes) ? [...row.notes] : [],
      };
    });
    return {
      ok: true,
      generation,
      clusterId: id,
      mechanical,
      findings,
      instruction: 'Inspect the cited source lines and try to disprove every finding in this cluster. Record one verdict with a reason and exact evidence citation. Never create new findings here.',
    };
  });
}

function trimmedString(value, field, max) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required.`);
  const text = value.trim();
  if (text.length > max) throw new Error(`${field} exceeds ${max} characters.`);
  return text;
}

async function recordValidationVerdict(cwd, input = {}) {
  const clusterId = typeof input.clusterId === 'string' ? input.clusterId.trim() : '';
  if (!VALIDATION_CLUSTER_RE.test(clusterId)) throw new Error('Invalid validation cluster ID.');
  const verdict = input.verdict;
  if (!VALIDATION_VERDICTS.includes(verdict)) throw new Error('Invalid validation verdict.');
  const reason = trimmedString(input.reason, 'reason', MAX_REASON);
  const evidence = trimmedString(input.evidence, 'evidence', MAX_EVIDENCE);
  const validatorId = trimmedString(input.validatorId, 'validatorId', MAX_VALIDATOR);
  return withAuditLock(cwd, async () => {
    const state = await readAuditState(cwd);
    const candidates = (state.findings?.findings || []).filter(isQueueCandidate);
    const cluster = clusterFindings(candidates).find(item => item.clusterId === clusterId);
    if (!cluster || cluster.verdict !== null) throw new Error('Unknown or already-validated cluster.');
    const byId = new Map((state.findings?.findings || []).map(row => [row.id, row]));
    if (verdict === 'refuted' && cluster.findingIds.some(id => byId.get(id)?.provenance === 'poc-proven')) {
      throw new Error('Cannot refute a PoC-proven finding.');
    }
    const { mechanical } = await mechanicalFor(cwd, state, cluster, { fresh: true });
    if (verdict === 'supported' && !mechanical.ok) {
      throw new Error(`Mechanical validation failed: ${mechanical.issues.join(', ')}`);
    }
    const result = await mutateAuditState(cwd, currentState => {
      const rows = currentState.findings?.findings || [];
      const currentCluster = clusterFindings(rows.filter(isQueueCandidate)).find(item => item.clusterId === clusterId);
      if (!currentCluster || currentCluster.findingIds.join('\u0000') !== cluster.findingIds.join('\u0000')) {
        throw new Error('Validation cluster changed; refresh and retry.');
      }
      const currentById = new Map(rows.map(row => [row.id, row]));
      const now = new Date().toISOString();
      const updatedFindings = [];
      for (const id of cluster.findingIds) {
        const row = currentById.get(id);
        if (!row) throw new Error(`Finding ${id} no longer exists.`);
        const next = {
          ...row,
          rowVersion: (row.rowVersion ?? 0) + 1,
          validation: { clusterId, verdict, reason, evidence, validatorId, at: now },
          updatedAt: now,
        };
        if (verdict === 'supported') {
          if (['hypothesis', 'source-anchored'].includes(row.provenance)) {
            Object.assign(next, { provenance: 'survived' },
              capSeverityForProvenance(row.claimedSeverity || row.effectiveSeverity, 'survived'));
          }
        } else if (verdict === 'refuted') {
          Object.assign(next, { provenance: 'refuted', refutationReason: reason },
            capSeverityForProvenance(row.claimedSeverity || row.effectiveSeverity, 'refuted'));
        }
        const index = rows.findIndex(candidate => candidate.id === id);
        rows[index] = next;
        updatedFindings.push({
          id,
          provenance: next.provenance,
          effectiveSeverity: next.effectiveSeverity,
          severityCapped: next.severityCapped,
        });
      }
      return { ok: true, clusterId, verdict, findingIds: [...cluster.findingIds], updatedFindings };
    });
    const after = await readAuditState(cwd);
    return { ...result, generation: after.generation };
  });
}

module.exports = {
  VALIDATION_VERDICTS,
  tokenizeFinding,
  clusterFindings,
  getValidationQueue,
  getValidationPacket,
  recordValidationVerdict,
};
