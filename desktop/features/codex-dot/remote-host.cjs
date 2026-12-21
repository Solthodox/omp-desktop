'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { readCodexAuth } = require('../settings/codex-auth.cjs');

const DEFAULT_TIMEOUT_MS = 6000;
const PAIR_TIMEOUT_MS = 12000;
const BUNDLED_CODEX_FALLBACK = '/opt/codex-desktop/resources/codex';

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

function runCommand(command, args, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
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

function parseJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // Some CLI builds print log lines before the final JSON line.
    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* ignore */ }
    }
    return null;
  }
}

function redactHome(value, env = process.env) {
  if (typeof value !== 'string' || !value) return '';
  const home = (typeof env?.HOME === 'string' && env.HOME) ? env.HOME : os.homedir();
  if (home && value.startsWith(home)) return '~' + value.slice(home.length);
  return value;
}

function sanitizeVersion(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value.replace(/[^\w.+:~ -]/g, '').trim();
  return cleaned.slice(0, 64);
}

async function checkSystemdRemoteOwner({ env = process.env, platform = process.platform, runner = runCommand } = {}) {
  if (platform !== 'linux') return false;
  if (env?.OMP_DESKTOP_CODEX_SKIP_SYSTEMD === '1') return false;
  const result = await runner('systemctl', ['--user', 'is-active', 'codex-remote-control.service'], {
    env,
    timeoutMs: 2000,
  });
  return result.ok && result.stdout.trim() === 'active';
}

function extractPairingCode(parsed, rawStdout) {
  if (parsed) {
    for (const key of ['code', 'pairingCode', 'pairing_code', 'token', 'pin']) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) {
        return {
          code: parsed[key].trim().slice(0, 128),
          expiresAt: typeof parsed.expiresAt === 'string' ? parsed.expiresAt
            : typeof parsed.expires_at === 'string' ? parsed.expires_at
            : '',
          url: typeof parsed.url === 'string' && /^https:\/\/[A-Za-z0-9.-]+/.test(parsed.url) ? parsed.url.slice(0, 512) : '',
        };
      }
    }
  }
  const match = String(rawStdout || '').match(/\b([A-Z0-9]{4}(?:-[A-Z0-9]{4}){1,3}|[0-9]{6,8})\b/);
  if (match) return { code: match[1], expiresAt: '', url: '' };
  return null;
}

function createCodexRemoteHost({
  env = process.env,
  platform = process.platform,
  fallbackPath = BUNDLED_CODEX_FALLBACK,
  runner = runCommand,
} = {}) {
  let startedByDesktop = false;
  let enabledRemoteInSession = false;

  async function inspect() {
    const auth = await readCodexAuth({ env });
    // Never forward tokens, account IDs, or raw file paths to the renderer.
    const authSummary = {
      available: auth.available === true,
      status: auth.available ? 'ready' : (auth.reason || 'error'),
      planType: auth.available && auth.planType ? auth.planType : null,
      message: auth.available
        ? `Codex sign-in ready${auth.planType ? ` (${auth.planType})` : ''}.`
        : (auth.message || 'Codex sign-in is unavailable.'),
    };

    const cli = await findCodexExecutable({ env, fallbackPath });
    if (!cli) {
      startedByDesktop = false;
      enabledRemoteInSession = false;
      return {
        auth: authSummary,
        cli: { available: false, source: null, version: '' },
        daemon: {
          state: 'unavailable',
          running: false,
          remoteControlEnabled: false,
          owner: 'none',
          socketLabel: '',
          appServerVersion: '',
          message: 'No installed `codex` CLI was found. Install Codex CLI or Codex Desktop to connect this PC to Dot.',
        },
      };
    }

    const [versionProbe, daemonProbe, systemdActive] = await Promise.all([
      runner(cli.path, ['--version'], { env, timeoutMs: DEFAULT_TIMEOUT_MS }),
      runner(cli.path, ['app-server', 'daemon', 'version'], { env, timeoutMs: DEFAULT_TIMEOUT_MS }),
      checkSystemdRemoteOwner({ env, platform, runner }),
    ]);

    const cliVersion = sanitizeVersion(versionProbe.ok ? versionProbe.stdout.split(/\r?\n/)[0] : '');
    const daemonJson = parseJsonObject(daemonProbe.stdout);
    const daemonStatus = typeof daemonJson?.status === 'string' ? daemonJson.status.toLowerCase() : '';
    const running = daemonStatus === 'running' || systemdActive;
    if (!running) {
      startedByDesktop = false;
      enabledRemoteInSession = false;
    }

    // `codex app-server daemon version` may omit `remoteControlEnabled` when an
    // older managed daemon (or non-remote-control daemon) is running. Treat
    // remote control as active only when explicitly reported true, owned by
    // `codex-remote-control.service`, or explicitly started/enabled in this session.
    const reportedRemote = typeof daemonJson?.remoteControlEnabled === 'boolean'
      ? daemonJson.remoteControlEnabled
      : (typeof daemonJson?.remote_control_enabled === 'boolean'
        ? daemonJson.remote_control_enabled
        : null);
    const remoteControlEnabled = running && (
      systemdActive ||
      reportedRemote === true ||
      (reportedRemote === null && enabledRemoteInSession)
    );

    let owner = 'none';
    if (systemdActive) owner = 'systemd';
    else if (running) owner = startedByDesktop ? 'omp-desktop' : 'external';

    const socketLabel = redactHome(typeof daemonJson?.socketPath === 'string' ? daemonJson.socketPath : '', env);
    const appServerVersion = sanitizeVersion(daemonJson?.appServerVersion || daemonJson?.managedCodexVersion || '');

    let state = 'stopped';
    if (running && remoteControlEnabled) state = 'running';
    else if (running) state = 'running-no-remote';

    let message;
    if (systemdActive) {
      message = 'Local PC remote host is active via the user systemd service (`codex-remote-control.service`). Dot can reach this PC even while Codex Desktop is closed.';
    } else if (running && remoteControlEnabled && owner === 'omp-desktop') {
      message = 'Local PC remote host is active (enabled from OMP Desktop). Dot can reach this PC even while Codex Desktop is closed.';
    } else if (running && remoteControlEnabled) {
      message = 'Local PC remote host is active (managed by Codex Desktop or CLI). OMP Desktop will not start a competing daemon.';
    } else if (running) {
      const verNote = appServerVersion ? ` (running ${appServerVersion})` : '';
      message = `A Codex app-server daemon is running${verNote}, but remote control is not confirmed enabled. Click Enable remote control to expose this PC to Dot without keeping Codex Desktop open.`;
    } else if (!authSummary.available) {
      message = 'Sign in with Codex Desktop or `codex login` before connecting this PC to Dot.';
    } else {
      message = 'Local PC remote host is stopped. Start it here so Dot can reach this PC without keeping Codex Desktop open.';
    }

    return {
      auth: authSummary,
      cli: { available: true, source: cli.source, version: cliVersion },
      daemon: {
        state,
        running,
        remoteControlEnabled,
        owner,
        socketLabel,
        appServerVersion,
        message,
      },
    };
  }

  async function start() {
    const before = await inspect();
    if (!before.cli.available) {
      return { status: 'unavailable', message: before.daemon.message, snapshot: before };
    }
    if (!before.auth.available) {
      return { status: 'auth-required', message: before.auth.message, snapshot: before };
    }
    if (before.daemon.running && before.daemon.remoteControlEnabled) {
      return {
        status: 'already-running',
        owner: before.daemon.owner,
        message: before.daemon.message,
        snapshot: before,
      };
    }
    const cli = await findCodexExecutable({ env, fallbackPath });
    if (!cli) {
      return { status: 'unavailable', message: 'Could not locate the installed `codex` CLI.', snapshot: before };
    }

    // If a managed app-server daemon is already running without remote control,
    // ask the installed CLI to enable remote control on that existing daemon
    // rather than spawning a competing instance.
    let res;
    if (before.daemon.running && !before.daemon.remoteControlEnabled) {
      res = await runner(cli.path, ['app-server', 'daemon', 'enable-remote-control'], {
        env,
        timeoutMs: PAIR_TIMEOUT_MS,
      });
      if (res.ok) enabledRemoteInSession = true;
    } else {
      res = await runner(cli.path, ['remote-control', 'start', '--json'], {
        env,
        timeoutMs: PAIR_TIMEOUT_MS,
      });
      if (res.ok) {
        startedByDesktop = true;
        enabledRemoteInSession = true;
      }
    }

    const parsed = parseJsonObject(res.stdout);
    const parsedStatus = typeof parsed?.status === 'string' ? parsed.status.toLowerCase() : '';
    const after = await inspect();

    if (parsedStatus === 'unsupported') {
      enabledRemoteInSession = false;
      const refreshed = await inspect();
      return {
        status: 'error',
        message: 'The currently running Codex daemon version does not support remote control. Stop it first, then click Start remote host (or update the daemon via `codex app-server daemon update`).',
        snapshot: refreshed,
      };
    }

    if (!res.ok && !after.daemon.remoteControlEnabled) {
      return {
        status: 'error',
        message: res.timedOut
          ? 'Enabling the Codex remote-control host timed out.'
          : 'Could not enable remote control on the installed `codex` daemon. If an older daemon is running, stop it first and start again.',
        snapshot: after,
      };
    }

    return {
      status: 'started',
      message: 'Local PC remote host is enabled. Dot can now reach this PC without Codex Desktop open (pair once with a code if this PC is not yet attached to your Dot).',
      snapshot: after,
    };
  }

  async function stop() {
    const before = await inspect();
    if (!before.cli.available) {
      return { status: 'unavailable', message: before.daemon.message, snapshot: before };
    }
    if (!before.daemon.running) {
      startedByDesktop = false;
      enabledRemoteInSession = false;
      return { status: 'stopped', message: 'Local PC remote host is already stopped.', snapshot: before };
    }
    if (before.daemon.owner === 'systemd') {
      return {
        status: 'refused-systemd',
        message: 'This remote host is managed by `codex-remote-control.service`. Stop it with `systemctl --user stop codex-remote-control.service`.',
        snapshot: before,
      };
    }
    const cli = await findCodexExecutable({ env, fallbackPath });
    if (!cli) {
      return { status: 'unavailable', message: 'Could not locate the installed `codex` CLI.', snapshot: before };
    }
    const res = await runner(cli.path, ['remote-control', 'stop', '--json'], { env, timeoutMs: PAIR_TIMEOUT_MS });
    startedByDesktop = false;
    enabledRemoteInSession = false;
    const after = await inspect();
    if (!res.ok && after.daemon.running) {
      return {
        status: 'error',
        message: res.timedOut
          ? 'Stopping the Codex remote-control host timed out.'
          : 'Could not stop the Codex remote-control host.',
        snapshot: after,
      };
    }
    return { status: 'stopped', message: 'Local PC remote host stopped.', snapshot: after };
  }

  async function pair() {
    const before = await inspect();
    if (!before.cli.available) {
      return { status: 'unavailable', message: before.daemon.message, snapshot: before };
    }
    if (!before.auth.available) {
      return { status: 'auth-required', message: before.auth.message, snapshot: before };
    }
    if (!before.daemon.running || !before.daemon.remoteControlEnabled) {
      return {
        status: 'not-running',
        message: 'Start or enable the local PC remote host before creating a pairing code.',
        snapshot: before,
      };
    }
    const cli = await findCodexExecutable({ env, fallbackPath });
    if (!cli) {
      return { status: 'unavailable', message: 'Could not locate the installed `codex` CLI.', snapshot: before };
    }
    const res = await runner(cli.path, ['remote-control', 'pair', '--json'], { env, timeoutMs: PAIR_TIMEOUT_MS });
    const parsed = parseJsonObject(res.stdout);
    const pairing = extractPairingCode(parsed, res.stdout);
    if (!res.ok || !pairing) {
      return {
        status: 'error',
        message: res.timedOut
          ? 'Creating a pairing code timed out.'
          : 'Could not create a pairing code from the installed `codex` CLI.',
        snapshot: before,
      };
    }
    return {
      status: 'paired',
      pairing,
      message: 'Short-lived pairing code generated. Enter it in ChatGPT / Dot on your phone or clear it when done.',
      snapshot: before,
    };
  }

  return {
    inspect,
    start,
    stop,
    pair,
    wasStartedByDesktop: () => startedByDesktop,
  };
}

module.exports = {
  BUNDLED_CODEX_FALLBACK,
  findCodexExecutable,
  parseJsonObject,
  extractPairingCode,
  createCodexRemoteHost,
};
