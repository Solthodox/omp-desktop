import { createHash } from 'node:crypto';
import dictationModule from './dictation-provider.cjs';
import fs from 'node:fs';
import readline from 'node:readline';
import { lookup, all as registryAll } from '@oh-my-pi/pi-coding-agent/config/registry';
import { CURRENT_SETUP_VERSION } from '@oh-my-pi/pi-coding-agent/config/setup-version';
import { orderedSettings } from '@oh-my-pi/pi-coding-agent/config/all-settings';
import { getKnownRoleIds, roleCandidatePool } from '@oh-my-pi/pi-coding-agent/config/model-roles';
import { formatModelString } from '@oh-my-pi/pi-coding-agent/config/model-resolver';
import { formatModelRoleAlias } from '@oh-my-pi/pi-coding-agent/config/model-roles';
import { composerMcpStatus } from '../chat/composer-mcp.mjs';
import { runNativeControl } from '../chat/assistant-native-control.cjs';
import { getOAuthCredentialProvider } from '@oh-my-pi/pi-ai/oauth';

const MAX_FRAME = 1_048_576;
const ok = fields => ({ status: 'ok', ...fields });
const fail = status => ({ status });
const clone = (value, depth = 0) => {
  if (depth > 8 || value === undefined) return null;
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.slice(0, 200).map(item => clone(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value).slice(0, 200)) out[key] = clone(item, depth + 1);
    return out;
  }
  return null;
};
const pathValue = (root, segments) => {
  let value = root;
  for (const key of segments) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return { present: false, value: undefined };
    value = value[key];
  }
  return { present: true, value };
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const globalLayer = settings => settings.getPersistedGlobalSettings?.() || {};
const itemFrame = (setting, settings, scope, layer) => {
  const definition = setting.definition;
  const project = scope.requested === 'project';
  const leaf = pathValue(layer, setting.segments);
  const secret = setting.isCredential === true || definition.credential === true || definition.ui?.secret === true;
  let effective, provenance;
  try { effective = setting.get(settings); provenance = setting.provenance(settings); } catch { return null; }
  return {
    id: setting.id, label: definition.ui?.label || setting.id,
    type: definition.type || setting.type || typeof effective,
    sensitive: secret, present: leaf.present, persistedValue: secret ? null : clone(leaf.value),
    persistedFingerprint: createHash('sha256').update(JSON.stringify(leaf.present ? leaf.value : { absent: true })).digest('base64url'),
    value: secret ? null : clone(effective), configured: secret ? setting.isConfigured(settings) : undefined,
    provenance, writeScope: project ? 'This project' : 'Selected profile · global layer',
    writable: scope.requested === 'global' && !definition.readOnly,
    choices: setting.enumValues?.map(value => ({ value, label: value })),
    minimum: definition.minimum ?? definition.min, maximum: definition.maximum ?? definition.max, step: definition.step,
    metadata: { id: setting.id, segments: setting.segments, envName: setting.envName || null },
  };
};

function assertScope(ctx, settings, scope) {
  if (!ctx || ctx.agent?.kind !== 'main' || !settings || !scope || typeof scope.token !== 'string') return false;
  if (ctx.cwd !== scope.cwd || settings.getCwd?.() !== scope.cwd || settings.getAgentDir?.() !== scope.agentDir) return false;
  const files = settings.getConfigFiles?.() || [];
  return Array.isArray(scope.configFiles) && same(files, scope.configFiles) &&
    (!scope.sessionId || ctx.sessionManager?.getSessionId?.() === scope.sessionId);
}

async function readOperation(ctx, settings, modelRegistry, request) {
  const { operation, scope, payload = {} } = request;
  if (!assertScope(ctx, settings, scope)) return fail('stale');
  if (operation === 'refreshModels') {
    const providerId = payload.providerId;
    if (typeof providerId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(providerId)) return fail('invalid');
    if (!modelRegistry) return fail('unavailable');
    try {
      await modelRegistry.refreshProvider(getOAuthCredentialProvider(providerId), 'online');
    } catch { return fail('unavailable'); }
    await ctx.refreshScopedModels?.();
    if (!assertScope(ctx, settings, scope)) return fail('stale');
    return ok({ providerId });
  }
  if (operation === 'eligibility') {
    const setupVersion = Number(lookup('setupVersion')?.get(settings) ?? 0);
    const setupWizardEnabled = lookup('startup.setupWizard')?.get(settings) !== false;
    const rawSkip = String(process.env.OMP_SKIP_SETUP ?? '').trim().toLowerCase();
    const skipSetup = rawSkip !== '' && !['0', 'false', 'no'].includes(rawSkip);
    return ok({ setupVersion, currentSetupVersion: CURRENT_SETUP_VERSION, setupWizardEnabled,
      skipSetup, modelAvailable: null, requiredSteps: [] });
  }
  if (operation === 'listSettings') {
    const query = String(payload.query || '').toLocaleLowerCase();
    const section = payload.section || 'all';
    const rows = orderedSettings();
    const handles = new Map(registryAll().map(item => [item.id, item]));
    const items = [];
    const offset = payload.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) return fail('invalid');
    const layer = scope.requested === 'project' ? settings.getProjectSettings?.() : globalLayer(settings);
    let matched = 0, bytes = 0;
    for (const row of rows) {
      const setting = handles.get(row.id);
      if (!setting) continue;
      const item = itemFrame(setting, settings, scope, layer);
      if (!item) continue;
      if (section === 'models' && !/model|advisor|subagent|agent|task|thinking|tier|prewalk|plan/i.test(`${row.id} ${item.group} ${item.description}`)) continue;
      if (section !== 'all' && section !== 'models' && section !== 'settings') return fail('invalid');
      if (query && !`${row.id} ${item.label} ${item.description} ${item.group}`.toLocaleLowerCase().includes(query)) continue;
      if (matched++ < offset) continue;
      bytes += Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes > 220 * 1024) {
        if (!items.length) return fail('too-large');
        return ok({ items, nextOffset: offset + items.length, version: scope.version });
      }
      items.push(item);
    }
    return ok({ items, total: offset + items.length, version: scope.version || '19.4.7' });
  }
  if (operation === 'roleChoices') {
    const roles = getKnownRoleIds(settings);
    const role = payload.role;
    const storage = lookup('modelRoleStorage')?.get(settings) || 'global';
    const readRole = (id, catalog, indexes) => {
      const candidates = roleCandidatePool(id, settings, modelRegistry);
      const query = String(payload.query || '').toLocaleLowerCase();
      const choices = [];
      const catalogIndexes = [];
      for (const model of candidates) {
        if (query && !`${model.provider}/${model.id} ${model.name || ''}`.toLocaleLowerCase().includes(query)) continue;
        const value = formatModelString(model);
        const label = `${model.provider}/${model.id}`;
        if (catalog && indexes) {
          let index = indexes.get(value);
          if (index === undefined) {
            index = catalog.length; indexes.set(value, index); catalog.push({ value, label });
          }
          catalogIndexes.push(index);
        } else choices.push({ value, label });
      }
      for (const other of roles) if (other !== id) choices.push({ value: formatModelRoleAlias(other), label: `Use ${other} role` });
      const targetValue = storage === 'project' ? settings.getProjectModelRole(id) : settings.getGlobalModelRole(id);
      return {
        role: id, roles, value: clone(targetValue), assignmentPresent: targetValue !== undefined,
        resolvedValue: clone(settings.getModelRole(id)), choices, catalogIndexes, writable: true, storage,
      };
    };
    if (typeof role !== 'string') {
      const catalog = [], indexes = new Map(), roleChoices = {};
      for (const id of roles) roleChoices[id] = readRole(id, catalog, indexes);
      const result = { roles, storage, writable: true, catalog, roleChoices };
      if (Buffer.byteLength(JSON.stringify(result)) > 220 * 1024) {
        for (const item of Object.values(roleChoices)) delete item.catalogIndexes;
        return ok({ roles, storage, writable: true, oversized: true, roleChoices });
      }
      return ok(result);
    }
    if (!roles.includes(role)) return fail('unsupported');
    const result = readRole(role);
    delete result.catalogIndexes;
    if (role === 'dictation' && !payload.query) {
      let cache;
      try { ({ isSttModelCached: cache } = await import('@oh-my-pi/pi-coding-agent/stt/downloader')); } catch {}
      result.providers = await dictationModule.dictationProviders({
        all: modelRegistry.getAll('stt'), available: roleCandidatePool(role, settings, modelRegistry), cache,
        effective: settings.getModelRole(role),
      });
      if (!assertScope(ctx, settings, scope)) return fail('stale');
    }
    return ok(result);
  }
  return fail('unsupported');
}

// Shared by an authenticated live writer and an explicitly confirmed, sessionless
// operation. The caller selects the OMP Settings object and verifies its scope.
export async function applyGlobalSetting(settings, scope, payload, scopeMatches) {
  if (!scopeMatches()) return fail('stale');
  if (scope.requested !== 'global') return fail('unavailable');
  const settingId = payload.settingId;
  const row = orderedSettings().find(item => item.id === settingId);
  const setting = lookup(settingId);
  if (!row || !setting || row.definition?.readOnly === true || typeof payload.token !== 'string' || !payload.expectedLeaf ||
      typeof payload.expectedLeaf.fingerprint !== 'string' || !payload.edit || typeof payload.edit !== 'object') return fail('unsupported');
  const beforeLeaf = pathValue(globalLayer(settings), row.segments);
  const beforeFingerprint = createHash('sha256').update(JSON.stringify(beforeLeaf.present ? beforeLeaf.value : { absent: true })).digest('base64url');
  if (beforeLeaf.present !== payload.expectedLeaf.present || beforeFingerprint !== payload.expectedLeaf.fingerprint)
    return { status: 'conflict', message: 'The persisted value changed. Reload and review it before saving.' };
  if (setting.isCredential && setting.type === 'record' && payload.edit.kind === 'set') return fail('unsupported');
  const { kind, value } = payload.edit;
  if (kind === 'set') setting.set(settings, value);
  else if (kind === 'unset') setting.unset(settings);
  else if (kind === 'setEntry' && setting.type === 'record' && typeof payload.edit.key === 'string') setting.setEntry(settings, payload.edit.key, value);
  else if (kind === 'setMember' && setting.type === 'array' && typeof payload.edit.item === 'string' && typeof payload.edit.member === 'boolean') setting.setMember(settings, payload.edit.item, { member: payload.edit.member });
  else return fail('unsupported');
  await settings.flush();
  if (!scopeMatches()) return fail('stale');
  const afterLeaf = pathValue(globalLayer(settings), row.segments);
  if (kind === 'unset' && afterLeaf.present) return fail('conflict');
  if (kind === 'set' && (!afterLeaf.present || (!same(afterLeaf.value, value) && beforeFingerprint === createHash('sha256').update(JSON.stringify(afterLeaf.present ? afterLeaf.value : { absent: true })).digest('base64url')))) return fail('conflict');
  if (kind === 'setEntry') {
    const entry = pathValue(afterLeaf.value, [payload.edit.key]);
    if (value === undefined ? entry.present : !entry.present || !same(entry.value, value)) return fail('conflict');
  }
  if (kind === 'setMember') {
    const contains = Array.isArray(afterLeaf.value) && afterLeaf.value.includes(payload.edit.item);
    if (contains !== payload.edit.member) return fail('conflict');
  }
  const effective = setting.get(settings);
  return { status: 'saved', present: afterLeaf.present, persistedFingerprint: createHash('sha256').update(JSON.stringify(afterLeaf.present ? afterLeaf.value : { absent: true })).digest('base64url'), value: setting.isCredential ? null : clone(effective), provenance: setting.provenance(settings) };
}

async function mutateOperation(ctx, settings, modelRegistry, request) {
  const { operation, scope, payload = {} } = request;
  request.stage = 'scope-check';
  if (!assertScope(ctx, settings, scope)) return fail('stale');
  request.stage = 'reload-settings';
  await settings.reloadFromDisk?.();
  request.stage = 'scope-recheck';
  if (!assertScope(ctx, settings, scope)) return fail('stale');
  if (operation === 'applySetting')
    return applyGlobalSetting(settings, scope, payload, () => assertScope(ctx, settings, scope));
  if (operation === 'setRole') {
    const role = payload.role, selection = payload.selection;
    if (typeof role !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(role) || !selection || typeof selection !== 'object' || !payload.expected) return fail('unsupported');
    const roleStorage = lookup('modelRoleStorage')?.get(settings) || 'global';
    const target = roleStorage === 'project' ? settings.getProjectModelRole(role) : settings.getGlobalModelRole(role);
    const expectedValue = payload.expected.value === null ? undefined : payload.expected.value;
    if (payload.expected.storage !== roleStorage || !same(target, expectedValue)) return fail('conflict');
    const selected = selection.value === '' || selection.value === null ? undefined : selection.value;
    if (role === 'dictation' && selected === 'codex') return fail('unsupported');
    if (selected !== undefined) {
      if (typeof selected !== 'string') return fail('unsupported');
      if (selected.startsWith('@')) {
        const referencedRole = selected.slice(1);
        if (!getKnownRoleIds(settings).includes(referencedRole) || referencedRole === role) return fail('unsupported');
      } else {
        const codexBridgeModel = role === 'dictation' && selected === 'omp-codex-dictation/codex-dictation' &&
          typeof modelRegistry.getAll === 'function' &&
          modelRegistry.getAll('stt').some(model => formatModelString(model) === selected);
        if (!codexBridgeModel && !roleCandidatePool(role, settings, modelRegistry).some(model => formatModelString(model) === selected)) {
          return fail('unsupported');
        }
      }
    }
    if (roleStorage === 'project') {
      if (selected === undefined) settings.clearProjectModelRole(role);
      else settings.setProjectModelRole(role, selected);
    } else settings.setModelRole(role, selected);
    await settings.flush();
    if (!assertScope(ctx, settings, scope)) return fail('stale');
    const after = roleStorage === 'project' ? settings.getProjectModelRole(role) : settings.getGlobalModelRole(role);
    if (!same(after, selected)) return fail('conflict');
    return { status: 'saved', role, value: clone(settings.getModelRole(role)), storage: roleStorage };
  }
  return fail('unsupported');
}

export async function handleLiveSettingsRequest(ctx, settings, request) {
  const { operation } = request || {};
  if (!['listSettings', 'applySetting', 'roleChoices', 'setRole', 'eligibility', 'refreshModels'].includes(operation)) return fail('unsupported');
  if (!settings) return fail('unavailable');
  const result = ['applySetting', 'setRole'].includes(operation)
    ? await mutateOperation(ctx, settings, ctx?.modelRegistry, request)
    : await readOperation(ctx, settings, ctx?.modelRegistry, request);
  if (operation === 'roleChoices' && Buffer.byteLength(JSON.stringify(result)) > 220 * 1024)
    return { status: 'too-large', message: 'Search to narrow the eligible model list.' };
  return result;
}

/** Additive trusted OMP extension; no tools, commands, prompts, or renderer API. */
export default function liveSettingsBridge(api) {
  let activeContext;
  const bind = (_event, ctx) => { if (ctx?.agent?.kind === 'main') activeContext = ctx; };
  api.on('session_start', bind);
  api.on('session_switch', bind);
  api.on('session_shutdown', (_event, ctx) => { if (!ctx?.agent || ctx.agent.kind === 'main') activeContext = undefined; });
  const input = fs.createReadStream(null, { fd: 3, autoClose: false });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  lines.on('line', line => {
    if (Buffer.byteLength(line) > MAX_FRAME) return;
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (typeof request?.id !== 'string' || request.id.length > 128) return;
    const reply = async () => {
      let result = fail('unavailable');
      try {
        request.stage = 'select-settings';
        const settings = activeContext?.settings || api.pi.settings;
        request.stage = 'dispatch-operation';
        if (request.operation === 'readComposerContextPolicy') {
          const scope = request.scope;
          if (activeContext?.agent?.kind === 'main' && settings && scope?.cwd === activeContext.cwd &&
              activeContext.sessionManager.getSessionId() === scope.sessionId &&
              activeContext.sessionManager.getSessionFile() === scope.sessionFile) {
            const enabled = lookup('extendedContext')?.get(settings);
            if (typeof enabled === 'boolean') result = { status: 'ready', enabled };
          }
        } else if (request.operation === 'listAssistantTuiModes') {
          const scope=request.scope, ctx=activeContext;
          const current=()=>ctx===activeContext && ctx?.agent?.kind==='main' && ctx.cwd===scope?.cwd &&
            ctx.sessionManager?.getSessionId?.()===scope.sessionId && ctx.sessionManager?.getSessionFile?.()===scope.sessionFile;
          if(current()) {
            const { BUILTIN_SLASH_COMMANDS_INTERNAL }=await import('@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry');
            if(current()) result={status:'ready',commands:BUILTIN_SLASH_COMMANDS_INTERNAL
              .filter(c=>!c.handle && c.handleTui && ['plan','goal','vibe'].includes(c.name))
              .map(c=>({name:c.name,source:'tui',aliases:c.aliases,subcommands:c.subcommands}))};
          }
        } else if (request.operation === 'assistantNativeControl') {
          const getRoot=()=>{
            const session=api.pi.AgentRegistry?.global?.()?.get?.(api.pi.MAIN_AGENT_ID)?.session;
            return typeof api.pi.AgentSession==='function' && session instanceof api.pi.AgentSession ? {ctx:activeContext,session} : null;
          };
          const root=getRoot();
          if(root) result=await runNativeControl({...root,scope:request.scope,request:request.payload,getCurrent:getRoot,
            readSkillful:settings=>lookup('skillful')?.get(settings)});
        } else if (request.operation === 'listComposerMcp') {
          result = composerMcpStatus(activeContext, request.scope || {});
        } else if (activeContext?.agent?.kind === 'main' && settings) {
          result = await handleLiveSettingsRequest(activeContext, settings, request);
        }
      } catch (cause) {
        result = { ...fail(cause?.name === 'TypeError' ? 'invalid' : 'unavailable'), failure: { stage: request.stage || 'dispatch', name: String(cause?.name || 'Error') } };
      }
      const frame = JSON.stringify({ id: request.id, result });
      const response = Buffer.from((Buffer.byteLength(frame) <= MAX_FRAME ? frame :
        JSON.stringify({ id: request.id, result: fail('too-large') })) + '\n');
      for (let offset = 0; offset < response.length;) {
        const written = fs.writeSync(4, response, offset, response.length - offset);
        if (!written) break;
        offset += written;
      }
    };
    void reply();
  });
}
