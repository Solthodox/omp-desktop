'use strict';

// Shared state for trusted local audit entry points. A single versioned row is
// the transaction boundary: readers never combine receipts and findings from
// different writes, and legacy workspace JSON is never a post-cutover writer.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const pinned = new AsyncLocalStorage();
const ENTRY = 'default';
let testDir;

function baseDir() {
  if (process.env.OMP_AUDIT_STORE_DIR) return path.resolve(process.env.OMP_AUDIT_STORE_DIR);
  if (process.env.NODE_TEST_CONTEXT) {
    if (!testDir) {
      testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-audit-test-'));
      process.once('exit', () => fs.rmSync(testDir, { recursive: true, force: true }));
    }
    return testDir;
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'omp-desktop', 'audit-store');
}

function dbPath(root, create) {
  const base = baseDir();
  if (!path.isAbsolute(base)) throw new Error('Audit store must have an absolute app-data path.');
  if (create) fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(base) && !fs.lstatSync(base, { throwIfNoEntry: false })) return null;
  const st = fs.lstatSync(base);
  if (!st.isDirectory() || fs.realpathSync(base) !== base || (st.mode & 0o077) !== 0 ||
      (process.getuid && st.uid !== process.getuid())) {
    throw new Error('Audit store must be a private, canonical app-owned directory (no symlinks).');
  }
  const db = path.join(base, createHash('sha256').update(JSON.stringify([root, ENTRY])).digest('hex') + '.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal', '.migrated', '.init-lock', '.init-lock-journal', '.init-lock-wal', '.init-lock-shm']) {
    const stat = fs.lstatSync(db + suffix, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()))) {
      throw new Error('Refused non-regular or symlinked audit database file.');
    }
  }
  if (!fs.existsSync(db) && fs.existsSync(db + '.migrated')) {
    throw new Error('Migrated audit database is missing; refusing legacy fallback.');
  }
  return create || fs.existsSync(db) ? db : null;
}

function openDB(file) {
  // Loaded lazily so extensions remain discoverable on incompatible hosts.
  let DatabaseSync;
  try { DatabaseSync = process.versions.bun ? require('bun:sqlite').Database : require('node:sqlite').DatabaseSync; }
  catch (error) { throw new Error('This runtime does not provide node:sqlite; audit state was not changed.', { cause: error }); }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA trusted_schema = OFF;');
    return db;
  } catch (err) { db.close(); throw err; }
}

function normalizeStateDefaults(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  if (!Object.prototype.hasOwnProperty.call(state, 'hunt')) state.hunt = null;
  if (!Object.prototype.hasOwnProperty.call(state, 'huntSeq')) state.huntSeq = 0;
  return state;
}

function validateState(s, root) {
  const { validateScopePayload, computeScopeRevision, isValidFindingRow } = require('./audit-schema.cjs');
  const { validateStoredSnapshot } = require('./audit-recon.cjs');
  const obj = v => v && typeof v === 'object' && !Array.isArray(v);
  if (!obj(s) || s.version !== 1 || s.canonicalRoot !== root || s.auditId !== ENTRY ||
      !Number.isSafeInteger(s.generation) || s.generation < 0 ||
      !Number.isSafeInteger(s.huntSeq) || s.huntSeq < 0 ||
      (s.scope !== null && validateScopePayload(s.scope)) ||
      (s.findings !== null && (!obj(s.findings) || !Array.isArray(s.findings.findings) ||
        s.findings.findings.some(f => !isValidFindingRow(f)) ||
        new Set(s.findings.findings.map(f => f.id)).size !== s.findings.findings.length)) ||
      (s.recon !== null && validateStoredSnapshot(s.recon)) ||
      !obj(s.reconHistory) || !obj(s.approvalHistory) ||
      (s.slitherReceipt !== null && (!obj(s.slitherReceipt) || typeof s.slitherReceipt.status !== 'string')) ||
      !Number.isSafeInteger(s.slitherSeq) || s.slitherSeq < 0 ||
      !obj(s.staticAnalysis) || !Number.isSafeInteger(s.staticAnalysis.runSeq) || s.staticAnalysis.runSeq < 0 ||
      !Array.isArray(s.staticAnalysis.batches) || !Array.isArray(s.staticAnalysis.observations) ||
      !Array.isArray(s.staticAnalysis.corroboration) || !obj(s.staticAnalysis.artifacts)) {
    throw new Error('Audit state or legacy migration payload is corrupt or invalid (scope/findings.json/recon/receipt).');
  }
  if (s.approval !== null && (!obj(s.approval) || !s.scope || s.approval.canonicalRoot !== root ||
      s.approval.scopeRevision !== computeScopeRevision(s.scope) ||
      typeof s.approval.approvedBy !== 'string' || !s.approval.approvedBy ||
      !Number.isFinite(Date.parse(s.approval.approvedAt)) || !Array.isArray(s.approval.allowedActions) ||
      s.approval.allowedActions.some(action => !['static-analysis', 'recon-publish'].includes(action)))) {
    throw new Error('Audit scope approval receipt is invalid.');
  }
  if (!require('./audit-static.cjs').validateStaticState(s.staticAnalysis))
    throw new Error('Invalid persisted static analysis receipt graph.');
  if (s.hunt !== null) {
    if (!obj(s.hunt) || !Number.isSafeInteger(s.hunt.runSeq) || s.hunt.runSeq > s.huntSeq)
      throw new Error('Invalid persisted Stage 2 hunt state.');
    const pinned = s.hunt.snapshotId && obj(s.reconHistory) ? s.reconHistory[s.hunt.snapshotId] : null;
    require('./audit-hunt.cjs').validateHuntState(s.hunt, root, { pinnedSnapshot: pinned || null });
  }
  return s;
}

async function legacyState(root) {
  const { resolveAuditDir, readRegularText, validateScopePayload } = require('./audit-schema.cjs');
  const dir = await resolveAuditDir(root);
  async function get(name) {
    if (!dir) return null;
    try {
      const parsed = JSON.parse(await readRegularText(path.join(dir, name)));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('expected a JSON object');
      }
      return parsed;
    }
    catch (err) {
      if (err.code === 'ENOENT') return null;
      throw new Error(`Legacy ${name} migration refused: ${err.message}`, { cause: err });
    }
  }
  // Scope is also the human-editable proposal; invalid proposals must be
  // displayable/recoverable without importing them as authoritative data.
  let scope = null;
  try { scope = await get('scope.json'); } catch {}
  if (scope && validateScopePayload(scope)) scope = null;
  const [findings, recon, sidecar, seq] = await Promise.all(
    ['findings.json', 'recon.json', 'slither-receipt.json', 'slither-seq.json'].map(get));
  const embedded = findings?.slitherReceipt ?? null;
  const newerSidecar = sidecar && (!embedded ||
    (sidecar.runSeq ?? 0) > (embedded.runSeq ?? 0) ||
    ((sidecar.runSeq ?? 0) === (embedded.runSeq ?? 0) && String(sidecar.ranAt) > String(embedded.ranAt)));
  if (seq && (!Number.isSafeInteger(seq.seq) || seq.seq < 0)) throw new Error('Legacy Slither sequence is invalid.');
  return validateState(normalizeStateDefaults({
    version: 1, canonicalRoot: root, auditId: ENTRY, generation: 0, scope, approval: null,
    findings, recon, reconHistory: {}, approvalHistory: {}, slitherReceipt: newerSidecar ? sidecar : embedded,
    slitherSeq: Math.max(seq?.seq ?? 0, embedded?.runSeq ?? 0, sidecar?.runSeq ?? 0),
    staticAnalysis: { runSeq: 0, batches: [], observations: [], corroboration: [], artifacts: {} },
  }), root);
}

function load(db, root) {
  const row = db.prepare('SELECT generation,payload FROM audit_state WHERE singleton = 1').get();
  if (!row) throw new Error('Audit database has no committed generation; refusing fallback.');
  const state = validateState(normalizeStateDefaults(JSON.parse(row.payload)), root);
  if (row.generation !== state.generation) throw new Error('Audit generation mismatch.');
  return state;
}

async function resolveRoot(cwd) {
  if (!path.isAbsolute(cwd)) throw new Error('Audit workspace must be an absolute directory.');
  const root = await fs.promises.realpath(cwd);
  if (!(await fs.promises.stat(root)).isDirectory()) throw new Error('Audit workspace must be a directory.');
  // Preserve workspace confinement even after the legacy files lose authority.
  await require('./audit-schema.cjs').resolveAuditDir(root);
  return root;
}

async function readAuditState(cwd) {
  const root = await resolveRoot(cwd);
  const snapshot = pinned.getStore();
  if (snapshot?.canonicalRoot === root) return structuredClone(snapshot);
  const file = dbPath(root, false);
  if (!file) return legacyState(root);
  const db = openDB(file);
  try { return load(db, root); } finally { db.close(); }
}

async function readAuditGeneration(cwd) {
  const root = await resolveRoot(cwd);
  const file = dbPath(root, false);
  if (!file) return 0;
  const db = openDB(file);
  try {
    const n = db.prepare('SELECT generation FROM audit_state WHERE singleton=1').get()?.generation;
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid audit database generation.');
    return n;
  } finally { db.close(); }
}

async function readAuditView(cwd, fn) {
  const snapshot = await readAuditState(cwd);
  return pinned.run(snapshot, () => fn(snapshot.generation, structuredClone(snapshot)));
}

function syncDir(name) {
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function markMigrated(file) {
  let fd;
  try { fd = fs.openSync(file + '.migrated', 'wx', 0o600); }
  catch (err) { if (err.code === 'EEXIST') return; throw err; }
  try { fs.writeFileSync(fd, '1\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  syncDir(path.dirname(file));
}

function installInitialState(root, destination, legacy) {
  // The app-owned guard is a separate SQLite lock. Its operating-system
  // transaction lock is dropped on process exit, unlike a persisted mutex file.
  const guard = openDB(destination + '.init-lock');
  try {
    guard.exec('BEGIN IMMEDIATE');
    if (!dbPath(root, false)) {
      const staging = fs.mkdtempSync(destination + '.init-');
      try {
        const tempFile = path.join(staging, 'state.sqlite');
        const db = openDB(tempFile);
        try {
          db.exec('BEGIN IMMEDIATE');
          db.exec('CREATE TABLE audit_state (singleton INTEGER PRIMARY KEY CHECK (singleton=1), generation INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;');
          const input = JSON.stringify(legacy);
          db.prepare('INSERT INTO audit_state VALUES (1, 0, ?)').run(input);
          if (JSON.stringify(load(db, root)) !== input) throw new Error('Legacy audit migration parity check failed.');
          db.exec('COMMIT');
          if (JSON.stringify(load(db, root)) !== input) throw new Error('Staged audit database verification failed.');
        } finally { db.close(); }
        // The authoritative path is never opened for creation. A crash before
        // this rename leaves only a uniquely named, non-authoritative scratch.
        fs.renameSync(tempFile, destination);
        syncDir(path.dirname(destination));
        markMigrated(destination);
      } finally { fs.rmSync(staging, { recursive: true, force: true }); }
    }
    guard.exec('COMMIT');
  } catch (err) {
    try { guard.exec('ROLLBACK'); } catch {}
    throw err;
  } finally { guard.close(); }
}

async function mutateAuditState(cwd, mutation) {
  if (pinned.getStore()) throw new Error('Cannot mutate audit state inside a pinned view.');
  const root = await resolveRoot(cwd);
  let file = dbPath(root, false);
  if (!file) {
    let legacy;
    try { legacy = await legacyState(root); }
    catch (err) {
      // A concurrent first writer can complete while this process was reading
      // legacy files; use it if and only if a committed database now exists.
      file = dbPath(root, false);
      if (!file) throw err;
    }
    if (!file) {
      const candidate = dbPath(root, true);
      installInitialState(root, candidate, legacy);
      file = dbPath(root, false);
    }
  }
  // A database already present (even invalid) is never silently replaced with JSON.
  const db = openDB(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const state = load(db, root);
    markMigrated(file);
    const before = JSON.stringify(state);
    const generation = state.generation;
    const result = mutation(state);
    if (result?.then) throw new TypeError('Audit transactions must be synchronous.');
    if (state.generation !== generation) throw new Error('Only the audit store may assign generations.');
    if (JSON.stringify(state) !== before) {
      state.generation++;
      validateState(state, root);
      db.prepare('UPDATE audit_state SET generation=?, payload=? WHERE singleton=1').run(state.generation, JSON.stringify(state));
    }
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  } finally { db.close(); }
}

// Explicit local compatibility export only. Never changes the authority store
// or writes scope.json (an editable human proposal). Refuse use before cutover.
async function exportLegacyState(cwd) {
  const { withAuditLock, atomicWriteJson } = require('./audit-schema.cjs');
  return withAuditLock(cwd, async dir => {
    const root = await resolveRoot(cwd);
    if (!dbPath(root, false)) throw new Error('Legacy audit state has not been migrated.');
    const state = await readAuditState(root);
    const entries = [
      ['findings.json', state.findings],
      ['recon.json', state.recon],
      ['slither-receipt.json', state.findings?.slitherReceipt ||
        (['pending', 'running'].includes(state.slitherReceipt?.status) ? null : state.slitherReceipt)],
    ].filter(([, value]) => value !== null);
    for (const [name] of entries) {
      const row = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false });
      if (row && (!row.isFile() || row.nlink !== 1)) throw new Error(`Refused redirected compatibility export: ${name}`);
    }
    for (const [name, value] of entries) await atomicWriteJson(path.join(dir, name), value);
    return { generation: state.generation, exported: entries.map(([name]) => name) };
  });
}

module.exports = { readAuditState, readAuditGeneration, mutateAuditState, readAuditView, exportLegacyState, ENTRY };
