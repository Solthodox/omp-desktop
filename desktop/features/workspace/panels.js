window.createWorkspacePanels = function createWorkspacePanels({ git, files, changes, subagents, terminal, browser, sideChat, audit, llama, autoresearch, createDetail, createVibeWorker, save }) {
  const tabs = document.getElementById('workspace-tablist');
  const add = document.getElementById('workspace-new-tab');
  const chooser = document.getElementById('workspace-chooser');
  const choices = Array.from(chooser.querySelectorAll('[data-workspace-tool]'));
  const rail = tabs.closest('aside');
  const tools = {
    git: { label: 'Git', panel: document.getElementById('git-panel'), view: git },
    changes: { label: 'Changes', panel: document.getElementById('reported-changes-panel'), view: changes },
    files: { label: 'Files', panel: document.getElementById('files-panel'), view: files },
    subagents: { label: 'Subagents', panel: document.getElementById('subagents-panel'), view: subagents },
    terminal: { label: 'Terminal', panel: document.getElementById('terminal-panel'), view: terminal },
    browser: { label: 'Browser', panel: document.getElementById('browser-panel'), view: browser },
    'side-chat': { label: 'Side chat', panel: document.getElementById('side-chat-panel'), view: sideChat },
    autoresearch: { label: 'Autoresearch', panel: document.getElementById('autoresearch-panel'), view: autoresearch },
    audit: { label: 'Audit', panel: document.getElementById('audit-panel'), view: audit },
    llama: { label: 'Llama', panel: document.getElementById('llama-panel'), view: llama },
    new: { label: 'New tab', panel: chooser },
  };
  const id = ({ kind, key }) => (kind === 'child' || kind === 'vibe-worker') ? `${kind}:${key}` : kind;
  const items = [];
  let active, workspaceKey, lease, pending = false, serial = 0, queuedOpen, focusOnBind;

  function isNativeKind(kind) {
    return kind === 'browser' || kind === 'terminal';
  }
  function show() {
    if (pending || !active) return;
    if (active.panel.checkVisibility()) active.view?.show?.();
    else if (isNativeKind(active.descriptor.kind)) active.view?.hide?.();
  }
  const visibility = new ResizeObserver(show);
  visibility.observe(rail);

  function persist() {
    if (lease) save(lease, items.map(item => item.descriptor), id(active.descriptor));
  }
  function scrollTab(item) {
    const a = tabs.getBoundingClientRect(), b = item.group.getBoundingClientRect();
    if (b.left < a.left) tabs.scrollLeft += b.left - a.left;
    else if (b.right > a.right) tabs.scrollLeft += b.right - a.right;
  }
  function paint(focus = false) {
    add.disabled = pending;
    tabs.hidden = pending;
    for (const item of items) {
      const selected = item === active;
      item.tab.setAttribute('aria-selected', String(selected));
      item.tab.tabIndex = selected ? 0 : -1;
      item.panel.hidden = pending || !selected;
    }
    for (const button of choices) {
      button.querySelector('.workspace-choice-open').hidden = !items.some(item => item.descriptor.kind === button.dataset.workspaceTool);
    }
    if (!pending) {
      scrollTab(active);
      if (focus) active.tab.focus({ preventScroll: true });
      show();
    }
  }
  function select(item, focus, explicit = false) {
    if (pending) return;
    if (active !== item) active?.view?.hide?.();
    active = item;
    paint(focus);
    persist();
    if (explicit && item.descriptor.kind === 'terminal') terminal.activate();
    if (explicit && item.descriptor.kind === 'browser') browser?.activate();
  }
  function insert(descriptor, index = items.length) {
    const { kind, label: childLabel } = descriptor;
    const dynamic = kind === 'child' || kind === 'vibe-worker';
    const { label, panel, view } = dynamic ? { label: childLabel, panel: document.createElement('section') } : tools[kind];
    if (dynamic) {
      panel.id = `workspace-${kind}-panel-${++serial}`;
      panel.setAttribute('role', 'tabpanel');
      panel.tabIndex = 0;
      rail.append(panel);
    }
    const group = document.createElement('div');
    group.className = kind === 'vibe-worker' ? 'workspace-tab workspace-tab-vibe-worker' : 'workspace-tab';
    group.setAttribute('role', 'presentation');
    const tab = document.createElement('button');
    tab.type = 'button';
    tab.id = dynamic ? `tab-${kind}-${serial}` : `tab-${kind}`;
    tab.textContent = label;
    tab.title = label;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    panel.setAttribute('aria-labelledby', tab.id);
    group.append(tab);
    const createdView = kind === 'child'
      ? createDetail(descriptor.key, panel)
      : kind === 'vibe-worker'
        ? createVibeWorker?.(descriptor.key, panel)
        : view;
    const item = { descriptor, panel, view: createdView, label, group, tab };
    if (kind !== 'new') {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'workspace-tab-close';
      close.setAttribute('aria-label', `Close ${label}`);
      close.title = `Close ${label}`;
      close.textContent = '×';
      close.addEventListener('click', () => void closeItem(item, true));
      group.append(close);
    }
    tab.addEventListener('click', () => select(item, true, true));
    group.addEventListener('keydown', event => {
      const position = items.indexOf(item);
      let next;
      if (event.key === 'Home') next = items[0];
      else if (event.key === 'End') next = items.at(-1);
      else if (event.key === 'ArrowLeft') next = items[(position + items.length - 1) % items.length];
      else if (event.key === 'ArrowRight') next = items[(position + 1) % items.length];
      else if (event.key === 'Delete') {
        event.preventDefault();
        if (item.descriptor.kind === 'new') return;
        void closeItem(item, true);
        return;
      } else return;
      event.preventDefault();
      select(next, true);
    });
    tabs.insertBefore(group, items[index]?.group ?? null);
    items.splice(index, 0, item);
    return item;
  }
  function remove(index) {
    const [item] = items.splice(index, 1);
    item.view?.hide?.();
    item.panel.hidden = true;
    item.group.remove();
    if (item.descriptor.kind === 'child' || item.descriptor.kind === 'vibe-worker') {
      item.view?.dispose?.();
      item.panel.remove();
    }
  }
  async function closeItem(item, user) {
    if (pending || !items.includes(item)) return;
    if (item.descriptor.kind === 'terminal' && !await terminal.close()) return;
    if (item.descriptor.kind === 'browser' && browser && !await browser.close()) return;
    const index = items.indexOf(item);
    if (pending || index < 0) return;
    const selected = item === active;
    const focus = user && (selected || item.group.contains(document.activeElement));
    remove(index);
    if (selected) active = items[index] ?? items[index - 1] ?? insert({ kind: 'new' });
    paint(focus);
    persist();
  }
  function open(descriptor, { replace = false, explicit = false } = {}) {
    if (pending) return;
    const existing = items.find(item => id(item.descriptor) === id(descriptor));
    const chooserIndex = replace ? items.findIndex(item => item.descriptor.kind === 'new') : -1;
    if (!existing && items.length >= 32 && chooserIndex < 0) return;
    if (chooserIndex >= 0) remove(chooserIndex);
    const item = existing ?? insert(descriptor, chooserIndex < 0 ? items.length : chooserIndex);
    select(item, true, explicit);
  }
  // The lone New tab is the initial launcher, not an extra workspace tab.
  // Once another real tab exists, New is a human's intentional selection.
  function ensureBrowserTab() {
    if (pending) return;
    const existing = items.find(item => item.descriptor.kind === 'browser');
    if (existing) return existing;
    if (items.length === 1 && items[0].descriptor.kind === 'new') {
      remove(0);
      active = insert({ kind: 'browser' });
      paint(false);
      persist();
      return active;
    }
    if (items.length >= 32) return;
    const item = insert({ kind: 'browser' });
    paint(false);
    persist();
    return item;
  }
  add.addEventListener('click', () => open({ kind: 'new' }));
  for (const button of choices) button.addEventListener('click', () =>
    open({ kind: button.dataset.workspaceTool }, { replace: true, explicit: true }));

  active = insert({ kind: 'new' });
  paint();
  return {
    setScope(scope, available) {
      queuedOpen = undefined;
      autoresearch?.setScope(scope, available);
      git.setScope(scope, available);
      changes.setScope(scope, available);
      files.setScope(scope, available);
      subagents.setScope(scope, available);
    },
    suspend() {
      if (!pending && items.some(item => item.group.contains(document.activeElement))) focusOnBind = document.activeElement;
      if (active && isNativeKind(active.descriptor.kind)) active.view?.hide?.();
      pending = true;
      lease = undefined;
      terminal.bind();
      browser?.bind();
      paint();
    },
    bind(state) {
      const previousActive = active;
      pending = false;
      lease = state.lease;
      const different = state.workspaceKey !== workspaceKey || !state.workspaceKey;
      workspaceKey = state.workspaceKey;
      if (different) while (items.length) remove(items.length - 1);
      const restored = state.tabs ? [...state.tabs] : [{ kind: 'new' }];
      let restoredActive = state.active, addedBrowser = false;
      if (state.browserState?.instance && (state.browserState.url || state.browserState.loading) &&
          !restored.some(descriptor => descriptor.kind === 'browser') && restored.length < 32) {
        const placeholder = restored.length === 1 && restored[0].kind === 'new';
        if (placeholder) {
          restored.splice(0, 1, { kind: 'browser' });
          restoredActive = 'browser';
        } else restored.push({ kind: 'browser' });
        addedBrowser = true;
      }
      for (let i = items.length - 1; i >= 0; --i) {
        if (!restored.some(descriptor => id(descriptor) === id(items[i].descriptor))) remove(i);
      }
      for (const [index, descriptor] of restored.entries()) {
        const position = items.findIndex(item => id(item.descriptor) === id(descriptor));
        if (position < 0) insert(descriptor, index);
        else if (position !== index) {
          const [item] = items.splice(position, 1);
          tabs.insertBefore(item.group, items[index]?.group ?? null);
          items.splice(index, 0, item);
        }
      }
      const nextActive = items.find(item => id(item.descriptor) === restoredActive) ?? items[0];
      if (previousActive && previousActive !== nextActive && isNativeKind(previousActive.descriptor.kind)) {
        previousActive.view?.hide?.();
      }
      active = nextActive;
      terminal.bind(lease, state.terminalState ?? (state.status === 'unavailable' ? state : undefined));
      browser?.bind(lease, state.browserState);
      paint(!different && focusOnBind && document.activeElement === document.body);
      focusOnBind = undefined;
      if (addedBrowser) persist();
      const openOnBind = queuedOpen;
      queuedOpen = undefined;
      if (openOnBind) openOnBind();
    },
    openTab(kind) {
      if (!['git', 'changes', 'new', 'autoresearch', 'subagents'].includes(kind)) return;
      const selectTab = () => open({ kind }, { replace: kind !== 'new' && active?.descriptor.kind === 'new' });
      if (pending) queuedOpen = selectTab;
      else selectTab();
    },
    selectFiles() {
      const selectFiles = () => open({ kind: 'files' }, { replace: active?.descriptor.kind === 'new' });
      if (pending) queuedOpen = selectFiles;
      else selectFiles();
    },
    ensureBrowserTab,
    // Assistant dashboard: normal chat reveal honors the current selection.
    // The explicit Browser action selects the existing page without deleting
    // any human-opened New tab or activating/reopening a browser guest.
    revealBrowser({ explicit = false, showRail }) {
      const reveal = () => {
        const item = ensureBrowserTab();
        if (!item) return;
        if (explicit && active !== item) select(item, false);
        if (active === item) showRail();
      };
      if (pending) queuedOpen = reveal;
      else reveal();
    },
    openBrowser(url) {
      const selectBrowser = () => {
        open({ kind: 'browser' }, { replace: active?.descriptor.kind === 'new', explicit: !url });
        if (url) void browser?.navigate(url);
      };
      if (pending) queuedOpen = selectBrowser;
      else selectBrowser();
    },
    openSideChat() {
      const selectSideChat = () => open({ kind: 'side-chat' }, { replace: active?.descriptor.kind === 'new', explicit: true });
      if (pending) queuedOpen = selectSideChat;
      else selectSideChat();
    },
    openAudit() {
      const selectAudit = () => open({ kind: 'audit' }, { replace: active?.descriptor.kind === 'new', explicit: true });
      if (pending) queuedOpen = selectAudit;
      else selectAudit();
    },
    openLlama() {
      const selectLlama = () => open({ kind: 'llama' }, { replace: active?.descriptor.kind === 'new', explicit: true });
      if (pending) queuedOpen = selectLlama;
      else selectLlama();
    },
    setSideChatAvailable(available) {
      const btn = chooser.querySelector('[data-workspace-tool="side-chat"]');
      if (btn) {
        btn.disabled = !available;
        btn.hidden = !available;
      }
      if (!available) {
        const existing = items.find(candidate => candidate.descriptor.kind === 'side-chat');
        if (existing) void closeItem(existing, false);
      }
    },
    openChild({ key, label }) {
      if (typeof key !== 'string' || !key || key.length > 192 || typeof label !== 'string' || !label) return;
      const selectChild = () => open({ kind: 'child', key, label: label.slice(0, 512) }, { replace: active?.descriptor.kind === 'new' });
      if (pending) queuedOpen = selectChild;
      else selectChild();
    },
    removeChild(key) {
      const item = items.find(candidate => candidate.descriptor.kind === 'child' && candidate.descriptor.key === key);
      if (item) void closeItem(item, false);
    },
    openVibeWorker({ id: workerId, cli }) {
      if (typeof workerId !== 'string' || !workerId || workerId.length > 192) return;
      const prefix = cli === 'good' ? '◆ ' : '⚡ ';
      const label = `${prefix}${workerId}`.slice(0, 512);
      const selectWorker = () => open({ kind: 'vibe-worker', key: workerId, label }, { replace: active?.descriptor.kind === 'new', explicit: true });
      if (pending) queuedOpen = selectWorker;
      else selectWorker();
    },
    removeVibeWorker(workerId) {
      const item = items.find(candidate => candidate.descriptor.kind === 'vibe-worker' && candidate.descriptor.key === workerId);
      if (item) void closeItem(item, false);
    },
    focusTerminalTab() {
      if (!pending && active?.descriptor.kind === 'terminal') active.tab.focus({ preventScroll: true });
    },
  };
};
