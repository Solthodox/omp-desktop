import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const DEFAULT_HELPER_PATH =
  '/opt/codex-desktop/resources/plugins/openai-bundled/plugins/computer-use/bin/codex-computer-use-linux';
export const UNIFIED_HELPER_PATH =
  '/opt/codex-desktop/resources/plugins/openai-bundled/plugins/unified-computer-use/bin/codex-computer-use-linux';
export const DEFAULT_HELPER_PATHS = [DEFAULT_HELPER_PATH, UNIFIED_HELPER_PATH];
export const FLOCK_PATH = '/usr/bin/flock';
export const LOCK_BASENAME = 'omp-desktop-computer-use.lock';
export const SERVER_NAME = 'codex-computer-use-linux';
export const LEGACY_VERSION = '0.3.1-linux-alpha1';
export const PINNED_VERSION = '0.7.67';
export const UNIFIED_VERSION = '0.7.72';
export const SUPPORTED_VERSIONS = new Set([LEGACY_VERSION, PINNED_VERSION, UNIFIED_VERSION]);
export const PROTOCOL_VERSION = '2025-06-18';
export const MAX_REQUEST_BYTES = 64 * 1024;
export const MAX_REPLY_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_SIDE = 1920;
export const STARTUP_TIMEOUT_MS = 10_000;
export const ACTION_TIMEOUT_MS = 60_000;
export const BUSY_EXIT_CODE = 75;
export const TRUSTED_PATH = '/usr/bin:/bin';

export const ALLOWED_TOOLS = Object.freeze([
  'doctor',
  'list_apps',
  'list_windows',
  'focused_window',
  'get_app_state',
  'screenshot',
  'activate_window',
  'type_text',
  'press_key',
  'click',
  'scroll',
  'drag',
  'perform_action',
  'set_value',
  'move_window',
  'resize_window',
]);
const ALLOWED = new Set(ALLOWED_TOOLS);

const ENV_ALLOWLIST = Object.freeze([
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LANGUAGE',
  'DISPLAY',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'AT_SPI_BUS_ADDRESS',
  'NO_AT_BRIDGE',
  'GSETTINGS_BACKEND',
  'XDG_RUNTIME_DIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_SESSION_TYPE',
  'XDG_SESSION_DESKTOP',
  'XDG_CURRENT_DESKTOP',
  'DESKTOP_SESSION',
]);

export class BackendError extends Error {
  constructor(message, { code = 'error', uncertain = false } = {}) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
    this.uncertain = uncertain;
  }
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function sanitizeMessage(value, limit = 600) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(?:^|[\s"'(])(?:~?\/|\/(?:[A-Za-z0-9._-]+\/)+)[A-Za-z0-9._-]+/g, match => {
      const lead = /^[\s"'(]/.test(match) ? match[0] : '';
      return `${lead}[path]`;
    })
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

export function buildChildEnvironment(env = process.env) {
  const child = { PATH: TRUSTED_PATH };
  for (const key of ENV_ALLOWLIST) {
    const value = env?.[key];
    if (typeof value === 'string' && value.length > 0) child[key] = value;
  }
  return child;
}

export function resolveHelper(env = process.env, { uid = process.getuid?.() } = {}) {
  const hasOverride = Object.hasOwn(env || {}, 'OMP_COMPUTER_USE_LINUX_BIN');
  const override = hasOverride ? env.OMP_COMPUTER_USE_LINUX_BIN : undefined;
  const source = hasOverride ? 'override' : 'installed';
  const candidates = hasOverride ? [override] : DEFAULT_HELPER_PATHS;
  let firstFailure = null;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate)) {
      return {
        ok: false, source, path: typeof candidate === 'string' ? candidate : '',
        code: 'invalid-override',
        error: 'OMP_COMPUTER_USE_LINUX_BIN must be an absolute executable path.',
      };
    }
    if (candidate.split('/').includes('..')) {
      return { ok: false, source, path: candidate, code: 'invalid-override', error: 'The computer-use helper path must not contain "..".' };
    }
    const parentError = validateHelperAncestors(candidate, uid);
    if (parentError) {
      firstFailure = firstFailure || { ok: false, source, path: candidate, code: 'parent', error: parentError };
      continue;
    }
    let stat;
    try { stat = fs.lstatSync(candidate); }
    catch (error) {
      if (!hasOverride && error?.code === 'ENOENT') continue;
      return {
        ok: false, source, path: candidate, code: 'missing',
        error: error?.code === 'ENOENT'
          ? `Linux computer-use helper not found at ${candidate}. Enable Computer Use in Codex Desktop (installed helper path), or build the pinned codex-desktop-linux computer-use-linux helper from commit 2af0cb7995a80304814c9cfade6e48540ae9271a and set OMP_COMPUTER_USE_LINUX_BIN to its absolute path.`
          : `Linux computer-use helper could not be inspected at ${candidate}.`,
      };
    }
    let failure = null;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      failure = { ok: false, source, path: candidate, code: 'not-file', error: 'The Linux computer-use helper must be a regular file, not a symlink or directory.' };
    } else if (stat.uid !== 0 && stat.uid !== uid) {
      failure = { ok: false, source, path: candidate, code: 'owner', error: 'The Linux computer-use helper must be owned by root or the current user.' };
    } else if ((stat.mode & 0o022) !== 0) {
      failure = { ok: false, source, path: candidate, code: 'writable', error: 'The Linux computer-use helper must not be group- or world-writable.' };
    } else if ((stat.mode & 0o6000) !== 0) {
      failure = { ok: false, source, path: candidate, code: 'setid', error: 'The Linux computer-use helper must not have set-user-ID or set-group-ID bits.' };
    } else {
      try { fs.accessSync(candidate, fs.constants.X_OK); }
      catch { failure = { ok: false, source, path: candidate, code: 'not-executable', error: 'The Linux computer-use helper is not executable.' }; }
    }
    if (failure) {
      if (!firstFailure) firstFailure = failure;
      continue;
    }
    return { ok: true, source, path: candidate, uid: stat.uid };
  }
  if (firstFailure) return firstFailure;
  return {
    ok: false, source: 'installed', path: DEFAULT_HELPER_PATH, code: 'missing',
    error: 'Linux computer-use helper not found. Enable Computer Use in Codex Desktop or set OMP_COMPUTER_USE_LINUX_BIN to an absolute trusted helper path.',
  };
}

function validateHelperAncestors(candidate, uid) {
  const parts = candidate.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    let stat;
    try { stat = fs.lstatSync(current); }
    catch { return `The computer-use helper parent directory ${current} could not be inspected.`; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return `The computer-use helper parent ${current} must be a real directory, not a symlink.`;
    }
    if (stat.uid !== 0 && stat.uid !== uid) {
      return `The computer-use helper parent ${current} must be owned by root or the current user.`;
    }
    const writable = (stat.mode & 0o022) !== 0;
    const stickyRoot = stat.uid === 0 && (stat.mode & 0o1000) !== 0;
    if (writable && !stickyRoot) {
      return `The computer-use helper parent ${current} must not be group- or world-writable.`;
    }
  }
  return null;
}

export function resolveLock(env = process.env, { uid = process.getuid?.() } = {}) {
  const runtime = env?.XDG_RUNTIME_DIR;
  if (typeof runtime !== 'string' || !runtime || !path.isAbsolute(runtime)) {
    return { ok: false, code: 'runtime', error: 'XDG_RUNTIME_DIR must be an absolute, user-owned runtime directory.' };
  }
  if (runtime.split('/').includes('..')) {
    return { ok: false, code: 'runtime', error: 'XDG_RUNTIME_DIR must not contain "..".' };
  }
  let dir;
  try { dir = fs.lstatSync(runtime); }
  catch { return { ok: false, code: 'runtime', error: 'XDG_RUNTIME_DIR is unavailable.' }; }
  if (dir.isSymbolicLink() || !dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) {
    return { ok: false, code: 'runtime', error: 'XDG_RUNTIME_DIR must be a private directory (0700) owned by the current user.' };
  }
  const lock = path.join(runtime, LOCK_BASENAME);
  try {
    const stat = fs.lstatSync(lock);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      return { ok: false, code: 'lock', error: 'The computer-use lock file must be a private regular file owned by the current user.' };
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') return { ok: false, code: 'lock', error: 'The computer-use lock file could not be inspected.' };
  }
  let fd;
  try {
    fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== uid || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600) {
      return { ok: false, code: 'lock', error: 'The computer-use lock file is unsafe.' };
    }
  } catch {
    return { ok: false, code: 'lock', error: 'The computer-use lock file could not be created safely.' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }
  return { ok: true, path: lock, runtime };
}

function toolFields(schema) {
  const props = schema?.inputSchema?.properties;
  return isPlainObject(props) ? Object.keys(props) : [];
}

function requiredFields(schema) {
  const required = schema?.inputSchema?.required;
  return Array.isArray(required) ? required.filter(item => typeof item === 'string') : [];
}

function checkPrimitive(value, schema, key) {
  if (value === null || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    return `${key} has an unsupported value.`;
  }
  if (typeof value === 'string') {
    if (value.length > 16_384) return `${key} is too long.`;
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
      return `${key} must be a finite safe number.`;
    }
    return null;
  }
  if (typeof value === 'boolean') return null;
  return `${key} must be a scalar value.`;
}

export function validateMcpArguments(action, args, schema) {
  if (!isPlainObject(args)) return 'Arguments must be an object.';
  const fields = toolFields(schema);
  if (!fields.length) return Object.keys(args).length ? `The ${action} helper does not accept arguments.` : null;
  const allowed = new Set(fields);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return `Unsupported ${action} field: ${key}.`;
    const problem = checkPrimitive(args[key], schema, key);
    if (problem) return problem;
  }
  for (const key of requiredFields(schema)) {
    if (!Object.hasOwn(args, key)) return `Missing required ${action} field: ${key}.`;
  }
  return null;
}

export function parsePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 33) return null;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(signature)) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) return null;
  return { width, height };
}

function decodeImageBlock(block) {
  if (!isPlainObject(block) || block.type !== 'image') return { error: 'Invalid image content block.' };
  const mime = typeof block.mimeType === 'string' ? block.mimeType : typeof block.mime_type === 'string' ? block.mime_type : '';
  if (mime.toLowerCase() !== 'image/png') return { error: 'Only PNG screenshots are accepted from the helper.' };
  let data = typeof block.data === 'string' ? block.data : '';
  const prefix = /^data:image\/png;base64,/i;
  if (prefix.test(data)) data = data.replace(prefix, '');
  if (!data || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0) return { error: 'The helper returned malformed image data.' };
  let buffer;
  try { buffer = Buffer.from(data, 'base64'); }
  catch { return { error: 'The helper returned malformed image data.' }; }
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) return { error: 'The helper screenshot exceeds the 2 MiB limit.' };
  const png = parsePng(buffer);
  if (!png) return { error: 'The helper returned an invalid PNG screenshot.' };
  if (png.width > MAX_IMAGE_SIDE || png.height > MAX_IMAGE_SIDE) return { error: 'The helper screenshot exceeds 1920 pixels on a side.' };
  return { image: { data: buffer.toString('base64'), mimeType: 'image/png', width: png.width, height: png.height, bytes: buffer.length } };
}

function safeServerVersion(version) {
  return typeof version === 'string' ? version : '';
}

function capabilitySummary(session) {
  const tools = [...session.tools.keys()];
  const props = name => new Set(session.fields.get(name) || []);
  const has = (name, field) => session.tools.has(name) && props(name).has(field);
  return {
    serverName: session.serverName,
    version: session.serverVersion,
    legacy: session.serverVersion === LEGACY_VERSION,
    tools,
    fields: Object.fromEntries([...session.fields.entries()].map(([name, list]) => [name, [...list]])),
    supports: {
      snapshotId: ['click', 'scroll', 'perform_action', 'set_value'].every(name => has(name, 'snapshot_id')),
      relativeClick: has('click', 'relative'),
      relativeScroll: has('scroll', 'relative'),
      targetedDrag: has('drag', 'window_id'),
      pngScreenshot: has('screenshot', 'format'),
      screenshot: session.tools.has('screenshot'),
      getAppState: session.tools.has('get_app_state'),
    },
  };
}

class McpSession {
  constructor({ helper, lock, env, signal, timeoutMs = STARTUP_TIMEOUT_MS, actionTimeoutMs = ACTION_TIMEOUT_MS }) {
    this.helper = helper;
    this.lock = lock;
    this.childEnv = buildChildEnvironment(env);
    this.startupTimeoutMs = timeoutMs;
    this.actionTimeoutMs = actionTimeoutMs;
    this.signal = signal;
    this.child = null;
    this.exited = null;
    this.exitInfo = null;
    this.closed = false;
    this.failed = null;
    this.buffer = '';
    this.nextId = 0;
    this.pending = null;
    this.tools = new Map();
    this.fields = new Map();
    this.serverName = '';
    this.serverVersion = '';
    this.protocolVersion = '';
    this.stdoutEnded = false;
    this.dispatchOccurred = false;
    this.killTimer = null;
  }

  start() {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.signal) this.signal.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve();
      };
      const onAbort = () => {
        this.#terminate(new BackendError('The computer-use helper request was interrupted.', { code: 'cancelled', uncertain: false }));
      };
      const timer = setTimeout(() => {
        this.#terminate(new BackendError('The computer-use helper did not start in time.', { code: 'timeout' }));
      }, this.startupTimeoutMs);
      timer.unref?.();
      if (this.signal?.aborted) return finish(new BackendError('The computer-use helper request was cancelled.', { code: 'cancelled' }));
      this.signal?.addEventListener('abort', onAbort, { once: true });
      let child;
      try {
        child = spawn(FLOCK_PATH, ['-n', '-E', String(BUSY_EXIT_CODE), '-F', this.lock.path, this.helper.path, 'mcp'], {
          cwd: '/', env: this.childEnv, shell: false, windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'], detached: true,
        });
      } catch {
        return finish(new BackendError('The Linux computer-use helper could not be started.', { code: 'unavailable' }));
      }
      this.child = child;
      this.exited = new Promise(done => {
        const doneOnce = info => {
          if (this.exitInfo) return;
          this.exitInfo = info;
          done(info);
        };
        child.once('close', (code, sig) => doneOnce({ code, signal: sig }));
        child.once('error', () => doneOnce({ code: null, signal: null, error: true }));
      });
      child.stdin.on('error', () => { /* terminal failure is handled by close/exit */ });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => this.#onData(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => { /* tolerate progress logs; never returned or stored */ });
      child.stderr.resume?.();
      child.once('error', () => {
        this.#fail(new BackendError('The Linux computer-use helper could not be started.', { code: 'unavailable' }));
      });
      child.once('close', code => {
        const busy = code === BUSY_EXIT_CODE && !this.dispatchOccurred;
        const error = this.failed || new BackendError(
          busy ? 'Another OMP Linux Computer Use session is already active.'
            : this.dispatchOccurred ? 'The computer-use helper stopped during the action; its outcome is unknown.'
              : 'The Linux computer-use helper closed before it was ready.',
          { code: busy ? 'busy' : this.dispatchOccurred ? 'interrupted' : 'closed', uncertain: this.dispatchOccurred });
        this.#fail(error, false);
      });
      this.#handshake().then(() => finish(), error => {
        this.#terminate(error);
        finish(error);
      });
    });
  }

  #onData(chunk) {
    if (this.closed) return;
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer, 'utf8') > MAX_REPLY_BYTES && !this.buffer.includes('\n')) {
      this.#protocolFail('The computer-use helper returned an oversized reply.');
      return;
    }
    let newline;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(line, 'utf8') > MAX_REPLY_BYTES) {
        this.#protocolFail('The computer-use helper returned an oversized reply.');
        return;
      }
      if (!line.trim()) continue;
      let frame;
      try { frame = JSON.parse(line); }
      catch { this.#protocolFail('The computer-use helper returned malformed JSON.'); return; }
      if (!isPlainObject(frame)) { this.#protocolFail('The computer-use helper returned an invalid message.'); return; }
      if (frame.jsonrpc !== '2.0') {
        this.#protocolFail('The computer-use helper returned an invalid protocol version.');
        return;
      }
      if (frame.method !== undefined) {
        if (typeof frame.method !== 'string') { this.#protocolFail('The computer-use helper returned an invalid notification.'); return; }
        if (frame.id !== undefined) {
          this.#protocolFail('The computer-use helper requested an unsupported method.');
          return;
        }
        continue; // Ignore notifications, including progress/log messages.
      }
      if (!this.pending || frame.id !== this.pending.id) {
        this.#protocolFail('The computer-use helper returned an unexpected response.');
        return;
      }
      const hasResult = Object.hasOwn(frame, 'result');
      const hasError = Object.hasOwn(frame, 'error');
      if (hasResult === hasError) {
        this.#protocolFail('The computer-use helper returned an invalid response.');
        return;
      }
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      this.signal?.removeEventListener('abort', pending.onAbort);
      pending.resolve(frame);
    }
  }

  #protocolFail(message) {
    this.#terminate(new BackendError(message, { code: 'protocol', uncertain: this.dispatchOccurred }));
  }

  #fail(error, terminate = true) {
    if (!this.failed) this.failed = error;
    this.closed = true;
    this.buffer = '';
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      this.signal?.removeEventListener('abort', pending.onAbort);
      pending.reject(error);
    }
    if (terminate) this.#terminate(error);
  }

  #terminate(error) {
    if (this.failed) { if (!this.closed) this.#fail(error, false); }
    else this.failed = error;
    this.closed = true;
    this.buffer = '';
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      this.signal?.removeEventListener('abort', pending.onAbort);
      pending.reject(error);
    }
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try { child.stdin?.end?.(); } catch { /* ignore */ }
    this.#signalGroup('SIGTERM');
    if (!this.killTimer) {
      this.killTimer = setTimeout(() => { this.killTimer = null; this.#signalGroup('SIGKILL'); }, 1200);
      this.killTimer.unref?.();
    }
  }

  #signalGroup(signal) {
    const child = this.child;
    if (!child?.pid) return;
    try { process.kill(-child.pid, signal); }
    catch {
      try { child.kill(signal); } catch { /* ignore */ }
    }
  }

  #writeLine(line, { notify = false } = {}) {
    if (!this.child?.stdin || this.closed) throw new BackendError('The computer-use helper is not running.', { code: 'closed' });
    const payload = Buffer.from(line + '\n', 'utf8');
    if (payload.length > MAX_REQUEST_BYTES) throw new BackendError('The computer-use request exceeds 64 KiB.', { code: 'too-large' });
    try {
      this.child.stdin.write(payload);
    } catch {
      this.#fail(new BackendError('The computer-use helper closed its input.', { code: 'closed', uncertain: this.dispatchOccurred }));
      throw this.failed;
    }
    return payload.length;
  }

  #request(method, params, { timeoutMs = ACTION_TIMEOUT_MS, dispatch = false } = {}) {
    if (this.failed) return Promise.reject(this.failed);
    if (this.closed) return Promise.reject(new BackendError('The computer-use helper is not available.', { code: 'closed' }));
    if (this.pending) return Promise.reject(new BackendError('Another computer-use request is already in progress.', { code: 'busy' }));
    if (this.signal?.aborted) return Promise.reject(new BackendError('The computer-use request was cancelled.', { code: 'cancelled' }));
    const id = ++this.nextId;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    let resolvePending, rejectPending;
    const promise = new Promise((resolve, reject) => { resolvePending = resolve; rejectPending = reject; });
    const pending = { id, resolve: resolvePending, reject: rejectPending, timer: null, onAbort: null };
    pending.timer = setTimeout(() => {
      if (this.pending !== pending) return;
      this.#terminate(new BackendError(
        dispatch ? 'The computer-use action timed out after dispatch; its outcome is unknown.' : 'The computer-use helper did not respond in time.',
        { code: 'timeout', uncertain: dispatch || this.dispatchOccurred }));
    }, timeoutMs);
    pending.timer.unref?.();
    pending.onAbort = () => {
      if (this.pending !== pending) return;
      this.#terminate(new BackendError(
        dispatch ? 'The computer-use action was interrupted after dispatch; its outcome is unknown.' : 'The computer-use request was cancelled.',
        { code: 'cancelled', uncertain: dispatch || this.dispatchOccurred }));
    };
    this.signal?.addEventListener('abort', pending.onAbort, { once: true });
    this.pending = pending;
    try {
      if (dispatch) this.dispatchOccurred = true;
      this.#writeLine(line);
    } catch (error) {
      if (this.pending === pending) {
        this.pending = null;
        clearTimeout(pending.timer);
        this.signal?.removeEventListener('abort', pending.onAbort);
      }
      return Promise.reject(error);
    }
    return promise;
  }

  #notify(method, params) {
    this.#writeLine(JSON.stringify({ jsonrpc: '2.0', method, params }), { notify: true });
  }

  async #handshake() {
    const remaining = () => Math.max(200, this.startupTimeoutMs - (Date.now() - this.startedAt));
    this.startedAt = Date.now();
    const initFrame = await this.#request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'omp-desktop-computer-use-linux', version: '0.1.0' },
    }, { timeoutMs: remaining() });
    if (initFrame.error) throw new BackendError('The computer-use helper rejected initialization.', { code: 'handshake' });
    const init = initFrame.result;
    if (!isPlainObject(init) || !isPlainObject(init.serverInfo)) {
      throw new BackendError('The computer-use helper returned an invalid initialization response.', { code: 'handshake' });
    }
    const serverName = init.serverInfo.name;
    const serverVersion = safeServerVersion(init.serverInfo.version);
    if (serverName !== SERVER_NAME) {
      throw new BackendError('The computer-use binary did not identify as codex-computer-use-linux.', { code: 'handshake' });
    }
    if (!SUPPORTED_VERSIONS.has(serverVersion)) {
      throw new BackendError(`Unsupported computer-use helper version ${serverVersion || 'unknown'}; expected ${[...SUPPORTED_VERSIONS].join(', ')}.`, { code: 'unsupported-version' });
    }
    if (init.protocolVersion !== PROTOCOL_VERSION) {
      throw new BackendError('The computer-use helper did not negotiate the supported MCP protocol version.', { code: 'handshake' });
    }
    this.serverName = serverName;
    this.serverVersion = serverVersion;
    this.protocolVersion = init.protocolVersion;
    this.#notify('notifications/initialized', {});
    const listFrame = await this.#request('tools/list', {}, { timeoutMs: remaining() });
    if (listFrame.error || !isPlainObject(listFrame.result) || !Array.isArray(listFrame.result.tools)) {
      throw new BackendError('The computer-use helper did not return a tool list.', { code: 'handshake' });
    }
    for (const tool of listFrame.result.tools.slice(0, 128)) {
      if (!isPlainObject(tool) || typeof tool.name !== 'string' || !ALLOWED.has(tool.name)) continue;
      if (!isPlainObject(tool.inputSchema)) continue;
      this.tools.set(tool.name, tool);
      this.fields.set(tool.name, toolFields(tool));
    }
    if (!this.tools.has('doctor')) {
      throw new BackendError('The computer-use helper does not offer the required doctor tool.', { code: 'handshake' });
    }
    for (const required of ['list_windows', 'focused_window', 'get_app_state']) {
      // Missing tool is recorded as a limitation at call time; never fabricated.
      if (!this.tools.has(required)) this.fields.set(required, []);
    }
  }

  summary() {
    return capabilitySummary(this);
  }

  async call(action, args, { signal, timeoutMs = this.actionTimeoutMs } = {}) {
    if (!ALLOWED.has(action)) throw new BackendError('Unsupported computer-use action.', { code: 'unsupported' });
    if (this.failed) throw this.failed;
    const tool = this.tools.get(action);
    if (!tool) throw new BackendError(`The installed helper does not offer ${action}.`, { code: 'unsupported' });
    const invalid = validateMcpArguments(action, args, tool);
    if (invalid) throw new BackendError(invalid, { code: 'invalid' });
    if (signal?.aborted) throw new BackendError('The computer-use request was cancelled.', { code: 'cancelled' });
    const previousSignal = this.signal;
    if (signal) this.signal = signal;
    try {
      const frame = await this.#request('tools/call', { name: action, arguments: args }, { dispatch: action !== 'doctor' && action !== 'list_apps' && action !== 'list_windows' && action !== 'focused_window' && action !== 'get_app_state' && action !== 'screenshot', timeoutMs });
      if (frame.error) {
        const message = isPlainObject(frame.error) && typeof frame.error.message === 'string' ? frame.error.message : 'Computer use request failed.';
        throw new BackendError(sanitizeMessage(message), { code: 'mcp-error' });
      }
      const parsed = parseToolResult(action, frame.result);
      return { ...parsed, capabilities: this.summary(), helper: { path: this.helper.path, source: this.helper.source } };
    } finally {
      this.signal = previousSignal;
    }
  }

  async close() {
    if (!this.child) return;
    this.closed = true;
    if (this.killTimer) { clearTimeout(this.killTimer); this.killTimer = null; }
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      clearTimeout(pending.timer);
      pending.reject(new BackendError('The computer-use helper was closed.', { code: 'closed' }));
    }
    try { this.child.stdin?.end?.(); } catch { /* ignore */ }
    this.#signalGroup('SIGTERM');
    const term = new Promise(resolve => {
      const timer = setTimeout(resolve, 1200);
      timer.unref?.();
      this.exited?.then(() => { clearTimeout(timer); resolve(); });
    });
    await term;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      this.#signalGroup('SIGKILL');
      await Promise.race([this.exited, new Promise(resolve => { const t = setTimeout(resolve, 1000); t.unref?.(); })]);
    }
    try { this.child.stdout?.destroy?.(); } catch { /* ignore */ }
    try { this.child.stderr?.destroy?.(); } catch { /* ignore */ }
  }
}

function parseToolResult(action, result) {
  if (!isPlainObject(result)) throw new BackendError('The computer-use helper returned an invalid result.', { code: 'protocol' });
  const isError = result.isError === true;
  const structured = isPlainObject(result.structuredContent) ? result.structuredContent : null;
  let value = structured;
  let image = null;
  let errorText = '';
  const content = Array.isArray(result.content) ? result.content : [];
  if (content.length > 64) throw new BackendError('The computer-use helper returned too many content blocks.', { code: 'protocol' });
  let totalText = 0;
  for (const block of content) {
    if (!isPlainObject(block)) continue;
    if (block.type === 'image') {
      if (action === 'screenshot') {
        if (image) throw new BackendError('The computer-use helper returned more than one screenshot image.', { code: 'protocol' });
        const decoded = decodeImageBlock(block);
        if (decoded.error) throw new BackendError(decoded.error, { code: 'protocol' });
        image = decoded.image;
      }
      continue;
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      totalText += block.text.length;
      if (totalText > MAX_REPLY_BYTES) throw new BackendError('The computer-use helper returned an oversized text result.', { code: 'protocol' });
      if (!errorText) errorText = block.text;
      if (!value) {
        try {
          const parsed = JSON.parse(block.text);
          if (isPlainObject(parsed)) value = parsed;
        } catch { /* text error or caption */ }
      }
    }
  }
  if (!value && typeof result.text === 'string' && result.text) errorText = result.text;
  if (!value && !isError) throw new BackendError('The computer-use helper returned an empty result.', { code: 'protocol' });
  if (action === 'screenshot' && !isError && !image) {
    throw new BackendError('The computer-use helper returned no screenshot image.', { code: 'protocol' });
  }
  const okValue = value && value.ok === false ? false : true;
  const ok = !isError && okValue;
  let error = null;
  if (!ok) {
    const message = value && typeof value.message === 'string' ? value.message
      : value && typeof value.error === 'string' ? value.error : errorText;
    error = sanitizeMessage(message) || 'Computer use request was refused by the helper.';
  }
  const partial = Boolean(value && (value.error || value.accessibility_error || value.screenshot_error || value.window_error));
  return { ok, value, image, error, partial };
}

export function summarizeReadiness(value, capabilities) {
  const readiness = isPlainObject(value?.readiness) ? value.readiness : {};
  const tri = (flag, readyText, unavailableText, unknownText) => {
    if (flag === true) return { state: 'ready', message: readyText };
    if (flag === false) return { state: 'unavailable', message: unavailableText };
    return { state: 'unknown', message: unknownText };
  };
  const accessibility = tri(readiness.can_build_accessibility_tree,
    'Accessibility tree is available.', 'Accessibility (AT-SPI) is unavailable. Enable toolkit accessibility in the desktop session.', 'Accessibility readiness was not reported.');
  let windowTargeting;
  if (typeof readiness.can_query_windows === 'boolean' && typeof readiness.can_focus_windows === 'boolean') {
    if (readiness.can_query_windows && readiness.can_focus_windows) {
      windowTargeting = { state: 'ready', message: 'Window listing and focus are available.' };
    } else if (!readiness.can_query_windows) {
      windowTargeting = { state: 'unavailable', message: 'Window listing is unavailable. Check compositor support or permissions.' };
    } else {
      windowTargeting = { state: 'unavailable', message: 'Window focus is unavailable. Check compositor support or permissions.' };
    }
  } else windowTargeting = { state: 'unknown', message: 'Window targeting readiness was not reported.' };
  const status = typeof readiness.screenshot_capture_status === 'string' ? readiness.screenshot_capture_status : '';
  let screenshot;
  if (capabilities && !capabilities.supports?.screenshot) {
    screenshot = { state: 'unavailable', message: 'This helper does not offer the screenshot tool.' };
  } else if (readiness.can_capture_screenshots === true || status === 'verified') {
    screenshot = { state: 'ready', message: 'Screenshot capture is available.' };
  } else if (status === 'unavailable' || status === 'failed') {
    screenshot = { state: 'unavailable', message: 'No usable screenshot route was detected. Check screen-capture permissions, portal or compositor support.' };
  } else if (status === 'unverified' || (readiness.can_capture_screenshots === false && typeof readiness.screenshot_capture_status === 'string')) {
    screenshot = { state: 'unknown', message: 'Screenshot routes were detected but capture is unverified until requested.' };
  } else {
    screenshot = { state: 'unknown', message: 'Screenshot readiness was not reported.' };
  }
  const input = tri(readiness.can_send_development_input,
    'Keyboard and pointer input route is available.', 'No keyboard or pointer input route was detected. Check X11/portal permissions or a supported input backend.', 'Input readiness was not reported.');
  return { accessibility, windowTargeting, screenshot, input };
}

export function summarizeDoctorReport(value, helper, capabilities) {
  const readiness = summarizeReadiness(value, capabilities);
  const limitations = [];
  if (capabilities?.legacy) {
    limitations.push('Installed helper 0.3.1-linux-alpha1 is the older baseline: snapshot-bound accessibility targets, native X11 crop guarantees and targeted drag are not available.');
  }
  if (capabilities && !capabilities.supports?.snapshotId) {
    limitations.push('Accessibility references are bound to the latest observation only because this helper does not support snapshot_id.');
  }
  if (capabilities && !capabilities.supports?.targetedDrag) {
    limitations.push('Drag is whole-desktop only on this helper and requires a fresh desktop screenshot and verified foreground.');
  }
  for (const [key, item] of Object.entries(readiness)) {
    if (item.state !== 'ready') limitations.push(item.message);
  }
  const os = typeof value?.platform?.os === 'string' ? sanitizeMessage(value.platform.os, 40) : '';
  const arch = typeof value?.platform?.arch === 'string' ? sanitizeMessage(value.platform.arch, 40) : '';
  const sessionType = typeof value?.platform?.xdg_session_type === 'string' ? sanitizeMessage(value.platform.xdg_session_type, 40) : '';
  const desktop = typeof value?.platform?.xdg_current_desktop === 'string' ? sanitizeMessage(value.platform.xdg_current_desktop, 40) : '';
  return {
    helper: { path: helper.path, source: helper.source },
    server: { name: capabilities.serverName, version: capabilities.version },
    capabilities: {
      tools: capabilities.tools.slice(0, 32),
      supports: capabilities.supports,
    },
    platform: { ...(os && { os }), ...(arch && { arch }), ...(sessionType && { sessionType }), ...(desktop && { desktop }) },
    readiness,
    limitations: [...new Set(limitations)].slice(0, 12),
  };
}

async function spawnSession({ env, signal, timeoutMs = STARTUP_TIMEOUT_MS, actionTimeoutMs = ACTION_TIMEOUT_MS }) {
  const helper = resolveHelper(env);
  if (!helper.ok) throw new BackendError(helper.error, { code: helper.code || 'unavailable' });
  const lock = resolveLock(env);
  if (!lock.ok) throw new BackendError(lock.error, { code: lock.code || 'runtime' });
  try { fs.accessSync(FLOCK_PATH, fs.constants.X_OK); }
  catch { throw new BackendError('The system flock executable is unavailable.', { code: 'runtime' }); }
  const session = new McpSession({ helper, lock, env, signal, timeoutMs, actionTimeoutMs });
  try { await session.start(); }
  catch (error) {
    await session.close().catch(() => {});
    throw error;
  }
  return { session, helper };
}

export async function probeBackend({ env = process.env, signal, startupTimeoutMs = STARTUP_TIMEOUT_MS, actionTimeoutMs = ACTION_TIMEOUT_MS } = {}) {
  let helperInfo = resolveHelper(env);
  const base = {
    status: 'unavailable', helper: helperInfo.ok ? { path: helperInfo.path, source: helperInfo.source } : { path: helperInfo.path || '', source: helperInfo.source || 'installed' },
    server: null, capabilities: null, platform: null,
    readiness: {
      accessibility: { state: 'unknown', message: 'Helper not checked.' },
      windowTargeting: { state: 'unknown', message: 'Helper not checked.' },
      screenshot: { state: 'unknown', message: 'Helper not checked.' },
      input: { state: 'unknown', message: 'Helper not checked.' },
    },
    limitations: [],
    diagnostic: null,
  };
  if (!helperInfo.ok) return { ...base, diagnostic: helperInfo.error };
  if (!resolveLock(env).ok) return { ...base, diagnostic: resolveLock(env).error };
  let session;
  try {
    const spawned = await spawnSession({ env, signal, timeoutMs: startupTimeoutMs, actionTimeoutMs });
    session = spawned.session;
    const callResult = await session.call('doctor', {}, { timeoutMs: actionTimeoutMs, signal });
    const capabilities = callResult.capabilities;
    if (!callResult.ok || !isPlainObject(callResult.value)) {
      return { ...base, server: { name: capabilities.serverName, version: capabilities.version }, capabilities: { tools: capabilities.tools, supports: capabilities.supports },
        diagnostic: callResult.error || 'The computer-use helper doctor check failed.' };
    }
    const report = summarizeDoctorReport(callResult.value, spawned.helper, capabilities);
    return { status: 'ready', ...report, diagnostic: null };
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : 'error';
    const status = code === 'busy' ? 'busy' : 'unavailable';
    const diagnostic = code === 'busy'
      ? 'Another OMP Linux Computer Use session currently holds the helper lock.'
      : sanitizeMessage(error?.message) || 'The Linux computer-use helper could not be verified.';
    const capabilities = session ? session.summary() : null;
    return {
      ...base, status, diagnostic,
      ...(capabilities && { server: { name: capabilities.serverName, version: capabilities.version },
        capabilities: { tools: capabilities.tools, supports: capabilities.supports } }),
    };
  } finally {
    if (session) await session.close().catch(() => {});
  }
}

export function createBackend({ env = process.env, startupTimeoutMs = STARTUP_TIMEOUT_MS, actionTimeoutMs = ACTION_TIMEOUT_MS } = {}) {
  let session;
  let starting;
  let closed = false;
  const lifetime = new AbortController();
  const linkedSignal = signal => {
    if (!signal || signal === lifetime.signal) return lifetime.signal;
    const controller = new AbortController();
    const abort = () => { try { controller.abort(signal.reason || lifetime.signal.reason); } catch { /* ignore */ } };
    if (signal.aborted || lifetime.signal.aborted) abort();
    else {
      signal.addEventListener('abort', abort, { once: true });
      lifetime.signal.addEventListener('abort', abort, { once: true });
    }
    return controller.signal;
  };
  const ready = session => {
    if (!session || session.closed || session.failed) return false;
    return true;
  };
  const start = async signal => {
    if (closed) throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
    if (signal?.aborted) throw new BackendError('The computer-use request was cancelled.', { code: 'cancelled' });
    if (session && ready(session)) return session;
    if (!starting) {
      const startSignal = linkedSignal(signal);
      starting = spawnSession({ env, signal: startSignal, timeoutMs: startupTimeoutMs, actionTimeoutMs }).then(({ session: created }) => {
        if (closed) {
          void created.close().catch(() => {});
          throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
        }
        session = created;
        return created;
      }).finally(() => { starting = undefined; });
    }
    return starting;
  };
  return {
    get capabilities() { return ready(session) ? session.summary() : null; },
    async ensureReady(signal) {
      if (closed) throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
      const current = await start(signal);
      if (closed) throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
      return current.summary();
    },
    async call(action, args, signal) {
      if (closed) throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
      if (!ALLOWED.has(action)) throw new BackendError('Unsupported computer-use action.', { code: 'unsupported' });
      const current = await start(signal);
      if (closed) throw new BackendError('The computer-use helper is closed.', { code: 'closed' });
      return current.call(action, args, { signal });
    },
    async close() {
      closed = true;
      try { lifetime.abort(new Error('closed')); } catch { /* ignore */ }
      const current = session;
      session = undefined;
      if (current) await current.close().catch(() => {});
      if (starting) await starting.catch(() => {});
    },
  };
}
