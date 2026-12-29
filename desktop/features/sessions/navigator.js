window.createSessionNavigator = function ({
  icon, text, onRefresh, onMore, onNavigate, onManage, onRestore, onPin,
  onNewChatInFolder, onContextMenu, onRevealAssistant, onMaterializeRefresh,
}) {
  const refresh = document.getElementById('refresh-sessions');
  const more = document.getElementById('more-sessions');
  const newChat = document.getElementById('new-chat');
  const restore = document.getElementById('restore-session-archive');
  const rows = document.getElementById('sessions');
  const pinnedSection = document.getElementById('pinned-section');
  const pinnedRows = document.getElementById('pinned-sessions');
  const status = document.getElementById('session-list-status');
  const filter = document.getElementById('active-chats-filter');
  const activeStatus = document.getElementById('active-chats-status');
  const filterKey = 'omp-desktop:active-chats-only';
  let activeOnly = false, activeSessions = [], activeHandles = new Set(), activeMetaByHandle = new Map(), catalogReady = false;
  const transientRows = new Map(); // cwd -> Map<key, li>
  const knownUnlistedIds = new Set();
  try { activeOnly = localStorage.getItem(filterKey) === 'true'; } catch {}
  filter.addEventListener('click', () => {
    activeOnly = !activeOnly;
    try { localStorage.setItem(filterKey, String(activeOnly)); } catch {}
    materializeActive(); syncFilter();
  });
  window.addEventListener('storage', event => {
    if (event.key !== filterKey) return;
    activeOnly = event.newValue === 'true';
    materializeActive(); syncFilter();
  });
  function syncFilter() {
    filter.setAttribute('aria-pressed', String(activeOnly));
    filter.title = activeOnly ? 'Show all chats' : 'Show active chats only';
    activeStatus.hidden = !activeOnly || !catalogReady;
    status.hidden = activeOnly && catalogReady;
    more.classList.toggle('active-filter-hidden', activeOnly);
    let count = 0, visiblePins = 0;
    const visibleProjects = new Set(), pinnedProjects = new Set(), ordinaryProjects = new Set();
    for (const [handle, entry] of listed) {
      const visible = activeHandles.has(handle);
      if (entry.button.dataset.connected !== String(visible)) entry.button.dataset.connected = String(visible);
      entry.item.hidden = activeOnly ? !visible : entry.extra;
      if (!entry.item.hidden) {
        visibleProjects.add(entry.cwd);
        if (entry.pinned) { pinnedProjects.add(entry.cwd); ++visiblePins; }
        else ordinaryProjects.add(entry.cwd);
      }
      if (visible) ++count;
    }
    const unlisted = activeSessions.filter(row => !row.handle);
    const unlistedProjects = new Set(unlisted.map(row => row.cwd));
    const plainUnlistedProjects = new Set(unlisted.filter(row => !row.revealId).map(row => row.cwd));
    for (const cwd of unlistedProjects) if (activeOnly || unlisted.some(r => r.cwd === cwd && r.revealId)) visibleProjects.add(cwd);
    for (const [cwd, item] of groupItems) {
      const meta = groupMeta.get(cwd);
      const expanded = activeOnly ? activeExpandedGroups.get(cwd) ?? true : expandedGroups.get(cwd) ?? meta.defaultExpanded;
      meta.list.hidden = !expanded;
      meta.toggle.setAttribute('aria-expanded', String(expanded));
      syncGroupIndicator(cwd);
      item.hidden = !visibleProjects.has(cwd) && (activeOnly || meta.transient);
      const empty = emptyNotes.get(cwd);
      if (empty) empty.hidden = activeOnly || meta.transient || ordinaryProjects.has(cwd) || unlistedProjects.has(cwd);
      if (meta.activeNote) meta.activeNote.hidden = !activeOnly || !plainUnlistedProjects.has(cwd);
      if (meta.pinnedNote) meta.pinnedNote.hidden = !pinnedProjects.has(cwd) || ordinaryProjects.has(cwd);
    }
    pinnedSection.hidden = !visiblePins;
    const total = count + unlisted.length;
    activeStatus.textContent = !catalogReady ? 'Checking connected chats…' : !total
      ? 'No connected chats. Turn off the filter to see saved chats.'
      : total + ' active ' + (total === 1 ? 'chat' : 'chats') +
        (unlisted.length ? ' · ' + unlisted.length + ' not yet listed.' : '.');
  }

  function clearTransientRows() {
    for (const map of transientRows.values()) {
      for (const li of map.values()) li.remove();
    }
    transientRows.clear();
  }

  function materializeActive() {
    if (!catalogReady) return;
    clearTransientRows();
    let materializedNew = false;
    for (const row of activeSessions) {
      if (row.handle) {
        if (row.revealId && knownUnlistedIds.delete(row.revealId)) materializedNew = true;
        if (activeOnly) addRow(row, row.cwd, true);
      } else {
        if (row.revealId) knownUnlistedIds.add(row.revealId);
        if (row.revealId || activeOnly) {
          ensureWorkspace(row.cwd, row.cwd, { transient: true });
          const meta = groupMeta.get(row.cwd);
          if (meta && row.revealId) {
            let cwdMap = transientRows.get(row.cwd);
            if (!cwdMap) { cwdMap = new Map(); transientRows.set(row.cwd, cwdMap); }
            const key = row.revealId || row.id;
            if (!cwdMap.has(key)) {
              const li = document.createElement('li');
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'transient-active-row';
              btn.dataset.revealId = row.revealId;
              btn.dataset.sessionId = row.id || '';
              btn.append(text('session-title', row.label || 'New chat'));
              if (row.assistant) {
                btn.append(text('session-assistant-badge', row.assistant === 'dot' ? 'Dot' : row.assistant));
              }
              btn.addEventListener('click', () => onRevealAssistant?.(row));
              li.append(btn);
              meta.list.append(li);
              cwdMap.set(key, li);
            }
          } else if (meta && activeOnly && !meta.activeNote) {
            meta.activeNote = text('pinned-note', 'Connected chat not yet listed.');
            meta.list.append(meta.activeNote);
          }
        }
      }
    }
    if (materializedNew) onMaterializeRefresh?.();
  }

  const renameDialog = document.getElementById('rename-chat');
  const renameTitle = document.getElementById('rename-title');
  const renameSave = document.getElementById('rename-save');
  const management = document.getElementById('management-status');
  const groups = new Map();
  const groupItems = new Map();
  const groupMeta = new Map();
  const projectLabels = new Map();
  const emptyNotes = new Map();
  const expandedGroups = new Map(), activeExpandedGroups = new Map();
  const listed = new Map();
  let selectedButton, rowsLocked, pinsAvailable = false;
  let busyIds = new Set(), unreadIds = new Set();
  const busyGroups = new Set();
  syncFilter();

  refresh.addEventListener('click', () => onRefresh());
  more.addEventListener('click', () => onMore());
  newChat.addEventListener('click', () => { if (!newChat.disabled) onNavigate(); });
  restore?.addEventListener('click', () => onRestore());
  renameTitle.addEventListener('input', () => { renameSave.disabled = !renameTitle.value.trim(); });
  document.getElementById('rename-cancel').addEventListener('click', () => renameDialog.close());

  function requestTitle(row) {
    renameTitle.value = row.title || '';
    renameSave.disabled = !renameTitle.value.trim();
    renameDialog.returnValue = '';
    return new Promise(resolve => {
      renameDialog.addEventListener('close', () => {
        resolve(renameDialog.returnValue === 'rename' ? renameTitle.value.trim() : undefined);
      }, { once: true });
      renameDialog.showModal();
      renameTitle.select();
    });
  }

  function clearRows() {
    catalogReady = false;
    activeSessions = []; activeHandles.clear(); activeMetaByHandle.clear();
    clearTransientRows();
    selectedButton = undefined;
    groups.clear();
    groupItems.clear();
    groupMeta.clear();
    busyGroups.clear();
    projectLabels.clear();
    emptyNotes.clear();
    listed.clear();
    rows.replaceChildren();
    pinnedRows.replaceChildren();
    pinnedSection.hidden = true;
    pinsAvailable = false;
    more.hidden = true;
    syncFilter();
  }

  function labelProject(toggle, cwd) {
    const path = cwd.replace(/\/+$/, '');
    const split = path.lastIndexOf('/') + 1;
    const name = path.slice(split) || (cwd ? '/' : 'Project unavailable');
    toggle.title = cwd || name;
    toggle.setAttribute('aria-label', toggle.title);
    toggle.append(icon('folder'), text('project-name', name));
    if (!path) return;

    // Strip the shared parent prefix, not just the immediate parent: both
    // /north/work/app and /south/work/app must be distinguishable after paging.
    const parent = path.slice(0, split);
    const hint = text('project-context', '');
    toggle.append(hint);
    const peers = projectLabels.get(name);
    if (!peers) {
      projectLabels.set(name, { prefix: parent, hints: new Map([[hint, parent]]) });
      return;
    }
    let prefix = peers.prefix;
    while (!parent.startsWith(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
    const context = dir => dir.slice(prefix.length, -1) || (dir === '/' ? '/' : '.');
    if (peers.hints.size === 1 || prefix !== peers.prefix) {
      for (const [label, dir] of peers.hints) label.textContent = context(dir);
      peers.prefix = prefix;
    }
    hint.textContent = context(parent);
    peers.hints.set(hint, parent);
  }

  function workspaceName(cwd) {
    const path = String(cwd || '').replace(/\/+$/, '');
    return path.slice(path.lastIndexOf('/') + 1) || (cwd ? '/' : 'Project unavailable');
  }

  function compareWorkspaces(left, right) {
    return workspaceName(left).localeCompare(workspaceName(right), undefined, { sensitivity: 'base', numeric: true }) ||
      String(left).localeCompare(String(right), undefined, { sensitivity: 'base', numeric: true });
  }

  function sortWorkspaces() {
    const ordered = [...groupItems.entries()].sort(([left], [right]) => compareWorkspaces(left, right));
    for (const [, item] of ordered) rows.append(item);
  }

  function makeHoverButton(iconName, title, cls, onClick, disabled = false) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `row-action-btn ${cls || ''}`.trim();
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.disabled = rowsLocked || disabled;
    btn.append(icon(iconName));
    btn.addEventListener('click', event => {
      event.stopPropagation();
      if (!btn.disabled && !rowsLocked) onClick();
    });
    return btn;
  }

  function sessionItem(primary, row, scope) {
    const line = document.createElement('div');
    line.className = 'session-line';
    const actions = document.createElement('div');
    actions.className = 'row-hover-actions';
    if (scope === 'workspace') {
      if (row.cwd) {
        actions.append(makeHoverButton('plus', `New chat in ${row.cwd}`, 'row-action-new', () => onNewChatInFolder?.(row.cwd)));
      }
      actions.append(
        makeHoverButton('archive', `Archive chats in ${row.cwd || 'folder'}`, '', () => onManage('archive', 'workspace', row)),
        makeHoverButton('trash', `Delete chats in ${row.cwd || 'folder'}`, 'row-action-danger', () => onManage('delete', 'workspace', row)),
      );
    } else {
      const canPin = pinsAvailable && !row.unavailableReason;
      if (canPin) {
        actions.append(makeHoverButton('pin', row.pinned ? 'Unpin chat' : 'Pin chat', row.pinned ? 'is-pinned' : '', () => onPin(row)));
      }
      actions.append(
        makeHoverButton('edit', 'Rename chat', '', () => onManage('rename', 'session', row)),
        makeHoverButton('archive', 'Archive chat', '', () => onManage('archive', 'session', row)),
        makeHoverButton('trash', 'Delete chat', 'row-action-danger', () => onManage('delete', 'session', row)),
      );
    }
    line.addEventListener('contextmenu', event => {
      if (rowsLocked) return;
      onContextMenu?.(event, scope, row, { canPin: scope === 'session' && pinsAvailable && !row.unavailableReason });
    });
    line.append(primary, actions);
    return { line, actions };
  }

  function syncGroupIndicator(cwd) {
    const meta = groupMeta.get(cwd);
    if (!meta) return;
    const showBusy = busyGroups.has(cwd) && meta.list.hidden;
    if (meta.spinner.hidden !== !showBusy) meta.spinner.hidden = !showBusy;
    const nextBusy = showBusy ? 'true' : 'false';
    if (meta.toggle.dataset.busy !== nextBusy) meta.toggle.dataset.busy = nextBusy;
  }

  function applyActivityToRow(entry) {
    if (!entry) return;
    const isBusy = busyIds.has(entry.id);
    const isUnread = !isBusy && unreadIds.has(entry.id);
    if (entry.spinner.hidden !== !isBusy) entry.spinner.hidden = !isBusy;
    if (entry.unreadDot.hidden !== !isUnread) entry.unreadDot.hidden = !isUnread;
    const nextBusy = isBusy ? 'true' : 'false';
    const nextUnread = isUnread ? 'true' : 'false';
    if (entry.button.dataset.busy !== nextBusy) entry.button.dataset.busy = nextBusy;
    if (entry.button.dataset.unread !== nextUnread) entry.button.dataset.unread = nextUnread;
    if (entry.assistantBadge) {
      const meta = activeMetaByHandle.get(entry.handle);
      const label = meta?.assistant ? (meta.assistant === 'dot' ? 'Dot' : meta.assistant) : '';
      entry.assistantBadge.textContent = label;
      entry.assistantBadge.hidden = !label;
    }
  }

  function addRow(row, activeProject, extra = false) {
    const prior = listed.get(row.handle);
    if (prior) { if (!extra) { prior.extra = false; groupMeta.get(prior.cwd).transient = false; } return; }
    const cwd = row.cwd || '';
    let list = groups.get(cwd);
    if (!list) {
      const item = document.createElement('li');
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.dataset.sessionGroup = cwd;
      labelProject(toggle, cwd);
      const groupSpinner = document.createElement('span');
      groupSpinner.className = 'session-spinner workspace-spinner';
      groupSpinner.setAttribute('aria-label', 'Working');
      groupSpinner.hidden = true;
      toggle.append(groupSpinner);
      list = document.createElement('ul');
      const pinnedNote = document.createElement('li');
      pinnedNote.className = 'pinned-note';
      pinnedNote.textContent = 'Pinned chats are listed above.';
      list.append(pinnedNote);
      list.id = `session-group-${groups.size}`;
      toggle.setAttribute('aria-controls', list.id);
      list.hidden = !(expandedGroups.get(cwd) ?? (cwd === activeProject));
      toggle.setAttribute('aria-expanded', String(!list.hidden));
      toggle.addEventListener('click', () => {
        list.hidden = !list.hidden;
        (activeOnly ? activeExpandedGroups : expandedGroups).set(cwd, !list.hidden);
        toggle.setAttribute('aria-expanded', String(!list.hidden));
        syncGroupIndicator(cwd);
      });
      groups.set(cwd, list);
      groupItems.set(cwd, item);
      groupMeta.set(cwd, { toggle, list, spinner: groupSpinner, pinnedNote, transient: extra, defaultExpanded: cwd === activeProject });
      item.append(sessionItem(toggle, row, 'workspace').line, list);
      rows.append(item);
      sortWorkspaces();
    }
    if (!extra) groupMeta.get(cwd).transient = false;
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.sessionId = row.id;
    const titleRow = document.createElement('span');
    titleRow.className = 'session-title-row';
    const spinner = document.createElement('span');
    spinner.className = 'session-spinner';
    spinner.setAttribute('aria-label', 'Working');
    spinner.hidden = true;
    const unreadDot = document.createElement('span');
    unreadDot.className = 'session-unread-dot';
    unreadDot.setAttribute('aria-label', 'New reply');
    unreadDot.hidden = true;
    const assistantBadge = text('session-assistant-badge', '');
    assistantBadge.hidden = true;
    const rawTitle = row.title || 'Untitled chat';
    const title = rawTitle.replace(/^[\u2500-\u27BF\u2800-\u28FF\uE000-\uF8FF\uFE0F\u{F0000}-\u{FFFFD}\s]+/u, '') || rawTitle;
    titleRow.append(text('session-title', title), assistantBadge, spinner, unreadDot);
    button.append(titleRow);
    if (row.pinned) button.append(text('project-context pin-context', cwd));
    if (row.unavailableReason) button.append(text('entry-problem', row.unavailableReason));
    button.title = `${title}\n${cwd || 'Project unavailable'}\n${row.id}${row.unavailableReason ? `\n${row.unavailableReason}` : ''}`;
    button.setAttribute('aria-label', button.title);
    button.disabled = rowsLocked;
    button.addEventListener('click', () => onNavigate(row));
    const { line, actions } = sessionItem(button, row, 'session');
    const entry = { handle: row.handle, id: row.id, cwd, button, actions, assistantBadge, spinner, unreadDot, item, pinned: Boolean(row.pinned), extra };
    listed.set(row.handle, entry);
    applyActivityToRow(entry);
    if (busyIds.has(entry.id)) busyGroups.add(cwd);
    syncGroupIndicator(cwd);
    item.append(line);
    if (row.pinned) {
      pinnedRows.append(item);
      pinnedSection.hidden = false;
    } else {
      list.firstElementChild.hidden = true;
      list.append(item);
    }
  }

  function ensureWorkspace(cwd, activeProject, { onRemove, emptyMessage, transient = false } = {}) {
    if (typeof cwd !== 'string' || !cwd.trim()) return;
    const clean = cwd.trim();
    if (groups.has(clean)) {
      const meta = groupMeta.get(clean);
      if (!transient && meta) meta.transient = false;
      const note = emptyNotes.get(clean);
      if (note && emptyMessage && !transient) note.textContent = emptyMessage;
      if (!transient) syncFilter();
      return;
    }
    const item = document.createElement('li');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.dataset.sessionGroup = clean;
    labelProject(toggle, clean);
    const list = document.createElement('ul');
    const emptyNote = document.createElement('li');
    emptyNote.className = 'pinned-note';
    emptyNote.textContent = emptyMessage || 'No saved chats yet. Click + to start one.';
    list.append(emptyNote);
    emptyNotes.set(clean, emptyNote);
    list.id = `session-group-${groups.size}`;
    toggle.setAttribute('aria-controls', list.id);
    list.hidden = !(expandedGroups.get(clean) ?? (clean === activeProject));
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    toggle.addEventListener('click', () => {
      list.hidden = !list.hidden;
      (activeOnly ? activeExpandedGroups : expandedGroups).set(clean, !list.hidden);
      syncGroupIndicator(clean);
      toggle.setAttribute('aria-expanded', String(!list.hidden));
    });
    groups.set(clean, list);
    groupItems.set(clean, item);
    const spinner = document.createElement('span'); spinner.className = 'session-spinner workspace-spinner'; spinner.hidden = true;
    toggle.append(spinner);
    const activeNote = text('pinned-note', 'Connected chat not yet listed.'); activeNote.hidden = true;
    list.append(activeNote);
    groupMeta.set(clean, { toggle, list, spinner, transient, activeNote, defaultExpanded: clean === activeProject });
    const line = document.createElement('div');
    line.className = 'session-line';
    const actions = document.createElement('div');
    actions.className = 'row-hover-actions';
    actions.append(makeHoverButton('plus', `New chat in ${clean}`, 'row-action-new', () => onNewChatInFolder?.(clean)));
    if (onRemove) {
      actions.append(makeHoverButton('trash', `Remove ${clean} from sidebar`, 'row-action-danger', () => onRemove(clean)));
    }
    line.addEventListener('contextmenu', event => {
      if (rowsLocked) return;
      onContextMenu?.(event, 'workspace', { cwd: clean, empty: true }, { canManage: false });
    });
    line.append(toggle, actions);
    item.append(line, list);
    rows.append(item);
    sortWorkspaces();
    syncFilter();
  }

  return {
    addRow,
    ensureWorkspace,
    requestTitle,
    clearRows,
    setPinsAvailable(available) { pinsAvailable = available; },
    setActivityState(state) {
      activeSessions = Array.isArray(state?.activeSessions) ? state.activeSessions : [];
      activeHandles = new Set(activeSessions.map(row => row.handle).filter(Boolean));
      activeMetaByHandle = new Map(activeSessions.filter(r => r.handle).map(r => [r.handle, r]));
      materializeActive();
      busyIds = new Set(Array.isArray(state?.busyIds) ? state.busyIds : []);
      unreadIds = new Set(Array.isArray(state?.unreadIds) ? state.unreadIds : []);
      busyGroups.clear();
      for (const entry of listed.values()) {
        applyActivityToRow(entry);
        if (busyIds.has(entry.id)) busyGroups.add(entry.cwd);
      }
      for (const cwd of groupMeta.keys()) syncGroupIndicator(cwd);
      syncFilter();
    },
    reset() {
      expandedGroups.clear(); activeExpandedGroups.clear();
      activeSessions = []; activeHandles.clear();
      clearRows();
      management.textContent = '';
      status.textContent = 'Refresh to list sessions in this profile.';
    },
    has: handle => listed.has(handle),
    select(handle) {
      selectedButton?.removeAttribute('aria-current');
      selectedButton = listed.get(handle)?.button;
      selectedButton?.setAttribute('aria-current', 'true');
    },
    setRowError(handle, message) {
      const item = listed.get(handle);
      if (!item) return;
      item.error?.remove();
      item.error = undefined;
      if (message !== undefined) {
        item.error = text('error', message);
        item.button.after(item.error);
      }
    },
    setControls(locked, available, hasMore) {
      newChat.disabled = refresh.disabled = locked || !available;
      if (restore) restore.disabled = locked || !available;
      more.disabled = refresh.disabled || !hasMore;
      more.hidden = !hasMore;
      if (locked === rowsLocked) return;
      rowsLocked = locked;
      for (const { button } of listed.values()) button.disabled = locked;
      for (const list of [rows, pinnedRows]) {
        for (const button of list.querySelectorAll('.row-action-btn')) button.disabled = locked;
      }
    },
    setStatus(message) { status.textContent = message; status.hidden = false; },
    showCount(hasMore = false) {
      catalogReady = true; materializeActive(); syncFilter();
      const count = [...listed.values()].filter(entry => !entry.extra).length;
      status.textContent = count
        ? `${count} saved ${count === 1 ? 'chat' : 'chats'}${hasMore ? ' shown. Load more for older chats.' : '.'}`
        : 'No saved sessions in this profile.';
    },
    showActionResult(message, error) {
      management.className = error ? 'error' : '';
      management.textContent = message;
    },
    focusRefresh() { refresh.focus(); },
    focusAction(handle) {
      const firstBtn = listed.get(handle)?.actions?.querySelector('button');
      (firstBtn?.checkVisibility?.() ? firstBtn : refresh).focus();
    },
  };
};
