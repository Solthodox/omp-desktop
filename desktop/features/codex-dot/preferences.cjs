'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const FILE_NAME = 'codex-dot-preferences.json';

const DEFAULT_COMPUTER_ACCESS = Object.freeze({
  always: false,
  target: 'current',
  binding: '',
});

const DEFAULTS = Object.freeze({
  enabled: false,
  persistSession: true,
  dotName: '',
  startupConnection: null,
  computerAccess: DEFAULT_COMPUTER_ACCESS,
});

function normalizeComputerAccess(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const target = input.target === 'private' ? 'private' : 'current';
  const binding = typeof input.binding === 'string' && /^[0-9a-f]{64}$/u.test(input.binding)
    ? input.binding
    : '';
  const always = input.always === true && Boolean(binding);
  return {
    always,
    target,
    binding: always ? binding : '',
  };
}

function sanitizeDotName(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

function prefsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, FILE_NAME);
}

function normalizeCodexDotPrefs(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: input.enabled === true,
    startupConnection: input.enabled === true &&
      typeof input.startupConnection?.scope === 'string' && /^[0-9a-f]{64}$/u.test(input.startupConnection.scope) &&
      typeof input.startupConnection?.binding === 'string' && /^[0-9a-f]{64}$/u.test(input.startupConnection.binding)
      ? { scope: input.startupConnection.scope, binding: input.startupConnection.binding } : null,
    persistSession: input.persistSession !== false,
    dotName: sanitizeDotName(input.dotName),
    computerAccess: normalizeComputerAccess(input.computerAccess),
  };
}

async function getCodexDotPrefs(userDataDir) {
  try {
    const raw = await fs.readFile(prefsPath(userDataDir), 'utf8');
    return normalizeCodexDotPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS, computerAccess: { ...DEFAULT_COMPUTER_ACCESS } };
  }
}

const writes = new Map();

function updateCodexDotPrefs(userDataDir, patch) {
  const file = prefsPath(userDataDir);
  const operation = (writes.get(file) || Promise.resolve()).then(() => writePrefs(userDataDir, file, patch));
  const tail = operation.catch(() => {});
  writes.set(file, tail);
  void tail.then(() => { if (writes.get(file) === tail) writes.delete(file); });
  return operation;
}

async function writePrefs(userDataDir, file, patch) {
  const current = await getCodexDotPrefs(userDataDir);
  const safePatch = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const mergedComputerAccess = safePatch.computerAccess && typeof safePatch.computerAccess === 'object' && !Array.isArray(safePatch.computerAccess)
    ? { ...current.computerAccess, ...safePatch.computerAccess }
    : current.computerAccess;
  const next = normalizeCodexDotPrefs({
    ...current,
    ...safePatch,
    computerAccess: mergedComputerAccess,
  });
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return next;
}

module.exports = {
  DEFAULTS,
  FILE_NAME,
  sanitizeDotName,
  prefsPath,
  normalizeCodexDotPrefs,
  getCodexDotPrefs,
  updateCodexDotPrefs,
};
