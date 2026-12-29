'use strict';

const { randomUUID } = require('node:crypto');
const { BaseWindow, BrowserWindow, WebContentsView, session } = require('electron');
const { normalizeBrowserUrl, isAllowedProtocol } = require('./browser-url.cjs');
const { registerSessionPermissions } = require('./session-permissions.cjs');

const MAX_BOUNDS = 100_000;
const ASSISTANT_VIEWPORT = { x: 0, y: 0, width: 1280, height: 800 };

const CURSOR_OVERLAY_SCRIPT = `(() => {
  const HOST_ID = 'omp-desktop-agent-cursor-host';
  let host = document.getElementById(HOST_ID);
  if (!host) {
    host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:hidden;';
    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = [
      '.layer { position: fixed; inset: 0; pointer-events: none; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }',
      '.cursor { position: fixed; top: 0; left: 0; pointer-events: none; transform: translate3d(var(--x, 48px), var(--y, 48px), 0); transition: transform 280ms cubic-bezier(0.22, 1, 0.36, 1), opacity 220ms ease; opacity: 0; will-change: transform, opacity; }',
      '.cursor.visible { opacity: 1; }',
      '.halo { position: absolute; top: -10px; left: -10px; width: 32px; height: 32px; border-radius: 999px; background: radial-gradient(circle, rgba(99, 102, 241, 0.42) 0%, rgba(56, 189, 248, 0.16) 52%, transparent 74%); transform: scale(0.95); transition: transform 180ms ease; }',
      '.cursor.clicking .halo { transform: scale(1.35); }',
      '.pointer { position: relative; width: 22px; height: 22px; filter: drop-shadow(0 2px 6px rgba(15, 23, 42, 0.55)); }',
      '.pill { position: absolute; top: 18px; left: 16px; padding: 3px 9px; border-radius: 999px; background: rgba(15, 18, 28, 0.92); border: 1px solid rgba(129, 140, 248, 0.55); color: #eef2ff; font-size: 11px; font-weight: 500; line-height: 1.3; white-space: nowrap; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35); backdrop-filter: blur(8px); transition: opacity 220ms ease; opacity: 1; }',
      '.pill:empty, .pill.faded { opacity: 0; }',
      '.ripple { position: fixed; top: 0; left: 0; width: 26px; height: 26px; margin: -13px 0 0 -13px; border-radius: 999px; border: 2px solid rgba(129, 140, 248, 0.9); background: rgba(99, 102, 241, 0.22); pointer-events: none; animation: omp-ripple 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards; }',
      '.layer[data-driver="dot"] .halo { top: -7px; left: -7px; width: 42px; height: 42px; background: radial-gradient(circle, rgba(255, 51, 79, 0.45) 0%, rgba(220, 38, 38, 0.2) 55%, transparent 76%); }',
      '.layer[data-driver="dot"] .pointer { width: 28px; height: 28px; filter: drop-shadow(0 2px 8px rgba(15, 18, 28, 0.72)); }',
      '.layer[data-driver="dot"] .pointer path { fill: #ff334f; stroke: #ffffff; stroke-width: 1.8; }',
      '.layer[data-driver="dot"] .pill { top: 24px; left: 22px; background: rgba(127, 17, 34, 0.96); border: 1px solid rgba(255, 115, 134, 0.75); color: #ffffff; font-weight: 600; }',
      '.layer[data-driver="dot"] .ripple { border-color: rgba(255, 51, 79, 0.95); background: rgba(255, 51, 79, 0.25); }',
      '@keyframes omp-ripple { 0% { transform: scale(0.35); opacity: 0.95; } 100% { transform: scale(2.1); opacity: 0; } }',
      '@media (prefers-reduced-motion: reduce) { .cursor, .halo, .pill { transition: none; } .ripple { animation: none; opacity: 0.85; } }',
    ].join('\\n');
    const layerEl = document.createElement('div');
    layerEl.className = 'layer';
    const cursorEl = document.createElement('div');
    cursorEl.className = 'cursor';
    const haloEl = document.createElement('div');
    haloEl.className = 'halo';
    const svgNS = 'http://www.w3.org/2000/svg';
    const svgEl = document.createElementNS(svgNS, 'svg');
    svgEl.setAttribute('class', 'pointer');
    svgEl.setAttribute('viewBox', '0 0 24 24');
    svgEl.setAttribute('fill', 'none');
    const pathEl = document.createElementNS(svgNS, 'path');
    pathEl.setAttribute('d', 'M4.5 3.5L19.5 11.2L12.4 13.1L9.6 19.8L4.5 3.5Z');
    pathEl.setAttribute('fill', '#6366F1');
    pathEl.setAttribute('stroke', '#FFFFFF');
    pathEl.setAttribute('stroke-width', '1.7');
    pathEl.setAttribute('stroke-linejoin', 'round');
    svgEl.appendChild(pathEl);
    const pillEl = document.createElement('span');
    pillEl.className = 'pill';
    cursorEl.append(haloEl, svgEl, pillEl);
    layerEl.appendChild(cursorEl);
    shadow.append(style, layerEl);
    (document.documentElement || document.body).appendChild(host);
  }
  const shadow = host.shadowRoot;
  const layer = shadow.querySelector('.layer');
  const cursor = shadow.querySelector('.cursor');
  const pill = shadow.querySelector('.pill');
  if (!window.__ompDesktopUserTakeoverBound) {
    window.__ompDesktopUserTakeoverBound = true;
    window.addEventListener('pointerdown', event => {
      if (event.isTrusted && !window.__ompDesktopAgentBusy) {
        cursor.classList.remove('visible');
        pill.classList.add('faded');
      }
    }, { capture: true, passive: true });
  }
  window.__ompDesktopCursorHide = () => {
    cursor.classList.remove('visible');
    pill.classList.add('faded');
  };
  window.__ompDesktopCursor = (x, y, action, label, busy, driver) => {
    window.__ompDesktopAgentBusy = Boolean(busy);
    layer.dataset.driver = driver === 'dot' ? 'dot' : 'agent';
    const cx = Math.max(4, Math.min(window.innerWidth - 8, Math.round(x)));
    const cy = Math.max(4, Math.min(window.innerHeight - 8, Math.round(y)));
    cursor.style.setProperty('--x', cx + 'px');
    cursor.style.setProperty('--y', cy + 'px');
    pill.textContent = label || '';
    pill.classList.toggle('faded', !label);
    cursor.classList.add('visible');
    if (action === 'click') {
      cursor.classList.add('clicking');
      setTimeout(() => cursor.classList.remove('clicking'), 200);
      const ring = document.createElement('div');
      ring.className = 'ripple';
      ring.style.left = cx + 'px';
      ring.style.top = cy + 'px';
      layer.appendChild(ring);
      setTimeout(() => ring.remove(), 480);
    }
    clearTimeout(window.__ompDesktopCursorTimer);
    if (label && !(busy && driver === 'dot')) {
      window.__ompDesktopCursorTimer = setTimeout(() => pill.classList.add('faded'), 1800);
    }
    return { x: cx, y: cy };
  };
  return true;
})();`;

const SNAPSHOT_SCRIPT = readOnly => `((readOnly) => {
  const refs = readOnly ? null : new Map();
  if (refs) window.__ompAgentRefs = refs;
  const LANDMARKS = new Set(['MAIN', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'SECTION', 'ARTICLE', 'FORM', 'DIALOG']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'OPTION']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
    'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'slider',
  ]);
  const STRUCTURAL_ROLES = new Set([
    'dialog', 'alertdialog', 'navigation', 'main', 'banner', 'contentinfo',
    'complementary', 'region', 'search', 'form', 'tablist', 'tabpanel', 'menu', 'toolbar', 'list', 'table',
  ]);
  const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'PATH', 'META', 'LINK', 'HEAD', 'TEMPLATE']);

  function clean(s, max = 120) {
    return String(s || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  }
  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'IMG') return 'img';
    if (tag === 'NAV') return 'navigation';
    if (tag === 'MAIN') return 'main';
    if (tag === 'HEADER') return 'banner';
    if (tag === 'FOOTER') return 'contentinfo';
    if (tag === 'ASIDE') return 'complementary';
    if (tag === 'DIALOG') return 'dialog';
    if (tag === 'FORM') return 'form';
    if (HEADING_TAGS.has(tag)) return 'heading';
    if (tag === 'INPUT') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    return '';
  }
  function nameOf(el, doc) {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const parts = labelledBy.split(/\\s+/).map(id => doc.getElementById(id)?.innerText || '').filter(Boolean);
      if (parts.length) return clean(parts.join(' '));
    }
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    if (el.id && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) {
      const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl) return clean(lbl.innerText);
    }
    const alt = el.getAttribute('alt');
    if (alt) return clean(alt);
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return clean(placeholder);
    const title = el.getAttribute('title');
    if (title) return clean(title);
    if (el.tagName === 'INPUT') {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (t === 'submit' || t === 'button' || t === 'reset') return clean(el.value);
    }
    return clean(el.innerText || el.textContent || '');
  }
  function isVisible(el, win) {
    if (el.id === 'omp-desktop-agent-cursor-host') return false;
    if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
    const style = win.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
    return true;
  }

  const lines = [];
  let refCount = 0;
  let charBudget = 12000;

  function pushLine(depth, text) {
    if (charBudget <= 0) return;
    const line = '  '.repeat(Math.min(depth, 8)) + text;
    lines.push(line);
    charBudget -= line.length + 1;
  }

  function walk(node, doc, win, depth, offsetX, offsetY) {
    if (charBudget <= 0 || !node || node.nodeType !== 1) return;
    if (SKIP_TAGS.has(node.tagName)) return;
    if (!isVisible(node, win)) return;
    if (readOnly && (node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT', 'IFRAME'].includes(node.tagName))) return;

    if (node.tagName === 'IFRAME') {
      try {
        const subDoc = node.contentDocument;
        const subWin = node.contentWindow;
        if (subDoc?.body && subWin) {
          const r = node.getBoundingClientRect();
          if (r.width > 0 && r.height > 0) {
            const title = clean(node.getAttribute('title') || node.getAttribute('aria-label') || 'iframe');
            pushLine(depth, '- iframe "' + title + '":');
            walk(subDoc.body, subDoc, subWin, depth + 1, offsetX + r.left, offsetY + r.top);
          }
        }
      } catch {}
      return;
    }

    const role = roleOf(node);
    const rect = node.getBoundingClientRect();
    const hasBox = rect.width > 0 && rect.height > 0 && rect.bottom >= -100 && rect.top <= window.innerHeight * 2.5;
    const tabIndex = node.getAttribute('tabindex');
    const clickable = INTERACTIVE_TAGS.has(node.tagName) || INTERACTIVE_ROLES.has(role) ||
      node.isContentEditable || (tabIndex !== null && tabIndex !== '-1') ||
      (node.tagName === 'IMG' && rect.width >= 48 && rect.height >= 48);

    let nextDepth = depth;
    if (clickable && hasBox && refCount < 160) {
      const idx = refCount++;
      const cx = Math.round(offsetX + rect.left + rect.width / 2);
      const cy = Math.round(offsetY + rect.top + rect.height / 2);
      refs?.set(idx, { el: node, offsetX, offsetY });
      const label = nameOf(node, doc);
      const attrs = [];
      if (node.disabled || node.getAttribute('aria-disabled') === 'true') attrs.push('disabled');
      if (node.checked || node.getAttribute('aria-checked') === 'true') attrs.push('checked');
      if (node.getAttribute('aria-expanded') === 'true') attrs.push('expanded');
      if (node.getAttribute('aria-selected') === 'true') attrs.push('selected');
      if (doc.activeElement === node) attrs.push('focused');
      const isPassword = node.tagName === 'INPUT' && (node.getAttribute('type') || '').toLowerCase() === 'password';
      if (!readOnly && (role === 'textbox' || role === 'searchbox' || role === 'combobox') && !isPassword && typeof node.value === 'string' && node.value) {
        attrs.push('value="' + clean(node.value, 60) + '"');
      }
      if (role === 'link' && node.getAttribute('href')) {
        let safeHref = node.getAttribute('href');
        try {
          const parsed = new URL(safeHref, location.href);
          if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
            safeHref = parsed.origin + parsed.pathname;
          }
        } catch {}
        attrs.push('href="' + clean(safeHref, 100) + '"');
      }
      const tagLabel = role || node.tagName.toLowerCase();
      const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
      pushLine(depth, '- ' + tagLabel + (label ? ' "' + label + '"' : '') + attrStr +
        (readOnly ? '' : ' [ref=' + idx + '] (' + cx + ',' + cy + ')'));
      if (node.tagName === 'BUTTON' || node.tagName === 'A' || node.tagName === 'INPUT' || node.tagName === 'IMG') return;
      nextDepth = depth + 1;
    } else if (HEADING_TAGS.has(node.tagName) && hasBox) {
      const label = clean(node.innerText);
      if (label) pushLine(depth, '- heading[level=' + node.tagName[1] + '] "' + label + '"');
      return;
    } else if ((STRUCTURAL_ROLES.has(role) || LANDMARKS.has(node.tagName)) && hasBox) {
      const label = clean(node.getAttribute('aria-label') || '');
      pushLine(depth, '- ' + (role || node.tagName.toLowerCase()) + (label ? ' "' + label + '"' : '') + ':');
      nextDepth = depth + 1;
    } else if (node.tagName === 'P' || node.tagName === 'LI' || node.tagName === 'TD' || node.tagName === 'TH') {
      const ownText = clean(Array.from(node.childNodes).filter(c => c.nodeType === 3).map(c => c.nodeValue).join(' '), 180);
      if (ownText.length >= 2) pushLine(depth, '- text: ' + ownText);
    }

    if (node.shadowRoot) {
      for (const child of node.shadowRoot.children) walk(child, doc, win, nextDepth, offsetX, offsetY);
    }
    for (const child of node.children) walk(child, doc, win, nextDepth, offsetX, offsetY);
  }

  if (document.body) walk(document.body, document, window, 0, 0, 0);
  return {
    url: location.href,
    title: document.title || '',
    scrollY: Math.round(window.scrollY),
    viewport: { width: window.innerWidth, height: window.innerHeight },
    refCount,
    ariaTree: lines.join('\\n'),
  };
})(${readOnly});`;

const PERSISTENT_PARTITION = 'persist:omp-browser';
const MAX_URL_LENGTH = 8192;
const ALLOWED_BG_CDP = new Set([
  'Emulation.setFocusEmulationEnabled',
  'Page.setInterceptFileChooserDialog',
  'Input.dispatchMouseEvent',
  'Input.dispatchKeyEvent',
  'Input.insertText',
  'Page.captureScreenshot',
]);

function isCredentialedUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return Boolean(parsed.username || parsed.password);
  } catch {
    return false;
  }
}

function redactSnapshotUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    if (!isAllowedProtocol(parsed.protocol)) return '';
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '';
  }
}

function isAllowedPopupUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH || /[\r\n\0]/.test(rawUrl)) return false;
  const candidate = rawUrl.trim();
  if (candidate.toLowerCase() === 'about:blank') return true;
  try {
    return isAllowedProtocol(new URL(candidate).protocol);
  } catch {
    return false;
  }
}

function isAllowedNavigation(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > MAX_URL_LENGTH) return false;
  try {
    return isAllowedProtocol(new URL(rawUrl).protocol);
  } catch {
    return false;
  }
}

async function clearPersistentBrowserData(kind = 'all') {
  const target = session.fromPartition(PERSISTENT_PARTITION);
  if (kind === 'cookies') {
    await target.clearStorageData({ storages: ['cookies'] });
    return;
  }
  if (kind === 'site-data') {
    await target.clearStorageData({ storages: ['localstorage', 'indexdb', 'websql', 'serviceworkers', 'shadercache'] });
    return;
  }
  if (kind === 'cache') {
    await target.clearCache();
    await target.clearStorageData({ storages: ['cachestorage'] });
    return;
  }
  await target.clearCache();
  await target.clearStorageData();
}

function createBrowserSurface({ window, persist = true, background = false, onState = () => {}, onCrash = () => {}, onHumanInput = () => {} }) {
  if (!window) throw new TypeError('window is required');
  const persistent = persist !== false;
  const isBackground = background === true;
  const partition = persistent ? PERSISTENT_PARTITION : `omp-browser-${randomUUID()}`;
  const isolatedSession = session.fromPartition(partition);
  // Ensure the partition defaults to deny-all for browser tabs without clobbering
  // explicit per-webContents handlers (such as opt-in Codex Dot voice confirmation).
  registerSessionPermissions(isolatedSession, null, null);
  const view = new WebContentsView({
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      ...(isBackground && { offscreen: true, backgroundThrottling: false, disableDialogs: true }),
    },
  });
  const contents = view.webContents;
  const bgHostWindow = isBackground ? new BaseWindow({
    show: false, focusable: false, skipTaskbar: true,
    width: ASSISTANT_VIEWPORT.width, height: ASSISTANT_VIEWPORT.height,
  }) : null;
  if (bgHostWindow) {
    view.setBounds(ASSISTANT_VIEWPORT);
    bgHostWindow.contentView.addChildView(view);
    contents.setAudioMuted(true);
    contents.setFrameRate(10);
  }
  let disposed = false;
  let shown = false;
  let attachedToWindow = false;
  let documentLoading = false;
  let documentLoadTimer;
  let debuggerAttached = false;
  let navigationRevision = 0;
  let humanFrame = null;
  let lastCursor = null;
  let lastCursorLabel = '';
  let agentDriving = false;
  let agentDriver = 'agent';
  let dotControlling = false;
  const popups = new Set();
  let state = { url: '', title: '', canGoBack: false, canGoForward: false, loading: false, error: '' };

  let downloadHandler = null;
  if (isolatedSession && typeof isolatedSession.on === 'function') {
    downloadHandler = (event, item, webContents) => {
      if (webContents !== contents) return;
      if (!isBackground && !dotControlling) return;
      event.preventDefault();
      try { item.cancel(); } catch { /* ignore */ }
    };
    isolatedSession.on('will-download', downloadHandler);
  }

  async function ensureBgDebugger() {
    if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
    if (!debuggerAttached) {
      if (contents.debugger.isAttached()) {
        if (!isBackground) {
          throw new Error('Browser debugger is already attached by another client.');
        }
      } else {
        contents.debugger.attach('1.3');
      }
      debuggerAttached = true;
      try {
        await contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true });
      } catch {
        detachDebugger();
        throw new Error('Cannot safely intercept file selection in the assistant browser.');
      }
      try {
        await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
      } catch { /* ignore if unsupported */ }
    }
  }

  async function sendBgCdp(method, params = {}) {
    if (!ALLOWED_BG_CDP.has(method)) throw new Error(`Disallowed internal browser command: ${method}`);
    await ensureBgDebugger();
    return contents.debugger.sendCommand(method, params);
  }

  function detachDebugger() {
    if (!debuggerAttached) return;
    debuggerAttached = false;
    try {
      if (!contents.isDestroyed() && contents.debugger.isAttached()) {
        void contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
        void contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => {});
        contents.debugger.detach();
      }
    } catch { /* ignore */ }
  }

  async function releaseTemporaryDebugger() {
    if (!debuggerAttached) return;
    debuggerAttached = false;
    if (contents.isDestroyed() || !contents.debugger.isAttached()) return;
    try { await contents.debugger.sendCommand('Page.setInterceptFileChooserDialog', { enabled: false }); } catch { /* ignore */ }
    try { await contents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: false }); } catch { /* ignore */ }
    try {
      if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
    } catch { /* ignore */ }
  }

  function popupOptions() {
    return {
      width: 960,
      height: 720,
      minWidth: 420,
      minHeight: 360,
      parent: window,
      show: true,
      autoHideMenuBar: true,
      backgroundColor: '#18181b',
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

  function guardPopupContents(popupContents) {
    popupContents.on('will-attach-webview', event => event.preventDefault());
    popupContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedPopupUrl(targetUrl)) event.preventDefault();
    });
    popupContents.on('will-redirect', (event, targetUrl) => {
      if (!isAllowedPopupUrl(targetUrl)) event.preventDefault();
    });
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
    if (isBackground || dotControlling) return { action: 'deny' };
    if (disposed || contents.isDestroyed() || !isAllowedPopupUrl(targetUrl)) return { action: 'deny' };
    return {
      action: 'allow',
      outlivesOpener: false,
      overrideBrowserWindowOptions: popupOptions(),
    };
  }

  function emit(patch = {}) {
    if (disposed || contents.isDestroyed()) return;
    const currentUrl = contents.getURL();
    const safeUrl = currentUrl && /^https?:\/\//i.test(currentUrl) ? currentUrl : state.url;
    state = {
      ...state,
      url: safeUrl,
      title: contents.getTitle() || state.title,
      canGoBack: contents.navigationHistory.canGoBack(),
      canGoForward: contents.navigationHistory.canGoForward(),
      loading: documentLoading,
      networkLoading: contents.isLoading(),
      ...patch,
    };
    onState({ ...state });
  }

  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('will-navigate', (event, targetUrl) => {
    if (isAllowedNavigation(targetUrl)) return;
    event.preventDefault();
    emit({ error: 'Only http:// and https:// pages can open in the workspace browser.' });
  });
  contents.on('will-redirect', (event, targetUrl) => {
    if (isAllowedNavigation(targetUrl)) return;
    event.preventDefault();
    emit({ error: 'Only http:// and https:// pages can open in the workspace browser.' });
  });
  contents.setWindowOpenHandler(({ url: targetUrl }) => windowOpenResponse(targetUrl));
  contents.on('did-create-window', popup => trackPopup(popup));
  if (!isBackground) {
    // Native input only. Ignore synthetic actions dispatched while a driver is active.
    contents.on('before-mouse-event', (_event, input) => {
      if (!dotControlling && ['mouseDown', 'mouseWheel'].includes(input.type)) onHumanInput();
    });
    contents.on('before-input-event', (_event, input) => {
      if (!dotControlling && input.type === 'keyDown') onHumanInput();
    });
  }
  // Chromium's aggregate load indicator also includes subframes/resources that
  // can stay busy after the top-level page has painted. Track document readiness
  // separately so the workspace cannot show an indefinite main-page spinner.
  function settleDocumentLoad(patch = {}) {
    clearTimeout(documentLoadTimer);
    documentLoadTimer = undefined;
    documentLoading = false;
    emit(patch);
  }

  function beginDocumentLoad() {
    clearTimeout(documentLoadTimer);
    documentLoading = true;
    documentLoadTimer = setTimeout(() => {
      if (disposed || contents.isDestroyed() || !documentLoading) return;
      settleDocumentLoad({ error: 'Page loading timed out. Reload or navigate to retry.' });
      contents.stop();
    }, 30_000);
    documentLoadTimer.unref?.();
    emit({ error: '' });
  }

  contents.on('did-start-navigation', details => {
    if (details?.isMainFrame && !details.isSameDocument) {
      navigationRevision += 1;
      beginDocumentLoad();
    }
  });
  contents.on('did-start-loading', () => emit());
  contents.on('dom-ready', () => settleDocumentLoad());
  contents.on('did-stop-loading', () => {
    if (documentLoading && !contents.isLoadingMainFrame()) settleDocumentLoad();
    else emit();
  });
  contents.on('did-finish-load', () => {
    settleDocumentLoad();
    if (!isBackground && agentDriving && !disposed && !contents.isDestroyed()) {
      const pos = lastCursor || { x: 36, y: 28 };
      void animateCursor({ x: pos.x, y: pos.y, action: 'move', label: lastCursorLabel || '', driver: agentDriver }).catch(() => {});
    }
  });
  contents.on('did-navigate', (_event, url) => {
    navigationRevision += 1;
    emit({ url: /^https?:\/\//i.test(url) ? url : state.url, error: '' });
  });
  contents.on('did-navigate-in-page', (_event, url) => {
    navigationRevision += 1;
    emit({ url: /^https?:\/\//i.test(url) ? url : state.url });
  });
  contents.on('page-title-updated', (_event, title) => emit({ title: String(title || '').slice(0, 200) }));
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    if (errorCode === -3) { // A superseded navigation must not settle its successor.
      if (!contents.isLoadingMainFrame()) settleDocumentLoad();
      return;
    }
    settleDocumentLoad({ error: `Could not load ${validatedURL || 'page'} (${errorDescription || errorCode}).` });
  });
  contents.on('render-process-gone', (_event, details) => {
    onCrash(details || { reason: 'render-process-gone' });
  });

  if (!isBackground && view) {
    view.setBounds(ASSISTANT_VIEWPORT);
    view.setVisible(false);
    window.contentView.addChildView(view);
    attachedToWindow = true;
  }

  function validateBounds(bounds) {
    const { width, height } = window.contentView.getBounds();
    if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]) && Number.isInteger(bounds[key]))) return false;
    const { x, y, width: w, height: h } = bounds;
    return w > 0 && h > 0 && w <= MAX_BOUNDS && h <= MAX_BOUNDS && x >= 0 && y >= 0 && x + w <= width && y + h <= height;
  }

  async function animateCursor({ x, y, action = 'move', label = '', driver = agentDriver }) {
    if (disposed || contents.isDestroyed()) return null;
    const resolvedDriver = driver === 'dot' ? 'dot' : 'agent';
    lastCursorLabel = label || '';
    await contents.executeJavaScript(CURSOR_OVERLAY_SCRIPT, true);
    const pos = await contents.executeJavaScript(
      `window.__ompDesktopCursor(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(action)}, ${JSON.stringify(label)}, ${JSON.stringify(agentDriving)}, ${JSON.stringify(resolvedDriver)})`,
      true,
    );
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) lastCursor = pos;
    return pos;
  }

  function setDotIdleLabel() {
    if (!agentDriving || agentDriver !== 'dot' || disposed || contents.isDestroyed()) return;
    lastCursorLabel = 'Dot';
    void contents.executeJavaScript(`(() => {
      const root = document.getElementById('omp-desktop-agent-cursor-host')?.shadowRoot;
      const pill = root?.querySelector('.layer[data-driver="dot"] .pill');
      if (pill) { pill.textContent = 'Dot'; pill.classList.remove('faded'); }
    })()`, true).catch(() => {});
  }

  function clearCursor() {
    lastCursor = null;
    lastCursorLabel = '';
    agentDriving = false;
    agentDriver = 'agent';
    if (!disposed && !contents.isDestroyed()) {
      void contents.executeJavaScript('window.__ompDesktopAgentBusy = false; window.__ompDesktopCursorHide?.();', true).catch(() => {});
    }
  }

  function setAgentDriving(active, driver = 'agent') {
    agentDriving = Boolean(active);
    agentDriver = agentDriving ? (driver === 'dot' ? 'dot' : 'agent') : 'agent';
    if (!agentDriving) lastCursorLabel = '';
    if (!disposed && !contents.isDestroyed()) {
      void contents.executeJavaScript(`window.__ompDesktopAgentBusy = ${JSON.stringify(agentDriving)};`, true).catch(() => {});
    }
  }

  function setDotControlling(active) {
    dotControlling = Boolean(active);
  }

  async function locateTarget({ index, selector, focus = false }) {
    return contents.executeJavaScript(`(() => {
      let el, offsetX = 0, offsetY = 0;
      if (${Number.isInteger(index)}) {
        const entry = window.__ompAgentRefs?.get(${Number.isInteger(index) ? index : -1});
        if (entry?.el?.isConnected) { el = entry.el; offsetX = entry.offsetX || 0; offsetY = entry.offsetY || 0; }
      }
      if (!el && ${Boolean(selector)}) {
        el = document.querySelector(${JSON.stringify(String(selector || ''))});
      }
      if (!el) return null;
      el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      if (${Boolean(isBackground || focus)} && typeof el.focus === 'function') {
        try { el.focus({ preventScroll: true }); } catch {}
      }
      const rect = el.getBoundingClientRect();
      return {
        x: Math.round(offsetX + rect.left + rect.width / 2),
        y: Math.round(offsetY + rect.top + rect.height / 2),
        tag: el.tagName.toLowerCase(),
      };
    })()`, true);
  }

  async function verifyEditableFocus(selector) {
    return contents.executeJavaScript(`(() => {
      const el = document.querySelector(${JSON.stringify(String(selector || ''))});
      if (!el) return false;
      const editable = el.isContentEditable || el.tagName === 'TEXTAREA' ||
        (el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden'].includes((el.type || 'text').toLowerCase()));
      if (!editable || el.disabled || el.readOnly) return false;
      if (document.activeElement !== el && !(el.isContentEditable && el.contains(document.activeElement))) {
        try { el.focus({ preventScroll: true }); } catch {}
      }
      return document.activeElement === el || (el.isContentEditable && el.contains(document.activeElement));
    })()`, true);
  }

  function mapKeyCode(raw) {
    const k = String(raw || '').trim();
    const map = {
      Enter: 'Return',
      ArrowRight: 'Right',
      ArrowLeft: 'Left',
      ArrowUp: 'Up',
      ArrowDown: 'Down',
      ' ': 'Space',
      Esc: 'Escape',
    };
    return map[k] || k;
  }

  function nativeClickAt(cx, cy) {
    contents.focus();
    contents.sendInputEvent({ type: 'mouseMove', x: cx, y: cy });
    contents.sendInputEvent({ type: 'mouseDown', x: cx, y: cy, button: 'left', clickCount: 1 });
    contents.sendInputEvent({ type: 'mouseUp', x: cx, y: cy, button: 'left', clickCount: 1 });
  }

  function cdpKeyDescriptor(rawKey) {
    const k = String(rawKey || '').trim();
    const special = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Return: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      Esc: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      Delete: { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
      ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
      ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
      Home: { key: 'Home', code: 'Home', windowsVirtualKeyCode: 36 },
      End: { key: 'End', code: 'End', windowsVirtualKeyCode: 35 },
      PageUp: { key: 'PageUp', code: 'PageUp', windowsVirtualKeyCode: 33 },
      PageDown: { key: 'PageDown', code: 'PageDown', windowsVirtualKeyCode: 34 },
      Space: { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
      ' ': { key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' },
    };
    if (special[k]) return special[k];
    if (k.length === 1) {
      const upper = k.toUpperCase().charCodeAt(0);
      return { key: k, code: /^[A-Z]$/.test(k.toUpperCase()) ? `Key${k.toUpperCase()}` : '', windowsVirtualKeyCode: upper, text: k };
    }
    return { key: k, code: k };
  }

  async function bgClickAt(cx, cy, current = () => true) {
    if (!current()) throw new Error('Browser action cancelled.');
    await sendBgCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
    if (!current()) throw new Error('Browser action cancelled.');
    await sendBgCdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 });
    let pressed = true;
    try {
      if (!current()) throw new Error('Browser action cancelled.');
      await sendBgCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 });
      pressed = false;
    } finally {
      if (pressed && !disposed && !contents.isDestroyed() && debuggerAttached) {
        await sendBgCdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 }).catch(() => {});
      }
    }
  }

  async function bgPressKey(rawKey, modifiers = 0, current = () => true) {
    if (!current()) throw new Error('Browser action cancelled.');
    const desc = cdpKeyDescriptor(rawKey);
    const base = {
      key: desc.key,
      ...(desc.code ? { code: desc.code } : {}),
      ...(desc.windowsVirtualKeyCode ? { windowsVirtualKeyCode: desc.windowsVirtualKeyCode, nativeVirtualKeyCode: desc.windowsVirtualKeyCode } : {}),
      ...(modifiers ? { modifiers } : {}),
    };
    await sendBgCdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
    let down = true;
    try {
      if (!current()) throw new Error('Browser action cancelled.');
      if (desc.text && !modifiers) {
        await sendBgCdp('Input.dispatchKeyEvent', {
          type: 'char',
          ...base,
          text: desc.text,
          unmodifiedText: desc.text,
        });
      }
      if (!current()) throw new Error('Browser action cancelled.');
      await sendBgCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      down = false;
    } finally {
      if (down && !disposed && !contents.isDestroyed() && debuggerAttached) {
        await sendBgCdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base }).catch(() => {});
      }
    }
  }

  async function runSnapshot() {
    const raw = await contents.executeJavaScript(SNAPSHOT_SCRIPT(false), true);
    if (isBackground && raw && typeof raw === 'object') {
      return { ...raw, url: redactSnapshotUrl(raw.url) };
    }
    return raw;
  }

  async function waitForSettle(quietMs = 150, maxMs = 750) {
    if (disposed || contents.isDestroyed()) return;
    try {
      await contents.executeJavaScript(`new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; observer.disconnect(); clearTimeout(maxT); clearTimeout(quietT); resolve(); } };
        let quietT = setTimeout(finish, ${quietMs});
        const maxT = setTimeout(finish, ${maxMs});
        const observer = new MutationObserver(() => {
          clearTimeout(quietT);
          quietT = setTimeout(finish, ${quietMs});
        });
        if (document.body) observer.observe(document.body, { childList: true, subtree: true, attributes: false });
      })`, true);
    } catch {
      await new Promise(resolve => setTimeout(resolve, quietMs));
    }
  }

  return {
    getState() { return { ...state }; },
    manualInspectionTarget() {
      if (isBackground || disposed || contents.isDestroyed() || contents.isLoadingMainFrame() || state.error) return null;
      const url = contents.getURL();
      if (isCredentialedUrl(url) || !redactSnapshotUrl(url)) return null;
      return { url, revision: navigationRevision };
    },
    async inspectManualPage({ metadata = false } = {}) {
      const raw = await contents.executeJavaScriptInIsolatedWorld(1, [{ code: SNAPSHOT_SCRIPT(true) }]);
      const page = { title: raw.title.slice(0, 200), ariaTree: raw.ariaTree };
      if (!metadata) return page;
      const dim = n => Number.isFinite(n) ? Math.min(MAX_BOUNDS, Math.max(0, Math.round(n))) : 0;
      return { ...page,
        url: redactSnapshotUrl(raw.url),
        viewport: { width: dim(raw.viewport?.width), height: dim(raw.viewport?.height) },
        ...(Number.isFinite(raw.scrollY) && { scrollY: Math.min(10_000_000, Math.max(0, Math.round(raw.scrollY))) }),
        refCount: 0 };
    },
    show(bounds, options = {}) {
      if (disposed || !validateBounds(bounds)) return false;
      view.setBounds(bounds);
      if (!attachedToWindow) bgHostWindow?.contentView.removeChildView(view);
      // The shared foreground window inserts a new full-size chat sibling on
      // every activation. setVisible(true) alone does not raise this retained
      // native surface. addChildView moves an already attached child to the top
      // without replacing its WebContents, page, auth or unsent form state.
      if (!attachedToWindow || window.contentView.children.at(-1) !== view) {
        window.contentView.addChildView(view);
        attachedToWindow = true;
      }
      view.setVisible(true);
      shown = true;
      if (options.focus === true) contents.focus();
      return true;
    },
    // An offscreen view does not paint into a window when reparented. Present
    // frames from the existing guest; this does not create or reload a page.
    presentForHuman(bounds, publish) {
      if (!isBackground || disposed || !validateBounds(bounds)) return false;
      if (!humanFrame) {
        humanFrame = (_event, _dirty, image) => {
          if (disposed || image.isEmpty()) return;
          const jpeg = image.toJPEG(75);
          if (jpeg.length <= 512 * 1024) publish(jpeg.toString('base64'));
        };
        contents.on('paint', humanFrame);
      }
      contents.invalidate();
      return true;
    },
    async humanInput(input, current) {
      if (disposed || !humanFrame || !current() || !input || typeof input !== 'object') return;
      if (input.kind === 'key' && typeof input.key === 'string') {
        if (/^(?:Enter|Tab|Backspace|Delete|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/u.test(input.key)) {
          await bgPressKey(input.key);
        } else if (Array.from(input.key).length === 1 && !/\p{C}/u.test(input.key)) {
          await sendBgCdp('Input.insertText', { text: input.key });
        }
      } else if (['click', 'scroll'].includes(input.kind) && Number.isFinite(input.x) && Number.isFinite(input.y) &&
          input.x >= 0 && input.x < 1 && input.y >= 0 && input.y < 1) {
        const x = Math.floor(input.x * ASSISTANT_VIEWPORT.width);
        const y = Math.floor(input.y * ASSISTANT_VIEWPORT.height);
        if (input.kind === 'click') await bgClickAt(x, y);
        else if (Number.isFinite(input.deltaY)) {
          const deltaY = Math.max(-600, Math.min(600, input.deltaY));
          await sendBgCdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY });
        }
      }
    },
    hide() {
      if (humanFrame) {
        contents.removeListener('paint', humanFrame);
        humanFrame = null;
      }
      if (disposed) return;
      shown = false;
      if (!isBackground) view.setVisible(false);
    },
    async navigate(rawUrl, { dot = false } = {}) {
      if (disposed || contents.isDestroyed()) return { status: 'unavailable', message: 'Browser view is closed.' };
      if ((isBackground || dot) && isCredentialedUrl(rawUrl)) {
        emit({ error: 'Credentialed URLs are not allowed.' });
        return { status: 'invalid', message: 'Credentialed URLs are not allowed.' };
      }
      const safe = normalizeBrowserUrl(rawUrl);
      if (!safe) {
        emit({ error: 'Enter a valid http:// or https:// URL.' });
        return { status: 'invalid', message: 'Enter a valid http:// or https:// URL.' };
      }
      beginDocumentLoad();
      emit({ url: safe, loading: true, error: '' });
      let timer;
      try {
        const load = async () => {
          await contents.loadURL(safe);
          if (isBackground) await ensureBgDebugger();
        };
        if (isBackground) {
          await Promise.race([
            load(),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Guest navigation timed out.')), 10_000);
              timer.unref?.();
            }),
          ]);
        } else {
          await load();
        }
        return { status: 'ready', state: this.getState() };
      } catch (error) {
        if (!isBackground && !dot && error?.code === 'ERR_ABORTED' && !state.error) {
          if (!contents.isDestroyed() && !contents.isLoadingMainFrame()) settleDocumentLoad();
          return { status: 'ready', state: this.getState() };
        }
        if (isBackground && !contents.isDestroyed()) contents.stop();
        if (!contents.isDestroyed() && !contents.isLoadingMainFrame()) {
          settleDocumentLoad({ error: state.error || 'Could not load the requested page.' });
        }
        return {
          status: error?.code === 'ERR_ABORTED' ? 'aborted' : 'error',
          message: isBackground || dot ? 'Could not load the requested URL.' : `Could not load ${safe}.`,
          state: this.getState(),
        };
      } finally {
        clearTimeout(timer);
      }
    },
    back() {
      if (!disposed && !contents.isDestroyed() && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    },
    forward() {
      if (!disposed && !contents.isDestroyed() && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    },
    reload() {
      if (!disposed && !contents.isDestroyed()) contents.reload();
    },
    stop() {
      if (!disposed && !contents.isDestroyed()) {
        contents.stop();
        settleDocumentLoad();
      }
    },
    animateCursor,
    clearCursor,
    setAgentDriving,
    setDotControlling,
    setDotIdleLabel,
    getLastCursor() { return lastCursor ? { ...lastCursor } : null; },
    async captureScreenshot() {
      if (disposed || contents.isDestroyed()) return null;
      try {
        if (isBackground) {
          let timer;
          const shot = await Promise.race([
            sendBgCdp('Page.captureScreenshot', { format: 'png', fromSurface: true }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Screenshot timed out')), 8000);
              timer.unref?.();
            }),
          ]).finally(() => clearTimeout(timer));
          const data = typeof shot?.data === 'string' ? shot.data : '';
          if (!data) return null;
          const bytes = Buffer.byteLength(data, 'base64');
          return bytes > 0 && bytes <= 4 * 1024 * 1024 ? data : null;
        }
        const image = await contents.capturePage();
        if (image.isEmpty()) return null;
        const size = image.getSize();
        const scaled = size.width > 1280 ? image.resize({ width: 1280 }) : image;
        const png = scaled.toPNG();
        return png.length && png.length <= 4 * 1024 * 1024 ? png.toString('base64') : null;
      } catch {
        return null;
      }
    },
    async snapshot() {
      if (disposed || contents.isDestroyed()) return null;
      if (!isBackground) {
        const pos = lastCursor || { x: 36, y: 28 };
        await animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Reading page…' }).catch(() => {});
      }
      return runSnapshot();
    },
    async agentClick({ index, selector, x, y }, { current = () => true, readResult = true, dot = false } = {}) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      let cx, cy;
      if (Number.isFinite(x) && Number.isFinite(y)) {
        cx = Math.max(1, Math.round(x));
        cy = Math.max(1, Math.round(y));
      } else {
        const target = await locateTarget({ index, selector });
        if (!target) throw new Error('Target element was not found on the page.');
        cx = Math.max(1, Math.round(target.x));
        cy = Math.max(1, Math.round(target.y));
      }
      if (!current()) throw new Error('Browser page changed before the click.');
      if (isBackground) {
        await bgClickAt(cx, cy, current);
      } else if (dot) {
        await animateCursor({ x: cx, y: cy, action: 'click', label: 'Dot · Clicking', driver: 'dot' }).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 80));
        if (!current()) throw new Error('Browser page changed before the click.');
        try {
          await bgClickAt(cx, cy, current);
        } finally {
          await releaseTemporaryDebugger();
        }
      } else {
        await animateCursor({ x: cx, y: cy, action: 'click', label: 'Clicking…', driver: 'agent' });
        await new Promise(resolve => setTimeout(resolve, 220));
        if (!current()) throw new Error('Browser page changed before the click.');
        nativeClickAt(cx, cy);
      }
      if (!readResult) return;
      await waitForSettle(160, 800);
      return runSnapshot();
    },
    async agentPress({ key }, { current = () => true, readResult = true, dot = false } = {}) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const raw = typeof key === 'string' && key.trim() ? key.trim().slice(0, 32) : '';
      if (!raw) throw new Error('A key name (e.g. ArrowRight, Enter, Escape) is required.');
      if (isBackground) {
        await bgPressKey(raw, 0, current);
      } else if (dot) {
        const pos = lastCursor || { x: 36, y: 28 };
        await animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Pressing key', driver: 'dot' }).catch(() => {});
        if (!current()) throw new Error('Browser page changed before the key press.');
        try {
          await bgPressKey(raw, 0, current);
        } finally {
          await releaseTemporaryDebugger();
        }
      } else {
        const keyCode = mapKeyCode(raw);
        const pos = lastCursor || { x: 80, y: 80 };
        await animateCursor({ x: pos.x, y: pos.y, action: 'move', label: `Pressing ${raw}…`, driver: 'agent' });
        if (!current()) throw new Error('Browser page changed before the key press.');
        contents.focus();
        contents.sendInputEvent({ type: 'keyDown', keyCode });
        if (keyCode === 'Return') contents.sendInputEvent({ type: 'char', keyCode: '\r' });
        contents.sendInputEvent({ type: 'keyUp', keyCode });
      }
      if (!readResult) return;
      await waitForSettle(160, 700);
      return runSnapshot();
    },
    async agentType({ index, selector, text, submit = false }, { current = () => true, readResult = true, dot = false } = {}) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const target = await locateTarget({ index, selector, focus: dot });
      if (!target) throw new Error('Target input was not found on the page.');
      const cx = Math.max(1, Math.round(target.x));
      const cy = Math.max(1, Math.round(target.y));
      const str = String(text ?? '');
      if (isBackground) {
        await bgClickAt(cx, cy, current);
        await new Promise(resolve => setTimeout(resolve, 40));
        await bgPressKey('a', 2, current); // Ctrl+A (CDP modifier 2 = Ctrl)
        await bgPressKey('Backspace', 0, current);
        if (str) await sendBgCdp('Input.insertText', { text: str });
        if (submit) {
          await new Promise(resolve => setTimeout(resolve, 40));
          await bgPressKey('Enter', 0, current);
        }
      } else if (dot) {
        await animateCursor({ x: cx, y: cy, action: 'click', label: 'Dot · Typing', driver: 'dot' }).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, 60));
        if (!current()) throw new Error('Browser page changed before typing.');
        try {
          await bgClickAt(cx, cy, current);
          await new Promise(resolve => setTimeout(resolve, 40));
          if (!current()) throw new Error('Browser page changed before typing.');
          if (!await verifyEditableFocus(selector)) throw new Error('Target input did not retain focus.');
          if (!current()) throw new Error('Browser page changed before typing.');
          await bgPressKey('a', 2, current);
          await bgPressKey('Backspace', 0, current);
          await new Promise(resolve => setTimeout(resolve, 30));
          if (!current()) throw new Error('Browser page changed before typing.');
          if (str) {
            if (!await verifyEditableFocus(selector)) throw new Error('Target input lost focus before typing.');
            if (!current()) throw new Error('Browser page changed before typing.');
            await sendBgCdp('Input.insertText', { text: str });
          }
          if (submit) {
            await new Promise(resolve => setTimeout(resolve, 40));
            if (!current()) throw new Error('Browser page changed before submitting.');
            if (!await verifyEditableFocus(selector)) throw new Error('Target input lost focus before submitting.');
            if (!current()) throw new Error('Browser page changed before submitting.');
            await bgPressKey('Enter', 0, current);
          }
        } finally {
          await releaseTemporaryDebugger();
        }
      } else {
        await animateCursor({ x: cx, y: cy, action: 'click', label: 'Typing…', driver: 'agent' });
        await new Promise(resolve => setTimeout(resolve, 200));
        if (!current()) throw new Error('Browser page changed before typing.');
        // Trusted native click to focus input / contenteditable (works in Gmail, React, Slate, ProseMirror)
        nativeClickAt(cx, cy);
        await new Promise(resolve => setTimeout(resolve, 70));
        if (!current()) throw new Error('Browser page changed before typing.');
        // Clear existing text natively via Ctrl+A + Backspace, then insertText with isTrusted native events
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
        await new Promise(resolve => setTimeout(resolve, 40));
        if (!current()) throw new Error('Browser page changed before typing.');
        if (str) await contents.insertText(str);
        if (submit) {
          await new Promise(resolve => setTimeout(resolve, 50));
          if (!current()) throw new Error('Browser page changed before submitting.');
          contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
          contents.sendInputEvent({ type: 'char', keyCode: '\r' });
          contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
        }
      }
      if (!readResult) return;
      await waitForSettle(submit ? 220 : 100, submit ? 950 : 350);
      return runSnapshot();
    },
    async agentScroll({ direction = 'down', amount = 480 }, { current = () => true, readResult = true, dot = false } = {}) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const delta = Math.max(40, Math.min(4000, Math.round(Number(amount) || 480)));
      if (!isBackground) {
        const label = dot
          ? 'Dot · Scrolling'
          : (direction === 'up' ? 'Scrolling up…' : direction === 'top' ? 'Scrolling to top…' : direction === 'bottom' ? 'Scrolling to bottom…' : 'Scrolling…');
        const pos = lastCursor || (dot ? { x: 36, y: 28 } : { x: 180, y: 180 });
        await animateCursor({ x: pos.x, y: pos.y, action: 'move', label, driver: dot ? 'dot' : 'agent' }).catch(() => {});
      }
      if (!current()) throw new Error('Browser page changed before scrolling.');
      await contents.executeJavaScript(`(() => {
        const dir = ${JSON.stringify(direction)};
        if (dir === 'top') window.scrollTo({ top: 0, behavior: 'instant' });
        else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' });
        else window.scrollBy({ top: dir === 'up' ? -${delta} : ${delta}, behavior: 'instant' });
      })()`, true);
      if (!readResult) return;
      await new Promise(resolve => setTimeout(resolve, 160));
      return runSnapshot();
    },
    dispose() {
      if (disposed) return;
      this.hide();
      disposed = true;
      clearTimeout(documentLoadTimer);
      shown = false;
      detachDebugger();
      if (downloadHandler && isolatedSession && typeof isolatedSession.removeListener === 'function') {
        try { isolatedSession.removeListener('will-download', downloadHandler); } catch { /* ignore */ }
        downloadHandler = null;
      }
      for (const popup of [...popups]) {
        popups.delete(popup);
        if (!popup.isDestroyed()) popup.destroy();
      }
      if (attachedToWindow && !window.isDestroyed()) {
        try { window.contentView.removeChildView(view); } catch { /* ignore */ }
      }
      attachedToWindow = false;
      if (!contents.isDestroyed()) contents.close();
      if (bgHostWindow && !bgHostWindow.isDestroyed()) bgHostWindow.destroy();
      if (!persistent) void isolatedSession.clearStorageData().catch(() => {});
    },
  };
}

module.exports = { createBrowserSurface, clearPersistentBrowserData, PERSISTENT_PARTITION, isCredentialedUrl, redactSnapshotUrl };
