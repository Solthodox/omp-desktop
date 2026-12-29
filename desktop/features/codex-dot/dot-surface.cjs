'use strict';

const { randomUUID } = require('node:crypto');
const { WebContentsView, session } = require('electron');
const { registerSessionPermissions } = require('../browser/session-permissions.cjs');
const {
  resolveDotHomeUrl,
  isTrustedDotOrigin,
  isAllowedNavigationUrl,
  isAllowedPopupUrl,
} = require('./dot-url.cjs');

// Share the embedded workspace browser's persistent Chromium session so existing
// ChatGPT / Google logins work identically without User-Agent or Client-Hints spoofing.
const PERSISTENT_PARTITION = 'persist:omp-browser';
const MAX_BOUNDS = 100_000;
const DOT_COOKIE_DOMAINS = ['chatgpt.com', 'openai.com', 'accounts.google.com'];
const DOT_STORAGE_ORIGINS = [
  'https://chatgpt.com',
  'https://auth.openai.com',
  'https://accounts.google.com',
];

async function clearCookiesForDomains(targetSession, domains) {
  const cookies = await targetSession.cookies.get({});
  const removals = [];
  for (const cookie of cookies) {
    const rawDomain = String(cookie.domain || '').replace(/^\./, '').toLowerCase();
    const matches = domains.some(domain => rawDomain === domain || rawDomain.endsWith(`.${domain}`));
    if (!matches || !rawDomain) continue;
    const protocol = cookie.secure ? 'https://' : 'http://';
    const cookieUrl = `${protocol}${rawDomain}${cookie.path || '/'}`;
    removals.push(targetSession.cookies.remove(cookieUrl, cookie.name).catch(() => {}));
  }
  await Promise.all(removals);
}

async function clearPersistentDotData() {
  const target = session.fromPartition(PERSISTENT_PARTITION);
  await clearCookiesForDomains(target, DOT_COOKIE_DOMAINS);
  await Promise.all(DOT_STORAGE_ORIGINS.map(origin =>
    target.clearStorageData({ origin }).catch(() => {})));
}

function createDotSurface({
  window,
  persist = true,
  env = process.env,
  confirmMediaAccess = async () => false,
  onState = () => {},
  onCrash = () => {},
}) {
  if (!window) throw new TypeError('window is required');
  const homeUrl = resolveDotHomeUrl(env);
  const persistent = persist !== false;
  const partition = persistent ? PERSISTENT_PARTITION : `omp-dot-${randomUUID()}`;
  const isolatedSession = session.fromPartition(partition);

  let disposed = false;
  let shown = false;
  let mediaGranted = false;
  let mediaPromptPending = null;
  let loadedHome = false;
  const popups = new Set();

  let state = {
    url: homeUrl,
    title: 'Dot',
    canGoBack: false,
    loading: false,
    error: '',
    mediaGranted: false,
    crashed: false,
  };

  const view = new WebContentsView({
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });

  const contents = view.webContents;

  function emit(patch = {}) {
    if (disposed) return;
    const currentUrl = !contents.isDestroyed() ? contents.getURL() : '';
    const safeUrl = currentUrl && isAllowedNavigationUrl(currentUrl, env) ? currentUrl : state.url;
    state = {
      ...state,
      url: safeUrl,
      title: (!contents.isDestroyed() && contents.getTitle()) || state.title,
      canGoBack: !contents.isDestroyed() && contents.navigationHistory.canGoBack(),
      loading: !contents.isDestroyed() && contents.isLoading(),
      mediaGranted,
      ...patch,
    };
    onState({ ...state });
  }

  async function requestMediaGrant(origin) {
    if (disposed || !shown || !isTrustedDotOrigin(origin, env)) return false;
    if (mediaGranted) return true;
    if (!mediaPromptPending) {
      mediaPromptPending = Promise.resolve()
        .then(() => confirmMediaAccess(origin))
        .then(allowed => {
          if (!disposed && allowed === true) {
            mediaGranted = true;
            emit({ mediaGranted: true });
          }
          return !disposed && allowed === true;
        })
        .catch(() => false)
        .finally(() => { mediaPromptPending = null; });
    }
    return mediaPromptPending;
  }

  const unregisterPermissions = registerSessionPermissions(isolatedSession, contents, {
    check: (permission, requestingOrigin) => {
      if (disposed || !isTrustedDotOrigin(requestingOrigin, env)) return false;
      if (permission === 'media') return mediaGranted;
      if (permission === 'fullscreen' || permission === 'clipboard-sanitized-write') return true;
      return false;
    },
    request: (permission, callback, details) => {
      const origin = details?.requestingUrl || '';
      if (disposed || !isTrustedDotOrigin(origin, env)) {
        callback(false);
        return;
      }
      if (permission === 'media') {
        if (!shown) {
          callback(false);
          return;
        }
        const types = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
        if (types.length && !types.every(t => t === 'audio' || t === 'video')) {
          callback(false);
          return;
        }
        void requestMediaGrant(origin).then(allowed => callback(Boolean(allowed)));
        return;
      }
      if (permission === 'fullscreen' || permission === 'clipboard-sanitized-write') {
        callback(true);
        return;
      }
      callback(false);
    },
  });

  function popupOptions() {
    return {
      width: 960,
      height: 740,
      minWidth: 420,
      minHeight: 360,
      parent: window,
      show: true,
      autoHideMenuBar: true,
      backgroundColor: '#1c1c1e',
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
      },
    };
  }

  function clearPoisonedGoogleRejection(url) {
    if (typeof url === 'string' && /^https:\/\/accounts\.google\.com\/.*\/rejected/i.test(url)) {
      void clearCookiesForDomains(isolatedSession, ['accounts.google.com']);
    }
  }

  function guardPopupContents(popupContents) {
    popupContents.on('will-attach-webview', event => event.preventDefault());
    popupContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedPopupUrl(targetUrl, env)) event.preventDefault();
    });
    popupContents.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedPopupUrl(targetUrl, env)) event.preventDefault();
    });
    popupContents.on('did-navigate', (_event, targetUrl) => clearPoisonedGoogleRejection(targetUrl));
    popupContents.setWindowOpenHandler(details => windowOpenResponse(details.url));
    popupContents.on('did-create-window', popup => trackPopup(popup));
  }

  function trackPopup(popup) {
    if (disposed || popup.isDestroyed()) {
      if (!popup.isDestroyed()) popup.destroy();
      return;
    }
    popups.add(popup);
    popup.on('closed', () => popups.delete(popup));
    guardPopupContents(popup.webContents);
  }

  function windowOpenResponse(targetUrl) {
    if (disposed || !shown || contents.isDestroyed() || !isAllowedPopupUrl(targetUrl, env)) {
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: popupOptions(),
    };
  }

  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedNavigationUrl(targetUrl, env)) return;
    event.preventDefault();
    emit({ error: 'Blocked an unsupported URL scheme in Codex Dot.' });
  });
  contents.on('will-redirect', (event, targetUrl) => {
    if (isAllowedNavigationUrl(targetUrl, env)) return;
    event.preventDefault();
    emit({ error: 'Blocked a redirect to an unsupported URL scheme in Codex Dot.' });
  });
  contents.setWindowOpenHandler(details => windowOpenResponse(details.url));
  contents.on('did-create-window', popup => trackPopup(popup));

  contents.on('did-start-loading', () => emit({ loading: true, error: '', crashed: false }));
  contents.on('did-stop-loading', () => emit({ loading: false }));
  contents.on('page-title-updated', () => emit());
  contents.on('did-navigate', (_event, targetUrl) => {
    clearPoisonedGoogleRejection(targetUrl);
    emit({ error: '' });
  });
  contents.on('did-navigate-in-page', () => emit({ error: '' }));
  contents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    emit({ loading: false, error: errorDescription || `Could not load Codex Dot (error ${errorCode}).` });
  });
  contents.on('render-process-gone', () => {
    if (disposed) return;
    emit({ loading: false, crashed: true, error: 'The Codex Dot view exited unexpectedly. Reload to reconnect.' });
    onCrash();
  });

  function ensureLoaded() {
    if (disposed || contents.isDestroyed() || loadedHome) return;
    loadedHome = true;
    emit({ loading: true, error: '', url: homeUrl });
    void contents.loadURL(homeUrl).catch(() => {});
  }

  function validBounds(bounds) {
    return bounds && typeof bounds === 'object' &&
      Number.isInteger(bounds.x) && Number.isInteger(bounds.y) &&
      Number.isInteger(bounds.width) && Number.isInteger(bounds.height) &&
      bounds.x >= 0 && bounds.y >= 0 &&
      bounds.width > 0 && bounds.height > 0 &&
      bounds.x <= MAX_BOUNDS && bounds.y <= MAX_BOUNDS &&
      bounds.width <= MAX_BOUNDS && bounds.height <= MAX_BOUNDS;
  }

  function show(bounds) {
    if (disposed || window.isDestroyed() || contents.isDestroyed() || !validBounds(bounds)) return false;
    ensureLoaded();
    view.setBounds({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
    if (!shown) {
      window.contentView.addChildView(view);
      shown = true;
    }
    if (bounds.focus === true) contents.focus();
    return true;
  }

  function hide() {
    if (disposed || !shown) return;
    shown = false;
    if (!window.isDestroyed()) {
      try { window.contentView.removeChildView(view); } catch { /* already detached */ }
    }
  }

  function control(action) {
    if (disposed || contents.isDestroyed()) return false;
    if (action === 'back') {
      if (contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
      return true;
    }
    if (action === 'reload') {
      if (!loadedHome) ensureLoaded();
      else contents.reload();
      return true;
    }
    if (action === 'home') {
      loadedHome = true;
      emit({ loading: true, error: '', url: homeUrl });
      void contents.loadURL(homeUrl).catch(() => {});
      return true;
    }
    return false;
  }

  function closePopups() {
    for (const popup of [...popups]) {
      popups.delete(popup);
      if (!popup.isDestroyed()) {
        try { popup.destroy(); } catch { /* ignore */ }
      }
    }
  }

  function revokeMediaGrant() {
    mediaGranted = false;
    emit({ mediaGranted: false });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (shown && !window.isDestroyed()) {
      try { window.contentView.removeChildView(view); } catch { /* ignore */ }
    }
    shown = false;
    closePopups();
    try { unregisterPermissions(); } catch { /* ignore */ }
    if (!contents.isDestroyed()) {
      try { contents.close({ waitForBeforeUnload: false }); } catch { /* ignore */ }
    }
  }

  return {
    show,
    hide,
    closePopups,
    control,
    revokeMediaGrant,
    dispose,
    getState: () => ({ ...state }),
    getCurrentUrl: () => state.url || homeUrl,
    isShown: () => shown,
    partition,
    homeUrl,
  };
}

module.exports = {
  PERSISTENT_PARTITION,
  DOT_COOKIE_DOMAINS,
  clearPersistentDotData,
  createDotSurface,
};
