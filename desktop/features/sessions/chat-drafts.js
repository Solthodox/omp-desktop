window.createChatDrafts = function createChatDrafts({ editor, skill, attachments, onOpen, hasPendingQueue, onDiscard }) {
  const parked = new Map();
  const maxDrafts = 24;
  const maxBytes = 64 * 1024 * 1024;
  const section = document.getElementById('unsent-section');
  const list = document.getElementById('unsent-chats');
  const discard = document.getElementById('discard-parked-drafts');
  const dialog = document.getElementById('discard-parked-dialog');
  let renderedScope;
  let revision = 0;
  let pendingSelection;
  editor.addEventListener('input', () => { revision++; });

  function capture() {
    const skillName = skill.name();
    return { text: skill.text(), ...(skillName && { skillName }),
      ...(pendingSelection ?? selection()), images: attachments.snapshot(),
      files: typeof attachments.filesSnapshot === 'function' ? attachments.filesSnapshot() : [] };
  }

  function selection() {
    return { selectionStart: editor.selectionStart, selectionEnd: editor.selectionEnd,
      selectionDirection: editor.selectionDirection };
  }

  function replace(snapshot) {
    revision++;
    skill.restore(snapshot?.text ?? '', snapshot?.skillName);
    pendingSelection = snapshot ? { selectionStart: snapshot.selectionStart, selectionEnd: snapshot.selectionEnd,
      selectionDirection: snapshot.selectionDirection } : { selectionStart: 0, selectionEnd: 0 };
    attachments.replace(snapshot?.images ?? [], snapshot?.files ?? []);
  }

  function hasDraft(key, snapshot, unfiled) {
    return Boolean(snapshot.text || snapshot.images.length || snapshot.files?.length || (unfiled && hasPendingQueue(key)));
  }

  function canPark(key, snapshot, opening, unfiled) {
    if (!hasDraft(key, snapshot, unfiled)) return true;
    if (parked.has(key)) return false;
    let count = 1, bytes = imageBytes(snapshot.images);
    for (const [key, draft] of parked) {
      if (key === opening) continue;
      count++;
      bytes += imageBytes(draft.snapshot.images);
    }
    return count <= maxDrafts && bytes <= maxBytes;
  }

  function imageBytes(images) {
    return images.reduce((sum, image) => sum + image.bytes, 0);
  }

  function render(scope) {
    renderedScope = scope;
    list.replaceChildren();
    for (const [key, { snapshot, metadata }] of parked) {
      if (!metadata.unfiled || metadata.scope !== scope || !hasDraft(key, snapshot, metadata.unfiled)) continue;
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      const summary = document.createElement('span');
      summary.className = 'session-title';
      summary.textContent = snapshot.text.trim().split(/\r?\n/u, 1)[0].slice(0, 120) ||
        (snapshot.images.length ? 'Image draft' : snapshot.files?.[0]?.name || 'Queued follow-ups');
      button.title = summary.textContent;
      button.append(summary);
      button.addEventListener('click', () => onOpen(key));
      row.append(button);
      list.append(row);
    }
    section.hidden = !list.childElementCount;
  }

  discard.addEventListener('click', () => {
    dialog.returnValue = 'cancel';
    dialog.showModal();
  });
  dialog.addEventListener('close', () => {
    if (dialog.returnValue !== 'discard') return;
    for (const [key, draft] of parked) {
      onDiscard?.(key);
      if (draft.metadata.unfiled && hasPendingQueue(key)) draft.snapshot = { text: '', images: [] };
      else parked.delete(key);
    }
    discard.hidden = true;
    render(renderedScope);
  });

  return {
    capture, replace, canPark, render,
    revision: () => revision,
    holdSelection() { pendingSelection ??= selection(); },
    setEditorDisabled(disabled, modalOpen) {
      if (disabled && !editor.disabled) pendingSelection ??= selection();
      editor.disabled = disabled;
      if (!disabled && pendingSelection && !modalOpen) {
        const { selectionStart, selectionEnd, selectionDirection } = pendingSelection;
        pendingSelection = undefined;
        editor.setSelectionRange(selectionStart, selectionEnd, selectionDirection);
      }
    },
    setEnabled(enabled) { for (const row of list.children) row.firstChild.disabled = !enabled; },
    offerDiscard() { discard.hidden = !parked.size; },
    park(key, metadata, snapshot) {
      if (hasDraft(key, snapshot, metadata.unfiled)) parked.set(key, { snapshot, metadata });
    },
    restore(key) {
      const stored = parked.get(key);
      parked.delete(key);
      if (!parked.size) discard.hidden = true;
      replace(stored?.snapshot);
    },
    rekey(from, to) {
      if (!parked.has(from) || parked.has(to)) return;
      parked.set(to, parked.get(from));
      parked.delete(from);
    },
    forget(key) { parked.delete(key); },
    takeAndCommit(key, current) {
      const snapshot = capture(), at = revision;
      return { snapshot, commit() {
        if (!current(key) || at !== revision || skill.text() !== snapshot.text) return;
        replace();
      } };
    },
  };
};
