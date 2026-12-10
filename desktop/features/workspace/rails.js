window.createWorkspaceRails = function () {
  const layout = document.querySelector('.workspace-layout');
  const compact = matchMedia('(max-width: 960px)');
  const left = document.getElementById('toggle-sessions'), right = document.getElementById('toggle-workspace');
  const desktop = new Map([[left, true], [right, true]]);
  const sessionsMin = 196, workspaceMin = 224, chatMin = 360;

  // Preserve the preferred widths while a neighbor is closed or the window
  // shrinks. Only the effective widths consume space in the grid.
  function sizer(side, toggle, neighbor, property, min, cap, share, initial, direction) {
    const divider = document.getElementById(`resize-${side}`);
    let preferred, width, max, drag;
    divider.setAttribute('aria-valuemin', min);
    function update(available) {
      const browserWide = side === 'workspace' && !document.getElementById('browser-panel')?.hidden;
      const effectiveCap = browserWide ? Math.round(cap * 1.4) : cap;
      const effectiveShare = browserWide ? Math.min(.88, share * 1.4) : share;
      const effectiveChatMin = browserWide ? 240 : chatMin;
      max = Math.min(effectiveCap, neighbor.ariaExpanded === 'true'
        ? min + Math.floor((available - effectiveChatMin - sessionsMin - workspaceMin) * effectiveShare)
        : available - effectiveChatMin);
      max = Math.max(min, max);
      width = Math.min(max, Math.max(min, preferred ?? Math.round(available * initial)));
      layout.style.setProperty(property, `${toggle.ariaExpanded === 'true' ? width : 0}px`);
      if (side === 'workspace') layout.style.setProperty('--closed-inspector-width', `${toggle.ariaExpanded === 'true' ? 0 : width}px`);
      divider.setAttribute('aria-valuemax', max);
      divider.setAttribute('aria-valuenow', width);
      divider.setAttribute('aria-valuetext', `${width} pixels`);
    }
    function resize(next) {
      preferred = Math.min(max, Math.max(min, Math.round(next)));
      update(layout.clientWidth);
    }
    divider.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0 || drag) return;
      drag = { id: event.pointerId, x: event.clientX, width };
      divider.setPointerCapture(event.pointerId);
      divider.dataset.dragging = '';
    });
    divider.addEventListener('pointermove', event => {
      if (drag?.id === event.pointerId) resize(drag.width + direction * (event.clientX - drag.x));
    });
    divider.addEventListener('lostpointercapture', () => {
      drag = undefined;
      delete divider.dataset.dragging;
    });
    divider.addEventListener('keydown', event => {
      switch (event.key) {
        case 'ArrowLeft': resize(width - direction * 16); break;
        case 'ArrowRight': resize(width + direction * 16); break;
        case 'Home': resize(min); break;
        case 'End': resize(max); break;
        default: return;
      }
      event.preventDefault();
    });
    return update;
  }
  const sizeLeft = sizer('sessions', left, right, '--sessions-width', sessionsMin, 420, .38, .185, 1);
  const sizeRight = sizer('workspace', right, left, '--inspector-width', workspaceMin, 728, .62, .22, -1);
  function size() {
    if (compact.matches) return;
    const available = layout.clientWidth;
    sizeLeft(available);
    sizeRight(available);
  }
  function sync() {
    for (const [toggle, open] of desktop) toggle.ariaExpanded = String(!compact.matches && open);
    size();
  }
  for (const toggle of desktop.keys()) toggle.addEventListener('click', () => {
    const open = toggle.ariaExpanded !== 'true';
    if (compact.matches) (toggle === left ? right : left).ariaExpanded = 'false';
    else desktop.set(toggle, open);
    toggle.ariaExpanded = String(open);
    size();
  });
  compact.addEventListener('change', sync);
  new ResizeObserver(size).observe(layout);
  const browserPanelEl = document.getElementById('browser-panel');
  if (browserPanelEl) new MutationObserver(size).observe(browserPanelEl, { attributes: true, attributeFilter: ['hidden'] });
  sync();
  return { closeSessions(focus) {
    if (!compact.matches || left.ariaExpanded !== 'true') return;
    left.ariaExpanded = 'false';
    if (left.getClientRects().length) focus.focus();
  } };
};
