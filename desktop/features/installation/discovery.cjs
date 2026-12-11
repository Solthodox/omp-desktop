const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
const VERSION = /^(?:omp[\s/]+)?v?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/;

function candidatePaths(env = process.env, home = os.homedir(), platform = process.platform) {
  const name = platform === 'win32' ? 'omp.exe' : 'omp';
  const dirs = (env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  // Graphical launchers often omit the user's shell PATH. These are standard CLI install roots,
  // not OMP profile directories. Manual Locate covers any other installation method.
  if (platform === 'win32') {
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'omp'));
  } else {
    dirs.push(path.join(home, '.local', 'bin'));
    if (platform === 'darwin') dirs.push('/opt/homebrew/bin', '/opt/local/bin');
    dirs.push('/usr/local/bin', '/usr/bin', path.join(home, '.bun', 'bin'));
  }
  return [...new Set(dirs.map(dir => path.resolve(dir, name)))];
}

async function probe(executable, { platform = process.platform, run = runFile } = {}) {
  try {
    if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new Error('absolute path required');
    const resolved = await fs.realpath(executable);
    if (platform === 'win32' && path.extname(resolved).toLowerCase() !== '.exe') {
      throw new Error('select the omp.exe executable');
    }
    if (!(await fs.stat(resolved)).isFile()) throw new Error('not a regular executable');
    if (platform !== 'win32') await fs.access(resolved, require('node:fs').constants.X_OK);
    const { stdout } = await run(resolved, ['--version'], {
      shell: false, windowsHide: true, timeout: 5000, maxBuffer: 16384,
    });
    const match = VERSION.exec(stdout.trim());
    if (!match) throw new Error('this executable did not identify as omp');
    return { status: 'ready', path: resolved, version: match[1] };
  } catch (error) {
    const message = error && error.code === 'ETIMEDOUT' ? 'omp --version timed out' :
      error && error.message === 'this executable did not identify as omp' ? error.message :
      'Cannot use this executable as omp. Select the installed omp executable.';
    return { status: 'error', message };
  }
}

async function detect({ env = process.env, home = os.homedir(), platform = process.platform,
  candidates = candidatePaths(env, home, platform), probeExecutable = probe } = {}) {
  for (const executable of candidates) {
    const result = await probeExecutable(executable, { platform });
    if (result.status === 'ready') return result;
  }
  return { status: 'missing' };
}

module.exports = { candidatePaths, probe, detect };
