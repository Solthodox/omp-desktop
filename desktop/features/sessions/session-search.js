window.createSessionSearch = function ({ search, canOpen, onOpen }) {
  const trigger = document.getElementById('search-chats');
  const panel = document.getElementById('sessions-search');
  const input = document.getElementById('sessions-inline-search');
  const status = document.getElementById('sessions-inline-status');
  const results = document.getElementById('sessions-inline-results');
  const more = document.getElementById('session-search-more');
  let serial = 0, timer, query, cursor, requested = false, count = 0;

  function reset(message) {
    ++serial;
    clearTimeout(timer);
    timer = query = cursor = undefined;
    count = 0;
    more.hidden = true;
    more.disabled = true;
    results.replaceChildren();
    status.textContent = message;
    if (requested) {
      requested = false;
      void search({ query: '' }).catch(() => {});
    }
  }

  function close() {
    reset('');
    input.value = '';
    panel.hidden = true;
    trigger.ariaExpanded = 'false';
    trigger.focus({ preventScroll: true });
  }

  function label(parent, className, value) {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = value;
    parent.append(span);
  }

  function addHit(hit, searchQuery) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.searchSessionId = hit.row.id;
    button.dataset.matchKind = hit.kind;
    const title = hit.row.title || 'Untitled chat';
    button.title = [title, hit.row.cwd, hit.snippet].filter(Boolean).join('\n');
    label(button, 'search-title', title);
    label(button, 'search-context', hit.row.cwd?.split('/').filter(Boolean).slice(-2).join('/') || hit.row.cwd || 'Project unavailable');
    if (hit.snippet) label(button, 'search-snippet', hit.snippet);
    button.addEventListener('click', () => {
      if (!canOpen()) {
        status.textContent = 'Wait for this chat to settle before opening a saved result.';
        return;
      }
      close();
      onOpen(hit.row, { query: searchQuery, ...(hit.entryId && { entryId: hit.entryId }) });
    });
    item.append(button);
    results.append(item);
    return button;
  }

  async function run(next) {
    clearTimeout(timer);
    timer = undefined;
    const current = ++serial, text = query;
    requested = true;
    const wasMore = document.activeElement === more;
    more.disabled = true;
    status.textContent = 'Searching saved chats…';
    const visible = () => serial === current && !panel.hidden;
    try {
      const response = await search({ query: text, ...(next && { cursor: next }) });
      if (!visible()) return;
      if (response.status === 'ready' && Array.isArray(response.hits)) {
        let firstNew;
        for (const hit of response.hits) {
          const button = addHit(hit, text);
          firstNew ??= button;
        }
        count += response.hits.length;
        cursor = response.nextCursor;
        more.hidden = more.disabled = !cursor;
        const summary = count ? `${count} ${count === 1 ? 'match' : 'matches'}.` : cursor ? 'No matches yet.' : 'No matches found.';
        status.textContent = summary +
          `${cursor ? ' More chats available.' : ''}` +
          `${response.skipped ? ` Skipped ${response.skipped} unreadable or unavailable ${response.skipped === 1 ? 'chat' : 'chats'}.` : ''}`;
        if (wasMore && (document.activeElement === more || document.activeElement === document.body)) {
          (cursor ? more : firstNew ?? input).focus();
        }
        return;
      }
      status.textContent = response.message || 'Saved-chat search is unavailable. Refresh sessions and retry.';
    } catch {
      if (!visible()) return;
      status.textContent = 'Could not search saved chats. Refresh sessions and retry.';
    }
    cursor = undefined;
    count = 0;
    results.replaceChildren();
    more.hidden = true;
  }

  trigger.addEventListener('click', () => {
    if (!panel.hidden) return close();
    panel.hidden = false;
    trigger.ariaExpanded = 'true';
    input.focus();
  });
  input.addEventListener('input', () => {
    reset('');
    query = input.value.trim();
    if (query) timer = setTimeout(() => void run(), 200);
  });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.repeat || event.key !== 'Enter') return;
    event.preventDefault();
    if (timer !== undefined) void run();
    else results.querySelector('button')?.click();
  });
  more.addEventListener('click', () => { if (cursor && !more.disabled) void run(cursor); });
  document.getElementById('sessions-inline-search-close').addEventListener('click', close);
  panel.addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const stops = [input, ...results.querySelectorAll('button')];
    if (!more.hidden && !more.disabled) stops.push(more);
    const index = stops.indexOf(document.activeElement);
    if (index < 0 || stops.length === 1) return;
    event.preventDefault();
    stops[Math.max(0, Math.min(stops.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))].focus();
  });
  return {
    setEnabled(enabled) { trigger.disabled = !enabled; },
    invalidate() {
      if (panel.hidden) return;
      const focused = panel.contains(document.activeElement);
      input.value = '';
      reset('Sessions changed. Search again.');
      if (focused) input.focus({ preventScroll: true });
    },
    matches(text, query) {
      const normalize = value => value.trim().replace(/\s+/gu, ' ').toLowerCase();
      return normalize(text).includes(normalize(query));
    },
  };
};
