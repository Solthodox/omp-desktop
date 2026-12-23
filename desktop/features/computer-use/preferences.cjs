'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const FILE_NAME = 'computer-use-preferences.json';
const DEFAULTS = Object.freeze({ enabled: false, permission: 'session' });

function prefsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, FILE_NAME);
}

function normalizeComputerUsePreferences(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const enabled = input.enabled === true;
  const permission = enabled && input.permission === 'always' ? 'always' : 'session';
  return { enabled, permission };
}

async function readComputerUsePreferences(userDataDir) {
  const file = prefsPath(userDataDir);
  try {
    const raw = await fs.readFile(file, 'utf8');
    return normalizeComputerUsePreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

async function writeComputerUsePreferences(userDataDir, patch) {
  const file = prefsPath(userDataDir);
  const current = await readComputerUsePreferences(userDataDir);
  const next = normalizeComputerUsePreferences({ ...current, ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}) });
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.rename(temp, file);
  return next;
}

module.exports = {
  DEFAULTS,
  FILE_NAME,
  prefsPath,
  normalizeComputerUsePreferences,
  readComputerUsePreferences,
  writeComputerUsePreferences,
};
