'use strict';
const { createHash, randomBytes } = require('node:crypto');

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { parseEnv } = require('node:util');
const { checkStartupEligibility } = require('./startup-eligibility.cjs');

const MAX_FRAME = 1024 * 1024;
const { supportsNativeDesktopFeatures } = require('../installation/version-compat.cjs');
const safeStatus = status => ({ status });
const { isSettingVisible } = require('./settings-coverage.cjs');

// The native bootstrap reads HOME/.env before it loads a trusted extension.
// Fail closed rather than opening a real broker from a passive picker.
async function homeAllowsSkillBootstrap(home) {
  let file;
  try {
    file = await fs.promises.open(path.join(home, '.env'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_FRAME) return false;
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    const { bytesRead } = await file.read(buffer);
    return bytesRead === stat.size && !parseEnv(buffer.toString('utf8', 0, bytesRead)).OMP_AUTH_BROKER_URL;
  } catch (error) { return error.code === 'ENOENT'; }
  finally { await file?.close(); }
}

/**
 * Host adapter contract:
 *   createSettingsHostAdapter({resolveScope, bridge, helper}) returns
 *   { read({scope,query,section}), apply({scope,token,edit}),
 *     roles({scope,role,query}), eligibility() }.
 * resolveScope returns the host-selected executable/version/cwd/profile,
 * actual agentDir, ordered configFiles, environment allowlist and generation
 * token. Cold reads use an isolated OMP bootstrap and Settings.loadReadOnly;
 * writes use the matching live writer or an explicitly enabled, settings-only global worker.
 */
function createSettingsHostAdapter({ resolveScope, bridge, helper = path.join(__dirname, 'settings-bridge.mjs'), spawnImpl = spawn, allowDetachedGlobalWrites = false } = {}) {
  if (typeof resolveScope !== 'function') throw new TypeError('resolveScope is required');
  const canWriteDetached = () => typeof allowDetachedGlobalWrites === 'function'
    ? allowDetachedGlobalWrites() === true : allowDetachedGlobalWrites === true;
  let serial = 0;
  const PAGE_SIZE = 100;
  const tokenSecret = randomBytes(32);
  const tokenIds = new Map();
  const roleTokens = new Map();
  const pageTokens = new Map();
  const tokenFor = (scopeToken, id, item) => {
    const token = createHash('sha256').update(tokenSecret).update(scopeToken).update('\0').update(id).update(String(serial)).digest('base64url');
    tokenIds.set(token, { scopeToken, id, revision: serial, writable: item.writable === true,
      expectedLeaf: { present: item.present, fingerprint: item.persistedFingerprint },
      sensitive: item.sensitive === true, type: item.type, label: item.label,
      configured: item.configured === true,
      keys: Array.isArray(item.secretKeys) ? item.secretKeys.filter(key => typeof key === 'string').slice(0, 100) : [] });
    if (tokenIds.size > 4096) tokenIds.clear();
    return token;
  };
  const roleTokenFor = (scopeToken, role, result) => {
    const token = createHash('sha256').update(tokenSecret).update(scopeToken).update('\0role\0').update(role).update(String(serial)).digest('base64url');
    roleTokens.set(token, { scopeToken, role, revision: serial, expected: { storage: result.storage, value: result.value } });
    if (roleTokens.size > 1024) roleTokens.clear();
    return token;
  };
  const pageFor = (scope, items, offset, meta, query, section) => {
    const pageItems = items.slice(offset, offset + PAGE_SIZE).map(item => {
      const token = tokenFor(scope.token, item.id, item);
      const { persistedFingerprint, secretKeys, ...visible } = item;
      return { ...visible, token };
    });
    const nextOffset = offset + pageItems.length;
    let nextCursor;
    if (nextOffset < items.length) {
      if (pageTokens.size >= 16) pageTokens.delete(pageTokens.keys().next().value);
      nextCursor = randomBytes(24).toString('base64url');
      pageTokens.set(nextCursor, { scopeToken: scope.token, revision: serial, items, offset: nextOffset, meta, query, section });
    }
    return { ...meta, items: pageItems, total: items.length, nextCursor };
  };
  const resolve = async requested => {
    if (requested !== 'global' && requested !== 'project') throw new TypeError('Invalid settings scope');
    const value = await resolveScope(requested);
    if (!value || typeof value.token !== 'string' || !path.isAbsolute(value.executable) ||
        !path.isAbsolute(value.cwd) || !path.isAbsolute(value.agentDir) || !Array.isArray(value.configFiles) ||
        !value.configFiles.every(path.isAbsolute)) throw new Error('Settings scope unavailable');
    const env = value.readEnv || value.env || {};
    const overlays = typeof env.PI_CONFIG_FILES === 'string' ? env.PI_CONFIG_FILES.split(path.delimiter).filter(Boolean) : [];
    const home = value.home || env.HOME || '';
    const expandTilde = file => file === '~' ? home : file.startsWith('~/') || file.startsWith('~\\\\')
      ? path.join(home, file.slice(2)) : file.startsWith('~') ? path.join(home, file.slice(1)) : file;
    const expectedConfigFiles = [...overlays, ...value.configFiles].map(file => path.resolve(value.cwd, expandTilde(file)));
    return { ...value, home, requested, expectedConfigFiles };
  };
  const cold = async (scope, op, payload = {}) => {
    if (!supportsNativeDesktopFeatures(String(scope.version || ''))) return safeStatus('unavailable');
    const discoverSkills = op === 'listComposerSkills' || op === 'readAutoresearch';
    const skillHome = discoverSkills ? scope.home || os.userInfo().homedir : undefined;
    if (skillHome && !await homeAllowsSkillBootstrap(skillHome)) return safeStatus('unavailable');
    const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'omp-settings-bootstrap-'));
    const scratch = path.join(root, 'home');
    const env = {
      PATH: process.env.PATH || '/usr/bin:/bin', HOME: scratch,
      XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_DATA_HOME: path.join(root, 'xdg-data'),
      XDG_CACHE_HOME: path.join(root, 'xdg-cache'), XDG_STATE_HOME: path.join(root, 'xdg-state'),
      TMPDIR: path.join(root, 'tmp'), OMP_SKIP_SETUP: '1', OMP_OFFLINE: '1',
    };
    for (const directory of [scratch, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.TMPDIR]) {
      await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    }
    if (discoverSkills) {
      // Bun fixes os.homedir() before the extension runs. Keep that lookup
      // correct for foreign skill providers, but bootstrap against scratch
      // OMP config, auth and XDG roots, never against the target profile.
      const bootstrapConfig = path.join(scratch, '.omp');
      const overlay = path.join(root, 'bootstrap.yml');
      await fs.promises.writeFile(overlay, '{}\n', { mode: 0o600 });
      Object.assign(env, { HOME: skillHome, PI_CONFIG_DIR: path.relative(skillHome, bootstrapConfig),
        PI_CODING_AGENT_DIR: path.join(bootstrapConfig, 'agent'), PI_CONFIG_FILES: overlay,
        PI_NATIVES_DIR: path.join(root, 'natives'), OMP_PROFILE: 'default', PI_PROFILE: 'default', OMP_AUTH_ENCRYPT: '0' });
    }
    const child = spawnImpl(scope.executable, ['--no-session', '--mode', 'rpc', '--no-ui', '--offline', '--no-prewalk', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp', '--trusted-extension', helper], {
      cwd: scratch, env, shell: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    const closed = new Promise(resolveClose => child.once('close', (code, signal) => resolveClose({ code, signal })));
    let responseBuffer = '', resolveFrame;
    const response = new Promise(resolveResponse => { resolveFrame = resolveResponse; });
    const failFrame = () => { if (resolveFrame) { resolveFrame(null); resolveFrame = null; } };
    child.on('error', failFrame);
    child.stdio[3].on('error', failFrame);
    child.stdio[4].on('error', failFrame);
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
      if (!resolveFrame) return;
      responseBuffer += chunk;
      const end = responseBuffer.indexOf(String.fromCharCode(10));
      if (end >= 0) {
        const line = responseBuffer.slice(0, end);
        try { resolveFrame(Buffer.byteLength(line) <= MAX_FRAME ? JSON.parse(line) : null); } catch { resolveFrame(null); }
        resolveFrame = null;
      } else if (Buffer.byteLength(responseBuffer) > MAX_FRAME) {
        resolveFrame(null); resolveFrame = null;
      }
    });
    const request = { operation: op, scope: { cwd: scope.cwd, agentDir: scope.agentDir, configFiles: scope.configFiles, home: scope.home, env: scope.readEnv || {}, requested: scope.requested, version: scope.version,
      ...(op === 'applyGlobalSetting' && { expectedConfigFiles: scope.expectedConfigFiles, token: scope.token }),
      ...(discoverSkills && { profile: scope.profile }) }, payload };
    const inputFrame = JSON.stringify(request) + '\n';
    let timeout;
    try {
      // Scratch startup is asynchronous. Recheck authority immediately before
      // sending the mutation to OMP, including unfiled writers without a session id.
      if (op === 'applyGlobalSetting' &&
          ((await resolve(scope.requested)).token !== scope.token || !canWriteDetached())) return safeStatus('stale');
      if (Buffer.byteLength(inputFrame) > MAX_FRAME) return safeStatus('unavailable');
      timeout = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 30000);
      child.stdio[3].end(inputFrame);
      const answer = await Promise.race([response, closed.then(() => null)]);
      if (!answer) return { status: 'unavailable', failure: 'worker-exit' };
      if (op === 'applyGlobalSetting' && ['saved','stale','conflict','invalid','unsupported','unavailable'].includes(answer.status) &&
          answer.result?.status === answer.status) return answer.result;
      if (answer.status === 'too-large') return safeStatus('too-large');
      if (answer.status !== 'ok') return { status: 'unavailable', failure: answer.result?.failure || 'helper-refused' };
      return answer.result;
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      let graceTimer;
      const closedGracefully = await Promise.race([closed.then(() => true), new Promise(resolve => { graceTimer = setTimeout(() => resolve(false), 1500); })]);
      clearTimeout(graceTimer);
      if (!closedGracefully && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      await fs.promises.rm(root, { recursive: true, force: true });
    }
  };
  const runRead = async (scope, operation, payload) => {
    const requestScope = { token: scope.token, cwd: scope.cwd, agentDir: scope.agentDir, configFiles: scope.expectedConfigFiles, requested: scope.requested, sessionId: scope.sessionId, version: scope.version };
    const helperPayload = operation === 'listSettings' && payload.section === 'models' ? { ...payload, section: 'all' } : payload;
    let result = bridge?.request
      ? await bridge.request('settings', { operation, scope: requestScope, payload: helperPayload })
      : await cold(scope, operation, helperPayload);
    if (operation === 'listSettings' && result?.status === 'ok' && Array.isArray(result.items)) {
      if (bridge?.request && result.nextOffset !== undefined) {
        const items = [...result.items];
        while (result.nextOffset !== undefined) {
          if (!items.length || result.nextOffset !== items.length || items.length > 4096) return safeStatus('invalid');
          if ((await resolve(scope.requested)).token !== scope.token) return safeStatus('stale');
          result = await bridge.request('settings', { operation, scope: requestScope,
            payload: { ...helperPayload, offset: items.length } });
          if (result?.status !== 'ok') return result;
          if (!Array.isArray(result.items) || !result.items.length) return safeStatus('invalid');
          items.push(...result.items);
        }
        if (result.total !== items.length || new Set(items.map(item => item.id)).size !== items.length)
          return safeStatus('stale');
        result = { ...result, items };
      }
      const section = payload.section || 'all';
      const items = result.items.flatMap(item => {
        if (!isSettingVisible(item.id, section)) {
          if (section !== 'all' || typeof item.id !== 'string') return [];
          return [{ id: item.id, label: item.label, type: 'terminal', writable: false,
            unavailableReason: 'Available in the OMP terminal only.' }];
        }
        const detached = canWriteDetached() && scope.requested === 'global' && !item.sensitive;
        return [{ ...item, writable: Boolean(bridge?.request || detached) && item.writable === true,
          unavailableReason: bridge?.request || detached ? item.unavailableReason :
            scope.requested === 'project' ? 'Project settings are read-only.' :
            item.sensitive ? 'Open a configured-tools chat to use the isolated credential editor.' :
            'Open a configured-tools chat to edit this profile.' }];
      });
      return { ...result, items };
    }
    if (operation === 'roleChoices' && result?.status === 'ok') {
      if (typeof result.role === 'string') return { ...result, token: roleTokenFor(scope.token, result.role, result) };
      if (result.roleChoices && typeof result.roleChoices === 'object' && !Array.isArray(result.roleChoices)) {
        const catalog = Array.isArray(result.catalog) ? result.catalog : [];
        const roleChoices = {};
        for (const [role, item] of Object.entries(result.roleChoices)) {
          if (!/^[a-z][a-z0-9_-]{0,63}$/.test(role) || !item || typeof item !== 'object') continue;
          const choices = [];
          for (const index of Array.isArray(item.catalogIndexes) ? item.catalogIndexes : []) {
            const candidate = Number.isSafeInteger(index) ? catalog[index] : null;
            if (candidate && typeof candidate.value === 'string' && typeof candidate.label === 'string') choices.push(candidate);
          }
          if (Array.isArray(item.choices)) choices.push(...item.choices);
          const visible = { ...item, choices };
          delete visible.catalogIndexes;
          roleChoices[role] = { ...visible, token: roleTokenFor(scope.token, role, visible) };
        }
        const { catalog: unusedCatalog, ...meta } = result;
        return { ...meta, roleChoices };
      }
    }
    return result;
  };
  const scoped = async (requested, fn, mutation = false) => {
    const before = await resolve(requested);
    const value = await fn(before);
    const after = await resolve(requested);
    if (before.token !== after.token) return safeStatus('stale');
    if (mutation && value?.status === 'saved') {
      serial++;
      pageTokens.clear();
    }
    return value;
  };
  const listSettings = async ({ scope = 'global', query = '', section = 'all', cursor } = {}) => {
    if (typeof query !== 'string' || query.length > 200 || (cursor !== undefined && typeof cursor !== 'string')) throw new TypeError('Invalid settings page request');
    if (cursor) {
      const page = pageTokens.get(cursor);
      if (!page || page.revision !== serial || page.query !== query || page.section !== section) return safeStatus('stale');
      return scoped(scope, s => page.scopeToken !== s.token ? safeStatus('stale') : pageFor(s, page.items, page.offset, page.meta, query, section));
    }
    return scoped(scope, async s => {
      const result = await runRead(s, 'listSettings', { query, section, revision: serial });
      if (result?.status !== 'ok' || !Array.isArray(result.items)) return result;
      const { items, ...meta } = result;
      return pageFor(s, items, 0, meta, query, section);
    });
  };
  const applySetting = async ({ scope = 'global', token, edit } = {}) => {
    if (typeof token !== 'string' || !edit || typeof edit !== 'object' || Array.isArray(edit)) throw new TypeError('Invalid edit');
    const binding = tokenIds.get(token);
    if (!binding || binding.revision !== serial) return safeStatus('stale');
    return scoped(scope, s => {
      if (binding.scopeToken !== s.token) return safeStatus('stale');
      if (!binding.writable || s.requested !== 'global') return safeStatus('unavailable');
      const requestScope = { token: s.token, cwd: s.cwd, agentDir: s.agentDir, configFiles: s.expectedConfigFiles, requested: s.requested, sessionId: s.sessionId };
      const payload = { token, settingId: binding.id, expectedLeaf: binding.expectedLeaf, edit };
      if (bridge?.request) return bridge.request('settings', { operation: 'applySetting', scope: requestScope, payload });
      if (!canWriteDetached() || binding.sensitive || s.sessionId) return safeStatus('unavailable');
      return cold(s, 'applyGlobalSetting', payload);
    }, true);
  };
  const roleChoices = async ({ scope = 'global', role, query = '' } = {}) => {
    if ((role !== undefined && (typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(role))) || typeof query !== 'string' || query.length > 200) throw new TypeError('Invalid role query');
    return scoped(scope, s => runRead(s, 'roleChoices', { role, query }));
  };
  const setRole = async ({ scope = 'global', role, token, selection } = {}) => {
    if (typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(role) || typeof token !== 'string' || !selection || typeof selection !== 'object' || Array.isArray(selection)) throw new TypeError('Invalid role selection');
    const binding = roleTokens.get(token);
    if (!binding || binding.role !== role || binding.revision !== serial) return safeStatus('stale');
    return scoped(scope, s => {
      if (binding.scopeToken !== s.token) return safeStatus('stale');
      const requestScope = { token: s.token, cwd: s.cwd, agentDir: s.agentDir, configFiles: s.expectedConfigFiles, requested: s.requested, sessionId: s.sessionId };
      return bridge?.request ? bridge.request('settings', { operation: 'setRole', scope: requestScope, payload: { role, selection, expected: binding.expected } }) : safeStatus('unavailable');
    }, true);
  };
  const secretEditorInfo = async ({ scope = 'global', token } = {}) => {
    const binding = tokenIds.get(token);
    if (!binding || binding.revision !== serial || !binding.writable || !binding.sensitive || !bridge?.request) return safeStatus('unavailable');
    return scoped(scope, s => binding.scopeToken !== s.token || s.requested !== 'global' ?
      safeStatus('stale') : { status: 'ready', label: binding.label,
        configured: binding.configured, record: binding.type === 'record', keys: binding.keys });
  };

  const coverage = async ({ scope = 'global' } = {}) => scoped(scope, s => runRead(s, 'coverage', {}));
  const knownRoles = async ({ scope = 'global' } = {}) => roleChoices({ scope });
  const listComposerSkills = () => scoped('global', scope => cold(scope, 'listComposerSkills'));
  const savedModelCapacity = model => scoped('global', scope => cold(scope, 'savedModelCapacity', model));
  const refreshModels = async ({ scope = 'global', providerId } = {}) => {
    if (typeof providerId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId))
      throw new TypeError('Invalid provider refresh request');
    return scoped(scope, s => runRead(s, 'refreshModels', { providerId }));
  };
  const eligibility = async () => {
    const scope = await resolveScope('global');
    return checkStartupEligibility({ ...scope, env: scope.env || scope.readEnv || {}, helper: req => cold(scope, 'eligibility', req) });
  };
  return Object.freeze({
    read: listSettings, apply: applySetting, roles: roleChoices,
    listSettings, applySetting, roleChoices, knownRoles, setRole, eligibility, coverage, secretEditorInfo, listComposerSkills,
    savedModelCapacity, refreshModels,
    readAutoresearch: payload => scoped('global', scope => cold(scope, 'readAutoresearch', payload)),
  });
}
function createSettingsRequestChannel(writer) {
  if (!writer || typeof writer.settingsRequest !== 'function') throw new TypeError('A settings-capable writer is required');
  return Object.freeze({
    request(name, message) {
      if (name !== 'settings' || !message || typeof message.operation !== 'string') return Promise.resolve(safeStatus('unavailable'));
      return writer.settingsRequest(message.operation, message);
    },
  });
}

async function scopedSettingsRead({ executable, version, cwd, profile, env = {}, purpose = 'settings', agentDir, configFiles = [], profileArgs = [], helper, model } = {}) {
  if (!profile || typeof profile !== 'object' || typeof agentDir !== 'string' || !path.isAbsolute(agentDir)) return safeStatus('unavailable');
  const scope = {
    token: createHash('sha256').update(JSON.stringify({ executable, version, cwd, profile, agentDir, configFiles })).digest('base64url'),
    executable, version, cwd, profile, agentDir, configFiles, profileArgs,
    readEnv: env, home: env.HOME,
  };
  const adapter = createSettingsHostAdapter({ resolveScope: async () => scope, helper });
  if (purpose === 'saved-model-capacity') return adapter.savedModelCapacity(model);
  if (purpose === 'startup-eligibility') return adapter.eligibility();
  if (purpose === 'composer-skills') return adapter.listComposerSkills();
  if (purpose !== 'settings') return safeStatus('unsupported');
  return adapter.listSettings({ scope: 'global' });
}

module.exports = { createSettingsHostAdapter, createSettingsRequestChannel, scopedSettingsRead };

