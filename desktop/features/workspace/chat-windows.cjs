'use strict';

// Only workspace documents participate. Question, credential and HTML preview
// windows cannot become chat destinations or inherit another window's IPC.
function createChatWindows(limit = 8) {
  const entries = new Map();
  const closing = new Set();
  let quitting = false;
  function announce() {
    for (const window of entries.keys()) if (!window.isDestroyed())
      window.webContents.send('omp:retained-workspaces', { available: entries.size > 1 });
  }
  function register(window, matches, stop) {
    const entry = { matches, stop };
    const touch = () => { entries.delete(window); entries.set(window, entry); };
    touch();
    window.on('focus', touch);
    window.webContents.on('did-finish-load', announce);
    window.once('closed', () => {
      entries.delete(window);
      announce();
      if (quitting || [...entries.keys()].some(other => other.isVisible())) return;
      const previous = [...entries.keys()].at(-1);
      previous?.show();
    });
  }
  function activate(from, destination) {
    destination.setBounds(from.getNormalBounds());
    if (from.isMaximized()) destination.maximize(); else if (destination.isMaximized()) destination.unmaximize();
    destination.show();
    destination.focus();
    from.hide();
    return { status: 'activated' };
  }
  function back(from) {
    if (!entries.has(from) || !from.isVisible() || quitting) return { status: 'unavailable' };
    const previous = [...entries.keys()].findLast(window => window !== from);
    return previous ? activate(from, previous) : { status: 'unavailable' };
  }
  function route(from, target, retain, create) {
    if (!entries.has(from) || !from.isVisible() || quitting) return { status: 'unavailable', message: 'This workspace is no longer active.' };
    let destination;
    if (target.id) for (const [window, entry] of entries) {
      if (entry.matches(target)) { destination = window; break; }
    }
    if (destination === from) return { status: retain ? 'activated' : 'local' };
    if (!destination && !retain) return { status: 'local' };
    if (!destination) {
      if (entries.size >= limit) return { status: 'unavailable', message: 'Close an unused chat window before opening another. Your running chats are still connected.' };
      destination = create(target);
    }
    return activate(from, destination);
  }
  function drain(promise) {
    if (!promise) return;
    closing.add(promise);
    promise.then(() => closing.delete(promise), () => closing.delete(promise));
  }
  function shutdown() {
    quitting = true;
    for (const entry of entries.values()) entry.stop();
    return Promise.allSettled([...closing]);
  }
  return { register, route, back, drain, shutdown, get size() { return entries.size; } };
}

module.exports = { createChatWindows };
