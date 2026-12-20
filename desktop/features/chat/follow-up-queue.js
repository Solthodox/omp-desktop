window.createFollowUpQueue = function createFollowUpQueue({ onSteer, onResume, onChange }) {
  const maxRows = 8, maxBytes = 64 * 1024 * 1024;
  const section = document.getElementById('follow-up-queue');
  const list = document.getElementById('follow-up-rows');
  const status = document.getElementById('queue-status');
  const native = document.getElementById('native-steering');
  const resume = document.getElementById('resume-queue');
  const dialog = document.getElementById('edit-follow-up');
  const editor = document.getElementById('edit-follow-up-text');
  const save = document.getElementById('save-follow-up');
  const queues = new Map();
  let key, moving, edit, steerable = false, resumable = false, interactive = false, count = 0;

  function current(create = false) {
    if (key === undefined) return;
    let queue = queues.get(key);
    if (!queue && create) queues.set(key, queue = { rows: [], paused: false, notice: '' });
    return queue;
  }

  function requiredBytes(images) { return images.reduce((sum, image) => sum + image.bytes, 0); }
  function usedBytes() {
    let bytes = 0;
    for (const queue of queues.values()) for (const row of queue.rows) bytes += requiredBytes(row.snapshot.images);
    return bytes;
  }
  function newRow(snapshot, phase = 'waiting') { return { id: crypto.randomUUID(), snapshot, phase }; }

  function changed() { render(); onChange(); }

  function move(from, to) {
    const queue = current(), rows = queue?.rows;
    if (!interactive || !rows || from === to || from < 0 || to < 0 || to >= rows.length ||
        rows[from].phase === 'submitting' || rows[to].phase === 'submitting') return;
    const [row] = rows.splice(from, 1);
    rows.splice(to, 0, row);
    changed();
    focusRow(row.id);
  }

  function focusRow(id) { list.querySelector(`[data-queue-id="${id}"]`)?.focus(); }

  function updateSave() {
    const snapshot = edit?.row.snapshot;
    save.disabled = !editor.value.trim() && !snapshot?.images.length && !snapshot?.files?.length;
  }

  function editRow(row) {
    edit = { key, row };
    editor.value = row.snapshot.text;
    updateSave();
    dialog.showModal();
    editor.focus();
    onChange();
  }
  editor.addEventListener('input', updateSave);
  dialog.querySelector('form').addEventListener('submit', event => {
    if (event.submitter !== save || !edit || save.disabled) return;
    edit.row.snapshot = { ...edit.row.snapshot, text: editor.value };
    edit.row.phase = 'waiting';
  });
  dialog.addEventListener('close', () => {
    const id = edit?.key === key && edit?.row.id;
    edit = undefined;
    changed();
    if (id) focusRow(id);
  });
  resume.addEventListener('click', onResume);

  function button(text, action, disabled = false) {
    const node = document.createElement('button');
    node.type = 'button';
    node.textContent = text;
    node.disabled = disabled;
    node.addEventListener('click', action);
    return node;
  }

  function render() {
    const queue = current(), rows = queue?.rows ?? [];
    const focused = document.activeElement?.closest('[data-queue-id]')?.dataset.queueId;
    list.replaceChildren();
    for (const [index, row] of rows.entries()) {
      const item = document.createElement('li');
      item.className = 'follow-up-row';
      item.dataset.queueId = row.id;
      item.dataset.phase = row.phase;
      item.tabIndex = -1;
      const handle = document.createElement('span');
      handle.className = 'follow-up-grip';
      handle.textContent = '⠿';
      handle.title = 'Drag to reorder';
      handle.draggable = interactive && row.phase !== 'submitting';
      handle.addEventListener('dragstart', event => {
        moving = row.id;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', '');
      });
      handle.addEventListener('dragend', () => { moving = undefined; });
      item.addEventListener('dragover', event => { if (moving) event.preventDefault(); });
      item.addEventListener('drop', event => {
        if (!moving) return;
        event.preventDefault();
        move(rows.findIndex(entry => entry.id === moving), index);
        moving = undefined;
      });
      const body = document.createElement('div'), preview = document.createElement('p');
      preview.className = 'follow-up-text';
      const files = row.snapshot.files ?? [];
      preview.textContent = row.snapshot.text.trim() ? row.snapshot.text : files.length ? 'File follow-up' : 'Image follow-up';
      body.append(preview);
      if (row.snapshot.images.length || files.length) {
        const chips = document.createElement('div');
        chips.className = 'follow-up-images';
        for (const attachment of [...row.snapshot.images, ...files]) {
          const chip = document.createElement('span');
          chip.textContent = attachment.name;
          chip.title = attachment.name;
          chips.append(chip);
        }
        body.append(chips);
      }
      if (row.phase !== 'waiting') {
        const note = document.createElement('p');
        note.className = 'follow-up-note';
        note.textContent = row.phase === 'blocked' ? 'Review the queued input before sending again.' :
          row.steering ? 'Submitting steer…' : 'Submitting follow-up…';
        body.append(note);
      }
      const controls = document.createElement('div');
      controls.className = 'follow-up-actions';
      if (steerable && row.phase === 'waiting') {
        const steer = button('Steer', () => onSteer(row));
        steer.className = 'follow-up-steer';
        steer.title = 'Stop the current reply and send this follow-up now.';
        controls.append(steer);
      }
      const actions = document.createElement('div');
      actions.className = 'follow-up-menu';
      actions.setAttribute('popover', 'auto');
      actions.addEventListener('beforetoggle', event => {
        if (event.newState === 'open') window.dispatchEvent(new Event('follow-up-menu-open'));
      });
      actions.id = `queue-actions-${row.id}`;
      actions.append(button('Edit message', () => { actions.hidePopover(); editRow(row); }),
        button('Remove', () => {
          rows.splice(index, 1);
          queue.notice = '';
          if (!rows.length) queues.delete(key);
          changed();
          focusRow(rows[index]?.id || rows.at(-1)?.id);
        }),
        button('Move up', () => move(index, index - 1), index === 0),
        button('Move down', () => move(index, index + 1), index === rows.length - 1));
      const more = button('…', () => {}, !interactive || row.phase === 'submitting');
      more.setAttribute('aria-label', `Follow-up ${index + 1} actions`);
      more.setAttribute('popovertarget', actions.id);
      controls.append(more, actions);
      item.append(handle, body, controls);
      list.append(item);
    }
    if (focused && !dialog.open) focusRow(focused);
    native.hidden = !count;
    native.textContent = count ? `${count} pending in OMP’s steering queue` : '';
    resume.hidden = !queue?.paused || !rows.length;
    resume.disabled = !resumable || rows[0]?.phase !== 'waiting' || Boolean(edit);
    status.textContent = [queue?.paused && rows.length && 'Queue paused.', queue?.notice].filter(Boolean).join(' ');
    section.hidden = !rows.length && !count && !status.textContent;
  }

  return {
    bind(next) { if (next !== key) { key = next; count = 0; render(); } },
    migrate(from, to) {
      if (!queues.has(from) || queues.has(to)) return;
      queues.set(to, queues.get(from));
      queues.delete(from);
    },
    forget(target) { queues.delete(target); render(); },
    hasRows(target = key) { return Boolean(queues.get(target)?.rows.length); },
    paused() { return Boolean(current()?.paused); },
    head() { return current()?.rows[0]; },
    editing() { return Boolean(edit); },
    enqueue(snapshot) {
      const queue = current(true);
      if (!queue) return false;
      if (queue.rows.length >= maxRows || usedBytes() + requiredBytes(snapshot.images) > maxBytes) {
        queue.notice = 'Queue is full. Remove a queued follow-up or wait for it to send.';
        changed();
        return false;
      }
      queue.rows.push(newRow(snapshot));
      queue.notice = '';
      changed();
      return true;
    },
    reserve(row, steering) {
      if (row.phase !== 'waiting' || !current()?.rows.includes(row)) return false;
      row.phase = 'submitting';
      row.steering = steering;
      changed();
      return true;
    },
    complete(target, row, status, note) {
      const queue = queues.get(target);
      const index = queue?.rows.indexOf(row) ?? -1;
      if (index < 0) return;
      if (status === 'admitted') queue.rows.splice(index, 1);
      else {
        row.phase = status === 'uncertain' ? 'blocked' : 'waiting';
        if (!row.steering || status === 'uncertain') queue.paused = true;
      }
      queue.notice = note || '';
      if (!queue.rows.length && !queue.notice) queues.delete(target);
      changed();
      if (target === key && !list.contains(document.activeElement) && row.steering) focusRow(queue.rows[index]?.id || queue.rows.at(-1)?.id);
    },
    pause(note = '', uncertain = false) {
      const queue = current();
      if (!queue?.rows.length) return;
      queue.paused = true;
      if (note) queue.notice = note;
      if (uncertain) for (const row of queue.rows) if (row.phase === 'submitting') row.phase = 'blocked';
      render();
    },
    resume() {
      const queue = current();
      if (queue) { queue.paused = false; queue.notice = ''; changed(); }
    },
    recover({ restored = [], truncated, imagesDropped }) {
      if (!restored.length && !truncated && !imagesDropped) return;
      const queue = current(true);
      if (!queue) return;
      let bytes = usedBytes();
      const recovered = [];
      for (const { text, images, missingImages } of restored) {
        const pngs = (images ?? []).map(image => ({ ...image, name: 'Restored PNG', uri: `data:image/png;base64,${image.data}`,
          bytes: image.data.length / 4 * 3 - (image.data.endsWith('==') ? 2 : image.data.endsWith('=') ? 1 : 0) }));
        bytes += requiredBytes(pngs);
        if (queue.rows.length + recovered.length >= maxRows || bytes > maxBytes) { truncated = true; break; }
        recovered.push(newRow({ text, images: pngs }, missingImages || imagesDropped ? 'blocked' : 'waiting'));
      }
      queue.rows.unshift(...recovered);
      queue.paused = true;
      queue.notice = truncated || imagesDropped || recovered.some(row => row.phase === 'blocked') ?
        'OMP returned only part of the queued input. Review it before resuming.' : '';
      changed();
    },
    count(next) { if (count !== next) { count = next; render(); } },
    controls({ steer, resume, edit: canEdit }) {
      if (steer === steerable && resume === resumable && canEdit === interactive) return;
      steerable = steer;
      resumable = resume;
      interactive = canEdit;
      render();
    },
  };
};
