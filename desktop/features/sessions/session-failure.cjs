function validFailedEntryId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\s\p{Cc}]/u.test(id);
}

// The newest conversational entry decides eligibility. Warnings and usage
// records are not messages, and synthetic placeholders cannot hide a failure.
function latestFailedAssistant(newestFirst) {
  for (const entry of newestFirst) {
    if (entry.type === 'reset_boundary') return;
    if (entry.type === 'custom_message' && entry.customType === 'skill-prompt' && entry.attribution === 'user') return;
    if (entry.type !== 'message' || entry.message?.synthetic === true || entry.message?.attribution === 'agent') continue;
    if (entry.message?.role === 'user' || entry.message?.role === 'toolResult') return;
    if (entry.message?.role !== 'assistant') continue;
    const message = entry.message;
    if (message.stopReason === 'error' && message.model !== '<synthetic>' && validFailedEntryId(entry.id)) return entry.id;
    return;
  }
}

// Call only after expectedModel() has validated all IDs and the canonical
// leaf-to-root chain from this same response.
function canonicalFailedAssistant({ entries, leafId }) {
  const index = new Map(entries.map(entry => [entry.id, entry]));
  function* newestFirst() {
    for (let id = leafId; id !== null;) {
      const entry = index.get(id);
      yield entry;
      id = entry.parentId;
    }
  }
  return latestFailedAssistant(newestFirst());
}

module.exports = { latestFailedAssistant, canonicalFailedAssistant, validFailedEntryId };
