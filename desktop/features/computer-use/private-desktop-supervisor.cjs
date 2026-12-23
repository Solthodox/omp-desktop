'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const STRIP_ENV_KEYS = [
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
];

let cleaningUp = false;
let runtimeDir = '';
let logFd = null;
const children = [];

function emit(payload) {
  try {
    process.stdout.write(JSON.stringify(payload) + '\n');
  } catch { /* ignore */ }
}

function writeXauthority(filePath) {
  function field(bytes) {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(bytes.length, 0);
    return Buffer.concat([len, bytes]);
  }
  const data = Buffer.concat([
    Buffer.from([255, 255]),
    field(Buffer.alloc(0)),
    field(Buffer.alloc(0)),
    field(Buffer.from('MIT-MAGIC-COOKIE-1')),
    field(randomBytes(16)),
  ]);
  fs.writeFileSync(filePath, data, { mode: 0o600 });
}

function isDisplayFree(num) {
  const lockPath = `/tmp/.X${num}-lock`;
  const sockPath = `/tmp/.X11-unix/X${num}`;
  return !fs.existsSync(lockPath) && !fs.existsSync(sockPath);
}

function buildBaseChildEnv({ home, userDataDir, runtime, display, xauthority, dbusAddress }) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== 'string') continue;
    if (STRIP_ENV_KEYS.includes(k)) continue;
    env[k] = v;
  }
  const xdgRoot = path.join(userDataDir, 'private-desktop', 'xdg');
  const dirs = ['config', 'data', 'cache', 'state'];
  for (const d of dirs) {
    fs.mkdirSync(path.join(xdgRoot, d), { recursive: true, mode: 0o700 });
  }
  env.HOME = home;
  env.DISPLAY = display;
  env.XAUTHORITY = xauthority;
  if (dbusAddress) env.DBUS_SESSION_BUS_ADDRESS = dbusAddress;
  env.XDG_RUNTIME_DIR = runtime;
  env.XDG_CONFIG_HOME = path.join(xdgRoot, 'config');
  env.XDG_DATA_HOME = path.join(xdgRoot, 'data');
  env.XDG_CACHE_HOME = path.join(xdgRoot, 'cache');
  env.XDG_STATE_HOME = path.join(xdgRoot, 'state');
  env.XDG_SESSION_TYPE = 'x11';
  env.XDG_CURRENT_DESKTOP = 'openbox';
  env.XDG_SESSION_DESKTOP = 'openbox';
  env.DESKTOP_SESSION = 'openbox';
  env.GDK_BACKEND = 'x11';
  env.NO_AT_BRIDGE = '0';
  env.GSETTINGS_BACKEND = 'dconf';
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  return env;
}

function killGroup(pid, signal) {
  if (!pid || pid <= 0) return;
  try { process.kill(-pid, signal); } catch {
    try { process.kill(pid, signal); } catch { /* already gone */ }
  }
}

async function cleanupAndExit(code) {
  if (cleaningUp) return;
  cleaningUp = true;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    killGroup(children[i].pid, 'SIGTERM');
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const alive = children.some(c => {
      if (!c.pid || c.exited) return false;
      try { process.kill(c.pid, 0); return true; } catch { return false; }
    });
    if (!alive) break;
    await new Promise(r => setTimeout(r, 50));
  }
  for (let i = children.length - 1; i >= 0; i -= 1) {
    killGroup(children[i].pid, 'SIGKILL');
  }
  if (logFd !== null) {
    try { fs.closeSync(logFd); } catch { /* ignore */ }
    logFd = null;
  }
  if (runtimeDir) {
    try { fs.rmSync(runtimeDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exit(code);
}

function spawnManaged(name, command, args, { env, cwd, required = true } = {}) {
  const stdio = logFd !== null ? ['ignore', logFd, logFd] : 'ignore';
  const child = spawn(command, args, {
    env,
    cwd: cwd || undefined,
    detached: true,
    stdio,
  });
  const entry = { name, child, pid: child.pid, exited: false, exitCode: null, required };
  children.push(entry);
  child.once('exit', (code, signal) => {
    entry.exited = true;
    entry.exitCode = code ?? (signal ? 1 : 0);
    if (!cleaningUp && entry.required && entry.armed) {
      void cleanupAndExit(1);
    }
  });
  child.once('error', () => {
    entry.exited = true;
    entry.exitCode = 1;
    if (!cleaningUp && entry.required && entry.armed) {
      void cleanupAndExit(1);
    }
  });
  return entry;
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isExecutable(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function startDesktop(config) {
  const userDataDir = typeof config?.userDataDir === 'string' && path.isAbsolute(config.userDataDir)
    ? config.userDataDir : '';
  const home = typeof config?.home === 'string' && path.isAbsolute(config.home)
    ? config.home : '';
  const sharedFolder = typeof config?.sharedFolder === 'string' && path.isAbsolute(config.sharedFolder)
    ? config.sharedFolder : (home ? path.join(home, 'OMP Desktop Files') : '');
  const binaries = config?.binaries && typeof config.binaries === 'object' ? config.binaries : {};
  const browserCandidates = Array.isArray(config?.browserCandidates) ? config.browserCandidates : [];

  if (!userDataDir || !home || !sharedFolder) {
    throw new Error('Invalid private desktop configuration.');
  }

  // Ensure shared folder exists as a directory
  try {
    const stat = fs.statSync(sharedFolder);
    if (!stat.isDirectory()) {
      throw new Error(`Shared folder path exists but is not a directory: ${sharedFolder}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fs.mkdirSync(sharedFolder, { recursive: true });
    } else {
      throw err;
    }
  }

  const baseDir = path.join(userDataDir, 'private-desktop');
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  runtimeDir = path.join(baseDir, 'runtime');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });

  const logPath = path.join(runtimeDir, 'children.log');
  logFd = fs.openSync(logPath, 'w', 0o600);

  const xauthority = path.join(runtimeDir, 'xauthority');
  writeXauthority(xauthority);

  const xvfbBin = binaries.xvfb;
  const dbusBin = binaries.dbusDaemon;
  const openboxBin = binaries.openbox;
  const xtermBin = binaries.xterm;

  for (const [label, bin] of [['Xvfb', xvfbBin], ['dbus-daemon', dbusBin], ['openbox', openboxBin], ['xterm', xtermBin]]) {
    if (!isExecutable(bin)) {
      throw new Error(`Required private desktop binary is missing or not executable: ${label}`);
    }
  }

  // 1. Launch Xvfb on a free display in :90..:109
  let display = '';
  let xvfbEntry = null;
  for (let num = 90; num <= 109; num += 1) {
    if (!isDisplayFree(num)) continue;
    const candidate = `:${num}`;
    const env = buildBaseChildEnv({ home, userDataDir, runtime: runtimeDir, display: candidate, xauthority, dbusAddress: '' });
    const entry = spawnManaged('xvfb', xvfbBin, [
      candidate, '-screen', '0', '1440x900x24', '-nolisten', 'tcp', '-auth', xauthority, '-noreset',
    ], { env, required: true });
    await waitMs(300);
    if (!entry.exited) {
      display = candidate;
      xvfbEntry = entry;
      xvfbEntry.armed = true;
      break;
    }
    const idx = children.indexOf(entry);
    if (idx >= 0) children.splice(idx, 1);
  }
  if (!display || !xvfbEntry) {
    throw new Error('Could not start Xvfb on displays :90 through :109.');
  }

  // 2. Launch dbus-daemon
  const busPath = path.join(runtimeDir, 'bus');
  const dbusAddress = `unix:path=${busPath}`;
  const childEnv = buildBaseChildEnv({ home, userDataDir, runtime: runtimeDir, display, xauthority, dbusAddress });
  const dbusEntry = spawnManaged('dbus-daemon', dbusBin, [
    '--session', '--nofork', '--nopidfile', `--address=${dbusAddress}`,
  ], { env: childEnv, required: true });
  await waitMs(150);
  if (dbusEntry.exited) {
    throw new Error('Private desktop dbus-daemon exited during startup.');
  }
  dbusEntry.armed = true;

  // 3. Launch openbox
  const openboxEntry = spawnManaged('openbox', openboxBin, ['--sm-disable'], { env: childEnv, required: true });
  await waitMs(150);
  if (openboxEntry.exited) {
    throw new Error('Private desktop openbox exited during startup.');
  }
  openboxEntry.armed = true;

  // 4. Launch xterm
  const xtermEntry = spawnManaged('xterm', xtermBin, ['-title', 'OMP private desktop', '-e', '/bin/bash'], {
    env: childEnv, cwd: sharedFolder, required: true,
  });
  await waitMs(100);
  if (xtermEntry.exited) {
    throw new Error('Private desktop xterm exited during startup.');
  }
  xtermEntry.armed = true;

  // 5. Optional browser with persistent profile
  let browser = null;
  const browserBin = browserCandidates.find(candidate => isExecutable(candidate)) || null;
  if (browserBin) {
    const profileDir = path.join(baseDir, 'browser-profile');
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const baseName = path.basename(browserBin).toLowerCase();
    const isFirefox = baseName.includes('firefox');
    const browserArgs = isFirefox
      ? ['--no-remote', '--profile', profileDir, '--new-window', 'about:blank']
      : [`--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window', 'about:blank'];
    spawnManaged('browser', browserBin, browserArgs, { env: childEnv, cwd: sharedFolder, required: false });
    browser = path.basename(browserBin);
  }

  emit({
    ok: true,
    display,
    xauthority,
    dbusAddress,
    runtimeDir,
    sharedFolder,
    browser,
  });
}

process.on('SIGTERM', () => void cleanupAndExit(0));
process.on('SIGINT', () => void cleanupAndExit(0));

let lineBuffer = '';
let started = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  if (started) return;
  lineBuffer += chunk;
  const nl = lineBuffer.indexOf('\n');
  if (nl === -1) return;
  started = true;
  const raw = lineBuffer.slice(0, nl);
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    emit({ ok: false, message: 'Malformed supervisor configuration.' });
    void cleanupAndExit(1);
    return;
  }
  startDesktop(config).catch(error => {
    emit({ ok: false, message: error?.message || 'Failed to start private desktop.' });
    void cleanupAndExit(1);
  });
});

process.stdin.on('end', () => {
  void cleanupAndExit(0);
});
process.stdin.resume();
