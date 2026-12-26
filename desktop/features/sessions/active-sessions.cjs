'use strict';

// This is a display-only projection, never a lease or a navigation authorization.
// Handles are minted by the receiving document's own catalog. A live writer
// without an exact current catalog identity is reported as connected but unlisted.
function projectActiveTargets(snapshot, key, targets) {
  if (!key || !snapshot?.byPath) return [];
  return targets.filter(target => target.key === key).map(target => {
    const row = snapshot.byPath.get(target.path);
    if (row && target.identity && row.identity === target.identity && row.id === target.id &&
        row.cwd === target.cwd && !row.unavailableReason) {
      const { handle, id, cwd, title, updatedAt, pinned } = row;
      return { handle, id, cwd, title, updatedAt, pinned: Boolean(pinned) };
    }
    return { id: target.id, cwd: target.cwd };
  });
}

module.exports = { projectActiveTargets };
