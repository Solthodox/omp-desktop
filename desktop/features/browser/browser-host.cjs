'use strict';

const { randomUUID } = require('node:crypto');
const { createBrowserSurface } = require('./browser-surface.cjs');
const { normalizeBrowserUrl } = require('./browser-url.cjs');

const MAX_LIVE = 8;

// Renderer DOM rectangles use CSS pixels, while WebContentsView bounds are DIP.
// Renderer page zoom (for example Ctrl+/-) makes those units differ, so convert
// layout bounds in the main process before applying them to the native view.
function toSurfaceBounds(document, bounds, contentBounds) {
  if (!bounds || typeof bounds !== 'object' ||
      Object.keys(bounds).some(key => !['x', 'y', 'width', 'height', 'focus'].includes(key)) ||
      (bounds.focus !== undefined && typeof bounds.focus !== 'boolean') ||
      !['x', 'y', 'width', 'height'].every(key => Number.isInteger(bounds[key])) ||
      bounds.x < 0 || bounds.y < 0 || bounds.width <= 0 || bounds.height <= 0) return null;
  const zoom = typeof document.getZoomFactor === 'function' ? document.getZoomFactor() : 1;
  if (!Number.isFinite(zoom) || zoom <= 0) return null;
  const x = Math.max(0, Math.floor(bounds.x * zoom));
  const y = Math.max(0, Math.floor(bounds.y * zoom));
  const right = Math.min(contentBounds.width, Math.ceil((bounds.x + bounds.width) * zoom));
  const bottom = Math.min(contentBounds.height, Math.ceil((bounds.y + bounds.height) * zoom));
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y, ...(bounds.focus === true ? { focus: true } : {}) };
}

function createWorkspaceBrowserHost({ window, getPrefs = () => ({ persistSessions: true, screenshots: 'on-request', navigationApproval: 'always-allow' }), confirmNavigation = async () => true, onUrlChanged = () => {} }) {
  const entries = new Map();
  const bindings = new Map();
  const liveBrowsers = new Set();
  let visible;
  let shutdown = false;

  const statusOf = browser => browser && ({
    instance: browser.instance,
    state: browser.state,
    url: browser.url || '',
    title: browser.title || '',
    canGoBack: Boolean(browser.canGoBack),
    canGoForward: Boolean(browser.canGoForward),
    loading: Boolean(browser.loading),
    error: browser.error || '',
    agentActive: Boolean(browser.agentActive),
  });

  function notify(binding, event) {
    if (binding?.current() && !binding.document.isDestroyed()) {
      binding.document.send('omp:workspace-browser', { lease: binding.lease, ...event });
    }
  }

  function update(entry) {
    for (const binding of bindings.values()) {
      if (binding.entry === entry) notify(binding, { type: 'state', browserState: statusOf(entry.browser) });
    }
  }

  function hide(binding) {
    if (!visible || (binding && visible.binding !== binding)) return;
    const { browser } = visible;
    visible = undefined;
    browser.surface?.hide();
  }

  function invalidate(document) {
    const binding = bindings.get(document);
    if (!binding) return;
    hide(binding);
    bindings.delete(document);
  }

  function disposeBrowser(browser) {
    if (browser.disposed) return;
    if (visible?.browser === browser) hide();
    browser.disposed = true;
    liveBrowsers.delete(browser);
    browser.surface?.dispose();
  }

  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    for (const [document, binding] of bindings) if (binding.entry === entry) invalidate(document);
    if (entry.browser) disposeBrowser(entry.browser);
  }

  function migrate(before, after) {
    if (before === after || entries.has(after)) return;
    const entry = entries.get(before);
    if (!entry) return;
    entries.delete(before);
    entry.key = after;
    entries.set(after, entry);
  }

  function bind(document, workspaceKey, lease, fence, canShow, initialUrl = '') {
    invalidate(document);
    if (shutdown || !fence() || !workspaceKey || !lease) return { status: 'unavailable' };
    let entry = entries.get(workspaceKey);
    if (!entry) {
      entry = { key: workspaceKey };
      entries.set(workspaceKey, entry);
    }
    const binding = { document, entry, lease, current: fence, canShow };
    bindings.set(document, binding);
    if (!entry.browser && initialUrl) {
      const safe = normalizeBrowserUrl(initialUrl);
      if (safe) {
        const browser = ensureBrowser(entry);
        void browser.surface.navigate(safe);
      }
    }
    return { status: 'ready', browserState: statusOf(entry.browser) };
  }

  function bound(document, lease) {
    const binding = bindings.get(document);
    if (!shutdown && binding && binding.lease === lease && binding.current()) return binding;
  }

  function ensureBrowser(entry) {
    if (entry.browser && !entry.browser.disposed && entry.browser.state === 'ready') return entry.browser;
    if (entry.browser) disposeBrowser(entry.browser);
    if (liveBrowsers.size >= MAX_LIVE) {
      const oldest = liveBrowsers.values().next().value;
      if (oldest) {
        for (const candidate of entries.values()) {
          if (candidate.browser === oldest) {
            disposeBrowser(oldest);
            candidate.browser = undefined;
            update(candidate);
            break;
          }
        }
      }
    }
    const browser = {
      instance: randomUUID(),
      state: 'ready',
      url: '',
      title: '',
      canGoBack: false,
      canGoForward: false,
      loading: false,
      error: '',
      agentActive: false,
    };
    browser.surface = createBrowserSurface({
      window,
      persist: getPrefs().persistSessions !== false,
      onState: patch => {
        if (browser.disposed) return;
        const previousUrl = browser.url;
        Object.assign(browser, patch);
        if (browser.url && browser.url !== previousUrl) onUrlChanged(entry.key, browser.url);
        update(entry);
      },
      onCrash: () => {
        if (browser.disposed) return;
        disposeBrowser(browser);
        browser.state = 'failed';
        browser.error = 'The browser view closed. Reload or navigate to reopen it.';
        update(entry);
      },
    });
    entry.browser = browser;
    liveBrowsers.add(browser);
    update(entry);
    return browser;
  }

  function open(document, lease) {
    const binding = bound(document, lease);
    if (!binding) return { status: 'unavailable' };
    const browser = ensureBrowser(binding.entry);
    notify(binding, { type: 'layout' });
    return statusOf(browser);
  }

  async function navigate(document, lease, rawUrl) {
    const binding = bound(document, lease);
    if (!binding) return { status: 'unavailable' };
    const safe = normalizeBrowserUrl(rawUrl);
    if (!safe) return { status: 'invalid', message: 'Enter a valid http:// or https:// URL.' };
    const browser = ensureBrowser(binding.entry);
    browser.surface.clearCursor();
    notify(binding, { type: 'layout' });
    const result = await browser.surface.navigate(safe);
    return { ...result, browserState: statusOf(browser) };
  }

  function control(document, lease, instance, action) {
    const binding = bound(document, lease);
    const browser = binding?.entry.browser;
    if (!browser || browser.instance !== instance || browser.disposed) return { status: 'unavailable' };
    if (action === 'back') { browser.surface.clearCursor(); browser.surface.back(); }
    else if (action === 'forward') { browser.surface.clearCursor(); browser.surface.forward(); }
    else if (action === 'reload') { browser.surface.clearCursor(); browser.surface.reload(); }
    else if (action === 'stop') browser.surface.stop();
    else return { status: 'unavailable' };
    return { status: 'ok', browserState: statusOf(browser) };
  }

  function layout(document, lease, instance, bounds) {
    const binding = bound(document, lease);
    const browser = binding?.entry.browser;
    if (!browser || browser.instance !== instance || browser.disposed) return { status: 'unavailable' };
    if (bounds === null) {
      hide(binding);
      return { status: 'hidden' };
    }
    if (!binding.canShow()) {
      hide(binding);
      return { status: 'unavailable' };
    }
    const surfaceBounds = toSurfaceBounds(binding.document, bounds, window.contentView.getBounds());
    if (!surfaceBounds) {
      hide(binding);
      return { status: 'unavailable' };
    }
    if (visible?.binding !== binding || visible.browser !== browser) hide();
    if (!browser.surface.show(surfaceBounds, { focus: bounds.focus === true })) {
      hide(binding);
      return { status: 'unavailable' };
    }
    visible = { binding, browser };
    return { status: 'shown' };
  }

  function close(document, lease, instance) {
    const binding = bound(document, lease);
    const browser = binding?.entry.browser;
    if (!browser || browser.instance !== instance) return { status: 'unavailable' };
    disposeBrowser(browser);
    binding.entry.browser = undefined;
    return { status: 'closed' };
  }

  async function inspectBrowser(surface, action, prefs) {
    if (action === 'screenshot' && prefs.screenshots === 'off')
      throw new Error('Browser screenshots are disabled in Settings -> Browser.');
    const snapshot = await surface.snapshot();
    if (action !== 'screenshot' && prefs.screenshots !== 'always') return snapshot;
    const screenshot = await surface.captureScreenshot();
    return { ...snapshot, ...(screenshot && { screenshot }) };
  }

  async function runAgentAction(workspaceKey, payload, readOnly) {
    if (shutdown || !workspaceKey) throw new Error('No active workspace for browser control.');
    const action = payload?.action;
    if (readOnly) {
      const tab = visible;
      if (tab?.binding.entry.key !== workspaceKey || !tab.binding.current() || !tab.binding.canShow())
        throw new Error('Open the Browser tab in this chat before inspecting it.');
      return inspectBrowser(tab.browser.surface, action, getPrefs());
    }
    let entry = entries.get(workspaceKey);
    if (!entry) {
      entry = { key: workspaceKey };
      entries.set(workspaceKey, entry);
    }
    const browser = ensureBrowser(entry);
    for (const binding of bindings.values()) {
      if (binding.entry === entry) notify(binding, { type: 'agent-open', browserState: statusOf(browser) });
    }
    browser.agentActive = true;
    browser.surface.setAgentDriving(true);
    update(entry);
    try {
      const prefs = getPrefs();
      let result;
      if (action === 'navigate') {
        const safe = normalizeBrowserUrl(payload.url);
        if (!safe) throw new Error('Only http:// and https:// URLs are allowed.');
        if (prefs.navigationApproval === 'ask') {
          const allowed = await confirmNavigation(safe);
          if (!allowed) throw new Error('Navigation was declined by the user.');
        }
        await browser.surface.navigate(safe);
        await new Promise(resolve => setTimeout(resolve, 250));
        result = await browser.surface.snapshot();
      } else if (action === 'snapshot' || action === 'screenshot') {
        return await inspectBrowser(browser.surface, action, prefs);
      } else if (action === 'click') {
        result = await browser.surface.agentClick({ index: payload.index, selector: payload.selector, x: payload.x, y: payload.y });
      } else if (action === 'press') {
        result = await browser.surface.agentPress({ key: payload.key });
      } else if (action === 'type') {
        result = await browser.surface.agentType({ index: payload.index, selector: payload.selector, text: payload.text, submit: Boolean(payload.submit) });
      } else if (action === 'scroll') {
        result = await browser.surface.agentScroll({ direction: payload.direction, amount: payload.amount });
      } else if (action === 'back') {
        browser.surface.back(); await new Promise(r => setTimeout(r, 250)); result = await browser.surface.snapshot();
      } else if (action === 'forward') {
        browser.surface.forward(); await new Promise(r => setTimeout(r, 250)); result = await browser.surface.snapshot();
      } else if (action === 'reload') {
        browser.surface.reload(); await new Promise(r => setTimeout(r, 350)); result = await browser.surface.snapshot();
      } else {
        throw new Error(`Unsupported browser action: ${String(action)}`);
      }
      if (prefs.screenshots === 'always') {
        const screenshot = await browser.surface.captureScreenshot();
        if (screenshot && result && typeof result === 'object') result = { ...result, screenshot };
      }
      return result;
    } finally {
      browser.agentActive = false;
      browser.surface.setAgentDriving(false);
      update(entry);
    }
  }

  return {
    bind,
    invalidate,
    migrate,
    drop,
    open,
    navigate,
    control,
    layout,
    close,
    runAgentAction,
    currentUrl(document, lease, instance) {
      const binding = bound(document, lease);
      const browser = binding?.entry.browser;
      if (!browser || browser.instance !== instance || browser.disposed) return null;
      return normalizeBrowserUrl(browser.url);
    },
    suspend(document) {
      const binding = bindings.get(document);
      if (binding) hide(binding);
    },
    relayout(document) {
      const binding = bindings.get(document);
      if (!binding) return;
      hide(binding);
      notify(binding, { type: 'layout' });
    },
    shutdown() {
      shutdown = true;
      for (const key of entries.keys()) drop(key);
    },
  };
}

module.exports = { createWorkspaceBrowserHost, toSurfaceBounds };
