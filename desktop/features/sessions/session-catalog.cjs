const { createHmac, randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { CatalogError, resolveScope, scan, readSelected, readSessionPins } = require('./catalog/omp-metadata.cjs');
const { readSessionPreview, searchSavedMessages, statSelected } = require('./session-preview.cjs');
const { PAGE_SIZE: SEARCH_PAGE, JOURNAL_LIMIT, normalizeQuery, titlePage } = require('./session-search.cjs');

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

function sessionRow(row) {
  const { handle, id, cwd, title, updatedAt, unavailableReason, pinned = false } = row;
  return { handle, id, cwd, title, updatedAt, pinned: Boolean(pinned), ...(unavailableReason && { unavailableReason }) };
}

function pageOf(snapshot, page) {
  const sessions = snapshot.records.slice(page.offset, page.offset + PAGE_SIZE).map(sessionRow);
  const offset = page.offset + sessions.length;
  const { pinsAvailable } = snapshot;
  if (offset === snapshot.records.length) return { status: 'ready', sessions, pinsAvailable };
  if (!page.next) {
    page.next = randomUUID();
    snapshot.cursors.set(page.next, { offset });
  }
  return { status: 'ready', sessions, pinsAvailable, nextCursor: page.next };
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
  #refreshReuse;
  #searchState;
  #previewCache = new Map();
  #filesystemSerial = Promise.resolve();
  #draftSecret = randomBytes(32);

  draftKeyFor(profile, journal) {
    if (!profile || !journal?.identity) return undefined;
    const { mode, name } = profile;
    const { id, path, cwd, identity } = journal;
    return createHmac('sha256', this.#draftSecret)
      .update(JSON.stringify([mode, name, id, path, cwd, identity])).digest('hex');
  }

  clear() {
    ++this.#generation;
    this.#searchState = undefined;
    this.#previewCache.clear();
    this.#snapshot = undefined;
    this.#refreshReuse = undefined;
  }

  // Trusted host only. Object identity fences dialogs and maintenance workers.
  currentScope() { return this.#snapshot; }

  list(options = {}) {
    const refresh = options.cursor === undefined;
    if (!refresh) return this.#list(options, this.#snapshot, this.#generation, false);
    // A second background refresh can supersede the first while #snapshot is
    // intentionally unavailable. Preserve the earlier, complete same-request
    // snapshot solely as a handle-reuse candidate; it is not a current catalog,
    // page, or source of authority. #list still re-reads and verifies every
    // journal, storage root and unavailable/duplicate flag before reuse.
    let key;
    try { key = JSON.stringify(requestScope(options)); } catch { /* #list reports the invalid request */ }
    const candidate = this.#snapshot || this.#refreshReuse;
    const previous = key && candidate?.key === key ? candidate : undefined;
    this.clear();
    this.#refreshReuse = previous;
    const generation = this.#generation;
    const run = this.#filesystemSerial.then(() => this.#list(options, previous, generation, true))
      .finally(() => {
        if (this.#generation === generation) this.#refreshReuse = undefined;
      });
    this.#filesystemSerial = run.catch(() => {});
    return run;
  }

  async #list(options, previous, generation, refresh) {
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
      let unindexed = 0;
      const all = await scan(scope, undefined, checkCurrent, () => { ++unindexed; });
      checkCurrent();
      const pins = await readSessionPins(scope.agentConfig);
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
      const pinned = [];
      for (const row of records) {
        row.unavailableReason = counts.get(row.id) !== 1 ? AMBIGUOUS : !row.cwd ? NO_CWD : undefined;
        if (!row.unavailableReason && pins?.has(row.id)) {
          row.pinned = true;
          pinned.push(row);
        }
        const old = previous?.key === key && previous.scope.root === scope.root && previous.byPath.get(row.path);
        const reuse = old && !old.unavailableReason && !row.unavailableReason &&
          previous.byHandle.has(old.handle) && sameJournal(old, row);
        row.handle = reuse ? old.handle : randomUUID();
        byHandle.set(row.handle, row);
        byPath.set(row.path, row);
      }
      this.#snapshot = { key, request, scope, tempRoot: canonicalTemp,
        records: pinned.length ? pinned.concat(records.filter(row => !row.pinned)) : records,
        recencyRecords: records, titleKeys: undefined, pinsAvailable: pins !== undefined, byHandle, byPath, unindexed, cursors: new Map() };
      return pageOf(this.#snapshot, { offset: 0 });
    } catch (error) { return listFailure(error); }
  }

  search({ query, cursor } = {}) {
    if (typeof query !== 'string') return Promise.resolve(unavailable('Search query is invalid.'));
    const normalized = normalizeQuery(query);
    if (!normalized) {
      this.#searchState = undefined;
      return Promise.resolve({ status: 'ready', hits: [], skipped: 0 });
    }
    let state;
    if (cursor === undefined) {
      const snapshot = this.#snapshot;
      if (!snapshot) return Promise.resolve(unavailable('Refresh sessions before searching.'));
      state = { query: normalized, snapshot, titleOffset: 0, bodyOffset: 0, phase: 'titleExact', skipped: snapshot.unindexed };
      this.#searchState = state;
    } else {
      state = this.#searchState;
      if (!state || state.query !== normalized || state.snapshot !== this.#snapshot || state.cursor !== cursor)
        return Promise.resolve(unavailable('This search page has expired. Search again.'));
      state.cursor = undefined;
    }
    const run = this.#filesystemSerial.then(() => this.#runSearch(state));
    this.#filesystemSerial = run.catch(() => {});
    return run;
  }

  async #runSearch(state) {
    const snapshot = state.snapshot, hits = [];
    const check = () => {
      if (this.#searchState !== state || this.#snapshot !== snapshot) throw new CatalogError(STALE);
    };
    try {
      check();
      while (state.phase !== 'body' && hits.length < SEARCH_PAGE) {
        const titleKeys = snapshot.titleKeys ??= new Array(snapshot.recencyRecords.length);
        const page = titlePage(snapshot.recencyRecords, state.query, state.phase === 'titleExact', state.titleOffset,
          SEARCH_PAGE - hits.length, sessionRow, titleKeys);
        state.titleOffset = page.offset;
        hits.push(...page.hits);
        if (page.done) {
          if (state.phase === 'titleExact') {
            state.phase = 'titleContains';
            state.titleOffset = 0;
          } else state.phase = 'body';
        }
      }
      if (!hits.length && state.phase === 'body') {
        let examined = 0;
        while (state.bodyOffset < snapshot.recencyRecords.length && examined < JOURNAL_LIMIT) {
          check();
          const row = snapshot.recencyRecords[state.bodyOffset++];
          examined++;
          if (row.unavailableReason || !row.cwd) { state.skipped++; continue; }
          try {
            const match = await searchSavedMessages(snapshot.scope, row, state.query, check);
            check();
            if (match) hits.push({ row: sessionRow(row), kind: 'message', ...match });
          } catch {
            check();
            state.skipped++;
          }
        }
      }
      check();
      const more = state.phase !== 'body' || state.bodyOffset < snapshot.recencyRecords.length;
      if (more) {
        state.cursor = randomUUID();
        return { status: 'ready', hits, nextCursor: state.cursor, skipped: state.skipped };
      }
      this.#searchState = undefined;
      return { status: 'ready', hits, skipped: state.skipped };
    } catch (error) {
      return unavailable(error instanceof CatalogError ? error.message : 'Could not search saved chats. Refresh sessions and retry.');
    }
  }

  #previewRequest = 0;

  // Native journals carry parentSession, not a Desktop-maintained ancestry
  // store. Resolve only a row in this exact profile/catalog, never open a
  // parent path taken from an untrusted journal or return that path to the UI.
  async #parentLink(snapshot, row, check) {
    const current = await readSelected(snapshot.scope, row);
    check();
    if (!sameJournal(row, current)) throw new CatalogError(STALE);
    if (current.continuationOf || typeof current.parentSession !== 'string' || !current.parentSession)
      return undefined;
    const parent = current.parentSession;
    let source;
    if (path.isAbsolute(parent) && path.normalize(parent) === parent) {
      source = snapshot.byPath.get(parent);
    } else if (!path.isAbsolute(parent) && !parent.includes(path.sep)) {
      // Whole-session native forks store the UUID rather than a filename.
      const matches = snapshot.records.filter(candidate => candidate.id === parent);
      if (matches.length === 1) source = matches[0];
    }
    if (!source || source === row || source.cwd !== row.cwd || source.unavailableReason)
      return { status: 'unavailable' };
    const verified = await this.resolve(source.handle);
    check();
    if (verified.status !== 'ready' || verified.path !== source.path || verified.identity !== source.identity)
      return { status: 'unavailable' };
    return { status: 'ready', row: sessionRow(source) };
  }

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
    const run = this.#filesystemSerial.then(async () => {
      try {
        check();
        const verifiedPromise = this.resolve(handle);
        const cached = this.#previewCache.get(handle);
        if (cached && cached.snapshot === snapshot) {
          let fresh = true;
          for (const [cachedRow, expected] of cached.stamps) {
            const stamp = await statSelected(snapshot.scope, cachedRow);
            if (!stamp || stamp !== expected) { fresh = false; break; }
          }
          check();
          if (fresh) {
            const verified = await verifiedPromise;
            if (verified.status !== 'ready') return verified;
            check();
            this.#previewCache.delete(handle);
            this.#previewCache.set(handle, cached);
            return cached.response;
          }
          this.#previewCache.delete(handle);
        }
        const stamps = [];
        const primaryStamp = await statSelected(snapshot.scope, row);
        const preview = await readSessionPreview(snapshot.scope, snapshot.request, row, check);
        const primaryAfter = primaryStamp && await statSelected(snapshot.scope, row);
        if (primaryStamp && primaryAfter === primaryStamp) stamps.push([row, primaryStamp]);
        check();
        const verified = await verifiedPromise;
        if (verified.status !== 'ready') return verified;
        check();
        const { planOrigin, hasBlobs, ...result } = preview;
        const earlier = [];
        const seen = new Set([row.id]);
        let origin = planOrigin;
        let cacheable = Boolean(primaryStamp && primaryAfter === primaryStamp && !hasBlobs);
        while (origin && earlier.length < 4 && !seen.has(origin.sourceId)) {
          const source = snapshot.records.find(candidate =>
            candidate.id === origin.sourceId && candidate.cwd === row.cwd && !candidate.unavailableReason);
          if (!source) break;
          seen.add(source.id);
          const confirmed = await this.resolve(source.handle);
          if (confirmed.status !== 'ready') break;
          const sourceStamp = await statSelected(snapshot.scope, source);
          let saved;
          try { saved = await readSessionPreview(snapshot.scope, snapshot.request, source, check, origin); }
          catch (error) { check(); if (error instanceof CatalogError) break; throw error; }
          const sourceAfter = sourceStamp && await statSelected(snapshot.scope, source);
          if (sourceStamp && sourceAfter === sourceStamp && !saved.hasBlobs) stamps.push([source, sourceStamp]);
          else cacheable = false;
          check();
          earlier.unshift(saved.history);
          origin = saved.planOrigin;
        }
        const boundary = { role: 'notice', text: 'OMP started execution with fresh context.', historyBoundary: true };
        if (earlier.length) {
          const archived = [];
          for (const [segment, rows] of earlier.entries()) {
            for (const { entryId, originalPrompt, ...entry } of rows) {
              if (segment > 0 && entry.planReceipt?.originFallback) continue;
              archived.push({ ...entry, archived: true,
                ...(entry.toolCallId && { toolCallId: `plan-history:${segment}:${entry.toolCallId}` }) });
            }
            archived.push(boundary);
          }
          result.history = archived.concat(result.history.filter(entry => !entry.planReceipt?.originFallback));
        }
        if (origin) result.history.unshift({ role: 'notice', text: 'An earlier planning chat is unavailable.' });
        const parentLink = await this.#parentLink(snapshot, row, check);
        // A parent may be removed/replaced independently of the child. Resolve
        // its handle on every preview rather than caching a stale navigation link.
        const response = { status: 'ready', ...result, ...(parentLink && { parentLink }) };
        if (cacheable && !parentLink) {
          this.#previewCache.delete(handle);
          this.#previewCache.set(handle, { snapshot, stamps, response });
          if (this.#previewCache.size > 8) this.#previewCache.delete(this.#previewCache.keys().next().value);
        }
        return response;
      } catch (error) {
        this.#previewCache.delete(handle);
        return unavailable(error instanceof CatalogError ? error.message : 'Could not read the saved conversation. Refresh sessions and retry.');
      }
    });
    this.#filesystemSerial = run.catch(() => {});
    return run;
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
    const oldKey = this.draftKeyFor(snapshot.scope.profile, row);
    const current = await readSelected(snapshot.scope, row);
    if (snapshot !== this.#snapshot || snapshot.byHandle.get(handle) !== row ||
        !current || current.id !== row.id || current.cwd !== row.cwd || current.identity !== after.identity ||
        current.title !== after.title) return false;
    row.identity = current.identity;
    row.title = current.title;
    this.#previewCache.delete(handle);
    return { before: oldKey, after: this.draftKeyFor(snapshot.scope.profile, row) };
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
        draftKey: this.draftKeyFor(scope.profile, row),
        profile: { ...scope.profile }, ...(scope.flat && { sessionDir: scope.root }) };
    } catch (error) {
      snapshot.byHandle.delete(handle);
      return unavailable(error instanceof CatalogError ? error.message : 'The session or its recorded project directory is unavailable. Refresh sessions.');
    }
  }
}

module.exports = { SessionCatalog };
