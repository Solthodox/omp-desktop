window.createFileMentions = function createFileMentions({ editor, complete }) {
  const box = document.getElementById('file-mentions');
  const list = document.getElementById('file-mention-results');
  const status = document.getElementById('file-mention-count');
  let scope, scopeKey, timer, serial = 0, token, files = [], focused = 0, composing = false;

  function invalidate() {
    ++serial;
    clearTimeout(timer);
    token = undefined;
    files = [];
    box.hidden = true;
    list.replaceChildren();
    status.textContent = '';
    if (editor.getAttribute('aria-activedescendant')?.startsWith('file-mention-'))
      editor.removeAttribute('aria-activedescendant');
  }

  function caretToken() {
    const end = editor.selectionEnd;
    if (editor.selectionStart !== end || (editor.value[end] && !/\s/u.test(editor.value[end]))) return;
    const match = /(?:^|\s)@([^\s@"']*)$/u.exec(editor.value.slice(0, end));
    if (!match || match[1].length > 120 || /^(?:\/|~)|(?:^|\/)\.\.(?:\/|$)|[:\\]/u.test(match[1])) return;
    return { start: end - match[1].length - 1, end, query: match[1] };
  }

  function same(a, b) { return a && b && a.start === b.start && a.end === b.end && a.query === b.query; }

  function select(index) {
    focused = index;
    for (const [i, item] of Array.from(list.children).entries()) item.ariaSelected = String(i === focused);
    const item = list.children[focused];
    editor.setAttribute('aria-activedescendant', item.id);
    item.scrollIntoView({ block: 'nearest' });
  }

  function insert(index) {
    if (!scope || !same(token, caretToken()) || !files[index]) { invalidate(); return; }
    const relative = files[index].relative;
    const quote = relative.includes('"') ? "'" : '"';
    const replacement = `@${quote}./${relative}${quote} `;
    if (editor.value.length - (token.end - token.start) + replacement.length > editor.maxLength) {
      status.textContent = 'This file reference would make the prompt too long.';
      return;
    }
    editor.setRangeText(replacement, token.start, token.end, 'end');
    invalidate();
    editor.focus();
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function update() {
    const next = scope && !editor.disabled && !composing && document.activeElement === editor && caretToken();
    if (same(token, next)) return;
    invalidate();
    if (!next) return;
    token = next;
    const request = serial;
    timer = setTimeout(async () => {
      try {
        const result = await complete({ ...scope, query: next.query });
        if (request !== serial || !same(next, caretToken()) || document.activeElement !== editor) return;
        if (result.status !== 'ready') { invalidate(); return; }
        files = result.files;
        for (const [index, file] of files.entries()) {
          const option = document.createElement('li');
          option.id = `file-mention-${index}`;
          option.setAttribute('role', 'option');
          option.textContent = file.relative;
          option.addEventListener('pointerdown', event => event.preventDefault());
          option.addEventListener('click', () => insert(index));
          list.append(option);
        }
        box.hidden = false;
        status.textContent = `${files.length} matching file${files.length !== 1 ? 's' : ''}.${result.limited ? ' Narrow the file search.' : ''}`;
        if (files.length) select(0);
      } catch { if (request === serial) invalidate(); }
    }, 120);
  }

  for (const event of ['input', 'click', 'select', 'focus']) editor.addEventListener(event, update);
  editor.addEventListener('blur', invalidate);
  editor.addEventListener('compositionstart', () => { composing = true; invalidate(); });
  editor.addEventListener('compositionend', () => { composing = false; update(); });
  document.addEventListener('selectionchange', () => { if (document.activeElement === editor) update(); });
  editor.addEventListener('keydown', event => {
    if (box.hidden || composing || event.isComposing) return;
    if (event.key === 'Escape') invalidate();
    else if (!files.length) return;
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      select((focused + (event.key === 'ArrowDown' ? 1 : files.length - 1)) % files.length);
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
      insert(focused);
    } else return;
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
