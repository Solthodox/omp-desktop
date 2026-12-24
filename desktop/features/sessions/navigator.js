window.createSessionNavigator = function ({
  icon, text, onRefresh, onMore, onNavigate, onManage, onRestore, onPin,
  onNewChatInFolder, onContextMenu,
}) {
  const refresh = document.getElementById('refresh-sessions');
  const more = document.getElementById('more-sessions');
  const newChat = document.getElementById('new-chat');
  const restore = document.getElementById('restore-session-archive');
  const rows = document.getElementById('sessions');
  const pinnedSection = document.getElementById('pinned-section');
  const pinnedRows = document.getElementById('pinned-sessions');
  const status = document.getElementById('session-list-status');
  const renameDialog = document.getElementById('rename-chat');
  const renameTitle = document.getElementById('rename-title');
  const renameSave = document.getElementById('rename-save');
  const management = document.getElementById('management-status');
  const groups = new Map();
  const groupItems = new Map();
  const groupMeta = new Map();
  const projectLabels = new Map();
  const emptyNotes = new Map();
  const expandedGroups = new Map();
  const listed = new Map();
  let selectedButton, rowsLocked, pinsAvailable = false;
  let busyIds = new Set(), unreadIds = new Set();
  const busyGroups = new Set();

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

  function rebuildBusyGroups() {
    busyGroups.clear();
    for (const entry of listed.values()) {
      if (busyIds.has(entry.id)) busyGroups.add(entry.cwd);
    }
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
  }

  function addRow(row, activeProject) {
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
        expandedGroups.set(cwd, !list.hidden);
        toggle.setAttribute('aria-expanded', String(!list.hidden));
        syncGroupIndicator(cwd);
      });
      groups.set(cwd, list);
      groupItems.set(cwd, item);
      groupMeta.set(cwd, { toggle, list, spinner: groupSpinner });
      item.append(sessionItem(toggle, row, 'workspace').line, list);
      rows.append(item);
      sortWorkspaces();
    }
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
    const rawTitle = row.title || 'Untitled chat';
    const title = rawTitle.replace(/^[\u2500-\u27BF\u2800-\u28FF\uE000-\uF8FF\uFE0F\u{F0000}-\u{FFFFD}\s]+/u, '') || rawTitle;
    titleRow.append(text('session-title', title), spinner, unreadDot);
    button.append(titleRow);
    if (row.pinned) button.append(text('project-context pin-context', cwd));
    if (row.unavailableReason) button.append(text('entry-problem', row.unavailableReason));
    button.title = `${title}\n${cwd || 'Project unavailable'}\n${row.id}${row.unavailableReason ? `\n${row.unavailableReason}` : ''}`;
    button.setAttribute('aria-label', button.title);
    button.disabled = rowsLocked;
    button.addEventListener('click', () => onNavigate(row));
    const { line, actions } = sessionItem(button, row, 'session');
    const entry = { id: row.id, cwd, button, actions, spinner, unreadDot };
    const previous = listed.get(row.handle);
    listed.set(row.handle, entry);
    applyActivityToRow(entry);
    if (previous) {
      rebuildBusyGroups();
      syncGroupIndicator(previous.cwd);
      if (previous.cwd !== cwd) syncGroupIndicator(cwd);
    } else {
      if (busyIds.has(entry.id)) busyGroups.add(cwd);
      syncGroupIndicator(cwd);
    }
    item.append(line);
    if (row.pinned) {
      pinnedRows.append(item);
      pinnedSection.hidden = false;
    } else {
      list.firstElementChild.hidden = true;
      list.append(item);
    }
  }

  function ensureWorkspace(cwd, activeProject, { onRemove, emptyMessage } = {}) {
    if (typeof cwd !== 'string' || !cwd.trim()) return;
    const clean = cwd.trim();
    if (groups.has(clean)) {
      const note = emptyNotes.get(clean);
      if (note && emptyMessage) note.textContent = emptyMessage;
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
      expandedGroups.set(clean, !list.hidden);
      toggle.setAttribute('aria-expanded', String(!list.hidden));
    });
    groups.set(clean, list);
    groupItems.set(clean, item);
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
  }

  return {
    addRow,
    ensureWorkspace,
    requestTitle,
    clearRows,
    setPinsAvailable(available) { pinsAvailable = available; },
    setActivityState(state) {
      busyIds = new Set(Array.isArray(state?.busyIds) ? state.busyIds : []);
      unreadIds = new Set(Array.isArray(state?.unreadIds) ? state.unreadIds : []);
      busyGroups.clear();
      for (const entry of listed.values()) {
        applyActivityToRow(entry);
        if (busyIds.has(entry.id)) busyGroups.add(entry.cwd);
      }
      for (const cwd of groupMeta.keys()) syncGroupIndicator(cwd);
    },
    reset() {
      expandedGroups.clear();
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
    setStatus(message) { status.textContent = message; },
    showCount(hasMore = false) {
      status.textContent = listed.size
        ? `${listed.size} saved ${listed.size === 1 ? 'chat' : 'chats'}${hasMore ? ' shown. Load more for older chats.' : '.'}`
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
