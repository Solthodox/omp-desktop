'use strict';

window.createWorkspaceBrowserPanel = function createWorkspaceBrowserPanel(api, { onAgentOpen = () => {}, onBrowserAvailable = () => {}, onSkillInstalled = () => {} } = {}) {
  const panel = document.getElementById('browser-panel');
  const slot = document.getElementById('workspace-browser-slot');
  const rail = panel.closest('aside');
  const backBtn = document.getElementById('workspace-browser-back');
  const forwardBtn = document.getElementById('workspace-browser-forward');
  const reloadBtn = document.getElementById('workspace-browser-reload');
  const form = document.getElementById('workspace-browser-form');
  const urlInput = document.getElementById('workspace-browser-url');
  const externalBtn = document.getElementById('workspace-browser-external');
  const agentBadge = document.getElementById('workspace-browser-agent-badge');
  const progress = document.getElementById('workspace-browser-progress');
  const status = document.getElementById('workspace-browser-status');
  const empty = document.getElementById('workspace-browser-empty');
  const skillBanner = document.getElementById('workspace-browser-skill-banner');
  const installSkillBtn = document.getElementById('workspace-browser-install-skill');
  const dismissBannerBtn = document.getElementById('workspace-browser-dismiss-banner');
  const overlays = '[popover]:popover-open, #activity-popover:not([hidden]), [role="menu"], [role="listbox"]';
  const layoutRoot = document.querySelector('.workspace-layout');

  let lease;
  let browser;
  let active = false;
  let frame;
  let sent;
  let pendingUrl;
  let bannerDismissed = false;
  let checkingSkill = false;

  async function refreshSkillBanner() {
    if (!skillBanner || bannerDismissed || checkingSkill || typeof api.browserSkillStatus !== 'function') return;
    checkingSkill = true;
    try {
      const state = await api.browserSkillStatus();
      const shouldShow = !bannerDismissed && state?.status === 'ready' && !state.enabled && !state.conflict;
      if (skillBanner.hidden === shouldShow) {
        skillBanner.hidden = !shouldShow;
        schedule();
      }
    } catch {
      skillBanner.hidden = true;
    } finally {
      checkingSkill = false;
    }
  }

  installSkillBtn?.addEventListener('click', async () => {
    if (typeof api.setBrowserSkillEnabled !== 'function') return;
    installSkillBtn.disabled = true;
    installSkillBtn.textContent = 'Installing…';
    try {
      const result = await api.setBrowserSkillEnabled(true);
      if (result?.enabled) {
        skillBanner.hidden = true;
        schedule();
        onSkillInstalled();
      }
    } finally {
      installSkillBtn.disabled = false;
      installSkillBtn.textContent = 'Install skill';
    }
  });

  dismissBannerBtn?.addEventListener('click', () => {
    bannerDismissed = true;
    skillBanner.hidden = true;
    schedule();
  });

  function paint() {
    const hasInstance = Boolean(lease && browser?.instance);
    const hasUrl = Boolean(browser?.url);
    backBtn.disabled = !hasInstance || !browser?.canGoBack;
    forwardBtn.disabled = !hasInstance || !browser?.canGoForward;
    reloadBtn.disabled = !hasInstance || !hasUrl;
    const loading = Boolean(browser?.loading || browser?.networkLoading);
    reloadBtn.setAttribute('aria-label', loading ? 'Stop loading' : 'Reload page');
    reloadBtn.title = loading ? 'Stop loading' : 'Reload page';
    reloadBtn.dataset.loading = loading ? 'true' : 'false';
    externalBtn.disabled = !hasInstance || !hasUrl;
    urlInput.disabled = !lease;
    if (document.activeElement !== urlInput && browser?.url !== undefined) {
      urlInput.value = browser.url;
    }
    const dotActive = Boolean(browser?.dotActive);
    const agentActive = !dotActive && Boolean(browser?.agentActive);
    agentBadge.hidden = !dotActive && !agentActive;
    if (dotActive) {
      agentBadge.textContent = 'Dot';
      agentBadge.title = 'Dot is using this browser';
      agentBadge.setAttribute('aria-label', 'Dot is using this browser');
      agentBadge.dataset.driver = 'dot';
      panel.dataset.driver = 'dot';
    } else if (agentActive) {
      agentBadge.textContent = 'Agent';
      agentBadge.title = 'Agent is using this browser';
      agentBadge.setAttribute('aria-label', 'Agent is using this browser');
      agentBadge.dataset.driver = 'agent';
      panel.dataset.driver = 'agent';
    } else {
      agentBadge.textContent = 'Agent';
      agentBadge.removeAttribute('title');
      agentBadge.removeAttribute('aria-label');
      delete agentBadge.dataset.driver;
      delete panel.dataset.driver;
    }
    const browserTab = document.getElementById('tab-browser');
    if (browserTab) {
      if (dotActive) browserTab.dataset.driver = 'dot';
      else delete browserTab.dataset.driver;
    }
    progress.hidden = !browser?.loading;
    empty.hidden = hasUrl || Boolean(browser?.loading);
    status.textContent = browser?.error || '';
    status.hidden = !browser?.error;
  }

  function bounds() {
    if (!active || !browser?.url && !browser?.loading || !slot.checkVisibility() || document.querySelector('dialog[open], .workspace-layout[inert]')) return null;
    const r = slot.getBoundingClientRect();
    const p = rail.getBoundingClientRect();
    const x = Math.ceil(Math.max(0, r.left, p.left));
    const y = Math.ceil(Math.max(0, r.top, p.top));
    const right = Math.floor(Math.min(innerWidth, r.right, p.right));
    const bottom = Math.floor(Math.min(innerHeight, r.bottom, p.bottom));
    if (right - x < 16 || bottom - y < 16) return null;
    for (const overlay of document.querySelectorAll(overlays)) {
      const o = overlay.getBoundingClientRect();
      if (o.width && o.height && o.left < right && o.right > x && o.top < bottom && o.bottom > y && overlay.checkVisibility()) return null;
    }
    return { x, y, width: right - x, height: bottom - y };
  }

  const geometryKey = box => `${browser?.instance || '-'}:${box ? `${box.x}:${box.y}:${box.width}:${box.height}` : '-'}`;

  function layout(box, takeFocus = false) {
    if (!lease || !browser?.instance) return;
    const key = geometryKey(box);
    if (sent === key && !takeFocus) return;
    const request = sent = key;
    const current = lease;
    const forgetRejected = () => { if (lease === current && sent === request) sent = undefined; };
    void api.layoutWorkspaceBrowser(current, browser.instance, box && { ...box, ...(takeFocus && { focus: true }) })
      .then(result => { if (result?.status !== (box ? 'shown' : 'hidden')) forgetRejected(); }, forgetRejected);
  }

  function schedule() {
    if (!active || !browser?.instance) return;
    if (!bounds()) layout(null);
    if (frame === undefined) {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        layout(bounds());
      });
    }
  }

  function geometryChanged() {
    if (active && browser?.instance) {
      const box = bounds();
      if (sent !== geometryKey(box)) layout(box);
    }
    schedule();
  }

  const observer = new ResizeObserver(geometryChanged);
  const intersections = typeof IntersectionObserver === 'function' ? new IntersectionObserver(geometryChanged) : null;
  const mutations = new MutationObserver(schedule);
  let observing = false;

  function attachObservers() {
    if (observing) return;
    observing = true;
    for (const element of [slot, rail, panel, layoutRoot].filter(Boolean)) observer.observe(element);
    if (intersections) {
      // A panel can move without resizing when a neighboring rail changes width.
      intersections.observe(slot);
      intersections.observe(rail);
    }
    window.addEventListener('resize', geometryChanged);
    window.visualViewport?.addEventListener('resize', geometryChanged);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('toggle', schedule, true);
    mutations.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'style', 'inert', 'aria-expanded', 'aria-hidden', 'data-dragging'],
    });
  }

  function detachObservers() {
    if (!observing) return;
    observing = false;
    observer.disconnect();
    intersections?.disconnect();
    mutations.disconnect();
    window.removeEventListener('resize', geometryChanged);
    window.visualViewport?.removeEventListener('resize', geometryChanged);
    window.removeEventListener('scroll', schedule, true);
    document.removeEventListener('toggle', schedule, true);
  }

  api.onWorkspaceBrowser(event => {
    if (event.lease !== lease) return;
    if (event.type === 'layout') {
      sent = undefined;
      schedule();
    }
    if (event.type === 'agent-open') {
      if (event.browserState) {
        if (browser?.instance !== event.browserState.instance) sent = undefined;
        browser = event.browserState;
        paint();
      }
      onAgentOpen();
      schedule();
      return;
    }
    if (event.type === 'state') {
      const next = event.browserState;
      if (browser?.instance !== next?.instance) sent = undefined;
      browser = next;
      if (next?.instance && (next.url || next.loading)) onBrowserAvailable();
      paint();
      schedule();
    }
  });

  async function navigate(rawUrl) {
    if (!lease) {
      pendingUrl = rawUrl;
      return { status: 'pending' };
    }
    const current = lease;
    const result = await api.navigateWorkspaceBrowser(current, rawUrl).catch(() => ({ status: 'error', message: 'Could not open this URL.' }));
    if (lease !== current) return result;
    if (result.browserState) {
      if (browser?.instance !== result.browserState.instance) sent = undefined;
      browser = result.browserState;
    }
    if (result.status === 'invalid' || result.status === 'error') {
      browser = { ...(browser || {}), error: result.message || 'Could not load URL.' };
    }
    paint();
    schedule();
    return result;
  }

  async function ensureOpen() {
    if (!lease) return;
    if (browser?.instance && browser.state === 'ready') {
      schedule();
      return;
    }
    const current = lease;
    const result = await api.openWorkspaceBrowser(current).catch(() => undefined);
    if (lease !== current || !result?.instance) return;
    browser = result;
    sent = undefined;
    paint();
    schedule();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const target = urlInput.value.trim();
    if (!target) return;
    urlInput.blur();
    void navigate(target);
  });

  backBtn.addEventListener('click', () => {
    if (lease && browser?.instance) void api.controlWorkspaceBrowser(lease, browser.instance, 'back');
  });
  forwardBtn.addEventListener('click', () => {
    if (lease && browser?.instance) void api.controlWorkspaceBrowser(lease, browser.instance, 'forward');
  });
  reloadBtn.addEventListener('click', () => {
    if (lease && browser?.instance) void api.controlWorkspaceBrowser(lease, browser.instance, (browser.loading || browser.networkLoading) ? 'stop' : 'reload');
  });
  externalBtn.addEventListener('click', () => {
    if (lease && browser?.instance) void api.controlWorkspaceBrowser(lease, browser.instance, 'external');
  });

  paint();

  return {
    bind(nextLease, state) {
      if (lease !== nextLease) {
        layout(null);
        sent = undefined;
      }
      lease = nextLease;
      browser = state;
      paint();
      if (active) schedule();
      if (lease && pendingUrl) {
        const queued = pendingUrl;
        pendingUrl = undefined;
        void navigate(queued);
      }
    },
    show() {
      const wasActive = active;
      active = true;
      if (!wasActive) attachObservers();
      paint();
      void refreshSkillBanner();
      if (browser?.instance && (browser.url || browser.loading)) {
        const box = bounds();
        if (box) layout(box);
      }
      schedule();
    },
    hide() {
      active = false;
      if (frame !== undefined) {
        cancelAnimationFrame(frame);
        frame = undefined;
      }
      detachObservers();
      layout(null);
    },
    activate() {
      void ensureOpen();
      if (!browser?.url) urlInput.focus();
    },
    navigate,
    async close() {
      if (!lease || !browser?.instance) return true;
      const current = lease;
      const result = await api.closeWorkspaceBrowser(current, browser.instance).catch(() => ({}));
      if (lease !== current || result?.status !== 'closed') return false;
      browser = undefined;
      sent = undefined;
      paint();
      return true;
    },
  };
};
