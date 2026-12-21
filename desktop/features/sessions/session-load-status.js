'use strict';

// Presentation only. Never abort a writer, clear a draft, or change navigation locks.
(function expose(root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory;
  else root.createSessionLoadStatus = factory;
})(typeof window === 'object' ? window : globalThis, function createSessionLoadStatus(element, {
  timeoutMs = 30000, schedule = setTimeout, cancel = clearTimeout,
} = {}) {
  let current, timer;
  function render(state, text) {
    element.dataset.state = state;
    element.textContent = text;
  }
  function clear() {
    cancel(timer);
    timer = undefined;
    current = undefined;
    render('idle', '');
  }
  async function track(label, operation) {
    cancel(timer);
    const id = current = Symbol('session-load');
    render('loading', label);
    timer = schedule(() => {
      if (current === id) render('timeout', 'Chat loading timed out. Check the connection or reopen the chat.');
    }, timeoutMs);
    try {
      const result = await operation();
      if (current === id) clear();
      return result;
    } catch (error) {
      if (current === id) {
        clear();
        if (error?.name !== 'AbortError') render('error', 'Could not finish loading the chat.');
      }
      throw error;
    }
  }
  return {track, clear};
});
