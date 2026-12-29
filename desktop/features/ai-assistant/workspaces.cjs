'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { SessionCatalog } = require('../sessions/session-catalog.cjs');
const { setSessionPinned } = require('../sessions/session-pin.cjs');
const { validateAskAnswers } = require('../tools/rpc-dialogs.cjs');
const { eligible: eligibleReportedChanges } = require('../tools/reported-changes.js');
const { scopeKey, revealWithinDeadline } = require('../workspace/profile-reveal.cjs');
const { MAX_MCP_TEXT_BYTES } = require('./tools.cjs');
const { runAssistantCommands, requestedMode } = require('./native-commands.cjs');
const { MODE_NAMES } = require('../chat/assistant-native-modes.cjs');
const { NATIVE_CONTROLS } = require('../chat/assistant-native-control.cjs');

const PAGE_SIZE = 50;
const PREPARE_TIMEOUT_MS = 30_000;
const IDLE_RELEASE_MS = 10 * 60 * 1000;
const MAX_CHANGES = 200;
const MAX_PAGE_CURSORS = 64;
const modeHandoffs = new WeakSet();

function supportsAssistantTurns(writer) {
  return Boolean(writer && (writer.surface === 'interactive'
    ? ['tools','plan','goal','vibe'].includes(writer.activeMode)
    : writer.mode === 'tools' && writer.validated && writer.decoder?.version === 2 && writer.dailyWire));
}

function sameJournal(a, b) {
  return Boolean(a?.id && a.path && a.identity && a.id === b?.id &&
    a.path === b.path && a.identity === b.identity && a.cwd === b.cwd);
}

function journalKey(row) {
  return JSON.stringify([row.id, row.path, row.identity, row.cwd]);
}

function opaqueId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function shortHash(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 6);
}

function hasDotGitComponent(relative) {
  if (typeof relative !== 'string' || !relative) return false;
  return relative.split(/[\\/]+/).some(part => part.toLowerCase() === '.git');
}

function disambiguateProjectLabels(cwds) {
  const byBase = new Map();
  for (const cwd of cwds) {
    const clean = cwd.replace(/\/+$/, '');
    const split = clean.lastIndexOf('/') + 1;
    const base = clean.slice(split) || '/';
    let list = byBase.get(base);
    if (!list) { list = []; byBase.set(base, list); }
    list.push({ cwd, base, parent: clean.slice(0, split) });
  }
  const labels = new Map();
  for (const [base, entries] of byBase) {
    if (entries.length === 1) {
      labels.set(entries[0].cwd, base);
      continue;
    }
    let prefix = entries[0].parent;
    for (const entry of entries.slice(1)) {
      while (prefix && !entry.parent.startsWith(prefix)) {
        prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
      }
    }
    for (const entry of entries) {
      const ctx = entry.parent.slice(prefix.length, -1) || (entry.parent === '/' ? '/' : '.');
      labels.set(entry.cwd, `${base} (${ctx})`);
    }
  }
  return labels;
}

function projectHistoryMessages(messages = []) {
  const projected = [];
  for (const entry of messages) {
    if (!entry || entry.archived) continue;
    if (entry.role !== 'user' && entry.role !== 'assistant') continue;
    const text = typeof entry.text === 'string' ? entry.text : '';
    const attachments = Array.isArray(entry.images) ? entry.images.length
      : Array.isArray(entry.attachments) ? entry.attachments.length
        : Number.isInteger(entry.attachmentCount) ? entry.attachmentCount : 0;
    if (!text && !attachments) continue;
    projected.push({
      role: entry.role,
      text,
      ...(attachments > 0 ? { attachmentCount: attachments } : {}),
    });
  }
  return projected;
}

function isTerminalChildStatus(status) {
  return ['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(String(status || '').toLowerCase());
}

function createAssistantWorkspaces({
  chatWindows,
  createWorkspace,
  getShellHost = () => null,
  getBrowserHost = () => null,
  getLlamaManager = () => null,
  onChanged = () => {},
  idleReleaseMs = IDLE_RELEASE_MS,
  prepareTimeoutMs = PREPARE_TIMEOUT_MS,
  catalogFactory = () => new SessionCatalog(),
  pinHelper,
} = {}) {
  const registeredViews = new Map(); // WebContentsView -> viewApi
  const inFlightOpens = new Map(); // identityKey -> Promise
  let grant = null; // null | grantContext
  let idleTimer = null;
  let disposed = false;

  // Per-view persistent UI association (survives turn completion, cleared on release/revoke)
  const managedChats = new Map(); // view -> managedRecord

  function notifyChanged() {
    if (disposed) return;
    try { onChanged(); } catch { /* ignore */ }
    try { chatWindows?.broadcastActivity?.(); } catch { /* ignore */ }
  }

  function currentActiveViewApi() {
    const active = chatWindows?.active;
    if (active && registeredViews.has(active)) return registeredViews.get(active);
    for (const api of registeredViews.values()) return api;
    return null;
  }

  function currentScope() {
    const api = currentActiveViewApi();
    return api?.getScope?.() || null;
  }

  function startIdleReaper() {
    stopIdleReaper();
    if (!idleReleaseMs || idleReleaseMs <= 0) return;
    idleTimer = setInterval(() => {
      void reapIdleHiddenViews();
    }, Math.min(60_000, Math.max(1000, Math.floor(idleReleaseMs / 4))));
    idleTimer.unref?.();
  }

  function stopIdleReaper() {
    if (idleTimer) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
  }

  async function reapIdleHiddenViews() {
    if (disposed) return;
    const cutoff = Date.now() - idleReleaseMs;
    for (const [view, record] of [...managedChats]) {
      if (!record.createdByAssistant) continue;
      if (!chatWindows?.isNeverPresented?.(view)) continue;
      if (record.lastActivityAt > cutoff) continue;
      if (record.activeTurn && !record.activeTurn.settled) continue;
      if (record.pendingQuestion || record.pendingHumanKind) continue;
      const hasEmbeddedBrowser = Boolean(
        record.embeddedBrowser &&
        getBrowserHost()?.hasLiveBrowser?.(record.embeddedBrowser.key, record.embeddedBrowser.instance),
      );
      if (record.terminalOpen || record.browserOpen || record.auditOpen || hasEmbeddedBrowser) continue;
      const viewApi = registeredViews.get(view);
      if (!viewApi) { managedChats.delete(view); continue; }
      const writer = viewApi.getWriter?.();
      if (writer?.activeTurn || writer?.dialogWaiting || writer?.pendingReview || writer?.checking) continue;
      const children = await Promise.resolve(viewApi.listChildren?.()).catch(() => []);
      if (Array.isArray(children) && children.some(c => !isTerminalChildStatus(c.status))) continue;
      await releaseManagedView(view, 'idle-reap');
    }
  }

  function createManagedRecord(view, { scopeKey, providerId, createdByAssistant, projectLabel, workspaceKey = '', title }) {
    const existing = managedChats.get(view);
    if (existing) {
      existing.lastActivityAt = Date.now();
      if (title) existing.title = title;
      if (projectLabel) existing.projectLabel = projectLabel;
      existing.workspaceKey = workspaceKey;
      return existing;
    }
    const record = {
      uiId: opaqueId('ui'),
      revision: 1,
      view,
      scopeKey,
      providerId: providerId || 'dot',
      createdByAssistant: Boolean(createdByAssistant),
      projectLabel: projectLabel || 'Project',
      workspaceKey,
      title: title || 'New chat',
      state: 'idle',
      action: '',
      activeTurn: null,
      lastTurn: null,
      pendingQuestion: null,
      pendingHumanKind: '',
      terminalOpen: false,
      browserOpen: false,
      auditOpen: false,
      autoresearchStartedByAssistant: false,
      sideChats: new Map(),
      toolCards: new Map(), // toolCallId -> card
      subagentCursors: new Map(),
      subagentHistory: new Map(),
      waiters: new Set(),
      lastActivityAt: Date.now(),
    };
    managedChats.set(view, record);
    return record;
  }

  // Only known UI labels, never RPC arguments, prompts, or tool output, may enter the rail.
  function activityLabel(action) {
    if (typeof action !== 'string') return '';
    if (/^(?:Opened|Attached|Sent prompt|Send failed|Answered question|Stopping turn|Git inspect|Changes inspect|Subagents list|Subagent (?:read|steer|stop review)|Side chat (?:history|ask|cancel)|Autoresearch (?:read|state|start|stop)|Switching to interactive|Switching to native interactive|Terminal (?:open|write|interrupt|close|closed)|Audit (?:open|closed)|Reply completed|Identity error|Continuation proposed|Turn failed|Turn stopped|Waiting for answer|Review completed|Plan reviewed locally|Connection closed|Stopped by user|Stopped on access end)$/.test(action)) return action;
    if (/^Needs review \(/.test(action)) return 'Needs your review';
    if (/^(?:Changed \/(?:model|effort|advisor|extended-context|compact|rename|pin|unpin|skillful|sampling|fast|ultrafast|slow|plan|goal|vibe)|Entered \/plan)$/.test(action)) return action;
    if (/^Browser (?:· )?(?:snapshot|open|navigate|back|forward|reload|click|scroll|type|press|screenshot|wait|closed?)$/.test(action)) return action;
    if (/^Browser /.test(action)) return 'Browser activity';
    if (/^Files (?:list|preview)$/.test(action)) return action;
    if (/^Llama /.test(action)) return 'Local model activity';
    return '';
  }

  function touchRecord(record, patch = {}) {
    if (!record) return;
    Object.assign(record, patch);
    record.lastActivityAt = Date.now();
    if (patch.action === 'Sent prompt') record.railTurn = { start: record.lastActivityAt, elapsedMs: null };
    else if (record.railTurn && record.railTurn.elapsedMs === null && record.activeTurn?.settled &&
      ['completed', 'cancelled', 'failed', 'error'].includes(patch.state)) {
      record.railTurn.elapsedMs = Math.max(0, record.lastActivityAt - record.railTurn.start);
    }
    const label = activityLabel(patch.action);
    if (label) {
      const events = record.recentActivity ||= [];
      const last = events.at(-1);
      if (last?.label === label) last.at = record.lastActivityAt;
      else {
        events.push({ label, at: record.lastActivityAt });
        if (events.length > 6) events.shift();
      }
    }
    record.revision += 1;
    notifyChanged();
  }

  function wakeWaiters(record) {
    if (!record) return;
    for (const wake of [...record.waiters]) {
      try { wake(); } catch { /* ignore */ }
    }
  }

  function beginGrant({ epoch, providerId, scopeKey, scope, customWorkspaces = [] }) {
    grant = {
      epoch,
      providerId,
      scopeKey,
      scope,
      catalog: catalogFactory(),
      customWorkspaces: new Set(customWorkspaces),
      projectById: new Map(), // projectId -> canonical cwd
      projectIdByCwd: new Map(), // canonical cwd -> projectId
      uiWorkspaceByCwd: new Map(), // verified canonical cwd -> presentation-only ID, scoped to this grant
      chatById: new Map(), // chatId -> { kind: 'catalog'|'view', view?, handle?, id?, path?, cwd?, identity?, projectId?, title? }
      chatIdByView: new Map(), // view -> chatId
      chatIdByJournalKey: new Map(), // `${id}\0${path}` -> chatId
      pageCursors: new Map(), // cursor -> { kind, items, offset, ... }
      childById: new Map(), // childId -> { view, token, generation }
      turnById: new Map(), // turnId -> { record, turn }
      questionById: new Map(), // questionId -> { record, turn, requestId, questions, finish, consumed }
    };
    startIdleReaper();
    notifyChanged();
  }

  function addCustomWorkspace(grantEpoch, canonicalPath) {
    if (!grant || grant.epoch !== grantEpoch) return;
    grant.customWorkspaces.add(canonicalPath);
  }

  function endGrant(reason = 'OMP access ended.') {
    const prev = grant;
    grant = null;
    stopIdleReaper();

    if (prev) {
      // Cancel all pending assistant-delegated questions? Leave native ask pending for human or cancel?
      // Plan: "On loss abort outstanding waits, deny stale handles and callbacks, stop only
      // assistant-originated live actions and release their resources without interrupting separate human work."
      for (const q of prev.questionById.values()) {
        q.consumed = true;
      }
      prev.questionById.clear();
      prev.catalog.clear();
    }

    for (const [view, record] of [...managedChats]) {
      if (record.pendingQuestion) {
        record.pendingQuestion.consumed = true;
        record.pendingQuestion = null;
      }
      const viewApi = registeredViews.get(view);
      for (const { writer, nativeId } of record.sideChats.values()) {
        if (viewApi?.getWriter?.() === writer) void Promise.resolve(writer.btwCancel?.(nativeId)).catch(() => {});
      }
      record.sideChats.clear();
      if (record.activeTurn && !record.activeTurn.settled) {
        const turn = record.activeTurn;
        turn.status = 'cancelled';
        turn.reason = reason;
        turn.settled = true;
        record.state = 'cancelled';
        record.action = 'Stopped on access end';
        wakeWaiters(record);
        if (viewApi) {
          void Promise.resolve(viewApi.abortAssistantTurn?.(turn.turnId, turn.writer, turn.generation)).catch(() => {});
        }
      }
      const researchOwner = record.autoresearchStartedByAssistant;
      record.autoresearchStartedByAssistant = false;
      if (researchOwner && viewApi?.getWriter?.() === researchOwner) {
        void Promise.resolve(researchOwner.autoresearch('stop', '')).catch(() => {});
      }
      if (record.auditOpen && viewApi) {
        record.auditOpen = false;
        void Promise.resolve(viewApi.closeAssistantAudit?.()).catch(() => {});
      }
      record.terminalOpen = false;
      record.browserOpen = false;
      record.revision += 1;
      wakeWaiters(record);
      managedChats.delete(view);
      if (record.createdByAssistant && chatWindows.isNeverPresented(view)) chatWindows.releaseBackground(view);
    }

    // Release assistant-owned PTYs and browsers only (never human shells/browsers).
    void Promise.resolve(getShellHost()?.dropAllAssistantShells?.()).catch(() => {});
    try { getBrowserHost()?.dropAllAssistantBrowsers?.(); } catch { /* ignore */ }
    notifyChanged();
  }

  function projectIdFor(g, cwd, verifiedDirectory = false) {
    // Never expose the prj_ capability in the renderer. IDs for grouping are minted
    // independently, only after host realpath verification, never from labels.
    if (verifiedDirectory && !g.uiWorkspaceByCwd.has(cwd)) g.uiWorkspaceByCwd.set(cwd, opaqueId('uiws'));
    let pid = g.projectIdByCwd.get(cwd);
    if (!pid) {
      pid = opaqueId('prj');
      g.projectIdByCwd.set(cwd, pid);
      g.projectById.set(pid, cwd);
    }
    return pid;
  }

  function chatIdForView(g, view, meta = {}) {
    const api = registeredViews.get(view);
    const generation = api?.getGeneration?.();
    const writer = api?.getWriter?.();
    const key = meta.identity ? journalKey(meta) : '';
    let cid = g.chatIdByView.get(view);
    const prior = g.chatById.get(cid);
    if (!prior || prior.writer !== writer || prior.generation !== generation ||
        (prior.identity && !sameJournal(prior, meta))) {
      cid = (key && g.chatIdByJournalKey.get(key)) || opaqueId('cht');
      g.chatIdByView.set(view, cid);
    }
    if (key) g.chatIdByJournalKey.set(key, cid);
    g.chatById.set(cid, {
      kind: 'view',
      view,
      writer,
      generation,
      ...(meta.handle ? { handle: meta.handle } : {}),
      ...(meta.id ? { id: meta.id } : {}),
      ...(meta.path ? { path: meta.path } : {}),
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
      ...(meta.identity ? { identity: meta.identity } : {}),
      ...(meta.projectId ? { projectId: meta.projectId } : {}),
      ...(meta.title ? { title: meta.title } : {}),
    });
    return cid;
  }

  function chatIdForCatalogRow(g, row, projectId) {
    const jkey = journalKey(row);
    let cid = g.chatIdByJournalKey.get(jkey);
    // Check if an already-retained view owns this exact journal
    for (const [view, api] of registeredViews) {
      const target = api.getTarget?.();
      const scope = api.getScope?.();
      if (scope?.scopeKey === g.scopeKey && sameJournal(row, target)) {
        return chatIdForView(g, view, {
          handle: row.handle,
          id: row.id,
          path: row.path,
          cwd: row.cwd,
          identity: row.identity || target.identity,
          projectId,
          title: row.savedTitle || `Chat ${shortHash(row.id)}`,
        });
      }
    }
    if (!cid) {
      cid = opaqueId('cht');
      g.chatIdByJournalKey.set(jkey, cid);
    }
    g.chatById.set(cid, {
      kind: 'catalog',
      handle: row.handle,
      id: row.id,
      path: row.path,
      cwd: row.cwd,
      identity: row.identity,
      projectId,
      title: row.savedTitle || `Chat ${shortHash(row.id)}`,
    });
    return cid;
  }

  async function refreshPrivateCatalog(g) {
    const scope = g.scope;
    if (g.refreshing) return g.refreshing;
    g.refreshing = (async () => {
      const listed = await g.catalog.list({
        cwd: scope.project,
        profile: scope.profile,
        version: scope.version,
        env: process.env,
      });
      const snapshot = g.catalog.currentScope();
      if (grant !== g || listed.status !== 'ready' || scopeKey(scope.executable, snapshot?.scope) !== g.scopeKey) {
        throw new Error('OMP session catalog no longer matches the granted profile.');
      }
      return snapshot;
    })();
    try { return await g.refreshing; }
    finally { g.refreshing = null; }
  }

  async function collectEligibleProjects(g) {
    const snap = await refreshPrivateCatalog(g);
    const candidates = new Set();
    if (g.scope?.project) candidates.add(g.scope.project);
    for (const api of registeredViews.values()) {
      const s = api.getScope?.();
      if (s?.scopeKey !== g.scopeKey) continue;
      if (s.project) candidates.add(s.project);
      const t = api.getTarget?.();
      if (t?.cwd) candidates.add(t.cwd);
    }
    for (const row of snap?.records || []) {
      if (!row.unavailableReason && row.cwd) candidates.add(row.cwd);
    }
    for (const dir of g.customWorkspaces) {
      candidates.add(dir);
    }

    const verified = [];
    const seen = new Set();
    for (const raw of candidates) {
      if (typeof raw !== 'string' || !path.isAbsolute(raw)) continue;
      try {
        const real = await fs.realpath(raw);
        if (!(await fs.stat(real)).isDirectory()) continue;
        if (seen.has(real)) continue;
        seen.add(real);
        verified.push(real);
      } catch { /* skip missing/unreadable */ }
    }
    verified.sort();
    const labels = disambiguateProjectLabels(verified);
    const chatCounts = new Map();
    for (const row of snap?.records || []) {
      if (row.unavailableReason || !row.cwd) continue;
      const real = await fs.realpath(row.cwd).catch(() => row.cwd);
      chatCounts.set(real, (chatCounts.get(real) || 0) + 1);
    }
    return {
      snap,
      projects: verified.map(cwd => ({
        cwd,
        projectId: projectIdFor(g, cwd, true),
        label: labels.get(cwd) || path.basename(cwd) || 'Project',
        chatCount: chatCounts.get(cwd) || 0,
      })),
    };
  }

  function paginate(g, kind, items, cursor) {
    let offset = 0;
    let source = items;
    if (cursor) {
      const saved = g.pageCursors.get(cursor);
      if (!saved || saved.kind !== kind) {
        return { ok: false, status: 'stale', error: 'Page cursor expired or invalid. Re-run without cursor.' };
      }
      source = saved.items;
      offset = saved.offset;
    }
    const slice = [];
    let remainingBytes = MAX_MCP_TEXT_BYTES - 1024;
    let nextOffset = offset;
    for (; nextOffset < source.length && slice.length < PAGE_SIZE; nextOffset += 1) {
      const item = source[nextOffset];
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > remainingBytes) {
        if (slice.length) break;
        return { ok: false, status: 'limit', error: 'A page entry exceeds the response size limit.' };
      }
      remainingBytes -= bytes;
      slice.push(item);
    }
    let nextCursor;
    if (nextOffset < source.length) {
      nextCursor = opaqueId('cur');
      if (g.pageCursors.size >= MAX_PAGE_CURSORS) g.pageCursors.delete(g.pageCursors.keys().next().value);
      g.pageCursors.set(nextCursor, { kind, items: source, offset: nextOffset });
    }
    return { ok: true, items: slice, nextCursor };
  }

  async function handleProjects(g, params) {
    if (params.cursor) {
      const page = paginate(g, 'projects', [], params.cursor);
      if (!page.ok) return page;
      return {
        status: 'ready',
        projects: page.items,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    const { projects } = await collectEligibleProjects(g);
    const projected = projects.map(({ projectId, label, chatCount }) => ({ projectId, label, chatCount }));
    const page = paginate(g, 'projects', projected, undefined);
    return {
      status: 'ready',
      projects: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async function handleChats(g, params) {
    const pageKind = `chats:${params.projectId || ''}`;
    if (params.cursor) {
      const page = paginate(g, pageKind, [], params.cursor);
      if (!page.ok) return page;
      return {
        status: 'ready',
        chats: page.items,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    let filterCwd = '';
    if (params.projectId) {
      filterCwd = g.projectById.get(params.projectId) || '';
      if (!filterCwd) return { ok: false, status: 'stale', error: 'Unknown or stale projectId. List projects again.' };
    }
    const { snap, projects } = await collectEligibleProjects(g);
    const labelByCwd = new Map(projects.map(p => [p.cwd, p.label]));
    const rows = [];
    const seenChatIds = new Set();

    // Include connected retained owners in this scope first.
    for (const [view, api] of registeredViews) {
      const s = api.getScope?.();
      const writer = api.getWriter?.();
      const target = api.getTarget?.();
      if (!writer || s?.scopeKey !== g.scopeKey || !target?.cwd) continue;
      const realCwd = await fs.realpath(target.cwd).catch(() => target.cwd);
      if (filterCwd && realCwd !== filterCwd) continue;
      const pid = projectIdFor(g, realCwd);
      const catalogRow = target.path ? snap?.byPath?.get(target.path) : null;
      const title = (catalogRow && catalogRow.id === target.id && catalogRow.savedTitle) ||
        managedChats.get(view)?.title || `Chat ${shortHash(target.id || String(api.getGeneration?.()))}`;
      const cid = chatIdForView(g, view, {
        handle: catalogRow?.handle,
        id: target.id,
        path: target.path,
        cwd: realCwd,
        identity: target.identity,
        projectId: pid,
        title,
      });
      seenChatIds.add(cid);
      const busy = Boolean(writer.activeTurn || writer.checking || writer.dialogWaiting || writer.pendingReview);
      rows.push({
        chatId: cid,
        projectId: pid,
        projectLabel: labelByCwd.get(realCwd) || path.basename(realCwd) || 'Project',
        title,
        connected: true,
        busy,
        updatedAt: catalogRow?.updatedAt || new Date().toISOString(),
      });
    }

    // Add saved chats from private catalog (read-only).
    for (const row of snap?.records || []) {
      if (row.unavailableReason || !row.cwd) continue;
      const realCwd = await fs.realpath(row.cwd).catch(() => row.cwd);
      if (filterCwd && realCwd !== filterCwd) continue;
      const pid = projectIdFor(g, realCwd);
      const cid = chatIdForCatalogRow(g, row, pid);
      if (seenChatIds.has(cid)) continue;
      seenChatIds.add(cid);
      rows.push({
        chatId: cid,
        projectId: pid,
        projectLabel: labelByCwd.get(realCwd) || path.basename(realCwd) || 'Project',
        title: row.savedTitle || `Chat ${shortHash(row.id)}`,
        connected: false,
        busy: false,
        updatedAt: row.updatedAt || '',
      });
    }

    const page = paginate(g, pageKind, rows, undefined);
    return {
      status: 'ready',
      chats: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async function handleHistory(g, params) {
    const pageKind = `history:${params.chatId}`;
    if (params.cursor) {
      const page = paginate(g, pageKind, [], params.cursor);
      if (!page.ok) return page;
      return {
        status: 'ready',
        chatId: params.chatId,
        messages: page.items,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    const ref = g.chatById.get(params.chatId);
    if (!ref) return { ok: false, status: 'stale', error: 'Unknown or stale chatId.' };

    // Always read-only via private SessionCatalog; never open a writer.
    const snap = await refreshPrivateCatalog(g);
    if (!ref.identity && ref.kind === 'view') {
      const api = registeredViews.get(ref.view);
      if (api?.getWriter?.() !== ref.writer || api?.getGeneration?.() !== ref.generation) {
        return { ok: false, status: 'stale', error: 'This chat is no longer connected.' };
      }
      return { status: 'ready', chatId: params.chatId, messages: [] };
    }
    const catalogRow = ref.path ? snap?.byPath?.get(ref.path) : null;
    if (!sameJournal(ref, catalogRow) || catalogRow.unavailableReason) {
      return { ok: false, status: 'stale', error: 'The saved journal was removed, replaced, or is ambiguous.' };
    }
    const { handle } = catalogRow;
    const resolved = await g.catalog.resolve(handle);
    if (resolved.status !== 'ready') {
      return { ok: false, status: 'stale', error: resolved.message || 'Could not resolve saved chat.' };
    }
    const preview = await g.catalog.preview(handle);
    if (preview.status !== 'ready') {
      return { ok: false, status: 'unavailable', error: preview.message || 'Could not read chat history.' };
    }
    const messages = projectHistoryMessages(preview.history || preview.messages || []);
    const page = paginate(g, pageKind, messages, undefined);
    return {
      status: 'ready',
      chatId: params.chatId,
      messages: page.items,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async function serializeOpen(identityKey, work) {
    while (inFlightOpens.has(identityKey)) {
      await inFlightOpens.get(identityKey).catch(() => {});
    }
    const promise = Promise.resolve().then(work);
    inFlightOpens.set(identityKey, promise);
    try {
      return await promise;
    } finally {
      if (inFlightOpens.get(identityKey) === promise) inFlightOpens.delete(identityKey);
    }
  }

  function isTargetSaved(target) {
    return Boolean(target?.id && target?.path && target?.identity);
  }

  async function waitWithTimeout(promise, timeoutMs, label) {
    let timer;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out.`)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function raceBudget(promise, { deadline, signal, isGrantCurrent, timeoutMessage }) {
    if (!isGrantCurrent()) return { outcome: 'denied' };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { outcome: 'timeout', error: timeoutMessage };
    if (signal?.aborted) return { outcome: isGrantCurrent() ? 'cancelled' : 'denied' };
    let timer;
    let onAbort;
    try {
      return await Promise.race([
        Promise.resolve(promise).then(
          value => ({ outcome: 'ok', value }),
          error => ({ outcome: 'error', error }),
        ),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ outcome: 'timeout', error: timeoutMessage }), remaining);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolve({ outcome: isGrantCurrent() ? 'cancelled' : 'denied' });
            signal.addEventListener('abort', onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  async function openBackgroundTarget(g, { target, createdByAssistant, projectLabel, title, isGrantCurrent, deadline = null, signal = null }) {
    const budgeted = deadline !== null;
    if (budgeted) {
      if (!isGrantCurrent()) return { ok: false, status: 'denied', error: 'OMP access ended.' };
      if (deadline - Date.now() <= 0) return { ok: false, status: 'timeout', error: 'Workspace load timed out.' };
    }
    const retained = chatWindows.retainBackground(target, createWorkspace);
    if (retained.status === 'limit') {
      return { ok: false, status: 'limit', error: retained.message };
    }
    if (retained.status !== 'created' && retained.status !== 'existing') {
      return { ok: false, status: 'unavailable', error: retained.message || 'Could not reserve background workspace.' };
    }

    const view = retained.view;
    const isFreshView = retained.status === 'created';

    const disposeOnFail = () => {
      if (isFreshView) {
        try { chatWindows.releaseBackground(view); } catch { /* ignore */ }
      }
    };

    let startupController = null;
    let startupTimer = null;
    let onOuterAbort = null;
    const cleanupStartupSignal = () => {
      clearTimeout(startupTimer);
      startupTimer = null;
      if (signal && onOuterAbort) {
        signal.removeEventListener('abort', onOuterAbort);
        onOuterAbort = null;
      }
    };

    try {
      let loaded;
      if (budgeted) {
        const loadStep = await raceBudget(retained.ready, {
          deadline,
          signal,
          isGrantCurrent,
          timeoutMessage: 'Workspace load timed out.',
        });
        if (!isGrantCurrent() || loadStep.outcome === 'denied') {
          disposeOnFail();
          return { ok: false, status: 'denied', error: 'OMP access ended.' };
        }
        if (loadStep.outcome === 'timeout') {
          disposeOnFail();
          return { ok: false, status: 'timeout', error: loadStep.error };
        }
        if (loadStep.outcome !== 'ok') {
          disposeOnFail();
          return { ok: false, status: 'unavailable', error: loadStep.error?.message || 'Workspace failed to load.' };
        }
        loaded = loadStep.value;
      } else {
        loaded = await waitWithTimeout(retained.ready, prepareTimeoutMs, 'Workspace load');
      }
      if (!loaded || !isGrantCurrent() || !registeredViews.has(view)) {
        disposeOnFail();
        return { ok: false, status: !isGrantCurrent() ? 'denied' : 'unavailable', error: !isGrantCurrent() ? 'OMP access ended.' : 'Workspace failed to load or scope changed.' };
      }
      const viewApi = registeredViews.get(view);
      if (isFreshView) {
        if (budgeted) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            disposeOnFail();
            return { ok: false, status: 'timeout', error: 'OMP writer startup timed out.' };
          }
          startupController = new AbortController();
          if (signal) {
            onOuterAbort = () => startupController.abort();
            if (signal.aborted) startupController.abort();
            else signal.addEventListener('abort', onOuterAbort, { once: true });
          }
          startupTimer = setTimeout(() => startupController.abort(), remaining);
          startupTimer.unref?.();
          const isStartupCurrent = () => isGrantCurrent() && Date.now() < deadline && !startupController.signal.aborted;
          const prepStep = await raceBudget(
            viewApi.prepareAssistant('connect', remaining, isStartupCurrent, startupController.signal),
            {
              deadline,
              signal,
              isGrantCurrent,
              timeoutMessage: 'OMP writer startup timed out.',
            },
          );
          if (prepStep.outcome !== 'ok' || prepStep.value?.status !== 'ready') {
            if (!startupController.signal.aborted) startupController.abort();
          }
          cleanupStartupSignal();
          if (!isGrantCurrent() || prepStep.outcome === 'denied') {
            disposeOnFail();
            return { ok: false, status: 'denied', error: 'OMP access ended.' };
          }
          if (prepStep.outcome === 'timeout' || prepStep.value?.status === 'timeout') {
            disposeOnFail();
            return { ok: false, status: 'timeout', error: 'OMP writer startup timed out.' };
          }
          const prepared = prepStep.outcome === 'ok' ? prepStep.value : null;
          if (prepared?.status !== 'ready') {
            disposeOnFail();
            return {
              ok: false,
              status: prepared?.status === 'busy' ? 'busy' : 'unavailable',
              error: prepared?.message || 'Could not start OMP writer in background workspace.',
            };
          }
        } else {
          const prepared = await viewApi.prepareAssistant('connect', prepareTimeoutMs, isGrantCurrent);
          if (!isGrantCurrent() || prepared?.status !== 'ready') {
            disposeOnFail();
            return {
              ok: false,
              status: prepared?.status === 'busy' ? 'busy' : 'unavailable',
              error: prepared?.message || 'Could not start OMP writer in background workspace.',
            };
          }
        }
      } else {
        // Existing view: never navigate it; probe for renderer-only conflicts.
        const probed = await viewApi.prepareAssistant('probe', prepareTimeoutMs, isGrantCurrent);
        if (!isGrantCurrent() || probed?.status !== 'ready') {
          return {
            ok: false,
            status: probed?.status === 'busy' ? 'busy' : 'unavailable',
            error: probed?.message || 'This chat has conflicting active work or mode.',
          };
        }
        // If existing view is in read-only preview (no writer yet), ask it to connect without navigating.
        if (!viewApi.getWriter?.()) {
          const connected = await viewApi.prepareAssistant('connect', prepareTimeoutMs, isGrantCurrent);
          if (!isGrantCurrent() || connected?.status !== 'ready') {
            return {
              ok: false,
              status: connected?.status === 'busy' ? 'busy' : 'unavailable',
              error: connected?.message || 'Could not attach writer to existing chat.',
            };
          }
        }
      }

      if (budgeted) {
        if (!isGrantCurrent()) {
          disposeOnFail();
          return { ok: false, status: 'denied', error: 'OMP access ended.' };
        }
        if (deadline - Date.now() <= 0) {
          disposeOnFail();
          return { ok: false, status: 'timeout', error: 'OMP writer verification timed out.' };
        }
      }

      // Independent host-side verification after all awaits (renderer reply is not authority).
      const writer = viewApi.getWriter?.();
      const scope = viewApi.getScope?.();
      const liveTarget = viewApi.getTarget?.();
      if (!writer || writer.stopping || writer.closed || writer.proposed || scope?.scopeKey !== g.scopeKey || !liveTarget?.cwd) {
        disposeOnFail();
        return { ok: false, status: 'unavailable', error: 'OMP writer could not be verified after startup.' };
      }
      if (target.id && !sameJournal(target, liveTarget)) {
        disposeOnFail();
        return { ok: false, status: 'stale', error: 'Chat target changed during open.' };
      }
      if (!supportsAssistantTurns(writer)) {
        disposeOnFail();
        return { ok: false, status: 'unavailable', error: 'Installed OMP writer is unsupported for assistant control.' };
      }

      let realCwd;
      if (budgeted) {
        const verifyStep = await raceBudget(fs.realpath(liveTarget.cwd).catch(() => null), {
          deadline,
          signal,
          isGrantCurrent,
          timeoutMessage: 'OMP writer verification timed out.',
        });
        if (!isGrantCurrent() || verifyStep.outcome === 'denied') {
          disposeOnFail();
          return { ok: false, status: 'denied', error: 'OMP access ended.' };
        }
        if (verifyStep.outcome === 'timeout') {
          disposeOnFail();
          return { ok: false, status: 'timeout', error: verifyStep.error };
        }
        realCwd = verifyStep.outcome === 'ok' ? verifyStep.value : null;
      } else {
        realCwd = await fs.realpath(liveTarget.cwd).catch(() => null);
      }
      if (!realCwd || !isGrantCurrent() || viewApi.getWriter?.() !== writer || viewApi.getTarget?.() !== liveTarget) {
        disposeOnFail();
        return { ok: false, status: !isGrantCurrent() ? 'denied' : 'stale', error: !isGrantCurrent() ? 'OMP access ended.' : 'Chat changed during startup.' };
      }
      if (budgeted && deadline - Date.now() <= 0) {
        disposeOnFail();
        return { ok: false, status: 'timeout', error: 'OMP writer verification timed out.' };
      }
      const pid = projectIdFor(g, realCwd, true);
      const saved = isTargetSaved(liveTarget);
      const record = createManagedRecord(view, {
        scopeKey: g.scopeKey,
        providerId: g.providerId,
        createdByAssistant: isFreshView && createdByAssistant,
        projectLabel: projectLabel || path.basename(realCwd) || 'Project',
        workspaceKey: g.uiWorkspaceByCwd.get(realCwd),
        title: title || `Chat ${shortHash(liveTarget.id || 'new')}`,
      });
      const cid = chatIdForView(g, view, {
        id: liveTarget.id,
        path: liveTarget.path,
        cwd: realCwd,
        identity: liveTarget.identity,
        projectId: pid,
        title: record.title,
      });
      touchRecord(record, { state: 'idle', action: isFreshView ? 'Opened' : 'Attached' });
      return { ok: true, status: 'ready', chatId: cid, projectId: pid, title: record.title, connected: true, saved, view, record };
    } catch (err) {
      disposeOnFail();
      return { ok: false, status: 'unavailable', error: err?.message || 'Background chat startup failed.' };
    } finally {
      cleanupStartupSignal();
    }
  }

  async function handleCreate(g, params, isGrantCurrent, signal) {
    const cwd = g.projectById.get(params.projectId);
    if (!cwd) return { ok: false, status: 'stale', error: 'Unknown or stale projectId. List projects again.' };
    const createBudgetMs = Math.min(prepareTimeoutMs, 25_000);
    const deadline = Date.now() + createBudgetMs;

    const realStep = await raceBudget((async () => {
      const resolved = await fs.realpath(cwd);
      if (!(await fs.stat(resolved)).isDirectory()) throw new Error('Not a directory');
      return resolved;
    })(), {
      deadline,
      signal,
      isGrantCurrent,
      timeoutMessage: 'Project verification timed out.',
    });
    if (!isGrantCurrent() || realStep.outcome === 'denied') {
      return { ok: false, status: 'denied', error: 'OMP access ended.' };
    }
    if (realStep.outcome === 'timeout') {
      return { ok: false, status: 'timeout', error: realStep.error };
    }
    if (realStep.outcome !== 'ok') {
      return { ok: false, status: 'unavailable', error: 'Project directory is no longer available.' };
    }
    const realCwd = realStep.value;

    // Revalidate membership in current grant's eligible projects.
    const projectsStep = await raceBudget(collectEligibleProjects(g), {
      deadline,
      signal,
      isGrantCurrent,
      timeoutMessage: 'Project verification timed out.',
    });
    if (!isGrantCurrent() || projectsStep.outcome === 'denied') {
      return { ok: false, status: 'denied', error: 'OMP access ended.' };
    }
    if (projectsStep.outcome === 'timeout') {
      return { ok: false, status: 'timeout', error: projectsStep.error };
    }
    if (projectsStep.outcome !== 'ok') {
      return { ok: false, status: 'unavailable', error: 'Could not verify eligible projects.' };
    }
    const { projects } = projectsStep.value;
    const match = projects.find(p => p.cwd === realCwd);
    if (!match) return { ok: false, status: 'denied', error: 'Project is outside the granted OMP profile scope.' };

    const target = {
      newChat: true,
      executable: g.scope.executable,
      cwd: realCwd,
      profile: g.scope.profile,
      assistantBootstrap: { kind: 'new', epoch: g.epoch, cwd: realCwd },
    };
    const res = await openBackgroundTarget(g, {
      target,
      createdByAssistant: true,
      projectLabel: match.label,
      title: 'New chat',
      isGrantCurrent,
      deadline,
      signal,
    });
    if (!res.ok) return res;
    return { status: 'ready', chatId: res.chatId, projectId: res.projectId, title: res.title, connected: true, saved: Boolean(res.saved) };
  }

  async function ensureOpenedChat(g, chatId, isGrantCurrent) {
    const ref = g.chatById.get(chatId);
    if (!ref) return { ok: false, status: 'stale', error: 'Unknown or stale chatId.' };

    if (ref.kind === 'view' && ref.view && registeredViews.has(ref.view)) {
      const api = registeredViews.get(ref.view);
      const s = api.getScope?.();
      const writer = api.getWriter?.();
      if (s?.scopeKey !== g.scopeKey) {
        return { ok: false, status: 'stale', error: 'Chat belongs to a different OMP profile.' };
      }
      if (writer === ref.writer && api.getGeneration?.() === ref.generation &&
          supportsAssistantTurns(writer) && !writer.stopping && !writer.closed && !writer.proposed) {
        const probed = await api.prepareAssistant('probe', prepareTimeoutMs, isGrantCurrent);
        if (!isGrantCurrent() || probed?.status !== 'ready') {
          return { ok: false, status: probed?.status === 'busy' ? 'busy' : 'unavailable', error: probed?.message || 'Chat is busy or unavailable.' };
        }
        const target = api.getTarget?.();
        if (api.getWriter?.() !== writer || api.getGeneration?.() !== ref.generation ||
            (ref.identity ? !sameJournal(ref, target) : target?.cwd !== ref.cwd)) {
          return { ok: false, status: 'stale', error: 'Chat changed before it could be opened.' };
        }
        const realCwd = ref.cwd;
        const record = createManagedRecord(ref.view, {
          scopeKey: g.scopeKey,
          providerId: g.providerId,
          createdByAssistant: false,
          projectLabel: path.basename(realCwd || '') || 'Project',
          workspaceKey: g.uiWorkspaceByCwd.get(realCwd),
          title: ref.title || `Chat ${shortHash(target?.id || '')}`,
        });
        return { ok: true, view: ref.view, viewApi: api, writer, record, chatId };
      }
    }

    // Saved chat: serialize reservation by exact journal identity!
    const identityKey = `${g.scopeKey}:${journalKey(ref)}`;
    return serializeOpen(identityKey, async () => {
      if (!isGrantCurrent()) return { ok: false, status: 'denied', error: 'OMP access ended.' };
      const snap = await refreshPrivateCatalog(g);
      const row = ref.path ? snap?.byPath?.get(ref.path) : null;
      if (!sameJournal(ref, row) || row.unavailableReason) {
        return { ok: false, status: 'stale', error: 'Saved chat was removed, replaced, or is ambiguous.' };
      }
      const resolved = await g.catalog.resolve(row.handle);
      if (resolved.status !== 'ready') {
        return { ok: false, status: 'stale', error: resolved.message || 'Could not resolve saved chat.' };
      }
      const target = {
        ...resolved,
        executable: g.scope.executable,
        assistantBootstrap: { kind: 'resume', epoch: g.epoch, id: resolved.id, path: resolved.path, identity: resolved.identity },
      };
      const opened = await openBackgroundTarget(g, {
        target,
        createdByAssistant: true,
        projectLabel: path.basename(resolved.cwd) || 'Project',
        title: row.savedTitle || `Chat ${shortHash(resolved.id)}`,
        isGrantCurrent,
      });
      if (!opened.ok) return opened;
      // Preserve caller's chatId alias pointing at the opened view.
      g.chatIdByView.set(opened.view, chatId);
      g.chatById.set(chatId, {
        ...g.chatById.get(opened.chatId),
        kind: 'view',
        view: opened.view,
      });
      const viewApi = registeredViews.get(opened.view);
      return { ok: true, view: opened.view, viewApi, writer: viewApi.getWriter(), record: opened.record, chatId };
    });
  }

  async function handleOpen(g, params, isGrantCurrent) {
    const opened = await ensureOpenedChat(g, params.chatId, isGrantCurrent);
    if (!opened.ok) return opened;
    return {
      status: 'ready',
      chatId: opened.chatId,
      title: opened.record.title,
      connected: true,
    };
  }

  async function releaseManagedView(view, reason = 'released') {
    const record = managedChats.get(view);
    const viewApi = registeredViews.get(view);
    if (record) {
      if (record.auditOpen && viewApi) {
        record.auditOpen = false;
        await Promise.resolve(viewApi.closeAssistantAudit?.()).catch(() => {});
      }
      const ws = await Promise.resolve(viewApi?.getWorkspaceIdentity?.()).catch(() => null);
      if (ws?.key) {
        const snap = getShellHost()?.getAssistantShellSnapshot?.(ws.key);
        if (snap?.open && snap.terminalId) {
          await Promise.resolve(getShellHost().closeAssistantShell(ws.key, snap.terminalId)).catch(() => {});
        }
        try { getBrowserHost()?.closeAssistantBrowser?.(ws.key); } catch { /* ignore */ }
        try { getBrowserHost()?.cancelManualBrowserAction?.(ws.key); } catch { /* ignore */ }
      }
      if (record.embeddedBrowser?.key) {
        try { getBrowserHost()?.cancelManualBrowserAction?.(record.embeddedBrowser.key); } catch { /* ignore */ }
      }
      record.terminalOpen = false;
      record.browserOpen = false;
      record.dotBrowsing = false;
      record.embeddedBrowser = null;
      managedChats.delete(view);
    }
    const releaseStatus = chatWindows.releaseBackground(view);
    notifyChanged();
    return { status: releaseStatus?.status === 'released' ? 'released' : 'detached', reason };
  }

  async function handleRelease(g, params) {
    const ref = g.chatById.get(params.chatId);
    if (!ref || ref.kind !== 'view' || !ref.view) {
      return { ok: false, status: 'stale', error: 'Chat is not currently open in this session.' };
    }
    const view = ref.view;
    const record = managedChats.get(view);
    const viewApi = registeredViews.get(view);
    if (!record || !viewApi || viewApi.getWriter?.() !== ref.writer || viewApi.getGeneration?.() !== ref.generation) {
      return { ok: false, status: 'stale', error: 'Chat writer changed before release.' };
    }
    if (record?.activeTurn && !record.activeTurn.settled) {
      return { ok: false, status: 'busy', error: 'Stop or wait for the active turn before releasing this chat.' };
    }
    if (record?.pendingQuestion || record?.pendingHumanKind) {
      return { ok: false, status: 'busy', error: 'Resolve or cancel the pending decision before releasing this chat.' };
    }
    if (viewApi) {
      const children = await Promise.resolve(viewApi.listChildren?.()).catch(() => []);
      if (Array.isArray(children) && children.some(c => !isTerminalChildStatus(c.status))) {
        return { ok: false, status: 'busy', error: 'Wait for active subagents to finish before releasing this chat.' };
      }
    }
    if (grant !== g || viewApi.getWriter?.() !== ref.writer || viewApi.getGeneration?.() !== ref.generation ||
        ref.writer?.activeTurn || (record.activeTurn && !record.activeTurn.settled)) {
      return { ok: false, status: 'busy', error: 'Chat changed or started work before release.' };
    }
    const result = await releaseManagedView(view, 'omp_release');
    g.chatIdByView.delete(view);
    if (result.status === 'released') {
      g.chatById.delete(params.chatId);
    }
    return { status: result.status, chatId: params.chatId };
  }

  async function handleSend(g, params, isGrantCurrent) {
    const opened = await ensureOpenedChat(g, params.chatId, isGrantCurrent);
    if (!opened.ok) return opened;
    const { view, viewApi, writer, record, chatId } = opened;
    const generation = viewApi.getGeneration();
    if(modeHandoffs.has(view)) return {status:'busy',error:'The native interactive handoff is in progress.'};

    if (record.activeTurn && !record.activeTurn.settled) {
      return { ok: false, status: 'busy', error: 'An assistant turn is already running on this chat. Call omp_wait or omp_stop first.' };
    }
    if (writer.activeTurn || writer.checking || writer.dialogWaiting || writer.pendingReview || writer.proposed) {
      return { ok: false, status: 'busy', error: 'This chat already has an active turn or pending decision.' };
    }
    if (!supportsAssistantTurns(writer) || !isGrantCurrent() || viewApi.getWriter?.() !== writer) {
      return { ok: false, status: 'unavailable', error: 'Installed OMP writer does not support RPC v2 assistant turns.' };
    }

    // Native Goal may submit continuations long after an ordinary turn
    // settles. Until the entire lifetime is fenced by this connector, do not
    // silently start a goal via an ordinary assistant prompt. Mode control is
    // still available for the exact saved chat.
    if(writer.surface==='interactive' && ['goal','vibe'].includes(writer.activeMode))
      return {status:'local_only',error:writer.activeMode==='goal'
        ? 'The bounded native Goal is available in this chat. Start its work locally; automatic goal continuation is not yet a remotely tracked turn.'
        : 'Native Vibe is available in this chat. Start worker tasks locally; persistent Vibe worker lifetime is not yet remotely tracked.'};
    const turnId = opaqueId('trn');
    const turn = {
      turnId,
      chatId,
      view,
      writer,
      generation,
      mode: writer.surface==='interactive'?writer.activeMode:'tools',
      providerId: g.providerId,
      status: 'running', // 'running' | 'waiting_question' | 'waiting_human' | 'completed' | 'failed' | 'cancelled' | 'uncertain'
      admitted: false,
      resultSeen: false,
      settled: false,
      needsIdentityRecheck: false,
      resultStatus: '',
      textByMessageId: new Map(),
      fallbackReply: '',
      reply: '',
      reason: '',
      humanKind: '',
      question: null,
      aborting: false,
    };

    // Register state BEFORE invoking writer.prompt / writer.send so a fast result preceding admission is captured!
    if (record.lastTurn && g.turnById.get(record.lastTurn.turnId)?.turn === record.lastTurn) {
      g.turnById.delete(record.lastTurn.turnId);
    }
    record.lastTurn = record.activeTurn;
    record.activeTurn = turn;
    g.turnById.set(turnId, { record, turn });
    touchRecord(record, { state: 'working', action: 'Sent prompt' });

    const admission = await viewApi.sendAssistantPrompt(params.text, {
      turnId,
      providerId: g.providerId,
      writer,
      generation,
      expectedMode:turn.mode,
      current:()=>isGrantCurrent() && grant===g && record.activeTurn===turn && !turn.settled && !turn.aborting &&
        viewApi.getWriter?.()===writer && viewApi.getGeneration?.()===generation && viewApi.getScope?.()?.scopeKey===g.scopeKey,
    });

    if (admission?.status !== 'admitted' && admission?.status !== 'completed') {
      // Only fail if a fast native result did not already settle this turn.
      if (!turn.settled) {
        turn.status = admission?.status === 'uncertain' ? 'uncertain' : 'failed';
        turn.reason = admission?.message || 'OMP did not admit the prompt.';
        turn.settled = true;
        touchRecord(record, { state: turn.status, action: 'Send failed' });
        wakeWaiters(record);
      }
      return {
        ok: false,
        status: turn.status,
        error: turn.reason,
        chatId,
        turnId,
      };
    }

    turn.admitted = true;
    return {
      status: turn.status,
      chatId,
      turnId,
    };
  }

  function snapshotTurn(turn) {
    const out = {
      status: turn.status,
      chatId: turn.chatId,
      turnId: turn.turnId,
    };
    if (turn.status === 'completed') {
      out.reply = turn.reply;
    } else if (turn.status === 'waiting_question' && turn.question) {
      out.question = {
        questionId: turn.question.questionId,
        questions: turn.question.questions,
      };
    } else if (turn.status === 'waiting_human') {
      out.reason = turn.humanKind || 'human_decision';
    } else if (turn.reason) {
      out.reason = turn.reason;
    }
    return out;
  }

  async function handleWait(g, params, signal, isGrantCurrent) {
    const entry = g.turnById.get(params.turnId);
    if (!entry || entry.turn.chatId !== params.chatId) {
      return { ok: false, status: 'stale', error: 'Turn handle is unknown or superseded. Use omp_history for older replies.' };
    }
    const { record, turn } = entry;
    const isActionableOrTerminal = () =>
      turn.status !== 'running' || !isGrantCurrent() || signal?.aborted;

    if (isActionableOrTerminal() || params.timeoutMs === 0) {
      if (!isGrantCurrent()) return { ok: false, status: 'denied', error: 'OMP access ended while waiting.' };
      return snapshotTurn(turn);
    }

    await new Promise(resolve => {
      let done = false;
      let timer;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record.waiters.delete(finish);
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      record.waiters.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      timer = setTimeout(finish, params.timeoutMs);
      timer.unref?.();
      if (isActionableOrTerminal()) finish();
    });

    if (!isGrantCurrent()) return { ok: false, status: 'denied', error: 'OMP access ended while waiting.' };
    return snapshotTurn(turn);
  }

  async function handleAnswer(g, params) {
    const entry = g.turnById.get(params.turnId);
    if (!entry || entry.turn.chatId !== params.chatId) {
      return { ok: false, status: 'stale', error: 'Unknown or stale turnId.' };
    }
    const { record, turn } = entry;
    const pending = g.questionById.get(params.questionId);
    if (!pending || pending.consumed || pending.turn !== turn || record.pendingQuestion !== pending) {
      return { ok: false, status: 'stale', error: 'Question is no longer pending.' };
    }
    // Share exact RpcDialogs validation before resolving pendingAsks; bad answers leave question pending!
    const valid = validateAskAnswers(pending.questions, params.answers);
    if (!valid) {
      return { ok: false, status: 'invalid', error: 'Answers do not match the pending question schema or options.' };
    }
    pending.consumed = true;
    g.questionById.delete(params.questionId);
    record.pendingQuestion = null;
    turn.question = null;
    turn.status = 'running';
    touchRecord(record, { state: 'working', action: 'Answered question' });
    pending.finish({ answers: valid });
    wakeWaiters(record);
    return { status: 'accepted', chatId: params.chatId, turnId: params.turnId };
  }

  async function handleStop(g, params) {
    const entry = g.turnById.get(params.turnId);
    if (!entry || entry.turn.chatId !== params.chatId) {
      return { ok: false, status: 'stale', error: 'Unknown or stale turnId.' };
    }
    const { record, turn } = entry;
    if (turn.settled) {
      return { status: turn.status, chatId: params.chatId, turnId: params.turnId };
    }
    const viewApi = registeredViews.get(turn.view);
    if (!viewApi || viewApi.getWriter?.() !== turn.writer || viewApi.getGeneration?.() !== turn.generation ||
        turn.providerId !== g.providerId) {
      return { ok: false, status: 'stale', error: 'Chat writer changed; refusing to stop unrelated turn.' };
    }
    turn.aborting = true;
    if (record.embeddedBrowser?.key) getBrowserHost()?.cancelManualBrowserAction?.(record.embeddedBrowser.key, record.embeddedBrowser.instance);
    touchRecord(record, { action: 'Stopping turn' });
    const res = await viewApi.abortAssistantTurn(turn.turnId, turn.writer, turn.generation);
    return { status: res?.status || 'stopping', chatId: params.chatId, turnId: params.turnId };
  }

  async function requireOpenedWorkspace(g, chatId, { requireMaterialized = false } = {}) {
    const ref = g.chatById.get(chatId);
    if (!ref || ref.kind !== 'view' || !ref.view || !registeredViews.has(ref.view)) {
      return { ok: false, status: 'unavailable', error: 'Open this chat with omp_open or omp_create first.' };
    }
    const viewApi = registeredViews.get(ref.view);
    const scope = viewApi.getScope?.();
    const writer = viewApi.getWriter?.();
    if (grant !== g || !writer || writer !== ref.writer || viewApi.getGeneration?.() !== ref.generation ||
        writer.stopping || writer.closed || writer.proposed || scope?.scopeKey !== g.scopeKey) {
      return { ok: false, status: 'stale', error: 'Chat writer is no longer available in this profile.' };
    }
    const identity = await viewApi.getWorkspaceIdentity?.();
    if (grant !== g || viewApi.getWriter?.() !== writer || viewApi.getGeneration?.() !== ref.generation ||
        !identity?.key || identity.cwd !== ref.cwd || (ref.identity && !sameJournal(ref, viewApi.getTarget?.()))) {
      return { ok: false, status: 'unavailable', error: 'This chat workspace identity could not be verified.' };
    }
    if (requireMaterialized && (identity.provisional || !viewApi.getTarget?.()?.identity)) {
      return { ok: false, status: 'unfiled', error: 'This new chat has no materialized journal yet. Send a turn with omp_send first.' };
    }
    const record = createManagedRecord(ref.view, {
      scopeKey: g.scopeKey,
      providerId: g.providerId,
      createdByAssistant: false,
      projectLabel: path.basename(identity.cwd) || 'Project',
      workspaceKey: g.uiWorkspaceByCwd.get(identity.cwd),
      title: ref.title || `Chat ${shortHash(viewApi.getTarget?.()?.id || '')}`,
    });
    return { ok: true, view: ref.view, viewApi, writer, identity, record,
      async pinChat(pinned, admitted, signal) {
        if (!admitted() || signal?.aborted || !pinHelper) return {status:'stale'};
        const target = viewApi.getTarget?.();
        const snap = await refreshPrivateCatalog(g);
        const row = snap.byPath.get(target?.path);
        const current = () => admitted() && grant === g && !signal?.aborted && sameJournal(target,viewApi.getTarget?.()) &&
          scopeKey(g.scope.executable,snap.scope) === g.scopeKey;
        if (!current() || !sameJournal(target,row) || row.unavailableReason || !snap.pinsAvailable) return {status:'stale'};
        if (pinned === undefined) return {status:'ready',pinned:Boolean(row.pinned)};
        if (Boolean(row.pinned) === pinned) return {status:'done',pinned};
        return setSessionPinned({handle:row.handle,pinned},{catalog:g.catalog,snapshot:snap,executable:g.scope.executable,
          version:g.scope.version,signal:signal || new AbortController().signal,isCurrent:current,helper:pinHelper});
      },
      bindingCurrent: () => {
        const bound = g.chatById.get(chatId);
        return grant === g && bound?.view === ref.view && bound.writer === writer &&
          bound.generation === ref.generation && registeredViews.get(ref.view) === viewApi &&
          managedChats.get(ref.view) === record;
      } };
  }

  async function handleFiles(g, params) {
    if (hasDotGitComponent(params.relative)) {
      return { ok: false, status: 'denied', error: 'Access to .git metadata is not permitted.' };
    }
    const ws = await requireOpenedWorkspace(g, params.chatId, { requireMaterialized: true });
    if (!ws.ok) return ws;
    touchRecord(ws.record, { action: `Files ${params.action}` });
    const res = await ws.viewApi.inspectFiles({ action: params.action, relative: params.relative });
    if (!res || res.status !== 'ready') {
      return { ok: false, status: res?.status || 'unavailable', error: res?.message || 'File inspection unavailable.' };
    }
    if (params.action === 'list') {
      const entries = (res.entries || []).filter(e => e.name !== '.git' && !hasDotGitComponent(e.relative || e.name));
      const page = paginate(g, `files:${params.chatId}:${params.relative}`, entries, params.cursor);
      if (!page.ok) return page;
      return {
        status: 'ready',
        action: 'list',
        relative: res.relative || '',
        entries: page.items,
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      };
    }
    // preview
    const imageMime = res.mimeType || res.mime;
    if (res.kind === 'image' && typeof res.data === 'string' && typeof imageMime === 'string') {
      return {
        status: 'ready',
        action: 'preview',
        kind: 'image',
        relative: res.relative || params.relative,
        mimeType: imageMime,
        size: res.size,
        image: { mimeType: imageMime, data: res.data },
      };
    }
    const textContent = typeof res.text === 'string' ? res.text : (typeof res.content === 'string' ? res.content : undefined);
    return {
      status: 'ready',
      action: 'preview',
      kind: res.kind || 'text',
      relative: res.relative || params.relative,
      ...(textContent !== undefined ? { content: textContent } : {}),
      ...(res.truncated ? { limited: true } : {}),
      ...(res.size !== undefined ? { size: res.size } : {}),
      ...(res.message ? { message: res.message } : {}),
    };
  }

  async function handleGit(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId, { requireMaterialized: true });
    if (!ws.ok) return ws;
    touchRecord(ws.record, { action: 'Git inspect' });
    const res = await ws.viewApi.inspectGit({ file: params.file, review: true });
    if (!res) return { ok: false, status: 'unavailable', error: 'Git inspection unavailable.' };
    if (res.status === 'not-repository' || res.status === 'not-git') {
      return { status: 'not-repository', message: res.message || 'This workspace is not a Git repository.' };
    }
    if (res.status !== 'ready') {
      return { ok: false, status: res.status || 'unavailable', error: res.message || 'Git inspection failed.' };
    }
    const { root, worktreeRoot, ...safe } = res;
    return { status: 'ready', ...safe };
  }

  async function handleChanges(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId, { requireMaterialized: true });
    if (!ws.ok) return ws;
    touchRecord(ws.record, { action: 'Changes inspect' });
    const cards = new Map();
    // Load nonarchived tool history from verified preview first.
    const snap = await refreshPrivateCatalog(g);
    const target = ws.viewApi.getTarget?.();
    const row = target?.path ? snap?.byPath?.get(target.path) : null;
    if (row && row.id === target.id && row.identity === target.identity && !row.unavailableReason) {
      const preview = await g.catalog.preview(row.handle);
      if (preview?.status === 'ready') {
        for (const entry of preview.history || preview.messages || []) {
          if (entry?.role === 'tool' && !entry.archived && entry.toolCallId) {
            cards.set(entry.toolCallId, entry);
          }
        }
      }
    }
    // Overlay current live tool events deduplicated by toolCallId.
    for (const [id, card] of ws.record.toolCards) {
      cards.set(id, card);
    }
    const changes = [];
    for (const card of cards.values()) {
      for (const item of eligibleReportedChanges(card)) {
        if (changes.length >= MAX_CHANGES) break;
        changes.push(item);
      }
      if (changes.length >= MAX_CHANGES) break;
    }
    const page = paginate(g, `changes:${params.chatId}`, changes, params.cursor);
    if (!page.ok) return page;
    return {
      status: 'ready',
      changes: page.items,
      total: changes.length,
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }

  async function handleSubagents(g, params, signal) {
    const ws = await requireOpenedWorkspace(g, params.chatId);
    if (!ws.ok) return ws;
    const { view, viewApi, writer, record } = ws;
    const generation = viewApi.getGeneration();

    if (params.action === 'list') {
      touchRecord(record, { action: 'Subagents list' });
      const raw = await viewApi.listChildren();
      const children = [];
      for (const child of Array.isArray(raw) ? raw : []) {
        if (!child?.token) continue;
        // Reuse existing childId for the same view+token+generation if present
        let childId = '';
        for (const [existingId, meta] of g.childById) {
          if (meta.view === view && meta.token === child.token && meta.generation === generation) {
            childId = existingId;
            break;
          }
        }
        if (!childId) {
          childId = opaqueId('sub');
          g.childById.set(childId, { view, token: child.token, generation });
        }
        children.push({
          childId,
          name: child.name || 'Subagent',
          status: child.status || 'unknown',
          task: typeof child.task === 'string' ? child.task.slice(0, 240) : '',
          canRead: Boolean(child.canRead || child.transcript),
          canSteer: Boolean(child.canSteer),
          canStop: Boolean(child.canStop),
        });
      }
      return { status: 'ready', children };
    }

    const mapped = g.childById.get(params.childId);
    if (!mapped || mapped.view !== view || mapped.generation !== generation) {
      return { ok: false, status: 'stale', error: 'Unknown or replaced subagent childId.' };
    }
    const currentRoster = await viewApi.listChildren();
    const liveChild = (Array.isArray(currentRoster) ? currentRoster : []).find(c => c.token === mapped.token);
    if (!liveChild) {
      g.childById.delete(params.childId);
      return { ok: false, status: 'stale', error: 'That subagent is no longer present in the roster.' };
    }

    if (params.action === 'read') {
      touchRecord(record, { action: 'Subagent read' });
      if (typeof writer.readChildPage !== 'function') {
        return { ok: false, status: 'unavailable', error: 'Subagent transcript reading is unavailable in this chat mode.' };
      }
      try {
        const page = await writer.readChildPage(mapped.token, record.subagentCursors, record.subagentHistory);
        return { status: 'ready', childId: params.childId, entries: page.entries || [], reset: Boolean(page.reset), more: Boolean(page.more) };
      } catch (err) {
        return { ok: false, status: 'unavailable', error: err?.message || 'Could not read subagent transcript.' };
      }
    }

    if (params.action === 'steer') {
      if (!liveChild.canSteer || isTerminalChildStatus(liveChild.status)) {
        return { ok: false, status: 'unavailable', error: 'This subagent cannot be steered.' };
      }
      if (typeof writer.steerChild !== 'function') {
        return { ok: false, status: 'unavailable', error: 'Steering subagents is unavailable in this chat mode.' };
      }
      touchRecord(record, { action: 'Subagent steer' });
      try {
        const res = await writer.steerChild(mapped.token, params.text);
        return { status: res?.status || 'accepted', childId: params.childId };
      } catch (err) {
        return { ok: false, status: 'unavailable', error: err?.message || 'Could not steer subagent.' };
      }
    }

    // stop: MUST use existing Cancel-default stop confirmation after explicit owner review!
    if (!liveChild.canStop || isTerminalChildStatus(liveChild.status)) {
      return { ok: false, status: 'unavailable', error: 'This subagent cannot be stopped.' };
    }
    if (typeof viewApi.stopChildWithReview !== 'function') {
      return { ok: false, status: 'unavailable', error: 'Stopping subagents is unavailable in this chat mode.' };
    }
    touchRecord(record, { action: 'Subagent stop review' });
    const res = await viewApi.stopChildWithReview(mapped.token, liveChild, signal);
    if (res?.status === 'canceled') return { status: 'canceled', childId: params.childId };
    if (res?.status === 'unavailable' || res?.status === 'error') {
      return { ok: false, status: res.status, error: res.message || 'Could not stop subagent.' };
    }
    return { status: res?.status || 'accepted', childId: params.childId };
  }

  async function handleSideChat(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId);
    if (!ws.ok) return ws;
    const { writer, record } = ws;

    if (params.action === 'history') {
      touchRecord(record, { action: 'Side chat history' });
      if (typeof writer.btwHistory !== 'function') {
        return { ok: false, status: 'unavailable', error: 'Side chat (/btw) is unavailable in this chat mode.' };
      }
      const res = await writer.btwHistory();
      if (res?.status !== 'ready') return { ok: false, status: 'unavailable', error: res?.message || 'Could not read side chat history.' };
      return { status: 'ready', records: res.records || [], runningRecordId: res.runningRecordId || null };
    }

    if (params.action === 'ask') {
      if (typeof writer.btwAsk !== 'function') {
        return { ok: false, status: 'unavailable', error: 'Side chat (/btw) is unavailable in this chat mode.' };
      }
      touchRecord(record, { action: 'Side chat ask' });
      const prior = record.sideChats.get(params.recordId);
      if (params.recordId && prior?.writer !== writer) {
        return { ok: false, status: 'stale', error: 'Unknown assistant side chat.' };
      }
      const res = await writer.btwAsk({
        question: params.question,
        ...(prior ? { recordId: prior.nativeId } : {}),
        ...(params.files ? { files: params.files } : {}),
        inject: false,
      });
      if (res?.status !== 'started') {
        return { ok: false, status: res?.status || 'error', error: res?.message || 'Could not start side question.' };
      }
      const nativeId = res.record?.id;
      if (grant !== g || ws.viewApi.getWriter?.() !== writer) {
        if (nativeId) void Promise.resolve(writer.btwCancel?.(nativeId)).catch(() => {});
        return { ok: false, status: 'stale', error: 'Side chat owner changed.' };
      }
      if (!nativeId) return { status: 'started' };
      const recordId = params.recordId || opaqueId('side');
      record.sideChats.set(recordId, { writer, nativeId });
      return { status: 'started', recordId };
    }

    // cancel: only assistant-started side questions!
    if (typeof writer.btwCancel !== 'function') {
      return { ok: false, status: 'unavailable', error: 'Side chat (/btw) is unavailable in this chat mode.' };
    }
    const owned = record.sideChats.get(params.recordId);
    if (owned?.writer !== writer) {
      return { ok: false, status: 'denied', error: 'Only assistant-started side questions may be cancelled.' };
    }
    touchRecord(record, { action: 'Side chat cancel' });
    const res = await writer.btwCancel(owned.nativeId);
    return { status: res?.status || 'cancelled' };
  }

  async function prepareNativeMode(g, params, current, signal) {
    if(!requestedMode(params)) return {status:'refused',error:'Choose an exact native mode operation.'};
    const ws=await requireOpenedWorkspace(g,params.chatId,{requireMaterialized:true});
    if(!ws.ok) return ws;
    if(params.name==='vibe' && params.operation==='exit') return {status:'local_only',message:'Exit Vibe locally, then reopen the saved chat. Native exit rewrites the journal and ends persistent workers.'};
    if(ws.writer.surface==='interactive') return ws;
    const {view,viewApi,writer,record}=ws;
    if(!record.createdByAssistant || !chatWindows.isNeverPresented(view))
      return {status:'requires_interactive',message:'This human-presented RPC chat needs a local transition to interactive mode; the Assistant can control its supported native modes after reopening it.'};
    const target={...viewApi.getTarget?.()}, gen=viewApi.getGeneration();
    const ref=g.chatById.get(params.chatId);
    const valid=()=>current() && !signal?.aborted && grant===g && registeredViews.get(view)===viewApi &&
      managedChats.get(view)===record && g.chatById.get(params.chatId)?.view===ref.view &&
      sameJournal(ref,g.chatById.get(params.chatId));
    // The local handoff temporarily clears its scope while switching. The
    // grant/ticket remain bound to the original journal; independently verify
    // the profile both before and after the successor is prepared.
    const idle=()=>valid() && viewApi.getScope?.()?.scopeKey===g.scopeKey && viewApi.getWriter()===writer && viewApi.getGeneration()===gen &&
      sameJournal(target,viewApi.getTarget?.()) && ws.bindingCurrent() && !writer.activeTurn && !writer.checking &&
      !writer.dialogWaiting && !writer.pendingReview && !writer.proposed && !writer.stopping && !writer.closed &&
      !record.pendingQuestion && !record.pendingHumanKind && (!record.activeTurn || record.activeTurn.settled) &&
      viewApi.assistantModelChangeAllowed?.(writer)===true;
    if(!idle() || modeHandoffs.has(view)) return {status:'busy',error:'Wait for this chat and its pending decisions to settle.'};
    modeHandoffs.add(view);
    try {
      const offer=await writer.listAssistantCommands({query:params.name,exact:true});
      const rows=offer?.status==='ready'&&offer.items?.filter(r=>r.name===params.name);
      if(!idle()) return {status:'stale',error:'Chat or grant changed.'};
      if(!rows || rows.length!==1 || !['builtin','tui'].includes(rows[0].source)) return {status:'not_offered'};
      touchRecord(record,{action:'Switching to native interactive'});
      const handoff=await viewApi.prepareAssistant('mode-interactive',prepareTimeoutMs,valid,signal);
      const successor=viewApi.getWriter?.();
      if(!valid() || handoff?.status!=='ready' || viewApi.getScope?.()?.scopeKey!==g.scopeKey || successor?.surface!=='interactive' ||
         successor===writer || viewApi.getGeneration()===gen || !sameJournal(target,viewApi.getTarget?.()))
        return {status:'unavailable',error:handoff?.status==='busy'?'The chat has active work or a pending local decision.':'The same saved chat could not hand off to native interactive mode. Reopen it before retrying.'};
      const boundId=chatIdForView(g,view,{...target,title:record.title,projectId:ref.projectId});
      if(boundId!==params.chatId) return {status:'stale',error:'The chat binding changed; reopen before retrying.'};
      return requireOpenedWorkspace(g,params.chatId,{requireMaterialized:true});
    } finally { modeHandoffs.delete(view); }
  }

  async function handleAutoresearch(g, params, isGrantCurrent) {
    const ws = await requireOpenedWorkspace(g, params.chatId, { requireMaterialized: true });
    if (!ws.ok) return ws;
    const { view, viewApi, writer, record } = ws;
    const target = viewApi.getTarget?.();

    if (params.action === 'read') {
      touchRecord(record, { action: 'Autoresearch read' });
      const res = await viewApi.autoresearchRead(params.query || {});
      if (!res || res.status === 'unavailable' || res.status === 'error') {
        return { ok: false, status: res?.status || 'unavailable', error: res?.message || 'Autoresearch history unavailable.' };
      }
      return res;
    }

    if (params.action === 'state') {
      touchRecord(record, { action: 'Autoresearch state' });
      if (writer.surface !== 'interactive' || typeof writer.autoresearch !== 'function') {
        return { status: 'ready', available: false, mode: writer.surface || 'rpc', message: 'Interactive mode is required to run Autoresearch.' };
      }
      return writer.autoresearch('state', '');
    }

    if (params.action === 'start') {
      if (writer.surface !== 'interactive') {
        // Only assistant-created never-presented views may perform the idle saved same-ID interactive handoff.
        if (!record.createdByAssistant || !chatWindows.isNeverPresented(view)) {
          return { ok: false, status: 'unavailable', error: 'Human handoff to interactive mode is required on this chat before starting Autoresearch.' };
        }
        touchRecord(record, { action: 'Switching to interactive' });
        const handoff = await viewApi.prepareAssistant('interactive', prepareTimeoutMs, isGrantCurrent);
        if (!isGrantCurrent() || handoff?.status !== 'ready') {
          return { ok: false, status: 'unavailable', error: handoff?.message || 'Could not hand off to interactive mode for Autoresearch.' };
        }
      }
      const activeWriter = viewApi.getWriter?.();
      if (!isGrantCurrent() || !sameJournal(target, viewApi.getTarget?.()) ||
          !activeWriter || activeWriter.surface !== 'interactive' || typeof activeWriter.autoresearch !== 'function') {
        return { ok: false, status: 'unavailable', error: 'Interactive OMP writer is unavailable for Autoresearch.' };
      }
      touchRecord(record, { action: 'Autoresearch start' });
      const res = await activeWriter.autoresearch('start', params.objective);
      if (res?.status === 'unavailable' || res?.status === 'error') {
        return { ok: false, status: res.status, error: res.message || 'Could not start Autoresearch.' };
      }
      if (!isGrantCurrent() || viewApi.getWriter?.() !== activeWriter) {
        if (viewApi.getWriter?.() === activeWriter) void Promise.resolve(activeWriter.autoresearch('stop', '')).catch(() => {});
        return { ok: false, status: 'stale', error: 'Autoresearch owner changed.' };
      }
      chatIdForView(g, view, { ...target, title: record.title, projectId: g.projectIdByCwd.get(target.cwd) });
      record.autoresearchStartedByAssistant = activeWriter;
      return res;
    }

    // stop: only an assistant-started loop!
    if (record.autoresearchStartedByAssistant !== writer) {
      return { ok: false, status: 'denied', error: 'Only an assistant-started Autoresearch loop may be stopped.' };
    }
    if (writer.surface !== 'interactive' || typeof writer.autoresearch !== 'function') {
      return { ok: false, status: 'unavailable', error: 'Interactive OMP writer is unavailable.' };
    }
    touchRecord(record, { action: 'Autoresearch stop' });
    const res = await writer.autoresearch('stop', '');
    record.autoresearchStartedByAssistant = false;
    return res;
  }

  async function handleLlama(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId);
    if (!ws.ok) return ws;
    const mgr = getLlamaManager();
    if (!mgr) return { ok: false, status: 'unavailable', error: 'Llama manager is unavailable.' };
    touchRecord(ws.record, { action: `Llama ${params.action}` });
    const res = params.action === 'refresh'
      ? await mgr.refresh()
      : await mgr.readStatus();
    return { status: 'ready', llama: res };
  }

  async function handleTerminal(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId);
    if (!ws.ok) return ws;
    const shellHost = getShellHost();
    if (!shellHost) return { ok: false, status: 'unavailable', error: 'Workspace terminal host is unavailable.' };
    const { viewApi, identity, record } = ws;

    if (params.action === 'open') {
      touchRecord(record, { action: 'Terminal open' });
      const res = await shellHost.openAssistantShell(identity.key, identity.cwd, async () => (await viewApi.getWorkspaceIdentity?.())?.key);
      if (res.status !== 'ready') {
        return { ok: false, status: res.status || 'unavailable', error: res.message || 'Could not open terminal.' };
      }
      touchRecord(record, { terminalOpen: true, action: 'Terminal open' });
      return res;
    }
    if (params.action === 'write') {
      touchRecord(record, { action: 'Terminal write' });
      const res = shellHost.writeAssistantShell(identity.key, params.terminalId, params.text);
      if (res.status !== 'accepted') return { ok: false, status: res.status, error: res.message };
      return res;
    }
    if (params.action === 'read') {
      const res = shellHost.readAssistantShell(identity.key, params.terminalId, params.cursor ?? 0);
      if (res.status !== 'ready') return { ok: false, status: res.status, error: res.message };
      if (res.state !== 'running') touchRecord(record, { terminalOpen: false });
      return res;
    }
    if (params.action === 'interrupt') {
      touchRecord(record, { action: 'Terminal interrupt' });
      const res = shellHost.interruptAssistantShell(identity.key, params.terminalId);
      if (res.status !== 'accepted') return { ok: false, status: res.status, error: res.message };
      return res;
    }
    // close
    touchRecord(record, { action: 'Terminal close' });
    const res = await shellHost.closeAssistantShell(identity.key, params.terminalId);
    touchRecord(record, { terminalOpen: false, action: 'Terminal closed' });
    if (res.status !== 'closed') return { ok: false, status: res.status, error: res.message };
    return res;
  }

  async function handleBrowser(g, params, signal) {
    const ws = await requireOpenedWorkspace(g, params.chatId);
    if (!ws.ok) return ws;
    const browserHost = getBrowserHost();
    if (!browserHost) return { ok: false, status: 'unavailable', error: 'Browser host is unavailable.' };
    const { identity, record, viewApi } = ws;
    if (params.source === 'manual') {
      const owner = viewApi.getGeneration?.();
      const pageSignal = AbortSignal.any([signal, AbortSignal.timeout(25_000)].filter(Boolean));
      const current = () => grant === g && !pageSignal.aborted && registeredViews.get(ws.view) === viewApi &&
        managedChats.get(ws.view) === record && viewApi.getWriter?.() === ws.writer && viewApi.getGeneration?.() === owner;
      if (!current()) {
        return { ok: false, status: 'stale', error: 'The chat changed before the browser action could start.' };
      }
      // Bind pending/idle browser activity to this exact writer and grant.
      // Native navigation uses it to retain a chat that is otherwise OMP-idle.
      let activity = record.manualBrowserOwner;
      if (!activity || activity.writer !== ws.writer || activity.generation !== owner ||
          activity.key !== identity.key || activity.grant !== g) {
        activity = record.manualBrowserOwner = {
          writer: ws.writer, generation: owner, key: identity.key, grant: g, pending: 0,
        };
      }
      activity.pending++;
      touchRecord(record, { dotBrowsing: true });
      let result;
      try {
        result = await browserHost.runManualBrowserAction(identity.key, params, {
          current,
          signal: pageSignal,
        });
      } finally {
        activity.pending--;
        if (managedChats.get(ws.view) === record && record.manualBrowserOwner === activity) {
          touchRecord(record, { dotBrowsing: activity.pending > 0 });
        }
      }
      if (result?.createdBrowser) {
        viewApi.trackWorkspaceKey?.(identity.key, Boolean(identity.provisional));
      }
      if (result.error) return { ...result, ok: false };
      if (!current() || managedChats.get(ws.view) !== record || record.manualBrowserOwner !== activity) {
        return { ok: false, status: 'stale', error: 'The tab or chat changed.' };
      }
      if (result?.browserInstance) {
        activity.instance = result.browserInstance;
        record.embeddedBrowser = { key: identity.key, instance: result.browserInstance };
      }
      touchRecord(record, { action: `Browser · ${params.action}` });
      const { createdBrowser, browserInstance, ...publicResult } = result;
      return publicResult;
    }

    touchRecord(record, { action: `Browser ${params.action}` });
    try {
      const current = () => grant === g && ws.viewApi.getWriter?.() === ws.writer;
      const result = await browserHost.runAssistantBrowserAction(identity.key, params, {
        current,
        onNavigationAsk: url => ws.viewApi.approveAssistantNavigation?.(url, signal, current),
      });
      if (params.action === 'close') {
        touchRecord(record, { browserOpen: false, action: 'Browser closed' });
        return { status: 'closed' };
      }
      touchRecord(record, { browserOpen: true, action: `Browser ${params.action}` });
      const { screenshot, ...rest } = result && typeof result === 'object' ? result : { result };
      return {
        status: 'ready',
        ...rest,
        ...(typeof screenshot === 'string' && screenshot.length ? { image: { mimeType: 'image/png', data: screenshot } } : {}),
      };
    } catch (err) {
      return { ok: false, status: 'unavailable', error: err?.message || 'Browser action failed.' };
    }
  }

  async function handleAudit(g, params) {
    const ws = await requireOpenedWorkspace(g, params.chatId, { requireMaterialized: true });
    if (!ws.ok) return ws;
    const { viewApi, record } = ws;

    if (params.action === 'status') {
      const st = await viewApi.getAssistantAuditStatus?.();
      return { status: 'ready', running: Boolean(st?.running), loaded: Boolean(st?.loaded) };
    }
    if (params.action === 'close') {
      await viewApi.closeAssistantAudit?.();
      touchRecord(record, { auditOpen: false, action: 'Audit closed' });
      return { status: 'closed', running: false, loaded: false };
    }
    // open: fails on conflicting human server, loads token URL in separate hidden restricted guest, never returns URL/cookies/content!
    if (viewApi.hasHumanAuditServer?.()) {
      return { ok: false, status: 'conflict', error: 'A manual Audit War Room server is already running on this chat.' };
    }
    touchRecord(record, { action: 'Audit open' });
    const res = await viewApi.openAssistantAudit?.(ws.identity.cwd, () => grant === g && viewApi.getWriter?.() === ws.writer);
    if (!res || res.status !== 'ready') {
      return { ok: false, status: res?.status || 'unavailable', error: res?.message || 'Could not open Audit War Room.' };
    }
    touchRecord(record, { auditOpen: true, action: 'Audit open' });
    return { status: 'ready', running: Boolean(res.running), loaded: Boolean(res.loaded) };
  }

  async function dispatch({ epoch, name, params, signal, isGrantCurrent }) {
    if (!grant || grant.epoch !== epoch || !isGrantCurrent()) {
      return { ok: false, status: 'denied', error: 'OMP access grant is no longer active.' };
    }
    const g = grant;
    switch (name) {
      case 'omp_projects': return handleProjects(g, params);
      case 'omp_chats': return handleChats(g, params);
      case 'omp_history': return handleHistory(g, params);
      case 'omp_create': return handleCreate(g, params, isGrantCurrent, signal);
      case 'omp_open': return handleOpen(g, params, isGrantCurrent);
      case 'omp_release': return handleRelease(g, params);
      case 'omp_send': return handleSend(g, params, isGrantCurrent);
      case 'omp_wait': return handleWait(g, params, signal, isGrantCurrent);
      case 'omp_answer': return handleAnswer(g, params);
      case 'omp_stop': return handleStop(g, params);
      case 'omp_commands': {
        const ref=g.chatById.get(params.chatId);
        if(ref?.view && modeHandoffs.has(ref.view)) return {status:'busy',error:'The native interactive handoff is in progress.'};
        const modeMutation=MODE_NAMES.includes(params.name)&&params.action==='run';
        const prepared=modeMutation ? await prepareNativeMode(g,params,isGrantCurrent,signal) : null;
        if(prepared && !prepared.ok) return prepared;
        const result = await runAssistantCommands({ params, signal, current: isGrantCurrent,
          resolve: () => prepared || requireOpenedWorkspace(g, params.chatId, { requireMaterialized: ['pin','unpin'].includes(params.name) || ['compact','rename',...NATIVE_CONTROLS,...MODE_NAMES].includes(params.name) && params.action === 'run' }), touch: touchRecord });
        if (['rename','pin','unpin'].includes(params.name) && result?.status === 'changed' && isGrantCurrent()) {
          const ref = g.chatById.get(params.chatId);
          if (ref?.kind === 'view' && ref.writer === registeredViews.get(ref.view)?.getWriter?.()) {
            if (params.name === 'rename') ref.title = result.title;
            // A list already in flight may have read the former title. Await
            // it, then refresh metadata without sending another mutation.
            if (g.refreshing) await g.refreshing.catch(() => {});
            if (isGrantCurrent()) await refreshPrivateCatalog(g).catch(() => {});
            if (isGrantCurrent()) notifyChanged();
          }
        }
        return result;
      }
      case 'omp_files': return handleFiles(g, params);
      case 'omp_git': return handleGit(g, params);
      case 'omp_changes': return handleChanges(g, params);
      case 'omp_subagents': return handleSubagents(g, params, signal);
      case 'omp_side_chat': return handleSideChat(g, params);
      case 'omp_autoresearch': return handleAutoresearch(g, params, isGrantCurrent);
      case 'omp_llama': return handleLlama(g, params);
      case 'omp_terminal': return handleTerminal(g, params);
      case 'omp_browser': return handleBrowser(g, params, signal);
      case 'omp_audit': return handleAudit(g, params);
      default:
        return { ok: false, status: 'unknown_tool', error: `Unknown tool: ${name}` };
    }
  }

  // --- Native event ingestion from desktop/main.cjs ---

  function finalizeCompletedTurn(record, turn) {
    const parts = [...turn.textByMessageId.values()].filter(Boolean);
    turn.reply = parts.length ? parts.join('\n\n') : turn.fallbackReply;
    turn.status = 'completed';
    turn.settled = true;
    turn.aborting = false;
    touchRecord(record, { state: 'completed', action: 'Reply completed' });
    wakeWaiters(record);
  }

  function onWriterTurn(view, writer, generation, update) {
    const record = managedChats.get(view);
    if (!record || !update) return;

    if (update.kind === 'tool') {
      const card = update.card || update;
      if (card?.toolCallId) record.toolCards.set(card.toolCallId, card);
    }

    const turn = record.activeTurn;
    if (!turn || turn.writer !== writer || turn.generation !== generation || turn.settled) return;

    if (update.kind === 'admitted') {
      turn.admitted = true;
      return;
    }

    if (update.kind === 'message') {
      const text = typeof update.text === 'string'
        ? update.text
        : (update.message?.role === 'assistant' && typeof update.message.text === 'string' ? update.message.text : null);
      if (text !== null) {
        const mid = update.messageId || update.message?.id || `m:${turn.textByMessageId.size}`;
        turn.textByMessageId.set(mid, text);
      }
      return;
    }

    if (update.kind === 'assistant-final' && typeof update.text === 'string') {
      const mid = update.messageId || `m:${turn.textByMessageId.size}`;
      turn.textByMessageId.set(mid, update.text);
      return;
    }

    if (update.kind === 'identity-check') {
      turn.needsIdentityRecheck = true;
      return;
    }

    if (update.kind === 'identity-error') {
      turn.status = 'uncertain';
      turn.reason = update.message || 'Session identity could not be verified.';
      turn.settled = true;
      touchRecord(record, { state: 'error', action: 'Identity error' });
      wakeWaiters(record);
      return;
    }

    if (update.kind === 'identity') {
      if (update.continuation) {
        turn.status = 'uncertain';
        turn.reason = 'OMP continued in a sibling session; review before sending again.';
        turn.settled = true;
        touchRecord(record, { state: 'waiting', action: 'Continuation proposed' });
        wakeWaiters(record);
        return;
      }
      if (grant && gTargetMatches(view)) {
        const viewApi = registeredViews.get(view);
        const t = viewApi?.getTarget?.();
        const cid = grant.chatIdByView.get(view);
        if (cid && t) {
          const prev = grant.chatById.get(cid) || {};
          grant.chatById.set(cid, { ...prev, id: t.id, path: t.path, cwd: t.cwd, identity: t.identity });
          if (t.identity) grant.chatIdByJournalKey.set(journalKey(t), cid);
        }
      }
      turn.needsIdentityRecheck = false;
      if (turn.resultSeen && turn.resultStatus === 'completed' && !writer.pendingReview && !record.pendingHumanKind) {
        finalizeCompletedTurn(record, turn);
      }
      return;
    }

    if (update.kind === 'queue-ready') {
      turn.needsIdentityRecheck = false;
      if (turn.resultSeen && turn.resultStatus === 'completed' && !writer.pendingReview && !record.pendingHumanKind) {
        finalizeCompletedTurn(record, turn);
      }
      return;
    }

    if (update.kind === 'error') {
      turn.status = 'failed';
      turn.reason = update.message || 'OMP turn failed.';
      turn.settled = true;
      touchRecord(record, { state: 'failed', action: 'Turn failed' });
      wakeWaiters(record);
      return;
    }

    if ((update.kind === 'result' || update.kind === 'settled') && update.settled === true) {
      if (typeof update.text === 'string' && update.text) {
        turn.fallbackReply = update.text;
      }
      const st = String(update.status || 'completed').toLowerCase();
      if (st === 'interrupted' || st === 'aborted' || st === 'cancelled' || st === 'canceled' || st === 'stopped' || turn.aborting) {
        turn.status = 'cancelled';
        turn.reason = update.message || 'Turn was stopped.';
        turn.settled = true;
        touchRecord(record, { state: 'cancelled', action: 'Turn stopped' });
        wakeWaiters(record);
        return;
      }
      if (st === 'error' || st === 'failed') {
        turn.status = 'failed';
        turn.reason = update.message || 'Turn failed.';
        turn.settled = true;
        touchRecord(record, { state: 'failed', action: 'Turn failed' });
        wakeWaiters(record);
        return;
      }
      turn.resultSeen = true;
      turn.resultStatus = 'completed';
      if (!turn.needsIdentityRecheck && !writer.checking && !writer.pendingReview &&
          !record.pendingHumanKind && turn.mode!=='plan') {
        finalizeCompletedTurn(record, turn);
      }
    }
  }

  function gTargetMatches(view) {
    const api = registeredViews.get(view);
    return Boolean(grant && api?.getScope?.()?.scopeKey === grant.scopeKey);
  }

  function onWriterAsk(view, writer, generation, { requestId, questions, finish, signal }) {
    const record = managedChats.get(view);
    const turn = record?.activeTurn;
    if (!grant || !record || !turn || turn.settled || turn.writer !== writer || turn.generation !== generation) {
      return false;
    }
    const questionId = opaqueId('ask');
    const pending = {
      questionId,
      requestId,
      record,
      turn,
      questions,
      finish,
      consumed: false,
    };
    grant.questionById.set(questionId, pending);
    record.pendingQuestion = pending;
    turn.question = pending;
    turn.status = 'waiting_question';
    touchRecord(record, { state: 'waiting', action: 'Waiting for answer' });
    wakeWaiters(record);

    const cleanup = () => {
      if (pending.consumed) return;
      pending.consumed = true;
      grant?.questionById?.delete(questionId);
      if (record.pendingQuestion === pending) record.pendingQuestion = null;
      if (turn.question === pending) {
        turn.question = null;
        if (turn.status === 'waiting_question') turn.status = 'running';
      }
      wakeWaiters(record);
    };
    signal?.addEventListener('abort', cleanup, { once: true });
    return {
      questionId,
      onHumanResolved: cleanup,
    };
  }

  function onWriterHumanDecision(view, writer, generation, { kind, signal }) {
    const record = managedChats.get(view);
    const turn = record?.activeTurn;
    if (!record || !turn || turn.settled || turn.writer !== writer || turn.generation !== generation) return;
    record.pendingHumanKind = kind || 'approval';
    turn.humanKind = record.pendingHumanKind;
    turn.status = 'waiting_human';
    touchRecord(record, { state: 'waiting', action: `Needs review (${record.pendingHumanKind})` });
    wakeWaiters(record);
    signal?.addEventListener('abort', () => {
      if (record.pendingHumanKind === turn.humanKind) record.pendingHumanKind = '';
      if (turn.status === 'waiting_human') turn.status = 'running';
      wakeWaiters(record);
    }, { once: true });
  }

  function onWriterHumanDecisionResolved(view, writer, generation) {
    const record = managedChats.get(view);
    const turn = record?.activeTurn;
    if (!record || !turn || turn.writer !== writer || turn.generation !== generation) return;
    const planDecision=record.pendingHumanKind==='plan_review';
    record.pendingHumanKind = '';
    if(planDecision) {
      // A local Plan decision can continue in a new verified writer/session or
      // launch human-owned implementation. Never attribute that work to Dot.
      turn.status='human_resolved';turn.settled=true;
      turn.reason='The local Plan review was resolved by the human; any subsequent execution belongs to that local action.';
      touchRecord(record,{state:'completed',action:'Plan reviewed locally'});wakeWaiters(record);
      return;
    }
    if (turn.status === 'waiting_human') {
      turn.status = 'running';
      touchRecord(record, { state: 'working', action: 'Review completed' });
      wakeWaiters(record);
    }
  }

  function onWriterClosed(view, writer, generation, message) {
    const record = managedChats.get(view);
    if (!record) return;
    const browsing = record.manualBrowserOwner;
    if (browsing?.writer === writer && browsing.generation === generation) {
      getBrowserHost()?.cancelManualBrowserAction?.(browsing.key, browsing.instance);
      record.manualBrowserOwner = null;
      record.dotBrowsing = false;
      notifyChanged();
    }
    const turn = record.activeTurn;
    if (turn && turn.writer === writer && turn.generation === generation && !turn.settled) {
      turn.status = turn.admitted ? 'uncertain' : 'failed';
      turn.reason = message || 'OMP writer closed before settling.';
      turn.settled = true;
      if (record.pendingQuestion) {
        record.pendingQuestion.consumed = true;
        grant?.questionById?.delete(record.pendingQuestion.questionId);
        record.pendingQuestion = null;
      }
      touchRecord(record, { state: 'error', action: 'Connection closed' });
      wakeWaiters(record);
    }
  }

  function onBrowserMigrated(view, before, after, instance) {
    const record = managedChats.get(view);
    const browser = record?.embeddedBrowser;
    if (!browser || browser.key !== before || browser.instance !== instance) return;
    record.embeddedBrowser = { key: after, instance };
    const activity = record.manualBrowserOwner;
    if (activity?.key === before && activity.instance === instance) activity.key = after;
    notifyChanged();
  }

  function onViewActivated(view) {
    const record = managedChats.get(view);
    if (!record) return;
    // Human reveal transfers retention to normal chat lifecycle and releases deferred human UI!
    record.createdByAssistant = false;
    const viewApi = registeredViews.get(view);
    viewApi?.releaseDeferredModals?.();
    notifyChanged();
  }

  function registerView(view, api) {
    registeredViews.set(view, api);
  }

  function unregisterView(view) {
    registeredViews.delete(view);
    const record = managedChats.get(view);
    if (record) {
      if (record.activeTurn && !record.activeTurn.settled) {
        record.activeTurn.status = 'uncertain';
        record.activeTurn.settled = true;
        wakeWaiters(record);
      }
      managedChats.delete(view);
      notifyChanged();
    }
  }

  function isAssistantTurnActive(view, writer, generation) {
    const record = managedChats.get(view);
    const turn = record?.activeTurn;
    return Boolean(turn && turn.writer === writer && turn.generation === generation && !turn.settled);
  }

  function isAssistantAssociated(view) {
    return managedChats.has(view);
  }

  function isAssistantBrowsing(view, writer, generation) {
    const api = registeredViews.get(view);
    const record = managedChats.get(view);
    const owner = record?.manualBrowserOwner;
    if (!grant || disposed || owner?.grant !== grant || owner.writer !== writer ||
        owner.generation !== generation || api?.getWriter?.() !== writer ||
        api.getGeneration?.() !== generation || api.getScope?.()?.scopeKey !== grant.scopeKey) return false;
    if (owner.pending > 0) return true;
    const presence = getBrowserHost()?.getManualBrowserPresence?.(owner.key, owner.instance);
    return Boolean(presence?.dotPresent || presence?.dotBusy);
  }

  function getActiveAttribution(view) {
    const record = managedChats.get(view);
    if (!record) return null;
    return {
      assistant: record.providerId || 'dot',
      revealId: record.uiId,
      revealRevision: record.revision,
      title: record.title,
      assistantState: record.state,
    };
  }

  function hasLiveEmbeddedBrowser(record) {
    return Boolean(
      record?.embeddedBrowser?.key &&
      getBrowserHost()?.hasLiveBrowser?.(record.embeddedBrowser.key, record.embeddedBrowser.instance),
    );
  }

  function listUiRows(scopeKey) {
    if (!scopeKey || grant?.scopeKey !== scopeKey) return [];
    const rows = [];
    const catalogSnap = grant.catalog?.currentScope?.();
    for (const [view, record] of managedChats) {
      if (record.scopeKey !== scopeKey || !registeredViews.has(view)) continue;
      const viewApi = registeredViews.get(view);
      if (viewApi?.getScope?.()?.scopeKey !== scopeKey) continue;
      const writer = viewApi.getWriter?.();
      if (!writer || writer.stopping || writer.closed || writer.proposed) continue;
      const target = viewApi?.getTarget?.();
      const catalogRow = target?.path ? catalogSnap?.byPath?.get(target.path) : null;
      const verifiedRow = catalogRow && sameJournal(target, catalogRow) ? catalogRow : null;
      const verifiedTitle = verifiedRow?.savedTitle || verifiedRow?.title || '';
      const fallbackTitle = (record.title && !/^Chat [0-9a-f]{6}$/i.test(record.title) && record.title !== 'New chat')
        ? record.title
        : (target?.id ? `Untitled chat (${shortHash(target.id)})` : 'Untitled chat');
      const embeddedBrowserOpen = hasLiveEmbeddedBrowser(record);
      const presence = embeddedBrowserOpen
        ? getBrowserHost()?.getManualBrowserPresence?.(record.embeddedBrowser.key, record.embeddedBrowser.instance)
        : null;
      const modelId = writer.model?.id;
      rows.push({
        id: record.uiId,
        revision: record.revision,
        project: record.projectLabel,
        workspaceKey: record.workspaceKey,
        chat: verifiedTitle || fallbackTitle,
        provider: record.providerId === 'dot' ? 'Dot' : record.providerId,
        state: record.state,
        requiresHuman: record.state === 'waiting' && Boolean(record.pendingHumanKind || record.action === 'Continuation proposed'),
        action: activityLabel(record.action),
        turnElapsedMs: record.railTurn?.elapsedMs ?? null,
        recentActivity: (record.recentActivity || []).map(({ label, at }) => ({ label, at })),
        modelLabel: typeof modelId === 'string' && /^[\w][\w.:/-]{0,95}$/.test(modelId) ? modelId : '',
        updatedAt: record.lastActivityAt,
        saved: isTargetSaved(target),
        canStop: Boolean(record.activeTurn && !record.activeTurn.settled),
        auditOpen: Boolean(record.auditOpen),
        terminalOpen: Boolean(record.terminalOpen),
        browserOpen: Boolean(record.browserOpen),
        embeddedBrowserOpen,
        dotBrowsing: Boolean(embeddedBrowserOpen && (presence ? presence.dotPresent : record.dotBrowsing)),
        browserHostname: presence?.dotPresent && /^[a-z0-9.[\]:-]{1,253}$/i.test(presence.hostname || '') ? presence.hostname : '',
      });
    }
    // Disambiguate only directories represented by live, scoped rows. The
    // existing project label projection removes the shared ancestor; keep
    // the canonical cwd and both identifier maps entirely in the host.
    const keys = new Set(rows.map(row => row.workspaceKey).filter(Boolean));
    const visible = [...grant.uiWorkspaceByCwd].filter(([, key]) => keys.has(key));
    const labels = disambiguateProjectLabels(visible.map(([cwd]) => cwd));
    const labelsByKey = new Map(visible.map(([cwd, key]) => [key, labels.get(cwd)]));
    for (const row of rows) {
      if (labelsByKey.has(row.workspaceKey)) row.project = labelsByKey.get(row.workspaceKey);
    }
    return rows;
  }

  function findRecordByUiId(id, revision) {
    if (typeof id !== 'string' || !id) return null;
    for (const record of managedChats.values()) {
      if (record.uiId === id) {
        if (revision !== undefined && record.revision !== revision) return null;
        return record;
      }
    }
    return null;
  }

  async function revealUiRow({ fromView, id, revision, surface = 'chat', expectedScopeKey }) {
    const record = findRecordByUiId(id, revision);
    if (!record || !expectedScopeKey || record.scopeKey !== expectedScopeKey) {
      return { status: 'stale' };
    }
    const viewApi = registeredViews.get(record.view);
    if (!viewApi) return { status: 'stale' };

    const hasRequestedSurface = () => {
      if (surface === 'chat') return true;
      if (surface === 'audit') return Boolean(record.auditOpen);
      if (surface === 'browser') return Boolean(record.browserOpen);
      if (surface === 'embedded-browser') return hasLiveEmbeddedBrowser(record);
      if (surface === 'terminal') return Boolean(record.terminalOpen);
      return false;
    };

    return revealWithinDeadline(async (withinDeadline, signal) => {
      const writer = viewApi.getWriter?.();
      const owner = viewApi.getGeneration?.();
      const target = viewApi.getTarget?.();
      if (!writer || writer.stopping || writer.closed || writer.proposed) return { status: 'stale' };
      const stillCurrent = () => withinDeadline() && managedChats.get(record.view) === record &&
        record.revision === revision && viewApi.getWriter?.() === writer && viewApi.getGeneration?.() === owner &&
        viewApi.getTarget?.() === target &&
        registeredViews.has(record.view) && viewApi.getScope?.()?.scopeKey === expectedScopeKey &&
        hasRequestedSurface();
      if (!stillCurrent() || !await viewApi.getWorkspaceIdentity?.() || !stillCurrent()) return { status: 'stale' };
      const activated = await chatWindows.activateExisting(fromView, record.view, expectedScopeKey, stillCurrent, signal);
      if (activated.status !== 'activated' || !stillCurrent()) return { status: 'stale' };
      onViewActivated(record.view);
      // The ordinary chat action restores its existing Browser presentation even
      // after the delegated model removes Dot's presence indicator. Explicit
      // Browser reveal is distinct: it may select that tab over another tool.
      viewApi.revealSurface?.(surface === 'chat' && hasLiveEmbeddedBrowser(record) ? 'embedded-browser-default' : surface);
      return { status: 'revealed' };
    });
  }

  async function stopUiRow({ id, revision, expectedScopeKey }) {
    const record = findRecordByUiId(id, revision);
    if (!record || !expectedScopeKey || record.scopeKey !== expectedScopeKey) {
      return { status: 'stale' };
    }
    const turn = record.activeTurn;
    if (!turn || turn.settled) return { status: 'idle' };
    const viewApi = registeredViews.get(record.view);
    if (!viewApi || viewApi.getWriter?.() !== turn.writer || viewApi.getGeneration?.() !== turn.generation) {
      return { status: 'stale' };
    }
    turn.aborting = true;
    if (record.embeddedBrowser?.key) getBrowserHost()?.cancelManualBrowserAction?.(record.embeddedBrowser.key, record.embeddedBrowser.instance);
    touchRecord(record, { action: 'Stopped by user' });
    return viewApi.abortAssistantTurn(turn.turnId, turn.writer, turn.generation);
  }

  async function shutdown() {
    if (disposed) return;
    disposed = true;
    endGrant('OMP Desktop is shutting down.');
    managedChats.clear();
  }

  return {
    registerView,
    unregisterView,
    currentScope,
    beginGrant,
    addCustomWorkspace,
    endGrant,
    dispatch,
    onWriterTurn,
    onWriterAsk,
    onWriterHumanDecision,
    onWriterHumanDecisionResolved,
    onWriterClosed,
    onViewActivated,
    onBrowserMigrated,
    isAssistantTurnActive,
    isAssistantAssociated,
    isAssistantBrowsing,
    getActiveAttribution,
    listUiRows,
    revealUiRow,
    stopUiRow,
    shutdown,
  };
}

module.exports = {
  createAssistantWorkspaces,
  disambiguateProjectLabels,
  hasDotGitComponent,
  projectHistoryMessages,
};
