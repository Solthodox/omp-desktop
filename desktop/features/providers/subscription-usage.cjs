'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');

const TTL = 60_000;
const MAX_OUTPUT = 2 * 1024 * 1024;
const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NAMES = new Map([['openai-codex', 'Codex'], ['antigravity', 'Antigravity'], ['google-antigravity', 'Antigravity'], ['antigravity-cli', 'Antigravity']]);
const unavailable = (message = 'OMP could not read subscription usage. Try again or check Usage in the CLI.') =>
  ({ status: 'unavailable', accounts: [], fetchedAt: null, stale: false, message });
const changed = () => ({ ...unavailable('The active profile or workspace changed. Reopen Usage.'), selectionChanged: true });
const timestamp = n => Number.isSafeInteger(n) && n > 0 && n <= 8640000000000000 ? n : null;
const nonnegative = n => Number.isFinite(n) && n >= 0;
const clean = s => typeof s === 'string' ? s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
  .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, 110) : '';
const bounded = n => Math.max(0, Math.min(100, n));

function remainingPercent(a) {
  if (!a || typeof a !== 'object' || a.unlimited === true) return null;
  // Match OMP's resolveUsedFraction ordering; only use standalone remaining quantities
  // when the native report carries no usable used meter. Do not treat an unlimited bucket as 100%.
  if (nonnegative(a.usedFraction)) return bounded(100 - 100 * a.usedFraction); // overage => zero remaining
  if (nonnegative(a.limit) && a.limit > 0 && nonnegative(a.used)) return bounded(100 - 100 * (a.used / a.limit));
  if (a.unit === 'percent' && nonnegative(a.used)) return bounded(100 - a.used);
  if (nonnegative(a.remainingFraction) && a.remainingFraction <= 1) return bounded(100 * a.remainingFraction);
  if (nonnegative(a.limit) && a.limit > 0 && nonnegative(a.remaining) && a.remaining <= a.limit)
    return bounded(100 * a.remaining / a.limit);
  if (a.unit === 'percent' && nonnegative(a.remaining) && a.remaining <= 100) return bounded(a.remaining);
  return null;
}

function windowKind(window) {
  // Duration outranks rounded display labels. "primary"/"secondary" never imply 5h/7d.
  if (nonnegative(window.durationMs) && window.durationMs > 0)
    return window.durationMs === 18000000 ? '5h' : window.durationMs === 604800000 ? 'weekly' : 'other';
  const id = clean(window.id || window.label).toLowerCase();
  if (/^(?:5h|5[- ]?hours?)$/.test(id)) return '5h';
  if (/^(?:7d|7[- ]?days?|week|weekly|1w|168h)$/.test(id)) return 'weekly';
  return 'other';
}

// Never IPC raw CLI records, identity, URLs, history, auth metadata, credit/reset actions or capacity estimates.
function projectUsage(payload) {
  if (!payload || !Array.isArray(payload.reports) ||
      (payload.accountsWithoutUsage !== undefined && !Array.isArray(payload.accountsWithoutUsage)))
    throw new Error('Unsupported OMP usage output');
  const accounts = [], counts = new Map(), times = [];
  const add = (provider, windows, fetchedAt) => {
    if (typeof provider !== 'string' || !PROVIDER.test(provider)) return;
    const count = (counts.get(provider) || 0) + 1;
    counts.set(provider, count);
    accounts.push({ provider, providerLabel: NAMES.get(provider) || provider, accountLabel: 'Account ' + count, windows, fetchedAt });
    if (fetchedAt !== null) times.push(fetchedAt);
  };
  for (const report of payload.reports) {
    if (!report || !PROVIDER.test(typeof report.provider === 'string' ? report.provider : '') || !Array.isArray(report.limits)) continue;
    const windows = [];
    for (const limit of report.limits) {
      if (!limit || typeof limit !== 'object') continue;
      const window = limit.window || { id: limit.scope?.windowId };
      // A retry-after observation is binary availability, not measured subscription allowance.
      if (window.id === 'retry-after' || limit.scope?.windowId === 'retry-after') continue;
      const model = clean(limit.scope?.modelId) || clean(limit.scope?.tier);
      const marker = clean(window.resetLabel).toLowerCase();
      const resetLabel = !marker || marker === 'resets' || marker === 'reset' ? null :
        ['tick', 'regen', 'expires'].includes(marker) ? marker : 'updates';
      windows.push({ label: clean(limit.label) || clean(window.label) || 'Reported limit', kind: windowKind(window),
        remainingPercent: limit.unlimited === true ? null : remainingPercent(limit.amount), resetsAt: timestamp(window.resetsAt), ...(resetLabel ? { resetLabel } : {}), ...(model ? { model } : {}) });
    }
    add(report.provider, windows, timestamp(report.fetchedAt));
  }
  for (const account of payload.accountsWithoutUsage || []) add(account?.provider, [], null);
  return { status: 'ready', accounts, fetchedAt: times.length ? Math.min(...times) : timestamp(payload.generatedAt), stale: false };
}

function visible(snapshot, now) {
  // Passing a reset cannot tell us the new amount. Do not present the former percentage as current.
  return { ...snapshot, accounts: snapshot.accounts.map(account => ({ ...account, windows: account.windows.map(w =>
    w.resetsAt !== null && w.resetsAt <= now ? { ...w, remainingPercent: null } : w) })) };
}

// This is one native, user-invoked OMP read, not a login, reset, invalidate or parallel per-provider query.
// Keep installed OMP provider extensions enabled (Antigravity may register its usage source this way).
function readUsage(scope, signal, { spawnImpl = spawn, timeoutMs = 20_000, maxOutput = MAX_OUTPUT } = {}) {
  return new Promise((resolve, reject) => {
    if (signal.aborted || !path.isAbsolute(scope.executable) || !path.isAbsolute(scope.cwd))
      return reject(new Error('Unavailable'));
    const environment = Object.fromEntries(Object.entries(scope.env).filter(([key]) => !key.startsWith('OMP_DESKTOP_')));
    const child = spawnImpl(scope.executable, [...scope.args, 'usage', '--json', '--redact'], {
      // Usage is profile-level. Native OMP eagerly loads cwd extensions; never execute project code by opening a meter.
      cwd: path.parse(scope.cwd).root, env: environment, shell: false, windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'], detached: process.platform !== 'win32',
    });
    const chunks = [];
    let size = 0, done = false;
    const settle = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      error ? reject(error) : resolve(value);
    };
    const stop = () => {
      if (done) return;
      // A supervisor may have inherited the pipe. The dedicated group is never the Desktop process group.
      try {
        if (process.platform !== 'win32' && Number.isInteger(child.pid) && child.pid > 1)
          process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* already exited */ }
      child.stdout?.destroy();
      settle(new Error('OMP usage did not complete'));
    };
    const timer = setTimeout(stop, timeoutMs);
    child.on('error', () => settle(new Error('OMP usage unavailable')));
    child.stdout.on('error', stop);
    child.stdout.on('data', bytes => {
      if (done) return;
      size += bytes.length;
      if (size > maxOutput) return stop();
      chunks.push(bytes);
    });
    child.on('close', code => {
      if (done) return;
      if (code !== 0) return settle(new Error('OMP usage failed'));
      try { settle(null, projectUsage(JSON.parse(Buffer.concat(chunks, size).toString('utf8')))); }
      catch { settle(new Error('Invalid OMP usage response')); }
    });
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
  });
}

function createSubscriptionUsageHost({ resolveScope, read = readUsage, now = Date.now, ttl = TTL }) {
  let generation = 0, activeKey, cached, expires = 0, pending, controller;
  function reset() {
    generation++;
    controller?.abort();
    controller = pending = cached = activeKey = undefined;
    expires = 0;
  }
  async function get(profile, refresh = false) {
    const before = generation;
    let scope;
    try { scope = await resolveScope(profile); }
    catch (error) { return before !== generation || error?.selectionChanged === true ? changed() : unavailable(); }
    if (before !== generation) return changed();
    if (!scope?.scopeKey) return unavailable();
    if (activeKey !== undefined && activeKey !== scope.scopeKey) reset();
    activeKey = scope.scopeKey;
    const owner = generation;
    if (pending) return pending;
    if (!refresh && cached && now() < expires) return visible(cached, now());
    const abort = new AbortController();
    controller = abort;
    const task = Promise.resolve().then(() => read(scope, abort.signal)).then(result => {
      if (owner !== generation || abort.signal.aborted) return changed();
      cached = result;
      expires = now() + ttl;
      return visible(cached, now());
    }, () => {
      if (owner !== generation || abort.signal.aborted) return changed();
      if (!cached) return unavailable();
      // Never allow a later ordinary read to resurrect this as "ready" after a failed refresh.
      expires = 0;
      return { ...visible(cached, now()), status: 'stale', stale: true, message: 'Refresh failed. Showing the last reported usage.' };
    }).finally(() => { if (owner === generation) { pending = undefined; controller = undefined; } });
    pending = task;
    return task;
  }
  return { get, reset };
}

module.exports = { createSubscriptionUsageHost, projectUsage, readUsage, unavailable, changed };
