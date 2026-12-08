window.createTurnEvidence = function createTurnEvidence({ icon, jumpToActivity }) {
  const LIMIT = 20;
  const failures = new Map([['denied', 'Denied'], ['failed', 'Failed'], ['interrupted', 'Interrupted']]);

  function result(card) {
    const { state, name, changes, images } = card.update;
    if (failures.has(state)) return `${name} · ${failures.get(state)}`;
    if (state !== 'completed' || (!changes?.length && !images?.length && (name === 'read' || !card.hasOutput))) return;
    const first = changes?.find(change => change.path || change.sourcePath);
    const path = first?.path ?? first?.sourcePath;
    let label = `${name} · Completed`;
    if (path) {
      label += ` · ${path}`;
      if (changes.length > 1) label += ` (${changes.length} ${card.update.changesOmitted ? 'shown' : 'files'})`;
    } else if (images?.length) label += ' · Image result';
    else if (changes?.length) label += ' · Changes';
    return label;
  }

  function section(item, title, count, entries) {
    if (!count) return;
    const details = document.createElement('details');
    details.className = 'evidence-disclosure';
    const summary = document.createElement('summary');
    summary.append(icon('disclosure'), `${title} · ${count}`);
    const list = document.createElement('ul');
    for (const { label, card, glyph } of entries) {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      const content = document.createElement('span');
      content.textContent = label;
      button.append(icon(glyph), content);
      button.addEventListener('click', () => jumpToActivity(card));
      row.append(button);
      list.append(row);
    }
    details.append(summary, list);
    if (count > entries.length) {
      const more = document.createElement('p');
      more.textContent = 'More in the activity above';
      details.append(more);
    }
    item.append(details);
  }

  return function renderTurnEvidence(cards) {
    const results = [], sources = [], seen = new Set();
    let resultCount = 0;
    for (const card of cards) {
      const label = result(card);
      if (label && ++resultCount <= LIMIT) {
        results.push({ label, card, glyph: card.update.images?.length ? 'image' : 'file' });
      }
      if (!card.hasOutput || card.update.state !== 'completed' || card.update.name !== 'read') continue;
      for (const { kind, target } of card.update.sources ?? []) {
        const key = `${kind}:${target}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (sources.length < LIMIT) sources.push({ card, label: `${kind === 'web' ? 'Web' : 'File'} · ${target}`,
          glyph: kind === 'web' ? 'globe' : 'file' });
      }
    }
    if (!resultCount && !seen.size) return;
    const item = document.createElement('li');
    item.className = 'turn-evidence';
    section(item, 'Results', resultCount, results);
    section(item, 'Sources', seen.size, sources);
    return item;
  };
};
