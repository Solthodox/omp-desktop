'use strict';

// Workspace documents are retained as isolated views in one native window.
// Modal/dialog and preview BrowserWindows are deliberately outside this set.
function createChatWindows(limit = 8) {
  const entries = new Map();
  const closing = new Set();
  const activationWaiters = new Map();
  const viewActivity = new Map();
  const unreadSessions = new Set();
  let active;
  let host;
  let activationRequest = 0;
  let quitting = false;

  function broadcastActivity() {
    const busyIds = [];
    for (const info of viewActivity.values()) {
      if (info.busy && info.sessionId) busyIds.push(info.sessionId);
    }
    const payload = { busyIds, unreadIds: [...unreadSessions] };
    for (const view of entries.keys()) if (!view.webContents.isDestroyed())
      view.webContents.send('omp:chat-activity-state', payload);
  }
  function reportActivity(view, sessionId, busy) {
    if (!entries.has(view)) return;
    const prev = viewActivity.get(view);
    const id = typeof sessionId === 'string' && sessionId ? sessionId : prev?.sessionId || '';
    const wasBusy = Boolean(prev?.busy);
    viewActivity.set(view, { sessionId: id, busy: Boolean(busy) });
    if (wasBusy && !busy && id && view !== active) unreadSessions.add(id);
    if (view === active && id) unreadSessions.delete(id);
    broadcastActivity();
  }
  function markSeen(sessionId) {
    if (typeof sessionId === 'string' && unreadSessions.delete(sessionId)) broadcastActivity();
  }

  function announce() {
    for (const view of entries.keys()) if (!view.webContents.isDestroyed())
      view.webContents.send('omp:retained-workspaces', { available: entries.size > 1 });
    broadcastActivity();
  }
  function settleActivation(view, error) {
    const waiters = activationWaiters.get(view);
    if (!waiters) return;
    activationWaiters.delete(view);
    for (const waiter of waiters) error ? waiter.reject(error) : waiter.resolve();
  }
  function waitForActive(view) {
    if (quitting || !entries.has(view)) return Promise.reject(new Error('This workspace is no longer available.'));
    if (active === view) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let waiters = activationWaiters.get(view);
      if (!waiters) activationWaiters.set(view, waiters = []);
      waiters.push({ resolve, reject });
    });
  }
  function register(view, matches, stop, window, onActivate, onDeactivate, onResize, profileLifecycle) {
    if (!host) host = window;
    if (host !== window) throw new Error('Workspace views must share the foreground window.');
    let readyResolve;
    let ready = new Promise(resolve => { readyResolve = resolve; });
    const finishReady = success => {
      if (!readyResolve) return;
      view.webContents.removeListener('did-finish-load', loaded);
      view.webContents.removeListener('did-fail-load', failed);
      view.webContents.removeListener('destroyed', destroyed);
      const resolve = readyResolve;
      readyResolve = undefined;
      resolve(success);
    };
    const loaded = () => finishReady(true);
    const failed = (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame) finishReady(false);
    };
    const destroyed = () => finishReady(false);
    view.webContents.once('did-finish-load', loaded);
    view.webContents.on('did-fail-load', failed);
    view.webContents.once('destroyed', destroyed);
    let stopped = false;
    const entry = {
      matches, onActivate, onDeactivate, onResize, ready, profileLifecycle,
      stop: () => {
        if (stopped) return;
        stopped = true;
        settleActivation(view, new Error('This workspace is no longer available.'));
        stop();
      },
    };
    entries.set(view, entry);
    view.webContents.on('did-finish-load', announce);
    view.webContents.once('destroyed', () => {
      entries.delete(view);
      viewActivity.delete(view);
      if (active === view) active = undefined;
      if (!entries.size) host = undefined;
      settleActivation(view, new Error('This workspace is no longer available.'));
      announce();
    });
    if (!active) void activate(view);
  }
  async function activate(view) {
    const entry = entries.get(view);
    if (!entry || quitting || leaving || host?.isDestroyed()) return { status: 'unavailable' };
    const request = ++activationRequest;
    if (!await entry.ready) {
      if (entries.has(view)) {
        entry.stop();
        if (!host.isDestroyed()) host.contentView.removeChildView(view);
        if (!view.webContents.isDestroyed()) view.webContents.close();
      }
      return { status: 'unavailable' };
    }
    if (request !== activationRequest || !entries.has(view) || quitting || host?.isDestroyed())
      return { status: 'unavailable' };
    const changed = active !== view;
    if (changed) {
      entries.delete(view);
      entries.set(view, entry);
      const previous = active;
      active = view;
      if (previous) {
        entries.get(previous)?.onDeactivate?.();
        previous.setVisible(false);
        host.contentView.removeChildView(previous);
      }
      if (!host.contentView.children?.includes(view)) host.contentView.addChildView?.(view);
      view.setVisible(true);
    }
    host.show();
    const { width, height } = host.contentView.getBounds();
    view.setBounds({ x: 0, y: 0, width, height });
    host.focus();
    view.webContents.focus();
    if (changed) {
      const info = viewActivity.get(view);
      if (info?.sessionId) unreadSessions.delete(info.sessionId);
      entry.onActivate?.();
    }
    settleActivation(view);
    announce();
    return { status: 'activated' };
  }
  function back(from) {
    if (!entries.has(from) || active !== from || quitting || leaving) return { status: 'unavailable' };
    const previous = [...entries.keys()].findLast(view => view !== from);
    return previous ? activate(previous) : { status: 'unavailable' };
  }
  function route(from, target, retain, create) {
    if (!entries.has(from) || active !== from || quitting || leaving)
      return { status: 'unavailable', message: 'This workspace is no longer active.' };
    let destination;
    if (target.id) for (const [view, entry] of entries) {
      if (entry.matches(target)) { destination = view; break; }
    }
    if (destination === from) return { status: retain ? 'activated' : 'local' };
    if (!destination && !retain) return { status: 'local' };
    if (!destination) {
      if (entries.size >= limit)
        return { status: 'unavailable', message: 'Close an unused chat workspace before opening another. Your running chats are still connected.' };
      destination = create(target);
    }
    return activate(destination);
  }
  function drain(promise) {
    if (!promise) return;
    closing.add(promise);
    promise.then(() => closing.delete(promise), () => closing.delete(promise));
  }
  // Keep the foreground document (its draft store/UI survives) but retire all
  // writers and retained documents for the profile we are *leaving*. Never
  // accept a renderer-provided profile or signal unrelated terminal OMPs.
  let leaving;
  async function leaveProfile(from) {
    const current = entries.get(from);
    if (quitting || from !== active || !current?.profileLifecycle) return { status: 'unavailable' };
    if (leaving) return { status: 'unavailable', message: 'A profile switch is already in progress.' };
    const key = current.profileLifecycle.key();
    const group = [...entries].filter(([view, e]) => view === from || e.profileLifecycle?.key() === key);
    leaving = true;
    ++activationRequest;
    let timer;
    try {
      const work = group.map(async ([view, e]) => {
        settleActivation(view, new Error('The profile is closing.'));
        await e.profileLifecycle.release();
        if (view !== from && entries.get(view) === e) {
          e.stop();
          if (host && !host.isDestroyed()) host.contentView.removeChildView(view);
          if (!view.webContents.isDestroyed()) view.webContents.close();
        } else viewActivity.delete(view);
      });
      await Promise.race([Promise.all(work), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Close timeout')), 9500);
      })]);
      announce();
      return { status: 'released' };
    } catch {
      return { status: 'unavailable', message: 'Could not finish closing the previous profile. Retry the switch.' };
    } finally { clearTimeout(timer); leaving = false; }
  }
  function closeViews() {
    for (const [view, entry] of entries) {
      entry.stop();
      if (host && !host.isDestroyed()) host.contentView.removeChildView(view);
      if (!view.webContents.isDestroyed()) view.webContents.close();
    }
  }
  function closeAll() {
    for (const view of activationWaiters.keys())
      settleActivation(view, new Error('The workspace window was closed.'));
    closeViews();
    return Promise.allSettled([...closing]);
  }
  function shutdown() {
    quitting = true;
    for (const view of activationWaiters.keys())
      settleActivation(view, new Error('The application is shutting down.'));
    closeViews();
    return Promise.allSettled([...closing]);
  }
  function resize(bounds) {
    for (const [view, entry] of entries) {
      view.setBounds(bounds);
      entry.onResize?.(view === active);
    }
  }
  return {
    register, route, back, leaveProfile, closeAll, shutdown, drain, resize, waitForActive, reportActivity, markSeen,
    get active() { return active; },
    get size() { return entries.size; },
  };
}

module.exports = { createChatWindows };
