/* Desktop-owned work only. This page can reveal an existing owner; it cannot execute a task. */
(function (scope) {
  'use strict';
  const groups = ['decision', 'run', 'outcome'];
  const sections = { decision: 'Needs you', run: 'In progress', outcome: 'Recently finished' };
  const labels = { waiting: 'Waiting for you', running: 'Running', succeeded: 'Completed', failed: 'Failed', cancelled: 'Cancelled', unknown: 'Unconfirmed' };
  const stateLabel = row => row.kind === 'run' && row.state === 'waiting' ? 'Queued' : labels[row.state];
  const sources = { question: 'Question', form: 'Input request', approval: 'Confirmation', plan: 'Plan', chat: 'Conversation', agent: 'Subagent' };
  const icons = { question: 'chat', form: 'edit', approval: 'shield', plan: 'plan', chat: 'chat', agent: 'layers' };
  const actions = { question: 'Answer in chat', form: 'Open request', approval: 'Review request', plan: 'Review plan', chat: 'Open chat', agent: 'Open agent chat' };
  const matches = (value, map) => typeof value === 'string' && Object.hasOwn(map, value);
  const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
  const label = (value, length) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, length).trim() : '';

  function records(snapshot) {
    if (!snapshot || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 || !Array.isArray(snapshot.rows)) return null;
    const rows = [], ids = new Set();
    for (const item of snapshot.rows.slice(0, 1024)) {
      if (!item || !safeId(item.id) || ids.has(item.id) || !Number.isSafeInteger(item.revision) || item.revision < 0 ||
          !groups.includes(item.kind) || !matches(item.source, sources) || !matches(item.state, labels)) continue;
      ids.add(item.id);
      rows.push({ id: item.id, revision: item.revision, kind: item.kind, source: item.source, state: item.state,
        title: label(item.title, 240) || sources[item.source], chat: label(item.chat, 120) || 'Chat',
        project: label(item.project, 120) || 'Workspace', canReveal: item.canReveal === true,
        updatedAt: Number.isFinite(item.updatedAt) && item.updatedAt > 0 && item.updatedAt < 8640000000000000 ? item.updatedAt : 0 });
    }
    return { revision: snapshot.revision, rows, limited: Boolean(snapshot.limited) || snapshot.rows.length > 1024,
      profileLabel: label(snapshot.profileLabel || snapshot.scopeLabel, 100) };
  }

  function lens(rows, tab, query) {
    const search = query.toLowerCase().trim();
    return rows.filter(row =>
      (tab !== 'inbox' || row.kind === 'decision') && (tab !== 'runs' || row.kind !== 'decision') &&
      (!search || [row.title, row.project, row.chat, sources[row.source], stateLabel(row)]
        .some(value => value.toLowerCase().includes(search))));
  }

  function create({ root, badge, api, onReturn, getProfileLabel }) {
    const doc = root.ownerDocument;
    let opened = false, disposed = false, scheduled = false, inFlight = false, dirty = false;
    let scopeEpoch = 0, requestEpoch = 0, viewEpoch = 0, snapshot = null, failure = false;
    let tab = 'overview', query = '', expanded = null, revealing = null, unsubscribe, initialized = false;
    const h = (tag, cls, text) => {
      const node = doc.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    };
    function svg(name) {
      const icon = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      icon.setAttribute('class', 'mc-icon'); icon.setAttribute('aria-hidden', 'true'); icon.setAttribute('focusable', 'false');
      const use = doc.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-' + name); icon.append(use); return icon;
    }
    function button(cls, text, iconName) {
      const btn = h('button', cls); btn.type = 'button';
      if (iconName) btn.append(svg(iconName)); if (text) btn.append(h('span', '', text));
      return btn;
    }
    const shell = h('div', 'mc-shell'), header = h('header', 'mc-header'), lead = h('div', 'mc-heading-block');
    const eyebrow = h('div', 'mc-eyebrow'); eyebrow.append(svg('workspace'), h('span', '', 'Workspace'));
    const title = h('h1', 'mc-heading', 'Mission Control'); title.tabIndex = -1;
    const context = h('p', 'mc-context');
    const back = button('mc-return', 'Return to chat', 'back');
    back.addEventListener('click', () => { if (opened) onReturn?.(); });
    lead.append(eyebrow, title, context); header.append(lead, back);
    const summary = h('div', 'mc-summary'), counts = {};
    for (const [key, name, icon] of [['decision', 'Needs you', 'shield'], ['run', 'In progress', 'bolt'], ['outcome', 'Finished', 'archive']]) {
      const tile = h('div', 'mc-metric mc-metric-' + key);
      const n = h('strong', 'mc-metric-number', '–'); counts[key] = n;
      const caption = h('span', 'mc-metric-caption'); caption.append(svg(icon), h('span', '', name));
      tile.append(caption, n); summary.append(tile);
    }
    const toolbar = h('div', 'mc-toolbar'), tabs = h('div', 'mc-tabs'); tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', 'View');
    const tabEls = {};
    for (const [key, name] of [['overview', 'Overview'], ['inbox', 'Inbox'], ['runs', 'Runs']]) {
      const btn = button('mc-tab', name); btn.dataset.mcFilter = key; tabEls[key] = btn;
      btn.addEventListener('click', () => { tab = key; expanded = null; render(); }); tabs.append(btn);
    }
    const searchBox = h('label', 'mc-searchbox'), search = h('input', 'mc-search');
    search.type = 'search'; search.placeholder = 'Find a project, chat or task…'; search.maxLength = 200;
    search.setAttribute('aria-label', 'Search Mission Control'); searchBox.append(svg('search'), search);
    search.addEventListener('input', () => { query = search.value.slice(0, 200); render(); });
    toolbar.append(tabs, searchBox);
    const notice = h('p', 'mc-notice'); notice.setAttribute('role', 'status'); notice.setAttribute('aria-live', 'polite');
    const limit = h('p', 'mc-limit', 'Showing a limited set of recent items. Pending decisions take priority.');
    const empty = h('div', 'mc-empty'), emptyIcon = h('span', 'mc-empty-icon'); emptyIcon.append(svg('compass'));
    const emptyTitle = h('strong', 'mc-empty-title'), emptyText = h('p', 'mc-empty-text');
    const retry = button('mc-retry', 'Try again', 'refresh');
    retry.addEventListener('click', () => invalidate());
    empty.append(emptyIcon, emptyTitle, emptyText, retry);
    const board = h('div', 'mc-board');
    const section = {};
    for (const key of groups) {
      const pane = h('section', 'mc-section'); pane.dataset.mcSection = key;
      const labelNode = h('span', 'mc-section-name', sections[key]), total = h('span', 'mc-total', '0'), head = h('h2', 'mc-section-heading');
      const rows = h('ul', 'mc-list'); rows.id = 'mc-list-' + key;
      rows.setAttribute('aria-label', sections[key]);
      let toggle;
      if (key === 'outcome') {
        toggle = button('mc-section-toggle', null);
        toggle.setAttribute('aria-controls', rows.id); toggle.append(svg('forward'), labelNode, total);
        toggle.addEventListener('click', () => { finishedOpen = !finishedOpen; render(); });
        head.append(toggle);
      } else { head.append(labelNode, total); }
      pane.append(head, rows); board.append(pane); section[key] = { pane, rows, total, toggle };
    }
    let finishedOpen = false;
    const footer = h('p', 'mc-footnote'); footer.append(svg('eye'), h('span', '', 'Only chats held open by Desktop appear here. Decisions stay in the original chat.'));
    shell.append(header, summary, toolbar, notice, limit, board, empty, footer);
    const cards = new Map();
    const resetNotice = () => { notice.textContent = ''; };
    function makeCard(id) {
      const li = h('li', 'mc-row'); li.dataset.mcRow = id;
      const identity = h('span', 'mc-source-icon');
      const body = h('div', 'mc-row-body'), titleLine = h('div', 'mc-row-titleline');
      const name = h('strong', 'mc-row-title'), state = h('span', 'mc-row-state'), crumb = h('div', 'mc-row-crumb');
      const project = h('span', 'mc-project'), chat = h('span', 'mc-chat');
      crumb.append(svg('folder'), project, h('span', 'mc-dot', '·'), chat);
      titleLine.append(name, state); body.append(titleLine, crumb);
      const controls = h('div', 'mc-row-controls'), reveal = button('mc-reveal', null);
      const revealLabel = h('span'); reveal.dataset.mcAction = 'reveal'; reveal.append(revealLabel, svg('forward'));
      const info = button('mc-detail-toggle', null, 'more'); info.dataset.mcAction = 'details';
      controls.append(reveal, info);
      const more = h('dl', 'mc-details'); more.hidden = true;
      const fields = ['Source', 'Status', 'Last update'].map(text => {
        const group = h('div'), val = h('dd'); group.append(h('dt', '', text), val); more.append(group); return val;
      });
      const card = { li, name, identity, state, project, chat, reveal, revealLabel, info, more, fields, row: null };
      li.append(identity, body, controls, more);
      reveal.addEventListener('click', () => { void revealRow(card); });
      info.addEventListener('click', () => { expanded = expanded === id ? null : id; render(); });
      return card;
    }
    function fill(card, row) {
      const old = card.row; card.row = row;
      if (!old || old.revision !== row.revision) {
        card.li.dataset.state = row.kind === 'run' && row.state === 'waiting' ? 'queued' : row.state;
        card.name.textContent = row.title; card.state.textContent = stateLabel(row);
        card.chat.textContent = row.chat; card.project.textContent = row.project;
        if (!old || old.source !== row.source) card.identity.replaceChildren(svg(icons[row.source]));
        card.fields[0].textContent = sources[row.source]; card.fields[1].textContent = stateLabel(row);
        card.fields[2].textContent = row.updatedAt ? new Date(row.updatedAt).toLocaleString(undefined, { month:'short', day:'numeric', hour:'2-digit', minute:'2-digit' }) : 'Not reported';
      }
      const action = !row.canReveal ? 'Chat unavailable' : row.kind === 'outcome' ? 'View in chat' : actions[row.source];
      card.revealLabel.textContent = revealing === row.id ? 'Opening…' : action;
      // aria-disabled retains keyboard focus on a row while its IPC is in flight.
      card.reveal.disabled = !row.canReveal; card.reveal.setAttribute('aria-disabled', String(!row.canReveal || Boolean(revealing)));
      card.reveal.setAttribute('aria-label', action + ': ' + row.title);
      card.info.setAttribute('aria-label', 'Details: ' + row.title);
      card.info.title = 'Task details'; card.info.setAttribute('aria-expanded', String(expanded === row.id)); card.more.hidden = expanded !== row.id;
    }
    async function revealRow(card) {
      if (!opened || disposed || revealing || !card.row?.canReveal || !api?.missionReveal) return;
      const { id, revision } = card.row, epoch = viewEpoch;
      revealing = id; resetNotice(); render();
      let result;
      try { result = await api.missionReveal({ id, revision }); } catch {}
      if (disposed || !opened || epoch !== viewEpoch) return;
      revealing = null;
      notice.textContent = result?.status === 'revealed' ? 'Opened the original chat.' :
        result?.status === 'stale' ? 'This item changed or is no longer pending.' : 'The original chat is no longer available.';
      render(); invalidate();
    }
    function updateBadge() {
      if (!badge) return;
      const count = snapshot?.rows.filter(row => row.kind === 'decision' && row.state === 'waiting').length || 0;
      badge.hidden = !count; badge.textContent = count > 99 ? '99+' : count ? String(count) : '';
      badge.setAttribute('aria-label', count + ' pending ' + (count === 1 ? 'decision' : 'decisions'));
    }
    function render() {
      updateBadge();
      if (!opened || disposed) return;
      const rows = snapshot?.rows || [], visible = lens(rows, tab, query);
      const profile = snapshot?.profileLabel || label(getProfileLabel?.(), 100);
      context.textContent = profile ? 'Live work in ' + profile : 'Live work in the selected profile';
      for (const key of Object.keys(tabEls)) tabEls[key].setAttribute('aria-pressed', String(tab === key));
      for (const key of groups) {
        counts[key].textContent = snapshot ? String(rows.filter(row => row.kind === key).length) : '–';
      }
      limit.hidden = !snapshot?.limited;
      const previousFocus = doc.activeElement, hadFocus = previousFocus && board.contains(previousFocus);
      const scroll = root.scrollTop;
      const kept = new Set();
      for (const key of groups) {
        const block = section[key], filtered = visible.filter(row => row.kind === key);
        // Keep projects and chats contiguous; stable sort preserves native arrival order within each.
        filtered.sort((a, b) => key === 'outcome' ? b.updatedAt - a.updatedAt :
          a.project.localeCompare(b.project) || a.chat.localeCompare(b.chat));
        block.total.textContent = String(filtered.length);
        block.pane.hidden = !filtered.length;
        const show = key !== 'outcome' || finishedOpen || Boolean(query.trim());
        block.rows.hidden = !show; block.toggle?.setAttribute('aria-expanded', String(show));
        if (!show) continue;
        let cursor = block.rows.firstElementChild;
        for (const row of filtered) {
          kept.add(row.id);
          let card = cards.get(row.id);
          if (!card) { card = makeCard(row.id); cards.set(row.id, card); }
          fill(card, row);
          if (card.li !== cursor) block.rows.insertBefore(card.li, cursor);
          cursor = card.li.nextElementSibling;
        }
      }
      for (const [id, card] of cards) if (!kept.has(id)) { card.li.remove(); cards.delete(id); if (expanded === id) expanded = null; }
      if (hadFocus && !board.contains(doc.activeElement)) {
        (board.contains(previousFocus) && !previousFocus.disabled ? previousFocus : search).focus({ preventScroll: true });
      }
      if (Number.isFinite(scroll) && root.scrollTop !== scroll) root.scrollTop = scroll;
      empty.hidden = Boolean(visible.length); retry.hidden = !failure;
      if (!empty.hidden) {
        const error = failure && !snapshot;
        emptyTitle.textContent = error ? 'Mission Control unavailable' : !snapshot ? 'Reading activity…' : query.trim() ? 'No matching items' : tab === 'inbox' ? 'Nothing needs your input' : 'No tracked work yet';
        emptyText.textContent = error ? 'Could not read this profile’s Desktop activity.' : !snapshot ? 'Checking retained Desktop chats.' : query.trim() ? 'Try another project, chat or task name.' : tab === 'inbox' ? 'Questions and confirmations appear here when a chat needs you.' : 'Start work in an OMP Desktop chat. Its activity will appear here.';
      }
    }
    async function drain() {
      scheduled = false;
      if (disposed || inFlight || !dirty) return;
      inFlight = true; dirty = false;
      const epoch = scopeEpoch, ticket = requestEpoch; let next;
      try { next = records(await api?.missionSnapshot?.()); } catch {}
      if (!disposed && epoch === scopeEpoch && ticket === requestEpoch) {
        // A late or malformed snapshot cannot authorize a stale button.
        if (!snapshot || !next || next.revision >= snapshot.revision) {
          failure = !next; snapshot = next || null; render();
        }
      }
      inFlight = false;
      if (dirty && !disposed) schedule();
    }
    function schedule() { if (!scheduled && !inFlight) { scheduled = true; queueMicrotask(drain); } }
    function invalidate() { if (!disposed) { dirty = true; ++requestEpoch; schedule(); } }
    function close() {
      ++viewEpoch; opened = false; root.hidden = true; revealing = null; resetNotice();
    }
    function resetScope() {
      ++scopeEpoch; ++viewEpoch; ++requestEpoch; dirty = false;
      snapshot = null; failure = false; revealing = null; expanded = null; finishedOpen = false;
      query = ''; tab = 'overview'; search.value = ''; resetNotice(); shell.remove();
      cards.clear(); for (const key of groups) section[key].rows.replaceChildren();
      if (opened) root.replaceChildren(shell);
      render();
    }
    function open() {
      if (disposed) return;
      if (!initialized || !root.contains(shell)) { root.replaceChildren(shell); initialized = true; }
      if (!opened) { opened = true; ++viewEpoch; }
      root.hidden = false; render(); title.focus({ preventScroll: true }); invalidate();
    }
    const keydown = event => {
      if (!opened || event.defaultPrevented || event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault(); event.stopPropagation();
      if (query) { query = ''; search.value = ''; render(); search.focus(); }
      else if (expanded) { const former = cards.get(expanded); expanded = null; render(); former?.info.focus(); }
      else onReturn?.();
    };
    root.addEventListener('keydown', keydown);
    unsubscribe = api?.onMissionChanged?.(invalidate);
    invalidate();
    return { open, close, invalidate, resetScope,
      dispose() {
        if (disposed) return;
        disposed = true; ++scopeEpoch; close();
        if (typeof unsubscribe === 'function') unsubscribe();
        root.removeEventListener('keydown', keydown); root.replaceChildren(); cards.clear();
        snapshot = null; updateBadge();
      },
    };
  }

  const exported = { create };
  if (typeof module === 'object' && module.exports) module.exports = exported;
  if (scope) scope.ompMissionControl = exported;
})(typeof window === 'object' ? window : null);
