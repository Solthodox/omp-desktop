'use strict';

// Resolve the user's login-shell PATH (and locale if absent) when launched from
// macOS Finder/Dock, which otherwise provides only `/usr/bin:/bin:/usr/sbin:/sbin`.
// Follows the bounded sentinel-delimited `env -0` technique (cf. opencode
// `shell-env.ts`). Only PATH and absent LANG/LC_* keys are merged so OMP's own
// profile/environment rules and secrets remain untouched.

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const os = require('node:os');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_BUFFER = 256 * 1024;
const ALLOWED_SHELL = /^\/(?:bin|usr\/bin|opt\/homebrew\/bin|usr\/local\/bin)\/[A-Za-z0-9._-]+$/;

function parseSentinelEnv(stdout, startMarker, endMarker) {
  if (typeof stdout !== 'string') return null;
  const start = stdout.indexOf(startMarker);
  if (start === -1) return null;
  const afterStart = start + startMarker.length;
  const end = stdout.indexOf(endMarker, afterStart);
  if (end === -1) return null;
  const block = stdout.slice(afterStart, end);
  const parsed = {};
  for (const entry of block.split('\0')) {
    if (!entry) continue;
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    parsed[key] = entry.slice(eq + 1);
  }
  return parsed;
}

function mergeShellEnv(targetEnv, shellVars) {
  if (!shellVars || typeof shellVars !== 'object') return false;
  let changed = false;
  if (typeof shellVars.PATH === 'string' && shellVars.PATH.trim()) {
    const existing = (targetEnv.PATH || '').split(':').filter(Boolean);
    const merged = [...new Set([...shellVars.PATH.split(':').filter(Boolean), ...existing])].join(':');
    if (merged && merged !== targetEnv.PATH) {
      targetEnv.PATH = merged;
      changed = true;
    }
  }
  for (const [key, value] of Object.entries(shellVars)) {
    if ((key === 'LANG' || /^LC_[A-Z_]+$/.test(key)) && typeof value === 'string' && value && !targetEnv[key]) {
      targetEnv[key] = value;
      changed = true;
    }
  }
  return changed;
}

async function loadLoginShellEnv({
  platform = process.platform,
  env = process.env,
  run = runFile,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  userShell = null,
} = {}) {
  if (platform !== 'darwin') return false;
  if (env.OMP_DESKTOP_SKIP_SHELL_ENV === '1') return false;
  // Launched from a terminal emulator — already has the user's shell PATH.
  if (env.TERM_PROGRAM) return false;

  let shell = env.SHELL || userShell;
  if (!shell) {
    try { shell = os.userInfo().shell; } catch { shell = null; }
  }
  if (typeof shell !== 'string' || !ALLOWED_SHELL.test(shell)) shell = '/bin/zsh';

  const token = crypto.randomBytes(12).toString('hex');
  const startMarker = `__OMP_ENV_START_${token}__`;
  const endMarker = `__OMP_ENV_END_${token}__`;
  const script = `printf '%s' '${startMarker}'; /usr/bin/env -0; printf '%s' '${endMarker}'`;

  try {
    const { stdout } = await run(shell, ['-ilc', script], {
      env: { HOME: env.HOME || os.homedir(), USER: env.USER || '', LOGNAME: env.LOGNAME || '', TERM: 'dumb' },
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
    });
    const parsed = parseSentinelEnv(stdout, startMarker, endMarker);
    return mergeShellEnv(env, parsed);
  } catch {
    return false;
  }
}

module.exports = { loadLoginShellEnv, parseSentinelEnv, mergeShellEnv };
