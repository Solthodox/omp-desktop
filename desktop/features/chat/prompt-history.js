window.createPromptHistory = function createPromptHistory({ editor, drafts, mentions, onChange }) {
  const dialog = document.getElementById('prompt-history-dialog');
  const trigger = document.getElementById('prompt-history');
  const search = document.getElementById('prompt-history-search');
  const list = document.getElementById('prompt-history-results');
  const empty = document.getElementById('prompt-history-empty');
  const restore = document.getElementById('restore-previous-draft');
  const states = new Map();
  const maxLength = editor.maxLength;
  let key, entries = [], index = -1, serial = 0;

  function usable(row) {
    const prompt = row.originalPrompt;
    if (row.role !== 'user' || !row.entryId || !prompt || prompt.unavailableAttachments ||
        typeof prompt.text !== 'string' || prompt.text.length > maxLength ||
        !Array.isArray(prompt.images) || prompt.images.length > 4 ||
        (!prompt.text.trim() && !prompt.images.length)) return false;
    return prompt.images.every(image => ['image/png', 'image/jpeg', 'image/webp'].includes(image?.mimeType) &&
      typeof image.data === 'string' && image.data.length > 0 &&
      image.data.length <= Math.ceil(8 * 1024 * 1024 / 3) * 4);
  }
  function snapshot(row, images) {
    return { text: row.originalPrompt.text, selectionStart: row.originalPrompt.text.length,
      selectionEnd: row.originalPrompt.text.length, selectionDirection: 'none', images };
  }
  function current() { return states.get(key); }
  function showRestore() { restore.hidden = !current(); onChange(); }
  async function choose(row, position) {
    if (!usable(row)) return false;
    const request = ++serial, selectedKey = key, draftRevision = drafts.revision(), pickerOpen = dialog.open;
    let images;
    try { images = await window.restoreSavedPromptImages(row.originalPrompt.images); }
    catch {
      if (request === serial && selectedKey === key) {
        empty.hidden = false;
        empty.textContent = 'An original attachment could not be restored. Your draft was kept.';
      }
      return false;
    }
    if (request !== serial || selectedKey !== key || draftRevision !== drafts.revision() ||
        pickerOpen && !dialog.open) return false;
    if (!current()) {
      const original = drafts.capture();
      const parkedBytes = [...states.values()].reduce((total, state) =>
        total + state.original.images.reduce((sum, image) => sum + image.bytes, 0), 0);
      if (states.size >= 24 || parkedBytes + original.images.reduce((sum, image) => sum + image.bytes, 0) > 64 * 1024 * 1024) {
        empty.hidden = false;
        empty.textContent = 'Too many recalled drafts. Restore or send another draft first.';
        return false;
      }
      states.set(key, { original });
    }
    drafts.replace(snapshot(row, images));
    index = position;
    current().entryId = row.entryId;
    showRestore();
    if (dialog.open) dialog.close();
    editor.focus();
    return true;
  }
  function restoreOriginal() {
    const saved = current();
    serial++;
    if (!saved) return;
    drafts.replace(saved.original);
    states.delete(key);
    index = -1;
    showRestore();
    editor.focus();
  }
  function render() {
    const query = search.value.toLocaleLowerCase();
    empty.textContent = 'No matching sent prompts in this chat.';
    list.replaceChildren();
    for (const [position, row] of entries.entries()) {
      const prompt = row.originalPrompt;
      if (!prompt || !prompt.text.toLocaleLowerCase().includes(query)) continue;
      const li = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      const description = prompt.text.trim().replace(/\s+/gu, ' ').slice(0, 160) || 'Image-only prompt';
      button.textContent = `${description}${prompt.images.length ? ` · ${prompt.images.length} image${prompt.images.length === 1 ? '' : 's'}` : ''}`;
      button.disabled = !usable(row);
      if (button.disabled) button.title = 'Original text or an attachment is unavailable or cannot be sent.';
      button.addEventListener('click', () => choose(row, position));
      li.append(button);
      list.append(li);
    }
    empty.hidden = Boolean(list.childElementCount);
  }
  trigger.addEventListener('click', () => {
    if (trigger.disabled || !key) return;
    drafts.holdSelection();
    search.value = '';
    render();
    dialog.showModal();
    search.focus();
  });
  search.addEventListener('input', render);
  document.getElementById('prompt-history-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => { if (!dialog.open) serial++; });
  restore.addEventListener('click', restoreOriginal);
  editor.addEventListener('keydown', event => {
    if (editor.disabled || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        event.shiftKey || event.altKey || event.metaKey || mentions.visible()) return;
    if (event.ctrlKey && !event.repeat && event.key.toLowerCase() === 'r') {
      event.preventDefault(); trigger.click(); return;
    }
    if (event.ctrlKey || !['ArrowUp', 'ArrowDown'].includes(event.key) || !entries.length ||
        editor.selectionStart !== editor.selectionEnd) return;
    const up = event.key === 'ArrowUp';
    if (index === -1) {
      if (!up) return;
      const { text, images } = drafts.capture();
      if (text || images.length) return;
    }
    if (index !== -1 && (up ? editor.selectionStart !== 0 : editor.selectionEnd !== editor.value.length)) return;
    const next = index + (up ? 1 : -1);
    if (next < 0) { event.preventDefault(); restoreOriginal(); return; }
    const position = entries.findIndex((row, at) => at >= next && usable(row));
    if (position < 0) return;
    event.preventDefault(); choose(entries[position], position);
  });
  return {
    bind(next) { serial++; key = next; index = entries.findIndex(row => row.entryId === current()?.entryId); showRestore(); },
    setHistory(history) {
      serial++;
      entries = history.filter(row => row.role === 'user' && row.entryId && row.originalPrompt).reverse();
      index = entries.findIndex(row => row.entryId === current()?.entryId);
    },
    rekey(from, to) { serial++; if (states.has(from) && !states.has(to)) { states.set(to, states.get(from)); states.delete(from); } if (key === from) key = to; },
    forget(target) { serial++; states.delete(target); if (target === key) { index = -1; showRestore(); } },
    clear() { serial++; if (key) states.delete(key); index = -1; showRestore(); },
    close() { serial++; states.clear(); },
    hasRecall: () => Boolean(current()),
  };
};
