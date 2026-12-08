window.renderDiffLines = function renderDiffLines(code, text) {
  let added = 0, removed = 0, start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(start, end);
    let kind;
    if (/^(?:@@|\+\+\+ |--- |diff |index |rename |new file |deleted file )/.test(line)) kind = 'meta';
    else if (line[0] === '+') { kind = 'add'; added++; }
    else if (line[0] === '-') { kind = 'remove'; removed++; }
    if (kind) {
      const span = document.createElement('span');
      span.className = `diff-${kind}`;
      span.textContent = line;
      code.append(span);
    } else code.append(line);
    start = end;
  }
  return { added, removed };
};

window.createToolView = function createToolView({ icon, renderAttachments }) {
  const status = {
    requested: ['Requested', '○'], running: ['Running', '◐'], completed: ['Completed', '✓'],
    denied: ['Denied', '⊘'], failed: ['Failed', '!'], interrupted: ['Interrupted', '■'],
  };
  const toolIcons = new Map([
    ['bash', 'terminal'], ['read', 'file'], ['write', 'file'], ['edit', 'git'],
    ['grep', 'file'], ['glob', 'folder'], ['image', 'image'], ['image_gen', 'image'],
  ]);
  const withheld = 'Sensitive preview withheld.';
  const pending = state => state === 'requested' || state === 'running';

  function add(parent, tag, className) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    parent.append(node);
    return node;
  }
  function text(node, value) {
    if (node.textContent !== value) node.textContent = value;
  }
  function section(parent, title, className) {
    const root = add(parent, 'section');
    const heading = add(root, 'h4');
    heading.textContent = title;
    const preview = add(root, 'pre', className);
    preview.tabIndex = 0;
    return { root, heading, preview };
  }
  function create(update) {
    const item = document.createElement('li');
    item.className = 'tool-row';
    item.dataset.toolCallId = update.toolCallId;
    item.dataset.toolName = update.name;
    const details = add(item, 'details', 'tool-disclosure');
    const summary = add(details, 'summary', 'tool-summary');
    summary.append(icon('disclosure'), icon(toolIcons.get(update.name) ?? 'shield'));
    add(summary, 'span', 'tool-name').textContent = update.name;
    const target = add(summary, 'span', 'tool-target');
    const state = add(summary, 'span', 'tool-state');
    const stateMark = add(state, 'span', 'tool-state-mark');
    stateMark.setAttribute('aria-hidden', 'true');
    const stateText = add(state, 'span');
    const body = add(details, 'div', 'tool-details');
    const targetText = add(body, 'p', 'tool-full-target');
    const args = section(body, 'Arguments', 'tool-arguments');
    const changes = add(body, 'section', 'tool-changes');
    const changesTitle = add(changes, 'h4');
    const written = add(changes, 'p', 'tool-written');
    const files = add(changes, 'div', 'tool-change-list');
    const changesNote = add(changes, 'p', 'tool-changes-note');
    const result = section(body, 'Result', 'tool-result');
    const media = add(result.root, 'div');
    return { item, details, summary, target, targetText, stateMark, stateText, args, changes,
      changesTitle, changesNote, written, files, fileViews: [], result, media };
  }
  function changeView(parent) {
    const item = add(parent, 'details', 'tool-change');
    const heading = add(item, 'summary');
    const path = add(heading, 'span', 'tool-change-path');
    const counts = add(heading, 'span', 'tool-change-counts');
    const pre = add(item, 'pre', 'tool-diff');
    pre.tabIndex = 0;
    const code = add(pre, 'code');
    const note = add(item, 'p', 'tool-change-note');
    return { item, path, counts, pre, code, note };
  }
  function renderChanges(card, update, proposed) {
    const write = update.name === 'write' && update.changes?.[0]?.path;
    const data = update.name === 'edit' ? update.changes ?? [] : [];
    const missingEdit = update.name === 'edit' && update.state === 'completed' &&
      update.resultText !== withheld && !data.length;
    card.changes.hidden = !write && !data.length && !update.changesOmitted && !missingEdit;
    text(card.changesTitle, proposed ? 'Proposed changes' : 'Changes');
    text(card.written, write ? `File written: ${write}` : '');
    card.written.hidden = !write;
    text(card.changesNote, update.changesOmitted ? 'Change preview limited.' : missingEdit ? 'No diff provided by OMP' : '');
    card.changesNote.hidden = !card.changesNote.textContent;
    for (let i = 0; i < data.length; i++) {
      const change = data[i];
      const view = card.fileViews[i] ??= changeView(card.files);
      const before = view.change;
      if (before && view.proposed === proposed && before.diff === change.diff && before.path === change.path &&
          before.sourcePath === change.sourcePath && before.operation === change.operation && before.omitted === change.omitted) continue;
      view.change = change;
      view.proposed = proposed;
      const label = change.sourcePath && change.path ? `${change.sourcePath} → ${change.path}` : change.path ?? change.sourcePath ?? 'Edit diff';
      text(view.path, label);
      view.pre.hidden = !change.diff;
      if (before?.diff !== change.diff) {
        view.code.replaceChildren();
        view.stats = change.diff ? window.renderDiffLines(view.code, change.diff) : undefined;
      }
      const { added = 0, removed = 0 } = view.stats ?? {};
      text(view.counts, !proposed && !change.omitted && (added || removed) ? `+${added}  −${removed}` : '');
      text(view.note, change.diff && !change.omitted ? '' :
        change.omitted ? change.diff === undefined ? 'Diff omitted by OMP' : 'Diff preview truncated' : 'No diff provided by OMP');
      view.note.hidden = !view.note.textContent;
    }
    while (card.fileViews.length > data.length) card.fileViews.pop().item.remove();
  }
  function render(update, previous) {
    const card = previous ?? create(update);
    const old = card.update;
    card.update = update;
    const [label, mark] = status[update.state];
    const proposed = pending(update.state);
    card.item.dataset.toolState = update.state;
    text(card.stateMark, mark);
    text(card.stateText, label);
    text(card.target, update.target ?? '');
    text(card.targetText, update.target ?? '');
    card.target.hidden = card.targetText.hidden = !update.target;
    text(card.args.preview, update.argumentsText ?? '');
    card.args.root.hidden = !update.argumentsText;
    renderChanges(card, update, proposed);
    text(card.result.heading, proposed ? 'Progress' : 'Result');
    text(card.result.preview, update.resultText ?? '');
    card.result.preview.hidden = !update.resultText;
    card.hasOutput = Boolean(update.resultText !== withheld && update.resultText !== 'No displayable result.' &&
      /\S/u.test(update.resultText ?? '') || update.images?.length);
    card.result.root.hidden = !(update.resultText || update.images?.length || update.unavailableAttachments);
    if (old?.images !== update.images || old?.unavailableAttachments !== update.unavailableAttachments) {
      card.media.replaceChildren();
      renderAttachments(card.media, update, 'Tool result PNG');
    }
    return card;
  }
  function interrupt(card) {
    if (!pending(card.update.state)) return;
    const { changes, changesOmitted, ...rest } = card.update;
    render({ ...rest, state: 'interrupted' }, card);
  }
  return { render, interrupt };
};
