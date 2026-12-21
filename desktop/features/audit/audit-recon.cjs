'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const flags = require('node:fs').constants;
const { isUtf8 } = require('node:buffer');
const crypto = require('node:crypto');

const {
  withAuditLock,
  ensureGitExclude,
  readScope,
  readFindings,
  saveFindings,
  normalizeRelPath,
  normalizeVulnClass,
  normalizeSeverity,
  normalizeProvenance,
  capSeverityForProvenance,
  computeDedupKey,
  makeFindingId,
} = require('./audit-schema.cjs');
const { readAuditState, mutateAuditState, readAuditView } = require('./audit-store.cjs');
const { matchesScope } = require('./web3-tools.cjs');

const INVARIANT_CATEGORIES = [
  'enforced-guard',
  'spec-claim',
  'single-contract',
  'cross-contract',
  'economic',
];

const SLITHER_RECEIPT_STATUSES = ['pending', 'running', 'success', 'partial', 'failed', 'skipped', 'cancelled', 'timeout', 'stale', 'superseded'];

const IGNORED_WALK_DIRS = new Set([
  '.git',
  '.omp-audit',
  'node_modules',
  'out',
  'cache',
  'artifacts',
  'broadcast',
  'dist',
]);


const MAX_DEPENDENCY_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_IMPORT_EDGES = 4000;
const BUILD_INPUT_FILES = ['foundry.toml', 'remappings.txt', 'hardhat.config.js', 'hardhat.config.ts', 'hardhat.config.cjs', 'hardhat.config.mjs'];
const MAX_BUILD_INPUT_BYTES = 1024 * 1024;

// Read imports from tokens, not matches inside comments or string literals.
function solidityImports(text, limit) {
  const lex = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_$][\w$]*|;|[^\s]/g;
  const output = [];
  let directive = null;
  for (const [token] of text.matchAll(lex)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    if (!directive) {
      if (token === 'import') directive = [];
      continue;
    }
    if (token !== ';') {
      directive.push(token);
      if (directive.length > 256) throw new Error('Import directive exceeds the token budget.');
      continue;
    }
    const literals = directive.filter(t => /^["']/.test(t));
    if (literals.length !== 1 || !/^(['"])[A-Za-z0-9_@./+-]+(?:[.]sol)\1$/.test(literals[0])) {
      throw new Error('Unsupported Solidity import specifier.');
    }
    output.push(literals[0].slice(1, -1));
    if (output.length > limit) throw new Error('Import graph exceeds the edge budget.');
    directive = null;
  }
  if (directive) throw new Error('Incomplete Solidity import directive.');
  return output;
}

function safeSourcePath(p) {
  return /^[A-Za-z0-9_@.+/-]{1,512}$/.test(p) && !p.split('/').some((seg, i, arr) =>
    seg === '..' || seg === '.' || (!seg && i !== arr.length - 1)) && !p.startsWith('/');
}

function staticRemappings(buildTexts) {
  const foundry = buildTexts.get('foundry.toml') || '';
  const values = (buildTexts.get('remappings.txt') || '').split(/\r?\n/)
    .map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  const lines = foundry.replace(/^\s*#.*$/gm, '');
  const declarations = [...lines.matchAll(/^\s*remappings\s*=/gm)];
  for (const entry of declarations) {
    const prefix = lines.slice(0, entry.index);
    const profile = [...prefix.matchAll(/^\s*\[([^\]\r\n]+)\]\s*(?:#.*)?$/gm)].at(-1)?.[1];
    if (profile && !['profile.default', 'default'].includes(profile)) continue;
    const arr = /^\s*\[([\s\S]*?)\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/.exec(lines.slice(entry.index + entry[0].length));
    if (!arr) throw new Error('Only literal Foundry remappings arrays are supported.');
    const items = arr[1].replace(/#[^\r\n]*/g, '');
    const tokens = [...items.matchAll(/"([^"\\]*)"|'([^'\\]*)'/g)];
    if (!/^\s*(?:x\s*,\s*)*x?\s*$/.test(items.replace(/"([^"\\]*)"|'([^'\\]*)'/g, 'x'))) {
      throw new Error('Unsupported Foundry remappings array syntax.');
    }
    values.push(...tokens.map(m => m[1] ?? m[2]));
  }
  const pairs = new Map();
  if (values.length > 256) throw new Error('Too many compiler remappings.');
  for (const value of values) {
    const [prefix, target, extra] = value.split('=');
    if (extra !== undefined || !prefix || !target || prefix.startsWith('-') || !safeSourcePath(prefix) || !safeSourcePath(target))
      throw new Error('Only simple workspace-relative compiler remappings are supported.');
    if (pairs.has(prefix) && pairs.get(prefix) !== target) throw new Error('Conflicting compiler remapping.');
    pairs.set(prefix, target);
  }
  return [...pairs].sort(([a], [b]) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
}

async function resolveImport(root, importer, spec, remaps) {
  const relative = spec.startsWith('./') || spec.startsWith('../');
  const sourceName = relative ? path.posix.normalize(path.posix.join(path.posix.dirname(importer), spec)) : path.posix.normalize(spec);
  if (!safeSourcePath(sourceName)) throw new Error('Import escapes the canonical workspace.');
  const mapping = remaps.find(([prefix]) => sourceName.startsWith(prefix));
  const names = mapping ? [path.posix.normalize(mapping[1] + sourceName.slice(mapping[0].length))] :
    (relative ? [sourceName] : [sourceName, 'node_modules/' + sourceName]);
  const resolved = [];
  for (const name of new Set(names)) {
    if (!safeSourcePath(name) || ['.git', '.omp-audit'].includes(name.split('/')[0])) throw new Error('Import target is outside approved source kinds.');
    const full = path.join(root, name);
    let real;
    try { real = await fs.realpath(full); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue; throw error; }
    if (real !== full) throw new Error('Symlinked import targets are refused.');
    if ((await fs.lstat(full)).isFile()) resolved.push(name);
  }
  if (resolved.length !== 1) throw new Error(resolved.length ? 'Ambiguous Solidity import.' : 'Unresolved Solidity import.');
  return resolved[0];
}

const MAX_WALK_FILES = 5000;
const MAX_DEPENDENCY_HASH_FILES = 2000;

async function walkSolidityFiles(rootDir, currentDir = rootDir, acc = [], maxFiles = MAX_WALK_FILES, state = { truncated: false }) {
  if (acc.length >= maxFiles) {
    state.truncated = true;
    return { files: acc, truncated: state.truncated };
  }
  let entries;
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    state.truncated = true;
    return { files: acc, truncated: true };
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (acc.length >= maxFiles) {
      state.truncated = true;
      break;
    }
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_WALK_DIRS.has(entry.name)) continue;
      await walkSolidityFiles(rootDir, fullPath, acc, maxFiles, state);
    } else if (entry.isFile() && entry.name.endsWith('.sol')) {
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      acc.push({ rel, fullPath });
    }
  }
  return { files: acc, truncated: state.truncated };
}

async function sha256File(fullPath, root, maxBytes = 16 * 1024 * 1024) {
  const real = await fs.realpath(fullPath);
  const relative = path.relative(root, real);
  if (real !== fullPath || !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Source path is symlinked or escapes canonical workspace.');
  }
  const handle = await fs.open(fullPath, flags.O_RDONLY | (flags.O_NOFOLLOW || 0) | (flags.O_NONBLOCK || 0));
  try {
    if (process.platform === 'linux' && await fs.realpath('/proc/self/fd/' + handle.fd) !== fullPath) {
      throw new Error('Source moved outside the canonical manifest.');
    }
    const before = await handle.stat();
    if (!before.isFile() || before.size > maxBytes) throw new Error('Source exceeds the inventory byte budget or is not regular.');
    const content = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < content.length) {
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset);
      if (!bytesRead) throw new Error('Source changed while computing the inventory.');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || content.length !== before.size)
      throw new Error('Source changed while computing the inventory.');
    if (!isUtf8(content)) throw new Error('Source or config is not valid UTF-8.');
    return {
      text: content.toString('utf8'), size: content.length,
      sha256: crypto.createHash('sha256').update(content).digest('hex').slice(0, 16),
      lines: content.length ? content.toString('utf8').split(/\r?\n/).length : 0,
    };
  } finally { await handle.close(); }
}

async function computeSourceRevision(cwd, scopeResOrScope) {
  const scopeRes = scopeResOrScope && Object.prototype.hasOwnProperty.call(scopeResOrScope, 'status')
    ? scopeResOrScope
    : await readScope(cwd);
  const scope = scopeRes.scope;
  const isConfirmed = scopeRes.status === 'confirmed';

  cwd = scopeRes.canonicalRoot || await fs.realpath(cwd);
  const walkResult = await walkSolidityFiles(cwd);
  const allSol = walkResult.files;
  const inScopeFiles = [];
  const dependencyContext = new Set();
  const contextualHashes = new Map();
  const dependencyInputs = [];
  const testFiles = [];
  const readErrors = [];
  const buildInputs = [];
  const buildTexts = new Map();
  const directives = new Map();
  let incomplete = Boolean(walkResult.truncated);
  let remainingBytes = MAX_DEPENDENCY_INPUT_BYTES;
  let remaps = [];
  let remainingImportSpecs = MAX_IMPORT_EDGES;
  function addDirectives(file, text) {
    const imports = solidityImports(text, remainingImportSpecs);
    remainingImportSpecs -= imports.length;
    directives.set(file, imports);
  }
  function problem(file, error) {
    incomplete = true;
    if (readErrors.length < 100) readErrors.push({ path: file, error: error.message });
  }
  for (const name of BUILD_INPUT_FILES) {
    try {
      const { sha256, text } = await sha256File(path.join(cwd, name), cwd, MAX_BUILD_INPUT_BYTES);
      buildInputs.push({ path: name, sha256 });
      buildTexts.set(name, text);
    } catch (err) { if (err.code !== 'ENOENT') problem(name, err); }
  }
  try { remaps = staticRemappings(buildTexts); }
  catch (err) { problem('compiler remappings', err); }

  for (const item of allSol) {
    if (item.rel.endsWith('.t.sol') || item.rel.startsWith('test/') || item.rel.includes('/test/')) testFiles.push(item.rel);
    if (isConfirmed && matchesScope(item.rel, scope)) {
      try {
        const { sha256, lines, text, size } = await sha256File(item.fullPath, cwd, Math.min(16 * 1024 * 1024, remainingBytes));
        remainingBytes -= size;
        inScopeFiles.push({ path: item.rel, sha256, lines });
        addDirectives(item.rel, text);
      } catch (err) { problem(item.rel, err); }
    } else dependencyContext.add(item.rel);
  }

  // Resolve only reachable imports under skipped package/dependency directories.
  // Membership in this graph never grants assessment eligibility.
  const assessed = new Set(inScopeFiles.map(row => row.path));
  const visited = new Set(assessed);
  let edges = 0;
  importGraph: for (const [importer, imports] of directives) {
    for (const spec of imports) {
      if (++edges > MAX_IMPORT_EDGES || dependencyInputs.length >= MAX_DEPENDENCY_HASH_FILES) {
        problem(importer, new Error('Import graph exceeded the dependency budget.'));
        break importGraph;
      }
      try {
        const file = await resolveImport(cwd, importer, spec, remaps);
        if (visited.has(file)) continue;
        visited.add(file);
        const { sha256, text, size } = await sha256File(path.join(cwd, file), cwd, Math.min(16 * 1024 * 1024, remainingBytes));
        remainingBytes -= size;
        dependencyInputs.push({ path: file, sha256 });
        dependencyContext.add(file);
        contextualHashes.set(file, sha256);
        addDirectives(file, text);
      } catch (err) { problem(importer, err); }
    }
  }

  // Preserve pre-existing freshness for non-test local Solidity context,
  // without traversing all of node_modules or copying unrelated files into Slither.
  const localContext = allSol.filter(item => !assessed.has(item.rel) &&
    !item.rel.endsWith('.t.sol') && !item.rel.startsWith('test/') && !item.rel.includes('/test/'));
  if (localContext.length > MAX_DEPENDENCY_HASH_FILES) problem('', new Error('Local dependency context exceeded the inventory budget.'));
  for (const item of localContext.slice(0, MAX_DEPENDENCY_HASH_FILES)) {
    if (contextualHashes.has(item.rel)) continue;
    try {
      const { sha256, size } = await sha256File(item.fullPath, cwd, Math.min(16 * 1024 * 1024, remainingBytes));
      remainingBytes -= size;
      contextualHashes.set(item.rel, sha256);
    } catch (err) { problem(item.rel, err); }
  }
  const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
  inScopeFiles.sort((a,b) => compare(a.path,b.path));
  dependencyInputs.sort((a,b) => compare(a.path,b.path));
  const remappings = remaps.map(([prefix,target]) => prefix + '=' + target);
  const sourceRevision = crypto.createHash('sha256').update(JSON.stringify({
    version: 2, assessed: inScopeFiles.map(f => [f.path, f.sha256]),
    context: [...contextualHashes].sort(([a],[b]) => compare(a,b)), buildInputs, remappings, incomplete,
  })).digest('hex').slice(0, 16);

  return {
    sourceRevision,
    inScopeFiles,
    dependencyContext: [...dependencyContext].sort(compare).slice(0, 200),
    dependencyInputs,
    testFiles: testFiles.sort(compare).slice(0, 200),
    buildInputs, remappings, incomplete, readErrors,
  };
}

function sanitizeSlitherReceipt(input) {
  const src = input && typeof input === 'object' ? input : {};
  const status = SLITHER_RECEIPT_STATUSES.includes(src.status) ? src.status : 'failed';
  return {
    version: 1,
    runId: typeof src.runId === 'string' ? src.runId.slice(0, 80) : null,
    runSeq: Number.isInteger(src.runSeq) && src.runSeq > 0 ? src.runSeq : null,
    status,
    scopeStatus: typeof src.scopeStatus === 'string' ? src.scopeStatus : 'unknown',
    scopeRevision: typeof src.scopeRevision === 'string' ? src.scopeRevision : null,
    sourceRevision: typeof src.sourceRevision === 'string' ? src.sourceRevision : null,
    slitherVersion: typeof src.slitherVersion === 'string' ? src.slitherVersion.slice(0, 120) : null,
    ...(['host-local','confined-local'].includes(src.mode)?{mode:src.mode}:{}),
    ...(['host-local','local-oci-image'].includes(src.origin)?{origin:src.origin}:{}),
    ...(Object.hasOwn(src,'exitCode')?{exitCode:Number.isInteger(src.exitCode)?src.exitCode:null}:{}),
    ...(['unknown','partial','complete'].includes(src.coverage)?{coverage:src.coverage}:{}),
    eligibleFiles: Array.isArray(src.eligibleFiles)
      ? src.eligibleFiles.map(f => String(f || '').trim()).filter(Boolean).slice(0, 500)
      : [],
    checkedFiles: Array.isArray(src.checkedFiles)
      ? src.checkedFiles.map(f => String(f || '').trim()).filter(Boolean).slice(0, 500)
      : [],
    totalDetectors: Math.max(0, Number(src.totalDetectors) || 0),
    inScopeCount: Math.max(0, Number(src.inScopeCount) || 0),
    created: Math.max(0, Number(src.created) || 0),
    updated: Math.max(0, Number(src.updated) || 0),
    unchanged: Math.max(0, Number(src.unchanged) || 0),
    error: typeof src.error === 'string' && src.error.trim() ? src.error.trim().slice(0, 800) : null,
    ranAt: typeof src.ranAt === 'string' ? src.ranAt : new Date().toISOString(),
  };
}

function compareRunRecency(a, b) {
  const aSeq = Number.isInteger(a?.runSeq) ? a.runSeq : null;
  const bSeq = Number.isInteger(b?.runSeq) ? b.runSeq : null;
  if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq;
  const at = String(a?.ranAt || '');
  const bt = String(b?.ranAt || '');
  if (at !== bt) return at > bt ? 1 : -1;
  return 0;
}

async function reserveSlitherRun(cwd, receiptBase = {}) {
  return withAuditLock(cwd, async dir => {
    const current = await readAuditState(cwd);
    const seq = current.slitherSeq + 1;
    const runId = `SR-${String(seq).padStart(6, '0')}`;
    const ranAt = new Date().toISOString();
    const receipt = sanitizeSlitherReceipt({
      ...receiptBase,
      runId,
      runSeq: seq,
      ranAt,
      status: 'pending',
      checkedFiles: [],
      inScopeCount: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      error: 'Slither run pending/in progress; no findings have been committed for this run yet.',
    });
    await ensureGitExclude(cwd);
    await mutateAuditState(cwd, state => { state.slitherSeq = seq; state.slitherReceipt = receipt; });
    return { runId, runSeq: seq, ranAt, receipt };
  });
}

async function readSlitherReceipt(cwd) {
  try {
    const state = await readAuditState(cwd);
    const stored = state.slitherReceipt;
    return { exists: Boolean(stored), receipt: stored ? sanitizeSlitherReceipt(stored) : null };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, receipt: null };
    return { exists: false, receipt: null, error: err.message };
  }
}

async function writeSlitherReceipt(cwd, receiptInput) {
  return withAuditLock(cwd, async dir => {
    await ensureGitExclude(cwd);
    const receipt = sanitizeSlitherReceipt(receiptInput);
    const existing = await readSlitherReceipt(cwd);
    if (
      existing.receipt
      && existing.receipt.runId
      && receipt.runId
      && existing.receipt.runId !== receipt.runId
      && compareRunRecency(existing.receipt, receipt) > 0
    ) {
      // A newer overlapping run already recorded a receipt; never overwrite it with an older run.
      return existing.receipt;
    }
    await mutateAuditState(cwd, state => { state.slitherReceipt = receipt; });
    return receipt;
  });
}

function cleanStr(val, max = 300) {
  return typeof val === 'string' ? val.trim().slice(0, max) : '';
}

function cleanStrList(val, maxItems = 50, maxLen = 160) {
  if (!Array.isArray(val)) return [];
  return val.map(v => cleanStr(String(v || ''), maxLen)).filter(Boolean).slice(0, maxItems);
}

function sanitizeSpan(span, cwd) {
  if (!span) return null;
  if (typeof span === 'string') return cleanStr(span, 200) || null;
  if (typeof span !== 'object') return null;
  const file = normalizeRelPath(span.file || '', cwd);
  const rawStart = span.startLine ?? span.line;
  const rawEnd = span.endLine ?? rawStart;
  // Preserve invalid bounds as 0 instead of coercing them into apparently valid spans.
  const startLine = Number.isInteger(rawStart) && rawStart >= 1 ? rawStart : 0;
  const endLine = Number.isInteger(rawEnd) && rawEnd >= 1 && (startLine === 0 || rawEnd >= startLine) ? rawEnd : 0;
  if (!file && !startLine && !endLine) return null;
  return { file, startLine, endLine };
}

function sanitizeReconSections(input, cwd, detectedTestFiles = []) {
  const src = input && typeof input === 'object' ? input : {};

  const components = (Array.isArray(src.components) ? src.components : []).slice(0, 200).map((c, idx) => ({
    id: cleanStr(c?.id, 32) || `CMP-${idx + 1}`,
    name: cleanStr(c?.name, 120) || `Component ${idx + 1}`,
    file: normalizeRelPath(c?.file || '', cwd),
    span: sanitizeSpan(c?.span, cwd),
    summary: cleanStr(c?.summary, 400),
    assetFlows: cleanStrList(c?.assetFlows, 20, 200),
  }));

  const actors = (Array.isArray(src.actors) ? src.actors : []).slice(0, 100).map((a, idx) => ({
    id: cleanStr(a?.id, 32) || `ACT-${idx + 1}`,
    name: cleanStr(a?.name, 120) || `Actor ${idx + 1}`,
    role: cleanStr(a?.role, 120),
    privileges: cleanStrList(a?.privileges, 25, 200),
    trustLevel: cleanStr(a?.trustLevel, 64) || 'untrusted',
    sourceSpan: sanitizeSpan(a?.sourceSpan, cwd),
  }));

  const trustBoundaries = (Array.isArray(src.trustBoundaries) ? src.trustBoundaries : []).slice(0, 100).map((t, idx) => ({
    id: cleanStr(t?.id, 32) || `TB-${idx + 1}`,
    from: cleanStr(t?.from, 120),
    to: cleanStr(t?.to, 120),
    assumption: cleanStr(t?.assumption, 400),
    sourceSpan: sanitizeSpan(t?.sourceSpan, cwd),
  }));

  const entryPoints = (Array.isArray(src.entryPoints) ? src.entryPoints : []).slice(0, 400).map((e, idx) => ({
    id: cleanStr(e?.id, 32) || `EP-${idx + 1}`,
    contract: cleanStr(e?.contract, 120),
    fn: cleanStr(e?.fn || e?.functionName, 120),
    visibility: cleanStr(e?.visibility, 32) || 'external',
    modifiers: cleanStrList(e?.modifiers, 15, 80),
    stateMutability: cleanStr(e?.stateMutability, 32),
    file: normalizeRelPath(e?.file || '', cwd),
    line: Math.max(0, Math.floor(Number(e?.line) || 0)),
    notes: cleanStr(e?.notes, 240),
  }));

  const externalCalls = (Array.isArray(src.externalCalls) ? src.externalCalls : []).slice(0, 300).map((x, idx) => ({
    id: cleanStr(x?.id, 32) || `EXT-${idx + 1}`,
    contract: cleanStr(x?.contract, 120),
    fn: cleanStr(x?.fn || x?.functionName, 120),
    target: cleanStr(x?.target, 160),
    kind: cleanStr(x?.kind, 64) || 'call',
    file: normalizeRelPath(x?.file || '', cwd),
    line: Math.max(0, Math.floor(Number(x?.line) || 0)),
    riskNotes: cleanStr(x?.riskNotes, 240),
  }));

  const upgradeability = (Array.isArray(src.upgradeability) ? src.upgradeability : []).slice(0, 100).map((u, idx) => ({
    id: cleanStr(u?.id, 32) || `UPG-${idx + 1}`,
    contract: cleanStr(u?.contract, 120),
    pattern: cleanStr(u?.pattern, 80),
    admin: cleanStr(u?.admin, 120),
    storageLayoutNotes: cleanStr(u?.storageLayoutNotes, 300),
    file: normalizeRelPath(u?.file || '', cwd),
    line: Math.max(0, Math.floor(Number(u?.line) || 0)),
  }));

  const invariants = (Array.isArray(src.invariants) ? src.invariants : []).slice(0, 200).map((inv, idx) => {
    const rawCat = cleanStr(inv?.category, 40).toLowerCase();
    const category = INVARIANT_CATEGORIES.includes(rawCat) ? rawCat : 'spec-claim';
    return {
      id: cleanStr(inv?.id, 32) || `INV-${idx + 1}`,
      category,
      description: cleanStr(inv?.description, 400),
      enforcedBy: cleanStr(inv?.enforcedBy, 200),
      sourceSpan: sanitizeSpan(inv?.sourceSpan, cwd),
    };
  });

  const unknowns = (Array.isArray(src.unknowns) ? src.unknowns : []).slice(0, 100).map((u, idx) => ({
    id: cleanStr(u?.id, 32) || `UNK-${idx + 1}`,
    question: cleanStr(u?.question, 300),
    area: cleanStr(u?.area, 120),
    blocking: Boolean(u?.blocking),
  }));

  const covSrc = src.coverage && typeof src.coverage === 'object' ? src.coverage : {};
  const testFiles = cleanStrList(covSrc.testFiles, 200, 200);
  const mergedTestFiles = testFiles.length ? testFiles : detectedTestFiles;
  const coverage = {
    hasTests: typeof covSrc.hasTests === 'boolean' ? covSrc.hasTests : mergedTestFiles.length > 0,
    testFiles: mergedTestFiles,
    measuredCoverage: typeof covSrc.measuredCoverage === 'string' && covSrc.measuredCoverage.trim()
      ? covSrc.measuredCoverage.trim().slice(0, 120)
      : null,
    notes: cleanStr(covSrc.notes, 400),
  };

  return {
    summary: cleanStr(src.summary, 1000),
    components,
    actors,
    trustBoundaries,
    entryPoints,
    externalCalls,
    upgradeability,
    invariants,
    coverage,
    unknowns,
  };
}

const REQUIRED_RECON_ARRAY_FIELDS = [
  'components',
  'actors',
  'trustBoundaries',
  'entryPoints',
  'externalCalls',
  'upgradeability',
  'invariants',
  'unknowns',
  'inScopeFiles',
  'dependencyContext',
];

function validateStoredSnapshot(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return 'recon.json must be a JSON object.';
  }
  if (parsed.version !== 1) return 'recon.json has an unsupported version.';
  if (typeof parsed.snapshotId !== 'string' || !/^R-[a-f0-9]{8}$/.test(parsed.snapshotId)) {
    return 'recon.json snapshotId is missing or malformed.';
  }
  if (parsed.status !== 'draft' && parsed.status !== 'ready') {
    return 'recon.json status must be "draft" or "ready".';
  }
  for (const field of REQUIRED_RECON_ARRAY_FIELDS) {
    if (!Array.isArray(parsed[field])) return `recon.json "${field}" must be an array.`;
  }
  if (!parsed.coverage || typeof parsed.coverage !== 'object' || Array.isArray(parsed.coverage)) {
    return 'recon.json "coverage" must be an object.';
  }
  return null;
}

async function readReconSnapshot(cwd) {
  try {
    const parsed = (await readAuditState(cwd)).recon;
    if (!parsed) return { exists: false, valid: false, snapshot: null };
    const shapeError = validateStoredSnapshot(parsed);
    if (shapeError) {
      return { exists: true, valid: false, snapshot: null, error: shapeError };
    }
    return { exists: true, valid: true, snapshot: parsed };
  } catch (err) {
    if (err.code === 'ENOENT') return { exists: false, valid: false, snapshot: null };
    return { exists: true, valid: false, snapshot: null, error: err.message };
  }
}

function validateForPublish(sections, scopeRes, sourceInfo) {
  const errors = [];
  if (scopeRes.status !== 'confirmed' || !scopeRes.approval?.allowedActions?.includes('recon-publish')) {
    errors.push(`Cannot publish Recon while scope is "${scopeRes.status}". Confirm .omp-audit/scope.json first.`);
  }
  if (sourceInfo.incomplete) {
    errors.push('Cannot publish Recon with an incomplete source inventory (unreadable or truncated in-scope/dependency files).');
  }
  if (!sections.components.length) {
    errors.push('Recon publish requires at least one entry in `components`.');
  }
  if (!sections.invariants.length) {
    errors.push('Recon publish requires at least one entry in `invariants`.');
  }
  if (sourceInfo.inScopeFiles.length > 0 && !sections.entryPoints.length) {
    errors.push('Recon publish requires at least one entry in `entryPoints` when in-scope Solidity files exist.');
  }
  if (errors.length) return errors;

  const scope = scopeRes.scope;
  const fileManifest = new Map(sourceInfo.inScopeFiles.map(f => [f.path, f]));
  const componentIds = new Set();
  for (const c of sections.components) {
    if (!c.name || !c.file) errors.push(`Component ${c.id} must include non-empty name and file.`);
    else if (!matchesScope(c.file, scope)) errors.push(`Component ${c.id} file "${c.file}" is outside the confirmed scope.`);
    else if (!fileManifest.has(c.file)) errors.push(`Component ${c.id} file "${c.file}" is not in the current readable in-scope manifest.`);
    if (c.span) {
      const spanFile = c.span.file || c.file;
      const spanEntry = fileManifest.get(spanFile);
      const validBounds = Number.isInteger(c.span.startLine) && Number.isInteger(c.span.endLine)
        && c.span.startLine >= 1 && c.span.endLine >= c.span.startLine;
      if (!spanFile || !matchesScope(spanFile, scope) || !spanEntry) {
        errors.push(`Component ${c.id} span file "${spanFile}" is not in the current readable in-scope manifest.`);
      } else if (!validBounds || c.span.endLine > spanEntry.lines) {
        errors.push(`Component ${c.id} span ${c.span.startLine}-${c.span.endLine} is out of bounds for ${spanFile} (${spanEntry.lines} lines).`);
      }
    }
    if (componentIds.has(c.id)) errors.push(`Duplicate component id "${c.id}".`);
    componentIds.add(c.id);
  }
  for (const inv of sections.invariants) {
    if (!inv.description) errors.push(`Invariant ${inv.id} must include a non-empty description.`);
  }
  const entryPointIds = new Set();
  for (const ep of sections.entryPoints) {
    if (entryPointIds.has(ep.id)) errors.push(`Duplicate entry point id "${ep.id}".`);
    entryPointIds.add(ep.id);
    if (!ep.file || !(ep.line > 0) || !(ep.contract || ep.fn)) {
      errors.push(`Entry point ${ep.id} must include contract/function, file, and line > 0.`);
    } else if (!matchesScope(ep.file, scope)) {
      errors.push(`Entry point ${ep.id} file "${ep.file}" is outside the confirmed scope.`);
    } else {
      const manifestEntry = fileManifest.get(ep.file);
      if (!manifestEntry) errors.push(`Entry point ${ep.id} file "${ep.file}" is not in the current readable in-scope manifest.`);
      else if (ep.line > manifestEntry.lines) {
        errors.push(`Entry point ${ep.id} line ${ep.line} exceeds ${ep.file} (${manifestEntry.lines} lines).`);
      }
    }
  }
  return errors;
}

async function saveReconSnapshot(cwd, payload = {}) {
  return withAuditLock(cwd, async dir => {
    const scopeRes = await readScope(cwd);
    const sourceInfo = await computeSourceRevision(cwd, scopeRes);
    const existingRes = await readReconSnapshot(cwd);
    if (existingRes.error) return { ok: false, state: 'blocked', errors: [existingRes.error] };
    const stateView = await readAuditState(cwd);
    const matchingBatches = currentStaticBatches(stateView, scopeRes.scopeRevision, sourceInfo.sourceRevision, 'terminal');
    const slitherReceipt = stateView.findings?.slitherReceipt ||
      (['success','partial'].includes(stateView.slitherReceipt?.status) ? stateView.slitherReceipt : null);

    if (payload.merge && existingRes.snapshot) {
      const existing = existingRes.snapshot;
      if (existing.scopeRevision !== scopeRes.scopeRevision || existing.sourceRevision !== sourceInfo.sourceRevision) {
        return {
          ok: false,
          state: 'stale',
          errors: [
            'Cannot merge from a stale Recon snapshot: scope or sources changed since it was saved. Re-run Recon against the current revision and save without merge.',
          ],
        };
      }
    }

    const publish = Boolean(payload.publish);
    const mergedInput = payload.merge && existingRes.snapshot
      ? { ...existingRes.snapshot, ...payload }
      : payload;
    const sections = sanitizeReconSections(mergedInput, cwd, sourceInfo.testFiles);

    if (publish) {
      const expectedScopeRevision = cleanStr(payload.expectedScopeRevision, 64);
      const expectedSourceRevision = cleanStr(payload.expectedSourceRevision, 64);
      if (!expectedScopeRevision || !expectedSourceRevision) {
        return {
          ok: false,
          state: 'stale',
          errors: [
            'Publishing Recon requires expectedScopeRevision and expectedSourceRevision (copy both from audit_recon_status before analyzing).',
          ],
          currentScopeRevision: scopeRes.scopeRevision,
          currentSourceRevision: sourceInfo.sourceRevision,
        };
      }
      if (expectedScopeRevision !== scopeRes.scopeRevision || expectedSourceRevision !== sourceInfo.sourceRevision) {
        return {
          ok: false,
          state: 'stale',
          errors: [
            'Recon publish rejected: scope or sources changed since the revisions being published were reviewed. Re-run Recon against the current revision.',
          ],
          expectedScopeRevision,
          expectedSourceRevision,
          currentScopeRevision: scopeRes.scopeRevision,
          currentSourceRevision: sourceInfo.sourceRevision,
        };
      }
      const errors = validateForPublish(sections, scopeRes, sourceInfo);
      if (errors.length) {
        return { ok: false, errors, state: scopeRes.status !== 'confirmed' ? 'blocked' : 'draft' };
      }
    }

    const now = new Date().toISOString();
    const contentHash = crypto.createHash('sha256').update(JSON.stringify(sections)).digest('hex').slice(0, 16);
    const staticBatchIds = matchingBatches.map(b => b.runId);
    const idSeed = `${scopeRes.canonicalRoot}:${scopeRes.scopeRevision || 'none'}:${sourceInfo.sourceRevision}:${contentHash}:${staticBatchIds.join(',')}`;
    const snapshotId = `R-${crypto.createHash('sha256').update(idSeed).digest('hex').slice(0, 8)}`;

    if (publish) {
      const finalScope = await readScope(cwd);
      const finalSource = await computeSourceRevision(cwd, finalScope);
      if (finalScope.status !== 'confirmed' || finalScope.scopeRevision !== scopeRes.scopeRevision ||
          finalSource.sourceRevision !== sourceInfo.sourceRevision || finalSource.incomplete) {
        return { ok: false, state: 'stale', errors: ['Scope or sources changed before committing Recon.'] };
      }
    }
    const snapshot = {
      version: 1,
      snapshotId,
      status: publish ? 'ready' : 'draft',
      canonicalRoot: scopeRes.canonicalRoot,
      scopeStatus: scopeRes.status,
      scopeRevision: scopeRes.scopeRevision,
      sourceRevision: sourceInfo.sourceRevision,
      inScopeFiles: sourceInfo.inScopeFiles,
      dependencyContext: sourceInfo.dependencyContext,
      ...sections,
      slitherReceipt: receiptMatches(slitherReceipt, scopeRes.scopeRevision, sourceInfo.sourceRevision) ? slitherReceipt : null,
      scopeApproval: scopeRes.approval,
      staticBatchIds,
      createdAt: existingRes.snapshot?.createdAt || now,
      updatedAt: now,
      publishedAt: publish ? now : (existingRes.snapshot?.publishedAt || null),
    };

    await ensureGitExclude(cwd);
    await mutateAuditState(cwd, state => {
      state.recon = snapshot;
      if (publish) state.reconHistory[snapshotId] ??= snapshot;
    });

    return {
      ok: true,
      state: snapshot.status === 'ready' ? 'ready' : 'draft',
      snapshot,
    };
  });
}

function receiptMatches(receipt, scopeRevision, sourceRevision) {
  return Boolean(receipt && receipt.scopeRevision === scopeRevision && receipt.sourceRevision === sourceRevision);
}

function terminalBatch(batch) {
  return SLITHER_RECEIPT_STATUSES.includes(batch.status) && !['pending','running'].includes(batch.status)
    && Number.isSafeInteger(batch.committedGeneration);
}

function currentStaticBatches(state, scopeRevision, sourceRevision, mode = 'usable') {
  return state.staticAnalysis.batches.filter(b => receiptMatches(b, scopeRevision, sourceRevision)
    && (mode === 'all' || (terminalBatch(b) && (mode === 'terminal' || ['success', 'partial'].includes(b.status)))))
    .sort((a, b) => b.runSeq - a.runSeq).slice(0, 24);
}

async function getReconStatus(cwd) {
  return readAuditView(cwd, (_generation, state) => getReconStatusView(cwd, state)).catch(err => ({
    state: 'blocked', reasons: [err.message], scopeStatus: 'invalid', scopeError: err.message,
    scopeRevision: null, sourceRevision: null, snapshot: null, slitherReceipt: null, staticBatches: [],
  }));
}

async function getReconStatusView(cwd, stored) {
  const scopeRes = await readScope(cwd);
  const [sourceInfo, snapRes, slitherRes] = await Promise.all([
    computeSourceRevision(cwd, scopeRes),
    readReconSnapshot(cwd),
    readSlitherReceipt(cwd),
  ]);

  const reasons = [];
  let state = 'draft';

  if (scopeRes.status !== 'confirmed') {
    state = 'blocked';
    if (scopeRes.status === 'invalid') {
      reasons.push(`Invalid scope.json: ${scopeRes.error || 'parse error'}`);
    } else if (scopeRes.status === 'proposal') {
      reasons.push('Scope proposal requires human approval before publishing Recon.');
    } else if (scopeRes.status === 'explicitly-empty') {
      reasons.push('Scope include list is explicitly empty.');
    } else {
      reasons.push('Missing .omp-audit/scope.json; confirm scope before publishing Recon.');
    }
  } else if (!snapRes.exists || !snapRes.valid || !snapRes.snapshot) {
    state = 'draft';
    reasons.push(snapRes.error ? `Invalid recon.json: ${snapRes.error}` : 'No Recon snapshot saved yet.');
  } else {
    const snap = snapRes.snapshot;
    const scopeDrifted = snap.scopeRevision !== scopeRes.scopeRevision;
    const sourceDrifted = snap.sourceRevision !== sourceInfo.sourceRevision;
    if (snap.status !== 'ready') {
      state = 'draft';
      reasons.push('Recon snapshot is saved as draft (not yet published as ready).');
    } else if (scopeDrifted || sourceDrifted) {
      state = 'stale';
      if (scopeDrifted) reasons.push('Scope changed since Recon snapshot was published.');
      if (sourceDrifted) reasons.push('In-scope Solidity sources, dependency sources, or build inputs changed since Recon snapshot was published.');
    } else if (sourceInfo.incomplete) {
      state = 'stale';
      reasons.push('Source inventory incomplete (unreadable or truncated in-scope/dependency files); recon freshness cannot be guaranteed.');
    } else {
      state = 'ready';
    }
  }

  return {
    state,
    reasons,
    generation: stored.generation,
    scopeApproval: scopeRes.approval,
    manifestDigest: require('./audit-static.cjs').manifestDigestFor(sourceInfo),
    staticBatches: scopeRes.status === 'confirmed' && !sourceInfo.incomplete
      ? currentStaticBatches(stored, scopeRes.scopeRevision, sourceInfo.sourceRevision) : [],
    staticAttempts: scopeRes.status === 'confirmed' && !sourceInfo.incomplete
      ? currentStaticBatches(stored, scopeRes.scopeRevision, sourceInfo.sourceRevision, 'terminal') : [],
    staticAttempt: stored.staticAnalysis.batches.at(-1) || null,
    scopeStatus: scopeRes.status,
    scopeError: scopeRes.error || null,
    scopeRevision: scopeRes.scopeRevision,
    sourceRevision: sourceInfo.sourceRevision,
    canonicalRoot: scopeRes.canonicalRoot,
    inScopeFileCount: sourceInfo.inScopeFiles.length,
    dependencyFileCount: sourceInfo.dependencyContext.length,
    sourceIncomplete: sourceInfo.incomplete,
    inScopeFiles: sourceInfo.inScopeFiles.map(f => f.path),
    dependencyContext: sourceInfo.dependencyContext,
    snapshot: snapRes.snapshot || null,
    slitherReceipt: slitherRes.receipt || null,
  };
}

async function getReconSection(cwd, request = {}) {
  return readAuditView(cwd, (_generation, state) => getReconSectionView(cwd, request, state))
    .catch(error => ({ ok: false, section: request.section || 'summary', state: 'blocked', error: error.message }));
}

async function getReconSectionView(cwd, { section = 'summary', lane = '', componentIds = null, offset = 0, limit = 50, runId = '' }, stored) {
  const sec = String(section || 'summary').trim();
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const cap = Math.min(200, Math.max(1, Math.floor(Number(limit) || 50)));

  if (sec === 'refuted') {
    const { findings } = await readFindings(cwd);
    const refuted = findings.filter(f => f.provenance === 'refuted');
    return {
      ok: true,
      section: 'refuted',
      total: refuted.length,
      offset: start,
      limit: cap,
      items: refuted.slice(start, start + cap).map(f => ({
        id: f.id,
        title: f.title,
        file: f.file,
        line: f.line,
        vulnClass: f.vulnClass,
        refutationReason: f.refutationReason || 'refuted',
        updatedAt: f.updatedAt,
      })),
    };
  }

  const status = await getReconStatus(cwd);
  if (sec === 'staticBatches' || sec === 'staticBatch' || sec === 'observations') {
    const batches = status.scopeStatus === 'confirmed' && !status.sourceIncomplete
      ? currentStaticBatches(stored, status.scopeRevision, status.sourceRevision, 'all') : [];
    const batch = runId ? stored.staticAnalysis.batches.find(b => b.runId === runId) : batches[0];
    if (sec === 'staticBatch') return batch
      ? { ok: true, section: sec, batch }
      : { ok: false, section: sec, error: 'No matching current static batch.' };
    const items = sec === 'staticBatches' ? batches : stored.staticAnalysis.observations.filter(o => (
      o.scopeRevision === status.scopeRevision && o.sourceRevision === status.sourceRevision &&
      (!runId || batch?.observationIds?.includes(o.id))
    ));
    return { ok: true, section: sec, total: items.length, offset: start, limit: cap, items: items.slice(start, start + cap) };
  }
  if (sec === 'slitherReceipt') {
    return { ok: true, section: 'slitherReceipt', state: status.state, receipt: status.slitherReceipt };
  }

  const snap = status.snapshot;
  const snapshotSlither = snap && receiptMatches(snap.slitherReceipt, snap.scopeRevision, snap.sourceRevision)
    && ['success', 'partial'].includes(snap.slitherReceipt.status) ? snap.slitherReceipt : null;
  if (!snap) {
    return {
      ok: false,
      section: sec,
      state: status.state,
      reasons: status.reasons,
      error: 'No Recon snapshot saved yet. Run Stage 1 Recon and save with audit_recon_save.',
    };
  }

  if (sec === 'summary') {
    return {
      ok: true,
      section: 'summary',
      state: status.state,
      reasons: status.reasons,
      snapshotId: snap.snapshotId,
      scopeRevision: snap.scopeRevision,
      sourceRevision: snap.sourceRevision,
      summary: snap.summary,
      counts: {
        inScopeFiles: snap.inScopeFiles?.length || 0,
        dependencyContext: snap.dependencyContext?.length || 0,
        components: snap.components?.length || 0,
        actors: snap.actors?.length || 0,
        trustBoundaries: snap.trustBoundaries?.length || 0,
        entryPoints: snap.entryPoints?.length || 0,
        externalCalls: snap.externalCalls?.length || 0,
        upgradeability: snap.upgradeability?.length || 0,
        invariants: snap.invariants?.length || 0,
        unknowns: snap.unknowns?.length || 0,
      },
      coverage: snap.coverage,
      staticBatchIds: snap.staticBatchIds || [],
      slitherReceipt: snapshotSlither,
      publishedAt: snap.publishedAt,
    };
  }

  if (sec === 'handoff') {
    if (status.state !== 'ready') {
      return {
        ok: false,
        section: 'handoff',
        state: status.state,
        reasons: status.reasons,
        error: `Recon handoff refused: snapshot is "${status.state}", not "ready". Complete and publish Stage 1 Recon first.`,
      };
    }
    const filterIds = Array.isArray(componentIds) && componentIds.length
      ? new Set(componentIds.map(String))
      : null;
    const knownIds = new Set((snap.components || []).map(c => c.id));
    if (filterIds) {
      const unknown = [...filterIds].filter(id => !knownIds.has(id));
      if (unknown.length) {
        return {
          ok: false,
          section: 'handoff',
          state: status.state,
          error: `Unknown componentIds: ${unknown.join(', ')}`,
          unknownComponentIds: unknown,
        };
      }
    }
    const assignedComponents = filterIds
      ? (snap.components || []).filter(c => filterIds.has(c.id))
      : (snap.components || []);
    const assignedFiles = new Set(assignedComponents.map(c => c.file).filter(Boolean));
    let relevantEntryPoints;
    if (filterIds) {
      relevantEntryPoints = assignedComponents.length
        ? (snap.entryPoints || []).filter(ep => !ep.file || assignedFiles.has(ep.file))
        : [];
    } else {
      relevantEntryPoints = snap.entryPoints || [];
    }

    return {
      ok: true,
      section: 'handoff',
      readOnly: true,
      lane: cleanStr(lane, 80) || 'general',
      state: status.state,
      reasons: status.reasons,
      snapshotId: snap.snapshotId,
      scopeRevision: snap.scopeRevision,
      sourceRevision: snap.sourceRevision,
      summary: snap.summary,
      components: assignedComponents,
      entryPointIds: relevantEntryPoints.map(e => e.id),
      invariantIds: (snap.invariants || []).map(i => i.id),
      trustBoundaryIds: (snap.trustBoundaries || []).map(t => t.id),
      actorIds: (snap.actors || []).map(a => a.id),
      unknowns: snap.unknowns || [],
      coverage: snap.coverage,
      dependencyContext: (snap.dependencyContext || []).slice(0, 50),
      slitherReceipt: snapshotSlither,
      staticBatchIds: snap.staticBatchIds || [],
      staticBatches: stored.staticAnalysis.batches
        .filter(b => terminalBatch(b) && snap.staticBatchIds?.includes(b.runId) && receiptMatches(b, snap.scopeRevision, snap.sourceRevision))
        .map(b => ({
          runId: b.runId, status: b.status, committedGeneration: b.committedGeneration,
          engines: b.engines.map(e => ({
            engine: e.engine, receiptId: e.receiptId, status: e.status, coverage: e.coverage,
            eligibleCount: e.eligibleFiles?.length ?? null, checkedCount: e.checkedFiles?.length ?? null,
            error: e.error,
          })),
          observationIds: ['success','partial'].includes(b.status) ? b.observationIds.filter(id => !filterIds ||
            stored.staticAnalysis.observations.some(o => o.id === id && assignedFiles.has(o.file))) : [],
        })),
      staticCoverageNote: 'Scanner observations are triage context, not evidence; unknown coverage is not a clean result.',
    };
  }

  if (sec === 'all') {
    return {
      ok: true,
      section: 'all',
      state: status.state,
      reasons: status.reasons,
      snapshot: { ...snap, slitherReceipt: snapshotSlither },
      slitherReceipt: snapshotSlither,
    };
  }

  if (sec === 'coverage') {
    return { ok: true, section: 'coverage', state: status.state, snapshotId: snap.snapshotId, coverage: snap.coverage };
  }

  const arraySections = [
    'components',
    'actors',
    'trustBoundaries',
    'entryPoints',
    'externalCalls',
    'upgradeability',
    'invariants',
    'unknowns',
    'inScopeFiles',
    'dependencyContext',
  ];
  if (arraySections.includes(sec)) {
    const list = Array.isArray(snap[sec]) ? snap[sec] : [];
    return {
      ok: true,
      section: sec,
      state: status.state,
      snapshotId: snap.snapshotId,
      total: list.length,
      offset: start,
      limit: cap,
      items: list.slice(start, start + cap),
    };
  }

  return {
    ok: false,
    section: sec,
    error: `Unknown recon section "${sec}".`,
  };
}

async function commitSlitherRunBatch(cwd, {
  leads = [],
  receiptBase = {},
  expectedScopeRevision = null,
  expectedSourceRevision = null,
} = {}) {
  return withAuditLock(cwd, async dir => {
    const scopeRes = await readScope(cwd);
    const sourceInfo = await computeSourceRevision(cwd, scopeRes);
    const base = sanitizeSlitherReceipt(receiptBase);

    const existingBefore = (await readSlitherReceipt(cwd)).receipt;
    if (
      existingBefore
      && existingBefore.runId
      && base.runId
      && existingBefore.runId !== base.runId
      && compareRunRecency(existingBefore, base) > 0
    ) {
      // A later-started overlapping run already committed; never mutate findings or receipts from this older run.
      return {
        ok: false,
        superseded: true,
        stale: false,
        created: 0,
        updated: 0,
        unchanged: 0,
        receipt: existingBefore,
      };
    }

    const writeFinalReceipt = async receiptInput => {
      const finalReceipt = sanitizeSlitherReceipt(receiptInput);
      const existing = await readSlitherReceipt(cwd);
      if (
        existing.receipt
        && existing.receipt.runId
        && finalReceipt.runId
        && existing.receipt.runId !== finalReceipt.runId
        && compareRunRecency(existing.receipt, finalReceipt) > 0
      ) {
        return existing.receipt;
      }
      await ensureGitExclude(cwd);
      await mutateAuditState(cwd, state => { state.slitherReceipt = finalReceipt; });
      return finalReceipt;
    };

    const mismatch = scopeRes.status !== 'confirmed'
      || scopeRes.scopeRevision !== expectedScopeRevision
      || sourceInfo.sourceRevision !== expectedSourceRevision;
    if (mismatch) {
      const receipt = await writeFinalReceipt({
        ...base,
        status: 'partial',
        checkedFiles: [],
        inScopeCount: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        error: 'Scope or sources changed before Slither commit; no leads were imported. Re-run Slither for the current revision.',
      });
      return { ok: false, stale: true, created: 0, updated: 0, unchanged: 0, receipt };
    }

    const findingsRes = await readFindings(cwd);
    if (findingsRes.error) {
      const receipt = await writeFinalReceipt({
        ...base,
        status: 'partial',
        checkedFiles: [],
        inScopeCount: 0,
        created: 0,
        updated: 0,
        unchanged: 0,
        error: `Cannot import Slither leads: findings board is unreadable or invalid (${findingsRes.error}).`,
      });
      return { ok: false, stale: false, error: receipt.error, created: 0, updated: 0, unchanged: 0, receipt };
    }

    const findings = findingsRes.findings;
    const now = new Date().toISOString();
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const lead of leads) {
      if (!lead || typeof lead !== 'object') continue;
      const file = normalizeRelPath(lead.file || '', cwd);
      const line = Math.max(0, Math.floor(Number(lead.line) || 0));
      const vulnClass = normalizeVulnClass(lead.vulnClass || lead.category || 'unspecified');
      const dedupKey = computeDedupKey(file, vulnClass, line, cwd);
      const existingIdx = findings.findIndex(f =>
        (lead.id && f.id === lead.id) || (file && f.dedupKey === dedupKey)
      );
      if (existingIdx >= 0) {
        // Scanner re-imports are strict no-ops for existing findings.
        unchanged++;
        continue;
      }
      let provenance = normalizeProvenance(lead.provenance || (file && line > 0 ? 'source-anchored' : 'hypothesis'));
      if (provenance === 'poc-proven' || provenance === 'poc-compiled') {
        provenance = file && line > 0 ? 'source-anchored' : 'hypothesis';
      }
      const cap = capSeverityForProvenance(lead.severity || 'medium', provenance);
      const title = typeof lead.title === 'string' && lead.title.trim() ? lead.title.trim() : 'Untitled finding';
      findings.push({
        id: lead.id || makeFindingId(dedupKey || `${title}:${now}`),
        dedupKey,
        title,
        file,
        line,
        vulnClass,
        summary: typeof lead.summary === 'string' ? lead.summary.trim() : '',
        impact: '',
        recommendation: '',
        enclosing: lead.enclosing || null,
        source: 'scanner',
        provenance,
        ...cap,
        smoke: 1,
        lanes: typeof lead.lane === 'string' && lead.lane.trim() ? [lead.lane.trim()] : [],
        notes: typeof lead.note === 'string' && lead.note.trim() ? [lead.note.trim()] : [],
        citeCheck: lead.citeCheck || null,
        poc: null,
        refutationReason: null,
        createdAt: now,
        updatedAt: now,
      });
      created++;
    }

    const finalReceipt = sanitizeSlitherReceipt({
      ...base,
      inScopeCount: leads.length,
      created,
      updated,
      unchanged,
    });
    await saveFindings(cwd, findings, dir, { slitherReceipt: finalReceipt });
    return { ok: true, stale: false, created, updated, unchanged, receipt: finalReceipt };
  });
}

module.exports = {
  INVARIANT_CATEGORIES,
  SLITHER_RECEIPT_STATUSES,
  computeSourceRevision,
  reserveSlitherRun,
  readSlitherReceipt,
  writeSlitherReceipt,
  commitSlitherRunBatch,
  readReconSnapshot,
  validateStoredSnapshot,
  saveReconSnapshot,
  getReconStatus,
  getReconSection,
};
