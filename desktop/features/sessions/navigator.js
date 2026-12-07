window.createSessionNavigator = function ({ icon, text, onRefresh, onMore, onNavigate, onManage, onRestore, onPin }) {
  const refresh = document.getElementById('refresh-sessions');
  const more = document.getElementById('more-sessions');
  const newChat = document.getElementById('new-chat');
  const restore = document.getElementById('restore-session-archive');
  const rows = document.getElementById('sessions');
  const pinnedSection = document.getElementById('pinned-section');
  const pinnedRows = document.getElementById('pinned-sessions');
  const status = document.getElementById('session-list-status');
  const menu = document.getElementById('session-actions');
  const rename = menu.querySelector('[data-action=rename]');
  const renameDialog = document.getElementById('rename-chat');
  const renameTitle = document.getElementById('rename-title');
  const renameSave = document.getElementById('rename-save');
  const pin = menu.querySelector('[data-action="pin"]');
  const pinUnavailable = document.getElementById('pin-unavailable');
  const management = document.getElementById('management-status');
  const groups = new Map();
  const projectLabels = new Map();
  const expandedGroups = new Map();
  const listed = new Map();
  let selectedButton, actionTarget, rowsLocked, pinsAvailable = false;

  refresh.addEventListener('click', () => onRefresh());
  more.addEventListener('click', () => onMore());
  newChat.addEventListener('click', () => { if (!newChat.disabled) onNavigate(); });
  restore.addEventListener('click', () => onRestore());
  menu.addEventListener('click', event => {
    const action = event.target.closest('button')?.dataset.action;
    if (!action || !actionTarget || rowsLocked) return;
    const { row, scope } = actionTarget;
    if (!listed.has(row.handle) || (action === 'pin' && (scope !== 'session' || pin.disabled))) return;
    menu.hidePopover();
    if (action === 'pin') onPin(row);
    else onManage(action, scope, row);
  });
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
    menu.hidePopover();
    actionTarget = selectedButton = undefined;
    groups.clear();
    projectLabels.clear();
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

  function sessionItem(primary, row, scope) {
    const line = document.createElement('div');
    line.className = 'session-line';
    const actions = document.createElement('button');
    actions.type = 'button';
    actions.className = 'row-actions';
    actions.disabled = rowsLocked;
    const name = scope === 'workspace' ? row.cwd : row.title || 'Untitled chat';
    actions.title = `Actions for ${scope}: ${name || 'Unknown folder'}`;
    actions.setAttribute('aria-label', actions.title);
    actions.popoverTargetElement = menu;
    actions.append(icon('more'));
    actions.addEventListener('click', () => {
      actionTarget = { row, scope };
      rename.hidden = scope !== 'session';
      pin.hidden = scope !== 'session';
      pinUnavailable.hidden = true;
      if (pin.hidden) return;
      const problem = row.unavailableReason || (!pinsAvailable && 'OMP session pins are unavailable. Check the profile’s pin file and refresh.');
      pin.textContent = row.pinned ? 'Unpin chat' : 'Pin chat';
      pin.disabled = Boolean(problem);
      pinUnavailable.hidden = !problem;
      pinUnavailable.textContent = problem || '';
    });
    line.append(primary, actions);
    return line;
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
      });
      groups.set(cwd, list);
      item.append(sessionItem(toggle, row, 'workspace'), list);
      rows.append(item);
    }
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.sessionId = row.id;
    const title = row.title || 'Untitled chat';
    button.append(text('session-title', title));
    if (row.pinned) button.append(text('project-context pin-context', cwd));
    if (row.unavailableReason) button.append(text('entry-problem', row.unavailableReason));
    button.title = `${title}\n${cwd || 'Project unavailable'}\n${row.id}${row.unavailableReason ? `\n${row.unavailableReason}` : ''}`;
    button.setAttribute('aria-label', button.title);
    button.disabled = rowsLocked;
    button.addEventListener('click', () => onNavigate(row));
    const line = sessionItem(button, row, 'session');
    listed.set(row.handle, { button, actions: line.lastElementChild });
    item.append(line);
    if (row.pinned) {
      pinnedRows.append(item);
      pinnedSection.hidden = false;
    } else {
      list.firstElementChild.hidden = true;
      list.append(item);
    }
  }

  return {
    addRow,
    requestTitle,
    clearRows,
    setPinsAvailable(available) { pinsAvailable = available; },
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
      newChat.disabled = refresh.disabled = restore.disabled = locked || !available;
      more.disabled = refresh.disabled || !hasMore;
      more.hidden = !hasMore;
      if (locked === rowsLocked) return;
      rowsLocked = locked;
      for (const { button } of listed.values()) button.disabled = locked;
      for (const list of [rows, pinnedRows]) {
        for (const button of list.querySelectorAll('.row-actions')) button.disabled = locked;
      }
    },
    setStatus(message) { status.textContent = message; },
    showCount() {
      status.textContent = listed.size ? `${listed.size} saved ${listed.size === 1 ? 'chat' : 'chats'}.` : 'No saved sessions in this profile.';
    },
    showActionResult(message, error) {
      management.className = error ? 'error' : '';
      management.textContent = message;
    },
    focusRefresh() { refresh.focus(); },
    focusAction(handle) {
      const actions = listed.get(handle)?.actions;
      (actions?.checkVisibility() ? actions : refresh).focus();
    },
  };
};
