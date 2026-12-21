'use strict';

const fs = require('node:fs/promises');
const fsConstants = require('node:fs').constants;
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { readAuditState, mutateAuditState, readAuditView: pinStore } = require('./audit-store.cjs');
const proposalView = new AsyncLocalStorage();

async function readAuditView(cwd, fn) {
  return pinStore(cwd, async (generation, snapshot) => {
    const nested = proposalView.getStore();
    if (nested?.canonicalRoot === snapshot.canonicalRoot) return fn(generation, snapshot);
    const proposal = await readScopeProposal(cwd);
    return proposalView.run(proposal, () => fn(generation, snapshot));
  });
}


const AUDIT_DIR_NAME = '.omp-audit';
const SCOPE_FILE = 'scope.json';
const FINDINGS_FILE = 'findings.json';
const RECON_FILE = 'recon.json';
const SLITHER_RECEIPT_FILE = 'slither-receipt.json';
const LOCK_FILE = '.lock';
const REPORTS_DIR = 'reports';
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 10_000;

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
const VALIDATION_VERDICTS = ['supported', 'refuted', 'inconclusive'];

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

function computeLeadDedupKey(file, vulnClass, line, cwd, title, summary) {
  const normFile = normalizeRelPath(file, cwd).toLowerCase();
  const normClass = normalizeVulnClass(vulnClass);
  const exactLine = Math.floor(Number(line) || 0);
  if (normFile && exactLine > 0) return `${normFile}::${normClass}::L${exactLine}`;
  const digest = crypto.createHash('sha256')
    .update(`${String(title || '').toLowerCase()}\n${String(summary || '').toLowerCase()}`)
    .digest('hex').slice(0, 16);
  return `unlocated::${normClass}::${digest}`;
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
    reconFile: path.join(dir, RECON_FILE),
    slitherReceiptFile: path.join(dir, SLITHER_RECEIPT_FILE),
    lockFile: path.join(dir, LOCK_FILE),
    reportsDir: path.join(dir, REPORTS_DIR),
  };
}

async function canonicalizeRoot(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) {
    throw new TypeError('cwd must be an absolute path');
  }
  try {
    return await fs.realpath(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function resolveAuditDir(cwd, { create = false } = {}) {
  const canonicalRoot = await canonicalizeRoot(cwd);
  const expectedDir = path.join(canonicalRoot, AUDIT_DIR_NAME);
  try {
    const st = await fs.lstat(expectedDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error('.omp-audit must be a real directory inside the canonical workspace root (symlinks are refused).');
    }
    const real = await fs.realpath(expectedDir);
    if (path.resolve(real) !== path.resolve(expectedDir)) {
      throw new Error('.omp-audit resolves outside the canonical workspace root.');
    }
    return expectedDir;
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    if (!create) return null;
    await fs.mkdir(expectedDir, { recursive: true });
    const created = await fs.lstat(expectedDir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error('.omp-audit must be a real directory inside the canonical workspace root (symlinks are refused).');
    }
    return expectedDir;
  }
}

async function ensureSafeAuditDir(cwd) {
  return resolveAuditDir(cwd, { create: true });
}

async function readRegularText(filePath) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let handle = null;
  try {
    handle = await fs.open(filePath, flags);
    const st = await handle.stat();
    if (!st.isFile()) {
      const err = new Error('Refused non-regular or symlinked audit state file.');
      err.code = 'EINVAL';
      throw err;
    }
    return await handle.readFile({ encoding: 'utf8' });
  } catch (err) {
    if (err.code === 'ELOOP') {
      const symlinkErr = new Error('Refused non-regular or symlinked audit state file.');
      symlinkErr.code = 'EINVAL';
      throw symlinkErr;
    }
    throw err;
  } finally {
    try { await handle?.close(); } catch {}
  }
}

async function withAuditLock(cwd, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const dir = await ensureSafeAuditDir(cwd);
  const lockFile = path.join(dir, LOCK_FILE);
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(12).toString('hex');
  let handle = null;

  while (!handle) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out acquiring .omp-audit/.lock');
    }
    try {
      handle = await fs.open(lockFile, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n', 'utf8');
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const lockStat = await fs.lstat(lockFile);
        if (lockStat.isSymbolicLink() || !lockStat.isFile()) {
          throw new Error('.omp-audit/.lock must be a regular file (symlinks are refused).');
        }
        const raw = await fs.readFile(lockFile, 'utf8');
        let owner = null;
        try { owner = JSON.parse(raw); } catch {}
        const ownerAlive = owner && isProcessAlive(owner.pid);
        const stat = await fs.stat(lockFile);
        if (!ownerAlive && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          // Serialize stale-lock reclamation behind a short-lived guard. Only the guard holder
          // re-reads the lock and removes it if it is still the same dead owner.
          const guardPath = path.join(dir, '.reclaim.lock');
          let guardHandle = null;
          try {
            guardHandle = await fs.open(guardPath, 'wx');
            await guardHandle.writeFile(JSON.stringify({
              pid: process.pid,
              token: crypto.randomBytes(6).toString('hex'),
              createdAt: Date.now(),
            }) + '\n', 'utf8');
          } catch (gErr) {
            // Never auto-reclaim the guard by pathname; a crashed reclaimer leaves it for manual cleanup
            // rather than risk removing a fresh guard held by another waiter.
            if (gErr.code !== 'EEXIST') throw gErr;
          }
          if (guardHandle) {
            try {
              const st2 = await fs.lstat(lockFile);
              if (st2.isFile() && !st2.isSymbolicLink() && Date.now() - st2.mtimeMs > LOCK_STALE_MS) {
                let owner2 = null;
                try { owner2 = JSON.parse(await fs.readFile(lockFile, 'utf8')); } catch {}
                const dead2 = !owner2 || !isProcessAlive(owner2.pid);
                const sameOwner = (owner2?.token ?? null) === (owner?.token ?? null)
                  && (owner2?.pid ?? null) === (owner?.pid ?? null);
                if (dead2 && sameOwner) {
                  await fs.rm(lockFile, { force: true });
                }
              }
            } catch {}
            try { await guardHandle.close(); } catch {}
            try { await fs.rm(guardPath, { force: true }); } catch {}
            continue;
          }
        }
      } catch (checkErr) {
        if (checkErr.code === 'ENOENT') continue;
        if (Date.now() >= deadline) throw checkErr;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Timed out acquiring .omp-audit/.lock');
      await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 15 + Math.floor(Math.random() * 25))));
    }
  }

  try {
    return await fn(dir);
  } finally {
    try { await handle.close(); } catch {}
    try {
      const raw = await fs.readFile(lockFile, 'utf8');
      let owner = null;
      try { owner = JSON.parse(raw); } catch {}
      if (owner?.token === token) {
        await fs.rm(lockFile, { force: true });
      }
    } catch {
      // Lock already gone or replaced by another owner; never unlink another owner's lock.
    }
  }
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
  await fs.writeFile(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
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

function computeScopeRevision(scope) {
  const canonical = {
    version: 1,
    programName: typeof scope?.programName === 'string' ? scope.programName.trim() : '',
    platform: typeof scope?.platform === 'string' ? scope.platform : 'immunefi',
    include: Array.isArray(scope?.include) ? [...scope.include].map(s => String(s).trim()).filter(Boolean) : [],
    exclude: Array.isArray(scope?.exclude) ? [...scope.exclude].map(s => String(s).trim()).filter(Boolean) : [],
    forkUrl: typeof scope?.forkUrl === 'string' ? scope.forkUrl.trim() : '',
    forkBlock: Number.isInteger(scope?.forkBlock) && scope.forkBlock > 0 ? scope.forkBlock : null,
    invariants: Array.isArray(scope?.invariants) ? [...scope.invariants].map(s => String(s).trim()).filter(Boolean) : [],
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

function sanitizeScope(input, { preserveTimestamp = false } = {}) {
  const base = defaultScope();
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const toList = val => Array.isArray(val)
    ? val.map(v => String(v || '').trim()).filter(Boolean)
    : typeof val === 'string'
      ? val.split(/[,\n]/).map(v => v.trim()).filter(Boolean)
      : null;
  const hasInclude = Object.prototype.hasOwnProperty.call(src, 'include');
  const hasExclude = Object.prototype.hasOwnProperty.call(src, 'exclude');
  const parsedInclude = toList(src.include);
  const parsedExclude = toList(src.exclude);
  const include = hasInclude ? (parsedInclude ?? []) : base.include;
  const exclude = hasExclude ? (parsedExclude ?? []) : base.exclude;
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
    updatedAt: preserveTimestamp && typeof src.updatedAt === 'string' ? src.updatedAt : new Date().toISOString(),
  };
}

function validatePathList(value, fieldName) {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,\n]/).map(v => v.trim()).filter(Boolean)
      : null;
  if (!list) return `scope.json "${fieldName}" must be an array of paths or a comma/newline-separated string.`;
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) return `scope.json "${fieldName}" entries must be non-empty strings.`;
    const norm = item.trim().replace(/\\/g, '/');
    if (norm.startsWith('/') || /^[A-Za-z]:\//.test(norm) || norm.split('/').includes('..')) {
      return `scope.json "${fieldName}" entry "${item}" must be a normalized project-relative path.`;
    }
  }
  return null;
}

function validateScopePayload(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'scope.json must be a JSON object.';
  }
  if (!Object.prototype.hasOwnProperty.call(parsed, 'include')) {
    return 'scope.json must declare an "include" path list (use [] for explicitly empty).';
  }
  const includeErr = validatePathList(parsed.include, 'include');
  if (includeErr) return includeErr;
  if (Object.prototype.hasOwnProperty.call(parsed, 'exclude')) {
    const excludeErr = validatePathList(parsed.exclude, 'exclude');
    if (excludeErr) return excludeErr;
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'invariants')) {
    const inv = parsed.invariants;
    const okList = typeof inv === 'string' || (Array.isArray(inv) && inv.every(v => typeof v === 'string'));
    if (!okList) return 'scope.json "invariants" must be an array of strings or a comma/newline-separated string.';
  }
  return null;
}

async function readScopeProposal(cwd) {
  const canonicalRoot = await canonicalizeRoot(cwd);
  try {
    const dir = await resolveAuditDir(cwd, { create: false });
    if (!dir) {
      const scope = defaultScope();
      return {
        exists: false,
        valid: false,
        status: 'missing',
        scope,
        scopeRevision: null,
        canonicalRoot,
      };
    }
    const scopeFile = path.join(dir, SCOPE_FILE);
    const raw = await readRegularText(scopeFile);
    const parsed = JSON.parse(raw);
    const validationError = validateScopePayload(parsed);
    if (validationError) {
      const emptyScope = { ...defaultScope(), include: [] };
      return {
        exists: true,
        valid: false,
        status: 'invalid',
        scope: emptyScope,
        scopeRevision: null,
        canonicalRoot,
        error: validationError,
      };
    }
    const scope = sanitizeScope(parsed, { preserveTimestamp: true });
    const status = scope.include.length > 0 ? 'confirmed' : 'explicitly-empty';
    return {
      exists: true,
      valid: true,
      status,
      scope,
      scopeRevision: computeScopeRevision(scope),
      canonicalRoot,
    };
  } catch (err) {
    if (err.code === 'ENOENT') {
      const scope = defaultScope();
      return {
        exists: false,
        valid: false,
        status: 'missing',
        scope,
        scopeRevision: null,
        canonicalRoot,
      };
    }
    const emptyScope = { ...defaultScope(), include: [] };
    return {
      exists: true,
      valid: false,
      status: 'invalid',
      scope: emptyScope,
      scopeRevision: null,
      canonicalRoot,
      error: err.message,
    };
  }
}

async function readScope(cwd) {
  const pinned = proposalView.getStore();
  const proposal = pinned?.canonicalRoot === await canonicalizeRoot(cwd) ? structuredClone(pinned) : await readScopeProposal(cwd);
  if (proposal.status !== 'confirmed') return { ...proposal, approval: null };
  try {
    const state = await readAuditState(cwd);
    const approval = state.approval?.scopeRevision === proposal.scopeRevision ? state.approval : null;
    return { ...proposal, approval, status: approval ? 'confirmed' : 'proposal' };
  } catch (error) {
    return { ...proposal, scope: { ...defaultScope(), include: [] }, approval: null,
      valid: false, status: 'invalid', error: error.message };
  }
}

async function writeScope(cwd, scopeInput, { approvedBy = 'local-human', expectedScopeRevision } = {}) {
  const validationError = validateScopePayload(scopeInput);
  if (validationError) throw new Error(validationError);
  if (typeof approvedBy !== 'string' || !approvedBy.trim()) throw new Error('Human scope approver is required.');
  return withAuditLock(cwd, async dir => {
    const scopeFile = path.join(dir, SCOPE_FILE);
    const fileType = await fs.lstat(scopeFile).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (fileType && !fileType.isFile()) throw new Error('Refused non-regular or symlinked scope proposal.');
    const proposal = await readScopeProposal(cwd);
    if (expectedScopeRevision !== undefined && proposal.scopeRevision !== expectedScopeRevision) {
      const error = new Error('Scope proposal changed. Refresh and review before approving.');
      error.code = 'STALE_SCOPE';
      throw error;
    }
    // Validate/migrate before touching any compatibility artifact. A failure in
    // the export leaves the durable state untouched and cannot grant approval.
    await readAuditState(cwd);
    const scope = sanitizeScope(scopeInput);
    await ensureGitExclude(cwd);
    await atomicWriteJson(scopeFile, scope);
    const scopeRevision = computeScopeRevision(scope);
    await mutateAuditState(cwd, state => {
      state.scope = scope;
      if (!scope.include.length) state.approval = null;
      else if (state.approval?.scopeRevision !== scopeRevision) state.approval = {
        scopeRevision,
        approvedBy: approvedBy.trim().slice(0, 120),
        allowedActions: ['static-analysis', 'recon-publish'],
        approvedAt: new Date().toISOString(),
        canonicalRoot: state.canonicalRoot,
      };
      if (state.approval) state.approvalHistory[scopeRevision] ??= state.approval;
    });
    return scope;
  });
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

function isValidFindingRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (typeof row.id !== 'string' || !row.id) return false;
  if (row.rowVersion !== undefined && (!Number.isSafeInteger(row.rowVersion) || row.rowVersion < 0)) return false;
  if (!PROVENANCE_LEVELS.includes(row.provenance)) return false;
  if (typeof row.title !== 'string') return false;
  if (typeof row.file !== 'string') return false;
  if (typeof row.line !== 'number' || !Number.isFinite(row.line)) return false;
  if (typeof row.effectiveSeverity !== 'string' || !SEVERITY_LEVELS.includes(row.effectiveSeverity)) return false;
  if (typeof row.smoke !== 'number' || !Number.isFinite(row.smoke)) return false;
  if (row.summary !== undefined && typeof row.summary !== 'string') return false;
  if (row.enclosing !== null && row.enclosing !== undefined && (typeof row.enclosing !== 'object' || Array.isArray(row.enclosing))) return false;
  if (row.poc !== null && row.poc !== undefined && (typeof row.poc !== 'object' || Array.isArray(row.poc))) return false;
  if (row.refutationReason !== null && row.refutationReason !== undefined && typeof row.refutationReason !== 'string') return false;
  if (row.validation !== undefined && row.validation !== null) {
    const validation = row.validation;
    if (!validation || typeof validation !== 'object' || Array.isArray(validation)) return false;
    if (typeof validation.clusterId !== 'string' || !/^VC-[a-f0-9]{8}$/.test(validation.clusterId)) return false;
    if (!VALIDATION_VERDICTS.includes(validation.verdict)) return false;
    if (typeof validation.reason !== 'string' || !validation.reason.trim() || validation.reason.length > 2000) return false;
    if (typeof validation.evidence !== 'string' || !validation.evidence.trim() || validation.evidence.length > 4000) return false;
    if (typeof validation.validatorId !== 'string' || !validation.validatorId.trim() || validation.validatorId.length > 120) return false;
    if (typeof validation.at !== 'string' || !Number.isFinite(Date.parse(validation.at))) return false;
  }
  if (row.laneContributions !== undefined) {
    if (!Array.isArray(row.laneContributions) || row.laneContributions.length > 32) return false;
    const seen = new Set();
    for (const entry of row.laneContributions) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      if (typeof entry.huntRunId !== 'string' || !entry.huntRunId ||
          typeof entry.laneId !== 'string' || !entry.laneId || typeof entry.workerId !== 'string' ||
          typeof entry.title !== 'string' || typeof entry.summary !== 'string' ||
          typeof entry.impact !== 'string' || typeof entry.vulnClass !== 'string' ||
          typeof entry.line !== 'number' || !Number.isFinite(entry.line) ||
          typeof entry.at !== 'string') return false;
      const key = `${entry.huntRunId}\u0000${entry.laneId}`;
      if (seen.has(key)) return false;
      seen.add(key);
    }
  }
  return true;
}

async function readFindings(cwd) {
  try {
    const state = await readAuditState(cwd);
    const p = state.findings;
    if (!p) return { exists: false, version: 1, updatedAt: null, findings: [], generation: state.generation };
    return { ...p, exists: true, version: p.version || 1, generation: state.generation,
      slitherReceipt: p.slitherReceipt || null, findings: sortFindings(p.findings) };
  } catch (err) {
    return { exists: false, version: 1, updatedAt: null, findings: [], error: err.message };
  }
}

async function saveFindings(cwd, findings, _dirOverride = null, extras = null) {
  await ensureGitExclude(cwd);
  return mutateAuditState(cwd, state => {
    const payload = {
      ...(state.findings || {}),
      version: 1,
      updatedAt: new Date().toISOString(),
      findings: sortFindings(findings),
      ...(extras && typeof extras === 'object' ? extras : {}),
    };
    state.findings = payload;
    if (extras && Object.hasOwn(extras, 'slitherReceipt')) state.slitherReceipt = extras.slitherReceipt;
    return payload;
  });
}

function makeFindingId(dedupKey) {
  const hash = crypto.createHash('sha256').update(dedupKey).digest('hex').slice(0, 8);
  return `F-${hash}`;
}

async function postLead(cwd, lead) {
  if (!lead || typeof lead !== 'object') throw new TypeError('lead must be an object');
  return withAuditLock(cwd, async dir => {
    const title = typeof lead.title === 'string' && lead.title.trim() ? lead.title.trim() : 'Untitled finding';
    const file = normalizeRelPath(lead.file || '', cwd);
    const line = Math.max(0, Math.floor(Number(lead.line) || 0));
    const vulnClass = normalizeVulnClass(lead.vulnClass || lead.category || 'unspecified');
    const now = new Date().toISOString();
    const isScanner = lead.source === 'scanner';
    let huntLane = null;
    if (lead.huntRunId || lead.laneId) {
      if (typeof lead.huntRunId !== 'string' || !lead.huntRunId.trim() ||
          typeof lead.laneId !== 'string' || !lead.laneId.trim()) {
        throw new Error('huntRunId and laneId are required together.');
      }
      const huntState = await readAuditState(cwd);
      const { validateHuntLead } = require('./audit-hunt.cjs');
      huntLane = validateHuntLead(huntState, {
        huntRunId: lead.huntRunId.trim(),
        laneId: lead.laneId.trim(),
        workerId: lead.huntWorkerId,
        currentScopeRevision: lead.huntScopeRevision,
        currentSourceRevision: lead.huntSourceRevision,
      });
    }
    const isHunt = Boolean(huntLane);
    if (isHunt) {
      const requestedProvenance = lead.provenance ? normalizeProvenance(lead.provenance) : '';
      if (['refuted', 'poc-compiled', 'poc-proven'].includes(requestedProvenance)) {
        throw new Error('Stage 2 lanes submit hypotheses or cited leads; leave refutation and PoC proof to later stages.');
      }
      if (!file || line <= 0) throw new Error('Stage 2 hunt leads require an exact file and positive line.');
    }
    const dedupKey = isScanner
      ? computeDedupKey(file, vulnClass, line, cwd)
      : computeLeadDedupKey(file, vulnClass, line, cwd, title, lead.summary);

    const findingsRes = await readFindings(cwd);
    if (findingsRes.error) {
      throw new Error(`Cannot modify .omp-audit/findings.json because it is unreadable or invalid (${findingsRes.error}); fix or remove the file manually.`);
    }
    const findings = findingsRes.findings;
    const existingIdx = findings.findIndex(f =>
      (lead.id && f.id === lead.id) || (file && f.dedupKey === dedupKey)
    );

    if (existingIdx >= 0) {
      const prev = findings[existingIdx];
      // Scanner re-imports are strict no-ops for existing findings: never mutate fields,
      // timestamps, smoke counts, provenance, or refutations.
      if (isScanner) {
        return { action: 'unchanged', finding: prev, total: findings.length };
      }

      if (lead.expectedRowVersion !== undefined && lead.expectedRowVersion !== (prev.rowVersion ?? 0)) {
        const error = new Error('Finding changed since it was read. Refresh before updating evidence.');
        error.code = 'STALE_FINDING';
        throw error;
      }
      let incomingProv = lead.provenance ? normalizeProvenance(lead.provenance) : prev.provenance;
      // Proof-level provenance can only be granted by the internal PoC runner.
      if ((incomingProv === 'poc-proven' || incomingProv === 'poc-compiled') && !lead.internalEvidence) {
        incomingProv = file && line > 0 ? 'source-anchored' : 'hypothesis';
      }
      const incomingNote = typeof lead.note === 'string' && lead.note.trim() ? lead.note.trim() : '';
      const reopenReason = typeof lead.reopenReason === 'string' && lead.reopenReason.trim() ? lead.reopenReason.trim() : '';
      const reopenEvidence = typeof lead.reopenEvidence === 'string' && lead.reopenEvidence.trim() ? lead.reopenEvidence.trim() : '';

      // Refuted leads require explicit new linked evidence (reopenReason + reopenEvidence) to reopen.
      let nextProv = prev.provenance;
      if (prev.provenance === 'refuted') {
        if (incomingProv !== 'refuted' && reopenReason && reopenEvidence) {
          nextProv = incomingProv;
        } else {
          nextProv = 'refuted';
        }
      } else if (incomingProv === 'refuted' || lead.forceProvenance) {
        nextProv = incomingProv;
      } else if ((PROVENANCE_RANK[incomingProv] ?? 0) > (PROVENANCE_RANK[prev.provenance] ?? 0)) {
        nextProv = incomingProv;
      }

      // Changing the exact evidence anchor invalidates prior higher-provenance evidence.
      const anchorChanged = Boolean(
        (file && prev.file && file !== prev.file)
        || (line > 0 && prev.line > 0 && line !== prev.line)
      );
      const citeMismatch = Boolean(
        lead.citeCheck
        && ((lead.citeCheck.file && prev.file && normalizeRelPath(lead.citeCheck.file, cwd) !== normalizeRelPath(prev.file, cwd))
          || (lead.citeCheck.line && prev.line && Number(lead.citeCheck.line) !== Number(prev.line))
          || (prev.citeCheck?.fileSha256 && lead.citeCheck.fileSha256 && prev.citeCheck.fileSha256 !== lead.citeCheck.fileSha256))
      );
      const evidenceInvalidated = anchorChanged || citeMismatch;
      if (evidenceInvalidated) {
        nextProv = 'hypothesis';
      }

      const claimed = lead.severity ? normalizeSeverity(lead.severity) : prev.claimedSeverity;
      const cap = capSeverityForProvenance(claimed, nextProv);
      const notes = Array.isArray(prev.notes) ? [...new Set(prev.notes)] : [];
      if (reopenReason && reopenEvidence && !notes.includes(`Reopened: ${reopenReason} [${reopenEvidence}]`)) {
        notes.push(`Reopened: ${reopenReason} [${reopenEvidence}]`);
      }
      if (incomingNote && !notes.includes(incomingNote)) {
        notes.push(incomingNote);
      }
      const lanes = new Set(Array.isArray(prev.lanes) ? prev.lanes : []);
      if (typeof lead.lane === 'string' && lead.lane.trim()) lanes.add(lead.lane.trim());
      if (isHunt) lanes.add(lead.laneId.trim());

      let nextContributions = Array.isArray(prev.laneContributions) ? [...prev.laneContributions] : [];
      let contributionNew = false;
      if (isHunt) {
        const contribution = {
          huntRunId: lead.huntRunId.trim(),
          laneId: lead.laneId.trim(),
          workerId: typeof lead.huntWorkerId === 'string' ? lead.huntWorkerId.trim() : '',
          title: lead.title ? title : '',
          summary: typeof lead.summary === 'string' ? lead.summary.trim() : '',
          impact: typeof lead.impact === 'string' ? lead.impact.trim() : '',
          line: line || prev.line,
          vulnClass,
          at: now,
        };
        const existingContribution = nextContributions.findIndex(entry =>
          entry && entry.huntRunId === contribution.huntRunId && entry.laneId === contribution.laneId);
        if (existingContribution >= 0) {
          nextContributions[existingContribution] = { ...nextContributions[existingContribution], ...contribution };
        } else {
          contributionNew = true;
          nextContributions = [...nextContributions, contribution].slice(-32);
        }
      }
      const keepPrevious = (incoming, previous) => {
        if (isHunt && typeof previous === 'string' && previous.trim()) return previous;
        return typeof incoming === 'string' && incoming.trim() ? incoming.trim() : previous;
      };
      const shouldIncrementSmoke = isHunt ? contributionNew : (!isScanner && lead.incrementSmoke !== false);
      const updated = {
        ...prev,
        rowVersion: (prev.rowVersion ?? 0) + 1,
        title: isHunt && typeof prev.title === 'string' && prev.title.trim() ? prev.title : (lead.title ? title : prev.title),
        file: file || prev.file,
        line: line || prev.line,
        vulnClass: vulnClass !== 'unspecified' ? vulnClass : prev.vulnClass,
        summary: keepPrevious(lead.summary, prev.summary),
        impact: keepPrevious(lead.impact, prev.impact),
        recommendation: keepPrevious(lead.recommendation, prev.recommendation),
        enclosing: evidenceInvalidated ? null : (lead.enclosing || prev.enclosing || null),
        source: prev.source || (isScanner ? 'scanner' : 'manual'),
        provenance: nextProv,
        ...cap,
        smoke: (Number(prev.smoke) || 1) + (shouldIncrementSmoke ? 1 : 0),
        lanes: [...lanes],
        laneContributions: nextContributions,
        notes: notes.slice(-24),
        citeCheck: evidenceInvalidated ? null : (lead.citeCheck || prev.citeCheck || null),
        poc: evidenceInvalidated ? null : (lead.poc ? { ...(prev.poc || {}), ...lead.poc } : (prev.poc || null)),
        validation: evidenceInvalidated ? null : (prev.validation ?? null),
        refutationReason: nextProv === 'refuted'
          ? (typeof lead.refutationReason === 'string' && lead.refutationReason.trim()
            ? lead.refutationReason.trim()
            : (prev.refutationReason || null))
          : null,
        updatedAt: now,
      };
      findings[existingIdx] = updated;
      const saved = await saveFindings(cwd, findings, dir);
      return { action: 'updated', finding: updated, total: saved.findings.length };
    }

    if (lead.expectedRowVersion !== undefined) throw new Error('Finding no longer exists. Refresh before updating evidence.');
    let provenance = normalizeProvenance(lead.provenance || (file && line > 0 ? 'source-anchored' : 'hypothesis'));
    if ((provenance === 'poc-proven' || provenance === 'poc-compiled') && !lead.internalEvidence) {
      provenance = file && line > 0 ? 'source-anchored' : 'hypothesis';
    }
    const cap = capSeverityForProvenance(lead.severity || 'medium', provenance);
    const initialContribution = isHunt ? {
      huntRunId: lead.huntRunId.trim(),
      laneId: lead.laneId.trim(),
      workerId: typeof lead.huntWorkerId === 'string' ? lead.huntWorkerId.trim() : '',
      title,
      summary: typeof lead.summary === 'string' ? lead.summary.trim() : '',
      impact: typeof lead.impact === 'string' ? lead.impact.trim() : '',
      line,
      vulnClass,
      at: now,
    } : null;
    const createdLane = isHunt
      ? lead.laneId.trim()
      : (typeof lead.lane === 'string' && lead.lane.trim() ? lead.lane.trim() : 'manual');
    const created = {
      rowVersion: 1,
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
      source: isScanner ? 'scanner' : 'manual',
      provenance,
      ...cap,
      smoke: 1,
      lanes: [createdLane],
      laneContributions: initialContribution ? [initialContribution] : [],
      notes: typeof lead.note === 'string' && lead.note.trim() ? [lead.note.trim()] : [],
      citeCheck: lead.citeCheck || null,
      poc: lead.poc || null,
      validation: null,
      refutationReason: typeof lead.refutationReason === 'string' && lead.refutationReason.trim() ? lead.refutationReason.trim() : null,
      createdAt: now,
      updatedAt: now,
    };
    findings.push(created);
    const saved = await saveFindings(cwd, findings, dir);
    return { action: 'created', finding: created, total: saved.findings.length };
  });
}

function buildSituationReport({ scope, scopeStatus, scopeError, findings, reconStatus, slitherReceipt, scopeApproval, staticAnalysis, huntStatus }, { maxChars = 4000 } = {}) {
  const list = sortFindings(Array.isArray(findings) ? findings : []);
  const counts = {};
  for (const lvl of PROVENANCE_LEVELS) counts[lvl] = 0;
  for (const f of list) counts[f.provenance] = (counts[f.provenance] || 0) + 1;

  const headerLines = [];
  if (huntStatus && huntStatus.state && huntStatus.state !== 'none') {
    const lanes = Array.isArray(huntStatus.lanes) ? huntStatus.lanes : [];
    const completed = lanes.filter(lane => lane.status === 'completed').length;
    const gapCount = typeof huntStatus.remainingGapCount === 'number'
      ? huntStatus.remainingGapCount
      : ['componentIds', 'entryPointIds', 'invariantIds', 'unknownIds', 'files', 'staticObservationIds', 'priorCoverageGaps']
        .reduce((total, key) => total + (Array.isArray(huntStatus.gaps?.[key]) ? huntStatus.gaps[key].length : 0), 0);
    headerLines.push(`Hunt: ${huntStatus.state} run=${huntStatus.runId} lanes=${completed}/${lanes.length} gaps=${gapCount}`);
  }
  headerLines.push('# Web3 Audit Situation Report');
  if (scope?.programName) headerLines.push(`Program: ${scope.programName} (${scope.platform || 'immunefi'})`);

  const effectiveScopeStatus = scopeStatus
    || (Array.isArray(scope?.include) && scope.include.length ? 'confirmed' : 'missing');
  if (effectiveScopeStatus === 'invalid') {
    headerLines.push(`Scope: INVALID (${scopeError || 'malformed scope.json'}) — fix .omp-audit/scope.json before auditing.`);
  } else if (effectiveScopeStatus === 'explicitly-empty') {
    headerLines.push('Scope: EXPLICITLY EMPTY (include=[]) — no contracts in assessment scope.');
  } else if (effectiveScopeStatus === 'proposal') {
    headerLines.push('Scope: PROPOSED (requires human approval before static analysis or Recon publish).');
  } else if (effectiveScopeStatus === 'missing') {
    headerLines.push('Scope: UNCONFIRMED (missing .omp-audit/scope.json; defaults not yet confirmed).');
  } else {
    headerLines.push(`In-scope: ${scope.include.join(', ').slice(0, 280)}`);
  }

  if (scopeApproval) headerLines.push(`Approved scope: ${scopeApproval.scopeRevision.slice(0, 12)}`);
  const batches = reconStatus?.staticBatches || staticAnalysis?.batches || [];
  const attempts = reconStatus?.staticAttempts || [];
  for (const name of ['slither', 'aderyn']) {
    const batch = batches.find(b => b.engines?.some(e => e.engine === name && ['success','partial'].includes(e.status)));
    const engine = batch?.engines?.find(e => e.engine === name);
    if (engine) headerLines.push(`Static ${name}: ${engine.status}; eligible=${engine.eligibleFiles?.length ?? '?'}, checked=${engine.checkedFiles?.length ?? 'unknown'} (receipt ${engine.receiptId || batch.runId}).`);
    else {
      const last = attempts.find(b => b.engines?.some(e => e.engine === name));
      const row = last?.engines.find(e => e.engine === name);
      if (row) headerLines.push(`Static ${name}: ${row.status}; no usable current receipt (${row.receiptId || last.runId}).`);
      else headerLines.push(`Static ${name}: no current receipt${name === 'aderyn' ? ' (import only)' : ''}.`);
    }
  }
  const attempt = reconStatus?.staticAttempt || staticAnalysis?.attempt;
  if (attempt && !batches.some(b => b.runId === attempt.runId)) {
    headerLines.push(`Latest static attempt: ${attempt.engines.map(e => e.engine + '=' + e.status).join(', ')} (receipt ${attempt.runId}); not current coverage.`);
  } else if (!attempt) {
    const receipt = slitherReceipt || reconStatus?.slitherReceipt;
    if (receipt) headerLines.push(`Legacy Slither: ${receipt.status}; checked=${receipt.checkedFiles?.length || 'unknown'}; not unified coverage.`);
  }

  if (Array.isArray(scope?.exclude) && scope.exclude.length) {
    headerLines.push(`Out-of-scope (dependency context): ${scope.exclude.join(', ').slice(0, 280)}`);
  }
  if (scope?.forkBlock) headerLines.push(`Fork block: ${scope.forkBlock}`);
  if (Array.isArray(scope?.invariants) && scope.invariants.length) {
    const shown = scope.invariants.slice(0, 6).join(' | ');
    const more = scope.invariants.length > 6 ? ` (+${scope.invariants.length - 6} more)` : '';
    headerLines.push(`Declared invariants: ${shown}${more}`);
  }

  if (reconStatus) {
    const snap = reconStatus.snapshot;
    const snapTag = snap?.snapshotId ? ` snapshot=${snap.snapshotId}` : '';
    const countsTag = snap
      ? ` (components=${snap.components?.length || 0}, entryPoints=${snap.entryPoints?.length || 0}, invariants=${snap.invariants?.length || 0}, unknowns=${snap.unknowns?.length || 0})`
      : '';
    headerLines.push(`Recon: ${reconStatus.state.toUpperCase()}${snapTag}${countsTag} — inspect via audit_recon_get`);
  }

  headerLines.push('');
  headerLines.push(
    `Totals (${list.length}): ` +
    PROVENANCE_LEVELS.map(lvl => `${lvl}=${counts[lvl]}`).join(', ')
  );

  const active = list.filter(f => f.provenance !== 'refuted');
  const refuted = list.filter(f => f.provenance === 'refuted');

  // Build refuted section first so it is NEVER silently truncated away by active leads
  const refutedLines = [];
  if (refuted.length) {
    refutedLines.push('');
    refutedLines.push(`## Refuted Dead-Ends (${refuted.length}; call audit_recon_get({ section: "refuted" }) for full list)`);
    for (const f of refuted.slice(0, 8)) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'no-location';
      refutedLines.push(`- [${f.id}] ${f.title.slice(0, 80)} @ ${loc} — ${(f.refutationReason || 'refuted').slice(0, 100)}`);
    }
    if (refuted.length > 8) {
      refutedLines.push(`- ... +${refuted.length - 8} more refuted leads in audit_recon_get({ section: "refuted" })`);
    }
  }

  const headerText = headerLines.join('\n');
  let refutedText = refutedLines.join('\n');
  const maxRefutedBudget = Math.floor(maxChars * 0.35);
  if (refutedText.length > maxRefutedBudget) {
    refutedText = refutedText.slice(0, Math.max(0, maxRefutedBudget - 56)).trimEnd()
      + '\n- ...[more refuted leads: audit_recon_get({ section: "refuted" })]';
  }

  const activeBudget = Math.max(0, maxChars - headerText.length - refutedText.length - 4);
  const activeLines = [];
  if (active.length) {
    activeLines.push('');
    activeLines.push('## Active Leads (sorted by provenance, severity, smoke)');
    let used = activeLines.join('\n').length;
    let omitted = 0;
    for (const f of active.slice(0, 20)) {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'no-location';
      const capTag = f.severityCapped ? ` (capped from ${f.claimedSeverity})` : '';
      const fnTag = f.enclosing?.functionName ? ` in ${f.enclosing.functionName}()` : '';
      const line1 = `- [${f.id}] [${f.provenance}] [${f.effectiveSeverity.toUpperCase()}${capTag}] (smoke=${f.smoke}) ${f.title} @ ${loc}${fnTag}`;
      const line2 = f.summary ? `  Summary: ${f.summary.slice(0, 140)}` : '';
      const block = line2 ? `${line1}\n${line2}` : line1;
      if (used + block.length + 60 > activeBudget) {
        omitted++;
        continue;
      }
      activeLines.push(block);
      used += block.length + 1;
    }
    const remaining = omitted + Math.max(0, active.length - 20);
    if (remaining > 0) {
      activeLines.push(`- ... +${remaining} more active leads on the audit board`);
    }
  } else {
    activeLines.push('');
    activeLines.push('No active leads posted yet. Start with recon, invariants, or Slither.');
  }

  let report = [headerText, activeLines.join('\n'), refutedText].filter(Boolean).join('\n');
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
  validateScopePayload,
  isValidFindingRow,
  computeDedupKey,
  computeLeadDedupKey,
  RECON_FILE,
  SLITHER_RECEIPT_FILE,
  auditPaths,
  canonicalizeRoot,
  resolveAuditDir,
  ensureSafeAuditDir,
  readRegularText,
  withAuditLock,
  atomicWriteJson,
  ensureGitExclude,
  defaultScope,
  computeScopeRevision,
  sanitizeScope,
  readScope,
  readScopeProposal,
  readAuditView,
  writeScope,
  sortFindings,
  readFindings,
  saveFindings,
  makeFindingId,
  postLead,
  buildSituationReport,
};
