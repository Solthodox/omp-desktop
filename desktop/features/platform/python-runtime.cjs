'use strict';

// Resolve a real Python 3 executable without triggering macOS's `/usr/bin/python3`
// Xcode Command Line Tools installer popup when CLT is not installed.

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');

const runFile = promisify(execFile);

const MACOS_PYTHON_ERROR =
  'Interactive chats and terminals on macOS need Python 3. Install the Xcode Command Line Tools (`xcode-select --install`) or Homebrew python.';
const LINUX_PYTHON_ERROR = 'Workspace terminals require /usr/bin/python3.';

async function isExecutableFile(file, fsImpl = fs) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
  try {
    const stat = await fsImpl.stat(file);
    if (!stat.isFile()) return false;
    await fsImpl.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolvePython({
  platform = process.platform,
  fsImpl = fs,
  run = runFile,
} = {}) {
  if (platform === 'linux') {
    if (await isExecutableFile('/usr/bin/python3', fsImpl)) return '/usr/bin/python3';
    throw new Error(LINUX_PYTHON_ERROR);
  }
  if (platform === 'darwin') {
    // Only touch `/usr/bin/python3` if `xcode-select -p` confirms a real developer
    // directory containing Python 3; otherwise `/usr/bin/python3` is an Apple stub
    // that launches a GUI CLT installer dialog.
    try {
      const { stdout } = await run('/usr/bin/xcode-select', ['-p'], {
        shell: false,
        timeout: 3000,
        maxBuffer: 8192,
      });
      const devDir = stdout.trim();
      if (devDir && path.isAbsolute(devDir)) {
        const cltPython = path.join(devDir, 'usr', 'bin', 'python3');
        if (await isExecutableFile(cltPython, fsImpl)) return cltPython;
        if (await isExecutableFile('/usr/bin/python3', fsImpl)) {
          // Xcode.app places python3 under `<devDir>/usr/bin/python3` or
          // `CommandLineTools/usr/bin/python3`; only fall back to `/usr/bin/python3`
          // when `devDir` itself exists on disk.
          if (await isExecutableFile(path.join(devDir, 'usr', 'bin', 'git'), fsImpl)) return '/usr/bin/python3';
        }
      }
    } catch {
      // CLT not installed — check Homebrew/system candidates instead.
    }
    for (const candidate of ['/opt/homebrew/bin/python3', '/usr/local/bin/python3']) {
      if (await isExecutableFile(candidate, fsImpl)) return candidate;
    }
    throw new Error(MACOS_PYTHON_ERROR);
  }
  throw new Error('Local PTY terminals are not supported on this platform.');
}

module.exports = { resolvePython, MACOS_PYTHON_ERROR, LINUX_PYTHON_ERROR };
