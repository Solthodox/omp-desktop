'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUTS = Object.freeze({
  list: 10000,
  status: 10000,
  start: 190000,
  stop: 15000,
  wait: 190000,
  poll: 500,
});

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// The local-llm README documents that these full-context profiles do not fit
// alongside the desktop on a 14 GiB laptop. Use the documented laptop-safe
// contexts unless the caller already supplied LLM_CTX explicitly.
const SAFE_START_CONTEXT = Object.freeze({ qwen3: 32768, heretic: 32768, r1: 16384 });

const ERROR_FALLBACK = 'The local llama.cpp command did not complete.';

function cleanDetail(value, max = 600) {
  const text = String(value ?? '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function errorMessage(error) {
  const detail = cleanDetail(error?.stderr) || cleanDetail(error?.stdout) || cleanDetail(error?.message) || ERROR_FALLBACK;
  return detail;
}

function defaultExec(command, args, { cwd, env, timeout }) {
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      cwd, env, timeout, shell: false, windowsHide: true, maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}

async function executableFile(file, statImpl = fsp.stat) {
  try {
    const info = await statImpl(file);
    return info.isFile() ? (info.mode & 0o111) !== 0 : false;
  } catch {
    return false;
  }
}

function candidateRoots(env = process.env, home = os.homedir()) {
  const roots = [];
  if (typeof env.OMP_DESKTOP_LLAMA_ROOT === 'string' && env.OMP_DESKTOP_LLAMA_ROOT.trim()) {
    roots.push(path.resolve(env.OMP_DESKTOP_LLAMA_ROOT.trim()));
  }
  roots.push(
    path.join(home, 'Documentos', 'local-llm'),
    path.join(home, 'Documents', 'local-llm'),
    path.join(home, 'local-llm'),
    path.join(home, 'cppllama'),
  );
  return [...new Set(roots)];
}

async function resolveLlamaRoot({ env = process.env, home = os.homedir(), statImpl = fsp.stat } = {}) {
  for (const root of candidateRoots(env, home)) {
    if (await executableFile(path.join(root, 'bin', 'llm'), statImpl)) return root;
  }
  return undefined;
}

function parseList(text) {
  const models = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^MODEL\s+ALIAS\s+PORT\s+CTX\s+FILE\b/.test(line)) continue;
    const match = /^(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+(\S.*)$/.exec(line);
    if (!match) continue;
    const [, key, alias, portText, contextText, file] = match;
    if (!KEY_RE.test(key) || !ALIAS_RE.test(alias)) continue;
    const port = Number(portText);
    const contextWindow = Number(contextText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!Number.isInteger(contextWindow) || contextWindow < 1) continue;
    if (seen.has(key) || seen.has(alias)) continue;
    if (/[\u0000-\u001f\u007f]/.test(file)) continue;
    seen.add(key);
    seen.add(alias);
    models.push({
      key,
      alias,
      port,
      contextWindow,
      modelFile: path.basename(file),
    });
  }
  return models;
}

function parseStatus(text) {
  const states = new Map();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const running = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63}): running \(pid (\d+)\) http:\/\/127\.0\.0\.1:(\d+)\/v1 \[healthy\]$/.exec(line);
    if (running) {
      const port = Number(running[3]);
      if (port < 1 || port > 65535) continue;
      states.set(running[1], {
        state: 'running', pid: Number(running[2]), port,
        url: `http://127.0.0.1:${port}/v1`, healthy: true,
      });
      continue;
    }
    const loading = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63}): (starting(?:\/loading)?) \(pid (\d+)\) http:\/\/127\.0\.0\.1:(\d+)\/v1$/.exec(line);
    if (loading) {
      const port = Number(loading[4]);
      if (port < 1 || port > 65535) continue;
      states.set(loading[1], {
        state: 'starting', pid: Number(loading[3]), port,
        url: `http://127.0.0.1:${port}/v1`, healthy: false,
      });
      continue;
    }
    const stopped = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63}): stopped$/.exec(line);
    if (stopped) {
      states.set(stopped[1], { state: 'stopped', pid: null, port: null, url: '', healthy: false });
    }
  }
  return states;
}

function unavailable(message, root) {
  return {
    status: 'unavailable', available: false, models: [], active: [],
    ...(root ? { root } : {}), message,
  };
}

function createLlamaManager(options = {}) {
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const exec = options.exec || defaultExec;
  const statImpl = options.statImpl || fsp.stat;
  const delay = options.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const listTtl = options.listTtl ?? 10000;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...(options.timeouts || {}) };
  let configuredRoot = options.root ? path.resolve(options.root) : null;
  let catalog;
  let catalogAt = 0;
  let busy = null;
  let pendingStatus = null;

  async function root() {
    if (!configuredRoot) configuredRoot = await resolveLlamaRoot({ env, home, statImpl }) || '';
    if (!configuredRoot) return null;
    if (!(await executableFile(path.join(configuredRoot, 'bin', 'llm'), statImpl))) return null;
    return configuredRoot;
  }

  async function run(rootPath, args, timeout, envOverride) {
    return exec(path.join(rootPath, 'bin', 'llm'), args, {
      cwd: rootPath, env: envOverride || env, timeout,
    });
  }

  async function readModels(rootPath, refresh = false) {
    if (!refresh && catalog && Date.now() - catalogAt < listTtl) return catalog;
    const { stdout } = await run(rootPath, ['list'], timeouts.list);
    const models = parseList(stdout);
    if (!models.length) throw new Error('llm list did not report any local models.');
    catalog = models;
    catalogAt = Date.now();
    return catalog;
  }

  async function readStatuses(rootPath) {
    const { stdout } = await run(rootPath, ['status'], timeouts.status);
    return parseStatus(stdout);
  }

  async function snapshot({ refresh = false } = {}) {
    const rootPath = await root();
    if (!rootPath) return unavailable('No local llama.cpp setup was found (expected ~/Documentos/local-llm/bin/llm).');
    try {
      const models = await readModels(rootPath, refresh);
      const states = await readStatuses(rootPath);
      const decorated = models.map(model => {
        const state = states.get(model.key);
        const safe = SAFE_START_CONTEXT[model.key];
        return {
          ...model,
          serveContextWindow: safe ? Math.min(model.contextWindow, safe) : model.contextWindow,
          state: state?.state || 'stopped',
          pid: state?.state && state.state !== 'stopped' ? state.pid : null,
          url: state?.url || `http://127.0.0.1:${model.port}/v1`,
          healthy: state?.state === 'running',
        };
      });
      return {
        status: 'ready', available: true, root: rootPath,
        models: decorated,
        active: decorated.filter(model => model.state !== 'stopped').map(model => model.key),
        updatedAt: Date.now(),
      };
    } catch (error) {
      return unavailable(errorMessage(error), rootPath);
    }
  }

  async function requireModel(rootPath, key, refresh = false) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) return { error: 'Unknown local llama model.' };
    let models;
    try { models = await readModels(rootPath, refresh); }
    catch (error) { return { error: errorMessage(error) }; }
    const model = models.find(item => item.key === key);
    return model ? { model } : { error: 'Unknown local llama model.' };
  }

  async function waitUntilHealthy(rootPath, key, state) {
    const started = Date.now();
    let latest = state;
    let polls = 0;
    while (Date.now() - started < timeouts.wait) {
      const target = latest?.models?.find(item => item.key === key);
      if (target?.state === 'running' && target.healthy) return { ok: true, snapshot: latest };
      if (target?.state === 'stopped' && polls >= 2) {
        return { ok: false, message: 'The local model stopped before it became ready.', snapshot: latest };
      }
      await delay(timeouts.poll);
      latest = await snapshot();
      polls += 1;
      if (!latest.available) return { ok: false, message: latest.message || ERROR_FALLBACK };
    }
    return { ok: false, message: `${key} did not become ready in time.`, snapshot: latest };
  }

  async function stopInternal(rootPath, key) {
    await run(rootPath, ['stop', key], timeouts.stop);
  }

  function readStatus() {
    if (busy) return snapshot();
    if (pendingStatus) return pendingStatus;
    const task = snapshot();
    pendingStatus = task;
    return task.finally(() => {
      if (pendingStatus === task) pendingStatus = null;
    });
  }

  async function start(key, { replace = false } = {}) {
    if (busy) return { status: 'unavailable', message: 'Another local llama model operation is already in progress.' };
    const rootPath = await root();
    if (!rootPath) return unavailable('No local llama.cpp setup was found (expected ~/Documentos/local-llm/bin/llm).');
    pendingStatus = null;
    busy = 'start';
    try {
      const checked = await requireModel(rootPath, key);
      if (checked.error) return { status: 'unavailable', message: checked.error };
      const current = await snapshot();
      if (!current.available) return current;
      const target = current.models.find(model => model.key === key);
      if (!target) return { status: 'unavailable', message: 'Unknown local llama model.' };
      if (target.state === 'running' && target.healthy) {
        return { status: 'ready', already: true, snapshot: current };
      }
      if (target.state === 'starting') {
        const waited = await waitUntilHealthy(rootPath, key, current);
        return waited.ok
          ? { status: 'ready', snapshot: waited.snapshot }
          : { status: 'error', message: waited.message, snapshot: await snapshot() };
      }
      const others = current.models.filter(model => model.key !== key && model.state !== 'stopped');
      if (others.length && !replace) {
        return {
          status: 'unavailable',
          message: `${others[0].alias} is already serving. Stop it before starting ${target.alias}.`,
          snapshot: current,
        };
      }
      for (const other of others) await stopInternal(rootPath, other.key);
      const startEnv = { ...env };
      if (!startEnv.LLM_CTX) {
        const safe = SAFE_START_CONTEXT[key];
        if (safe && safe < target.contextWindow) startEnv.LLM_CTX = String(safe);
      }
      let result;
      try {
        result = await run(rootPath, ['start', key], timeouts.start, startEnv);
      } catch (error) {
        return { status: 'error', message: errorMessage(error), snapshot: await snapshot() };
      }
      const detail = cleanDetail(result?.stdout);
      let latest = await snapshot();
      const ready = latest.models?.find(model => model.key === key);
      if (!(ready?.state === 'running' && ready.healthy)) {
        const waited = await waitUntilHealthy(rootPath, key, latest);
        if (!waited.ok) {
          return { status: 'error', message: detail || waited.message, snapshot: waited.snapshot || latest };
        }
        latest = waited.snapshot;
      }
      return { status: 'ready', snapshot: latest };
    } finally {
      busy = null;
      pendingStatus = null;
    }
  }

  async function stop(key) {
    if (busy) return { status: 'unavailable', message: 'Another local llama model operation is already in progress.' };
    const rootPath = await root();
    if (!rootPath) return unavailable('No local llama.cpp setup was found (expected ~/Documentos/local-llm/bin/llm).');
    pendingStatus = null;
    busy = 'stop';
    try {
      const checked = await requireModel(rootPath, key);
      if (checked.error) return { status: 'unavailable', message: checked.error };
      try {
        await run(rootPath, ['stop', key], timeouts.stop);
      } catch (error) {
        return { status: 'error', message: errorMessage(error), snapshot: await snapshot() };
      }
      return { status: 'ready', snapshot: await snapshot() };
    } finally {
      busy = null;
      pendingStatus = null;
    }
  }

  async function refresh() {
    pendingStatus = null;
    catalog = undefined;
    catalogAt = 0;
    try {
      return await snapshot({ refresh: true });
    } finally {
      pendingStatus = null;
    }
  }

  return { snapshot, readStatus, refresh, start, stop, root: () => root().then(value => value || null) };
}

module.exports = {
  createLlamaManager,
  resolveLlamaRoot,
  parseList,
  parseStatus,
  candidateRoots,
  cleanDetail,
  SAFE_START_CONTEXT,
};
