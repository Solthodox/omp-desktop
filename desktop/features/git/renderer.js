window.createGitView = function createGitView({ inspectGit, text, onUnavailable }) {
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
  let scope, revision = 0, needsRefresh = true;

  function clearDiff() {
    preview.hidden = true;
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
    button.append(marker, text('entry-name', path));
    button.addEventListener('click', () => load(item.path));
    li.append(button);
    return li;
  }

  function paintDiff(pre, diff, empty) {
    if (!diff) { pre.textContent = empty; return; }
    // Bound both single-line patches (minified files) and alternating +/- runs.
    // Copying the preview preserves the original line breaks and Git prefixes.
    const patch = diff.slice(0, 96 * 1024);
    const fragment = document.createDocumentFragment();
    let from = 0, run = 0, kind, inHunk = false;
    for (let line = 0; line < 400 && from < patch.length; line++) {
      if (patch.startsWith('diff --git ', from)) inHunk = false;
      const header = patch.startsWith('@@', from);
      if (header) inHunk = true;
      const next = header ? 'hunk' : !inHunk ? 'meta' : patch[from] === '+' ? 'add' : patch[from] === '-' ? 'remove' : 'context';
      if (kind !== next) {
        if (from > run) fragment.append(text(`diff-${kind}`, patch.slice(run, from)));
        kind = next;
        run = from;
      }
      from = patch.indexOf('\n', from) + 1 || patch.length;
    }
    fragment.append(text(`diff-${kind}`, patch.slice(run, from)));
    if (from < diff.length) fragment.append(text('diff-limit', '\n… Diff preview truncated.'));
    pre.replaceChildren(fragment);
  }

  async function load(file) {
    if (!scope) return;
    const current = ++revision;
    refresh.disabled = true;
    needsRefresh = false;
    status.className = '';
    status.textContent = 'Reading Git changes…';
    if (file === undefined) clearView();
    else clearDiff();
    try {
      const result = await inspectGit(file === undefined ? scope : { ...scope, file });
      if (current !== revision) return;
      if (result.status === 'not-repository') {
        clearView();
        status.textContent = 'This directory is not a Git repository.';
        return;
      }
      if (result.status !== 'ready') {
        if (result.status === 'unavailable' && scope.handle) onUnavailable();
        else clearView();
        status.className = 'error';
        status.textContent = result.message;
        return;
      }
      root.hidden = false;
      root.textContent = `Worktree: ${result.root}`;
      status.textContent = result.files.length ?
        `${result.files.length} changed file(s). Select one to preview its diff.` : 'No Git changes in this worktree.';
      if (file !== undefined) {
        preview.hidden = false;
        fileName.textContent = file;
        paintDiff(staged, result.staged, 'No staged diff for this file.');
        paintDiff(unstaged, result.unstaged, result.files.find(item => item.path === file)?.index === '?' ?
          'Untracked file (no tracked diff).' : 'No unstaged diff for this file.');
        files.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
        files.querySelector(`[data-path="${CSS.escape(file)}"]`)?.setAttribute('aria-pressed', 'true');
      } else {
        const rows = document.createDocumentFragment();
        for (const item of result.files) rows.append(row(item));
        files.append(rows);
      }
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

  refresh.addEventListener('click', () => { if (!refresh.disabled) void load(); });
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
  };
};
