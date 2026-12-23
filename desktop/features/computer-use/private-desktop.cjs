'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_BINARIES = Object.freeze({
  xvfb: '/usr/bin/Xvfb',
  dbusDaemon: '/usr/bin/dbus-daemon',
  openbox: '/usr/bin/openbox',
  xterm: '/usr/bin/xterm',
});

const DEFAULT_BROWSER_CANDIDATES = Object.freeze([
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/firefox',
]);

const STRIP_ENV_KEYS = new Set([
  'WAYLAND_DISPLAY',
  'WAYLAND_SOCKET',
  'AT_SPI_BUS_ADDRESS',
  'SWAYSOCK',
  'HYPRLAND_INSTANCE_SIGNATURE',
  'NIRI_SOCKET',
  'DISPLAY',
  'XAUTHORITY',
  'DBUS_SESSION_BUS_ADDRESS',
  'DBUS_SESSION_BUS_PID',
  'DBUS_SESSION_BUS_WINDOWID',
  'XDG_RUNTIME_DIR',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_DESKTOP',
  'DESKTOP_SESSION',
  'GDK_BACKEND',
]);

function isExecutable(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSupervisorPath() {
  const local = path.join(__dirname, 'private-desktop-supervisor.cjs');
  if (String(__dirname).includes('app.asar') && process.resourcesPath) {
    const unpacked = path.join(
      process.resourcesPath,
      'app.asar.unpacked',
      'desktop',
      'features',
      'computer-use',
      'private-desktop-supervisor.cjs',
    );
    if (fs.existsSync(unpacked)) return unpacked;
  }
  return local;
}

function buildPrivateEnv(baseEnv, { home, userDataDir, display, xauthority, dbusAddress, runtimeDir }) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (typeof v !== 'string') continue;
    if (STRIP_ENV_KEYS.has(k)) continue;
    out[k] = v;
  }
  const xdgRoot = path.join(userDataDir, 'private-desktop', 'xdg');
  out.HOME = home;
  out.DISPLAY = display;
  out.XAUTHORITY = xauthority;
  out.DBUS_SESSION_BUS_ADDRESS = dbusAddress;
  out.XDG_RUNTIME_DIR = runtimeDir;
  out.XDG_CONFIG_HOME = path.join(xdgRoot, 'config');
  out.XDG_DATA_HOME = path.join(xdgRoot, 'data');
  out.XDG_CACHE_HOME = path.join(xdgRoot, 'cache');
  out.XDG_STATE_HOME = path.join(xdgRoot, 'state');
  out.XDG_SESSION_TYPE = 'x11';
  out.XDG_CURRENT_DESKTOP = 'openbox';
  out.XDG_SESSION_DESKTOP = 'openbox';
  out.DESKTOP_SESSION = 'openbox';
  out.GDK_BACKEND = 'x11';
  out.NO_AT_BRIDGE = '0';
  out.GSETTINGS_BACKEND = 'dconf';
  if (!out.PATH) out.PATH = '/usr/local/bin:/usr/bin:/bin';
  return out;
}

function createPrivateDesktop({
  userDataDir = '',
  env = process.env,
  platform = process.platform,
  executablePath = process.execPath,
  binaries = DEFAULT_BINARIES,
  browserCandidates = DEFAULT_BROWSER_CANDIDATES,
  onExit = () => {},
} = {}) {
  const home = (typeof env?.HOME === 'string' && path.isAbsolute(env.HOME)) ? env.HOME : os.homedir();
  const sharedFolder = path.join(home, 'OMP Desktop Files');
  const mergedBinaries = { ...DEFAULT_BINARIES, ...(binaries && typeof binaries === 'object' ? binaries : {}) };
  const candidates = Array.isArray(browserCandidates) ? browserCandidates : DEFAULT_BROWSER_CANDIDATES;

  let child = null;
  let startPromise = null;
  let stopping = false;
  let state = {
    running: false,
    display: '',
    browser: null,
    sharedFolder,
    error: '',
    env: null,
  };

  function availability() {
    if (platform !== 'linux') {
      return { supported: false, missing: ['linux'], browser: null, sharedFolder };
    }
    const missing = [];
    for (const [label, bin] of [
      ['xvfb', mergedBinaries.xvfb],
      ['dbus-daemon', mergedBinaries.dbusDaemon],
      ['openbox', mergedBinaries.openbox],
      ['xterm', mergedBinaries.xterm],
    ]) {
      if (!isExecutable(bin)) missing.push(label);
    }
    const browserBin = candidates.find(candidate => isExecutable(candidate)) || null;
    return {
      supported: missing.length === 0,
      missing,
      browser: browserBin ? path.basename(browserBin) : null,
      sharedFolder,
    };
  }

  function status() {
    return {
      running: state.running,
      display: state.display,
      browser: state.browser,
      sharedFolder: state.sharedFolder,
      error: state.error,
    };
  }

  async function start() {
    if (state.running && state.env) {
      return {
        ok: true,
        env: { ...state.env },
        display: state.display,
        sharedFolder: state.sharedFolder,
        browser: state.browser,
      };
    }
    if (startPromise) return startPromise;

    startPromise = (async () => {
      const avail = availability();
      if (!avail.supported) {
        const message = platform !== 'linux'
          ? 'Private desktop is available only on Linux.'
          : `Private desktop requires missing dependencies: ${avail.missing.join(', ')}.`;
        state = { running: false, display: '', browser: avail.browser, sharedFolder, error: message, env: null };
        return { ok: false, message };
      }
      if (!userDataDir || !path.isAbsolute(userDataDir)) {
        const message = 'Private desktop requires an absolute userDataDir.';
        state = { running: false, display: '', browser: avail.browser, sharedFolder, error: message, env: null };
        return { ok: false, message };
      }

      const supervisorScript = resolveSupervisorPath();
      const supEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' };
      const proc = spawn(executablePath, [supervisorScript], {
        env: supEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      child = proc;
      stopping = false;

      const ready = await new Promise(resolve => {
        let settled = false;
        let buffer = '';
        const finish = value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => {
          finish({ ok: false, message: 'Private desktop supervisor timed out during startup.' });
        }, 15_000);
        timer.unref?.();

        proc.stdout.setEncoding('utf8');
        proc.stdout.on('data', chunk => {
          buffer += chunk;
          const nl = buffer.indexOf('\n');
          if (nl === -1) return;
          const line = buffer.slice(0, nl);
          try {
            finish(JSON.parse(line));
          } catch {
            finish({ ok: false, message: 'Private desktop supervisor returned invalid startup output.' });
          }
        });
        proc.once('error', err => {
          finish({ ok: false, message: err?.message || 'Could not start private desktop supervisor.' });
        });
        proc.once('exit', (code, signal) => {
          finish({ ok: false, message: `Private desktop supervisor exited before ready (${code ?? signal ?? 'unknown'}).` });
        });

        try {
          proc.stdin.write(JSON.stringify({
            userDataDir,
            home,
            sharedFolder,
            binaries: mergedBinaries,
            browserCandidates: candidates,
          }) + '\n');
        } catch (err) {
          finish({ ok: false, message: err?.message || 'Could not configure private desktop supervisor.' });
        }
      });

      if (!ready || ready.ok !== true) {
        const message = ready?.message || 'Failed to start private desktop.';
        try { proc.stdin?.end?.(); } catch { /* ignore */ }
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        if (child === proc) child = null;
        state = { running: false, display: '', browser: avail.browser, sharedFolder, error: message, env: null };
        return { ok: false, message };
      }

      const privateEnv = buildPrivateEnv(env, {
        home,
        userDataDir,
        display: ready.display,
        xauthority: ready.xauthority,
        dbusAddress: ready.dbusAddress,
        runtimeDir: ready.runtimeDir,
      });

      state = {
        running: true,
        display: ready.display,
        browser: ready.browser || null,
        sharedFolder: ready.sharedFolder || sharedFolder,
        error: '',
        env: privateEnv,
      };

      proc.once('exit', (code, signal) => {
        if (child === proc) child = null;
        const wasRunning = state.running;
        const unexpected = wasRunning && !stopping;
        state = {
          running: false,
          display: '',
          browser: state.browser,
          sharedFolder: state.sharedFolder,
          error: unexpected ? `Private desktop exited unexpectedly (${code ?? signal ?? 'unknown'}).` : '',
          env: null,
        };
        if (unexpected) {
          try { onExit(new Error(state.error)); } catch { /* ignore */ }
        }
      });

      return {
        ok: true,
        env: { ...privateEnv },
        display: state.display,
        sharedFolder: state.sharedFolder,
        browser: state.browser,
      };
    })().finally(() => {
      startPromise = null;
    });

    return startPromise;
  }

  async function stop() {
    stopping = true;
    const proc = child;
    child = null;
    state = {
      running: false,
      display: '',
      browser: state.browser,
      sharedFolder: state.sharedFolder,
      error: '',
      env: null,
    };
    if (!proc) return;
    await new Promise(resolve => {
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
      }, 3000);
      killTimer.unref?.();
      proc.once('exit', done);
      proc.once('close', done);
      try { proc.stdin?.end?.(); } catch { /* ignore */ }
      try { proc.kill('SIGTERM'); } catch { done(); }
    });
  }

  function dispose() {
    void stop();
  }

  return {
    availability,
    start,
    stop,
    status,
    dispose,
  };
}

module.exports = {
  DEFAULT_BINARIES,
  DEFAULT_BROWSER_CANDIDATES,
  createPrivateDesktop,
  buildPrivateEnv,
};
