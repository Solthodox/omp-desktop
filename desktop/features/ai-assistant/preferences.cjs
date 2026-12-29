'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const FILE_NAME = 'ai-assistant-preferences.json';
const HEX64_RE = /^[0-9a-f]{64}$/u;
const MAX_CUSTOM_WORKSPACES = 64;

function prefsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, FILE_NAME);
}

function computeGrantDigest({ providerId, binding, scopeKey }) {
  if (typeof providerId !== 'string' || !providerId ||
      typeof binding !== 'string' || !binding ||
      typeof scopeKey !== 'string' || !scopeKey) {
    return '';
  }
  return crypto.createHash('sha256')
    .update(['omp-desktop-ai-assistant-grant-v1', providerId, binding, scopeKey].join('\0'))
    .digest('hex');
}

function fingerprintWorkspace(scopeKey, canonicalPath) {
  if (typeof scopeKey !== 'string' || !scopeKey ||
      typeof canonicalPath !== 'string' || !path.isAbsolute(canonicalPath)) {
    return '';
  }
  return crypto.createHash('sha256')
    .update(['omp-desktop-ai-assistant-workspace-v1', scopeKey, canonicalPath].join('\0'))
    .digest('hex');
}

function normalizeAssistantPrefs(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rem = input.remember;
  if (!rem || typeof rem !== 'object' || Array.isArray(rem)) {
    return { remember: null };
  }
  const digest = typeof rem.digest === 'string' && HEX64_RE.test(rem.digest) ? rem.digest : '';
  if (!digest) return { remember: null };
  const rawWorkspaces = Array.isArray(rem.customWorkspaces) ? rem.customWorkspaces : [];
  const seen = new Set();
  const customWorkspaces = [];
  for (const item of rawWorkspaces) {
    if (customWorkspaces.length >= MAX_CUSTOM_WORKSPACES) break;
    if (typeof item === 'string' && HEX64_RE.test(item) && !seen.has(item)) {
      seen.add(item);
      customWorkspaces.push(item);
    }
  }
  return {
    remember: {
      digest,
      customWorkspaces,
    },
  };
}

async function getAssistantPrefs(userDataDir) {
  try {
    const raw = await fs.readFile(prefsPath(userDataDir), 'utf8');
    return normalizeAssistantPrefs(JSON.parse(raw));
  } catch {
    return { remember: null };
  }
}

async function saveAssistantPrefs(userDataDir, prefs) {
  const next = normalizeAssistantPrefs(prefs);
  const file = prefsPath(userDataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temp, file);
  } catch (err) {
    await fs.unlink(temp).catch(() => {});
    throw err;
  }
  return next;
}

async function clearRememberedGrant(userDataDir) {
  return saveAssistantPrefs(userDataDir, { remember: null });
}

module.exports = {
  FILE_NAME,
  MAX_CUSTOM_WORKSPACES,
  prefsPath,
  computeGrantDigest,
  fingerprintWorkspace,
  normalizeAssistantPrefs,
  getAssistantPrefs,
  saveAssistantPrefs,
  clearRememberedGrant,
};
