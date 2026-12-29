'use strict';

const { createHash } = require('node:crypto');
const { getCodexDotPrefs, updateCodexDotPrefs, sanitizeDotName, DEFAULTS } = require('./preferences.cjs');
const { isSafeExternalUrl, resolveDotHomeUrl } = require('./dot-url.cjs');
const { createCodexRemoteHost } = require('./remote-host.cjs');
const { createCodexDotComputerHost } = require('./dot-computer-host.cjs');

const GENERIC_DOT_TITLES = new Set([
  'dot',
  'dots',
  'codex dot',
  'chatgpt',
  'openai',
  'sign in',
  'log in',
  'login',
  'just a moment...',
  'just a moment',
  'loading...',
  'loading',
  'synthetic dot fixture',
]);

function extractDotNameFromTitle(rawTitle) {
  const cleaned = sanitizeDotName(rawTitle)
    .replace(/\s*[—–\-|·]\s*(?:ChatGPT|OpenAI|Codex(?:\s+Dot)?)\s*$/i, '')
    .trim();
  if (!cleaned || GENERIC_DOT_TITLES.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

// Renderer DOM rects use CSS pixels, while Electron WebContentsView bounds are DIP.
// Convert bounds using the renderer's current zoom factor and clamp to window content.
function toSurfaceBounds(document, bounds, contentBounds) {
  if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds) ||
      Object.keys(bounds).some(key => !['x', 'y', 'width', 'height', 'focus'].includes(key)) ||
      (bounds.focus !== undefined && typeof bounds.focus !== 'boolean') ||
      !['x', 'y', 'width', 'height'].every(key => Number.isInteger(bounds[key])) ||
      bounds.x < 0 || bounds.y < 0 || bounds.width <= 0 || bounds.height <= 0) {
    return null;
  }
  const zoom = typeof document?.getZoomFactor === 'function' ? document.getZoomFactor() : 1;
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const x = Math.max(0, Math.ceil(bounds.x * zoom));
  const y = Math.max(0, Math.ceil(bounds.y * zoom));
  const right = Math.min(contentBounds.width, Math.floor((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(contentBounds.height, Math.floor((bounds.y + bounds.height) * zoom));
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y, ...(bounds.focus === true ? { focus: true } : {}) };
}

function defaultSurfaceFactory(options) {
  const { createDotSurface } = require('./dot-surface.cjs');
  return createDotSurface(options);
}

function defaultClearSessionData() {
  const { clearPersistentDotData } = require('./dot-surface.cjs');
  return clearPersistentDotData();
}

function createCodexDotHost({
  window,
  userDataDir,
  env = process.env,
  executablePath = process.execPath,
  fetchImpl,
  confirm = async () => false,
  openExternal = async () => {},
  surfaceFactory = defaultSurfaceFactory,
  clearSessionData = defaultClearSessionData,
  remoteHost,
  computerHost,
  computerHostFactory,
  computerEnabled = () => true,
  assistantHost = null,
  onState = () => {},
}) {
  if (!userDataDir) throw new TypeError('userDataDir is required');
  let prefs = { ...DEFAULTS };
  let prefsLoaded = false;
  let pendingPrefs = null;
  let surface = null;
  let surfaceGeneration = 0;
  let presentationGeneration = 0;
  let active = false;
  let workspaceOwner = null;
  let visible = false;
  let lastBounds = null;
  let suspendedBounds = null;
  let disposed = false;
  let latestRemoteSnapshot = null;
  let startupScope = '', startupEpoch = 0, startupAttempted = false, startupController = null;
  let startupOwned = false, startupNote = '', startupRestore = null, startupPreferenceBusy = false, startupClearFailed = false;

  function cancelStartup() {
    ++startupEpoch;
    startupController?.abort();
    startupController = null;
  }

  // Losing an explicit grant must win over queued verification, UI confirmation and shutdown.
  async function forgetStartup(note = '') {
    cancelStartup();
    startupNote = note;
    if (prefs.startupConnection || startupClearFailed) {
      // Fail closed in memory immediately; an unwritable disk must never block Disconnect.
      prefs = { ...prefs, startupConnection: null };
      try {
        prefs = await updateCodexDotPrefs(userDataDir, { startupConnection: null });
        startupClearFailed = false;
      } catch {
        startupClearFailed = true;
        startupNote = 'Startup is blocked for this run, but the saved choice could not be cleared. Fix preference storage and turn it off before restarting.';
      }
    }
    broadcast();
  }

  function setStartupScope(key) {
    const next = typeof key === 'string' && key
      ? createHash('sha256').update('omp-dot-startup-profile-v1\0').update(key).digest('hex') : '';
    if (disposed || startupScope === next) return startupRestore;
    cancelStartup();
    startupScope = next;
    if (startupOwned) {
      startupNote = 'The startup connection ended because the active profile changed.';
      startupOwned = false;
      void executorHost.stop().catch(() => {});
    }
    broadcast();
    if (!next || startupAttempted) return startupRestore;
    const epoch = startupEpoch;
    const ready = () => !disposed && epoch === startupEpoch && startupScope === next;
    startupRestore = (async () => {
      await ensurePrefs();
      if (!ready() || startupAttempted) return;
      startupAttempted = true; // Exactly once on a resolved launch scope. No polling / retry.
      const saved = prefs.startupConnection;
      if (startupClearFailed || !prefs.enabled || !saved || saved.scope !== next) { broadcast(); return; }
      const controller = new AbortController();
      startupController = controller;
      startupNote = 'Verifying the saved PC connection…';
      broadcast();
      const result = await executorHost.resumeAttached(saved.binding, controller.signal);
      if (!ready() || controller.signal.aborted) return;
      if (result.status === 'resumed') {
        startupOwned = true;
        startupNote = 'PC reconnected at startup.';
        if (result.snapshot) await syncComputerRemote(result.snapshot);
      } else if (result.forget) {
        await forgetStartup('Startup connection turned off: the account, Dot or attachment is no longer authorized.');
      } else {
        startupNote = 'Could not verify the saved connection. Use Connect this PC to retry manually.';
      }
    })().catch(() => { if (ready()) startupNote = 'Could not restore or update the saved connection. Check Settings.'; })
      .finally(() => { if (ready()) startupController = null; broadcast(); });
    return startupRestore;
  }

  async function startupPreference(action) {
    if (startupPreferenceBusy) return { status: 'busy', ...snapshot() };
    startupPreferenceBusy = true;
    try {
      if (action === 'startup-off') {
        await forgetStartup('Automatic connection is off. A current connection stays open.');
        return { status: 'ready', ...snapshot() };
      }
      if (!startupScope || !prefs.enabled) return { status: 'unavailable', ...snapshot() };
      cancelStartup();
      const epoch = startupEpoch;
      const scope = startupScope;
      const current = () => !disposed && epoch === startupEpoch && prefs.enabled && startupScope === scope;
      const verifiedBinding = async () => {
        const info = await executorHost.inspect({ includeDot: true });
        if (!current() || !isSnapshotAttached(info) || info.executor.attachmentVerified !== true) return '';
        const binding = await executorHost.getBindingKey();
        return current() && /^[0-9a-f]{64}$/u.test(binding) ? binding : '';
      };
      const binding = await verifiedBinding();
      if (!binding) return { status: 'unavailable', message: 'Connect this PC to the intended Dot first.', ...snapshot() };
      const ok = await confirm({ type: 'question', title: 'Reconnect this PC when OMP Desktop starts?',
        message: 'Let this Dot run commands and access files on this PC after OMP Desktop starts in this profile?',
        detail: 'Only the same account, Dot, installation and still-attached PC can reconnect. Computer Use and OMP chat access are separate choices. Disable this in Settings or disconnect this PC to forget it.',
        confirmLabel: 'Reconnect on startup' });
      if (!ok) return { status: 'canceled', ...snapshot() };
      if (startupClearFailed || !current() || await verifiedBinding() !== binding || !current()) return { status: 'stale', ...snapshot() };
      prefs = await updateCodexDotPrefs(userDataDir, { startupConnection: { binding, scope } });
      if (!current()) { await forgetStartup(); return { status: 'stale', ...snapshot() }; }
      startupNote = 'This PC will reconnect when OMP Desktop starts in this profile.';
      broadcast();
      return { status: 'ready', ...snapshot() };
    } catch {
      return { status: 'unavailable', message: 'Could not save the PC startup preference.', ...snapshot() };
    } finally { startupPreferenceBusy = false; }
  }

  const homeUrl = resolveDotHomeUrl(env);
  let surfaceState = {
    url: homeUrl,
    title: 'Dot',
    canGoBack: false,
    loading: false,
    error: '',
    mediaGranted: false,
    crashed: false,
  };

  const assistantTools = assistantHost ? {
    instructions: assistantHost.instructions,
    hasTool: name => typeof name === 'string' && name.startsWith('omp_'),
    listTools: (providerId, meta) => assistantHost.listTools(providerId, meta),
    call: (providerId, name, args, signal) => assistantHost.call(providerId, name, args, signal),
  } : null;

  const dotComputerHost = computerHost || (computerHostFactory
    ? computerHostFactory({ userDataDir, env, executablePath, confirm, isGlobalEnabled: () => computerEnabled?.() === true, onState: () => broadcast(), assistantTools })
    : createCodexDotComputerHost({
      userDataDir,
      env,
      executablePath,
      confirm,
      isGlobalEnabled: () => computerEnabled?.() === true,
      onState: () => broadcast(),
      assistantTools,
    }));

  let computerSyncQueue = Promise.resolve();
  let remoteSyncEpoch = 0;
  let inFlightRemoteStatus = null; // { includeDot: boolean, promise: Promise }
  let queuedFullRemoteStatus = null; // Promise | null

  function isSnapshotAttached(remoteSnapshot) {
    const verified = remoteSnapshot?.executor?.attachmentVerified !== undefined
      ? remoteSnapshot.executor.attachmentVerified === true
      : remoteSnapshot?.executor?.dotAttached === true;
    return Boolean(
      prefs.enabled &&
      remoteSnapshot?.executor?.state === 'connected' &&
      remoteSnapshot?.executor?.running === true &&
      remoteSnapshot?.executor?.ready === true &&
      verified &&
      remoteSnapshot?.auth?.available === true &&
      !remoteSnapshot?.executor?.adminBlocked,
    );
  }

  function syncComputerRemote(remoteSnapshot, { expectedEpoch = null } = {}) {
    if (expectedEpoch !== null && expectedEpoch !== remoteSyncEpoch) {
      return computerSyncQueue;
    }
    const syncEpoch = ++remoteSyncEpoch;
    latestRemoteSnapshot = remoteSnapshot;
    const attached = isSnapshotAttached(remoteSnapshot);
    const dotName = typeof remoteSnapshot?.executor?.dotName === 'string'
      ? remoteSnapshot.executor.dotName
      : (prefs.dotName || '');
    if (!attached) {
      assistantHost?.setProviderState?.('dot', {
        enabled: Boolean(prefs.enabled),
        connected: false,
        binding: '',
        dotName,
      });
    }
    computerSyncQueue = computerSyncQueue.then(async () => {
      if (disposed || !remoteSnapshot) return;
      const binding = typeof executorHost.getBindingKey === 'function'
        ? await executorHost.getBindingKey().catch(() => '')
        : '';
      if (disposed || syncEpoch !== remoteSyncEpoch) return;
      const saved = prefs.startupConnection;
      const lost = remoteSnapshot.auth?.available === false && ['missing', 'unsupported'].includes(remoteSnapshot.auth.status);
      if (saved && (lost || remoteSnapshot.executor?.adminBlocked === true ||
          remoteSnapshot.executor?.dotAttached === false || (binding && binding !== saved.binding))) {
        const owned = startupOwned; startupOwned = false;
        await forgetStartup('Startup connection turned off: the account, Dot or attachment changed.');
        if (owned) await executorHost.stop();
        if (disposed || syncEpoch !== remoteSyncEpoch) return;
      }
      if (attached && binding) {
        assistantHost?.setProviderState?.('dot', {
          enabled: Boolean(prefs.enabled),
          connected: true,
          binding,
          dotName,
        });
      } else {
        assistantHost?.setProviderState?.('dot', {
          enabled: Boolean(prefs.enabled),
          connected: false,
          binding: '',
          dotName,
        });
      }
      await dotComputerHost.setRemoteState(remoteSnapshot, binding);
    }).catch(() => {});
    return computerSyncQueue;
  }

  function snapshot() {
    return {
      enabled: prefs.enabled,
      persistSession: prefs.persistSession,
      startupConnection: {
        enabled: Boolean(prefs.startupConnection) || startupClearFailed,
        matchingScope: Boolean(startupScope && prefs.startupConnection?.scope === startupScope),
        canEnable: Boolean(startupScope && isSnapshotAttached(latestRemoteSnapshot)),
        message: startupNote,
      },
      dotName: prefs.dotName || '',
      active: prefs.enabled && active,
      visible: prefs.enabled && visible,
      chatOpen: Boolean(surface),
      surface: { ...surfaceState },
      ...(latestRemoteSnapshot ? { remote: latestRemoteSnapshot } : {}),
      computer: dotComputerHost.status(),
    };
  }

  function broadcast() {
    if (disposed) return;
    onState(snapshot());
  }

  function rememberDotName(candidate, { authoritative = false } = {}) {
    const clean = sanitizeDotName(candidate);
    if (!clean) return;
    if (!authoritative && prefs.dotName) return;
    if (prefs.dotName === clean) return;
    prefs = { ...prefs, dotName: clean };
    void updateCodexDotPrefs(userDataDir, { dotName: clean })
      .then(saved => { prefs = saved; })
      .catch(() => {});
    broadcast();
  }

  const executorHost = remoteHost || createCodexRemoteHost({
    userDataDir,
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
    prepareCodexConnection: () => dotComputerHost.codexConnection(),
    onChange: nextRemote => {
      if (nextRemote?.executor?.dotName) {
        rememberDotName(nextRemote.executor.dotName, { authoritative: true });
      }
      void syncComputerRemote(nextRemote);
      broadcast();
    },
  });

  async function ensurePrefs() {
    if (prefsLoaded) return prefs;
    pendingPrefs ||= getCodexDotPrefs(userDataDir).then(value => {
      prefs = value;
      prefsLoaded = true;
      assistantHost?.setProviderState?.('dot', { enabled: Boolean(prefs.enabled), dotName: prefs.dotName || '' });
      return prefs;
    }).finally(() => { pendingPrefs = null; });
    return pendingPrefs;
  }

  function disposeSurface() {
    ++surfaceGeneration;
    suspendedBounds = null;
    const old = surface;
    surface = null;
    visible = false;
    lastBounds = null;
    if (!old) return;
    old.dispose();
    surfaceState = {
      url: homeUrl,
      title: 'Dot',
      canGoBack: false,
      loading: false,
      error: '',
      mediaGranted: false,
      crashed: false,
    };
  }

  function ensureSurface() {
    if (disposed || !prefs.enabled || !active) return null;
    if (surface) return surface;
    const generation = ++surfaceGeneration;
    surface = surfaceFactory({
      window,
      persist: prefs.persistSession,
      env,
      confirmMediaAccess: async origin => {
        const owner = workspaceOwner;
        const presGen = presentationGeneration;
        if (disposed || !prefs.enabled || !active || !visible || generation !== surfaceGeneration) {
          return false;
        }
        let host = 'chatgpt.com';
        try { host = new URL(origin).host || host; } catch { /* ignore */ }
        const approved = Boolean(await confirm({
          type: 'question',
          title: 'Allow microphone for Codex Dot?',
          message: `Allow ${host} to use your microphone for a live call with Dot?`,
          detail: 'Audio is sent directly to OpenAI’s ChatGPT Dot voice service inside this isolated view. An approved call can continue when you switch chats. End the call in Dot or close the embedded chat to stop it. Closing the chat does not disconnect the PC. OMP chats and local tools are not granted microphone access.',
          confirmLabel: 'Allow microphone',
        }));
        return approved && !disposed && prefs.enabled && active &&
          workspaceOwner === owner &&
          presentationGeneration === presGen &&
          generation === surfaceGeneration;
      },
      onState: next => {
        if (disposed || generation !== surfaceGeneration) return;
        surfaceState = { ...surfaceState, ...next };
        const inferred = extractDotNameFromTitle(surfaceState.title);
        if (inferred) rememberDotName(inferred, { authoritative: false });
        broadcast();
      },
      onCrash: () => {
        broadcast();
      },
    });
    return surface;
  }

  async function status() {
    await ensurePrefs();
    return { status: 'ready', ...snapshot() };
  }

  async function setEnabled(enabled) {
    if (typeof enabled !== 'boolean') return { status: 'invalid' };
    await ensurePrefs();
    if (!enabled) { cancelStartup(); startupOwned = false; startupNote = ''; }
    prefs = await updateCodexDotPrefs(userDataDir, { enabled, ...(!enabled ? { startupConnection: null } : {}) });
    if (!enabled) {
      ++remoteSyncEpoch;
      active = false;
      workspaceOwner = null;
      ++presentationGeneration;
      disposeSurface();
      assistantHost?.setProviderState?.('dot', { enabled: false, connected: false, binding: '' });
      await dotComputerHost.disable?.().catch(() => {});
      if (typeof executorHost.stop === 'function' && executorHost.isRunning?.()) {
        await executorHost.stop().catch(() => {});
      }
    } else {
      assistantHost?.setProviderState?.('dot', { enabled: true, dotName: prefs.dotName || '' });
    }
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  async function setPersistSession(persistSession) {
    if (typeof persistSession !== 'boolean') return { status: 'invalid' };
    await ensurePrefs();
    const changed = prefs.persistSession !== persistSession;
    prefs = await updateCodexDotPrefs(userDataDir, { persistSession });
    if (changed && surface) {
      const wasVisible = visible;
      const prevBounds = lastBounds;
      disposeSurface();
      if (prefs.enabled && active) {
        const nextSurface = ensureSurface();
        if (wasVisible && prevBounds && nextSurface?.show(prevBounds)) {
          visible = true;
          lastBounds = prevBounds;
        }
      }
    }
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  async function open(owner = null) {
    if (workspaceOwner !== owner || !active) {
      workspaceOwner = owner;
      ++presentationGeneration;
    }
    const presGen = presentationGeneration;
    const generation = surfaceGeneration;
    if (!prefsLoaded) await ensurePrefs();
    if (presGen !== presentationGeneration || generation !== surfaceGeneration || workspaceOwner !== owner) {
      return { status: 'unavailable' };
    }
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable AI Assistant in Settings → Integrations → AI Assistant first.' };
    }
    if (disposed) return { status: 'unavailable' };
    active = true;
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  function hide({ deactivate = false } = {}) {
    if (deactivate) {
      active = false;
      workspaceOwner = null;
      ++presentationGeneration;
      surface?.closePopups?.();
    }
    visible = false;
    lastBounds = null;
    suspendedBounds = null;
    surface?.hide();
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  function resetProfile() {
    if (disposed) return;
    active = false;
    workspaceOwner = null;
    ++presentationGeneration;
    disposeSurface();
    broadcast();
  }

  function ownsWorkspace(owner) {
    return Boolean(owner) && owner === workspaceOwner;
  }

  function releaseWorkspace(owner) {
    if (ownsWorkspace(owner)) hide({ deactivate: true });
  }

  function suspend() {
    if (disposed || !visible || !lastBounds) return;
    suspendedBounds = { ...lastBounds, focus: false };
    visible = false;
    surface?.hide();
  }

  function relayout() {
    if (disposed || !prefs.enabled || !active || !suspendedBounds) return;
    const bounds = suspendedBounds;
    suspendedBounds = null;
    const current = surface;
    if (current?.show(bounds)) {
      visible = true;
      lastBounds = bounds;
    }
  }

  async function layout(document, bounds) {
    const presGen = presentationGeneration;
    const generation = surfaceGeneration;
    const owner = workspaceOwner;
    if (!prefsLoaded) await ensurePrefs();
    if (presGen !== presentationGeneration || generation !== surfaceGeneration || workspaceOwner !== owner) {
      return { status: 'hidden' };
    }
    if (disposed || !prefs.enabled || !active) {
      surface?.hide();
      visible = false;
      return { status: 'disabled' };
    }
    if (!window || window.isDestroyed?.()) return { status: 'unavailable' };
    const contentBounds = window.getContentBounds();
    const dip = toSurfaceBounds(document, bounds, contentBounds);
    if (!dip) {
      surface?.hide();
      visible = false;
      lastBounds = null;
      return { status: 'hidden' };
    }
    const current = surface;
    if (!current) return { status: 'hidden' };
    const shown = current.show(dip);
    visible = Boolean(shown);
    lastBounds = shown ? dip : null;
    return { status: shown ? 'shown' : 'unavailable' };
  }

  async function control(action) {
    const presGen = presentationGeneration;
    const generation = surfaceGeneration;
    const owner = workspaceOwner;
    if (!prefsLoaded) await ensurePrefs();
    if (presGen !== presentationGeneration || generation !== surfaceGeneration || workspaceOwner !== owner) {
      return { status: 'unavailable' };
    }
    if (!prefs.enabled) return { status: 'disabled' };
    if (disposed) return { status: 'unavailable' };
    if (action === 'open-chat') {
      if (!active) return { status: 'unavailable' };
      try {
        if (!ensureSurface()) return { status: 'unavailable' };
      } catch {
        return { status: 'unavailable', message: 'Could not open Dot chat.', ...snapshot() };
      }
      broadcast();
      return { status: 'ok', ...snapshot() };
    }
    if (action === 'close-chat') {
      disposeSurface();
      broadcast();
      return { status: 'ok', ...snapshot() };
    }
    if (!['back', 'reload', 'home', 'external'].includes(action)) return { status: 'invalid' };
    if (action === 'external') {
      const targetUrl = surface?.getCurrentUrl?.() || homeUrl;
      if (!isSafeExternalUrl(targetUrl)) {
        return { status: 'unavailable', message: 'This URL cannot be opened externally.' };
      }
      try {
        await openExternal(targetUrl);
        return { status: 'opened' };
      } catch {
        return { status: 'unavailable', message: 'Could not open Codex Dot in your browser.' };
      }
    }
    const current = surface;
    if (!current) return { status: 'unavailable' };
    const ok = current.control(action);
    return { status: ok ? 'ok' : 'unavailable', ...snapshot() };
  }

  async function clearSession() {
    await ensurePrefs();
    const approved = Boolean(await confirm({
      type: 'warning',
      title: 'Clear Codex Dot session?',
      message: 'Sign out and clear ChatGPT / OpenAI / Google login cookies and storage for Codex Dot?',
      detail: 'This removes ChatGPT, OpenAI, and Google sign-in data from OMP Desktop’s embedded browser session (`persist:omp-browser`). It does not sign out Codex Desktop, your external browser, unrelated embedded-browser sites, or any OMP provider.',
      confirmLabel: 'Clear Dot session',
    }));
    if (!approved) return { status: 'canceled', ...snapshot() };
    await forgetStartup();
    if (startupOwned) { startupOwned = false; await executorHost.stop(); }
    await dotComputerHost.revoke?.('Dot session was cleared.');
    const wasOpen = Boolean(surface);
    const wasVisible = visible;
    const prevBounds = lastBounds;
    disposeSurface();
    const generation = surfaceGeneration;
    try {
      await clearSessionData();
    } catch {
      broadcast();
      return { status: 'unavailable', message: 'Could not clear Codex Dot session data.', ...snapshot() };
    }
    if (prefs.dotName) {
      prefs = await updateCodexDotPrefs(userDataDir, { dotName: '' }).catch(() => ({ ...prefs, dotName: '' }));
    }
    await assistantHost?.revoke?.('Codex Dot session was cleared.', { forget: true }).catch(() => {});
    if (wasOpen && prefs.enabled && active && generation === surfaceGeneration) {
      const next = ensureSurface();
      if (wasVisible && prevBounds && next?.show(prevBounds)) {
        visible = true;
        lastBounds = prevBounds;
      }
    }
    broadcast();
    return { status: 'cleared', message: 'Codex Dot session cleared.', ...snapshot() };
  }

  function formatRemoteStatusResult(info) {
    return {
      status: 'ready',
      ...info,
      dotName: prefs.dotName || info?.executor?.dotName || '',
      computer: dotComputerHost.status(),
    };
  }

  async function runRemoteStatusOnce(includeDot) {
    const startEpoch = remoteSyncEpoch;
    try {
      const info = await executorHost.inspect({ includeDot: Boolean(includeDot) });
      if (disposed || startEpoch !== remoteSyncEpoch) {
        const current = latestRemoteSnapshot || info;
        return formatRemoteStatusResult(current);
      }
      if (info?.executor?.dotName) {
        rememberDotName(info.executor.dotName, { authoritative: true });
      }
      await syncComputerRemote(info, { expectedEpoch: startEpoch });
      return formatRemoteStatusResult(latestRemoteSnapshot || info);
    } catch {
      return {
        status: 'unavailable',
        auth: { available: false, status: 'error', planType: null, message: 'Could not read Codex sign-in status.' },
        cli: { available: false, source: null, version: '', execServerSupported: false },
        executor: {
          state: 'unavailable',
          running: false,
          ready: false,
          retrying: false,
          attachmentVerified: false,
          displayName: '',
          dotName: '',
          dotAttached: null,
          otherAttachedName: '',
          otherAttachedStatus: '',
          adminBlocked: false,
          message: 'Could not inspect the local PC Dot connector.',
        },
      };
    }
  }

  async function remoteStatus({ includeDot = false } = {}) {
    await ensurePrefs();
    const wantFull = Boolean(includeDot);
    if (inFlightRemoteStatus) {
      if (!wantFull || inFlightRemoteStatus.includeDot) {
        return inFlightRemoteStatus.promise;
      }
      if (!queuedFullRemoteStatus) {
        const prior = inFlightRemoteStatus.promise;
        queuedFullRemoteStatus = prior.catch(() => {}).then(() => {
          queuedFullRemoteStatus = null;
          return remoteStatus({ includeDot: true });
        });
      }
      return queuedFullRemoteStatus;
    }
    const promise = runRemoteStatusOnce(wantFull).finally(() => {
      if (inFlightRemoteStatus?.promise === promise) inFlightRemoteStatus = null;
    });
    inFlightRemoteStatus = { includeDot: wantFull, promise };
    return promise;
  }

  async function remoteAction(action) {
    await ensurePrefs();
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable AI Assistant in Settings → Integrations → AI Assistant first.' };
    }
    if (action === 'startup-on' || action === 'startup-off') return startupPreference(action);
    if (startupController && ['start', 'attach'].includes(action)) return { status: 'busy', message: 'Checking the saved startup connection.' };
    if (!['start', 'stop', 'attach', 'detach'].includes(action)) return { status: 'invalid' };
    if (action === 'start') {
      const current = await executorHost.inspect({ includeDot: true });
      latestRemoteSnapshot = current;
      if (!current.cli.available || !current.cli.execServerSupported) {
        return { status: 'unavailable', message: current.executor.message, snapshot: current };
      }
      if (!current.auth.available) {
        return { status: 'auth-required', message: current.auth.message, snapshot: current };
      }
      if (current.executor.adminBlocked) {
        return { status: 'error', message: current.executor.message, snapshot: current };
      }
      const currentVerified = current.executor.attachmentVerified !== undefined
        ? current.executor.attachmentVerified === true
        : current.executor.dotAttached === true;
      if (current.executor.running && current.executor.ready && currentVerified) {
        return { status: 'already-running', message: current.executor.message, snapshot: current };
      }
      const otherNote = current.executor.otherAttachedName
        ? ` Currently attached to ${current.executor.dotName || 'Dot'}: ${current.executor.otherAttachedName}${current.executor.otherAttachedStatus ? ` (${current.executor.otherAttachedStatus})` : ''}. Connecting will switch Dot to this PC if your account allows one active computer.`
        : '';
      const approved = Boolean(await confirm({
        type: 'question',
        title: 'Connect this PC to Dot?',
        message: 'Allow Dot to run commands and access files on this Linux PC while OMP Desktop is open?',
        detail: `OMP Desktop will register this PC with Codex Cloud Environments, start your unmodified installed \`codex exec-server\`, and attach it to your Dot without opening Codex Desktop. OMP Desktop reads ~/.codex/auth.json read-only and stops the executor when you disconnect or close OMP Desktop.${otherNote}`,
        confirmLabel: 'Connect this PC',
      }));
      if (!approved) return { status: 'canceled', snapshot: current };
      const res = await executorHost.start();
      if (res?.snapshot) {
        latestRemoteSnapshot = res.snapshot;
        if (res.snapshot.executor?.dotName) rememberDotName(res.snapshot.executor.dotName, { authoritative: true });
        await syncComputerRemote(res.snapshot);
      }
      const comp = dotComputerHost.status();
      if (res?.snapshot) res.snapshot = { ...res.snapshot, computer: comp };
      return { ...res, computer: comp };
    }
    if (action === 'attach') {
      const current = await executorHost.inspect({ includeDot: true });
      latestRemoteSnapshot = current;
      if (!current.cli.available || !current.cli.execServerSupported) {
        return { status: 'unavailable', message: current.executor.message, snapshot: current };
      }
      if (!current.auth.available) {
        return { status: 'auth-required', message: current.auth.message, snapshot: current };
      }
      const otherNote = current.executor.otherAttachedName
        ? ` Currently attached: ${current.executor.otherAttachedName}${current.executor.otherAttachedStatus ? ` (${current.executor.otherAttachedStatus})` : ''}.`
        : '';
      const approved = Boolean(await confirm({
        type: 'question',
        title: 'Attach this PC to Dot?',
        message: `Attach this online PC to ${current.executor.dotName || 'Dot'}?`,
        detail: `Dot will route local computer tasks to this PC while OMP Desktop stays connected.${otherNote}`,
        confirmLabel: 'Attach to Dot',
      }));
      if (!approved) return { status: 'canceled', snapshot: current };
      const res = await executorHost.attach();
      if (res?.snapshot) {
        latestRemoteSnapshot = res.snapshot;
        if (res.snapshot.executor?.dotName) rememberDotName(res.snapshot.executor.dotName, { authoritative: true });
        await syncComputerRemote(res.snapshot);
      }
      const comp = dotComputerHost.status();
      if (res?.snapshot) res.snapshot = { ...res.snapshot, computer: comp };
      return { ...res, computer: comp };
    }
    if (action === 'stop') {
      const current = await executorHost.inspect({ includeDot: false });
      latestRemoteSnapshot = current;
      if (!current.executor.running) {
        await forgetStartup(); startupOwned = false;
        return { status: 'stopped', message: 'This PC is already disconnected.', snapshot: current };
      }
      const approved = Boolean(await confirm({
        type: 'warning',
        title: 'Disconnect this PC from Dot?',
        message: 'Stop the local `codex exec-server` process?',
        detail: 'This PC will immediately appear offline to Dot and mobile devices until you reconnect. Your computer stays registered with Dot so reconnecting later is instant.',
        confirmLabel: 'Disconnect',
      }));
      if (!approved) return { status: 'canceled', snapshot: current };
      await forgetStartup(); startupOwned = false;
      const res = await executorHost.stop();
      if (res?.snapshot) {
        latestRemoteSnapshot = res.snapshot;
        await syncComputerRemote(res.snapshot);
      }
      const comp = dotComputerHost.status();
      if (res?.snapshot) res.snapshot = { ...res.snapshot, computer: comp };
      return { ...res, computer: comp };
    }
    // detach
    const current = await executorHost.inspect({ includeDot: true });
    latestRemoteSnapshot = current;
    const approved = Boolean(await confirm({
      type: 'warning',
      title: 'Detach this PC from Dot?',
      message: `Disconnect and detach this PC from ${current.executor.dotName || 'Dot'}?`,
      detail: 'OMP Desktop will stop the local `codex exec-server` and detach this computer from your Dot.',
      confirmLabel: 'Detach from Dot',
    }));
    if (!approved) return { status: 'canceled', snapshot: current };
    await forgetStartup(); startupOwned = false;
    const res = await executorHost.detach();
    if (res?.snapshot) {
      latestRemoteSnapshot = res.snapshot;
      await syncComputerRemote(res.snapshot);
    }
    const comp = dotComputerHost.status();
    if (res?.snapshot) res.snapshot = { ...res.snapshot, computer: comp };
    return { ...res, computer: comp };
  }

  async function computerAction(action, payload = null) {
    await ensurePrefs();
    if (action === 'revoke') return dotComputerHost.revoke();
    if (action === 'grant') return dotComputerHost.grant(payload);
    return { status: 'invalid' };
  }

  async function computerPreview() {
    await ensurePrefs();
    return dotComputerHost.preview();
  }

  async function computerPowerEvent(event) {
    if (event === 'suspend') { ++remoteSyncEpoch; cancelStartup(); }
    if (event === 'suspend' || event === 'resume') await assistantHost?.powerEvent?.(event);
    if (event === 'resume' && assistantHost && prefs.enabled) void remoteStatus({ includeDot: true });
    return dotComputerHost.computerPowerEvent(event);
  }

  async function revokeComputerAccess() {
    return dotComputerHost.revoke('Computer Use was disabled.');
  }

  async function shutdown() {
    if (disposed) return;
    disposed = true;
    ++remoteSyncEpoch;
    active = false;
    workspaceOwner = null;
    disposeSurface();
    assistantHost?.setProviderState?.('dot', { connected: false, binding: '' });
    await dotComputerHost.shutdown?.().catch(() => {});
    executorHost.dispose?.();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    ++remoteSyncEpoch;
    active = false;
    workspaceOwner = null;
    disposeSurface();
    assistantHost?.setProviderState?.('dot', { connected: false, binding: '' });
    dotComputerHost.dispose?.();
    executorHost.dispose?.();
  }

  return {
    status,
    setEnabled,
    setStartupScope,
    setPersistSession,
    open,
    ownsWorkspace,
    releaseWorkspace,
    resetProfile,
    hide,
    suspend,
    relayout,
    layout,
    control,
    clearSession,
    remoteStatus,
    remoteAction,
    computerAction,
    computerPreview,
    computerPowerEvent,
    revokeComputerAccess,
    shutdown,
    dispose,
    isActive: () => Boolean(prefs.enabled && active),
    isEnabled: () => Boolean(prefs.enabled),
  };
}

module.exports = {
  toSurfaceBounds,
  extractDotNameFromTitle,
  createCodexDotHost,
};
