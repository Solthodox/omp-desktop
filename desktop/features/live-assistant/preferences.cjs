'use strict';

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');

const FILE_NAME = 'live-assistant-preferences.json';
const MAX_PREFERENCE_BYTES = 64 * 1024;
const SHORTCUTS = Object.freeze(['Ctrl+Space', 'Ctrl+Shift+Space', 'off']);
const DEFAULT_SHORTCUT_ATTEMPT = 'Ctrl+Space';
const DEFAULTS = Object.freeze({ useXwayland: false, preferredVoiceService: 'omp' });

function prefsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, FILE_NAME);
}

function normalizeLiveAssistantPreferences(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = { useXwayland: input.useXwayland === true,
    preferredVoiceService: input.preferredVoiceService === 'gemini' ? 'gemini' : 'omp' };
  if (SHORTCUTS.includes(input.shortcut)) out.shortcut = input.shortcut;
  return out;
}

async function readLiveAssistantPreferences(userDataDir) {
  const file = prefsPath(userDataDir);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > MAX_PREFERENCE_BYTES) return { ...DEFAULTS };
    const raw = await fs.readFile(file, 'utf8');
    return normalizeLiveAssistantPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

function readLiveAssistantPreferencesSync(userDataDir) {
  const file = prefsPath(userDataDir);
  try {
    const stat = fsSync.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_PREFERENCE_BYTES) return { ...DEFAULTS };
    const raw = fsSync.readFileSync(file, 'utf8');
    return normalizeLiveAssistantPreferences(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

// Startup shortcut registration and Settings writes may overlap.
const writes = new Map();
function writeLiveAssistantPreferences(userDataDir, patch) {
  const previous = writes.get(userDataDir) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => replacePreferences(userDataDir, patch));
  writes.set(userDataDir, next);
  return next.finally(() => { if (writes.get(userDataDir) === next) writes.delete(userDataDir); });
}

async function replacePreferences(userDataDir, patch) {
  const file = prefsPath(userDataDir);
  const current = await readLiveAssistantPreferences(userDataDir);
  const merged = { ...current, ...(patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}) };
  const next = normalizeLiveAssistantPreferences(merged);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await fs.chmod(temp, 0o600);
  await fs.rename(temp, file);
  return next;
}

module.exports = {
  DEFAULTS,
  DEFAULT_SHORTCUT_ATTEMPT,
  FILE_NAME,
  MAX_PREFERENCE_BYTES,
  SHORTCUTS,
  prefsPath,
  normalizeLiveAssistantPreferences,
  readLiveAssistantPreferences,
  readLiveAssistantPreferencesSync,
  writeLiveAssistantPreferences,
};
