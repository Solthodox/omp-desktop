// Only completed, allowlisted OMP tool projections are eligible. Git changes
// are a separate worktree view; this never watches or opens arbitrary paths.
function eligibleReportedChanges(card) {
  if (!card || card.state !== 'completed') return [];
  if (card.name === 'edit' && card.editChanges?.kind === 'applied')
    return (card.editChanges.files || []).filter(file => file?.path && typeof file.diff === 'string')
      .map((file, i, files) => ({ path: file.path, diff: file.diff, type: 'Edit',
        limited: i === files.length - 1 && !!card.editChanges.truncated }));
  if (card.name === 'write' && typeof card.primaryTarget === 'string' && card.primaryTarget.length > 0 && card.primaryTarget.length <= 160)
    return [{ path: card.primaryTarget, type: 'Write' }];
  return [];
}

if (typeof module === 'object' && module.exports) {
  module.exports = { eligible: eligibleReportedChanges };
}

if (typeof window === 'object') window.createReportedChanges = function createReportedChanges({ icon }) {
  const list = document.getElementById('reported-changes-list');
  const status = document.getElementById('reported-changes-status');
  let scopeKey, available = false;
  let records = new Map();
  const views = new Map();
  const { reportedPatch, tokensFor, appendCode } = window.ompDiffPreview;
  const eligible = eligibleReportedChanges;

  function makeView(change) {
    const li = document.createElement('li');
    const details = document.createElement('details'), summary = document.createElement('summary');
    summary.title = change.path;
    summary.append(icon(document, change.path));
    const path = document.createElement('span'), kind = document.createElement('span');
    path.className = 'entry-name';
    path.textContent = change.path;
    kind.className = 'reported-change-type';
    kind.textContent = change.type;
    summary.append(path, kind);
    details.append(summary);
    if (typeof change.diff === 'string' && change.diff.length) {
      const body = document.createElement('pre');
      body.className = 'reported-change-diff omp-diff-syntax';
      // Only use the allowlisted projection, never reopen the reported path.
      // Closed entries retain searchable text without allocating token nodes.
      const patch = reportedPatch(change.diff);
      const raw = patch.rows.map(r => r.prefix + r.text + r.newline).join('');
      body.textContent = raw;
      details.append(body);
      details.addEventListener('toggle', () => {
        if (!details.open) { body.textContent = raw; return; }
        const syntax = tokensFor(patch.groups, change.path, window.ompFileSyntax, patch.truncated || change.limited);
        const fragment = document.createDocumentFragment();
        for (const row of patch.rows) {
          const line = document.createElement('span');
          line.className = 'reported-diff-row diff-' + (row.kind === 'hunk' ? 'hunk-heading' : row.kind);
          if (row.prefix) {
            const marker = document.createElement('span');
            marker.className = 'diff-prefix';
            marker.textContent = row.prefix;
            line.append(marker);
          }
          appendCode(line, row.text, syntax?.get(row)?.[row.kind === 'remove' ? 'old' : 'new']);
          fragment.append(line);
          if (row.newline) fragment.append(row.newline);
        }
        body.replaceChildren(fragment);
      });
      if (patch.truncated || change.limited) {
        const note = document.createElement('p');
        note.className = 'scope-note';
        note.textContent = 'Limited edit preview. Some changes may be omitted.';
        details.append(note);
      }
    } else {
      const note = document.createElement('p');
      note.className = 'scope-note';
      note.textContent = 'OMP reported ' + (change.type === 'Write' ? 'a write' : 'an edit') + ' without a text diff.';
      details.append(note);
    }
    li.append(details);
    return { change, li };
  }

  function render() {
    let count = 0;
    const used = new Set();
    for (const [id, card] of records) {
      for (const [index, change] of eligible(card).entries()) {
        if (++count > 200) break;
        // Reuse unchanged controls and scrollable previews across tool updates
        // (including unrelated ongoing tools) and the tab's show() refresh.
        const key = JSON.stringify([id, index]);
        used.add(key);
        let view = views.get(key);
        if (!view || ['path', 'type', 'diff', 'limited'].some(k => change[k] !== view.change[k])) {
          view?.li.remove();
          view = makeView(change);
          views.set(key, view);
        }
        const at = list.children[count - 1];
        if (at !== view.li) list.insertBefore(view.li, at || null);
      }
      if (count > 200) break;
    }
    for (const [key, view] of views) {
      if (used.has(key)) continue;
      view.li.remove();
      views.delete(key);
    }
    status.textContent = !available ? 'Open a verified chat to see OMP-reported changes.' :
      count ? `${Math.min(count, 200)} OMP-reported file change${count === 1 ? '' : 's'}${count > 200 ? ' (first 200 shown)' : ''}.` :
        'No completed OMP edits or writes in this chat.';
  }

  return {
    setScope(scope, valid) {
      const key = valid && scope?.handle ? scope.sessionId : undefined;
      if (scopeKey !== key) {
        records = new Map();
        views.clear();
        list.replaceChildren();
      }
      scopeKey = key;
      available = Boolean(key);
      render();
    },
    setHistory(history) {
      records = new Map();
      if (available) for (const entry of history || []) {
        if (entry?.role === 'tool' && !entry.archived && entry.toolCallId) records.set(entry.toolCallId, entry);
      }
      render();
    },
    update(card) {
      if (!available || !card?.toolCallId) return;
      records.set(card.toolCallId, card);
      render();
    },
    show() { render(); },
    eligible,
  };
};
