(() => {
  'use strict';

  // OMP treats literal @ tokens as references even in Markdown quotations.
  // Refuse them rather than changing the excerpt or attaching an unintended file.
  function quoteDraft(current, excerpt, limit = 10000) {
    if (typeof current !== 'string' || typeof excerpt !== 'string' || !excerpt.trim())
      return { message: 'Select some message text first.' };
    if (excerpt.includes('@'))
      return { message: 'This excerpt contains @. Copy it manually to avoid OMP file references.' };
    if (/\/skill:/iu.test(excerpt))
      return { message: 'This excerpt contains a skill reference. Copy it manually to keep it literal.' };
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(excerpt))
      return { message: 'This excerpt contains unsupported control characters.' };
    if (excerpt.length > limit) return { message: 'Select a shorter excerpt; the draft has a size limit.' };
    const quote = 'Selected chat excerpt:\n' + excerpt.replace(/\r\n?/gu, '\n').split('\n').map(line => '> ' + line).join('\n');
    const value = (current ? current + '\n\n' : '') + quote + '\n\n';
    return value.length <= limit ? { value } : { message: 'Select a shorter excerpt or make room in your draft.' };
  }

  function messageBody(node, turns) {
    const element = node?.nodeType === 1 ? node : node?.parentElement;
    const body = element?.closest('.message-body');
    const row = body?.parentElement;
    return row?.parentElement === turns && ['user', 'assistant'].includes(row.dataset.role) &&
      !element.closest('button, input, textarea, select, [contenteditable="true"], [aria-hidden="true"]') ? body : null;
  }
  function readSelection(selection, turns, context) {
    if (!context || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    const body = messageBody(range.startContainer, turns);
    if (!body || messageBody(range.endContainer, turns) !== body || !body.isConnected) return null;
    const text = selection.toString();
    if (!text.trim()) return null;
    // Avoid cloning giant ranges. Oversized selections are refused before we
    // inspect descendants or allocate the formatted quotation.
    if (text.length > 10000) return null;
    if (range.cloneContents().querySelector('button, input, textarea, select, [contenteditable="true"], [aria-hidden="true"]'))
      return null;
    return { body, range: range.cloneRange(), raw: range.toString(), text, context };
  }
  function current(snapshot, turns, context) {
    return Boolean(snapshot && context && snapshot.context === context && snapshot.body.isConnected &&
      messageBody(snapshot.range.startContainer, turns) === snapshot.body &&
      messageBody(snapshot.range.endContainer, turns) === snapshot.body &&
      snapshot.raw === snapshot.range.toString());
  }

  function createChatSelectionActions({ turns, getContext, addToChat, askInSideChat, canAsk }) {
    const toolbar = document.createElement('div');
    toolbar.className = 'chat-selection-actions';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Selected chat text');
    toolbar.setAttribute('aria-keyshortcuts', 'Alt+Shift+R');
    toolbar.hidden = true;
    const button = (label, callback) => {
      const element = document.createElement('button');
      element.type = 'button';
      element.textContent = label;
      element.addEventListener('click', () => act(callback));
      toolbar.append(element);
      return element;
    };
    const add = button('Add to chat', addToChat);
    const ask = button('Ask in side chat', askInSideChat);
    add.title = 'Insert an editable quote into the draft (Alt+Shift+R to focus actions)';
    ask.title = 'Insert an editable quote into native OMP side chat; does not send';
    const status = document.createElement('span');
    status.className = 'chat-selection-status';
    status.setAttribute('role', 'status');
    toolbar.append(status);
    document.body.append(toolbar);

    let snapshot, scheduled = 0, dragging = false;
    function dismiss({ restoreFocus = false, clearSelection = false } = {}) {
      const row = snapshot?.body?.parentElement;
      if (clearSelection) {
        const selection = window.getSelection();
        if (selection?.rangeCount && turns.contains(selection.getRangeAt(0).commonAncestorContainer)) selection.removeAllRanges();
      }
      if (restoreFocus && toolbar.contains(document.activeElement) && row?.isConnected)
        row.focus({ preventScroll: true });
      snapshot = undefined;
      toolbar.hidden = true;
      status.textContent = '';
    }
    function position() {
      if (!snapshot) return;
      const bounds = turns.getBoundingClientRect();
      const left = Math.max(8, bounds.left);
      const right = Math.min(window.innerWidth - 8, bounds.right);
      const top = Math.max(8, bounds.top);
      const bottom = Math.min(window.innerHeight - 8, bounds.bottom);
      const visible = Array.from(snapshot.range.getClientRects()).filter(r => r.width > 0 && r.height > 0 &&
        r.right > left && r.left < right && r.bottom > top && r.top < bottom);
      if (!visible.length || right <= left || bottom <= top) { dismiss(); return; }
      toolbar.style.maxWidth = Math.min(330, right - left) + 'px';
      toolbar.hidden = false;
      const size = toolbar.getBoundingClientRect();
      const first = visible[0], last = visible.at(-1);
      const x = Math.max(left, Math.min(right - size.width, first.left));
      const above = first.top - size.height - 6;
      const y = above >= top ? above : Math.max(top, Math.min(bottom - size.height, last.bottom + 6));
      toolbar.style.left = x + 'px';
      toolbar.style.top = y + 'px';
    }
    function update() {
      scheduled = 0;
      if (dragging) return;
      const context = getContext();
      if (snapshot && snapshot.context !== context) { dismiss({ clearSelection: true }); return; }
      const selection = window.getSelection();
      const next = readSelection(selection, turns, context);
      // A keyboard user may move focus into the toolbar, collapsing the native
      // selection. Keep only the still-connected, unchanged captured range.
      if (next) {
        if (!snapshot || snapshot.context !== next.context || snapshot.body !== next.body ||
            snapshot.text !== next.text || snapshot.range.startContainer !== next.range.startContainer ||
            snapshot.range.endContainer !== next.range.endContainer || snapshot.range.startOffset !== next.range.startOffset ||
            snapshot.range.endOffset !== next.range.endOffset) {
          snapshot = next;
          status.textContent = '';
        }
      } else if (!(toolbar.contains(document.activeElement) && selection?.isCollapsed &&
          current(snapshot, turns, context))) { dismiss(); return; }
      if (!current(snapshot, turns, context)) { dismiss(); return; }
      ask.disabled = !canAsk();
      ask.title = ask.disabled ? 'Native OMP Side chat is unavailable here' : 'Insert into native OMP side chat; does not send';
      position();
    }
    function schedule() {
      if (!scheduled) scheduled = window.requestAnimationFrame(update);
    }
    function act(callback) {
      const context = getContext();
      if (!current(snapshot, turns, context)) { dismiss({ clearSelection: true }); return; }
      const selection = window.getSelection();
      const next = readSelection(selection, turns, context);
      if (next && (next.body !== snapshot.body || next.text !== snapshot.text ||
          next.range.startContainer !== snapshot.range.startContainer ||
          next.range.startOffset !== snapshot.range.startOffset ||
          next.range.endContainer !== snapshot.range.endContainer ||
          next.range.endOffset !== snapshot.range.endOffset)) { dismiss(); return; }
      if (!next && !(toolbar.contains(document.activeElement) && selection?.isCollapsed)) { dismiss(); return; }
      const result = callback(snapshot.text);
      if (result?.message) {
        status.textContent = result.message;
        position();
        return;
      }
      dismiss({ restoreFocus: toolbar.contains(document.activeElement) });
      selection?.removeAllRanges();
    }
    // A toolbar click must not discard the selection before it is consumed.
    toolbar.addEventListener('mousedown', event => event.preventDefault());
    document.addEventListener('selectionchange', schedule);
    document.addEventListener('pointerdown', event => {
      if (toolbar.contains(event.target)) return;
      dragging = turns.contains(event.target);
      dismiss();
    });
    document.addEventListener('pointerup', () => { dragging = false; schedule(); });
    document.addEventListener('pointercancel', () => { dragging = false; dismiss(); });
    document.addEventListener('keydown', event => {
      if (!toolbar.hidden && event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        dismiss({ restoreFocus: true });
      } else if (!toolbar.hidden && event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey &&
          event.key.toLowerCase() === 'r') {
        event.preventDefault();
        event.stopPropagation();
        add.focus({ preventScroll: true });
      }
    }, true);
    toolbar.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      const other = document.activeElement === add && !ask.disabled ? ask : add;
      other.focus({ preventScroll: true });
    });
    turns.addEventListener('scroll', () => { if (snapshot) schedule(); }, { passive: true });
    window.addEventListener('resize', () => { if (snapshot) schedule(); });
    return {
      dismiss,
      refresh() {
        // Navigation/identity transitions may occur without selectionchange.
        if (snapshot) {
          if (!current(snapshot, turns, getContext())) dismiss({ clearSelection: true });
          else schedule();
        }
      },
    };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { quoteDraft, readSelection, current };
  else Object.assign(window, { quoteChatSelectionDraft: quoteDraft, createChatSelectionActions });
})();
