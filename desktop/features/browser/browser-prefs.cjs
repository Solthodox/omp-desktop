'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { normalizeBrowserUrl } = require('./browser-url.cjs');

const FILE_NAME = 'browser-preferences.json';
const TABS_FILE_NAME = 'browser-tabs.json';
const MAX_SAVED_TABS = 64;
const LINK_TARGETS = new Set(['embedded', 'external']);
const SCREENSHOT_MODES = new Set(['always', 'on-request', 'off']);
const APPROVAL_MODES = new Set(['always-allow', 'ask']);

const DEFAULTS = Object.freeze({
  persistSessions: true,
  webLinkTarget: 'embedded',
  localLinkTarget: 'embedded',
  screenshots: 'on-request',
  navigationApproval: 'always-allow',
});

function prefsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, FILE_NAME);
}

function normalizePrefs(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  return {
    persistSessions: input.persistSessions !== false,
    webLinkTarget: LINK_TARGETS.has(input.webLinkTarget) ? input.webLinkTarget : DEFAULTS.webLinkTarget,
    localLinkTarget: LINK_TARGETS.has(input.localLinkTarget) ? input.localLinkTarget : DEFAULTS.localLinkTarget,
    screenshots: SCREENSHOT_MODES.has(input.screenshots) ? input.screenshots : DEFAULTS.screenshots,
    navigationApproval: APPROVAL_MODES.has(input.navigationApproval) ? input.navigationApproval : DEFAULTS.navigationApproval,
  };
}

async function getBrowserPrefs(userDataDir) {
  try {
    const raw = await fs.readFile(prefsPath(userDataDir), 'utf8');
    return normalizePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULTS };
  }
}

async function updateBrowserPrefs(userDataDir, patch) {
  const current = await getBrowserPrefs(userDataDir);
  const next = normalizePrefs({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
  const file = prefsPath(userDataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  await fs.rename(temp, file);
  return next;
}

async function setBrowserPersist(userDataDir, persistSessions) {
  return updateBrowserPrefs(userDataDir, { persistSessions: persistSessions !== false });
}

function hashWorkspaceKey(workspaceKey) {
  return createHash('sha256').update(String(workspaceKey)).digest('hex');
}

function tabsPath(userDataDir) {
  if (typeof userDataDir !== 'string' || !path.isAbsolute(userDataDir)) {
    throw new TypeError('userDataDir must be an absolute path');
  }
  return path.join(userDataDir, TABS_FILE_NAME);
}

async function readSavedBrowserTabs(userDataDir) {
  try {
    const raw = await fs.readFile(tabsPath(userDataDir), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
    const map = new Map();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k !== 'string' || !v || typeof v !== 'object') continue;
      const url = v.url ? normalizeBrowserUrl(v.url) : '';
      map.set(k, { open: Boolean(v.open), active: Boolean(v.active), url: url || '' });
    }
    return map;
  } catch {
    return new Map();
  }
}

async function writeSavedBrowserTabs(userDataDir, map) {
  const file = tabsPath(userDataDir);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const obj = {};
  for (const [k, v] of map.entries()) obj[k] = v;
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  await fs.rename(temp, file);
}

function createBrowserTabStore(userDataDir) {
  let cache;
  let pendingWrite = Promise.resolve();
  async function load() {
    if (!cache) cache = await readSavedBrowserTabs(userDataDir);
    return cache;
  }
  function flush() {
    if (!cache) return;
    const snapshot = new Map(cache);
    pendingWrite = pendingWrite.then(() => writeSavedBrowserTabs(userDataDir, snapshot)).catch(() => {});
  }
  return {
    async get(workspaceKey) {
      if (!workspaceKey) return undefined;
      const map = await load();
      return map.get(hashWorkspaceKey(workspaceKey));
    },
    async set(workspaceKey, entry) {
      if (!workspaceKey) return;
      const map = await load();
      const id = hashWorkspaceKey(workspaceKey);
      const url = entry?.url ? normalizeBrowserUrl(entry.url) || '' : '';
      if (!entry?.open) {
        if (map.delete(id)) flush();
        return;
      }
      map.delete(id);
      map.set(id, { open: true, active: Boolean(entry.active), url });
      while (map.size > MAX_SAVED_TABS) map.delete(map.keys().next().value);
      flush();
    },
    async migrate(beforeKey, afterKey) {
      if (!beforeKey || !afterKey || beforeKey === afterKey) return;
      const map = await load();
      const oldId = hashWorkspaceKey(beforeKey);
      const existing = map.get(oldId);
      if (!existing) return;
      map.delete(oldId);
      map.set(hashWorkspaceKey(afterKey), existing);
      flush();
    },
    async remove(workspaceKey) {
      if (!workspaceKey) return;
      const map = await load();
      if (map.delete(hashWorkspaceKey(workspaceKey))) flush();
    },
    flush: () => pendingWrite,
  };
}

module.exports = { getBrowserPrefs, updateBrowserPrefs, setBrowserPersist, normalizePrefs, prefsPath, DEFAULTS, createBrowserTabStore };
