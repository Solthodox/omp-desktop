// Only completed, allowlisted OMP tool projections are eligible. Git changes
// are a separate worktree view; this never watches or opens arbitrary paths.
window.createReportedChanges = function createReportedChanges({ icon }) {
  const list = document.getElementById('reported-changes-list');
  const status = document.getElementById('reported-changes-status');
  let scopeKey, available = false;
  let records = new Map();

  function eligible(card) {
    if (!card || card.state !== 'completed' || card.resultText === 'Sensitive preview withheld.') return [];
    if (card.name === 'edit' && card.editChanges?.kind === 'applied' && !card.editChanges.withheld)
      return (card.editChanges.files || []).filter(file => file?.path && typeof file.diff === 'string')
        .map(file => ({ path: file.path, diff: file.diff, type: 'Edit' }));
    if (card.name === 'write' && typeof card.primaryTarget === 'string' && card.primaryTarget.length > 0 && card.primaryTarget.length <= 160)
      return [{ path: card.primaryTarget, type: 'Write' }];
    return [];
  }

  function render() {
    const fragment = document.createDocumentFragment();
    let count = 0;
    for (const card of records.values()) {
      for (const change of eligible(card)) {
        if (++count > 200) break;
        const li = document.createElement('li');
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.append(icon(document, change.path));
        const path = document.createElement('span');
        path.className = 'entry-name';
        path.textContent = change.path;
        const kind = document.createElement('span');
        kind.className = 'reported-change-type';
        kind.textContent = change.type;
        summary.append(path, kind);
        details.append(summary);
        const body = document.createElement(change.diff ? 'pre' : 'p');
        body.className = change.diff ? 'reported-change-diff' : 'scope-note';
        body.textContent = change.diff ?? 'OMP reported a write without a text diff.';
        details.append(body);
        li.append(details);
        fragment.append(li);
      }
      if (count > 200) break;
    }
    list.replaceChildren(fragment);
    status.textContent = !available ? 'Open a verified chat to see OMP-reported changes.' :
      count ? `${Math.min(count, 200)} OMP-reported file change${count === 1 ? '' : 's'}${count > 200 ? ' (first 200 shown)' : ''}.` :
        'No completed OMP edits or writes in this chat.';
  }

  return {
    setScope(scope, valid) {
      const key = valid && scope?.handle ? scope.sessionId : undefined;
      if (scopeKey !== key) records = new Map();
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
