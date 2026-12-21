import { createHash } from 'node:crypto';
import dictationModule from './dictation-provider.cjs';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { CURRENT_SETUP_VERSION } from '@oh-my-pi/pi-coding-agent/config/setup-version';
import { applyGlobalSetting } from './live-settings-bridge.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { projectSkillCommands } from '../chat/composer-commands.cjs';
import { Settings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { orderedSettings } from '@oh-my-pi/pi-coding-agent/config/all-settings';
import { all as registryAll } from '@oh-my-pi/pi-coding-agent/config/registry';
import { formatModelString } from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import { getKnownRoleIds, roleCandidatePool, formatModelRoleAlias } from '@oh-my-pi/pi-coding-agent/config/model-roles';

const MAX_INPUT = 1_048_576;
const sensitiveKey = /(?:api.?key|password|secret|credential|token)/i;
const plain = value => value == null || ['string', 'number', 'boolean'].includes(typeof value);
const clone = (value, depth = 0) => {
  if (depth > 8) return null;
  if (plain(value)) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => clone(item, depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) result[key] = clone(item, depth + 1);
    return result;
  }
  return null;
};
const error = status => ({ status });
const pathValue = (root, segments) => {
  let value = root;
  for (const key of segments || []) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { present: false, value: undefined };
    value = value[key];
  }
  return { present: true, value };
};
const safeProvenance = value => typeof value === 'string' ? value : value && typeof value === 'object' ? clone(value) : null;
const label = definition => definition.ui?.label || definition.label || definition.id;
const toChoice = entry => typeof entry === 'object' && entry !== null && Object.hasOwn(entry, 'value') ? { value: clone(entry.value), label: String(entry.label ?? entry.value), disabled: entry.disabled === true } : { value: clone(entry), label: String(entry) };

export async function createSettingsOperations({ settings, scope, modelRegistry, tokenFor = id => id, currentScope = () => scope } = {}) {
  if (!settings || !scope) return { status: 'unavailable' };
  const definitions = orderedSettings();
  const handles = registryAll();
  const handleById = new Map(handles.map(handle => [handle.id, handle]));
  const globalLayer = settings.getPersistedGlobalSettings?.() || {};
  const projectLayer = settings.getProjectSettings?.() || {};
  const requested = scope.requested || 'global';
  const targetLayer = requested === 'project' ? projectLayer : globalLayer;
  const checkScope = async expected => {
    const current = await currentScope();
    return current?.token === expected?.token && current?.cwd === expected?.cwd && current?.agentDir === expected?.agentDir;
  };
  const readItem = row => {
    const handle = handleById.get(row.id);
    const definition = row.definition || {};
    const leaf = pathValue(targetLayer, row.segments);
    let effective;
    try { effective = handle?.get(settings); } catch { effective = undefined; }
    let provenance = 'unavailable';
    try { provenance = handle?.provenance(settings) ?? provenance; } catch {}
    const secret = handle?.isCredential === true || definition.credential === true || definition.ui?.secret === true;
    const envValue = row.envName && Object.hasOwn(scope.env || {}, row.envName) ? scope.env[row.envName] : undefined;
    const value = secret ? null : clone(envValue !== undefined && row.envFallback ? envValue : effective);
    const choices = handle?.enumValues;
    return {
      id: row.id, token: tokenFor(row.id), label: String(label(definition)), description: String(definition.description || definition.ui?.description || ''),
      group: String(definition.ui?.group || definition.ui?.tab || 'Advanced'), section: String(definition.ui?.tab || 'Advanced'),
      consumer: String(definition.ui?.group || 'Advanced'), type: row.definition?.type || handle?.type || typeof effective,
      value, configured: secret ? handle?.isConfigured(settings) === true : undefined,
      sensitive: secret, present: leaf.present, persistedValue: secret ? null : clone(leaf.value),
      persistedFingerprint: createHash('sha256').update(JSON.stringify(leaf.present ? leaf.value : { absent: true })).digest('base64url'),
      secretKeys: secret && leaf.value && typeof leaf.value === 'object' && !Array.isArray(leaf.value) ? Object.keys(leaf.value) : undefined,
      provenance: safeProvenance(provenance), writeScope: requested === 'global' ? 'Selected profile · global layer' : 'This project',
      writable: requested === 'global' && Boolean(handle) && definition.readOnly !== true,
      choices: choices?.map(toChoice),
      minimum: definition.minimum ?? definition.min, maximum: definition.maximum ?? definition.max, step: definition.step,
      applies: row.envName && envValue !== undefined ? 'Environment override is active' : null,
      metadata: { id: row.id, segments: row.segments, envName: row.envName || null },
    };
  };
  const readSettings = ({ query = '', section = 'all' } = {}) => {
    const q = query.toLocaleLowerCase();
    const items = definitions.filter(row => {
      const item = readItem(row);
      if (section === 'models') return /model|advisor|subagent|agent|task|thinking|tier|prewalk|plan/i.test(`${row.id} ${item.group} ${item.description}`);
      if (section !== 'all' && item.section.toLowerCase() !== String(section).toLowerCase()) return false;
      return !q || `${row.id} ${item.label} ${item.description} ${item.group}`.toLocaleLowerCase().includes(q);
    }).map(readItem);
    return { status: 'ok', items, total: items.length, version: scope.version || '19.4.7' };
  };
  const readRoles = async ({ role, query = '' } = {}) => {
    const known = getKnownRoleIds(settings);
    const storage = lookup('modelRoleStorage')?.get(settings) || 'global';
    const normalizedQuery = String(query).toLocaleLowerCase();
    const readRole = id => {
      const candidates = modelRegistry ? roleCandidatePool(id, settings, modelRegistry) : [];
      const choices = candidates.filter(model => !normalizedQuery ||
        `${model.provider}/${model.id} ${model.name || ''}`.toLocaleLowerCase().includes(normalizedQuery))
        .map(model => ({ value: formatModelString(model), label: `${model.provider}/${model.id}` }));
      for (const other of known) if (other !== id) choices.push({ value: formatModelRoleAlias(other), label: `Use ${other} role` });
      const value = storage === 'project' ? settings.getProjectModelRole(id) : settings.getGlobalModelRole(id);
      return {
        role: id, value: clone(value), assignmentPresent: value !== undefined,
        resolvedValue: clone(settings.getModelRole(id)), writable: false, storage, choices,
      };
    };
    if (typeof role !== 'string') return {
      status: 'ok', roles: known, writable: false, storage,
      roleChoices: Object.fromEntries(known.map(id => [id, readRole(id)])),
    };
    if (!known.includes(role)) return error('unsupported');
    return { status: 'ok', ...readRole(role), roles: known, query,
      // The cold registry belongs to a scratch profile, not the target writer.
      ...(role === 'dictation' ? { providers: await dictationModule.dictationProviders({ active: false }) } : {}) };
  };
  const request = async ({ operation, payload = {} } = {}) => {
    if (!await checkScope(scope)) return error('stale');
    if (operation === 'coverage') return { status: 'ok', orderedIds: definitions.map(row => row.id), registryIds: registryAll().map(handle => handle.id), version: scope.version || '19.4.7' };
    if (operation === 'listSettings') return readSettings(payload);
    if (operation === 'roleChoices') return readRoles(payload);
    if (operation === 'eligibility') {
      const setupVersion = Number(lookup('setupVersion')?.get(settings) ?? 0);
      const setupWizardEnabled = lookup('startup.setupWizard')?.get(settings) !== false;
      const rawSkip = String(scope.env?.OMP_SKIP_SETUP ?? '').trim().toLowerCase();
      const skipSetup = rawSkip !== '' && !['0', 'false', 'no'].includes(rawSkip);
      return { status: 'ok', setupVersion, currentSetupVersion: CURRENT_SETUP_VERSION, setupWizardEnabled, skipSetup, modelAvailable: null, requiredSteps: [] };
    }
    if (operation !== 'applySetting' && operation !== 'setRole') return error('unsupported');
    return error('unavailable'); // Cold helper never writes the selected target.
  };
  return Object.freeze({ request, readSettings, readRoles, settings });
}
async function listComposerSkills(settings, scope) {
  const { cfgSkills, cfgDisabledExtensions, cfgExtensions } = await import('@oh-my-pi/pi-coding-agent/extensibility/settings');
  const options = cfgSkills.get(settings);
  if (!options.enableSkillCommands || !options.enabled) return { status: 'ok', skills: [] };
  const [{ initializeWithSettings }, { loadSkills, getSkillSlashCommandName }, { expandTilde }, dirs] = await Promise.all([
    import('@oh-my-pi/pi-coding-agent/discovery'),
    import('@oh-my-pi/pi-coding-agent/extensibility/skills'),
    import('@oh-my-pi/pi-coding-agent/tools/path-utils'),
    import('@oh-my-pi/pi-utils/dirs'),
  ]);
  const scratch = dirs.getAgentDir(), cwd = process.cwd();
  const release = initializeWithSettings(settings);
  try {
    dirs.setProjectDir(scope.cwd);
    if (scope.profile?.mode === 'named') dirs.setProfile(scope.profile.name);
    else dirs.setAgentDir(scope.agentDir);
    if (dirs.getAgentDir() !== scope.agentDir) throw new Error('Skill scope changed.');
    const { skills } = await loadSkills({
      ...options,
      cwd: scope.cwd,
      customDirectories: options.customDirectories.map(dir => path.resolve(scope.cwd, expandTilde(dir))),
      disabledExtensions: cfgDisabledExtensions.get(settings),
      extensionRoots: { explicit: [], mode: 'merge', configured: cfgExtensions.get(settings),
        configuredLevel: settings.extensionsSourceLevel() },
    });
    return { status: 'ok', skills: projectSkillCommands(skills.map(skill => ({
      name: getSkillSlashCommandName(skill), description: skill.description, source: 'skill',
    }))) };
  } finally {
    release();
    dirs.setProjectDir(cwd);
    dirs.setAgentDir(scratch);
  }
}

// The live registry migrates legacy models.json. Read only capacity metadata
// here, using OMP's config formats without initializing the target registry.
function savedModelCapacity(agentDir, registry, { provider, id }) {
  for (const file of ['models.yml', 'models.yaml', 'models.json']) {
    let fd;
    try {
      fd = fs.openSync(path.join(agentDir, file), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_INPUT) return error('unavailable');
      const bytes = Buffer.allocUnsafe(stat.size + 1);
      if (fs.readSync(fd, bytes) !== stat.size) return error('unavailable');
      const text = bytes.toString('utf8', 0, stat.size);
      const config = file.endsWith('.json') ? Bun.JSONC.parse(text) : Bun.YAML.parse(text);
      const definition = Object.hasOwn(config?.providers || {}, provider) ? config.providers[provider] : undefined;
      const override = Object.hasOwn(definition?.modelOverrides || {}, id) ? definition.modelOverrides[id] : undefined;
      const model = Array.isArray(definition?.models) && definition.models.find(row => row?.id === id);
      const capacity = override?.contextWindow ?? model?.contextWindow;
      if (capacity !== undefined) return Number.isSafeInteger(capacity) && capacity > 0 ? { status: 'ok', capacity } : error('unavailable');
      break;
    } catch (cause) { if (cause.code !== 'ENOENT') return error('unavailable'); }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  const capacity = registry?.find(provider, id)?.contextWindow;
  return Number.isSafeInteger(capacity) && capacity > 0 ? { status: 'ok', capacity } : error('unavailable');
}

export default async function settingsBridge(api) {

  let input = '';
  try { input = fs.readFileSync(3, 'utf8'); } catch {}
  let answer = error('invalid'), stage = 'parse-request';
  let exitAfterResponse = false;
  try {
    const request = JSON.parse(input.trim());
    if (request.operation === 'savedModelCapacity' && request.scope?.agentDir) {
      stage = 'saved-model-capacity';
      answer = savedModelCapacity(request.scope.agentDir, api.pi?.modelRegistry, request.payload);
    } else if (request.operation && request.scope?.cwd && request.scope?.agentDir) {
      const processEnvBefore = { ...process.env };
      const bunEnvBefore = {};
      const allowed = { ...process.env, HOME: request.scope.home || process.env.HOME };
      const discoverSkills = request.operation === 'listComposerSkills';
      exitAfterResponse = discoverSkills;
      if (discoverSkills) {
        for (const key of ['PI_CONFIG_DIR', 'PI_CONFIG_FILES', 'PI_CODING_AGENT_DIR', 'OMP_PROFILE', 'PI_PROFILE',
          'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) {
          bunEnvBefore[key] = Bun.env[key];
          delete Bun.env[key];
          delete allowed[key];
        }
      }
      for (const [key, value] of Object.entries(request.scope.env || {})) {
        if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(key) || typeof value !== 'string') continue;
        if (!Object.hasOwn(bunEnvBefore, key)) bunEnvBefore[key] = Bun.env[key];
        Bun.env[key] = value;
        if (discoverSkills && /^(?:PI_|OMP_|XDG_)/.test(key)) allowed[key] = value;
      }
      if (discoverSkills) Bun.env.OMP_OFFLINE = allowed.OMP_OFFLINE = '1';
      process.env = allowed;
      try {
        stage = 'load-readonly-settings';
        const options = { cwd: request.scope.cwd, agentDir: request.scope.agentDir, configFiles: request.scope.configFiles };
        const write = request.operation === 'applyGlobalSetting';
        // Only a host-issued global setting token can reach the write path. Passive
        // inventory continues to use loadReadOnly: no target DB or migration on read.
        if (write) {
          const row = lookup(request.payload?.settingId);
          if (request.scope.requested !== 'global' || !row || row.definition?.readOnly === true || row.isCredential ||
              row.definition?.credential || row.definition?.ui?.secret || !request.scope.token ||
              !Array.isArray(request.scope.expectedConfigFiles)) throw Error('Invalid detached write');
        }
        const settings = write ? await Settings.loadIsolated(options) : await Settings.loadReadOnly(options);
        stage = `operation-${request.operation}`;
        if (write) {
          const matches = () => settings.getCwd() === request.scope.cwd &&
            settings.getAgentDir() === request.scope.agentDir &&
            JSON.stringify(settings.getConfigFiles()) === JSON.stringify(request.scope.expectedConfigFiles);
          answer = await applyGlobalSetting(settings, request.scope, request.payload, matches);
        } else if (request.operation === 'listComposerSkills') answer = await listComposerSkills(settings, request.scope);
        else {
          const ops = await createSettingsOperations({ settings, scope: request.scope, modelRegistry: api.pi?.modelRegistry });
          answer = await ops.request({ operation: request.operation, payload: request.payload });
        }
        stage = 'finish-settings-read';
        await settings.cancelPendingSaves?.();
      } finally {
        process.env = processEnvBefore;
        for (const [key, value] of Object.entries(bunEnvBefore)) if (value === undefined) delete Bun.env[key]; else Bun.env[key] = value;
      }
    }
  } catch (cause) { answer = { status: 'unavailable', failure: { stage, name: String(cause?.name || 'Error'), code: String(cause?.code || '') } }; }
  const frame = JSON.stringify({ status: answer?.status === 'ok' ? 'ok' : answer?.status || 'unavailable', result: answer });
  const response = Buffer.byteLength(frame) < MAX_INPUT ? frame :
    JSON.stringify({ status: 'too-large', result: { status: 'too-large', failure: 'response-limit' } });
  fs.writeSync(4, response + '\n');
  if (exitAfterResponse) process.exit(0);
}
