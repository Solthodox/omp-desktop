'use strict';

const { randomUUID } = require('node:crypto');
const { createBrowserSurface, isCredentialedUrl } = require('./browser-surface.cjs');
const { normalizeBrowserUrl } = require('./browser-url.cjs');

const { toSurfaceBounds } = require('../workspace/surface-bounds.cjs');

const MAX_LIVE = 8;

function createWorkspaceBrowserHost({ window, getPrefs = () => ({ persistSessions: true, screenshots: 'on-request', navigationApproval: 'always-allow' }), confirmNavigation = async () => true, onUrlChanged = () => {}, onPresenceChanged = () => {}, surfaceFactory = createBrowserSurface }) {
  const entries = new Map();
  const bindings = new Map();
  const liveBrowsers = new Set();
  const liveAssistantBrowsers = new Set();
  let visible;
  let visibleAssistant; // { document, workspaceKey, browser }
  let shutdown = false;

  const statusOf = browser => browser && ({
    instance: browser.instance,
    state: browser.state,
    url: browser.url || '',
    title: browser.title || '',
    canGoBack: Boolean(browser.canGoBack),
    canGoForward: Boolean(browser.canGoForward),
    loading: Boolean(browser.loading),
    networkLoading: Boolean(browser.networkLoading),
    error: browser.error || '',
    agentActive: Boolean(browser.agentActive),
    dotActive: Boolean(browser.dotActive),
  });

  function clearDotIndicator(entry, browser, { clearOverlay = true } = {}) {
    if (!browser) return;
    browser.sharedPage = null;
    const wasActive = Boolean(browser.dotActive);
    browser.dotActive = false;
    if (clearOverlay && !browser.agentActive && !browser.disposed) {
      browser.surface?.setAgentDriving(false);
      browser.surface?.clearCursor();
    }
    if (wasActive && entry) { update(entry); onPresenceChanged(entry.key); }
  }

  function getManualBrowserPresence(key, instance) {
    const b = entries.get(key)?.browser;
    if (!instance || !b || b.disposed || b.state !== 'ready' || b.instance !== instance) return null;
    let hostname = '';
    if (b.dotActive) {
      try { hostname = new URL(b.sharedPage?.url || b.url).hostname.slice(0, 253); } catch { /* not loaded */ }
    }
    return { dotPresent: Boolean(b.dotActive), dotBusy: Boolean(b.manualAction),
      agentActive: Boolean(b.agentActive), hostname };
  }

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
    browser.sharedPage = null;
    browser.dotActive = false;
    browser.manualAction = null;
    if (visible?.browser === browser) hide();
    browser.disposed = true;
    liveBrowsers.delete(browser);
    browser.surface?.dispose();
  }

  function hideAssistantView(workspaceKey = null) {
    if (!visibleAssistant) return;
    if (workspaceKey && visibleAssistant.workspaceKey !== workspaceKey) return;
    const { browser } = visibleAssistant;
    visibleAssistant = undefined;
    browser.surface?.hide();
  }

  function disposeAssistantBrowser(browser) {
    if (!browser || browser.disposed) return;
    if (visibleAssistant?.browser === browser) hideAssistantView();
    browser.disposed = true;
    liveAssistantBrowsers.delete(browser);
    browser.surface?.dispose();
  }

  function drop(key) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    for (const [document, binding] of bindings) if (binding.entry === entry) invalidate(document);
    if (entry.browser) disposeBrowser(entry.browser);
    if (entry.assistantBrowser) {
      disposeAssistantBrowser(entry.assistantBrowser);
      entry.assistantBrowser = undefined;
    }
  }

  function migrate(before, after) {
    if (before === after || entries.has(after)) return;
    const entry = entries.get(before);
    if (!entry) return;
    // The writer-identity registry alone calls migrate after journal verification.
    // Rebind settled presentation only when a provisional writer materializes;
    // effects still in flight remain pinned to (and expire with) the old key.
    const browser = entry.browser;
    if (browser && (!before.startsWith('provisional:') || browser.manualFlight || browser.agentActive)) {
      cancelManualBrowserAction(before, browser.instance);
    }
    entries.delete(before);
    entry.key = after;
    entries.set(after, entry);
    return browser && !browser.disposed && browser.state === 'ready' ? { instance: browser.instance } : null;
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
    if (liveBrowsers.size + liveAssistantBrowsers.size >= MAX_LIVE) {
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
      dotActive: false,
      manualAction: null,
      sharedPage: null,
    };
    browser.surface = surfaceFactory({
      window,
      persist: getPrefs().persistSessions !== false,
      onHumanInput: () => {
        if (!browser.manualAction && (browser.dotActive || browser.sharedPage)) clearDotIndicator(entry, browser);
      },
      onState: patch => {
        if (browser.disposed) return;
        if (patch.loading === true && !browser.manualAction && browser.sharedPage) clearDotIndicator(entry, browser);
        const previousUrl = browser.url;
        Object.assign(browser, patch);
        if (browser.url && browser.url !== previousUrl) {
          onUrlChanged(entry.key, browser.url, browser.manualAction ? 'dot' : 'user');
        }
        update(entry);
      },
      onCrash: () => {
        if (browser.disposed) return;
        disposeBrowser(browser);
        browser.state = 'failed';
        browser.loading = browser.networkLoading = false;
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
    cancelManualBrowserAction(binding.entry.key, browser.instance);
    browser.surface.clearCursor();
    notify(binding, { type: 'layout' });
    const result = await browser.surface.navigate(safe);
    return { ...result, browserState: statusOf(browser) };
  }

  function control(document, lease, instance, action) {
    const binding = bound(document, lease);
    const browser = binding?.entry.browser;
    if (!browser || browser.instance !== instance || browser.disposed) return { status: 'unavailable' };
    cancelManualBrowserAction(binding.entry.key, browser.instance);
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
    if (action === 'screenshot' && !screenshot) throw new Error('Could not capture the browser guest.');
    return { ...snapshot, ...(screenshot && { screenshot }) };
  }

  function ensureAssistantBrowser(entry) {
    if (entry.assistantBrowser && !entry.assistantBrowser.disposed && entry.assistantBrowser.state === 'ready') {
      if (entry.assistantBrowser.humanTakenOver) {
        throw new Error('This assistant browser was opened for manual review; remote input is stopped.');
      }
      return entry.assistantBrowser;
    }
    if (entry.assistantBrowser) {
      disposeAssistantBrowser(entry.assistantBrowser);
      entry.assistantBrowser = undefined;
    }
    if (liveBrowsers.size + liveAssistantBrowsers.size >= MAX_LIVE) {
      throw new Error('Browser limit reached (8 live browser views). Close an unused browser view before opening another.');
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
      humanTakenOver: false,
    };
    browser.surface = surfaceFactory({
      window,
      persist: getPrefs().persistSessions !== false,
      background: true,
      onState: patch => {
        if (browser.disposed) return;
        Object.assign(browser, patch);
      },
      onCrash: () => {
        if (browser.disposed) return;
        disposeAssistantBrowser(browser);
        browser.state = 'failed';
        browser.error = 'The assistant browser view crashed.';
      },
    });
    entry.assistantBrowser = browser;
    liveAssistantBrowsers.add(browser);
    return browser;
  }

  function browserOrigin(url) {
    try { return new URL(url).origin; } catch { return ''; }
  }

  async function runManualBrowserAction(workspaceKey, payload, { current, signal }) {
    if (shutdown || !workspaceKey || !current() || signal?.aborted) {
      return { status: 'unavailable', error: 'This chat’s Browser tab is unavailable.' };
    }
    const action = payload.action;
    const destination = action === 'navigate' && !isCredentialedUrl(payload.url) ? normalizeBrowserUrl(payload.url) : '';
    if (action === 'navigate' && !destination) {
      return { status: 'invalid', error: 'Only HTTP(S) URLs without credentials are allowed.' };
    }
    let entry = entries.get(workspaceKey);
    let createdBrowser = false;
    let target = null;
    if (action === 'navigate') {
      if (!entry?.browser || entry.browser.disposed || entry.browser.state !== 'ready') {
        if (liveBrowsers.size + liveAssistantBrowsers.size >= MAX_LIVE) {
          return { status: 'unavailable', error: 'Browser limit reached (8 live browser views). Close an unused browser view before opening another.' };
        }
        if (!entry) {
          entry = { key: workspaceKey };
          entries.set(workspaceKey, entry);
        }
        ensureBrowser(entry);
        createdBrowser = true;
      }
      const browser = entry.browser;
      if (browser.agentActive) return { status: 'busy', error: 'OMP Browser Use is currently using this browser tab.' };
      if (browser.manualAction || browser.manualFlight) return { status: 'busy', error: 'This tab already has a pending request.' };
      if (!createdBrowser && browser.loading) {
        return { status: 'unavailable', error: 'Wait for this chat’s Browser page to finish loading.' };
      }
    } else {
      const browser = entry?.browser;
      const surface = browser?.surface;
      if (!browser || browser.disposed || browser.state !== 'ready' || !surface) {
        return { status: 'unavailable', error: 'No loaded Browser page in this chat. Navigate to a URL first.' };
      }
      if (browser.agentActive) return { status: 'busy', error: 'OMP Browser Use is currently using this browser tab.' };
      if (browser.manualAction || browser.manualFlight) return { status: 'busy', error: 'This tab already has a pending request.' };
      target = surface.manualInspectionTarget();
      if (!target) {
        if (browser.loading) return { status: 'unavailable', error: 'Wait for this chat’s Browser page to finish loading.' };
        return { status: 'unavailable', error: 'No loaded Browser page in this chat. Navigate to a URL first.' };
      }
    }

    const browser = entry.browser;
    const surface = browser.surface;
    const token = Symbol('dot-manual-action');
    browser.manualAction = token;
    browser.manualFlight = token;
    browser.dotActive = true;
    surface.setDotControlling(true);
    surface.setAgentDriving(true, 'dot');
    update(entry);

    const hasAuthority = () =>
      !shutdown && !signal?.aborted && current() && entries.get(workspaceKey) === entry &&
      entry.browser === browser && !browser.disposed && !browser.agentActive && browser.manualAction === token;

    const stillCurrent = () => {
      if (!hasAuthority()) return false;
      const live = surface.manualInspectionTarget();
      return Boolean(live && target && live.revision === target.revision && live.url === target.url);
    };

    let navigating = false;
    let succeeded = false;
    let onAbort;
    const abortRace = signal ? new Promise((_, reject) => {
      onAbort = () => {
        if (navigating && browser.manualAction === token && !browser.disposed) {
          try { surface.stop(); } catch { /* ignore */ }
        }
        reject(new Error('Browser action cancelled or timed out.'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }) : null;

    const execute = async () => {
      const options = { dot: true, current: stillCurrent, readResult: false };
      switch (action) {
        case 'snapshot': {
          const origin = browserOrigin(target.url);
          const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
          await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Reading', driver: 'dot' }).catch(() => {});
          if (!stillCurrent()) return { status: 'stale', error: 'The page changed before it could be shared.' };
          const page = await surface.inspectManualPage();
          if (!stillCurrent()) return { status: 'stale', error: 'The page changed before it could be shared.' };
          succeeded = true;
          return { status: 'ready', source: 'manual', origin, ...page };
        }
        case 'navigate': {
          if (browser.url) {
            const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
            await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Navigating', driver: 'dot' }).catch(() => {});
            if (!hasAuthority()) return { status: 'stale', error: 'The tab or chat changed before navigation.' };
          }
          navigating = true;
          const nav = await surface.navigate(destination, { dot: true });
          navigating = false;
          if (!hasAuthority()) return { status: 'stale', error: 'The tab or chat changed during navigation.' };
          if (nav?.status !== 'ready') {
            return { status: 'unavailable', error: nav?.message || 'Navigation failed.' };
          }
          const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
          await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Navigating', driver: 'dot' }).catch(() => {});
          succeeded = true;
          return {
            status: 'accepted',
            source: 'manual',
            createdBrowser,
            browserInstance: browser.instance,
          };
        }
        case 'click':
          await surface.agentClick(payload, options);
          break;
        case 'type':
          await surface.agentType(payload, options);
          break;
        case 'press':
          await surface.agentPress(payload, options);
          break;
        case 'scroll':
          await surface.agentScroll(payload, options);
          break;
        case 'back': {
          const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
          await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Navigating', driver: 'dot' }).catch(() => {});
          if (!stillCurrent()) return { status: 'stale', error: 'The page changed before navigating back.' };
          surface.back();
          break;
        }
        case 'forward': {
          const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
          await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Navigating', driver: 'dot' }).catch(() => {});
          if (!stillCurrent()) return { status: 'stale', error: 'The page changed before navigating forward.' };
          surface.forward();
          break;
        }
        case 'reload': {
          const pos = surface.getLastCursor?.() || { x: 36, y: 28 };
          await surface.animateCursor({ x: pos.x, y: pos.y, action: 'move', label: 'Dot · Navigating', driver: 'dot' }).catch(() => {});
          if (!stillCurrent()) return { status: 'stale', error: 'The page changed before reloading.' };
          surface.reload();
          break;
        }
        default:
          return { status: 'invalid', error: 'This action is not supported on the manual Browser tab.' };
      }
      if (!hasAuthority()) return { status: 'stale', error: 'The tab or chat changed before the action finished.' };
      succeeded = true;
      return { status: 'accepted', source: 'manual' };
    };

    try {
      // Revocation ends authority immediately; keep the single-flight guard
      // until old CDP cleanup has finished, so it cannot detach a new driver.
      const running = execute().finally(() => {
        if (browser.manualFlight === token) {
          browser.manualFlight = null;
          surface.setDotControlling(false);
        }
      });
      const result = abortRace ? await Promise.race([running, abortRace]) : await running;
      return succeeded ? { ...result, browserInstance: browser.instance } : result;
    } catch {
      return {
        status: signal?.aborted ? 'stale' : 'unavailable',
        error: signal?.aborted ? 'Browser action was cancelled or timed out.' : 'Could not finish the action on the existing Browser tab.',
      };
    } finally {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      // An old completion must not clear a newer owner's cursor or input guards.
      if (browser.manualAction === token) {
        browser.manualAction = null;
        if (succeeded && !shutdown && !browser.disposed && entries.get(workspaceKey) === entry &&
            entry.browser === browser && !browser.agentActive && current() && !signal?.aborted) {
          // Presentation only: no input lock, debugger, or permission is held while Dot thinks.
          browser.sharedPage = surface.manualInspectionTarget();
          surface.setDotIdleLabel?.();
          update(entry);
          onPresenceChanged(entry.key);
        } else {
          clearDotIndicator(entry, browser);
        }
      }
    }
  }

  function runAssistantBrowserAction(workspaceKey, payload, { readOnly = false, onNavigationAsk = null, current = () => true } = {}) {
    if (shutdown || !workspaceKey) return Promise.reject(new Error('No active workspace for assistant browser control.'));
    let entry = entries.get(workspaceKey);
    if (!entry) {
      entry = { key: workspaceKey };
      entries.set(workspaceKey, entry);
    }
    const prev = entry.assistantQueue || Promise.resolve();
    const run = prev.catch(() => {}).then(async () => {
      if (shutdown || !current()) throw new Error('Assistant browser authority ended.');
      const action = payload?.action;
      if (action === 'close') {
        if (entry.assistantBrowser) {
          disposeAssistantBrowser(entry.assistantBrowser);
          entry.assistantBrowser = undefined;
        }
        return { status: 'closed' };
      }
      if (readOnly && !['snapshot', 'screenshot'].includes(action)) {
        throw new Error('Browser access is read-only in this mode. Use snapshot or screenshot.');
      }
      // A fresh offscreen WebContents has never committed a document; executing JS
      // there waits for a load that may never happen. Only navigation may create it.
      if (action !== 'navigate' && (!entry.assistantBrowser?.url || entry.assistantBrowser.disposed || entry.assistantBrowser.state !== 'ready'))
        throw new Error('No page is open in the assistant guest. Navigate first.');
      const browser = ensureAssistantBrowser(entry);
      const prefs = getPrefs();
      browser.agentActive = true;
      try {
        let result;
        if (action === 'navigate') {
          if (isCredentialedUrl(payload.url)) throw new Error('Credentialed URLs are not allowed.');
          const safe = normalizeBrowserUrl(payload.url);
          if (!safe) throw new Error('Only http:// and https:// URLs are allowed.');
          if (prefs.navigationApproval === 'ask') {
            if (typeof onNavigationAsk !== 'function') {
              throw new Error('Browser navigation requires manual approval in Settings → Browser.');
            }
            const allowed = await onNavigationAsk(safe);
            if (!allowed) throw new Error('Navigation was declined by the user.');
          }
          if (!current() || browser.disposed || browser.humanTakenOver) throw new Error('Assistant browser authority ended.');
          const nav = await browser.surface.navigate(safe);
          if (nav?.status !== 'ready') throw new Error(nav?.message || 'Could not load URL.');
          await new Promise(resolve => setTimeout(resolve, 200));
          result = await browser.surface.snapshot();
        } else if (action === 'snapshot' || action === 'screenshot') {
          result = await inspectBrowser(browser.surface, action, prefs);
        } else if (action === 'click') {
          result = await browser.surface.agentClick({ index: payload.index, selector: payload.selector, x: payload.x, y: payload.y });
        } else if (action === 'press') {
          result = await browser.surface.agentPress({ key: payload.key });
        } else if (action === 'type') {
          result = await browser.surface.agentType({ index: payload.index, selector: payload.selector, text: payload.text, submit: Boolean(payload.submit) });
        } else if (action === 'scroll') {
          result = await browser.surface.agentScroll({ direction: payload.direction, amount: payload.amount });
        } else if (action === 'back') {
          browser.surface.back(); await new Promise(r => setTimeout(r, 200)); result = await browser.surface.snapshot();
        } else if (action === 'forward') {
          browser.surface.forward(); await new Promise(r => setTimeout(r, 200)); result = await browser.surface.snapshot();
        } else if (action === 'reload') {
          browser.surface.reload(); await new Promise(r => setTimeout(r, 250)); result = await browser.surface.snapshot();
        } else {
          throw new Error(`Unsupported browser action: ${String(action)}`);
        }
        if (action !== 'screenshot' && prefs.screenshots === 'always') {
          const screenshot = await browser.surface.captureScreenshot();
          if (screenshot && result && typeof result === 'object') result = { ...result, screenshot };
        }
        return result;
      } finally {
        browser.agentActive = false;
      }
    });
    entry.assistantQueue = run;
    return run;
  }

  function closeAssistantBrowser(workspaceKey) {
    const entry = entries.get(workspaceKey);
    if (!entry?.assistantBrowser) return { status: 'closed' };
    disposeAssistantBrowser(entry.assistantBrowser);
    entry.assistantBrowser = undefined;
    return { status: 'closed' };
  }

  function dropAllAssistantBrowsers() {
    hideAssistantView();
    for (const entry of entries.values()) {
      if (entry.browser) {
        cancelManualBrowserAction(entry.key, entry.browser.instance);
      }
      if (entry.assistantBrowser) {
        disposeAssistantBrowser(entry.assistantBrowser);
        entry.assistantBrowser = undefined;
      }
    }
  }

  function cancelManualBrowserAction(workspaceKey, instance) {
    const entry = entries.get(workspaceKey);
    if (!entry?.browser || (instance && entry.browser.instance !== instance)) return;
    // Popup/download guards belong to the in-flight input, not its badge.
    // Do not remove them until the old action's own cleanup settles.
    entry.browser.manualAction = null;
    clearDotIndicator(entry, entry.browser);
  }

  function hasLiveBrowser(workspaceKey, instance = null) {
    const browser = entries.get(workspaceKey)?.browser;
    if (!browser || browser.disposed || browser.state !== 'ready') return false;
    return instance ? browser.instance === instance : true;
  }

  function getAssistantBrowserStatus(workspaceKey) {
    const browser = entries.get(workspaceKey)?.assistantBrowser;
    if (!browser || browser.disposed) return { open: false };
    return {
      open: true,
      state: browser.state,
      url: browser.url,
      title: browser.title,
      humanTakenOver: Boolean(browser.humanTakenOver),
    };
  }

  function layoutAssistantBrowser(document, workspaceKey, bounds) {
    const entry = entries.get(workspaceKey);
    const browser = entry?.assistantBrowser;
    if (!browser || browser.disposed) return { status: 'unavailable' };
    if (bounds === null) {
      hideAssistantView(workspaceKey);
      return { status: 'hidden' };
    }
    if (browser.agentActive) return { status: 'busy' };
    const surfaceBounds = toSurfaceBounds(document, bounds, window.contentView.getBounds());
    if (!surfaceBounds) {
      hideAssistantView(workspaceKey);
      return { status: 'unavailable' };
    }
    if (visibleAssistant && visibleAssistant.browser !== browser) hideAssistantView();
    const lease = visibleAssistant?.document === document && visibleAssistant.browser === browser
      ? visibleAssistant : { document, workspaceKey, browser, pending: Promise.resolve(), inputs: 0 };
    // Stop remote input before exposing any frame or accepting human input.
    browser.humanTakenOver = true;
    visibleAssistant = lease;
    if (!browser.surface.presentForHuman(surfaceBounds, jpeg => {
      if (visibleAssistant === lease && !document.isDestroyed()) {
        document.send('omp:assistant-browser-frame', jpeg);
      }
    })) {
      hideAssistantView(workspaceKey);
      return { status: 'unavailable' };
    }
    return { status: 'shown' };
  }

  function inputAssistantBrowser(document, input, current) {
    const owner = visibleAssistant;
    if (!owner || owner.document !== document || owner.inputs >= 32) return;
    const allowed = () => visibleAssistant === owner && !owner.browser.disposed && current();
    owner.inputs += 1;
    owner.pending = owner.pending.then(() => owner.browser.surface.humanInput(input, allowed))
      .catch(() => {}).finally(() => { owner.inputs -= 1; });
  }

  async function runAgentAction(workspaceKey, payload, readOnly, { assistant = false, current, onNavigationAsk } = {}) {
    if (assistant) {
      const entry = entries.get(workspaceKey);
      const browser = entry?.browser;
      // Only the native delegated reader, never an explicit guest operation. Bind
      // to the exact document that Dot used under the current session grant.
      if (payload?.action === 'snapshot' && !entry?.assistantBrowser && browser?.sharedPage &&
          typeof current === 'function' && current()) {
        const shared = browser.sharedPage;
        const samePage = () => {
          const page = browser.surface.manualInspectionTarget();
          return !shutdown && current() && entries.get(workspaceKey) === entry && entry.browser === browser &&
            !browser.disposed && browser.sharedPage === shared && page?.url === shared.url &&
            page.revision === shared.revision;
        };
        if (browser.manualAction || browser.manualFlight || browser.agentActive) throw new Error('The Browser tab is busy. Retry after the current action.');
        if (!samePage()) throw new Error('The shared Browser page changed. Ask Dot to inspect it again.');
        browser.dotActive = false;
        browser.agentActive = true;
        browser.surface.clearCursor();
        browser.surface.setAgentDriving(true, 'agent');
        update(entry);
        onPresenceChanged(entry.key);
        let timer;
        try {
          const page = await Promise.race([browser.surface.inspectManualPage({ metadata: true }), new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('The shared page did not respond.')), 5000);
            timer.unref?.();
          })]);
          if (!samePage()) throw new Error('The shared Browser page changed before inspection completed.');
          return { ...page, origin: browserOrigin(shared.url), source: 'manual', readOnly: true };
        } finally {
          clearTimeout(timer);
          browser.agentActive = false;
          browser.surface.setAgentDriving(false);
          update(entry);
          onPresenceChanged(entry.key);
        }
      }
      return runAssistantBrowserAction(workspaceKey, payload, { readOnly, current, onNavigationAsk });
    }
    if (shutdown || !workspaceKey) throw new Error('No active workspace for browser control.');
    const action = payload?.action;
    if (readOnly) {
      const tab = visible;
      if (tab?.binding.entry.key !== workspaceKey || !tab.binding.current() || !tab.binding.canShow())
        throw new Error('Open the Browser tab in this chat before inspecting it.');
      if (tab.browser.manualAction || tab.browser.manualFlight || tab.browser.agentActive) throw new Error('The Browser tab is busy.');
      clearDotIndicator(tab.binding.entry, tab.browser);
      return inspectBrowser(tab.browser.surface, action, getPrefs());
    }
    let entry = entries.get(workspaceKey);
    if (!entry) {
      entry = { key: workspaceKey };
      entries.set(workspaceKey, entry);
    }
    const browser = ensureBrowser(entry);
    if (browser.manualAction || browser.manualFlight || browser.agentActive) throw new Error('The Browser tab is busy with an active action.');
    clearDotIndicator(entry, browser);
    for (const binding of bindings.values()) {
      if (binding.entry === entry) notify(binding, { type: 'agent-open', browserState: statusOf(browser) });
    }
    browser.agentActive = true;
    browser.surface.setAgentDriving(true, 'agent');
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
    runAssistantBrowserAction,
    runManualBrowserAction,
    cancelManualBrowserAction,
    hasLiveBrowser,
    getManualBrowserPresence,
    closeAssistantBrowser,
    dropAllAssistantBrowsers,
    getAssistantBrowserStatus,
    layoutAssistantBrowser,
    inputAssistantBrowser,
    hideAssistantView,
    currentUrl(document, lease, instance) {
      const binding = bound(document, lease);
      const browser = binding?.entry.browser;
      if (!browser || browser.instance !== instance || browser.disposed) return null;
      return normalizeBrowserUrl(browser.url);
    },
    suspend(document) {
      const binding = bindings.get(document);
      if (binding) hide(binding);
      if (visibleAssistant?.document === document) hideAssistantView();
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
