window.createFileMentions = function createFileMentions({ editor, complete }) {
  const box = document.getElementById('file-mentions');
  const scopesEl = document.getElementById('file-mention-scopes');
  const list = document.getElementById('file-mention-results');
  const status = document.getElementById('file-mention-count');
  let scope, scopeKey, timer, serial = 0, token, items = [], focused = 0, composing = false;
  let pending = false;
  let activeScope = 'all';
  let lastCounts = {};

  const SCOPE_DEFS = [
    { id: 'all', label: 'All' },
    { id: 'files', label: 'Files' },
    { id: 'git', label: 'Git' },
    { id: 'chat', label: 'Chats' },
    { id: 'mcp', label: 'MCP' },
    { id: 'models', label: 'Models' },
  ];

  const CATEGORY_ICON_PATHS = {
    files: '<path d="M6 2h7l5 5v15a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z"/><path d="M13 2v6h6"/>',
    git: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M6 8.5v7M18 8.5a6 6 0 0 1-6 6H8.5"/>',
    chat: '<path d="M4 5h16v11H8l-4 4V5z"/>',
    mcp: '<rect x="3" y="4" width="18" height="6" rx="1.5"/><rect x="3" y="14" width="18" height="6" rx="1.5"/><circle cx="7" cy="7" r="1"/><circle cx="7" cy="17" r="1"/>',
    models: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M9 9h6v6H9z"/>',
  };

  function makeCategoryIcon(category) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', `mention-row-icon mention-cat-${category || 'files'}`);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = CATEGORY_ICON_PATHS[category] || CATEGORY_ICON_PATHS.files;
    return svg;
  }

  function renderScopeBar(selectedScope) {
    if (!scopesEl) return;
    scopesEl.replaceChildren();
    for (const def of SCOPE_DEFS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'tab';
      btn.className = 'mention-scope-pill';
      btn.ariaSelected = String(def.id === selectedScope);
      const count = def.id === 'all' ? null : lastCounts[def.id];
      btn.textContent = count > 0 ? `${def.label} ${count}` : def.label;
      btn.addEventListener('pointerdown', event => event.preventDefault());
      btn.addEventListener('click', () => {
        activeScope = def.id;
        void runQuery(token, true);
      });
      scopesEl.append(btn);
    }
  }

  function invalidate() {
    ++serial;
    clearTimeout(timer);
    token = undefined;
    pending = false;
    items = [];
    activeScope = 'all';
    box.hidden = true;
    list.replaceChildren();
    if (scopesEl) scopesEl.replaceChildren();
    status.textContent = '';
    if (editor.getAttribute('aria-activedescendant')?.startsWith('file-mention-'))
      editor.removeAttribute('aria-activedescendant');
  }

  function caretToken() {
    const end = editor.selectionEnd;
    if (editor.selectionStart !== end || (editor.value[end] && !/\s/u.test(editor.value[end]))) return;
    const match = /(?:^|\s)@([^\s@"']*)$/u.exec(editor.value.slice(0, end));
    if (!match || match[1].length > 120) return;
    const body = match[1];
    // Refuse parent traversal, absolute/home paths, backslashes, and the secrets `@s:` namespace.
    if (/^(?:\/|~)|(?:^|\/)\.\.(?:\/|$)|\\/u.test(body)) return;
    if (/^s:/iu.test(body)) return;
    if (body.includes(':') && !/^(?:git|chat|mcp|m):/iu.test(body)) return;
    return { start: end - body.length - 1, end, query: body };
  }

  function same(a, b) { return a && b && a.start === b.start && a.end === b.end && a.query === b.query; }

  function select(index) {
    if (!list.children.length) return;
    focused = index;
    for (const [i, item] of Array.from(list.children).entries()) item.ariaSelected = String(i === focused);
    const item = list.children[focused];
    if (item) {
      editor.setAttribute('aria-activedescendant', item.id);
      item.scrollIntoView({ block: 'nearest' });
    }
  }

  function insert(index) {
    if (!scope || !same(token, caretToken()) || !items[index]) { invalidate(); return; }
    const chosen = items[index];
    if (chosen.isShortcut) {
      // Drill into `@git:`, `@chat:`, `@mcp:`, or `@m:` without closing the palette.
      const replacement = chosen.insertText;
      editor.setRangeText(replacement, token.start, token.end, 'end');
      editor.focus();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const replacement = `${chosen.insertText} `;
    if (editor.value.length - (token.end - token.start) + replacement.length > editor.maxLength) {
      status.textContent = 'This mention would make the prompt too long.';
      return;
    }
    editor.setRangeText(replacement, token.start, token.end, 'end');
    invalidate();
    editor.focus();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }

  async function runQuery(next, immediate = false) {
    if (!next || !scope) return;
    const request = ++serial;
    clearTimeout(timer);
    // The caret token changes immediately. Never insert an old option into it
    // during the debounce or while the new scope is still loading.
    pending = true;
    items = [];
    list.replaceChildren();
    if (editor.getAttribute('aria-activedescendant')?.startsWith('file-mention-'))
      editor.removeAttribute('aria-activedescendant');
    if (!box.hidden) status.textContent = 'Finding mentions…';
    const exec = async () => {
      try {
        const result = await complete({ ...scope, query: next.query, scope: activeScope });
        if (request !== serial || !same(next, caretToken()) || document.activeElement !== editor) return;
        pending = false;
        if (result?.status !== 'ready') { invalidate(); return; }
        // Support both unified `{ items, counts, scope }` and legacy `{ files }` responses.
        if (Array.isArray(result.items)) {
          items = result.items;
          lastCounts = result.counts || {};
          renderScopeBar(result.scope || activeScope);
        } else if (Array.isArray(result.files)) {
          items = result.files.map(file => {
            const quote = file.relative.includes('"') ? "'" : '"';
            return {
              id: `file:${file.relative}`,
              category: 'files',
              label: file.relative,
              detail: '',
              badge: 'FILE',
              insertText: `@${quote}./${file.relative}${quote}`,
            };
          });
          lastCounts = { files: items.length };
          renderScopeBar('files');
        } else {
          invalidate();
          return;
        }
        list.replaceChildren();
        for (const [index, entry] of items.entries()) {
          const option = document.createElement('li');
          option.id = `file-mention-${index}`;
          option.setAttribute('role', 'option');
          option.className = 'mention-option';
          const icon = makeCategoryIcon(entry.category);
          const textWrap = document.createElement('span');
          textWrap.className = 'mention-option-text';
          const labelEl = document.createElement('span');
          labelEl.className = 'mention-option-label';
          labelEl.textContent = entry.label;
          textWrap.append(labelEl);
          if (entry.detail) {
            const detailEl = document.createElement('span');
            detailEl.className = 'mention-option-detail';
            detailEl.textContent = entry.detail;
            textWrap.append(detailEl);
          }
          const badgeEl = document.createElement('span');
          badgeEl.className = `mention-option-badge mention-cat-${entry.category || 'files'}`;
          badgeEl.textContent = entry.badge || 'FILE';
          option.append(icon, textWrap, badgeEl);
          option.addEventListener('pointerdown', event => event.preventDefault());
          option.addEventListener('click', () => insert(index));
          list.append(option);
        }
        box.hidden = false;
        status.textContent = items.length
          ? `${items.length} suggestion${items.length !== 1 ? 's' : ''}. Tab to switch category.`
          : 'No matching mentions in this category.';
        if (items.length) select(0);
      } catch { if (request === serial) invalidate(); }
    };
    if (immediate) void exec();
    else timer = setTimeout(exec, 90);
  }

  function update() {
    const next = scope && !editor.disabled && !composing && document.activeElement === editor && caretToken();
    if (same(token, next)) return;
    if (!next) { invalidate(); return; }
    if (!token) activeScope = 'all';
    token = next;
    void runQuery(next, false);
  }

  for (const event of ['input', 'click', 'select', 'focus']) editor.addEventListener(event, update);
  editor.addEventListener('blur', invalidate);
  editor.addEventListener('compositionstart', () => { composing = true; invalidate(); });
  editor.addEventListener('compositionend', () => { composing = false; update(); });
  document.addEventListener('selectionchange', () => { if (document.activeElement === editor) update(); });
  editor.addEventListener('keydown', event => {
    if (box.hidden || composing || event.isComposing) return;
    if (event.key === 'Escape') {
      invalidate();
    } else if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey && token && !token.query.includes(':')) {
      // Cycle scope pills on Tab when not locked to an explicit `@namespace:`.
      const idx = SCOPE_DEFS.findIndex(d => d.id === activeScope);
      const step = event.shiftKey ? -1 : 1;
      activeScope = SCOPE_DEFS[(idx + step + SCOPE_DEFS.length) % SCOPE_DEFS.length].id;
      void runQuery(token, true);
    } else if (pending && event.key === 'Enter' && !event.shiftKey && !event.altKey) {
      // Keep Enter in the visible picker instead of submitting a partial token.
    } else if (!items.length) {
      return;
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      select((focused + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      insert(focused);
    } else {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true });

  return { invalidate, visible: () => !box.hidden, setScope(next) {
    const key = next?.handle ?? next?.owner;
    if (key === scopeKey) return;
    scope = next;
    scopeKey = key;
    invalidate();
  } };
};
