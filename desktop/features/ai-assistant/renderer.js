'use strict';

(function initAiAssistantFeature() {
  const NARROW_BREAKPOINT = 820;
  const RAIL_WIDE_KEY = 'omp.assistant.rail.wide';
  const RAIL_NARROW_KEY = 'omp.assistant.rail.narrow';

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const railGlyphs = {
    chevron: 'm9 6 6 6-6 6',
    chat: 'M4 4h16v12H9l-5 4z',
    terminal: 'M3 4h18v16H3z M7 8l3 3-3 3 M12 15h4',
    open: 'M6 18 18 6 M8 6h10v10',
    checked: 'm5 12 4 4L19 6',
    layers: 'm3 6 9-4 9 4-9 4z M3 12l9 4 9-4 M3 17l9 4 9-4',
    pulse: 'M2 12h5l3-8 4 16 3-8h5',
    attention: 'M7 5h10v9h-3l-3 4v-4H7z',
    folder: 'M3 6h7l2 2h9v11H3z',
    globe: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M3 12h18 M12 3c-5 5-5 13 0 18 5-5 5-13 0-18z',
    history: 'M3 11a9 9 0 1 1 2 7 M3 5v6h6 M12 7v5l4 2',
    model: 'm4 7 8-4 8 4-8 4z M4 8v9l8 4 8-4V8 M12 11v10',
  };
  function railIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const s = document.createElementNS(ns, 'svg');
    for (const [k, v] of Object.entries({viewBox:'0 0 24 24', fill:'none', stroke:'currentColor', 'stroke-width':1.6, 'stroke-linecap':'round', 'stroke-linejoin':'round', 'aria-hidden':'true'})) s.setAttribute(k, v);
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', railGlyphs[name]);
    s.append(path);
    return s;
  }

  // Click-to-open and passive snapshots must not start clocks, load chat history, or connect writers.
  const localTime = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const datedTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  function timeText(at) {
    if (!Number.isFinite(at) || at <= 0) return null;
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) return null;
    return { short: date.toDateString() === new Date().toDateString() ? localTime.format(date) : datedTime.format(date),
      full: date.toLocaleString(), iso: date.toISOString() };
  }

  function formatAccessState(access) {
    if (!access) return 'Off';
    if (access.state === 'session') return 'Allowed for this session';
    if (access.state === 'remembered') return 'Allowed (remembered)';
    if (access.state === 'dormant') return 'Remembered (waiting for Dot)';
    if (access.state === 'error') return 'Preference error';
    return 'Off';
  }

  function formatDiscovery(discovered) {
    if (discovered?.connected) return 'Dot connected to OMP';
    return 'Waiting for Dot';
  }

  function rowSortBucket(state) {
    if (state === 'waiting') return 0;
    if (state === 'working') return 1;
    return 2;
  }

  function sortRows(rows) {
    return [...rows].sort((a, b) => {
      const bucketDiff = rowSortBucket(a.state) - rowSortBucket(b.state);
      if (bucketDiff !== 0) return bucketDiff;
      const timeDiff = (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
      if (timeDiff !== 0) return timeDiff;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
  }

  function formatRowState(state) {
    const map = {
      working: 'Working',
      waiting: 'Waiting',
      idle: 'Idle',
      completed: 'Completed',
      failed: 'Failed',
      cancelled: 'Stopped',
      error: 'Error',
    };
    return map[state] || 'Idle';
  }

  window.createAssistantController = function createAssistantController({
    api,
    navButton,
    navBadge,
    navMicBadge,
    view,
    rail,
    railToggle,
    railCloseBtn = null,
    railCountEl,
    railSearchInput = null,
    railSearchStatusEl = null,
    railStatusWrapEl = null,
    railStatusEl = null,
    railRetryBtn = null,
    railOffCalloutEl = null,
    railOffTextEl = null,
    railSettingsBtn = null,
    accessCardEl,
    profileEl,
    accessStatusEl,
    discoveredStatusEl,
    lastEndReasonEl = null,
    accessInlineStatusEl = null,
    persistWarningEl,
    grantBtn,
    rememberCheckbox,
    revokeBtn,
    emptyEl,
    listEl,
    providers = [],
    onActivate = () => {},
    onDeactivate = () => {},
    onOpenSettings = () => {},
    getCustomWorkspaces = () => [],
  }) {
    if (!api || !navButton || !view) {
      return {
        init: async () => {},
        isActive: () => false,
        isEnabled: () => false,
        activate: async () => {},
        reacquire: async () => {},
        deactivate: async () => {},
        pauseSurface: () => {},
        resumeSurface: () => {},
        syncBounds: () => {},
        applyProviderState: () => {},
        refreshSnapshot: async () => {},
      };
    }

    const providerMap = new Map();
    const providerStates = new Map();
    for (const entry of providers) {
      if (!entry?.id || !entry?.controller) continue;
      providerMap.set(entry.id, entry.controller);
      providerStates.set(entry.id, { enabled: false, connected: false, pending: false, mediaGranted: false, name: entry.label || entry.id });
    }
    const primaryProviderId = providers[0]?.id || 'dot';

    let active = false;
    let enabled = false;
    let narrow = false;
    let railPrefWide = true;
    let railPrefNarrow = false;
    let railOpen = true;
    let busyAction = false;
    let fetchSeq = 0;
    let refreshScheduled = false;
    let latestSnapshot = null;
    let hasLoadedOnce = false;
    let searchQuery = '';
    let lastAccessKey = '';
    let inlineAccessMessage = '';
    let railStatusMessage = '';
    let railStatusCanRetry = false;
    const rowNodes = new Map();
    const groupNodes = new Map();
    let disclosureId = 0;
    let filter = 'all';
    let lastFilterKey = '';
    const closedStates = new Set(['completed', 'cancelled', 'failed', 'error']);
    const filters = [
      { key: 'all', title: 'All chats', icon: 'layers', match: () => true },
      { key: 'waiting', title: 'Needs you', icon: 'attention', match: row => row.requiresHuman === true },
      { key: 'running', title: 'Running', icon: 'pulse', match: row => row.state === 'working' },
      { key: 'closed', title: 'Closed', icon: 'checked', match: row => closedStates.has(row.state) },
    ];
    const filterBar = el('div', 'assistant-dashboard-filters');
    filterBar.setAttribute('role', 'group');
    filterBar.setAttribute('aria-label', 'Filter managed chats by state');
    for (const item of filters) {
      const btn = el('button', 'assistant-dashboard-filter');
      btn.type = 'button';
      btn.dataset.filter = item.key;
      btn.title = item.title === 'All chats' ? 'All chats managed by your assistant' : 'Filter: ' + item.title;
      item.count = el('b', 'assistant-dashboard-number', '0');
      const name = el('span', 'assistant-dashboard-caption', item.key === 'all' ? 'All' : item.title);
      if (item.key === 'closed') btn.title = 'Chats with a completed, stopped, or failed turn';
      btn.append(name, item.count);
      item.btn = btn;
      btn.addEventListener('click', () => { filter = item.key; renderRowsOnly(); });
      filterBar.append(btn);
    }
    railSearchInput?.closest('.assistant-rail-search-wrap')?.after(filterBar);
    const groupHint = el('p', 'assistant-group-hint');
    groupHint.append(railIcon('folder'), el('span', '', 'Grouped by workspace'));
    listEl?.before(groupHint);

    function readRailPref(isNarrow) {
      const key = isNarrow ? RAIL_NARROW_KEY : RAIL_WIDE_KEY;
      const fallback = isNarrow ? railPrefNarrow : railPrefWide;
      try {
        const stored = window.localStorage?.getItem(key);
        if (stored === '1') return true;
        if (stored === '0') return false;
      } catch { /* ignore unavailable storage */ }
      return fallback;
    }

    function writeRailPref(isNarrow, open) {
      if (isNarrow) railPrefNarrow = open;
      else railPrefWide = open;
      const key = isNarrow ? RAIL_NARROW_KEY : RAIL_WIDE_KEY;
      try {
        window.localStorage?.setItem(key, open ? '1' : '0');
      } catch { /* ignore unavailable storage */ }
    }

    function applyRailOpen(open, { returnFocus = false, immediateBounds = false } = {}) {
      railOpen = Boolean(open);
      if (rail) {
        if (!railOpen && returnFocus && rail.contains(document.activeElement)) {
          railToggle?.focus?.();
        }
        rail.hidden = !railOpen;
      }
      if (railToggle) {
        const label = railOpen ? 'Hide OMP chats' : 'Show OMP chats';
        railToggle.setAttribute('aria-expanded', String(railOpen));
        railToggle.setAttribute('aria-label', label);
        railToggle.title = label;
      }
      if (active) activeProvider()?.syncBounds?.(false, { immediate: immediateBounds });
    }

    function toggleRail() {
      const nextOpen = !railOpen;
      writeRailPref(narrow, nextOpen);
      applyRailOpen(nextOpen, { returnFocus: true, immediateBounds: true });
    }

    function setRailStatus(message = '', { canRetry = false } = {}) {
      railStatusMessage = message;
      railStatusCanRetry = Boolean(canRetry && message);
      if (railStatusEl) railStatusEl.textContent = railStatusMessage;
      if (railRetryBtn) railRetryBtn.hidden = !railStatusCanRetry;
      if (railStatusWrapEl) railStatusWrapEl.hidden = !railStatusMessage;
    }

    function setAccessInlineStatus(message = '') {
      inlineAccessMessage = message;
      if (accessInlineStatusEl) {
        accessInlineStatusEl.textContent = inlineAccessMessage;
        accessInlineStatusEl.hidden = !inlineAccessMessage;
      }
    }

    function activeProvider() {
      return providerMap.get(primaryProviderId) || null;
    }

    function recomputeNav() {
      let anyEnabled = false;
      let anyConnected = false;
      let anyPending = false;
      let anyMedia = false;
      for (const st of providerStates.values()) {
        if (st.enabled) anyEnabled = true;
        if (st.connected) anyConnected = true;
        if (st.pending) anyPending = true;
        if (st.mediaGranted) anyMedia = true;
      }
      enabled = anyEnabled;
      navButton.hidden = !enabled;
      if (navMicBadge) {
        navMicBadge.hidden = !anyMedia;
      }
      if (navBadge) {
        const showDot = anyConnected || anyPending;
        navBadge.hidden = !showDot;
        navBadge.classList.toggle('is-connected', anyConnected && !anyPending);
        navBadge.classList.toggle('is-pending', anyPending);
      }
      if (!enabled && active) {
        void deactivate({ notify: true });
      }
    }

    function updateLayoutMode({ forceRead = false } = {}) {
      const width = view.getBoundingClientRect().width || window.innerWidth || 0;
      const nextNarrow = width > 0 && width < NARROW_BREAKPOINT;
      const changed = nextNarrow !== narrow;
      if (changed || forceRead) {
        narrow = nextNarrow;
        view.classList.toggle('is-narrow', narrow);
        applyRailOpen(readRailPref(narrow));
      } else if (active) {
        activeProvider()?.syncBounds?.(false);
      }
    }

    async function runRowAction(btn, handler) {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await handler();
        if (res?.status === 'stale') {
          setRailStatus('Chat changed or closed. The list was refreshed.');
          scheduleRefresh();
        } else if (res?.status === 'unavailable' || res?.status === 'error') {
          setRailStatus('Could not complete this chat action. Try again.');
          scheduleRefresh();
        } else {
          setRailStatus('');
          scheduleRefresh();
        }
      } catch {
        setRailStatus('Could not complete this chat action. Try again.');
        scheduleRefresh();
      } finally {
        btn.disabled = false;
      }
    }

    function makeRowActionButton(label, actionKey, handler) {
      const btn = el('button', 'quiet', label);
      btn.type = 'button';
      btn.dataset.actionKey = actionKey;
      btn.addEventListener('click', () => { void runRowAction(btn, handler); });
      return btn;
    }

    function createRowEntry(row, expanded) {
      const li = el('li', 'assistant-chat-row');
      li.dataset.rowId = row.id;
      const toggle = el('button', 'assistant-chat-disclosure');
      toggle.type = 'button';
      const glyph = railIcon('chat');
      const text = el('span', 'assistant-entry-text');
      const name = el('span', 'assistant-entry-name');
      const phase = el('span', 'assistant-entry-phase');
      text.append(name, phase);
      const stateEl = el('span', 'assistant-chat-state');
      toggle.append(glyph, text, stateEl);
      const details = el('div', 'assistant-chat-details');
      details.id = 'assistant-entry-' + ++disclosureId;
      toggle.setAttribute('aria-controls', details.id);
      function expand(open) {
        toggle.setAttribute('aria-expanded', String(open));
        details.hidden = !open;
      }
      toggle.addEventListener('click', () => expand(details.hidden));
      expand(expanded);

      const actionEl = el('p', 'assistant-chat-action');
      const modelLine = el('div', 'assistant-chat-model');
      const modelText = el('span');
      modelLine.append(railIcon('model'), modelText);
      const stateRow = el('div', 'assistant-chat-state-row');
      const badgeEl = el('span', 'assistant-provider-badge');
      const unsavedEl = el('span', 'assistant-chat-unsaved', 'Unsaved');
      const browsingEl = el('span', 'assistant-chat-browsing');
      const timeEl = el('time', 'assistant-chat-time');
      stateRow.append(modelLine, badgeEl, unsavedEl, browsingEl, timeEl);
      const buttons = el('div', 'assistant-entry-actions');
      const titleBtn = el('button', 'assistant-chat-title-btn');
      titleBtn.type = 'button';
      titleBtn.dataset.actionKey = 'chat';
      const actionsEl = el('div', 'assistant-chat-actions');
      buttons.append(titleBtn, actionsEl);
      const toolsDetails = el('details', 'assistant-row-tools');
      const toolsSummary = el('summary', 'assistant-row-tools-summary', 'Tools');
      const toolsList = el('div', 'assistant-row-tools-list');
      toolsDetails.append(toolsSummary, toolsList);
      const activity = el('details', 'assistant-timeline');
      const activityTitle = el('summary', 'assistant-timeline-toggle');
      const activityCaption = el('span');
      activityTitle.append(railIcon('history'), activityCaption);
      const events = el('ol', 'assistant-timeline-list');
      activity.append(activityTitle, events);
      details.append(actionEl, stateRow, buttons, toolsDetails, activity);
      li.append(toggle, details);
      const entry = { li, toggle, glyph, name, phase, titleBtn, details, stateEl, timeEl, badgeEl,
        unsavedEl, browsingEl, modelLine, modelText, actionsEl, actionEl,
        toolsDetails, toolsSummary, toolsList, activity, activityCaption, events, data: row };
      titleBtn.addEventListener('click', () => {
        void runRowAction(titleBtn, () => api.assistantReveal?.({
          id: entry.data.id, revision: entry.data.revision, surface: 'chat',
        }));
      });
      updateRowEntry(entry, row);
      return entry;
    }

    // Both disclosures are local presentation state; expanding never acquires a writer,
    // requests tool data, or grants access. Do not use display names as identity.
    function workspaceKey(row) {
      return row.workspaceKey ? 'workspace:' + row.workspaceKey : 'row:' + row.id;
    }

    function setGroupExpanded(group, open) {
      group.toggle.setAttribute('aria-expanded', String(open));
      group.entries.hidden = !open;
    }

    function createGroup(key) {
      const li = el('li', 'assistant-workspace-group');
      li.dataset.workspaceKey = key;
      const toggle = el('button', 'assistant-workspace-toggle');
      toggle.type = 'button';
      const badge = el('span', 'assistant-folder-icon');
      badge.append(railIcon('folder'));
      const text = el('span', 'assistant-workspace-text');
      const name = el('span', 'assistant-workspace-name');
      const meta = el('span', 'assistant-workspace-meta');
      text.append(name, meta);
      const chev = railIcon('chevron');
      chev.classList.add('assistant-workspace-chevron');
      toggle.append(badge, text, chev);
      const entries = el('ul', 'assistant-workspace-entries');
      entries.id = 'assistant-workspace-' + ++disclosureId;
      toggle.setAttribute('aria-controls', entries.id);
      li.append(toggle, entries);
      const group = { li, toggle, name, meta, entries, expanded: true, filteredOpen: true };
      toggle.addEventListener('click', () => {
        const open = entries.hidden;
        if (filter !== 'all' || searchQuery.trim()) group.filteredOpen = open;
        else group.expanded = open;
        setGroupExpanded(group, open);
      });
      return group;
    }

    function reconcileButtons(container, specs, fallbackFocusEl) {
      const existing = new Map();
      for (const child of Array.from(container.children)) {
        if (child.dataset?.actionKey) existing.set(child.dataset.actionKey, child);
      }
      const desiredKeys = new Set(specs.map(s => s.key));
      for (const [key, btn] of existing) {
        if (!desiredKeys.has(key)) {
          if (btn === document.activeElement) fallbackFocusEl?.focus?.();
          btn.remove();
        }
      }
      specs.forEach((spec, idx) => {
        let btn = existing.get(spec.key);
        if (!btn) {
          btn = makeRowActionButton(spec.label, spec.key, spec.run);
        } else if (btn.textContent !== spec.label) {
          btn.textContent = spec.label;
        }
        const currentAt = container.children[idx];
        if (currentAt !== btn) {
          container.insertBefore(btn, currentAt || null);
        }
      });
    }

    function updateRowEntry(entry, row) {
      entry.data = row;
      entry.li.dataset.revision = String(row.revision ?? '');
      const titleText = row.chat || 'Untitled chat';
      const projectText = row.project || 'Project';
      entry.name.textContent = titleText;
      entry.toggle.title = titleText;
      entry.titleBtn.textContent = row.requiresHuman ? 'Review in chat' : 'Open chat';
      const surface = row.dotBrowsing || row.embeddedBrowserOpen || row.browserOpen ? 'globe' : row.terminalOpen ? 'terminal' : 'chat';
      entry.glyph.firstElementChild.setAttribute('d', railGlyphs[surface]);
      const phase = row.action || (row.saved === false ? 'Not saved yet' : '');
      entry.phase.textContent = phase;
      entry.phase.hidden = !phase;
      entry.titleBtn.title = `${projectText} / ${titleText}`;
      entry.titleBtn.setAttribute('aria-label', entry.titleBtn.textContent + ': ' + titleText);
      entry.badgeEl.textContent = row.provider || 'Dot';
      entry.stateEl.textContent = row.requiresHuman ? 'Needs you' : formatRowState(row.state);
      entry.stateEl.dataset.state = row.state || 'idle';
      entry.unsavedEl.hidden = row.saved !== false;
      entry.browsingEl.hidden = !row.dotBrowsing;
      const time = timeText(row.updatedAt);
      entry.timeEl.hidden = !time;
      if (time) {
        entry.timeEl.dateTime = time.iso;
        entry.timeEl.textContent = time.short;
        entry.timeEl.title = 'Last activity: ' + time.full;
        entry.timeEl.setAttribute('aria-label', entry.timeEl.title);
      }
      const facts = row.modelLabel ? [row.modelLabel] : [];
      if (Number.isFinite(row.turnElapsedMs) && row.turnElapsedMs >= 0) {
        const sec = Math.round(row.turnElapsedMs / 1000);
        const elapsed = sec < 60 ? (sec < 1 ? '<1s' : sec + 's') : Math.floor(sec / 60) + 'm ' + sec % 60 + 's';
        facts.push('Last turn: ' + elapsed);
      }
      entry.modelLine.hidden = !facts.length;
      entry.modelText.textContent = facts.join(' · ');
      entry.browsingEl.textContent = 'Dot browsing' + (row.browserHostname ? ' · ' + row.browserHostname : '');
      entry.badgeEl.title = 'Managed by ' + entry.badgeEl.textContent;
      entry.li.dataset.state = entry.stateEl.dataset.state;
      const sameStatus = { cancelled: 'Turn stopped', completed: 'Reply completed', failed: 'Turn failed' }[row.state];
      if (row.action && row.action !== sameStatus) {
        entry.actionEl.textContent = 'Last activity: ' + row.action;
        entry.actionEl.hidden = false;
      } else {
        entry.actionEl.textContent = '';
        entry.actionEl.hidden = true;
      }

      const primarySpecs = [];
      if (row.embeddedBrowserOpen) {
        primarySpecs.push({ key: 'embedded-browser', label: 'Open Browser tab',
          run: () => api.assistantReveal?.({ id: entry.data.id, revision: entry.data.revision, surface: 'embedded-browser' }) });
      }
      if (row.canStop) {
        primarySpecs.push({
          key: 'stop',
          label: 'Stop',
          run: () => api.assistantStop?.({ id: entry.data.id, revision: entry.data.revision }),
        });
      }
      reconcileButtons(entry.actionsEl, primarySpecs, entry.titleBtn);
      entry.actionsEl.hidden = primarySpecs.length === 0;

      const toolSpecs = [];
       if (row.browserOpen) {
        toolSpecs.push({
          key: 'browser',
          label: 'View isolated browser',
          run: () => api.assistantReveal?.({ id: entry.data.id, revision: entry.data.revision, surface: 'browser' }),
        });
      }
      if (row.terminalOpen) {
        toolSpecs.push({
          key: 'terminal',
          label: 'View terminal',
          run: () => api.assistantReveal?.({ id: entry.data.id, revision: entry.data.revision, surface: 'terminal' }),
        });
      }
      if (row.auditOpen) {
        toolSpecs.push({
          key: 'audit',
          label: 'View audit',
          run: () => api.assistantReveal?.({ id: entry.data.id, revision: entry.data.revision, surface: 'audit' }),
        });
      }
      if (toolSpecs.length === 0 && entry.toolsDetails.contains(document.activeElement)) {
        entry.titleBtn.focus();
      }
      reconcileButtons(entry.toolsList, toolSpecs, entry.titleBtn);
      entry.toolsDetails.hidden = toolSpecs.length === 0;
      entry.toolsSummary.textContent = 'Workspace tools (' + toolSpecs.length + ')';

      const events = Array.isArray(row.recentActivity) ? row.recentActivity.slice(-6).reverse() : [];
      const timelineKey = JSON.stringify(events);
      if (timelineKey !== entry.timelineKey) {
        entry.timelineKey = timelineKey;
        const items = events.map(event => {
          const item = el('li');
          const date = timeText(event.at);
          const stamp = el('time', '', date?.short || '');
          if (date) { stamp.dateTime = date.iso; stamp.title = date.full; }
          item.append(stamp, el('span', '', event.label));
          return item;
        });
        entry.events.replaceChildren(...items);
        entry.activityCaption.textContent = 'Recent activity (' + items.length + ')';
        if (!items.length && entry.activity.contains(document.activeElement)) entry.titleBtn.focus();
        entry.activity.hidden = !items.length;
      }
    }

    function renderRowsOnly() {
      const snap = latestSnapshot;
      const access = snap?.access || {};
      const allRows = Array.isArray(snap?.rows) ? sortRows(snap.rows) : [];
      // An attached writer may use a basename while a catalog chat in the very
      // same directory supplies a disambiguated project label. Pick the most
      // specific safe label from the full snapshot, independent of sort/filter.
      const workspaces = new Map();
      for (const row of allRows) {
        const key = workspaceKey(row);
        const label = row.project || 'Workspace';
        let group = workspaces.get(key);
        if (!group) { group = { label, total: 0 }; workspaces.set(key, group); }
        if (label.length > group.label.length || (label.length === group.label.length && label < group.label)) group.label = label;
        group.total++;
      }
      const titleGroups = new Map();
      for (const [key, group] of workspaces) {
        if (!titleGroups.has(group.label)) titleGroups.set(group.label, []);
        titleGroups.get(group.label).push(key);
      }
      for (const siblings of titleGroups.values()) {
        if (siblings.length === 1) continue;
        siblings.sort().forEach((key, i) => { workspaces.get(key).label += ' · ' + (i + 1); });
      }
      const needle = searchQuery.trim().toLowerCase();
      for (const item of filters) {
        const count = allRows.filter(item.match).length;
        item.count.textContent = String(count);
        item.btn.setAttribute('aria-label', item.title + ': ' + count);
        item.btn.setAttribute('aria-pressed', String(filter === item.key));
      }
      const stateRows = allRows.filter(filters.find(f => f.key === filter).match);
      const filtering = Boolean(needle || filter !== 'all');
      const filteredRows = needle
        ? stateRows.filter(row => {
          const title = String(row.chat || '').toLowerCase();
          const proj = String(row.project || '').toLowerCase();
          return [title, proj, workspaces.get(workspaceKey(row)).label, row.modelLabel, row.action, row.browserHostname,
            row.embeddedBrowserOpen || row.browserOpen ? 'browser' : '', row.terminalOpen ? 'terminal' : '', row.auditOpen ? 'audit' : '']
            .some(value => typeof value === 'string' && value.toLowerCase().includes(needle));
        })
        : stateRows;

      if (railCountEl) {
        if (filtering) {
          railCountEl.textContent = `${filteredRows.length} of ${allRows.length} ${allRows.length === 1 ? 'chat' : 'chats'}`;
        } else {
          railCountEl.textContent = allRows.length ? `${allRows.length} ${allRows.length === 1 ? 'chat' : 'chats'}` : '0 chats';
        }
      }
      if (railSearchStatusEl) {
        if (filtering) {
          railSearchStatusEl.textContent = `Showing ${filteredRows.length} of ${allRows.length} ${allRows.length === 1 ? 'chat' : 'chats'}`;
          railSearchStatusEl.hidden = false;
        } else {
          railSearchStatusEl.textContent = '';
          railSearchStatusEl.hidden = true;
        }
      }

      const showOffCallout = hasLoadedOnce && !access.active && allRows.length === 0;
      if (railOffCalloutEl) {
        railOffCalloutEl.hidden = !showOffCallout;
        if (railOffTextEl && showOffCallout) {
          railOffTextEl.textContent = access.state === 'dormant'
            ? 'Remembered OMP access is waiting for Dot to connect. Manage access in Settings.'
            : 'OMP access is off. Allow OMP access in Settings to see and open Dot-managed chats here.';
        }
      }

      if (emptyEl) {
        if (!hasLoadedOnce) {
          emptyEl.textContent = 'Loading OMP chats…';
          emptyEl.hidden = false;
        } else if (showOffCallout) {
          emptyEl.hidden = true;
        } else if (allRows.length === 0) {
          emptyEl.textContent = 'No active Dot-managed chats. New or opened workspaces appear here; saved chats stay in Sessions.';
          emptyEl.hidden = false;
        } else if (filteredRows.length === 0) {
          emptyEl.textContent = needle ? 'No chats match your search.' : filter === 'waiting' ? 'Nothing needs your attention.' : filter === 'closed' ? 'No chats have a closed turn.' : 'No assistant chats are running.';
          emptyEl.hidden = false;
        } else {
          emptyEl.hidden = true;
        }
      }

      groupHint.hidden = !filteredRows.length;
      if (!listEl) return;
      const focused = listEl.contains(document.activeElement) ? document.activeElement : null;
      const allIds = new Set(allRows.map(row => row.id));
      const allKeys = new Set(allRows.map(workspaceKey));
      const visibleIds = new Set(filteredRows.map(row => row.id));
      const visibleGroups = new Map();
      for (const row of filteredRows) {
        const key = workspaceKey(row);
        if (!visibleGroups.has(key)) visibleGroups.set(key, []);
        visibleGroups.get(key).push(row);
      }
      const filterKey = JSON.stringify([needle, filter]);
      for (const [key, group] of groupNodes) {
        if (filterKey !== lastFilterKey) group.filteredOpen = true;
        if (!visibleGroups.has(key)) group.li.remove();
        if (!allKeys.has(key)) groupNodes.delete(key);
      }
      lastFilterKey = filterKey;
      for (const [id, entry] of rowNodes) {
        if (!visibleIds.has(id)) entry.li.remove();
        if (!allIds.has(id)) rowNodes.delete(id);
      }
      let index = 0;
      for (const [key, rows] of visibleGroups) {
        let group = groupNodes.get(key);
        if (!group) { group = createGroup(key); groupNodes.set(key, group); }
        const { label: title, total } = workspaces.get(key);
        group.name.textContent = title;
        const count = rows.length < total ? rows.length + ' of ' + total : total;
        const summary = [count + (total === 1 ? ' chat' : ' chats')];
        if (rows.some(r => r.requiresHuman)) summary.push('Decision waiting');
        else if (rows.some(r => r.state === 'working')) summary.push('Running');
        group.meta.textContent = summary.join(' · ');
        const identity = title;
        let tint = 0;
        for (let k = 0; k < identity.length; k++) tint = (tint * 31 + identity.charCodeAt(k)) >>> 0;
        group.li.dataset.tint = String(tint % 4);
        setGroupExpanded(group, filtering ? group.filteredOpen : group.expanded);
        rows.forEach((row, i) => {
          let entry = rowNodes.get(row.id);
          if (!entry) {
            entry = createRowEntry(row, allRows.length === 1);
            rowNodes.set(row.id, entry);
          } else updateRowEntry(entry, row);
          if (group.entries.children[i] !== entry.li) group.entries.insertBefore(entry.li, group.entries.children[i] || null);
        });
        if (listEl.children[index] !== group.li) listEl.insertBefore(group.li, listEl.children[index] || null);
        index++;
      }
      if (focused && document.activeElement === document.body) {
        const target = focused.isConnected && !focused.closest('[hidden]') ? focused : railSearchInput || railToggle;
        target?.focus?.({ preventScroll: true });
      }
    }

    function renderSnapshot(snap) {
      latestSnapshot = snap || null;
      const access = snap?.access || {};
      const isAccessActive = Boolean(access.active);

      const accessTransitionKey = `${snap?.profileLabel || ''}|${snap?.scopeReady ? '1' : '0'}|${access.state || ''}|${access.mode || ''}`;
      if (rememberCheckbox) {
        if (accessTransitionKey !== lastAccessKey) {
          rememberCheckbox.checked = access.mode === 'remember';
          lastAccessKey = accessTransitionKey;
        }
        rememberCheckbox.disabled = busyAction || !access.canGrant;
      }

      if (accessCardEl) {
        accessCardEl.dataset.active = String(isAccessActive);
      }

      if (profileEl) {
        profileEl.textContent = snap?.profileLabel || (snap?.scopeReady ? 'Default' : 'Detecting…');
      }
      if (accessStatusEl) {
        accessStatusEl.textContent = formatAccessState(access);
      }
      if (discoveredStatusEl) {
        discoveredStatusEl.textContent = formatDiscovery(snap?.discovered);
      }
      if (lastEndReasonEl) {
        const endReason = access.lastEndReason || '';
        lastEndReasonEl.textContent = endReason ? `Last ended: ${endReason}` : '';
        lastEndReasonEl.hidden = !endReason;
      }
      if (persistWarningEl) {
        const warn = access.persistError || '';
        persistWarningEl.textContent = warn;
        persistWarningEl.hidden = !warn;
      }
      if (grantBtn) {
        grantBtn.disabled = busyAction || !access.canGrant;
        grantBtn.textContent = isAccessActive ? 'Update OMP access…' : 'Allow OMP access';
      }
      if (revokeBtn) {
        revokeBtn.hidden = !access.canRevoke;
        revokeBtn.disabled = busyAction || !access.canRevoke;
      }
      renderRowsOnly();
      if (active) activeProvider()?.syncBounds?.(false);
    }

    async function refreshSnapshot() {
      if (typeof api.assistantSnapshot !== 'function') return;
      const seq = ++fetchSeq;
      try {
        const snap = await api.assistantSnapshot();
        if (seq !== fetchSeq) return;
        if (!snap || typeof snap !== 'object' || snap.status === 'stale' || snap.status === 'unavailable') {
          throw new Error('Snapshot unavailable');
        }
        hasLoadedOnce = true;
        if (railStatusCanRetry) setRailStatus('');
        renderSnapshot(snap);
      } catch {
        if (seq !== fetchSeq) return;
        setRailStatus('Could not refresh OMP chats.', { canRetry: true });
      }
    }

    function scheduleRefresh() {
      if (refreshScheduled) return;
      refreshScheduled = true;
      queueMicrotask(() => {
        refreshScheduled = false;
        void refreshSnapshot();
      });
    }

    async function activate() {
      if (!enabled) return;
      if (active) {
        activeProvider()?.syncBounds?.(true);
        return;
      }
      active = true;
      document.body.classList.add('assistant-active');
      view.hidden = false;
      navButton.classList.add('is-active');
      navButton.setAttribute('aria-current', 'page');
      onActivate();
      updateLayoutMode({ forceRead: true });
      await activeProvider()?.activate?.();
      void refreshSnapshot();
    }

    async function reacquire() {
      if (!enabled || !active) return;
      updateLayoutMode({ forceRead: true });
      await activeProvider()?.activate?.({ reacquire: true });
      void refreshSnapshot();
    }

    async function deactivate({ notify = false } = {}) {
      if (!active && view.hidden) return;
      active = false;
      await activeProvider()?.deactivate?.({ notify: false });
      document.body.classList.remove('assistant-active');
      view.hidden = true;
      navButton.classList.remove('is-active');
      navButton.removeAttribute('aria-current');
      if (notify) onDeactivate();
    }

    function pauseSurface() {
      activeProvider()?.pauseSurface?.();
    }

    function resumeSurface() {
      if (active) {
        updateLayoutMode();
        activeProvider()?.resumeSurface?.();
      }
    }

    function syncBounds(focus = false) {
      if (active) {
        updateLayoutMode();
        activeProvider()?.syncBounds?.(focus);
      }
    }

    function handleProviderState(providerId, next) {
      if (!providerStates.has(providerId)) return;
      const cur = providerStates.get(providerId);
      providerStates.set(providerId, { ...cur, ...next });
      recomputeNav();
      scheduleRefresh();
    }

    function applyProviderState(providerId, rawState) {
      providerMap.get(providerId)?.applyState?.(rawState);
      scheduleRefresh();
    }

    navButton.addEventListener('click', () => { void activate(); });

    if (grantBtn) {
      grantBtn.addEventListener('click', async () => {
        if (busyAction || typeof api.assistantGrant !== 'function') return;
        busyAction = true;
        setAccessInlineStatus('');
        renderSnapshot(latestSnapshot);
        try {
          const mode = rememberCheckbox?.checked ? 'remember' : 'session';
          const customWorkspaces = getCustomWorkspaces?.() || [];
          const res = await api.assistantGrant({ mode, customWorkspaces });
          if (res?.snapshot) {
            hasLoadedOnce = true;
            renderSnapshot(res.snapshot);
          }
          if (res?.status && res.status !== 'ready' && res.status !== 'canceled') {
            setAccessInlineStatus(res.message || 'Could not update OMP access.');
          }
        } catch {
          setAccessInlineStatus('Could not update OMP access.');
        } finally {
          busyAction = false;
          await refreshSnapshot();
        }
      });
    }

    if (revokeBtn) {
      revokeBtn.addEventListener('click', async () => {
        if (busyAction || typeof api.assistantRevoke !== 'function') return;
        busyAction = true;
        setAccessInlineStatus('');
        renderSnapshot(latestSnapshot);
        try {
          const res = await api.assistantRevoke();
          if (res?.snapshot) {
            hasLoadedOnce = true;
            renderSnapshot(res.snapshot);
          }
          if (res?.status && res.status !== 'revoked' && res.status !== 'warning') {
            setAccessInlineStatus(res.message || 'Could not revoke OMP access.');
          }
        } catch {
          setAccessInlineStatus('Could not revoke OMP access.');
        } finally {
          busyAction = false;
          await refreshSnapshot();
        }
      });
    }

    if (railToggle) {
      railToggle.addEventListener('click', () => toggleRail());
    }
    if (railCloseBtn) {
      railCloseBtn.addEventListener('click', () => toggleRail());
    }
    if (railSearchInput) {
      railSearchInput.addEventListener('input', () => {
        searchQuery = railSearchInput.value || '';
        renderRowsOnly();
      });
    }
    if (railRetryBtn) {
      railRetryBtn.addEventListener('click', () => { void refreshSnapshot(); });
    }
    if (railSettingsBtn) {
      railSettingsBtn.addEventListener('click', () => { onOpenSettings('ai-assistant', railSettingsBtn); });
    }

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (active) updateLayoutMode();
      });
      ro.observe(view);
      if (rail) ro.observe(rail);
    }

    if (typeof api.onAssistantChanged === 'function') {
      api.onAssistantChanged(() => scheduleRefresh());
    }

    async function init() {
      if (rememberCheckbox) rememberCheckbox.checked = false;
      for (const ctrl of providerMap.values()) {
        await ctrl.init?.();
      }
      recomputeNav();
      void refreshSnapshot();
    }

    return {
      init,
      isActive: () => active,
      isEnabled: () => enabled,
      activate,
      reacquire,
      deactivate,
      pauseSurface,
      resumeSurface,
      syncBounds,
      handleProviderState,
      applyProviderState,
      refreshSnapshot,
    };
  };
})();
