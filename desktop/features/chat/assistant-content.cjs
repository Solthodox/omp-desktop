const { displayText, WITHHELD } = require('../tools/tool-feed.cjs');

const LIMIT = 4096;
const TRUNCATED = '\n[Preview truncated]';

function projectAssistantBlock(block) {
  if (block?.type === 'text' && typeof block.text === 'string') return { role: 'assistant', text: block.text };
  if (block?.type === 'redactedThinking') return { role: 'thinking', state: 'unavailable' };
  if (block?.type !== 'thinking') return;
  if (block.narration === true) {
    if (typeof block.thinking === 'string') return { role: 'assistant', text: block.thinking };
    return;
  }
  const row = { role: 'thinking', state: 'completed' };
  if (block.summary === true && typeof block.thinking === 'string') {
    const prefix = displayText(block.thinking.slice(0, LIMIT));
    if (prefix !== WITHHELD && /\S/u.test(prefix)) {
      row.summary = block.thinking.length > LIMIT ? prefix.slice(0, LIMIT - TRUNCATED.length) + TRUNCATED : prefix;
    }
  }
  return row;
}

module.exports = { projectAssistantBlock };
