'use strict';

const { randomUUID } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');

const decisions = new Set(['question', 'form', 'approval', 'plan']);
const jobs = new Set(['chat', 'agent']);
const liveStates = new Set(['running', 'waiting', 'unknown']);
const finalStates = new Set(['succeeded', 'failed', 'cancelled', 'unknown']);

const boundedKey = (v, n) => typeof v === 'string' && v.length > 0 && v.length <= n;
const isRef = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// Callers supply a basename/fixed description, never a raw prompt, tool payload or journal path.
// This second boundary refuses path-like/oversize values and strips terminal and direction controls.
function label(v, fallback, max) {
  if (!boundedKey(v, 2048) || /[/\\]/.test(v)) return fallback;
  return stripVTControlCharacters(v).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, ' ')
    .replace(/\s+/gu, ' ').trim().slice(0, max).trimEnd() || fallback;
}

function eventFields(data) {
  if (!isRef(data)) return null;
  const { kind, source, state } = data;
  if (!(kind === 'decision' && decisions.has(source) && state === 'waiting' ||
        kind === 'run' && jobs.has(source) && liveStates.has(state) ||
        kind === 'outcome' && jobs.has(source) && finalStates.has(state))) return null;
  return { kind, source, state, title: label(data.title, kind === 'decision' ? 'Input needed' : 'OMP task', 120) };
}

const cap = (v, fallback, maximum) =>
  Number.isSafeInteger(v) && v > 0 && v <= maximum ? v : fallback;

// All state belongs to this process. Only the host can supply owner object identity, profile scope
// and event keys. Nothing here opens a journal, starts a worker or acknowledges an OMP request.
function createMissionControlRegistry({ onChange = () => {}, now = Date.now, makeId = randomUUID,
  maxRows = 256, maxOwners = 16, maxTombstones = 4096 } = {}) {
  const rowCap = cap(maxRows, 256, 1024), ownerCap = cap(maxOwners, 16, 64);
  const tombstoneCap = cap(maxTombstones, 4096, 8192);
  const owners = new Map(), retired = new WeakSet(), scopes = new Map();

  function notify(scope) {
    scope.revision++;
    try { onChange(scope.key, scope.revision); } catch { /* a detached view is not an OMP error */ }
  }
  function scopeFor(key) {
    let scope = scopes.get(key);
    if (!scope) {
      // Keep bounded revision history for empty profiles. Never evict a live writer's profile.
      if (scopes.size >= ownerCap + 32) {
        const old = [...scopes.values()].find(s => !s.owners);
        if (old) scopes.delete(old.key);
      }
      scope = { key, revision: 0, owners: 0, limited: false, rows: new Map() };
      scopes.set(key, scope);
    }
    return scope;
  }
  function markLimited(scope) {
    if (!scope.limited) { scope.limited = true; notify(scope); }
  }
  function attach(ref, meta) {
    if (!isRef(ref) || retired.has(ref) || !isRef(meta) || !boundedKey(meta.profileKey, 8192)) return false;
    const project = label(meta.project, 'Workspace', 80), chat = label(meta.chat, 'Chat', 80);
    const prev = owners.get(ref);
    if (prev) return prev.scope.key === meta.profileKey && prev.project === project && prev.chat === chat;
    if (owners.size >= ownerCap) return false;
    const scope = scopeFor(meta.profileKey);
    owners.set(ref, { ref, scope, project, chat, byKey: new Map(), closedKeys: new Set(), saturated: false,
      nonce: randomUUID(), next: 0 });
    scope.owners++;
    return true;
  }
  function rememberClosed(owner, key) {
    if (owner.saturated || owner.closedKeys.has(key)) return;
    if (owner.closedKeys.size >= tombstoneCap) {
      // Cannot distinguish a resolved request from a new one safely. Track only already
      // admitted rows until a fresh writer generation. The snapshot is explicitly limited.
      owner.saturated = true;
      owner.closedKeys.clear();
      owner.scope.limited = true;
    } else owner.closedKeys.add(key);
  }
  function drop(entry, remember) {
    const { owner, key, row } = entry;
    owner.scope.rows.delete(row.id);
    owner.byKey.delete(key);
    if (remember) rememberClosed(owner, key);
  }
  function admit(scope, incoming) {
    if (scope.rows.size < rowCap) return true;
    const rows = [...scope.rows.values()];
    // New decisions take precedence over runs; incoming runs/receipts never evict a decision.
    const victim = rows.find(x => x.row.kind === 'outcome') ||
      (incoming.kind === 'decision' && rows.find(x => x.row.kind === 'run'));
    if (!victim) { markLimited(scope); return false; }
    drop(victim, victim.row.kind === 'outcome');
    scope.limited = true;
    return true;
  }
  function upsert(ref, key, data) {
    const owner = owners.get(ref);
    if (!owner || !boundedKey(key, 512)) return false;
    const next = eventFields(data);
    if (!next) return false;
    const prev = owner.byKey.get(key), old = prev?.row, scope = owner.scope;
    if (old) {
      if (old.kind === next.kind && old.source === next.source && old.state === next.state && old.title === next.title) return false;
      if (old.source !== next.source || (old.kind === 'decision') !== (next.kind === 'decision')) return false;
      if (old.kind === 'outcome' && !(old.state === 'unknown' && next.kind === 'outcome' && next.state !== 'unknown')) return false;
    } else {
      if (owner.closedKeys.has(key) || owner.saturated) return false;
      if (!admit(scope, next)) {
        // A full board may omit a receipt, but later stale progress cannot turn it back into work.
        if (next.kind === 'outcome') rememberClosed(owner, key);
        return false;
      }
      if (owner.saturated) { notify(scope); return false; } // dropping an old outcome exhausted its ledger
    }
    // A fresh owner/row always has a new public ID, even when OMP recycles identifiers.
    const serial = old ? undefined : ++owner.next;
    const part = old ? '' : makeId();
    const id = old?.id || owner.nonce + '.' + serial.toString(36) + '.' +
      (typeof part === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(part) ? part : 'item');
    const timestamp = now();
    const row = Object.freeze({ id, revision: (old?.revision || 0) + 1, ...next, project: owner.project,
      chat: owner.chat, updatedAt: Number.isFinite(timestamp) ? timestamp : Date.now(), canReveal: true });
    const entry = { owner, key, row };
    owner.byKey.set(key, entry);
    scope.rows.set(id, entry);
    notify(scope);
    return true;
  }
  function remove(ref, key) {
    const owner = owners.get(ref);
    if (!owner || !boundedKey(key, 512)) return false;
    const entry = owner.byKey.get(key);
    if (!entry) {
      // Resolution may arrive first, or the original event may have been discarded under pressure.
      const wasLimited = owner.scope.limited;
      rememberClosed(owner, key);
      if (!wasLimited && owner.scope.limited) notify(owner.scope);
      return false;
    }
    drop(entry, true);
    notify(owner.scope);
    return true;
  }
  function retire(ref) {
    const owner = owners.get(ref);
    if (!owner) return false;
    owners.delete(ref);
    retired.add(ref);
    const scope = owner.scope, hadRows = owner.byKey.size > 0;
    for (const entry of owner.byKey.values()) drop(entry, false);
    scope.owners--;
    const clearLimited = !scope.owners && scope.limited;
    if (!scope.owners) scope.limited = false;
    if (hadRows || clearLimited) notify(scope);
    return true;
  }
  function snapshot(profileKey) {
    const scope = scopes.get(profileKey);
    if (!scope) return { revision: 0, rows: [], limited: false };
    return { revision: scope.revision, rows: [...scope.rows.values()].map(e => e.row), limited: scope.limited };
  }
  function lookup(profileKey, selector) {
    if (!isRef(selector) || !Object.hasOwn(selector, 'id') || !Object.hasOwn(selector, 'revision') ||
        Object.keys(selector).length !== 2 || !boundedKey(selector.id, 128) ||
        !Number.isSafeInteger(selector.revision) || selector.revision <= 0) return null;
    const entry = scopes.get(profileKey)?.rows.get(selector.id);
    if (!entry || entry.row.revision !== selector.revision) return null;
    return { ownerRef: entry.owner.ref, key: entry.key, row: entry.row };
  }
  return Object.freeze({ attach, upsert, remove, retire, snapshot, lookup });
}

module.exports = { createMissionControlRegistry };
