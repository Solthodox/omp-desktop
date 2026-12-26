window.createWorkspaceShellPanel = function createWorkspaceShellPanel(api, { refresh, escape }) {
  const slot = document.getElementById('workspace-terminal-slot');
  const panel = slot.parentElement;
  const rail = panel.closest('aside');
  const status = document.getElementById('workspace-terminal-status');
  const restart = document.getElementById('workspace-terminal-restart');
  const overlays = '[popover]:popover-open, #activity-popover:not([hidden]), [role="menu"], [role="listbox"]';
  let lease, terminal, lastInstance, active = false, opening, frame, sent, focusFrom;

  function paint() {
    status.textContent = terminal?.message ?? (lease ? 'Select Terminal to open the shell.' : 'This chat’s terminal workspace is unavailable.');
    restart.hidden = !lease || !['failed', 'exited'].includes(terminal?.state);
  }
  function bounds() {
    if (!active || !slot.checkVisibility() || document.querySelector('dialog[open], .workspace-layout[inert]')) return null;
    const r = slot.getBoundingClientRect(), p = rail.getBoundingClientRect();
    const x = Math.ceil(Math.max(0, r.left, p.left)), y = Math.ceil(Math.max(0, r.top, p.top));
    const right = Math.floor(Math.min(innerWidth, r.right, p.right));
    const bottom = Math.floor(Math.min(innerHeight, r.bottom, p.bottom));
    if (right - x < 16 || bottom - y < 16) return null;
    for (const overlay of document.querySelectorAll(overlays)) {
      const o = overlay.getBoundingClientRect();
      if (o.width && o.height && o.left < right && o.right > x && o.top < bottom && o.bottom > y && overlay.checkVisibility()) return null;
    }
    return { x, y, width: right - x, height: bottom - y };
  }
  const geometryKey = box => `${terminal.instance}:${box ? `${box.x}:${box.y}:${box.width}:${box.height}` : '-'}`;
  function layout(box, takeFocus = false) {
    if (!lease || !terminal?.instance) return;
    const key = geometryKey(box);
    if (sent === key && !takeFocus) return;
    const request = sent = key;
    const current = lease;
    const forgetRejected = () => { if (lease === current && sent === request) sent = undefined; };
    void api.layoutWorkspaceTerminal(current, terminal.instance, box && { ...box, ...(takeFocus && { focus: true }) })
      .then(result => { if (result.status !== (box ? 'shown' : 'hidden')) forgetRejected(); }, forgetRejected);
  }
  function schedule() {
    if (!active || !terminal?.instance) return;
    if (!bounds()) layout(null);
    if (frame === undefined) frame = requestAnimationFrame(() => {
      frame = undefined;
      const box = bounds();
      layout(box, Boolean(box && focusFrom === document.activeElement && terminal?.state === 'running'));
      if (box && terminal?.state === 'running') focusFrom = undefined;
    });
  }
  function geometryChanged() {
    if (active && terminal?.instance) {
      const box = bounds();
      if (sent !== geometryKey(box)) layout(box);
    }
    schedule();
  }
  // A zoom change can change native bounds even if the integer CSS rect compares equal.
  function viewportChanged() { sent = undefined; schedule(); }
  const observer = new ResizeObserver(geometryChanged);
  const mutations = new MutationObserver(schedule);
  let observing = false;

  function attachObservers() {
    if (observing) return;
    observing = true;
    observer.observe(slot);
    observer.observe(rail);
    window.addEventListener('resize', viewportChanged);
    window.visualViewport?.addEventListener('resize', viewportChanged);
    window.addEventListener('scroll', schedule, true);
    document.addEventListener('toggle', schedule, true);
    mutations.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['open', 'hidden', 'class', 'inert', 'aria-expanded', 'data-dragging'],
    });
  }

  function detachObservers() {
    if (!observing) return;
    observing = false;
    observer.disconnect();
    mutations.disconnect();
    window.removeEventListener('resize', viewportChanged);
    window.visualViewport?.removeEventListener('resize', viewportChanged);
    window.removeEventListener('scroll', schedule, true);
    document.removeEventListener('toggle', schedule, true);
  }

  function hide() {
    active = false;
    focusFrom = undefined;
    if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
    detachObservers();
    layout(null);
  }
  api.onWorkspaceTerminal(event => {
    if (event.type === 'bind') return refresh();
    if (event.lease !== lease) return;
    if (event.type === 'escape') { focusFrom = undefined; escape(); }
    if (event.type === 'layout') { sent = undefined; schedule(); }
    if (event.type === 'state' && (!terminal?.instance || event.terminalState.instance === terminal.instance)) {
      terminal = event.terminalState;
      if (terminal?.instance) lastInstance = terminal.instance;
      paint();
      schedule();
    }
  });
  function activate(restarting = false) {
    if (!lease || opening || terminal?.state === 'unavailable') return;
    if (terminal?.state === 'starting') {
      focusFrom = document.activeElement;
      schedule();
      return;
    }
    if (!restarting && ['exited', 'failed'].includes(terminal?.state)) return;
    const current = lease;
    focusFrom = document.activeElement;
    opening = (async () => {
      try {
        const result = await api.openWorkspaceTerminal(current);
        if (lease === current && (result.state !== 'starting' || !terminal?.instance ||
            terminal.instance !== result.instance || terminal.state === 'starting')) {
          if (terminal?.instance !== result.instance) sent = undefined;
          terminal = result;
          if (result?.instance) lastInstance = result.instance;
          paint();
          schedule();
        }
      } catch {
        if (lease === current) {
          terminal = { state: 'failed', message: 'Could not start the workspace shell.' };
          paint();
        }
      } finally {
        if (lease === current) opening = undefined;
      }
    })();
  }
  restart.addEventListener('click', () => activate(true));
  return {
    bind(nextLease, state) {
      if (lease !== nextLease) { layout(null); focusFrom = undefined; opening = undefined; sent = undefined; lastInstance = undefined; }
      lease = nextLease;
      terminal = state;
      if (state?.instance) lastInstance = state.instance;
      paint();
    },
    show() {
      const wasActive = active;
      active = true;
      if (!wasActive) attachObservers();
      if (terminal?.instance && terminal.state === 'running') {
        const box = bounds();
        if (box) {
          layout(box, Boolean(focusFrom === document.activeElement));
          focusFrom = undefined;
        }
      }
      schedule();
    },
    hide,
    activate,
    async close() {
      if (opening) await opening;
      const instance = terminal?.instance || lastInstance;
      if (!lease || !instance) return true;
      const current = lease;
      const result = await api.closeWorkspaceTerminal(current, instance).catch(() => ({}));
      if (lease !== current || result.status !== 'closed') return false;
      terminal = undefined;
      lastInstance = undefined;
      sent = undefined;
      return true;
    },
  };
};
