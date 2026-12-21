window.createGitView = function createGitView({ inspectGit, text, onUnavailable, onOpenFile }) {
  const heading = document.getElementById('git-heading');
  const refresh = document.getElementById('refresh-git');
  const status = document.getElementById('git-status');
  const root = document.getElementById('git-root');
  const files = document.getElementById('git-files');
  const preview = document.getElementById('git-preview');
  const fileName = document.getElementById('git-file');
  const staged = document.getElementById('git-staged');
  const unstaged = document.getElementById('git-unstaged');
  const states = { M: 'modified', T: 'type changed', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'unmerged' };
  const layer = document.getElementById('git-layer');
  const layout = document.getElementById('git-layout');
  const hunks = document.getElementById('git-hunk');
  const openFile = document.getElementById('git-open-file');
  const diffStatus = document.getElementById('git-diff-status');
  const panel = document.getElementById('git-panel');
  const { parsePatch, splitRows, workingLine, tokensFor, appendCode } = window.ompDiffPreview;
  let scope, revision = 0, needsRefresh = true, selected, details, activeHunk = 0;

  function clearDiff() {
    preview.hidden = true;
    delete panel.dataset.reading;
    details = undefined;
    selected = undefined;
    fileName.textContent = staged.textContent = unstaged.textContent = '';
  }

  function clearView() {
    clearDiff();
    root.hidden = true;
    root.textContent = '';
    files.replaceChildren();
  }

  function row(item) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.path = item.path;
    const path = item.previousPath ? `${item.previousPath} → ${item.path}` : item.path;
    const xy = item.index + item.worktree;
    const conflict = xy.includes('U') || xy === 'AA' || xy === 'DD';
    const change = conflict ? `Unmerged (${xy})` : xy === '??' ? 'Untracked' : xy === '!!' ? 'Ignored' :
      [item.index !== ' ' && `Index: ${states[item.index] || item.index}`,
        item.worktree !== ' ' && `Worktree: ${states[item.worktree] || item.worktree}`].filter(Boolean).join('; ');
    const marker = text('git-marker', xy);
    marker.dataset.change = conflict ? 'U' : xy.trim()[0];
    button.title = `${path}\n${change}`;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', 'false');
    button.append(marker, window.filePresentation.icon(document, item.path), text('entry-name', path));
    if (Number.isSafeInteger(item.additions) && Number.isSafeInteger(item.deletions))
      button.append(text('git-file-count', '+' + item.additions + ' / −' + item.deletions));
    button.addEventListener('click', () => void load(item.path, { focus: true }));
    li.append(button);
    return li;
  }

  function goToHunk(index) {
    activeHunk = index;
    hunks.value = String(index);
    const reader = layer.value === 'staged' ? staged : unstaged;
    const node = reader.querySelector('[data-hunk="' + index + '"]');
    if (node) reader.scrollTop += node.getBoundingClientRect().top - reader.getBoundingClientRect().top;
  }

  function lineNumber(number, open = false) {
    const gutter = document.createElement(open && number && details.relative ? 'button' : 'span');
    gutter.className = 'diff-line-no';
    gutter.dataset.number = number ?? '';
    if (gutter.tagName === 'BUTTON') {
      gutter.type = 'button';
      gutter.setAttribute('aria-label', 'Open working file from line ' + number);
      gutter.addEventListener('click', () => onOpenFile(details.relative,
        layer.value === 'staged' ? workingLine(number, details.unstaged) : number));
    } else gutter.setAttribute('aria-hidden', 'true');
    return gutter;
  }

  function code(line, side, syntax, prefix = '', eol = '') {
    const span = text('diff-code', '');
    if (prefix) span.append(text('diff-prefix', prefix));
    appendCode(span, line?.text ?? '', syntax?.get(line)?.[side]);
    if (eol) span.append(eol);
    return span;
  }

  function cell(line, side, visible, syntax) {
    const span = document.createElement('span');
    span.className = 'diff-cell diff-' + (line?.kind || 'blank');
    const number = side === 'old' ? line?.old : line?.new;
    const gutter = lineNumber(number, side === 'new' && visible);
    span.append(gutter, code(line, side, syntax));
    return span;
  }

  function paintDiff(pre, patch, empty) {
    pre.classList.add('omp-diff-syntax');
    const fragment = document.createDocumentFragment();
    if (patch.metadata.length) fragment.append(text('diff-meta diff-metadata', patch.metadata.join('\n') + '\n'));
    if (layout.value === 'split' && patch.hunks.length) {
      const labels = text('diff-split-row diff-side-labels', '');
      labels.append(text('', pre === staged ? 'HEAD' : 'Index'), text('', pre === staged ? 'Index' : 'Working file'));
      fragment.append(labels);
    }
    patch.hunks.forEach((hunk, index) => {
      const title = text('diff-hunk diff-hunk-heading', hunk.header + '\n');
      title.dataset.hunk = String(index);
      fragment.append(title);
      if (layout.value === 'split') {
        for (const [left, right] of splitRows(hunk.lines)) {
          const row = document.createElement('span');
          row.className = 'diff-split-row';
          row.append(cell(left, 'old', false, patch.syntax), cell(right, 'new', !pre.hidden, patch.syntax));
          fragment.append(row);
        }
      } else {
        for (const line of hunk.lines) {
          const row = document.createElement('span');
          row.className = 'diff-unified-row diff-' + line.kind;
          const numbers = lineNumber(line.old), next = lineNumber(line.new, !pre.hidden);
          const prefix = { add: '+', remove: '-', context: ' ', note: '' }[line.kind];
          row.append(numbers, next, code(line, line.kind === 'remove' ? 'old' : 'new', patch.syntax, prefix, '\n'));
          fragment.append(row);
        }
      }
    });
    if (patch.truncated) fragment.append(text('diff-limit', '\nDiff preview truncated.'));
    else if (patch.binary) fragment.append(text('diff-limit', 'Binary change. Text diff unavailable.'));
    else if (!patch.hunks.length && !patch.metadata.length) fragment.append(text('diff-meta', empty));
    pre.replaceChildren(fragment);
  }

  function renderDiff() {
    if (!details) return;
    const stagedSelected = layer.value === 'staged';
    staged.hidden = !stagedSelected;
    unstaged.hidden = stagedSelected;
    layer.options[0].disabled = !details.hasStaged;
    layer.options[1].disabled = !details.hasUnstaged;
    const pre = stagedSelected ? staged : unstaged;
    const patch = details[layer.value];
    const empty = stagedSelected
      ? 'No staged diff for this file.'
      : (details.untracked ? 'Untracked file. Open file to read its contents.' : 'No unstaged diff for this file.');
    if (!Object.hasOwn(patch, 'syntax')) {
      patch.syntax = tokensFor(patch.hunks.map(h => h.lines), selected, window.ompFileSyntax, patch.truncated || patch.binary);
    }
    if (patch.paintedLayout !== layout.value) {
      paintDiff(pre, patch, empty);
      patch.paintedLayout = layout.value;
    }
    diffStatus.textContent = details.conflict ? 'Unmerged file. Open the working file to inspect conflict markers.' :
      patch.hunks.length ? patch.hunks.length + (patch.hunks.length === 1 ? ' hunk' : ' hunks') : '';
    hunks.replaceChildren(...patch.hunks.map(({ header }, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = header;
      return option;
    }));
    hunks.disabled = patch.hunks.length === 0;
    activeHunk = Math.min(activeHunk, Math.max(0, patch.hunks.length - 1));
    hunks.value = String(activeHunk);
    openFile.disabled = !details.relative;
    openFile.title = details.relative ? 'Open the current working file' : 'A working file inside this chat’s directory is unavailable';
  }

  function selectLine() {
    const patch = details[layer.value];
    const hunk = patch.hunks[activeHunk];
    const line = hunk?.lines.find(row => row.kind === 'add')?.new ?? hunk?.lines.find(row => row.new)?.new;
    return layer.value === 'staged' ? workingLine(line, details.unstaged) : line;
  }

  document.getElementById('git-back').addEventListener('click', () => {
    delete panel.dataset.reading;
    files.querySelector('[aria-pressed="true"]')?.focus();
  });
  layer.addEventListener('change', () => { activeHunk = 0; renderDiff(); goToHunk(0); });
  layout.addEventListener('change', () => { renderDiff(); goToHunk(activeHunk); });
  hunks.addEventListener('change', () => goToHunk(Number(hunks.value)));
  openFile.addEventListener('click', () => {
    if (details?.relative) onOpenFile(details.relative, selectLine());
  });
  files.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...files.querySelectorAll('button')];
    const index = buttons.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
      Math.max(0, Math.min(buttons.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)));
    buttons[next].focus();
  });

  async function load(file, { focus = false, preserve = false } = {}) {
    if (!scope) return;
    const current = ++revision;
    const scroll = [staged.scrollTop, unstaged.scrollTop, files.scrollTop];
    const reading = panel.dataset.reading;
    const previousLayer = layer.value;
    refresh.disabled = true;
    needsRefresh = false;
    status.className = '';
    status.textContent = 'Reading Git changes…';
    if (!preserve) clearDiff();
    openFile.disabled = true;
    try {
      let result = await inspectGit({ ...scope, file, review: true });
      if (current !== revision) return;
      if (preserve && file !== undefined && result.status === 'error' && result.message?.includes('no longer')) {
        file = undefined;
        result = await inspectGit({ ...scope, review: true });
        if (current !== revision) return;
      }
      if (result.status !== 'ready') {
        clearView();
        if (result.status === 'unavailable' && scope.handle) onUnavailable();
        status.className = result.status === 'not-repository' ? '' : 'error';
        status.textContent = result.status === 'not-repository' ? 'This directory is not a Git repository.' : result.message;
        return;
      }
      root.hidden = false;
      root.textContent = 'Worktree: ' + result.root;
      status.textContent = result.files.length ? result.files.length + ' changed files' : 'No Git changes in this worktree.';
      const focusedPath = document.activeElement?.dataset.path;
      files.replaceChildren(...result.files.map(row));
      files.scrollTop = scroll[2];
      if (focusedPath && !focus) files.querySelector('[data-path="' + CSS.escape(focusedPath) + '"]')?.focus({ preventScroll: true });
      const entry = result.files.find(item => item.path === file);
      if (!entry) { clearDiff(); return; }
      selected = file;
      const xy = entry.index + entry.worktree;
      const untracked = xy === '??';
      details = { relative: result.projectRelative, untracked, conflict: xy.includes('U') || ['AA', 'DD'].includes(xy),
        hasStaged: !untracked && entry.index !== ' ',
        hasUnstaged: untracked || entry.worktree !== ' ',
        staged: parsePatch(result.staged, result.oversized?.staged),
        unstaged: parsePatch(result.unstaged, result.oversized?.unstaged) };
      staged.replaceChildren();
      unstaged.replaceChildren();
      layer.value = preserve && details[previousLayer === 'staged' ? 'hasStaged' : 'hasUnstaged'] ? previousLayer :
        details.hasStaged ? 'staged' : 'unstaged';
      if (!preserve) activeHunk = 0;
      preview.hidden = false;
      if (!preserve || reading) panel.dataset.reading = 'true';
      fileName.textContent = file;
      files.querySelector('[data-path="' + CSS.escape(file) + '"]')?.setAttribute('aria-pressed', 'true');
      renderDiff();
      if (preserve) { staged.scrollTop = scroll[0]; unstaged.scrollTop = scroll[1]; }
      else { staged.scrollTop = 0; unstaged.scrollTop = 0; }
      if (focus) fileName.focus({ preventScroll: true });
    } catch {
      if (current === revision) {
        clearView();
        status.className = 'error';
        status.textContent = 'Could not read Git changes. Try again.';
      }
    } finally {
      if (current === revision) refresh.disabled = false;
    }
  }

  refresh.addEventListener('click', () => { if (!refresh.disabled) void load(selected, { preserve: true }); });
  return {
    setScope(next, available) {
      ++revision;
      scope = available ? next : undefined;
      needsRefresh = true;
      refresh.disabled = !available;
      clearView();
      const chat = 'handle' in next;
      heading.textContent = chat ? 'Git changes · selected chat' : 'Git changes · selected project';
      status.className = '';
      status.textContent = chat && !next.handle ? 'Git unavailable until the selected chat’s project is verified.' :
        available ? 'Refresh to inspect Git changes.' : 'Project unavailable.';
    },
    show() { if (needsRefresh) void load(); },
    preview: load,
    focusDiff() { if (details) openFile.focus({ preventScroll: true }); },
  };
};
