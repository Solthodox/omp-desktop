'use strict';

const { randomUUID } = require('node:crypto');
const { WebContentsView, session } = require('electron');
const { normalizeBrowserUrl, isAllowedProtocol } = require('./browser-url.cjs');
const { registerSessionPermissions } = require('./session-permissions.cjs');

const MAX_BOUNDS = 100_000;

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
      '@keyframes omp-ripple { 0% { transform: scale(0.35); opacity: 0.95; } 100% { transform: scale(2.1); opacity: 0; } }',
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
  window.__ompDesktopCursor = (x, y, action, label, busy) => {
    window.__ompDesktopAgentBusy = Boolean(busy);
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
    if (label) {
      window.__ompDesktopCursorTimer = setTimeout(() => pill.classList.add('faded'), 1800);
    }
    return { x: cx, y: cy };
  };
  return true;
})();`;

const SNAPSHOT_SCRIPT = `(() => {
  const refs = new Map();
  window.__ompAgentRefs = refs;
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
      refs.set(idx, { el: node, offsetX, offsetY });
      const label = nameOf(node, doc);
      const attrs = [];
      if (node.disabled || node.getAttribute('aria-disabled') === 'true') attrs.push('disabled');
      if (node.checked || node.getAttribute('aria-checked') === 'true') attrs.push('checked');
      if (node.getAttribute('aria-expanded') === 'true') attrs.push('expanded');
      if (node.getAttribute('aria-selected') === 'true') attrs.push('selected');
      if (doc.activeElement === node) attrs.push('focused');
      if ((role === 'textbox' || role === 'searchbox' || role === 'combobox') && typeof node.value === 'string' && node.value) {
        attrs.push('value="' + clean(node.value, 60) + '"');
      }
      if (role === 'link' && node.getAttribute('href')) {
        attrs.push('href="' + clean(node.getAttribute('href'), 100) + '"');
      }
      const tagLabel = role || node.tagName.toLowerCase();
      const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
      pushLine(depth, '- ' + tagLabel + (label ? ' "' + label + '"' : '') + attrStr + ' [ref=' + idx + '] (' + cx + ',' + cy + ')');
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
})();`;

const PERSISTENT_PARTITION = 'persist:omp-browser';
const MAX_URL_LENGTH = 8192;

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

function createBrowserSurface({ window, persist = true, onState = () => {}, onCrash = () => {} }) {
  if (!window) throw new TypeError('window is required');
  const persistent = persist !== false;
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
    },
  });
  const contents = view.webContents;
  let disposed = false;
  let shown = false;
  let lastCursor = null;
  let agentDriving = false;
  const popups = new Set();
  let state = { url: '', title: '', canGoBack: false, canGoForward: false, loading: false, error: '' };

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
      loading: contents.isLoading(),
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
  contents.on('did-start-loading', () => emit({ loading: true, error: '' }));
  contents.on('did-stop-loading', () => emit({ loading: false }));
  contents.on('did-finish-load', () => {
    if (lastCursor && agentDriving && !disposed && !contents.isDestroyed()) {
      void animateCursor({ x: lastCursor.x, y: lastCursor.y, action: 'move', label: '' }).catch(() => {});
    }
  });
  contents.on('did-navigate', (_event, url) => emit({ url: /^https?:\/\//i.test(url) ? url : state.url, error: '' }));
  contents.on('did-navigate-in-page', (_event, url) => emit({ url: /^https?:\/\//i.test(url) ? url : state.url }));
  contents.on('page-title-updated', (_event, title) => emit({ title: String(title || '').slice(0, 200) }));
  contents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return; // -3 is ERR_ABORTED
    emit({ loading: false, error: `Could not load ${validatedURL || 'page'} (${errorDescription || errorCode}).` });
  });
  contents.on('render-process-gone', (_event, details) => {
    onCrash(details || { reason: 'render-process-gone' });
  });

  view.setVisible(false);
  window.contentView.addChildView(view);

  function validateBounds(bounds) {
    const { width, height } = window.contentView.getBounds();
    if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]) && Number.isInteger(bounds[key]))) return false;
    const { x, y, width: w, height: h } = bounds;
    return w > 0 && h > 0 && w <= MAX_BOUNDS && h <= MAX_BOUNDS && x >= 0 && y >= 0 && x + w <= width && y + h <= height;
  }

  async function animateCursor({ x, y, action = 'move', label = '' }) {
    if (disposed || contents.isDestroyed()) return null;
    await contents.executeJavaScript(CURSOR_OVERLAY_SCRIPT, true);
    const pos = await contents.executeJavaScript(
      `window.__ompDesktopCursor(${JSON.stringify(x)}, ${JSON.stringify(y)}, ${JSON.stringify(action)}, ${JSON.stringify(label)}, ${JSON.stringify(agentDriving)})`,
      true,
    );
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) lastCursor = pos;
    return pos;
  }

  function clearCursor() {
    lastCursor = null;
    agentDriving = false;
    if (!disposed && !contents.isDestroyed()) {
      void contents.executeJavaScript('window.__ompDesktopAgentBusy = false; window.__ompDesktopCursorHide?.();', true).catch(() => {});
    }
  }

  function setAgentDriving(active) {
    agentDriving = Boolean(active);
    if (!disposed && !contents.isDestroyed()) {
      void contents.executeJavaScript(`window.__ompDesktopAgentBusy = ${JSON.stringify(agentDriving)};`, true).catch(() => {});
    }
  }

  async function locateTarget({ index, selector }) {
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
      const rect = el.getBoundingClientRect();
      return {
        x: Math.round(offsetX + rect.left + rect.width / 2),
        y: Math.round(offsetY + rect.top + rect.height / 2),
        tag: el.tagName.toLowerCase(),
      };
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
    show(bounds, options = {}) {
      if (disposed || !validateBounds(bounds)) return false;
      const firstReveal = !shown;
      view.setBounds(bounds);
      if (firstReveal) {
        window.contentView.addChildView(view);
        view.setVisible(true);
      }
      shown = true;
      if (options.focus === true) contents.focus();
      return true;
    },
    hide() {
      if (disposed) return;
      shown = false;
      view.setVisible(false);
    },
    async navigate(rawUrl) {
      if (disposed || contents.isDestroyed()) return { status: 'unavailable', message: 'Browser view is closed.' };
      const safe = normalizeBrowserUrl(rawUrl);
      if (!safe) {
        emit({ error: 'Enter a valid http:// or https:// URL.' });
        return { status: 'invalid', message: 'Enter a valid http:// or https:// URL.' };
      }
      emit({ url: safe, loading: true, error: '' });
      try {
        await contents.loadURL(safe);
        return { status: 'ready', state: this.getState() };
      } catch (error) {
        if (error?.code === 'ERR_ABORTED') return { status: 'ready', state: this.getState() };
        return { status: 'error', message: `Could not load ${safe}.`, state: this.getState() };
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
      if (!disposed && !contents.isDestroyed()) contents.stop();
    },
    animateCursor,
    clearCursor,
    setAgentDriving,
    async captureScreenshot() {
      if (disposed || contents.isDestroyed()) return null;
      try {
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
      const pos = lastCursor || { x: 36, y: 28 };
      await animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Reading page…' }).catch(() => {});
      return contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    },
    async agentClick({ index, selector, x, y }) {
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
      await animateCursor({ x: cx, y: cy, action: 'click', label: 'Clicking…' });
      await new Promise(resolve => setTimeout(resolve, 220));
      nativeClickAt(cx, cy);
      await waitForSettle(160, 800);
      return contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    },
    async agentPress({ key }) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const raw = typeof key === 'string' && key.trim() ? key.trim().slice(0, 32) : '';
      if (!raw) throw new Error('A key name (e.g. ArrowRight, Enter, Escape) is required.');
      const keyCode = mapKeyCode(raw);
      const pos = lastCursor || { x: 80, y: 80 };
      await animateCursor({ x: pos.x, y: pos.y, action: 'move', label: `Pressing ${raw}…` });
      contents.focus();
      contents.sendInputEvent({ type: 'keyDown', keyCode });
      if (keyCode === 'Return') contents.sendInputEvent({ type: 'char', keyCode: '\r' });
      contents.sendInputEvent({ type: 'keyUp', keyCode });
      await waitForSettle(160, 700);
      return contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    },
    async agentType({ index, selector, text, submit = false }) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const target = await locateTarget({ index, selector });
      if (!target) throw new Error('Target input was not found on the page.');
      const cx = Math.max(1, Math.round(target.x));
      const cy = Math.max(1, Math.round(target.y));
      await animateCursor({ x: cx, y: cy, action: 'click', label: 'Typing…' });
      await new Promise(resolve => setTimeout(resolve, 200));
      // Trusted native click to focus input / contenteditable (works in Gmail, React, Slate, ProseMirror)
      nativeClickAt(cx, cy);
      await new Promise(resolve => setTimeout(resolve, 70));
      // Clear existing text natively via Ctrl+A + Backspace, then insertText with isTrusted native events
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: ['control'] });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: ['control'] });
      contents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
      contents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
      await new Promise(resolve => setTimeout(resolve, 40));
      const str = String(text ?? '');
      if (str) await contents.insertText(str);
      if (submit) {
        await new Promise(resolve => setTimeout(resolve, 50));
        contents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
        contents.sendInputEvent({ type: 'char', keyCode: '\r' });
        contents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      }
      await waitForSettle(submit ? 220 : 100, submit ? 950 : 350);
      return contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    },
    async agentScroll({ direction = 'down', amount = 480 }) {
      if (disposed || contents.isDestroyed()) throw new Error('Browser view is closed.');
      const delta = Math.max(40, Math.min(4000, Math.round(Number(amount) || 480)));
      const label = direction === 'up' ? 'Scrolling up…' : direction === 'top' ? 'Scrolling to top…' : direction === 'bottom' ? 'Scrolling to bottom…' : 'Scrolling…';
      const pos = lastCursor || { x: 180, y: 180 };
      await animateCursor({ x: pos.x, y: pos.y, action: 'move', label });
      await contents.executeJavaScript(`(() => {
        const dir = ${JSON.stringify(direction)};
        if (dir === 'top') window.scrollTo({ top: 0, behavior: 'smooth' });
        else if (dir === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
        else window.scrollBy({ top: dir === 'up' ? -${delta} : ${delta}, behavior: 'smooth' });
      })()`, true);
      await new Promise(resolve => setTimeout(resolve, 260));
      return contents.executeJavaScript(SNAPSHOT_SCRIPT, true);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      shown = false;
      for (const popup of [...popups]) {
        popups.delete(popup);
        if (!popup.isDestroyed()) popup.destroy();
      }
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      if (!contents.isDestroyed()) contents.close();
      if (!persistent) void isolatedSession.clearStorageData().catch(() => {});
    },
  };
}

module.exports = { createBrowserSurface, clearPersistentBrowserData, PERSISTENT_PARTITION };
