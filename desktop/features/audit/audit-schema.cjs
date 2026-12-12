'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const AUDIT_DIR_NAME = '.omp-audit';
const SCOPE_FILE = 'scope.json';
const FINDINGS_FILE = 'findings.json';
const REPORTS_DIR = 'reports';

const PROVENANCE_LEVELS = [
  'poc-proven',
  'poc-compiled',
  'survived',
  'source-anchored',
  'hypothesis',
  'refuted',
];

const PROVENANCE_RANK = {
  'poc-proven': 5,
  'poc-compiled': 4,
  'survived': 3,
  'source-anchored': 2,
  'hypothesis': 1,
  'refuted': 0,
};

const SEVERITY_LEVELS = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

const PROVENANCE_SEVERITY_CAP = {
  'poc-proven': 'critical',
  'poc-compiled': 'high',
  'survived': 'high',
  'source-anchored': 'high',
  'hypothesis': 'medium',
  'refuted': 'info',
};

function normalizeRelPath(filePath, cwd) {
  if (typeof filePath !== 'string' || !filePath.trim()) return '';
  let cleaned = filePath.trim().replace(/\\/g, '/');
  if (cwd && path.isAbsolute(cleaned)) {
    const rel = path.relative(cwd, cleaned).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..')) cleaned = rel;
  }
  return cleaned.replace(/^\.\//, '');
}

function normalizeVulnClass(vulnClass) {
  if (typeof vulnClass !== 'string' || !vulnClass.trim()) return 'unspecified';
  return vulnClass
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'unspecified';
}

function normalizeProvenance(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return PROVENANCE_LEVELS.includes(v) ? v : 'hypothesis';
}

function normalizeSeverity(value) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return SEVERITY_LEVELS.includes(v) ? v : 'medium';
}

function capSeverityForProvenance(claimedSeverity, provenance) {
  const claimed = normalizeSeverity(claimedSeverity);
  const prov = normalizeProvenance(provenance);
  const cap = PROVENANCE_SEVERITY_CAP[prov] || 'medium';
  if (SEVERITY_RANK[claimed] > SEVERITY_RANK[cap]) {
    return {
      claimedSeverity: claimed,
      effectiveSeverity: cap,
      severityCapped: true,
      capReason: `Capped at ${cap} until provenance advances beyond ${prov}`,
    };
  }
  return {
    claimedSeverity: claimed,
    effectiveSeverity: claimed,
    severityCapped: false,
    capReason: null,
  };
}

function computeDedupKey(file, vulnClass, line, cwd) {
  const normFile = normalizeRelPath(file, cwd).toLowerCase();
  const normClass = normalizeVulnClass(vulnClass);
  const bucket = Math.floor(Math.max(0, Number(line) || 0) / 15);
  return `${normFile}::${normClass}::${bucket}`;
}

function auditPaths(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new TypeError('cwd must be an absolute path');
  }
  const dir = path.join(cwd, AUDIT_DIR_NAME);
  return {
    dir,
    scopeFile: path.join(dir, SCOPE_FILE),
    findingsFile: path.join(dir, FINDINGS_FILE),
    reportsDir: path.join(dir, REPORTS_DIR),
  };
}

async function ensureGitExclude(cwd) {
  const gitDir = path.join(cwd, '.git');
  try {
    const stat = await fs.lstat(gitDir);
    if (!stat.isDirectory()) return false;
    const infoDir = path.join(gitDir, 'info');
    const excludeFile = path.join(infoDir, 'exclude');
    await fs.mkdir(infoDir, { recursive: true });
    let existing = '';
    try {
      existing = await fs.readFile(excludeFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
    const lines = existing.split(/\r?\n/).map(l => l.trim());
    if (lines.includes('.omp-audit/') || lines.includes('.omp-audit')) return true;
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
    await fs.appendFile(excludeFile, `${prefix}# OMP Desktop Web3 Audit state\n.omp-audit/\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  await fs.rename(tmpPath, filePath);
}

function defaultScope() {
  return {
    version: 1,
    programName: '',
    platform: 'immunefi',
    include: ['src/', 'contracts/'],
    exclude: ['test/', 'script/', 'lib/', 'node_modules/', 'mocks/'],
    forkUrl: '',
    forkBlock: null,
    invariants: [],
    updatedAt: null,
  };
}

function sanitizeScope(input) {
  const base = defaultScope();
  const src = input && typeof input === 'object' ? input : {};
  const toList = val => Array.isArray(val)
    ? val.map(v => String(v || '').trim()).filter(Boolean)
    : typeof val === 'string'
      ? val.split(/[,\n]/).map(v => v.trim()).filter(Boolean)
      : null;
  const include = toList(src.include) ?? base.include;
  const exclude = toList(src.exclude) ?? base.exclude;
  const invariants = toList(src.invariants) ?? [];
  const platform = ['immunefi', 'code4rena', 'sherlock', 'cantina', 'generic'].includes(src.platform)
    ? src.platform
    : 'immunefi';
  const forkBlockRaw = src.forkBlock === '' || src.forkBlock === null || src.forkBlock === undefined
    ? null
    : Number(src.forkBlock);
  const forkBlock = Number.isInteger(forkBlockRaw) && forkBlockRaw > 0 ? forkBlockRaw : null;
  return {
    version: 1,
    programName: typeof src.programName === 'string' ? src.programName.trim().slice(0, 140) : '',
    platform,
    include,
    exclude,
    forkUrl: typeof src.forkUrl === 'string' ? src.forkUrl.trim().slice(0, 500) : '',
    forkBlock,
    invariants,
    updatedAt: new Date().toISOString(),
  };
}

async function readScope(cwd) {
  const { scopeFile } = auditPaths(cwd);
  try {
    const raw = await fs.readFile(scopeFile, 'utf8');
    const parsed = JSON.parse(raw);
    return { exists: true, scope: { ...defaultScope(), ...parsed } };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, scope: defaultScope() };
    return { exists: false, scope: defaultScope(), error: err.message };
  }
}

async function writeScope(cwd, scopeInput) {
  const { scopeFile } = auditPaths(cwd);
  await ensureGitExclude(cwd);
  const scope = sanitizeScope(scopeInput);
  await atomicWriteJson(scopeFile, scope);
  return scope;
}

function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const provDiff = (PROVENANCE_RANK[b.provenance] ?? 0) - (PROVENANCE_RANK[a.provenance] ?? 0);
    if (provDiff !== 0) return provDiff;
    const sevDiff = (SEVERITY_RANK[b.effectiveSeverity] ?? 0) - (SEVERITY_RANK[a.effectiveSeverity] ?? 0);
    if (sevDiff !== 0) return sevDiff;
    const smokeDiff = (Number(b.smoke) || 0) - (Number(a.smoke) || 0);
    if (smokeDiff !== 0) return smokeDiff;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

async function readFindings(cwd) {
  const { findingsFile } = auditPaths(cwd);
  try {
    const raw = await fs.readFile(findingsFile, 'utf8');
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed?.findings) ? parsed.findings : [];
    return {
      exists: true,
      version: parsed?.version || 1,
      updatedAt: parsed?.updatedAt || null,
      findings: sortFindings(list),
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      return { exists: false, version: 1, updatedAt: null, findings: [] };
    }
    return { exists: false, version: 1, updatedAt: null, findings: [], error: err.message };
  }
}

async function saveFindings(cwd, findings) {
  const { findingsFile } = auditPaths(cwd);
  await ensureGitExclude(cwd);
  const sorted = sortFindings(findings);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    findings: sorted,
  };
  await atomicWriteJson(findingsFile, payload);
  return payload;
}

function makeFindingId(dedupKey) {
  const hash = crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 8);
  return `F-${hash}`;
}

async function postLead(cwd, lead) {
  if (!lead || typeof lead !== 'object') throw new TypeError('lead must be an object');
  const title = typeof lead.title === 'string' && lead.title.trim() ? lead.title.trim() : 'Untitled finding';
  const file = normalizeRelPath(lead.file || '', cwd);
  const line = Math.max(0, Math.floor(Number(lead.line) || 0));
  const vulnClass = normalizeVulnClass(lead.vulnClass || lead.category || 'unspecified');
  const dedupKey = computeDedupKey(file, vulnClass, line, cwd);
  const now = new Date().toISOString();

  const { findings } = await readFindings(cwd);
  const existingIdx = findings.findIndex(f =>
    (lead.id && f.id === lead.id) || (file && f.dedupKey === dedupKey)
  );

  if (existingIdx >= 0) {
    const prev = findings[existingIdx];
    const incomingProv = lead.provenance ? normalizeProvenance(lead.provenance) : prev.provenance;
    // Allow explicit refutation, otherwise only advance provenance unless forceProvenance is true
    let nextProv = prev.provenance;
    if (incomingProv === 'refuted' || lead.forceProvenance) {
      nextProv = incomingProv;
    } else if ((PROVENANCE_RANK[incomingProv] ?? 0) > (PROVENANCE_RANK[prev.provenance] ?? 0)) {
      nextProv = incomingProv;
    }

    const claimed = lead.severity ? normalizeSeverity(lead.severity) : prev.claimedSeverity;
    const cap = capSeverityForProvenance(claimed, nextProv);
    const notes = Array.isArray(prev.notes) ? [...prev.notes] : [];
    const incomingNote = typeof lead.note === 'string' && lead.note.trim() ? lead.note.trim() : '';
    if (incomingNote && !notes.includes(incomingNote)) {
      notes.push(incomingNote);
    }
    const lanes = new Set(Array.isArray(prev.lanes) ? prev.lanes : []);
    if (typeof lead.lane === 'string' && lead.lane.trim()) lanes.add(lead.lane.trim());

    const updated = {
      ...prev,
      title: lead.title ? title : prev.title,
      file: file || prev.file,
      line: line || prev.line,
      vulnClass: vulnClass !== 'unspecified' ? vulnClass : prev.vulnClass,
      summary: typeof lead.summary === 'string' && lead.summary.trim() ? lead.summary.trim() : prev.summary,
      impact: typeof lead.impact === 'string' && lead.impact.trim() ? lead.impact.trim() : prev.impact,
      recommendation: typeof lead.recommendation === 'string' && lead.recommendation.trim() ? lead.recommendation.trim() : prev.recommendation,
      enclosing: lead.enclosing || prev.enclosing || null,
      provenance: nextProv,
      ...cap,
      smoke: (Number(prev.smoke) || 1) + (lead.incrementSmoke === false ? 0 : 1),
      lanes: [...lanes],
      notes: notes.slice(-12),
      citeCheck: lead.citeCheck || prev.citeCheck || null,
      poc: lead.poc ? { ...(prev.poc || {}), ...lead.poc } : (prev.poc || null),
      refutationReason: typeof lead.refutationReason === 'string' && lead.refutationReason.trim()
        ? lead.refutationReason.trim()
        : (prev.refutationReason || null),
      updatedAt: now,
    };
    findings[existingIdx] = updated;
    const saved = await saveFindings(cwd, findings);
    return { action: 'updated', finding: updated, total: saved.findings.length };
  }

  const provenance = normalizeProvenance(lead.provenance || (file && line > 0 ? 'source-anchored' : 'hypothesis'));
  const cap = capSeverityForProvenance(lead.severity || 'medium', provenance);
  const created = {
    id: lead.id || makeFindingId(dedupKey || `${title}:${now}`),
    dedupKey,
    title,
    file,
    line,
    vulnClass,
    summary: typeof lead.summary === 'string' ? lead.summary.trim() : '',
    impact: typeof lead.impact === 'string' ? lead.impact.trim() : '',
    recommendation: typeof lead.recommendation === 'string' ? lead.recommendation.trim() : '',
    enclosing: lead.enclosing || null,
    provenance,
    ...cap,
    smoke: 1,
    lanes: typeof lead.lane === 'string' && lead.lane.trim() ? [lead.lane.trim()] : [],
    notes: typeof lead.note === 'string' && lead.note.trim() ? [lead.note.trim()] : [],
    citeCheck: lead.citeCheck || null,
    poc: lead.poc || null,
    refutationReason: typeof lead.refutationReason === 'string' && lead.refutationReason.trim() ? lead.refutationReason.trim() : null,
    createdAt: now,
    updatedAt: now,
  };
  findings.push(created);
  const saved = await saveFindings(cwd, findings);
  return { action: 'created', finding: created, total: saved.findings.length };
}

function buildSituationReport({ scope, findings }, { maxChars = 4000 } = {}) {
  const list = sortFindings(Array.isArray(findings) ? findings : []);
  const counts = {};
  for (const lvl of PROVENANCE_LEVELS) counts[lvl] = 0;
  for (const f of list) counts[f.provenance] = (counts[f.provenance] || 0) + 1;

  const lines = [];
  lines.push('# Web3 Audit Situation Report');
  if (scope?.programName) lines.push(`Program: ${scope.programName} (${scope.platform || 'immunefi'})`);
  if (Array.isArray(scope?.include) && scope.include.length) {
    lines.push(`In-scope: ${scope.include.join(', ')}`);
  }
  if (Array.isArray(scope?.exclude) && scope.exclude.length) {
    lines.push(`Out-of-scope: ${scope.exclude.join(', ')}`);
  }
  if (scope?.forkBlock) lines.push(`Fork block: ${scope.forkBlock}`);
  if (Array.isArray(scope?.invariants) && scope.invariants.length) {
    lines.push(`Invariants: ${scope.invariants.slice(0, 6).join(' | ')}`);
  }

  lines.push('');
  lines.push(
    `Totals (${list.length}): ` +
    PROVENANCE_LEVELS.map(lvl => `${lvl}=${counts[lvl]}`).join(', ')
  );

  const active = list.filter(f => f.provenance !== 'refuted');
  const refuted = list.filter(f => f.provenance === 'refuted');

  if (active.length) {
    lines.push('');
    lines.push('## Active Leads (sorted by provenance, severity, smoke)');
    for (const f of active.slice(0, 20)) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'no-location';
      const capTag = f.severityCapped ? ` (capped from ${f.claimedSeverity})` : '';
      const fnTag = f.enclosing?.functionName ? ` in ${f.enclosing.functionName}()` : '';
      lines.push(
        `- [${f.id}] [${f.provenance}] [${f.effectiveSeverity.toUpperCase()}${capTag}] (smoke=${f.smoke}) ${f.title} @ ${loc}${fnTag}`
      );
      if (f.summary) lines.push(`  Summary: ${f.summary.slice(0, 180)}`);
    }
  } else {
    lines.push('');
    lines.push('No active leads posted yet. Start with recon, invariants, or Slither.');
  }

  if (refuted.length) {
    lines.push('');
    lines.push('## Refuted Dead-Ends (do not re-investigate without new evidence)');
    for (const f of refuted.slice(0, 10)) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'no-location';
      lines.push(`- [${f.id}] ${f.title} @ ${loc} — ${f.refutationReason || 'refuted'}`);
    }
  }

  let report = lines.join('\n');
  if (report.length > maxChars) {
    report = report.slice(0, Math.max(0, maxChars - 32)).trimEnd() + '\n...[truncated to 4000 chars]';
  }
  return report;
}

module.exports = {
  AUDIT_DIR_NAME,
  PROVENANCE_LEVELS,
  PROVENANCE_RANK,
  SEVERITY_LEVELS,
  SEVERITY_RANK,
  PROVENANCE_SEVERITY_CAP,
  normalizeRelPath,
  normalizeVulnClass,
  normalizeProvenance,
  normalizeSeverity,
  capSeverityForProvenance,
  computeDedupKey,
  auditPaths,
  ensureGitExclude,
  defaultScope,
  sanitizeScope,
  readScope,
  writeScope,
  sortFindings,
  readFindings,
  saveFindings,
  postLead,
  buildSituationReport,
};
