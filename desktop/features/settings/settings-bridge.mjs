import { createHash } from 'node:crypto';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { CURRENT_SETUP_VERSION } from '@oh-my-pi/pi-coding-agent/config/setup-version';
import fs from 'node:fs';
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
    return { status: 'ok', items, total: items.length, version: '19.4.7' };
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
    return { status: 'ok', ...readRole(role), roles: known, query };
  };
  const request = async ({ operation, payload = {} } = {}) => {
    if (!await checkScope(scope)) return error('stale');
    if (operation === 'coverage') return { status: 'ok', orderedIds: definitions.map(row => row.id), registryIds: registryAll().map(handle => handle.id), version: '19.4.7' };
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
export default async function settingsBridge(api) {

  let input = '';
  try { input = fs.readFileSync(3, 'utf8'); } catch {}
  let answer = error('invalid'), stage = 'parse-request';
  try {
    const request = JSON.parse(input.trim());
    if (request.operation && request.scope?.cwd && request.scope?.agentDir) {
      const processEnvBefore = { ...process.env };
      const bunEnvBefore = {};
      const allowed = { ...process.env, HOME: request.scope.home || process.env.HOME };
      for (const [key, value] of Object.entries(request.scope.env || {})) {
        if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(key) || typeof value !== 'string') continue;
        bunEnvBefore[key] = Bun.env[key];
        Bun.env[key] = value;
      }
      process.env = allowed;
      try {
        stage = 'load-readonly-settings';
        const settings = await Settings.loadReadOnly({ cwd: request.scope.cwd, agentDir: request.scope.agentDir, configFiles: request.scope.configFiles });
        stage = 'create-settings-operations';
        const ops = await createSettingsOperations({ settings, scope: request.scope, modelRegistry: api.pi?.modelRegistry });
        stage = `operation-${request.operation}`;
        answer = await ops.request({ operation: request.operation, payload: request.payload });
        stage = 'finish-settings-read';
        await settings.cancelPendingSaves?.();
      } finally {
        process.env = processEnvBefore;
        for (const [key, value] of Object.entries(bunEnvBefore)) if (value === undefined) delete Bun.env[key]; else Bun.env[key] = value;
      }
    }
  } catch (cause) { answer = { status: 'unavailable', failure: { stage, name: String(cause?.name || 'Error'), code: String(cause?.code || '') } }; }
  const frame = JSON.stringify({ status: answer?.status === 'ok' ? 'ok' : answer?.status || 'unavailable', result: answer });
  if (Buffer.byteLength(frame) <= MAX_INPUT) fs.writeSync(4, frame + '\n');
}
