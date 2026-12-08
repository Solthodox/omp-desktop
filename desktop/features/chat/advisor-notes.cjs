const SEVERITIES = new Set(['nit', 'concern', 'blocker']);
const { displayText } = require('../tools/tool-feed.cjs');
const MAX_NOTES = 16;
const MAX_NOTE_LENGTH = 4096;

function sanitizeAdvisorNotes(notes) {
  if (!Array.isArray(notes) || !notes.length) return null;
  const visible = [];
  for (const item of notes.slice(0, MAX_NOTES)) {
    if (typeof item?.note !== 'string' || !item.note.trim()) continue;
    const note = displayText(item.note.slice(0, MAX_NOTE_LENGTH));
    if (!note.trim()) continue;
    const advisor = typeof item.advisor === 'string' && item.advisor.trim() ?
      displayText(item.advisor.slice(0, 160)) : '';
    visible.push({
      note,
      ...(SEVERITIES.has(item.severity) && { severity: item.severity }),
      ...(advisor && { advisor }),
    });
  }
  return visible.length ? visible : null;
}

function advisorNotes(message) {
  if (!message || message.role !== 'custom' || message.customType !== 'advisor' ||
      message.display !== true || message.attribution !== 'agent') return null;
  return sanitizeAdvisorNotes(message.details?.notes);
}

module.exports = { advisorNotes, sanitizeAdvisorNotes };

