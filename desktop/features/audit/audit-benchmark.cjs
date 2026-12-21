'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizeRelPath } = require('./audit-schema.cjs');

const CASES_DIR = path.join(__dirname, 'benchmark', 'cases');
const SEVERITY_WEIGHTS = { critical: 10, high: 5, medium: 2, low: 1, info: 0 };

async function readCaseManifest(caseDir) {
  if (typeof caseDir !== 'string' || !caseDir.trim()) throw new Error('Case directory is required.');
  const root = path.resolve(caseDir);
  let raw;
  try {
    raw = await fs.readFile(path.join(root, 'case.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error(`Missing case.json in ${root}`);
    throw err;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid case.json in ${root}: ${err.message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid case manifest in ${root}`);
  if (typeof data.id !== 'string' || !data.id.trim()) throw new Error(`Case manifest in ${root} is missing an id.`);
  if (data.kind !== 'vulnerable' && data.kind !== 'clean') throw new Error(`Case manifest in ${root} has invalid kind.`);
  if (!Array.isArray(data.truth)) data.truth = [];
  return data;
}

async function loadCase(caseDir) {
  return readCaseManifest(caseDir);
}

async function listCases() {
  let entries;
  try {
    entries = await fs.readdir(CASES_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const cases = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(CASES_DIR, entry.name);
    try {
      await fs.access(path.join(dir, 'case.json'));
    } catch (err) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    const manifest = await readCaseManifest(dir);
    cases.push({ id: manifest.id, kind: manifest.kind });
  }
  cases.sort((a, b) => a.id.localeCompare(b.id));
  return cases;
}

async function scaffoldCase(caseDir, targetDir) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) throw new Error('Target directory is required.');
  const source = path.resolve(caseDir);
  const manifest = await readCaseManifest(source);
  const target = path.resolve(targetDir);

  const targetStat = await fs.lstat(target).catch(err => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  if (targetStat) {
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
      throw new Error(`Refused non-directory scaffold target: ${target}`);
    }
    const existing = await fs.readdir(target);
    if (existing.length > 0) throw new Error(`Refused non-empty scaffold target: ${target}`);
  }

  const manifestPath = path.join(source, 'case.json');
  await fs.cp(source, target, {
    recursive: true,
    filter: src => path.resolve(src) !== manifestPath,
  });

  const auditDir = path.join(target, '.omp-audit');
  await fs.mkdir(auditDir, { recursive: true });
  const scope = {
    version: 1,
    programName: manifest.id,
    platform: 'immunefi',
    include: Array.isArray(manifest.scopeInclude) ? [...manifest.scopeInclude] : [],
    exclude: Array.isArray(manifest.scopeExclude) ? [...manifest.scopeExclude] : [],
    forkUrl: '',
    forkBlock: null,
    invariants: [],
    updatedAt: new Date().toISOString(),
  };
  await fs.writeFile(path.join(auditDir, 'scope.json'), `${JSON.stringify(scope, null, 2)}\n`, 'utf8');
  return target;
}

function findingText(finding) {
  return [finding?.title, finding?.summary, finding?.impact, finding?.vulnClass]
    .map(value => (typeof value === 'string' ? value : ''))
    .join(' ')
    .toLowerCase();
}

function truthWeight(truth) {
  const severity = typeof truth?.severity === 'string' ? truth.severity.toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(SEVERITY_WEIGHTS, severity) ? SEVERITY_WEIGHTS[severity] : 0;
}

function matchTruth(finding, truth, normalizedFile, text) {
  if (!truth || typeof truth !== 'object') return false;
  const truthFile = normalizeRelPath(typeof truth.file === 'string' ? truth.file : '');
  if (!normalizedFile || normalizedFile !== truthFile) return false;
  const line = Number(finding.line);
  if (!Number.isFinite(line)) return false;
  const start = Number(truth.lineStart);
  const end = Number(truth.lineEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || line < start || line > end) return false;
  const keywords = Array.isArray(truth.keywords) ? truth.keywords : [];
  for (const keyword of keywords) {
    if (typeof keyword !== 'string' || !keyword) continue;
    if (!text.includes(keyword.toLowerCase())) return false;
  }
  return true;
}

function selectScopedFindings(findings, huntRunId) {
  const rows = (Array.isArray(findings) ? findings : []).filter(row =>
    row && typeof row === 'object' && !Array.isArray(row) && row.source !== 'scanner');
  if (huntRunId === undefined || huntRunId === null || huntRunId === '') return rows;
  return rows.filter(row => Array.isArray(row.laneContributions) &&
    row.laneContributions.some(entry => entry && entry.huntRunId === huntRunId));
}

function ratioOrNull(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function f1From(precision, recall) {
  if (typeof precision !== 'number' || typeof recall !== 'number') return null;
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

function scoreRaw(scoped, truth) {
  const truthTotal = truth.length;
  const active = scoped.filter(row => row.provenance !== 'refuted');
  const detected = new Set();
  let truePositives = 0;

  for (const row of active) {
    const normalizedFile = normalizeRelPath(typeof row.file === 'string' ? row.file : '');
    const text = findingText(row);
    const matched = [];
    for (const entry of truth) {
      if (matchTruth(row, entry, normalizedFile, text)) matched.push(entry);
    }
    if (matched.length > 0) {
      truePositives += 1;
      for (const entry of matched) if (typeof entry.id === 'string') detected.add(entry.id);
    }
  }

  const activeFindings = active.length;
  const falsePositives = activeFindings - truePositives;
  const recall = truthTotal === 0 ? null : detected.size / truthTotal;
  const precision = activeFindings === 0 ? (truthTotal === 0 ? 1 : 0) : truePositives / activeFindings;
  const f1 = f1From(precision, recall);
  const duplicateObservations = truePositives - detected.size;
  const totalWeight = truth.reduce((sum, entry) => sum + truthWeight(entry), 0);
  const detectedWeight = truth
    .filter(entry => typeof entry.id === 'string' && detected.has(entry.id))
    .reduce((sum, entry) => sum + truthWeight(entry), 0);
  const severityWeightedCoverage = totalWeight > 0 ? detectedWeight / totalWeight : null;

  return {
    truthTotal,
    detectedTruthIds: [...detected].sort(),
    truePositives,
    falsePositives,
    activeFindings,
    duplicateObservations,
    recall,
    precision,
    f1,
    severityWeightedCoverage,
    cleanPass: activeFindings === 0,
  };
}

function scoreValidation(scoped, truth) {
  const hasValidation = scoped.some(row =>
    row.validation && typeof row.validation === 'object' && !Array.isArray(row.validation));
  if (!hasValidation) return null;

  const { clusterFindings } = require('./audit-validation.cjs');
  const clusters = clusterFindings(scoped);
  const byId = new Map(scoped.map(row => [row.id, row]));
  const truthTotal = truth.length;
  const detected = new Set();
  let supportedClusters = 0;
  let refutedClusters = 0;
  let inconclusiveClusters = 0;
  let truePositiveClusters = 0;

  for (const cluster of clusters) {
    const verdict = cluster?.verdict;
    if (verdict === 'supported') {
      supportedClusters += 1;
      const matchedIds = new Set();
      for (const id of Array.isArray(cluster.findingIds) ? cluster.findingIds : []) {
        const row = byId.get(id);
        if (!row) continue;
        const normalizedFile = normalizeRelPath(typeof row.file === 'string' ? row.file : '');
        const text = findingText(row);
        for (const entry of truth) {
          if (matchTruth(row, entry, normalizedFile, text) && typeof entry.id === 'string') {
            matchedIds.add(entry.id);
          }
        }
      }
      if (matchedIds.size > 0) {
        truePositiveClusters += 1;
        for (const id of matchedIds) detected.add(id);
      }
    } else if (verdict === 'refuted') {
      refutedClusters += 1;
    } else if (verdict === 'inconclusive') {
      inconclusiveClusters += 1;
    }
  }

  const validatedRecall = truthTotal === 0 ? null : detected.size / truthTotal;
  const validatedPrecision = supportedClusters === 0 ? 1 : truePositiveClusters / supportedClusters;
  const validatedF1 = f1From(validatedPrecision, validatedRecall);
  const verdictCount = supportedClusters + refutedClusters + inconclusiveClusters;

  return {
    candidateClusters: clusters.length,
    supportedClusters,
    refutedClusters,
    inconclusiveClusters,
    validatedRecall,
    validatedPrecision,
    validatedF1,
    rejectionRate: ratioOrNull(refutedClusters, verdictCount),
    validatedCleanPass: supportedClusters === 0,
  };
}

function scoreFindings(findings, caseData, { huntRunId } = {}) {
  const truth = Array.isArray(caseData?.truth) ? caseData.truth : [];
  const scoped = selectScopedFindings(findings, huntRunId);
  return {
    raw: scoreRaw(scoped, truth),
    validation: scoreValidation(scoped, truth),
  };
}

function diffMetrics(baseline, candidate) {
  if (baseline === undefined || baseline === null || candidate === undefined || candidate === null) return null;
  if (typeof baseline === 'number' && typeof candidate === 'number') return candidate - baseline;
  if (Array.isArray(baseline) || Array.isArray(candidate)) return null;
  if (typeof baseline === 'object' && typeof candidate === 'object') {
    const keys = new Set([...Object.keys(baseline), ...Object.keys(candidate)]);
    const delta = {};
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(baseline, key) ||
          !Object.prototype.hasOwnProperty.call(candidate, key)) {
        delta[key] = null;
        continue;
      }
      delta[key] = diffMetrics(baseline[key], candidate[key]);
    }
    return delta;
  }
  return null;
}

function compareReports(baseline, candidate) {
  return {
    baseline,
    candidate,
    delta: diffMetrics(baseline, candidate),
  };
}

module.exports = {
  CASES_DIR,
  loadCase,
  listCases,
  scaffoldCase,
  scoreFindings,
  compareReports,
};
