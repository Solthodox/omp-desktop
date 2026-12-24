'use strict';

const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { externalUrl } = require('../chat/external-links.cjs');

const MAX_FRAME = 1_048_576;
const MAX_ANSWER_BYTES = 16_384;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UNAVAILABLE = 'OMP providers are unavailable for this profile.';
const TIMEOUT_MESSAGE = 'Sign-in timed out. Close this dialog and try again.';
const WORKER_CLOSED = 'OMP closed before sign-in finished.';
const LOGIN_KINDS = new Set(['oauth-code', 'device-code', 'api-key', 'custom']);
const ORIGIN_KINDS = new Set(['runtime', 'config', 'oauth', 'api_key', 'env']);
const ANSWER_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
const TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function clean(value, limit) {
  if (typeof value !== 'string') return null;
  const text = value.replace(ANSI, '').replace(CONTROL, '').trim();
  return text ? text.slice(0, limit) : null;
}

function cleanText(value, limit) {
  if (typeof value !== 'string') return null;
  const text = value.replace(ANSI, '').replace(TEXT_CONTROL, '').trim();
  return text ? text.slice(0, limit) : null;
}

function safeUrl(value) {
  if (typeof value !== 'string') return null;
  const url = externalUrl(value);
  return url ? url.href : null;
}

function safeCount(value, limit) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function sanitizeConnection(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const disconnectLabel = clean(raw.disconnectLabel, 100);
  if (!disconnectLabel) return null;
  const connection = { disconnectLabel };
  if (raw.manage && typeof raw.manage === 'object' && !Array.isArray(raw.manage)) {
    const url = safeUrl(raw.manage.url);
    if (url) connection.manage = { label: clean(raw.manage.label, 100) || 'Manage access', url };
  }
  return connection;
}

function sanitizeProvider(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || !PROVIDER_ID.test(raw.id)) return null;
  const id = raw.id;
  const name = clean(raw.name, 200) || id;
  const origin = raw.origin && typeof raw.origin === 'object' && !Array.isArray(raw.origin) &&
    ORIGIN_KINDS.has(raw.origin.kind)
    ? { kind: raw.origin.kind, ...(clean(raw.origin.envVar, 128) ? { envVar: clean(raw.origin.envVar, 128) } : {}) }
    : null;
  const loginGroup = raw.loginGroup && typeof raw.loginGroup === 'object' && !Array.isArray(raw.loginGroup)
    ? (() => {
        const title = clean(raw.loginGroup.title, 120);
        if (!title) return null;
        const label = clean(raw.loginGroup.label, 200) || title;
        const order = Number.isFinite(raw.loginGroup.order) ? raw.loginGroup.order : 0;
        return { title, label, order };
      })()
    : null;
  const manageUrl = raw.manage && typeof raw.manage === 'object' && !Array.isArray(raw.manage) ? safeUrl(raw.manage.url) : null;
  const manage = manageUrl ? { label: clean(raw.manage.label, 100) || 'Manage access', url: manageUrl } : null;
  const accounts = [];
  if (Array.isArray(raw.accounts)) {
    for (const account of raw.accounts) {
      if (accounts.length >= 16) break;
      if (!account || typeof account !== 'object' || Array.isArray(account)) continue;
      const credentialId = safeCount(account.credentialId);
      if (!credentialId) continue;
      const entry = {
        credentialId,
        label: clean(account.label, 200) || 'Account',
        detail: clean(account.detail, 400) || '',
        type: account.type === 'api_key' ? 'api_key' : 'oauth',
        active: account.active === true,
      };
      const connection = sanitizeConnection(account.connection);
      if (connection) entry.connection = connection;
      accounts.push(entry);
    }
  }
  const storeCredentialsAs = typeof raw.storeCredentialsAs === 'string' && PROVIDER_ID.test(raw.storeCredentialsAs)
    ? raw.storeCredentialsAs : null;
  return {
    id,
    name,
    available: raw.available !== false,
    stored: raw.stored === true,
    origin,
    storeCredentialsAs,
    loginKind: LOGIN_KINDS.has(raw.loginKind) ? raw.loginKind : 'custom',
    loginGroup,
    connectedName: clean(raw.connectedName, 200),
    warning: clean(raw.warning, 1000),
    notice: clean(raw.notice, 1000),
    manage,
    keyPageUrl: safeUrl(raw.keyPageUrl),
    instructions: cleanText(raw.instructions, 4000),
    accounts,
  };
}

function sanitizeIdentity(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const identity = { type: raw.type === 'api_key' ? 'api_key' : 'oauth' };
  for (const [key, limit] of [['email', 320], ['accountId', 200], ['orgId', 200], ['orgName', 200]]) {
    const value = clean(raw[key], limit);
    if (value) identity[key] = value;
  }
  if (raw.accessOff === true) identity.accessOff = true;
  return identity;
}

function createProvidersHost({
  resolveScope,
  extensionPath,
  spawnImpl = spawn,
  openExternal = async () => {},
  onAuthChanged = async () => {},
} = {}) {
  if (typeof resolveScope !== 'function') throw new TypeError('resolveScope is required');
  if (typeof extensionPath !== 'string' || !extensionPath) throw new TypeError('extensionPath is required');

  let current = null;
  let activeLogin = null;
  let disposed = false;
  let seq = 0;
  let scopeQueue = Promise.resolve();
  let epoch = 0;
  let rosterKey = null;
  let snapshot = null;
  let discovery = null;
  const unavailable = () => ({ status: 'unavailable', message: UNAVAILABLE });

  // Only sanitized rows live beyond an operation. No TTL, watcher or background poll.
  const invalidateRoster = () => { snapshot = null; discovery = null; };

  const emitLogin = (login, event) => {
    try { login.onEvent?.({ ...event, loginId: login.loginId, providerId: login.providerId }); }
    catch { /* the renderer can disappear while sign-in is open */ }
  };

  const finishLogin = (login, result) => {
    if (activeLogin !== login) return;
    activeLogin = null;
    clearTimeout(login.timer);
    clearTimeout(login.cancelTimer);
    let event;
    if (login.timedOut) {
      event = { type: 'error', message: TIMEOUT_MESSAGE };
    } else if (result?.status === 'ok') {
      invalidateRoster();
      event = { type: 'done', identity: sanitizeIdentity(result.identity), notice: login.notice };
    } else if (result?.status === 'cancelled') {
      event = { type: 'cancelled' };
    } else if (result?.status === 'error') {
      event = { type: 'error', message: cleanText(result.message, 2000) || 'Sign-in failed.' };
    } else {
      event = { type: 'error', message: cleanText(result?.message, 2000) || (result?.status === 'unavailable' ? UNAVAILABLE : 'Sign-in failed.') };
    }
    if (typeof event.message === 'string') event.message = event.message.slice(0, 2000);
    releaseWhenIdle(login.worker);
    emitLogin(login, event);
    login.release();
    if (event.type === 'done') {
      try { void Promise.resolve(onAuthChanged(login.profile, login.providerId)).catch(() => {}); }
      catch { /* ignore listener failure */ }
    }
  };

  const rejectPending = (worker, result) => {
    for (const [id, pending] of worker.pending) {
      clearTimeout(pending.timer);
      worker.pending.delete(id);
      pending.resolve(result);
    }
  };

  const killChild = child => {
    try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
    try { child.stdio?.[3]?.destroy?.(); } catch { /* ignore */ }
    try { child.stdio?.[4]?.destroy?.(); } catch { /* ignore */ }
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* ignore */ } }, 1500);
    timer.unref?.();
    return timer;
  };

  const markDead = (worker, { message = WORKER_CLOSED, result = { status: 'unavailable', message } } = {}) => {
    if (!worker || worker.dead) return;
    worker.dead = true;
    clearTimeout(worker.killTimer);
    if (current === worker) current = null;
    if (activeLogin && activeLogin.worker === worker) {
      const login = activeLogin;
      if (login.timedOut) finishLogin(login, result);
      else finishLogin(login, { status: 'error', message });
    }
    rejectPending(worker, result);
  };

  const stopWorker = (worker, reason = WORKER_CLOSED) => {
    if (!worker) return;
    if (!worker.dead) {
      markDead(worker, { message: reason });
      worker.killTimer = killChild(worker.child);
    }
  };

  // Wait one event-loop turn so a reply handler can attach its next request or
  // claim the worker for OAuth. Never reap a pending RPC or an active dialog.
  const releaseWhenIdle = worker => {
    if (!worker || worker.dead || worker.releaseScheduled) return;
    worker.releaseScheduled = true;
    setImmediate(() => {
      worker.releaseScheduled = false;
      if (current === worker && !worker.pending.size && activeLogin?.worker !== worker)
        stopWorker(worker);
    });
  };

  const handleFrame = (worker, frame) => {
    if (!frame || typeof frame !== 'object') return;
    if (frame.event === 'login') {
      if (worker !== current || worker.dead || !activeLogin || activeLogin.worker !== worker || activeLogin.loginId !== frame.loginId) return;
      const login = activeLogin;
      if (frame.type === 'auth') {
        const url = safeUrl(frame.url);
        const instructions = cleanText(frame.instructions, 4000);
        if (!url && !instructions) return;
        const event = { type: 'auth' };
        if (url) {
          login.url = url;
          event.url = url;
          if (!login.opened) {
            login.opened = true;
            Promise.resolve().then(() => openExternal(url)).catch(() => {});
          }
        }
        if (instructions) event.instructions = instructions;
        emitLogin(login, event);
      } else if (frame.type === 'prompt') {
        const promptId = clean(frame.promptId, 64);
        if (!promptId) return;
        login.promptId = promptId;
        const event = {
          type: 'prompt',
          promptId,
          message: cleanText(frame.message, 4000) || '',
          secret: frame.secret === true,
          allowEmpty: frame.allowEmpty === true,
          riskAcknowledgement: frame.riskAcknowledgement === true,
        };
        const placeholder = cleanText(frame.placeholder, 200);
        if (placeholder) event.placeholder = placeholder;
        emitLogin(login, event);
      } else if (frame.type === 'progress') {
        const message = cleanText(frame.message, 500);
        if (message) emitLogin(login, { type: 'progress', message });
      }
      return;
    }
    if (typeof frame.id !== 'string') return;
    const pending = worker.pending.get(frame.id);
    if (!pending) return;
    worker.pending.delete(frame.id);
    clearTimeout(pending.timer);
    pending.resolve(frame.result && typeof frame.result === 'object' && !Array.isArray(frame.result)
      ? frame.result : { status: 'unavailable' });
    releaseWhenIdle(worker);
  };

  const handleOutput = (worker, chunk) => {
    if (worker.dead) return;
    worker.buffer += chunk;
    let index;
    while ((index = worker.buffer.indexOf('\n')) >= 0) {
      const line = worker.buffer.slice(0, index);
      worker.buffer = worker.buffer.slice(index + 1);
      if (Buffer.byteLength(line, 'utf8') > MAX_FRAME) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      handleFrame(worker, frame);
    }
    if (Buffer.byteLength(worker.buffer, 'utf8') > MAX_FRAME) {
      worker.buffer = '';
      stopWorker(worker, WORKER_CLOSED);
    }
  };

  const spawnWorker = scope => {
    const args = [
      ...(Array.isArray(scope.args) ? scope.args : []),
      '--cwd', scope.cwd, '--no-session', '--mode', 'rpc', '--no-ui',
      '--no-prewalk', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp',
      '--trusted-extension', extensionPath,
    ];
    const child = spawnImpl(scope.executable, args, {
      cwd: scope.cwd, env: scope.env, shell: false, windowsHide: true, detached: false,
      stdio: ['pipe', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    const worker = {
      child, profile: scope.profile, scopeKey: String(scope.scopeKey), pending: new Map(), buffer: '',
      releaseScheduled: false, dead: false, killTimer: null,
    };
    child.on('error', () => markDead(worker, { message: WORKER_CLOSED }));
    child.on('exit', () => {
      clearTimeout(worker.killTimer);
      markDead(worker, { message: WORKER_CLOSED });
    });
    try { child.stdin?.on('error', () => {}); } catch { /* ignore */ }
    const output = child.stdio?.[4];
    if (output) {
      output.on('error', () => markDead(worker, { message: WORKER_CLOSED }));
      if (typeof output.setEncoding === 'function') output.setEncoding('utf8');
      output.on('data', chunk => handleOutput(worker, typeof chunk === 'string' ? chunk : chunk.toString('utf8')));
    }
    const input = child.stdio?.[3];
    if (input) input.on('error', () => {});
    worker.input = input;
    return worker;
  };

  // Serialize owner validation and admission, not long-running list/auth work.
  const withScope = (profile, action) => {
    const owner = epoch;
    const task = scopeQueue.then(async () => {
      if (disposed || owner !== epoch) throw new Error(UNAVAILABLE);
      const scope = await resolveScope(profile);
      if (disposed || owner !== epoch || !scope || typeof scope.executable !== 'string' ||
          typeof scope.cwd !== 'string' || scope.scopeKey === undefined) throw new Error(UNAVAILABLE);
      const key = String(scope.rosterKey ?? scope.scopeKey);
      if (rosterKey !== key) {
        invalidateRoster();
        rosterKey = key;
      }
      if (current && current.scopeKey !== String(scope.scopeKey))
        stopWorker(current);
      return { result: action(scope) };
    });
    scopeQueue = task.then(() => {}, () => {});
    return task.then(({ result }) => result);
  };

  const workerFor = scope => {
    if (current && !current.dead && current.child.exitCode === null && current.child.signalCode === null)
      return current;
    if (current) stopWorker(current);
    current = spawnWorker(scope);
    return current;
  };
  const ensureWorker = profile => withScope(profile, workerFor);

  const sendRequest = (worker, operation, payload = {}, timeoutMs = 30_000) => {
    if (!worker || worker.dead || !worker.input) return Promise.resolve({ status: 'unavailable' });
    const id = `prov-${++seq}`;
    const frame = JSON.stringify({ id, operation, payload }) + '\n';
    if (Buffer.byteLength(frame, 'utf8') > MAX_FRAME) return Promise.resolve({ status: 'invalid' });
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (!worker.pending.delete(id)) return;
        releaseWhenIdle(worker);
        resolve({ status: 'unavailable' });
      }, timeoutMs);
      timer.unref?.();
      worker.pending.set(id, { timer, resolve: value => { clearTimeout(timer); resolve(value); } });
      try { worker.input.write(frame); }
      catch {
        clearTimeout(timer);
        worker.pending.delete(id);
        resolve({ status: 'unavailable' });
      }
    });
  };

  const loadProviders = (profile, refresh = false) => withScope(profile, scope => {
    if (discovery) return discovery.result;
    if (snapshot && !refresh) return snapshot;
    snapshot = null;
    const worker = workerFor(scope);
    const job = {};
    discovery = job;
    job.result = sendRequest(worker, 'list', {}, 30_000).then(result => {
      if (discovery !== job || result?.status !== 'ok' || !Array.isArray(result.providers))
        return unavailable();
      const providers = [];
      for (const raw of result.providers) {
        if (providers.length >= 300) break;
        const provider = sanitizeProvider(raw);
        if (provider) providers.push(provider);
      }
      snapshot = { status: 'ok', providers };
      return snapshot;
    }).finally(() => {
      if (discovery === job) discovery = null;
      releaseWhenIdle(worker);
    });
    return job.result;
  });

  const list = async (profile, refresh = false) => {
    try { return structuredClone(await loadProviders(profile, refresh)); }
    catch { return unavailable(); }
  };

  const scopeMatches = async (profile, login) => {
    try {
      const scope = await resolveScope(profile);
      return Boolean(scope) && String(scope.scopeKey) === login.scopeKey;
    } catch { return false; }
  };

  const startLogin = async (profile, providerId, onEvent) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) return { status: 'invalid' };
    if (activeLogin) return { status: 'busy' };
    if (disposed) return { status: 'unavailable', message: UNAVAILABLE };
    let worker;
    try { worker = await ensureWorker(profile); }
    catch { return { status: 'unavailable', message: UNAVAILABLE }; }
    if (disposed || worker.dead || current !== worker) return unavailable();
    if (activeLogin) return { status: 'busy' };
    const loginId = randomUUID();
    const login = {
      loginId, providerId, profile, worker, scopeKey: worker.scopeKey, onEvent,
      notice: snapshot?.providers.find(p => p.id === providerId)?.notice ?? null,
      url: null, opened: false, promptId: null, sent: false, timedOut: false,
      timer: null, cancelTimer: null,
    };
    login.released = new Promise(resolve => { login.release = resolve; });
    activeLogin = login;
    login.timer = setTimeout(() => {
      if (activeLogin !== login) return;
      login.timedOut = true;
      void sendRequest(worker, 'login.cancel', { loginId }, 5000);
      login.cancelTimer = setTimeout(() => {
        if (activeLogin !== login) return;
        finishLogin(login, { status: 'cancelled' });
        stopWorker(worker, WORKER_CLOSED);
      }, 5000);
      login.cancelTimer.unref?.();
    }, 660_000);
    login.timer.unref?.();
    setImmediate(() => {
      if (activeLogin !== login || worker.dead) return;
      login.sent = true;
      sendRequest(worker, 'login.start', { loginId, providerId }, 660_000)
        .then(result => finishLogin(login, result))
        .catch(() => finishLogin(login, { status: 'unavailable' }));
    });
    return { status: 'started', loginId };
  };

  const answerLogin = async (profile, { loginId, promptId, value } = {}) => {
    if (!activeLogin || activeLogin.loginId !== loginId || activeLogin.promptId !== promptId ||
        typeof promptId !== 'string' || typeof loginId !== 'string') return { status: 'stale' };
    if (!await scopeMatches(profile, activeLogin) || !activeLogin || activeLogin.loginId !== loginId ||
        activeLogin.promptId !== promptId) return { status: 'stale' };
    if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > MAX_ANSWER_BYTES || ANSWER_CONTROL.test(value))
      return { status: 'invalid' };
    const result = await sendRequest(activeLogin.worker, 'login.answer', { loginId, promptId, value }, 5000);
    if (result?.status === 'ok' || result?.status === 'stale' || result?.status === 'invalid')
      return { status: result.status };
    return { status: 'stale' };
  };

  const cancelLogin = async (profile, loginId) => {
    if (!activeLogin || activeLogin.loginId !== loginId || typeof loginId !== 'string') return { status: 'stale' };
    if (!await scopeMatches(profile, activeLogin) || !activeLogin || activeLogin.loginId !== loginId) return { status: 'stale' };
    const login = activeLogin;
    const worker = login.worker;
    if (!login.sent) {
      finishLogin(login, { status: 'cancelled' });
    } else if (!login.cancelling) {
      login.cancelling = true;
      clearTimeout(login.cancelTimer);
      login.cancelTimer = setTimeout(() => {
        if (activeLogin !== login) return;
        finishLogin(login, { status: 'cancelled' });
        stopWorker(worker, WORKER_CLOSED);
      }, 5000);
      login.cancelTimer.unref?.();
      void sendRequest(worker, 'login.cancel', { loginId }, 5000);
    }
    // Receipt of login.cancel is not completion of login.start. A user can
    // begin another flow immediately after Close; do not race the old owner.
    await login.released;
    return { status: 'ok' };
  };

  const openLoginUrl = async (profile, loginId) => {
    if (!activeLogin || activeLogin.loginId !== loginId || typeof loginId !== 'string') return { status: 'stale' };
    if (!await scopeMatches(profile, activeLogin) || !activeLogin || activeLogin.loginId !== loginId) return { status: 'stale' };
    const url = safeUrl(activeLogin.url);
    if (!url) return { status: 'unavailable' };
    try { await openExternal(url); return { status: 'ok' }; }
    catch { return { status: 'unavailable' }; }
  };

  const logout = async (profile, providerId, credentialId, action) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId) ||
        !Number.isSafeInteger(credentialId) || credentialId <= 0 ||
        (action !== 'disconnect' && action !== 'sign-out-local')) return { status: 'invalid' };
    if (activeLogin) return { status: 'busy' };
    if (disposed) return { status: 'unavailable', message: UNAVAILABLE };
    let worker;
    try { worker = await ensureWorker(profile); }
    catch { return { status: 'unavailable', message: UNAVAILABLE }; }
    if (activeLogin) return { status: 'busy' };
    if (disposed || worker.dead || current !== worker) return unavailable();
    const result = await sendRequest(worker, 'logout', { providerId, credentialId, action }, 60_000);
    releaseWhenIdle(worker);
    if (result?.status === 'ok') {
      if (!worker.dead) invalidateRoster();
      try { void Promise.resolve(onAuthChanged(profile, providerId)).catch(() => {}); }
      catch { /* ignore listener failure */ }
      const remainingSource = clean(result.remainingSource, 400);
      const signOutError = clean(result.signOutError, 1000);
      return { status: 'ok', ...(remainingSource ? { remainingSource } : {}), ...(signOutError ? { signOutError } : {}) };
    }
    if (result?.status === 'missing') return { status: 'missing' };
    if (result?.status === 'busy') return { status: 'busy' };
    if (result?.status === 'invalid') return { status: 'invalid' };
    if (result?.status === 'error') return { status: 'error', message: clean(result?.message, 400) || 'OMP could not remove this credential.' };
    return { status: 'unavailable', message: clean(result?.message, 400) || UNAVAILABLE };
  };

  const openLink = async (profile, providerId, kind) => {
    if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId) || (kind !== 'key' && kind !== 'manage'))
      return { status: 'unavailable' };
    const owner = epoch;
    let loaded;
    try { loaded = await loadProviders(profile); }
    catch { return { status: 'unavailable' }; }
    if (disposed || epoch !== owner || snapshot !== loaded) return { status: 'unavailable' };
    const provider = loaded.providers.find(item => item.id === providerId);
    if (!provider) return { status: 'unavailable' };
    const url = safeUrl(kind === 'key' ? provider.keyPageUrl : provider.manage?.url);
    if (!url) return { status: 'unavailable' };
    try { await openExternal(url); return { status: 'ok' }; }
    catch { return { status: 'unavailable' }; }
  };

  const reset = (reason, { preserveRoster = false } = {}) => {
    epoch++;
    discovery = null;
    // Never carry metadata across a cancelled/uncertain authentication write.
    if (!preserveRoster || activeLogin || current?.pending.size) invalidateRoster();
    const login = activeLogin;
    if (login) {
      login.timedOut = false;
      activeLogin = null;
      login.release();
      clearTimeout(login.timer);
      clearTimeout(login.cancelTimer);
      const message = cleanText(reason, 400);
      if (message) emitLogin(login, { type: 'error', message });
      const worker = login.worker;
      if (worker && !worker.dead) void sendRequest(worker, 'login.cancel', { loginId: login.loginId }, 5000);
    }
    stopWorker(current, WORKER_CLOSED);
    current = null;
  };

  const dispose = () => {
    disposed = true;
    epoch++;
    invalidateRoster();
    const login = activeLogin;
    activeLogin = null;
    if (login) {
      login.release();
      clearTimeout(login.timer);
      clearTimeout(login.cancelTimer);
    }
    const worker = current;
    current = null;
    if (worker) {
      markDead(worker, { message: WORKER_CLOSED });
      worker.killTimer = killChild(worker.child);
    }
  };

  return Object.freeze({
    list, startLogin, answerLogin, cancelLogin, openLoginUrl, logout, openLink,
    reset, dispose,
  });
}

module.exports = { createProvidersHost };
