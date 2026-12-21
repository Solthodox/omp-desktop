'use strict';

const { getCodexDotPrefs, updateCodexDotPrefs, DEFAULTS } = require('./preferences.cjs');
const { isSafeExternalUrl, resolveDotHomeUrl } = require('./dot-url.cjs');
const { createCodexRemoteHost } = require('./remote-host.cjs');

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
  confirm = async () => false,
  openExternal = async () => {},
  surfaceFactory = defaultSurfaceFactory,
  clearSessionData = defaultClearSessionData,
  remoteHost = createCodexRemoteHost({ env }),
  onState = () => {},
}) {
  if (!userDataDir) throw new TypeError('userDataDir is required');
  let prefs = { ...DEFAULTS };
  let prefsLoaded = false;
  let surface = null;
  let active = false;
  let visible = false;
  let lastBounds = null;
  let suspendedBounds = null;
  let disposed = false;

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

  function snapshot() {
    return {
      enabled: prefs.enabled,
      persistSession: prefs.persistSession,
      active: prefs.enabled && active,
      visible: prefs.enabled && visible,
      surface: { ...surfaceState },
    };
  }

  function broadcast() {
    if (disposed) return;
    onState(snapshot());
  }

  async function ensurePrefs() {
    if (prefsLoaded) return prefs;
    prefs = await getCodexDotPrefs(userDataDir);
    prefsLoaded = true;
    return prefs;
  }

  function disposeSurface() {
    if (!surface) return;
    const old = surface;
    surface = null;
    visible = false;
    lastBounds = null;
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
    if (disposed || !prefs.enabled) return null;
    if (surface) return surface;
    surface = surfaceFactory({
      window,
      persist: prefs.persistSession,
      env,
      confirmMediaAccess: async origin => {
        if (disposed || !prefs.enabled) return false;
        let host = 'chatgpt.com';
        try { host = new URL(origin).host || host; } catch { /* ignore */ }
        return Boolean(await confirm({
          type: 'question',
          title: 'Allow microphone for Codex Dot?',
          message: `Allow ${host} to use your microphone for a live call with Dot?`,
          detail: 'Audio is sent directly to OpenAI’s ChatGPT Dot voice service inside this isolated view. This grant applies only to Codex Dot until you clear the Dot session, disable Dot, or quit OMP Desktop. OMP chats and local tools are not granted microphone access.',
          confirmLabel: 'Allow microphone',
        }));
      },
      onState: next => {
        surfaceState = { ...surfaceState, ...next };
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
      disposeSurface();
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
      if (prefs.enabled && active && wasVisible && prevBounds) {
        const nextSurface = ensureSurface();
        if (nextSurface?.show(prevBounds)) {
          visible = true;
          lastBounds = prevBounds;
        }
      }
    }
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  async function open() {
    await ensurePrefs();
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable Codex Dot in Settings → Integrations → Codex Dot first.' };
    }
    active = true;
    ensureSurface();
    broadcast();
    return { status: 'ready', ...snapshot() };
  }

  function hide({ deactivate = false } = {}) {
    if (deactivate) active = false;
    visible = false;
    lastBounds = null;
    suspendedBounds = null;
    surface?.hide();
    broadcast();
    return { status: 'ready', ...snapshot() };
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
    const current = ensureSurface();
    if (current?.show(bounds)) {
      visible = true;
      lastBounds = bounds;
    }
  }

  async function layout(document, bounds) {
    await ensurePrefs();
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
    const current = ensureSurface();
    if (!current) return { status: 'unavailable' };
    const shown = current.show(dip);
    visible = Boolean(shown);
    lastBounds = shown ? dip : null;
    return { status: shown ? 'shown' : 'unavailable' };
  }

  async function control(action) {
    await ensurePrefs();
    if (!prefs.enabled) return { status: 'disabled' };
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
    const current = ensureSurface();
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
    const wasActive = active;
    const wasVisible = visible;
    const prevBounds = lastBounds;
    disposeSurface();
    try {
      await clearSessionData();
    } catch {
      return { status: 'unavailable', message: 'Could not clear Codex Dot session data.', ...snapshot() };
    }
    if (prefs.enabled && wasActive && wasVisible && prevBounds) {
      const next = ensureSurface();
      if (next?.show(prevBounds)) {
        visible = true;
        lastBounds = prevBounds;
      }
    }
    broadcast();
    return { status: 'cleared', message: 'Codex Dot session cleared.', ...snapshot() };
  }

  async function remoteStatus() {
    await ensurePrefs();
    try {
      const info = await remoteHost.inspect();
      return { status: 'ready', ...info };
    } catch {
      return {
        status: 'unavailable',
        auth: { available: false, status: 'error', planType: null, message: 'Could not read Codex sign-in status.' },
        cli: { available: false, source: null, version: '' },
        daemon: { state: 'unavailable', running: false, owner: 'none', socketLabel: '', appServerVersion: '', message: 'Could not inspect the local Codex remote-control host.' },
      };
    }
  }

  async function remoteAction(action) {
    await ensurePrefs();
    if (!prefs.enabled) {
      return { status: 'disabled', message: 'Enable Codex Dot in Settings → Integrations → Codex Dot first.' };
    }
    if (!['start', 'stop', 'pair'].includes(action)) return { status: 'invalid' };
    if (action === 'start') {
      const current = await remoteHost.inspect();
      if (!current.cli.available) {
        return { status: 'unavailable', message: current.daemon.message, snapshot: current };
      }
      if (!current.auth.available) {
        return { status: 'auth-required', message: current.auth.message, snapshot: current };
      }
      if (current.daemon.running && current.daemon.remoteControlEnabled) {
        return { status: 'already-running', owner: current.daemon.owner, message: current.daemon.message, snapshot: current };
      }
      const enablingExisting = current.daemon.running && !current.daemon.remoteControlEnabled;
      const approved = Boolean(await confirm({
        type: 'question',
        title: enablingExisting ? 'Enable remote control on running Codex daemon?' : 'Start local PC remote host for Dot?',
        message: enablingExisting
          ? 'Enable remote control on your running `codex` app-server daemon?'
          : 'Start your installed `codex remote-control` daemon on this computer?',
        detail: 'While enabled, Dot and authorized devices signed into your ChatGPT / Codex account can send commands to this computer through Codex’s background daemon even when Codex Desktop is closed. OMP Desktop uses your existing `codex` CLI and sign-in without copying credentials.',
        confirmLabel: enablingExisting ? 'Enable remote control' : 'Start remote host',
      }));
      if (!approved) return { status: 'canceled', snapshot: current };
      return remoteHost.start();
    }
    if (action === 'stop') {
      const current = await remoteHost.inspect();
      if (!current.daemon.running) {
        return { status: 'stopped', message: 'Local PC remote host is already stopped.', snapshot: current };
      }
      if (current.daemon.owner === 'systemd') {
        return {
          status: 'refused-systemd',
          message: 'This remote host is managed by `codex-remote-control.service`. Stop it with `systemctl --user stop codex-remote-control.service`.',
          snapshot: current,
        };
      }
      const external = current.daemon.owner !== 'omp-desktop';
      const approved = Boolean(await confirm({
        type: 'warning',
        title: 'Stop local PC remote host?',
        message: external
          ? 'Stop the running Codex remote-control daemon (started outside OMP Desktop)?'
          : 'Stop the local Codex remote-control daemon?',
        detail: external
          ? 'This daemon was started by Codex Desktop or the CLI. Stopping it disconnects active remote sessions on this PC.'
          : 'Dot and mobile devices will no longer be able to reach this computer until you start the host again.',
        confirmLabel: 'Stop remote host',
      }));
      if (!approved) return { status: 'canceled', snapshot: current };
      return remoteHost.stop();
    }
    return remoteHost.pair();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    active = false;
    disposeSurface();
  }

  return {
    status,
    setEnabled,
    setPersistSession,
    open,
    hide,
    suspend,
    relayout,
    layout,
    control,
    clearSession,
    remoteStatus,
    remoteAction,
    dispose,
    isActive: () => Boolean(prefs.enabled && active),
    isEnabled: () => Boolean(prefs.enabled),
  };
}

module.exports = {
  toSurfaceBounds,
  createCodexDotHost,
};
