const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { CatalogError, resolveScope, scan, readSelected } = require('./catalog/omp-metadata.cjs');
const { readSessionPreview } = require('./session-preview.cjs');

const PAGE_SIZE = 50;
const SCOPE_ENV = ['HOME', 'OMP_PROFILE', 'PI_PROFILE', 'PI_CONFIG_DIR', 'PI_CODING_AGENT_DIR',
  'PI_CODING_AGENT_SESSION_DIR', 'XDG_DATA_HOME', 'TMPDIR', 'TMP', 'TEMP'];
const STALE = 'This session selection is no longer current. Refresh sessions.';
const AMBIGUOUS = 'More than one journal has this session ID. Resume is unavailable.';
const NO_CWD = 'The journal has no recorded absolute project directory. Resume is unavailable.';
const unavailable = message => ({ status: 'unavailable', message });
const compare = (a, b) => a === b ? 0 : a < b ? -1 : 1;

function requestScope({ cwd, profile, version, sessionDir, env = process.env }) {
  // Retain only the environment keys that affect this read-only adapter. Do not
  // cache credentials, entire launch environments, or renderer-supplied objects.
  const mode = profile?.mode ?? 'inherited';
  const selection = mode === 'named' ? { mode, name: profile.name } : { mode };
  const scopeEnv = {};
  for (const key of SCOPE_ENV) scopeEnv[key] = env[key];
  return { cwd, profile: selection, version, sessionDir, env: scopeEnv };
}

function sameJournal(a, b) {
  return a && b && !b.foreign && a.path === b.path && a.identity === b.identity && a.id === b.id && a.cwd === b.cwd;
}

function pageOf(snapshot, page) {
  const sessions = snapshot.records.slice(page.offset, page.offset + PAGE_SIZE).map(row => {
    const { handle, id, cwd, title, updatedAt, unavailableReason } = row;
    return { handle, id, cwd, title, updatedAt, ...(unavailableReason && { unavailableReason }) };
  });
  const offset = page.offset + sessions.length;
  if (offset === snapshot.records.length) return { status: 'ready', sessions };
  if (!page.next) {
    page.next = randomUUID();
    snapshot.cursors.set(page.next, { offset });
  }
  return { status: 'ready', sessions, nextCursor: page.next };
}

function listFailure(error) {
  if (error instanceof CatalogError) return unavailable(error.message);
  if (error.code === 'EACCES' || error.code === 'EPERM') return unavailable('Permission denied while listing this session scope.');
  return unavailable('Could not read sessions in this project and profile.');
}

// One per window/document. No global index, writer, or persisted handles.
class SessionCatalog {
  #generation = 0;
  #snapshot;

  clear() {
    ++this.#generation;
    this.#snapshot = undefined;
  }

  async list(options = {}) {
    const previous = this.#snapshot;
    const refresh = options.cursor === undefined;
    if (refresh) this.clear(); // immediately revoke the old cursor, including during the scan
    const generation = this.#generation;
    try {
      const request = requestScope(options);
      const key = JSON.stringify(request);
      if (!refresh) {
        const page = previous?.key === key && previous.cursors.get(options.cursor);
        return page ? pageOf(previous, page) : unavailable('This session page has expired. Refresh sessions.');
      }
      const checkCurrent = () => {
        if (this.#generation !== generation) throw new CatalogError(STALE);
      };
      const scope = await resolveScope(request);
      const { env } = request;
      const temp = path.resolve(request.cwd, env.TMPDIR || env.TMP || env.TEMP || '/tmp');
      const canonicalTemp = await fs.realpath(temp).catch(() => temp);
      const all = await scan(scope, undefined, checkCurrent);
      if (this.#generation !== generation) return unavailable(STALE);
      const counts = new Map();
      for (const row of all) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
      // Hide only OMP's temp root, not real worktrees below it. Hidden rows
      // still count toward duplicate-ID detection above.
      const records = all.filter(row => {
        if (row.foreign) return false;
        const cwd = row.cwd && path.resolve(row.cwd);
        return cwd !== temp && cwd !== canonicalTemp;
      });
      records.sort((a, b) => compare(b.mtimeNs, a.mtimeNs) || compare(a.path, b.path) || compare(a.id, b.id));
      const byHandle = new Map();
      const byPath = new Map();
      for (const row of records) {
        row.unavailableReason = counts.get(row.id) !== 1 ? AMBIGUOUS : !row.cwd ? NO_CWD : undefined;
        const old = previous?.key === key && previous.scope.root === scope.root && previous.byPath.get(row.path);
        const reuse = old && !old.unavailableReason && !row.unavailableReason &&
          previous.byHandle.has(old.handle) && sameJournal(old, row);
        row.handle = reuse ? old.handle : randomUUID();
        byHandle.set(row.handle, row);
        byPath.set(row.path, row);
      }
      this.#snapshot = { key, request, scope, records, byHandle, byPath, cursors: new Map() };
      return pageOf(this.#snapshot, { offset: 0 });
    } catch (error) { return listFailure(error); }
  }

  #previewRequest = 0;

  async preview(handle) {
    const snapshot = this.#snapshot;
    const row = snapshot?.byHandle.get(handle);
    if (!row) return unavailable(STALE);
    if (row.unavailableReason) return unavailable(row.unavailableReason);
    const request = ++this.#previewRequest;
    const check = () => {
      if (this.#previewRequest !== request || this.#snapshot !== snapshot || !snapshot.byHandle.has(handle))
        throw new CatalogError(STALE);
    };
    try {
      const history = await readSessionPreview(snapshot.scope, snapshot.request, row, check);
      check();
      // Bind the staged result to the still-selected inode, profile and unique ID,
      // even if the file was replaced or a second copy appeared during blob reads.
      const verified = await this.resolve(handle);
      if (verified.status !== 'ready') return verified;
      check();
      return { status: 'ready', history };
    } catch (error) {
      return unavailable(error instanceof CatalogError ? error.message : 'Could not read the saved conversation. Refresh sessions and retry.');
    }
  }

  // A page is a display limit, never an authorization or membership list.
  async managementPlan(handle, kind) {
    const snapshot = this.#snapshot;
    const anchor = snapshot?.byHandle.get(handle);
    if (!anchor || !['session', 'workspace'].includes(kind)) return unavailable(STALE);
    try {
      const current = () => {
        if (this.#snapshot !== snapshot || !snapshot.byHandle.has(handle)) throw new CatalogError(STALE);
      };
      const scope = await resolveScope(snapshot.request);
      if (scope.root !== snapshot.scope.root) return unavailable(STALE);
      const all = await scan(scope, undefined, current);
      current();
      if (!anchor.cwd || !all.some(row => sameJournal(anchor, row))) return unavailable(STALE);
      const ids = new Map();
      for (const row of all) ids.set(row.id, (ids.get(row.id) || 0) + 1);
      const targets = all.filter(row => !row.foreign && (kind === 'workspace' ? row.cwd === anchor.cwd : row.path === anchor.path));
      if (targets.some(row => ids.get(row.id) !== 1)) return unavailable('An affected session ID is ambiguous. Nothing was changed.');
      targets.sort((a, b) => compare(a.path, b.path));
      return { status: 'ready', root: scope.root, flat: scope.flat, profile: scope.profile,
        project: snapshot.request.cwd, cwd: anchor.cwd, id: anchor.id,
        projects: [...new Set([snapshot.request.cwd, ...all.map(row => row.cwd).filter(Boolean)])],
        targets: targets.map(({ id, path, identity, mtimeNs }) => ({ id, path, identity, modified: String(mtimeNs) })) };
    } catch (error) { return listFailure(error); }
  }

  // A legacy title slot may be added via OMP's atomic rewrite. Only the
  // installed helper that held the lease can attest its replacement inode.
  async acknowledgeRename(handle, before, after) {
    const snapshot = this.#snapshot;
    const row = snapshot?.byHandle.get(handle);
    if (!row || row.path !== before.path || row.id !== before.id || row.identity !== before.identity) return false;
    const current = await readSelected(snapshot.scope, row);
    if (snapshot !== this.#snapshot || snapshot.byHandle.get(handle) !== row ||
        !current || current.id !== row.id || current.cwd !== row.cwd || current.identity !== after.identity ||
        current.title !== after.title) return false;
    row.identity = current.identity;
    return true;
  }

  // Main process only: never send this result (especially `path`) over the bridge.
  async resolve(handle) {
    const snapshot = this.#snapshot;
    const row = snapshot?.byHandle.get(handle);
    if (!row) return unavailable(STALE);
    if (row.unavailableReason) return unavailable(row.unavailableReason);
    try {
      // Other writers can move/replace this path, add a duplicate anywhere in
      // the same scope, or initialize an XDG root between listing and selection.
      const scope = await resolveScope(snapshot.request);
      if (scope.root !== snapshot.scope.root) throw new CatalogError(STALE);
      const checkCurrent = () => {
        if (this.#snapshot !== snapshot || !snapshot.byHandle.has(handle)) throw new CatalogError(STALE);
      };
      const matches = await scan(scope, row.id, checkCurrent);
      if (matches.length > 1) throw new CatalogError(AMBIGUOUS);
      if (!sameJournal(row, matches[0])) throw new CatalogError(STALE);
      if (!(await fs.stat(row.cwd)).isDirectory()) throw new CatalogError('The recorded project directory is unavailable.');
      await fs.access(row.cwd, constants.X_OK);
      checkCurrent();
      // The target may have been the first file in a long collision scan.
      // Re-open its pinned parent and check the exact leaf immediately before handoff.
      const selected = await readSelected(scope, row);
      if (!sameJournal(row, selected)) throw new CatalogError(STALE);
      checkCurrent();
      return { status: 'ready', path: row.path, id: row.id, cwd: row.cwd, title: selected.title, identity: row.identity,
        profile: { ...scope.profile }, ...(scope.flat && { sessionDir: scope.root }) };
    } catch (error) {
      snapshot.byHandle.delete(handle);
      return unavailable(error instanceof CatalogError ? error.message : 'The session or its recorded project directory is unavailable. Refresh sessions.');
    }
  }
}

module.exports = { SessionCatalog };
