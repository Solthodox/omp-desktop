'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
  TOOL_DEFINITIONS,
  ASSISTANT_INSTRUCTIONS,
  MAX_RECEIPTS,
  validateToolCall,
  projectMcpResult,
  mcpError,
} = require('./tools.cjs');
const {
  computeGrantDigest,
  fingerprintWorkspace,
  getAssistantPrefs,
  saveAssistantPrefs,
  clearRememberedGrant,
} = require('./preferences.cjs');

async function canonicalizeCustomWorkspaces(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const seen = new Set();
  const valid = [];
  for (const candidate of candidates) {
    if (valid.length >= 32) break;
    if (typeof candidate !== 'string' || !path.isAbsolute(candidate.trim())) continue;
    try {
      const real = await fs.realpath(candidate.trim());
      const st = await fs.stat(real);
      if (!st.isDirectory()) continue;
      if (seen.has(real)) continue;
      seen.add(real);
      valid.push(real);
    } catch {
      // Ignore nonexistent or unreadable localStorage entries.
    }
  }
  return valid;
}

function buildGrantDialogDetail({ providerLabel, profileLabel, mode, customWorkspaces }) {
  const scopeDesc = mode === 'remember'
    ? `Duration: Remembered for this ${providerLabel} account, installation, and OMP profile (${profileLabel}) across restarts.`
    : `Duration: This session only — ends when ${providerLabel} disconnects, you change OMP profile, revoke access, or quit OMP Desktop.`;
  const capabilities =
    `What ${providerLabel} can access in OMP profile "${profileLabel}":\n` +
    '• Read project folders, chat lists, prior chat history, and model replies (sent to Dot).\n' +
    '• Create/open OMP chats, send prompts, spend your configured provider usage, and run your configured OMP tools.\n' +
    '• Open and run commands in an unsandboxed per-chat Linux terminal shell.\n' +
    '• Read, navigate, and interact with embedded Browser tabs across this OMP profile, including signed-in sites and background chats, or use an isolated browser guest.\n' +
    '• Open and manage the chat-scoped Web3 Audit War Room.';
  const boundaries =
    'Boundaries:\n' +
    '• Connect PC already allows Dot to run commands and access files on this PC.\n' +
    '• Revoking OMP access stops OMP Desktop orchestration without disconnecting the PC from Dot.\n' +
    '• Neither Connect PC nor Allow OMP access grants screen or pointer/keyboard Computer Use permission.\n' +
    '• Tool approvals, HTML forms, and Plan reviews stay human-only in OMP Desktop.';
  const extraDirs = customWorkspaces.length
    ? `\n\nAdditional empty workspaces included for this profile (${customWorkspaces.length}):\n` +
      customWorkspaces.map(dir => `• ${dir}`).join('\n')
    : '';
  return `${scopeDesc}\n\n${capabilities}\n\n${boundaries}${extraDirs}`;
}

function createAssistantHost({
  providers = [{ id: 'dot', label: 'Dot' }],
  workspaces,
  confirm = async () => false,
  userDataDir = '',
  onChange = () => {},
  now = () => Date.now(),
} = {}) {
  if (!workspaces) throw new TypeError('workspaces adapter is required');

  const providerRegistry = new Map();
  for (const provider of providers) {
    if (!provider || typeof provider.id !== 'string' || !provider.id) continue;
    providerRegistry.set(provider.id, {
      id: provider.id,
      label: typeof provider.label === 'string' && provider.label ? provider.label : provider.id,
      enabled: false,
      connected: false,
      binding: '',
      verifiedBinding: '',
      dotName: '',
      discoveredAt: 0,
      lastCallAt: 0,
    });
  }

  let revision = 0;
  let epoch = 0;
  let disposed = false;
  let suspended = false;
  let prefsLoad;
  let preferenceWrites = Promise.resolve();
  let preferenceGeneration = 0;
  let persisted = { remember: null };
  let persistError = '';
  let grant = null; // null | { epoch, providerId, binding, scopeKey, mode, profileLabel, customWorkspaces: Set<string>, receipts: Map, endReason: string }
  let currentScope = null; // { scopeKey, executable, version, profile, profileLabel, project }
  let pendingCandidateCustom = []; // last candidate custom folders provided by UI for Remember matching
  const lastEndReasonByScope = new Map();
  const activeWaits = new Set(); // Set<AbortController>

  function notify() {
    if (disposed) return;
    revision += 1;
    try { onChange(revision); } catch { /* ignore */ }
  }

  function ensurePrefsLoaded() {
    return prefsLoad ??= userDataDir && !preferenceGeneration
      ? getAssistantPrefs(userDataDir).then(saved => {
          if (!preferenceGeneration) persisted = saved;
        })
      : Promise.resolve();
  }

  function writePreferences(write) {
    const operation = preferenceWrites.then(write);
    preferenceWrites = operation.catch(() => {});
    return operation;
  }

  function abortActiveWaits(reason = 'OMP access ended.') {
    for (const ac of [...activeWaits]) {
      activeWaits.delete(ac);
      try { ac.abort(new Error(reason)); } catch { /* ignore */ }
    }
  }

  function invalidateGrantSync(reason = 'OMP access revoked.', { preserveRemembered = false } = {}) {
    const prevGrant = grant;
    const hadGrant = Boolean(prevGrant);
    if (prevGrant) {
      if (!prevGrant.endReason) prevGrant.endReason = reason;
      if (prevGrant.scopeKey) lastEndReasonByScope.set(prevGrant.scopeKey, prevGrant.endReason);
    }
    epoch += 1;
    grant = null;
    abortActiveWaits(reason);
    if (hadGrant) {
      try { workspaces.endGrant?.(reason); } catch { /* ignore */ }
    }
    if (!preserveRemembered) {
      preferenceGeneration += 1;
      persisted = { remember: null };
    }
    notify();
  }

  function matchRememberedCustomWorkspaces(scopeKey, candidates) {
    const remembered = persisted.remember?.customWorkspaces || [];
    if (!remembered.length || !candidates.length) return [];
    const allowed = new Set(remembered);
    return candidates.filter(dir => allowed.has(fingerprintWorkspace(scopeKey, dir)));
  }

  function tryActivateRemembered(providerId) {
    if (disposed || suspended || persistError || grant) return false;
    const provider = providerRegistry.get(providerId);
    if (!provider || !provider.enabled || !provider.connected || !provider.binding) return false;
    if (!currentScope?.scopeKey) return false;
    if (!persisted.remember?.digest) return false;
    const expected = computeGrantDigest({
      providerId,
      binding: provider.binding,
      scopeKey: currentScope.scopeKey,
    });
    if (!expected || expected !== persisted.remember.digest) return false;
    const confirmedCustom = matchRememberedCustomWorkspaces(currentScope.scopeKey, pendingCandidateCustom);
    const nextEpoch = ++epoch;
    grant = {
      epoch: nextEpoch,
      providerId,
      binding: provider.binding,
      scopeKey: currentScope.scopeKey,
      mode: 'remember',
      profileLabel: currentScope.profileLabel || 'Default',
      customWorkspaces: new Set(confirmedCustom),
      receipts: new Map(),
      endReason: '',
    };
    workspaces.beginGrant?.({
      epoch: nextEpoch,
      providerId,
      scopeKey: currentScope.scopeKey,
      scope: currentScope,
      customWorkspaces: [...grant.customWorkspaces],
    });
    notify();
    return true;
  }

  function getActiveGrantFor(providerId) {
    if (disposed || suspended || !grant) return null;
    if (grant.providerId !== providerId) return null;
    const provider = providerRegistry.get(providerId);
    if (!provider || !provider.enabled || !provider.connected || !provider.binding || provider.binding !== grant.binding) {
      return null;
    }
    if (!currentScope?.scopeKey || currentScope.scopeKey !== grant.scopeKey) return null;
    return grant;
  }

  function setProviderState(providerId, nextState = {}) {
    const provider = providerRegistry.get(providerId);
    if (!provider || disposed) return;
    const prevEnabled = provider.enabled;
    const prevConnected = provider.connected;
    const prevBinding = provider.binding;

    if (typeof nextState.enabled === 'boolean') provider.enabled = nextState.enabled;
    if (typeof nextState.connected === 'boolean') provider.connected = nextState.connected;
    if (typeof nextState.binding === 'string') provider.binding = nextState.binding;
    if (typeof nextState.dotName === 'string') provider.dotName = nextState.dotName;

    const becameDisabled = prevEnabled && !provider.enabled;
    const lostConnection = !provider.enabled || !provider.connected || !provider.binding;
    const bindingChanged = Boolean(provider.connected && provider.binding &&
      provider.verifiedBinding && provider.verifiedBinding !== provider.binding);
    if (provider.connected && provider.binding) provider.verifiedBinding = provider.binding;

    if (becameDisabled) {
      void revoke('Dot was disabled.', { forget: true });
      return;
    }

    if (bindingChanged) {
      void revoke('OMP access was revoked because a different Dot or Codex account connected.', { forget: true });
      return;
    }

    if (lostConnection) {
      if (grant && grant.providerId === providerId) {
        const keepRemembered = grant.mode === 'remember';
        invalidateGrantSync(
          keepRemembered ? 'Dot disconnected; remembered OMP access is dormant.' : 'Session OMP access ended because Dot disconnected.',
          { preserveRemembered: keepRemembered },
        );
        return;
      }
      if (prevConnected !== provider.connected || prevEnabled !== provider.enabled || prevBinding !== provider.binding) {
        epoch += 1;
        notify();
      }
      return;
    }

    if (!tryActivateRemembered(providerId)) {
      void ensurePrefsLoaded().then(() => tryActivateRemembered(providerId)).catch(() => {});
    }
    if (prevConnected !== provider.connected || prevEnabled !== provider.enabled || prevBinding !== provider.binding) {
      notify();
    }
  }

  function setScope(nextScope) {
    if (disposed) return;
    const nextKey = typeof nextScope?.scopeKey === 'string' ? nextScope.scopeKey : '';
    const prevKey = currentScope?.scopeKey || '';
    currentScope = nextKey ? { ...nextScope } : null;
    if (prevKey === nextKey) return;
    if (!grant) epoch += 1;
    if (grant && grant.scopeKey !== nextKey) {
      const keepRemembered = grant.mode === 'remember';
      invalidateGrantSync(
        keepRemembered ? 'Profile changed; remembered OMP access is dormant.' : 'Session OMP access ended because the OMP profile changed.',
        { preserveRemembered: keepRemembered },
      );
    }
    if (nextKey && !grant) {
      for (const providerId of providerRegistry.keys()) {
        if (tryActivateRemembered(providerId)) break;
      }
    }
    notify();
  }

  function registerConfirmedCustomWorkspace(scopeKey, canonicalPath) {
    if (!grant || grant.scopeKey !== scopeKey || typeof canonicalPath !== 'string' || !path.isAbsolute(canonicalPath)) {
      return;
    }
    if (grant.customWorkspaces.has(canonicalPath)) return;
    grant.customWorkspaces.add(canonicalPath);
    if (!pendingCandidateCustom.includes(canonicalPath)) {
      pendingCandidateCustom.push(canonicalPath);
    }
    workspaces.addCustomWorkspace?.(grant.epoch, canonicalPath);
    if (grant.mode === 'remember' && userDataDir && persisted.remember?.digest) {
      const fp = fingerprintWorkspace(scopeKey, canonicalPath);
      const owner = grant;
      if (fp) void writePreferences(async () => {
        if (grant !== owner || !persisted.remember || persisted.remember.customWorkspaces.includes(fp)) return;
        const generation = preferenceGeneration;
        const saved = await saveAssistantPrefs(userDataDir, {
          remember: {
            digest: persisted.remember.digest,
            customWorkspaces: [...persisted.remember.customWorkspaces, fp],
          },
        });
        if (generation === preferenceGeneration) persisted = saved;
      }).catch(() => {});
    }
    notify();
  }

  async function grantAccess({ providerId = 'dot', mode = 'session', customWorkspaces = [], current = () => true } = {}) {
    await ensurePrefsLoaded();
    if (disposed) return { status: 'unavailable', message: 'AI Assistant is shut down.' };
    if (mode !== 'session' && mode !== 'remember') {
      return { status: 'invalid', message: 'Invalid grant mode.' };
    }
    if (persistError) {
      return { status: 'unavailable', message: persistError };
    }
    const provider = providerRegistry.get(providerId);
    if (!provider || !provider.enabled) {
      return { status: 'unavailable', message: 'Enable AI Assistant in Settings → Integrations → AI Assistant first.' };
    }
    if (!provider.connected || !provider.binding) {
      return { status: 'unavailable', message: 'Connect and attach this PC to Dot before granting OMP access.' };
    }
    if (suspended) {
      return { status: 'unavailable', message: 'Cannot grant OMP access while the computer is suspended.' };
    }
    const scope = currentScope || workspaces.currentScope?.();
    if (!scope?.scopeKey) {
      return { status: 'unavailable', message: 'Wait for OMP to detect the active profile before granting access.' };
    }
    currentScope = { ...scope };

    const beforeEpoch = epoch;
    const expectedBinding = provider.binding;
    const expectedScopeKey = scope.scopeKey;
    const stillCurrent = () => !disposed && !suspended && epoch === beforeEpoch && current() &&
      provider.enabled && provider.connected && provider.binding === expectedBinding &&
      currentScope?.scopeKey === expectedScopeKey;
    const staleGrant = { status: 'stale', message: 'Connection, profile, or workspace changed while confirming OMP access.' };
    const confirmedDirs = await canonicalizeCustomWorkspaces(customWorkspaces);
    if (!stillCurrent()) return staleGrant;
    const providerLabel = provider.dotName || provider.label;
    const profileLabel = scope.profileLabel || 'Default';

    let approved = false;
    try {
      approved = Boolean(await confirm({
        type: 'question',
        title: 'Allow OMP access?',
        message: `Allow ${providerLabel} to control OMP chats and Workspace in profile "${profileLabel}"?`,
        detail: buildGrantDialogDetail({
          providerLabel,
          profileLabel,
          mode,
          customWorkspaces: confirmedDirs,
        }),
        confirmLabel: 'Allow OMP access',
      }));
    } catch {
      approved = false;
    }
    if (!approved) {
      return { status: 'canceled', snapshot: snapshot(expectedScopeKey) };
    }

    if (!stillCurrent()) return staleGrant;
    return writePreferences(async () => {
      if (!stillCurrent()) return staleGrant;
      const oldPrefs = persisted;
      const remember = mode === 'remember' ? {
        digest: computeGrantDigest({ providerId, binding: expectedBinding, scopeKey: expectedScopeKey }),
        customWorkspaces: confirmedDirs.map(dir => fingerprintWorkspace(expectedScopeKey, dir)).filter(Boolean),
      } : null;
      if (userDataDir && (remember || oldPrefs.remember)) {
        try {
          await saveAssistantPrefs(userDataDir, { remember });
          if (!stillCurrent()) {
            await saveAssistantPrefs(userDataDir, persisted);
            return staleGrant;
          }
        } catch {
          return { status: 'error', message: 'Could not update the saved OMP access preference.', snapshot: snapshot(expectedScopeKey) };
        }
      }
      preferenceGeneration += 1;
      persisted = { remember };
      pendingCandidateCustom = confirmedDirs;
      return activateGrant({ providerId, mode, expectedBinding, expectedScopeKey, profileLabel, confirmedDirs });
    });
  }

  function activateGrant({ providerId, mode, expectedBinding, expectedScopeKey, profileLabel, confirmedDirs }) {
    const nextEpoch = ++epoch;
    if (grant) {
      if (!grant.endReason) grant.endReason = 'Replaced by updated OMP access grant.';
      try { workspaces.endGrant?.('Replaced by updated OMP access grant.'); } catch { /* ignore */ }
    }
    lastEndReasonByScope.delete(expectedScopeKey);
    grant = {
      epoch: nextEpoch,
      providerId,
      binding: expectedBinding,
      scopeKey: expectedScopeKey,
      mode,
      profileLabel,
      customWorkspaces: new Set(confirmedDirs),
      receipts: new Map(),
      endReason: '',
    };
    workspaces.beginGrant?.({
      epoch: nextEpoch,
      providerId,
      scopeKey: expectedScopeKey,
      scope: currentScope,
      customWorkspaces: confirmedDirs,
    });
    notify();
    return { status: 'ready', snapshot: snapshot(expectedScopeKey) };
  }

  async function revoke(reason = 'OMP access revoked.', { forget = true } = {}) {
    invalidateGrantSync(reason, { preserveRemembered: !forget });
    if (forget && userDataDir) {
      try {
        await writePreferences(() => clearRememberedGrant(userDataDir));
        persistError = '';
      } catch (err) {
        persistError = `OMP access was revoked in memory, but clearing the saved preference failed (${err?.message || 'disk error'}). Remembered restore is disabled until the preference file is resolved.`;
        notify();
        return { status: 'warning', message: persistError, snapshot: snapshot(currentScope?.scopeKey || '') };
      }
    }
    notify();
    return { status: 'revoked', snapshot: snapshot(currentScope?.scopeKey || '') };
  }

  async function powerEvent(event) {
    if (event === 'suspend') {
      suspended = true;
      invalidateGrantSync('OMP access stopped because the computer suspended.', { preserveRemembered: true });
      for (const provider of providerRegistry.values()) {
        provider.connected = false;
        provider.binding = '';
      }
    } else if (event === 'resume') {
      suspended = false;
      notify();
    }
  }

  function listTools(providerId = 'dot', meta = null) {
    const provider = providerRegistry.get(providerId);
    if (provider && meta?.authenticated) {
      provider.discoveredAt = now();
      notify();
    }
    return TOOL_DEFINITIONS;
  }

  async function call(providerId, name, rawArgs, signal) {
    const provider = providerRegistry.get(providerId);
    if (!provider) {
      return mcpError('denied', 'Unknown assistant provider.');
    }
    if (disposed) {
      return mcpError('unavailable', 'OMP Desktop AI Assistant is shut down.');
    }
    provider.lastCallAt = now();
    if (!provider.discoveredAt) provider.discoveredAt = provider.lastCallAt;

    const validated = validateToolCall(name, rawArgs);
    if (!validated.ok) {
      return mcpError(validated.code, validated.error);
    }

    if (suspended) {
      return mcpError('denied', 'OMP access is paused while the computer is suspended.');
    }
    const active = getActiveGrantFor(providerId);
    if (!active) {
      const reason = persistError
        ? persistError
        : !provider.enabled
          ? 'Enable AI Assistant in Settings → Integrations → AI Assistant first.'
          : !provider.connected
            ? 'Connect and attach this PC to Dot first.'
            : !currentScope?.scopeKey
              ? 'No active OMP profile is available.'
              : 'OMP access is off. Allow OMP access in Settings → Integrations → AI Assistant first.';
      return mcpError('denied', reason);
    }

    const callEpoch = active.epoch;
    const ac = new AbortController();
    const isGrantCurrent = () => !disposed && !suspended && epoch === callEpoch && grant === active;
    const ended = () => mcpError('denied', active.endReason || 'OMP access ended while waiting.');
    const onAbort = () => ac.abort();
    if (signal?.aborted) return mcpError('cancelled', 'Request was aborted.');
    // A disconnected request must never follow a still-pending cost/scope review.
    const reviewingCommand = validated.name === 'omp_commands' && validated.params.action === 'run' &&
      ['compact','extended-context','fast','ultrafast','slow'].includes(validated.params.name);
    if (!validated.mutating || reviewingCommand) signal?.addEventListener('abort', onAbort, { once: true });
    activeWaits.add(ac);

    // Idempotency reservation before any await for mutating tools.
    if (validated.mutating) {
      const existing = active.receipts.get(validated.requestKey);
      if (existing) {
        if (existing.name !== validated.name || existing.fingerprint !== validated.fingerprint) {
          activeWaits.delete(ac);
          signal?.removeEventListener('abort', onAbort);
          return mcpError('conflict', 'requestKey was already used with different tool or arguments.');
        }
        try {
          const settled = existing.promise ? await existing.promise : existing.result;
          return isGrantCurrent() ? settled : ended();
        } finally {
          activeWaits.delete(ac);
          signal?.removeEventListener('abort', onAbort);
        }
      }
      if (active.receipts.size >= MAX_RECEIPTS) {
        activeWaits.delete(ac);
        signal?.removeEventListener('abort', onAbort);
        return mcpError('limit', 'Mutation receipt limit reached for this grant. Revoke and renew OMP access to continue.');
      }

      const work = Promise.resolve().then(async () => {
        try {
          if (!isGrantCurrent()) return ended();
          const raw = await workspaces.dispatch({
            epoch: callEpoch,
            providerId,
            name: validated.name,
            params: validated.params,
            signal: ac.signal,
            isGrantCurrent,
          });
          return isGrantCurrent() ? projectMcpResult(raw) : ended();
        } catch {
          return isGrantCurrent() ? mcpError('error', 'Assistant tool call failed.') : ended();
        }
      });

      const entry = {
        name: validated.name,
        fingerprint: validated.fingerprint,
        promise: work,
        result: null,
      };
      active.receipts.set(validated.requestKey, entry);
      try {
        const result = await work;
        // Keep compact receipt only (no full transcripts cached).
        entry.promise = null;
        entry.result = result;
        return result;
      } finally {
        activeWaits.delete(ac);
        signal?.removeEventListener('abort', onAbort);
      }
    }

    try {
      const raw = await workspaces.dispatch({
        epoch: callEpoch,
        providerId,
        name: validated.name,
        params: validated.params,
        signal: ac.signal,
        isGrantCurrent,
      });
      if (!isGrantCurrent()) return ended();
      if (ac.signal.aborted) return mcpError('cancelled', 'Request was aborted.');
      return projectMcpResult(raw);
    } catch {
      return isGrantCurrent() ? mcpError('error', 'Assistant tool call failed.') : ended();
    } finally {
      activeWaits.delete(ac);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  function snapshot(requestedScopeKey = currentScope?.scopeKey || '') {
    const effectiveScopeKey = typeof requestedScopeKey === 'string' ? requestedScopeKey : '';
    const scopeMatched = Boolean(effectiveScopeKey && currentScope?.scopeKey && effectiveScopeKey === currentScope.scopeKey);
    const provider = providerRegistry.get('dot') || [...providerRegistry.values()][0];
    const active = scopeMatched && provider ? getActiveGrantFor(provider.id) : null;
    const isRemembered = Boolean(persisted.remember?.digest);
    let accessState = 'off';
    if (persistError) accessState = 'error';
    else if (active) accessState = active.mode === 'remember' ? 'remembered' : 'session';
    else if (isRemembered) accessState = 'dormant';

    const rows = scopeMatched ? (workspaces.listUiRows?.(effectiveScopeKey) || []) : [];
    const lastEndReason = scopeMatched ? (lastEndReasonByScope.get(effectiveScopeKey) || '') : '';
    return {
      revision,
      providerId: provider?.id || 'dot',
      providerLabel: provider?.dotName || provider?.label || 'Dot',
      profileLabel: scopeMatched ? (currentScope?.profileLabel || '') : '',
      scopeReady: scopeMatched,
      access: {
        state: accessState,
        active: Boolean(active),
        mode: active?.mode || (isRemembered ? 'remember' : 'session'),
        canGrant: Boolean(scopeMatched && !persistError && !suspended && provider?.enabled && provider?.connected && provider?.binding),
        canRevoke: Boolean(scopeMatched && (active || isRemembered || persistError)),
        persistError,
        lastEndReason,
      },
      discovered: {
        connected: Boolean(provider?.enabled && provider?.connected && provider?.binding),
        discovered: Boolean(provider?.discoveredAt),
        discoveredAt: provider?.discoveredAt || 0,
        lastCallAt: provider?.lastCallAt || 0,
      },
      rows,
    };
  }

  async function reveal(request) {
    if (disposed || !workspaces.revealUiRow) return { status: 'unavailable' };
    return workspaces.revealUiRow(request);
  }

  async function stopRow(request) {
    if (disposed || !workspaces.stopUiRow) return { status: 'unavailable' };
    return workspaces.stopUiRow(request);
  }

  async function syncCustomWorkspaceCandidates(candidates) {
    await ensurePrefsLoaded();
    const valid = await canonicalizeCustomWorkspaces(candidates);
    pendingCandidateCustom = valid;
    if (!grant && persisted.remember?.digest) {
      for (const providerId of providerRegistry.keys()) {
        if (tryActivateRemembered(providerId)) break;
      }
    }
  }

  async function shutdown() {
    if (disposed) return;
    disposed = true;
    if (grant && !grant.endReason) grant.endReason = 'OMP Desktop is shutting down.';
    epoch += 1;
    grant = null;
    abortActiveWaits('OMP Desktop is shutting down.');
    await Promise.resolve(workspaces.shutdown?.()).catch(() => {});
  }

  return {
    instructions: ASSISTANT_INSTRUCTIONS,
    setProviderState,
    setScope,
    registerConfirmedCustomWorkspace,
    syncCustomWorkspaceCandidates,
    listTools,
    call,
    snapshot,
    grant: grantAccess,
    revoke,
    reveal,
    stopRow,
    powerEvent,
    shutdown,
    isGranted: (providerId = 'dot') => Boolean(getActiveGrantFor(providerId)),
    getEpoch: () => epoch,
  };
}

module.exports = { createAssistantHost, canonicalizeCustomWorkspaces };
