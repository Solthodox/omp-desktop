'use strict';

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
  const x = Math.max(0, Math.floor(bounds.x * zoom));
  const y = Math.max(0, Math.floor(bounds.y * zoom));
  const right = Math.min(contentBounds.width, Math.ceil((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(contentBounds.height, Math.ceil((bounds.y + bounds.height) * zoom));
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
  onState = () => {},
}) {
  if (!userDataDir) throw new TypeError('userDataDir is required');
  let prefs = { ...DEFAULTS };
  let prefsLoaded = false;
  let pendingPrefs = null;
  let surface = null;
  let surfaceGeneration = 0;
  let active = false;
  let workspaceOwner = null;
  let visible = false;
  let lastBounds = null;
  let suspendedBounds = null;
  let disposed = false;
  let latestRemoteSnapshot = null;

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

  const dotComputerHost = computerHost || (computerHostFactory
    ? computerHostFactory({ userDataDir, env, executablePath, confirm, isGlobalEnabled: () => computerEnabled?.() === true, onState: () => broadcast() })
    : createCodexDotComputerHost({
      userDataDir,
      env,
      executablePath,
      confirm,
      isGlobalEnabled: () => computerEnabled?.() === true,
      onState: () => broadcast(),
    }));

  let computerSyncQueue = Promise.resolve();
  function syncComputerRemote(remoteSnapshot) {
    computerSyncQueue = computerSyncQueue.then(async () => {
      if (disposed || !remoteSnapshot) return;
      const binding = typeof executorHost.getBindingKey === 'function'
        ? await executorHost.getBindingKey().catch(() => '')
        : '';
      await dotComputerHost.setRemoteState(remoteSnapshot, binding);
    }).catch(() => {});
    return computerSyncQueue;
  }

  function snapshot() {
    return {
      enabled: prefs.enabled,
      persistSession: prefs.persistSession,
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
      latestRemoteSnapshot = nextRemote;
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
        if (disposed || !prefs.enabled || generation !== surfaceGeneration) return false;
        let host = 'chatgpt.com';
        try { host = new URL(origin).host || host; } catch { /* ignore */ }
        const approved = Boolean(await confirm({
          type: 'question',
          title: 'Allow microphone for Codex Dot?',
          message: `Allow ${host} to use your microphone for a live call with Dot?`,
          detail: 'Audio is sent directly to OpenAI’s ChatGPT Dot voice service inside this isolated view. This grant ends when this embedded chat is closed, you leave the Dot tab, or its session is cleared. Closing the chat does not disconnect the PC. OMP chats and local tools are not granted microphone access.',
          confirmLabel: 'Allow microphone',
        }));
        return approved && !disposed && generation === surfaceGeneration;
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
    prefs = await updateCodexDotPrefs(userDataDir, { enabled });
    if (!enabled) {
      active = false;
      workspaceOwner = null;
      disposeSurface();
      await dotComputerHost.disable?.().catch(() => {});
      if (typeof executorHost.stop === 'function' && executorHost.isRunning?.()) {
        await executorHost.stop().catch(() => {});
      }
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
    // Different workspace renderers share one main window, never a chat guest.
    if (workspaceOwner !== owner) disposeSurface();
    workspaceOwner = owner;
    const generation = surfaceGeneration;
    if (!prefsLoaded) await ensurePrefs();
    if (generation !== surfaceGeneration) return { status: 'unavailable' };
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable Codex Dot in Settings → Integrations → Codex Dot first.' };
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
      disposeSurface();
    }
    visible = false;
    lastBounds = null;
    suspendedBounds = null;
    surface?.hide();
    broadcast();
    return { status: 'ready', ...snapshot() };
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
    const generation = surfaceGeneration;
    if (!prefsLoaded) await ensurePrefs();
    if (generation !== surfaceGeneration) return { status: 'hidden' };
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
    const generation = surfaceGeneration;
    if (!prefsLoaded) await ensurePrefs();
    if (generation !== surfaceGeneration) return { status: 'unavailable' };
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

  async function remoteStatus({ includeDot = false } = {}) {
    await ensurePrefs();
    try {
      const info = await executorHost.inspect({ includeDot: Boolean(includeDot) });
      latestRemoteSnapshot = info;
      if (info?.executor?.dotName) {
        rememberDotName(info.executor.dotName, { authoritative: true });
      }
      await syncComputerRemote(info);
      return { status: 'ready', ...info, dotName: prefs.dotName || info?.executor?.dotName || '', computer: dotComputerHost.status() };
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

  async function remoteAction(action) {
    await ensurePrefs();
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable Codex Dot in Settings → Integrations → Codex Dot first.' };
    }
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
      if (current.executor.running && current.executor.ready && current.executor.dotAttached === true) {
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
    return dotComputerHost.computerPowerEvent(event);
  }

  async function revokeComputerAccess() {
    return dotComputerHost.revoke('Computer Use was disabled.');
  }

  async function shutdown() {
    if (disposed) return;
    disposed = true;
    active = false;
    workspaceOwner = null;
    disposeSurface();
    await dotComputerHost.shutdown?.().catch(() => {});
    executorHost.dispose?.();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    active = false;
    workspaceOwner = null;
    disposeSurface();
    dotComputerHost.dispose?.();
    executorHost.dispose?.();
  }

  return {
    status,
    setEnabled,
    setPersistSession,
    open,
    ownsWorkspace,
    releaseWorkspace,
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
