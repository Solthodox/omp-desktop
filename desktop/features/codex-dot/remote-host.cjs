'use strict';

const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { stripVTControlCharacters } = require('node:util');
const { readCodexAuth } = require('../settings/codex-auth.cjs');

const PRODUCTION_API_BASE = 'https://chatgpt.com/backend-api';
const PRODUCTION_REGISTRY_BASE = 'https://codex-cloud-environments.chatgpt.com/api';
const BUNDLED_CODEX_FALLBACK = '/opt/codex-desktop/resources/codex';
const INSTALLATION_ID_FILENAME = 'codex-dot-executor-installation-id';

const CLI_PROBE_TIMEOUT_MS = 6000;
const HTTP_TIMEOUT_MS = 15000;
const RENDEZVOUS_TIMEOUT_MS = 15000;
const MAX_LINE_BYTES = 16384;
const MAX_RESTART_FAILURES = 5;
const READY_RESET_MS = 60000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RENDEZVOUS_TARGET = 'codex_exec_server::remote';
const RENDEZVOUS_OUTCOMES = new Set(['ok', 'disconnected', 'error']);

function isLoopbackUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (url.username || url.password || url.hash) return false;
  const host = url.hostname.toLowerCase();
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1';
}

// Never send a real ChatGPT bearer token to an arbitrary remote host. Only the
// fixed production endpoint or a loopback test endpoint is permitted.
function resolveApiBase(env = process.env) {
  const override = (
    (typeof env?.OMP_DESKTOP_CODEX_DOT_API_BASE_URL === 'string' && env.OMP_DESKTOP_CODEX_DOT_API_BASE_URL.trim()) ||
    (typeof env?.CODEX_API_BASE_URL === 'string' && env.CODEX_API_BASE_URL.trim()) ||
    ''
  ).replace(/\/+$/, '');
  if (!override || override === PRODUCTION_API_BASE) return PRODUCTION_API_BASE;
  if (isLoopbackUrl(override)) return override;
  throw new Error('Blocked non-loopback API base URL override.');
}

function resolveRegistryBase(env = process.env) {
  const override = (
    typeof env?.OMP_DESKTOP_CODEX_DOT_REGISTRY_URL === 'string'
      ? env.OMP_DESKTOP_CODEX_DOT_REGISTRY_URL.trim()
      : ''
  ).replace(/\/+$/, '');
  if (!override || override === PRODUCTION_REGISTRY_BASE) return PRODUCTION_REGISTRY_BASE;
  if (isLoopbackUrl(override)) return override;
  throw new Error('Blocked non-loopback registry URL override.');
}

function buildAuthHeaders(auth, { json = false, noCache = false } = {}) {
  const headers = {
    Authorization: `Bearer ${auth.accessToken}`,
    'ChatGPT-Account-Id': auth.accountId,
    originator: 'codex_desktop',
    'User-Agent': 'Codex Desktop/26.1215.41732 (Linux; x64)',
    'Accept-Language': 'en-US',
  };
  if (auth.isFedramp) headers['X-OpenAI-Fedramp'] = 'true';
  if (json) headers['Content-Type'] = 'application/json';
  if (noCache) headers['Cache-Control'] = 'no-cache';
  return headers;
}

async function isExecutableFile(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) return false;
    await fs.access(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findCodexExecutable({ env = process.env, fallbackPath = BUNDLED_CODEX_FALLBACK } = {}) {
  const override = typeof env?.OMP_DESKTOP_CODEX_CLI === 'string' ? env.OMP_DESKTOP_CODEX_CLI.trim() : '';
  if (override) {
    return (await isExecutableFile(override)) ? { path: override, source: 'override' } : null;
  }
  const pathEnv = typeof env?.PATH === 'string' ? env.PATH : '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'codex');
    if (await isExecutableFile(candidate)) return { path: candidate, source: 'path' };
  }
  if (fallbackPath && await isExecutableFile(fallbackPath)) {
    return { path: fallbackPath, source: 'codex-desktop' };
  }
  return null;
}

function runCommand(command, args, { env = process.env, timeoutMs = CLI_PROBE_TIMEOUT_MS } = {}) {
  return new Promise(resolve => {
    execFile(command, args, {
      env,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: typeof error?.code === 'number' ? error.code : (error ? 1 : 0),
        timedOut: Boolean(error?.killed && error?.signal),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function sanitizeLabel(value, maxLen = 96) {
  if (typeof value !== 'string') return '';
  return stripVTControlCharacters(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function sanitizeVersion(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[^\w.+:~ -]/g, '').trim().slice(0, 64);
}

function formatDisplayName(rawHost, suffix = ' (OMP Desktop)') {
  const host = sanitizeLabel(rawHost, 100) || 'Linux computer';
  if (!suffix) return host.slice(0, 100);
  const maxBase = Math.max(1, 100 - suffix.length);
  return `${host.slice(0, maxBase).replace(/[\uD800-\uDBFF]$/, '')}${suffix}`;
}

async function resolveDisplayName({ platform = process.platform, env = process.env, runner = runCommand } = {}) {
  if (platform === 'linux' && env?.OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL !== '1') {
    const res = await runner('/usr/bin/hostnamectl', ['--pretty'], { env, timeoutMs: 1000 });
    if (res.ok && res.stdout.trim()) return formatDisplayName(res.stdout.trim());
  }
  return formatDisplayName(os.hostname() || 'Linux computer');
}

async function ensureInstallationId(userDataDir) {
  if (!userDataDir) return crypto.randomUUID();
  const target = path.join(userDataDir, INSTALLATION_ID_FILENAME);
  try {
    const existing = (await fs.readFile(target, 'utf8')).trim();
    if (UUID_RE.test(existing)) return existing;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await fs.mkdir(userDataDir, { recursive: true });
  const fresh = crypto.randomUUID();
  const temp = `${target}.${crypto.randomUUID()}`;
  try {
    await fs.writeFile(temp, `${fresh}\n`, { flag: 'wx', mode: 0o600 });
    try {
      await fs.link(temp, target);
      return fresh;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const raced = (await fs.readFile(target, 'utf8')).trim();
        if (UUID_RE.test(raced)) return raced;
        await fs.rename(temp, target);
        return fresh;
      }
      await fs.rename(temp, target);
      return fresh;
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

function parseRendezvousLine(line) {
  if (typeof line !== 'string' || !line) return null;
  const cleaned = stripVTControlCharacters(line).trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('{')) {
    try {
      const parsed = JSON.parse(cleaned);
      const outcome = parsed?.fields?.noise_outcome;
      if (parsed?.target === RENDEZVOUS_TARGET &&
          parsed?.fields?.noise_event === 'rendezvous_connection' &&
          RENDEZVOUS_OUTCOMES.has(outcome)) {
        const reason = typeof parsed.fields.noise_reason === 'string' && /^[a-z0-9_]+$/.test(parsed.fields.noise_reason)
          ? parsed.fields.noise_reason
          : null;
        return { outcome, reason };
      }
    } catch { /* fall through to text matcher */ }
  }
  if (!cleaned.includes(RENDEZVOUS_TARGET) || !cleaned.includes('noise_event="rendezvous_connection"')) {
    return null;
  }
  const outcomeMatch = /\bnoise_outcome="(ok|disconnected|error)"/.exec(cleaned);
  if (!outcomeMatch) return null;
  const reasonMatch = /\bnoise_reason="([a-z0-9_]+)"/.exec(cleaned);
  return { outcome: outcomeMatch[1], reason: reasonMatch ? reasonMatch[1] : null };
}

function createLineReader(onLine) {
  let buffer = '';
  let truncated = false;
  const emit = text => {
    const clean = text.slice(0, MAX_LINE_BYTES).replace(/\r$/, '');
    truncated = false;
    onLine(clean);
  };
  return {
    push(chunk) {
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      const parts = `${buffer}${text}`.split('\n');
      buffer = parts.pop() || '';
      for (const part of parts) emit(part);
      if (buffer.length > MAX_LINE_BYTES) {
        buffer = buffer.slice(0, MAX_LINE_BYTES);
        truncated = true;
      }
    },
    flush() {
      if (buffer.length > 0 || truncated) {
        emit(buffer);
        buffer = '';
      }
    },
  };
}

function defaultFetch(url, init) {
  if (typeof globalThis.fetch !== 'function') {
    return Promise.reject(new Error('Fetch API is unavailable in this runtime.'));
  }
  return globalThis.fetch(url, init);
}

function createCodexRemoteHost({
  userDataDir = '',
  env = process.env,
  platform = process.platform,
  fallbackPath = BUNDLED_CODEX_FALLBACK,
  runner = runCommand,
  spawner = spawn,
  fetchImpl = defaultFetch,
  rendezvousTimeoutMs = RENDEZVOUS_TIMEOUT_MS,
  restartBaseDelayMs = 2000,
  prepareCodexConnection = null,
  onChange = () => {},
} = {}) {
  let installationIdPromise = null;
  let installationIdValue = null;
  let accountIdentityHash = '';
  let wantConnected = false;
  let child = null;
  let attempt = 0;
  let activeAttempt = null;
  let ready = false;
  let retrying = false;
  let readySince = null;
  let readySpanId = 0;
  let mutationEpoch = 0;
  let verifiedAttachment = null;
  let restartFailures = 0;
  let restartTimer = null;
  let startPromise = null;
  let disposed = false;

  let environmentId = null;
  let displayName = '';
  let lastError = '';
  let lastLookupNote = '';
  let dotInfo = {
    dotId: null,
    threadId: '',
    dotName: '',
    dotAttached: null,
    otherAttachedName: '',
    otherAttachedStatus: '',
    adminBlocked: false,
  };

  let lastAuthSummary = {
    available: false,
    status: 'missing',
    planType: null,
    message: 'Checking Codex sign-in…',
  };
  let lastCliSummary = {
    available: false,
    source: null,
    version: '',
    execServerSupported: false,
  };

  function getInstallationId() {
    if (!installationIdPromise) {
      installationIdPromise = ensureInstallationId(userDataDir)
        .then(id => { installationIdValue = id; return id; })
        .catch(error => { installationIdPromise = null; throw error; });
    }
    return installationIdPromise;
  }

  function clearRestartTimer() {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  }

  function clearVerifiedAttachment() {
    verifiedAttachment = null;
  }

  function setVerifiedAttachment(dotId) {
    if (child && ready && !dotInfo.adminBlocked && lastAuthSummary.available === true && accountIdentityHash && dotId) {
      verifiedAttachment = { spanId: readySpanId, accountIdentityHash, dotId };
    } else {
      verifiedAttachment = null;
    }
  }

  function isAttachmentVerified() {
    return Boolean(
      child &&
      ready &&
      !dotInfo.adminBlocked &&
      lastAuthSummary.available === true &&
      dotInfo.dotAttached === true &&
      verifiedAttachment &&
      verifiedAttachment.spanId === readySpanId &&
      accountIdentityHash &&
      verifiedAttachment.accountIdentityHash === accountIdentityHash &&
      dotInfo.dotId &&
      verifiedAttachment.dotId === dotInfo.dotId,
    );
  }

  function computeExecutorSnapshot() {
    const running = Boolean(child);
    const attachmentVerified = isAttachmentVerified();
    let state = 'disconnected';
    if (running && ready) {
      state = 'connected';
    } else if (running && retrying) {
      state = 'reconnecting';
    } else if (running || (wantConnected && restartTimer)) {
      state = restartTimer ? 'reconnecting' : 'connecting';
    } else if (!lastCliSummary.available || !lastCliSummary.execServerSupported) {
      state = 'unavailable';
    }

    let message = lastError;
    if (!message) {
      if (state === 'unavailable' && !lastCliSummary.available) {
        message = 'No installed `codex` CLI was found. Install Codex CLI (`codex login`) to connect this PC to Dot without Codex Desktop.';
      } else if (state === 'unavailable' && !lastCliSummary.execServerSupported) {
        message = 'Your installed `codex` CLI does not support `exec-server --remote`. Update `codex` CLI to connect this PC to Dot.';
      } else if (!lastAuthSummary.available) {
        message = lastAuthSummary.message || 'Sign in with `codex login` or Codex Desktop before connecting this PC to Dot.';
      } else if (dotInfo.adminBlocked) {
        message = 'Local computer access for Dot is disabled by your workspace administrator.';
      } else if (state === 'connected' && attachmentVerified) {
        message = lastLookupNote
          ? `Connected to ${dotInfo.dotName || 'Dot'} as ${displayName || 'this PC'}. ${lastLookupNote}`
          : `Connected to ${dotInfo.dotName || 'Dot'} as ${displayName || 'this PC'}. Dot can reach this PC from desktop or phone while OMP Desktop stays open — no Codex Desktop app needed.`;
      } else if (state === 'connected' && dotInfo.dotAttached === false) {
        message = dotInfo.otherAttachedName
          ? `This PC is online, while ${dotInfo.dotName || 'Dot'} is attached to ${dotInfo.otherAttachedName}${dotInfo.otherAttachedStatus ? ` (${dotInfo.otherAttachedStatus})` : ''}. Click Attach to Dot to switch.`
          : `This PC is online in Codex Cloud Environments, but not attached to ${dotInfo.dotName || 'Dot'} yet. Click Attach to Dot.`;
      } else if (state === 'connected') {
        message = lastLookupNote
          ? `This PC (${displayName || 'local executor'}) is online in Codex Cloud Environments. ${lastLookupNote}`
          : `This PC (${displayName || 'local executor'}) is online in Codex Cloud Environments. Open Dot to verify or click Refresh status.`;
      } else if (state === 'connecting') {
        message = 'Connecting this PC to Codex Cloud Environments…';
      } else if (state === 'reconnecting') {
        message = 'Connection interrupted; reconnecting this PC to Dot…';
      } else if (dotInfo.otherAttachedName) {
        message = `${dotInfo.dotName || 'Dot'} is currently attached to ${dotInfo.otherAttachedName}${dotInfo.otherAttachedStatus ? ` (${dotInfo.otherAttachedStatus})` : ''}. Click Connect this PC to bring this computer online without opening Codex Desktop.`;
      } else {
        message = 'This PC is disconnected. Click Connect this PC so Dot can reach this computer without opening Codex Desktop.';
      }
    }

    return {
      auth: { ...lastAuthSummary },
      cli: { ...lastCliSummary },
      executor: {
        state,
        running,
        ready,
        retrying,
        attachmentVerified,
        displayName,
        dotName: dotInfo.dotName || '',
        dotAttached: dotInfo.dotAttached,
        otherAttachedName: dotInfo.otherAttachedName || '',
        otherAttachedStatus: dotInfo.otherAttachedStatus || '',
        adminBlocked: Boolean(dotInfo.adminBlocked),
        message,
      },
    };
  }

  function emitChange() {
    if (disposed) return;
    try {
      onChange(computeExecutorSnapshot());
    } catch { /* ignore listener errors */ }
  }

  async function requestJson(url, { method = 'GET', headers = {}, body, timeoutMs = HTTP_TIMEOUT_MS, signal } = {}) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      credentials: 'omit',
      signal: combinedSignal,
    });
    const cfMitigated = response.headers?.get?.('cf-mitigated')?.toLowerCase?.() === 'challenge';
    let parsed = null;
    try {
      const text = await response.text();
      if (text) parsed = JSON.parse(text);
    } catch { /* non-JSON body */ }
    return {
      ok: Boolean(response.ok) && !cfMitigated,
      status: response.status,
      cfMitigated,
      data: parsed,
    };
  }

  async function probeAuthAndCli({ commitGuard = null } = {}) {
    const canCommit = () => !disposed && (!commitGuard || commitGuard());
    const auth = await readCodexAuth({ env });
    const nextAccountHash = auth.available && typeof auth.accountId === 'string' && auth.accountId.trim()
      ? crypto.createHash('sha256').update(`account:${auth.accountId.trim()}`).digest('hex')
      : '';
    // Never forward tokens, account IDs, or raw file paths to the renderer.
    const nextAuthSummary = {
      available: auth.available === true,
      status: auth.available ? 'ready' : (auth.reason || 'error'),
      planType: auth.available && auth.planType ? auth.planType : null,
      message: auth.available
        ? `Codex sign-in ready${auth.planType ? ` (${auth.planType})` : ''}.`
        : (auth.message || 'Codex sign-in is unavailable.'),
    };

    const cli = await findCodexExecutable({ env, fallbackPath });
    let nextCliSummary = { available: false, source: null, version: '', execServerSupported: false };
    if (cli) {
      const [versionProbe, helpProbe] = await Promise.all([
        runner(cli.path, ['--version'], { env, timeoutMs: CLI_PROBE_TIMEOUT_MS }),
        runner(cli.path, ['exec-server', '--help'], { env, timeoutMs: CLI_PROBE_TIMEOUT_MS }),
      ]);

      const cliVersion = sanitizeVersion(versionProbe.ok ? versionProbe.stdout.split(/\r?\n/)[0] : '');
      const helpText = `${helpProbe.stdout}\n${helpProbe.stderr}`;
      const execServerSupported = helpProbe.ok &&
        helpText.includes('--remote') &&
        helpText.includes('--environment-id');

      nextCliSummary = {
        available: true,
        source: cli.source,
        version: cliVersion,
        execServerSupported,
      };
    }

    if (!canCommit()) {
      return { auth, cli, stale: true };
    }
    if (!auth.available || !nextAccountHash || (accountIdentityHash && nextAccountHash !== accountIdentityHash)) {
      clearVerifiedAttachment();
    }
    accountIdentityHash = nextAccountHash;
    lastAuthSummary = nextAuthSummary;
    lastCliSummary = nextCliSummary;
    return { auth, cli };
  }

  async function queryDotComputers(auth, { commitGuard = null } = {}) {
    const canCommit = () => !disposed && (!commitGuard || commitGuard());
    let apiBase;
    try {
      apiBase = resolveApiBase(env);
    } catch {
      return null;
    }
    const headers = buildAuthHeaders(auth, { noCache: true });
    let listRes;
    try {
      listRes = await requestJson(`${apiBase}/tbo?limit=10&include_room_preview=false`, { headers });
    } catch {
      if (canCommit()) lastLookupNote = 'Status check could not reach Dot.';
      return { errorStatus: 0, cfMitigated: false };
    }
    if (!canCommit()) return { stale: true };
    if (!listRes.ok || !Array.isArray(listRes.data?.items)) {
      if ((listRes.status === 401 || listRes.status === 403) && !listRes.cfMitigated) {
        clearVerifiedAttachment();
        lastLookupNote = '';
      } else {
        lastLookupNote = listRes.cfMitigated
          ? 'Status check hit a Cloudflare challenge.'
          : (listRes.status ? `Status check could not reach Dot (HTTP ${listRes.status}).` : 'Status check could not reach Dot.');
      }
      return { errorStatus: listRes.status, cfMitigated: listRes.cfMitigated };
    }
    const items = listRes.data.items;
    const primary = items.find(item => item?.is_primary === true) ||
      items.find(item => item?.status === 'active') ||
      items[0];
    if (!primary || typeof primary.id !== 'string' || !primary.id) {
      clearVerifiedAttachment();
      lastLookupNote = '';
      dotInfo = {
        dotId: null,
        threadId: '',
        dotName: '',
        dotAttached: null,
        otherAttachedName: '',
        otherAttachedStatus: '',
        adminBlocked: false,
      };
      return { found: false };
    }
    const dotId = primary.id;
    const threadId = (typeof primary.active_root_thread_id === 'string' && primary.active_root_thread_id) ||
      (typeof primary.root_thread_id === 'string' && primary.root_thread_id) ||
      '';
    const dotName = sanitizeLabel(primary.display_name || 'Dot', 64) || 'Dot';
    const query = threadId ? `?expected_thread_id=${encodeURIComponent(threadId)}` : '';
    let compRes;
    try {
      compRes = await requestJson(`${apiBase}/tbo/${encodeURIComponent(dotId)}/computers${query}`, { headers });
    } catch {
      if (canCommit()) {
        if (dotInfo.dotId && dotInfo.dotId !== dotId) clearVerifiedAttachment();
        lastLookupNote = 'Status check could not read Dot’s computers list.';
        dotInfo = { ...dotInfo, dotId, threadId, dotName };
      }
      return { found: true, dotId, threadId, dotName, computersUnavailable: true };
    }
    if (!canCommit()) return { stale: true };
    if (!compRes.ok || !compRes.data || typeof compRes.data !== 'object') {
      if ((compRes.status === 401 || compRes.status === 403) && !compRes.cfMitigated) {
        clearVerifiedAttachment();
        lastLookupNote = '';
      } else {
        if (dotInfo.dotId && dotInfo.dotId !== dotId) clearVerifiedAttachment();
        lastLookupNote = compRes.cfMitigated
          ? 'Status check hit a Cloudflare challenge.'
          : (compRes.status ? `Status check could not read Dot’s computers list (HTTP ${compRes.status}).` : 'Status check could not read Dot’s computers list.');
      }
      dotInfo = { ...dotInfo, dotId, threadId, dotName };
      return { found: true, dotId, threadId, dotName, computersUnavailable: true, errorStatus: compRes.status, cfMitigated: compRes.cfMitigated };
    }
    const computers = Array.isArray(compRes.data.computers) ? compRes.data.computers : [];
    const userComputers = computers.filter(item => item && item.kind === 'user' && typeof item.environment_id === 'string');
    const installId = installationIdValue || await getInstallationId().catch(() => null);
    if (!canCommit()) return { stale: true };
    const ours = userComputers.find(item =>
      (environmentId && item.environment_id === environmentId) ||
      (installId && item.installation_id === installId)
    ) || null;
    if (ours && !environmentId) {
      environmentId = ours.environment_id;
    }
    if (ours && typeof ours.display_name === 'string' && ours.display_name.trim()) {
      displayName = sanitizeLabel(ours.display_name, 100);
    }
    const otherAttached = userComputers.find(item =>
      item.is_attached === true && (!ours || item.environment_id !== ours.environment_id)
    ) || null;

    lastLookupNote = '';
    dotInfo = {
      dotId,
      threadId: typeof compRes.data.thread_id === 'string' && compRes.data.thread_id ? compRes.data.thread_id : threadId,
      dotName,
      dotAttached: ours ? Boolean(ours.is_attached) : false,
      otherAttachedName: otherAttached ? sanitizeLabel(otherAttached.display_name || 'Another computer', 100) : '',
      otherAttachedStatus: otherAttached && typeof otherAttached.status === 'string' ? sanitizeLabel(otherAttached.status, 32) : '',
      adminBlocked: compRes.data.local_computer_access_disabled_by_admin === true,
    };
    if (!dotInfo.adminBlocked && dotInfo.dotAttached === true) {
      setVerifiedAttachment(dotId);
    } else {
      clearVerifiedAttachment();
    }
    return { found: true, dotId, threadId: dotInfo.threadId, dotName, ours, otherAttached };
  }

  async function checkRegistryStatus(auth, envId) {
    if (!auth?.available || !envId) return 'unknown';
    let registryBase;
    try {
      registryBase = resolveRegistryBase(env);
    } catch {
      return 'unknown';
    }
    try {
      const res = await requestJson(
        `${registryBase}/cloud/environment/${encodeURIComponent(envId)}/status`,
        { headers: buildAuthHeaders(auth, { noCache: true }), timeoutMs: 8000 },
      );
      if (res.ok && res.data?.environment_id === envId &&
          ['connected', 'offline', 'unknown'].includes(res.data?.status)) {
        return res.data.status;
      }
      return 'unknown';
    } catch {
      return 'unknown';
    }
  }

  async function registerLocalExecutor(auth) {
    const apiBase = resolveApiBase(env);
    const installationId = await getInstallationId();
    const fallbackName = await resolveDisplayName({ platform, env, runner });
    const res = await requestJson(`${apiBase}/flora/cca/executor`, {
      method: 'POST',
      headers: buildAuthHeaders(auth, { json: true }),
      body: JSON.stringify({
        displayName: fallbackName,
        installation_id: installationId,
      }),
    });
    if (res.cfMitigated) {
      throw new Error('ChatGPT blocked the local PC registration with a Cloudflare challenge. Try again or refresh your Codex sign-in.');
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error('Codex sign-in was rejected when registering this PC. Run `codex login` (or open Codex Desktop) and try again.');
    }
    if (!res.ok) {
      throw new Error(`Could not register this PC with Codex Cloud Environments (HTTP ${res.status}).`);
    }
    const executorId = typeof res.data?.executor_id === 'string' ? res.data.executor_id.trim() : '';
    if (!executorId) {
      throw new Error('Codex Cloud Environments returned an invalid registration response.');
    }
    environmentId = executorId;
    const customName = typeof res.data?.custom_display_name === 'string' && res.data.custom_display_name.trim()
      ? sanitizeLabel(res.data.custom_display_name, 100)
      : '';
    displayName = customName || fallbackName;
    return executorId;
  }

  async function attachRegisteredComputerToDot(auth, envId) {
    const queried = await queryDotComputers(auth).catch(() => null);
    if (!queried || queried.errorStatus) {
      return {
        attached: null,
        message: `This PC (${displayName}) is online in Codex Cloud Environments, but OMP Desktop could not reach Dot’s computers list${queried?.errorStatus ? ` (HTTP ${queried.errorStatus})` : ''}.`,
      };
    }
    if (!queried.found || !dotInfo.dotId) {
      return {
        attached: false,
        message: `This PC (${displayName}) is online in Codex Cloud Environments, but no active Dot was found yet. Finish setting up Dot, then click Attach to Dot.`,
      };
    }
    if (dotInfo.adminBlocked) {
      return {
        attached: false,
        adminBlocked: true,
        message: 'Local computer access for Dot is disabled by your workspace administrator.',
      };
    }
    if (dotInfo.dotAttached === true) {
      return {
        attached: true,
        message: `Connected to ${dotInfo.dotName || 'Dot'} as ${displayName}. Dot can now use this PC without opening Codex Desktop.`,
      };
    }
    const apiBase = resolveApiBase(env);
    const headers = buildAuthHeaders(auth, { json: true });
    const query = dotInfo.threadId ? `?expected_thread_id=${encodeURIComponent(dotInfo.threadId)}` : '';
    const baseEndpoint = `${apiBase}/tbo/${encodeURIComponent(dotInfo.dotId)}/computers/${encodeURIComponent(envId)}`;

    let attachRes = await requestJson(`${baseEndpoint}/connect${query}`, { method: 'POST', headers });
    if (!attachRes.ok && [400, 404, 405, 409, 422].includes(attachRes.status)) {
      attachRes = await requestJson(`${baseEndpoint}/connect-and-replace${query}`, { method: 'POST', headers });
    }
    if (!attachRes.ok) {
      return {
        attached: false,
        message: attachRes.cfMitigated
          ? 'This PC is online, but attaching it to Dot hit a Cloudflare challenge.'
          : `This PC is online, but attaching it to ${dotInfo.dotName || 'Dot'} failed (HTTP ${attachRes.status}).`,
      };
    }
    lastLookupNote = '';
    dotInfo = {
      ...dotInfo,
      dotAttached: true,
      otherAttachedName: '',
      otherAttachedStatus: '',
    };
    setVerifiedAttachment(dotInfo.dotId);
    return {
      attached: true,
      message: `Connected to ${dotInfo.dotName || 'Dot'} as ${displayName}. Dot can now use this PC without opening Codex Desktop.`,
    };
  }

  function killChild(proc) {
    if (!proc) return Promise.resolve();
    return new Promise(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        done();
      }, 2000);
      killTimer.unref?.();
      proc.once?.('exit', done);
      proc.once?.('close', done);
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { done(); }
    });
  }

  function scheduleRestart() {
    if (disposed || !wantConnected || restartTimer) return;
    restartFailures += 1;
    if (restartFailures > MAX_RESTART_FAILURES) {
      wantConnected = false;
      lastError = 'Local PC executor exited repeatedly. Check `codex login` and network connectivity, then click Connect this PC again.';
      emitChange();
      return;
    }
    const delay = Math.min(restartBaseDelayMs * (2 ** (restartFailures - 1)), 30000);
    retrying = true;
    emitChange();
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (disposed || !wantConnected) return;
      void startInternal({ allowRestart: true }).catch(() => {});
    }, delay);
    restartTimer.unref?.();
  }

  async function verifyReconnectedAttachment(proc, spanId) {
    const guard = () => !disposed && child === proc && ready && readySpanId === spanId;
    if (!guard()) return;
    try {
      const { auth, stale } = await probeAuthAndCli({ commitGuard: guard });
      if (stale || !guard() || !auth?.available) return;
      await queryDotComputers(auth, { commitGuard: guard }).catch(() => {
        if (guard()) lastLookupNote = 'Status check could not reach Dot.';
      });
      if (guard()) emitChange();
    } catch { /* ignore */ }
  }

  async function spawnAndWaitForRendezvous(cli, auth, envId, { isRestart = false, maySpawn = null, onSpawn = null } = {}) {
    const registryBase = resolveRegistryBase(env);
    const currentAttempt = ++attempt;
    activeAttempt = currentAttempt;
    mutationEpoch += 1;
    readySpanId += 1;
    clearVerifiedAttachment();
    lastLookupNote = '';
    ready = false;
    retrying = false;
    lastError = '';
    let hadReadyBefore = Boolean(isRestart);

    const homeDir = (typeof env?.HOME === 'string' && env.HOME) ? env.HOME : os.homedir();
    const existingRustLog = typeof env?.RUST_LOG === 'string' ? env.RUST_LOG.trim() : '';
    const rustLog = [existingRustLog || 'info', `${RENDEZVOUS_TARGET}=info`].join(',');
    const childEnv = {
      ...env,
      CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE: 'true',
      CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'codex_work_desktop',
      LOG_FORMAT: 'json',
      RUST_LOG: rustLog,
    };
    let extraArgs = [];
    if (typeof prepareCodexConnection === 'function') {
      try {
        const prepared = await prepareCodexConnection();
        if (prepared && typeof prepared === 'object' && !Array.isArray(prepared)) {
          if (Array.isArray(prepared.args)) {
            extraArgs = prepared.args.filter(item => typeof item === 'string');
          }
          if (prepared.env && typeof prepared.env === 'object' && !Array.isArray(prepared.env)) {
            for (const [key, value] of Object.entries(prepared.env)) {
              if (typeof key === 'string' && typeof value === 'string') childEnv[key] = value;
            }
          }
        }
      } catch {
        // Optional connection overrides must not block executor startup.
      }
    }

    if (maySpawn && !await maySpawn()) return { ok: false };
    const proc = spawner(cli.path, [
      '-c', 'forced_login_method="chatgpt"',
      ...extraArgs,
      'exec-server',
      '--concurrent-requests', '32',
      '--remote', registryBase,
      '--environment-id', envId,
    ], {
      cwd: homeDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child = proc;
    onSpawn?.(proc);
    emitChange();

    let resolveInitial;
    const initialRendezvous = new Promise(resolve => { resolveInitial = resolve; });
    const settleInitial = value => {
      if (!resolveInitial) return;
      const fn = resolveInitial;
      resolveInitial = null;
      fn(value);
    };

    const onLine = line => {
      if (disposed || child !== proc || activeAttempt !== currentAttempt) return;
      const event = parseRendezvousLine(line);
      if (!event) return;
      if (event.outcome === 'ok') {
        const wasReady = ready;
        retrying = false;
        lastError = '';
        if (!wasReady) {
          mutationEpoch += 1;
          readySpanId += 1;
          const spanForVerify = readySpanId;
          clearVerifiedAttachment();
          lastLookupNote = '';
          ready = true;
          readySince = Date.now();
          settleInitial({ ok: true });
          emitChange();
          if (hadReadyBefore) {
            void verifyReconnectedAttachment(proc, spanForVerify);
          }
          hadReadyBefore = true;
        } else {
          settleInitial({ ok: true });
          emitChange();
        }
      } else {
        if (ready) hadReadyBefore = true;
        mutationEpoch += 1;
        readySpanId += 1;
        clearVerifiedAttachment();
        lastLookupNote = '';
        ready = false;
        retrying = true;
        readySince = null;
        emitChange();
      }
    };

    const stdoutReader = createLineReader(onLine);
    const stderrReader = createLineReader(onLine);
    proc.stdout?.on('data', chunk => stdoutReader.push(chunk));
    proc.stderr?.on('data', chunk => stderrReader.push(chunk));

    proc.once('error', () => {
      stdoutReader.flush();
      stderrReader.flush();
      if (child !== proc) return;
      mutationEpoch += 1;
      readySpanId += 1;
      clearVerifiedAttachment();
      lastLookupNote = '';
      child = null;
      activeAttempt = null;
      ready = false;
      retrying = false;
      readySince = null;
      lastError = 'Could not start the installed `codex exec-server` process.';
      settleInitial({ ok: false, error: lastError });
      emitChange();
    });

    proc.once('exit', (code, signal) => {
      stdoutReader.flush();
      stderrReader.flush();
      if (child !== proc) return;
      const livedReadyMs = readySince ? Date.now() - readySince : 0;
      if (livedReadyMs >= READY_RESET_MS) restartFailures = 0;
      mutationEpoch += 1;
      readySpanId += 1;
      clearVerifiedAttachment();
      lastLookupNote = '';
      child = null;
      activeAttempt = null;
      ready = false;
      readySince = null;
      const reason = code !== null ? `exit code ${code}` : (signal ? `signal ${signal}` : 'unknown exit');
      if (wantConnected && !disposed) {
        const earlyMessage = `Installed \`codex exec-server\` exited (${reason}). Check \`codex login\` and network connectivity.`;
        settleInitial({ ok: false, error: earlyMessage });
        if (livedReadyMs > 0) {
          lastError = '';
          scheduleRestart();
        } else {
          retrying = false;
          wantConnected = false;
          lastError = earlyMessage;
          emitChange();
        }
      } else {
        retrying = false;
        settleInitial({ ok: false, error: 'Local PC executor was stopped.' });
        emitChange();
      }
    });

    const timeoutTimer = setTimeout(() => {
      settleInitial({ ok: false, timedOut: true });
    }, rendezvousTimeoutMs);
    timeoutTimer.unref?.();

    const outcome = await initialRendezvous;
    clearTimeout(timeoutTimer);

    if (outcome.ok) return { ok: true };
    if (outcome.timedOut && child === proc && !disposed) {
      const regStatus = await checkRegistryStatus(auth, envId);
      if (regStatus === 'connected' && child === proc) {
        mutationEpoch += 1;
        readySpanId += 1;
        clearVerifiedAttachment();
        lastLookupNote = '';
        ready = true;
        retrying = false;
        readySince = Date.now();
        lastError = '';
        emitChange();
        return { ok: true };
      }
      return { ok: false, timedOut: true };
    }
    return { ok: false, error: outcome.error || 'Local PC executor failed to connect.' };
  }

  async function startInternal({ allowRestart = false } = {}) {
    mutationEpoch += 1;
    clearRestartTimer();
    const { auth, cli } = await probeAuthAndCli();
    if (!cli) {
      wantConnected = false;
      const snapshot = computeExecutorSnapshot();
      return { status: 'unavailable', message: snapshot.executor.message, snapshot };
    }
    if (!lastCliSummary.execServerSupported) {
      wantConnected = false;
      const snapshot = computeExecutorSnapshot();
      return { status: 'unavailable', message: snapshot.executor.message, snapshot };
    }
    if (!auth.available) {
      wantConnected = false;
      const snapshot = computeExecutorSnapshot();
      return { status: 'auth-required', message: snapshot.auth.message, snapshot };
    }

    if (child && ready) {
      const attached = await attachRegisteredComputerToDot(auth, environmentId);
      if (attached.adminBlocked) {
        await stop();
        const snapshot = computeExecutorSnapshot();
        return { status: 'error', message: attached.message, snapshot };
      }
      const snapshot = computeExecutorSnapshot();
      emitChange();
      return {
        status: 'already-running',
        message: attached.message || snapshot.executor.message,
        snapshot,
      };
    }

    if (child && !allowRestart) {
      await killChild(child);
      child = null;
      ready = false;
      retrying = false;
    }

    wantConnected = true;
    lastError = '';
    emitChange();

    let envId;
    try {
      envId = await registerLocalExecutor(auth);
    } catch (error) {
      wantConnected = false;
      lastError = error instanceof Error ? error.message : 'Could not register this PC with Codex Cloud Environments.';
      emitChange();
      return { status: 'error', message: lastError, snapshot: computeExecutorSnapshot() };
    }

    if (!wantConnected || disposed) {
      return { status: 'stopped', message: 'Local PC connection was canceled.', snapshot: computeExecutorSnapshot() };
    }

    const rendezvous = await spawnAndWaitForRendezvous(cli, auth, envId, { isRestart: allowRestart });
    if (!rendezvous.ok) {
      if (rendezvous.timedOut && child) {
        const snapshot = computeExecutorSnapshot();
        return {
          status: 'connecting',
          message: 'Local PC executor started and is still completing its connection to Codex Cloud Environments. Click Refresh status in a few seconds.',
          snapshot,
        };
      }
      wantConnected = false;
      lastError = rendezvous.error || 'Could not connect this PC to Codex Cloud Environments.';
      emitChange();
      return { status: 'error', message: lastError, snapshot: computeExecutorSnapshot() };
    }

    restartFailures = 0;
    const attached = await attachRegisteredComputerToDot(auth, envId);
    if (attached.adminBlocked) {
      await stop();
      return { status: 'error', message: attached.message, snapshot: computeExecutorSnapshot() };
    }
    emitChange();
    return {
      status: 'started',
      message: attached.message,
      snapshot: computeExecutorSnapshot(),
    };
  }

  async function inspect({ includeDot = false } = {}) {
    const obsMutation = mutationEpoch;
    const obsSpan = readySpanId;
    const obsChild = child;
    const commitGuard = () => !disposed && mutationEpoch === obsMutation && readySpanId === obsSpan && child === obsChild;
    const { auth, stale } = await probeAuthAndCli({ commitGuard });
    if (stale || !commitGuard()) return computeExecutorSnapshot();
    if (auth.available && includeDot) {
      await queryDotComputers(auth, { commitGuard }).catch(() => {
        if (commitGuard()) lastLookupNote = 'Status check could not reach Dot.';
      });
      if (!commitGuard()) return computeExecutorSnapshot();
      if (child && environmentId && !ready) {
        const regStatus = await checkRegistryStatus(auth, environmentId);
        if (regStatus === 'connected' && commitGuard() && child) {
          readySpanId += 1;
          ready = true;
          retrying = false;
          readySince = readySince || Date.now();
          if (dotInfo.dotAttached === true && !dotInfo.adminBlocked && dotInfo.dotId) {
            setVerifiedAttachment(dotInfo.dotId);
          }
        }
      }
    }
    return computeExecutorSnapshot();
  }

  // Startup is not a replay of Connect: it must never register, attach, replace another PC,
  // or fall through to the manual reconnect policy. Only resume an existing server attachment.
  async function resumeAttached(binding, signal) {
    const denied = (forget = false) => ({ status: 'not-resumed', forget, snapshot: computeExecutorSnapshot() });
    if (!/^[0-9a-f]{64}$/u.test(binding || '') || !signal || signal.aborted || disposed || child || startPromise) return denied();
    const run = async () => {
      let owned = null;
      const current = () => !disposed && !signal.aborted && (owned ? child === owned : !child);
      const stopOwned = () => { if (owned && child === owned) void stop(); };
      signal.addEventListener('abort', stopOwned, { once: true });
      try {
        const { auth, cli, stale } = await probeAuthAndCli({ commitGuard: current });
        if (!current() || stale || !cli || !lastCliSummary.execServerSupported) return denied();
        if (!auth.available || !accountIdentityHash) return denied(['missing', 'unsupported'].includes(auth.reason));
        const found = await queryDotComputers(auth, { commitGuard: current });
        if (!current() || !found || found.stale) return denied();
        if (found.computersUnavailable || Object.hasOwn(found, 'errorStatus')) {
          return denied(!found.cfMitigated && [401, 403].includes(found.errorStatus));
        }
        const install = await getInstallationId();
        const matches = () => Boolean(found.found && found.ours?.installation_id === install &&
          found.ours.is_attached === true && !found.otherAttached && !dotInfo.adminBlocked);
        if (!current()) return denied();
        if (!matches() || await getBindingKey() !== binding) return denied(true);
        if (!current()) return denied();
        const envId = found.ours.environment_id;
        // The executor reads its own credentials at spawn. Recheck after async MCP preparation too.
        const maySpawn = async () => {
          const fresh = await readCodexAuth({ env });
          return current() && fresh.available && fresh.accountId === auth.accountId && dotInfo.dotId === found.dotId &&
            dotInfo.dotAttached === true && !dotInfo.adminBlocked && environmentId === envId;
        };
        const outcome = await spawnAndWaitForRendezvous(cli, auth, envId, { maySpawn, onSpawn: proc => { owned = proc; } });
        if (!current() || !outcome.ok) { stopOwned(); return denied(); }
        // A fresh server read in this ready span is mandatory before granting tool access.
        const again = await queryDotComputers(auth, { commitGuard: current });
        if (!current() || !again?.ours || again.dotId !== found.dotId || again.ours.environment_id !== envId ||
            again.ours.installation_id !== install || again.ours.is_attached !== true ||
            again.otherAttached || !isAttachmentVerified() || await getBindingKey() !== binding) {
          stopOwned(); return denied();
        }
        if (!current()) { stopOwned(); return denied(); }
        emitChange();
        return { status: 'resumed', snapshot: computeExecutorSnapshot() };
      } catch {
        stopOwned(); return denied();
      } finally {
        signal.removeEventListener('abort', stopOwned);
      }
    };
    const operation = run();
    startPromise = operation;
    try { return await operation; }
    finally { if (startPromise === operation) startPromise = null; }
  }

  function start() {
    if (disposed) {
      return Promise.resolve({ status: 'unavailable', message: 'Codex Dot host is shut down.', snapshot: computeExecutorSnapshot() });
    }
    if (startPromise) return startPromise;
    const p = startInternal().finally(() => {
      if (startPromise === p) startPromise = null;
    });
    startPromise = p;
    return p;
  }

  async function attach() {
    mutationEpoch += 1;
    const { auth, cli } = await probeAuthAndCli();
    if (!cli || !lastCliSummary.execServerSupported) {
      const snapshot = computeExecutorSnapshot();
      return { status: 'unavailable', message: snapshot.executor.message, snapshot };
    }
    if (!auth.available) {
      const snapshot = computeExecutorSnapshot();
      return { status: 'auth-required', message: snapshot.auth.message, snapshot };
    }
    if (!child || !environmentId) {
      return start();
    }
    const attached = await attachRegisteredComputerToDot(auth, environmentId);
    emitChange();
    return {
      status: attached.attached ? 'attached' : 'error',
      message: attached.message,
      snapshot: computeExecutorSnapshot(),
    };
  }

  async function stop() {
    mutationEpoch += 1;
    readySpanId += 1;
    clearVerifiedAttachment();
    lastLookupNote = '';
    wantConnected = false;
    clearRestartTimer();
    const proc = child;
    child = null;
    activeAttempt = null;
    ready = false;
    retrying = false;
    readySince = null;
    lastError = '';
    if (proc) await killChild(proc);
    emitChange();
    const snapshot = computeExecutorSnapshot();
    return {
      status: 'stopped',
      message: 'This PC is now disconnected from Dot. Dot can no longer run commands on this computer until you reconnect.',
      snapshot,
    };
  }

  async function detach() {
    mutationEpoch += 1;
    readySpanId += 1;
    clearVerifiedAttachment();
    lastLookupNote = '';
    wantConnected = false;
    clearRestartTimer();
    const proc = child;
    child = null;
    activeAttempt = null;
    ready = false;
    retrying = false;
    readySince = null;
    lastError = '';
    if (proc) await killChild(proc);

    const { auth } = await probeAuthAndCli();
    if (!auth.available) {
      emitChange();
      return {
        status: 'stopped',
        message: 'Stopped the local PC executor. Sign in to Codex to detach this PC from Dot remotely.',
        snapshot: computeExecutorSnapshot(),
      };
    }
    await queryDotComputers(auth).catch(() => {});
    if (dotInfo.dotId && environmentId) {
      try {
        const apiBase = resolveApiBase(env);
        const query = dotInfo.threadId ? `?expected_thread_id=${encodeURIComponent(dotInfo.threadId)}` : '';
        const res = await requestJson(
          `${apiBase}/tbo/${encodeURIComponent(dotInfo.dotId)}/computers/${encodeURIComponent(environmentId)}/disconnect${query}`,
          { method: 'POST', headers: buildAuthHeaders(auth, { json: true }) },
        );
        if (res.ok) {
          dotInfo = { ...dotInfo, dotAttached: false };
          emitChange();
          return {
            status: 'detached',
            message: `This PC was stopped and detached from ${dotInfo.dotName || 'Dot'}.`,
            snapshot: computeExecutorSnapshot(),
          };
        }
        emitChange();
        return {
          status: 'error',
          message: `Stopped the local PC executor, but detaching from ${dotInfo.dotName || 'Dot'} returned HTTP ${res.status}.`,
          snapshot: computeExecutorSnapshot(),
        };
      } catch {
        emitChange();
        return {
          status: 'error',
          message: 'Stopped the local PC executor, but could not reach Dot to detach this computer.',
          snapshot: computeExecutorSnapshot(),
        };
      }
    }
    emitChange();
    return {
      status: 'detached',
      message: 'This PC is disconnected and not attached to Dot.',
      snapshot: computeExecutorSnapshot(),
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    mutationEpoch += 1;
    readySpanId += 1;
    clearVerifiedAttachment();
    lastLookupNote = '';
    wantConnected = false;
    clearRestartTimer();
    const proc = child;
    child = null;
    activeAttempt = null;
    ready = false;
    retrying = false;
    readySince = null;
    if (proc) {
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    }
  }

  async function getBindingKey() {
    if (!lastAuthSummary.available || !accountIdentityHash || !dotInfo.dotId) return '';
    const installId = installationIdValue || await getInstallationId().catch(() => '');
    if (!installId) return '';
    return crypto.createHash('sha256')
      .update(['omp-desktop-dot-computer-v1', accountIdentityHash, installId, dotInfo.dotId].join('\0'))
      .digest('hex');
  }

  return {
    inspect,
    resumeAttached,
    start,
    attach,
    stop,
    detach,
    dispose,
    getBindingKey,
    getSnapshot: () => computeExecutorSnapshot(),
    isRunning: () => Boolean(child),
  };
}

module.exports = {
  PRODUCTION_API_BASE,
  PRODUCTION_REGISTRY_BASE,
  BUNDLED_CODEX_FALLBACK,
  resolveApiBase,
  resolveRegistryBase,
  findCodexExecutable,
  ensureInstallationId,
  parseRendezvousLine,
  formatDisplayName,
  createCodexRemoteHost,
};
