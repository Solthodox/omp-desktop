window.createSessionSearch = function ({ search, canOpen, onOpen }) {
  const trigger = document.getElementById('search-chats');
  const dialog = document.getElementById('search-chats-dialog');
  const input = document.getElementById('session-search-query');
  const status = document.getElementById('session-search-status');
  const results = document.getElementById('session-search-results');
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
    dialog.close();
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
    label(button, 'search-title', hit.row.title || 'Untitled chat');
    label(button, 'search-context', hit.row.cwd || 'Project unavailable');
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
    const visible = () => serial === current && dialog.open;
    try {
      const response = await search({ query: text, ...(next && { cursor: next }) });
      if (!visible()) return;
      if (response.status === 'ready') {
        let firstNew;
        for (const hit of response.hits) {
          const button = addHit(hit, text);
          firstNew ??= button;
        }
        count += response.hits.length;
        cursor = response.nextCursor;
        more.hidden = more.disabled = !cursor;
        const summary = count ? `${count} ${count === 1 ? 'match' : 'matches'}.` : 'No matches found.';
        status.textContent = summary +
          `${cursor ? ' More saved chats can be searched.' : ''}` +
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
    if (dialog.open) return;
    input.value = '';
    reset('Search titles and saved messages in this profile.');
    dialog.showModal();
  });
  input.addEventListener('input', () => {
    reset('Search titles and saved messages in this profile.');
    query = input.value.trim();
    if (query) timer = setTimeout(() => void run(), 200);
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || timer === undefined) return;
    event.preventDefault();
    void run();
  });
  more.addEventListener('click', () => { if (cursor && !more.disabled) void run(cursor); });
  document.getElementById('session-search-close').addEventListener('click', close);
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    close();
  }, { capture: true });
  dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
  return {
    setEnabled(enabled) { trigger.disabled = !enabled; },
    invalidate() {
      if (!dialog.open) return;
      input.value = '';
      reset('Sessions changed. Search again.');
      input.focus();
    },
    matches(text, query) {
      const normalize = value => value.trim().replace(/\s+/gu, ' ').toLowerCase();
      return text !== 'Sensitive preview withheld.' && normalize(text).includes(normalize(query));
    },
  };
};
