const { savedImage } = require('../attachments/image-input.cjs');
const { createToolFeed, displayText, validToolCall, projectChildren } = require('../tools/tool-feed.cjs');
const { advisorNotes } = require('../chat/advisor-notes.cjs');
const { normalizeTodoPhases } = require('../chat/todo-state.cjs');
const { normalizeVibeWorkers } = require('../chat/interactive/vibe-state.cjs');
const { sanitizeTurnError } = require('../chat/error-text.cjs');
const { authoredSkill } = require('./authored-skill.cjs');

function invalidModel() {
  throw new Error('Saved primary model is unverifiable; repair the session in the CLI.');
}

// OMP supplies the canonical leaf. Never substitute the last physical entry.
function expectedModel({ entries, leafId }) {
  if (!Array.isArray(entries) || typeof leafId !== 'string' || !leafId) invalidModel();
  const indexed = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || indexed.has(entry.id)) invalidModel();
    indexed.set(entry.id, entry);
  }
  // Walking backwards makes the first explicit pick for a role its effective one.
  let role, chosen, explicitDefault, legacy, sawLegacy = false;
  for (let id = leafId; id !== null;) {
    const entry = indexed.get(id);
    if (!entry) invalidModel();
    indexed.delete(id); // a repeated id on this path is a cycle
    if (entry.type === 'model_change') {
      const entryRole = entry.role ?? 'default';
      if (typeof entryRole !== 'string' || !entryRole || typeof entry.model !== 'string' || !entry.model) invalidModel();
      role ??= entryRole === 'fallback' ? 'default' : entryRole;
      if (role === entryRole) chosen ??= entry.model;
      if (entryRole === 'default') explicitDefault ??= entry.model;
    } else if (!sawLegacy && entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.model !== '<synthetic>') {
      sawLegacy = true;
      const { provider, model } = entry.message;
      if (typeof provider === 'string' && provider && !provider.includes('/') && typeof model === 'string' && model) legacy = `${provider}/${model}`;
    }
    id = entry.parentId;
  }
  const spec = chosen ?? explicitDefault ?? legacy;
  if (typeof spec !== 'string' || /[\s\x00-\x1f\x7f]/u.test(spec)) invalidModel();
  const slash = spec.indexOf('/');
  if (slash < 1 || slash === spec.length - 1 || spec.slice(slash + 1) === '<synthetic>') invalidModel();
  return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

// Both the passive reader and the writer's public RPC pages use this allowlist.
function historyProjection({ textOnly = false } = {}) {
  const rows = [], positions = textOnly ? null : new Map(), tools = textOnly ? null : createToolFeed();
  function put(card, at) {
    const row = { role: 'tool', ...card, ...(at !== undefined && { at }) };
    const index = positions.get(card.toolCallId);
    if (index === undefined) {
      positions.set(card.toolCallId, rows.length);
      rows.push(row);
    } else rows[index] = row;
  }
  return {
    notice(text, extra = {}) { rows.push({ role: 'notice', text: displayText(text), ...extra }); },
    compaction({ method, tokensBefore, tokensAfter, summary }) {
      const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
      rows.push({ role: 'compaction',
        method: ['remote', 'soft', 'handoff', 'snapcompact', 'shake'].includes(method) ? method : undefined,
        tokensBefore: tokenCount(tokensBefore), tokensAfter: tokenCount(tokensAfter),
        text: typeof summary === 'string' ? displayText(summary.slice(0, 100000)) : '' });
    },
    add(messages, entryId, timestamp) {
      if (!Array.isArray(messages)) throw new Error('Invalid saved messages page.');
      const at = !textOnly && typeof timestamp === 'string' && /^\d{4}-\d\d-\d\dT/u.test(timestamp) ?
        Date.parse(timestamp) : NaN;
      const recordedAt = Number.isFinite(at) ? at : undefined;
      for (const raw of messages) {
        if (!raw || raw.synthetic === true) continue;
        const skill = authoredSkill(raw);
        const message = skill ? { role: 'user', command: true,
          content: textOnly ? skill.text : [{ type: 'text', text: skill.text }, ...skill.blocks] } : raw;
        if (textOnly && message.role !== 'user' && message.role !== 'assistant') continue;
        if (!textOnly && message.role === 'toolResult') {
          const card = tools.result(message);
          if (card) {
            if (message.toolName === 'todo' && Array.isArray(message.details?.phases) && !message.details?.uncommitted) {
              card.todoPhases = normalizeTodoPhases(message.details.phases);
            }
            if (typeof message.toolName === 'string' && message.toolName.startsWith('vibe_') && Array.isArray(message.details?.screens)) {
              card.vibeWorkers = normalizeVibeWorkers(message.details.screens);
            }
            put(card, recordedAt);
          }
          continue;
        }
        const custom = !textOnly && message.role === 'custom' && message.display === true && message.customType !== 'skill-prompt';
        if (textOnly && message.role === 'user' && message.attribution === 'agent') continue;
        if (!textOnly && (!custom && message.role !== 'user' && message.role !== 'assistant' ||
            message.role === 'user' && message.attribution === 'agent')) continue;
        if (custom && message.customType === 'advisor') {
          const notes = advisorNotes(message);
          if (notes) rows.push({ role: 'advisor', notes, ...(recordedAt !== undefined && { at: recordedAt }) });
          continue;
        }
        if (custom && message.customType === 'async-result') {
          const children = projectChildren(message.details);
          if (children?.length) rows.push({ role: 'subagents', children,
            ...(recordedAt !== undefined && { at: recordedAt }) });
          continue;
        }
        if (custom && message.customType === 'live-delegation' && message.attribution === 'agent' &&
            typeof message.content === 'string') {
          const text = displayText(message.content).trim();
          if (text) rows.push({ role: 'live', text, ...(recordedAt !== undefined && { at: recordedAt }) });
          continue;
        }
        if (custom && typeof message.customType === 'string' && message.customType.startsWith('irc:')) {
          const from = typeof message.details?.from === 'string' ? displayText(message.details.from.slice(0, 120)).trim() : '';
          let body = typeof message.details?.message === 'string' ? displayText(message.details.message).trim() : '';
          if (!body && typeof message.content === 'string') {
            body = displayText(message.content)
              .replace(/^<irc>\s*/i, '')
              .replace(/\s*<\/irc>\s*$/i, '')
              .replace(/^Incoming IRC message from agent `[^`]+`[^\n]*:\s*/i, '')
              .replace(/\n+(?:Sent while waiting\/working\.|If response expected, reply via `write`)[\s\S]*$/i, '')
              .trim();
          }
          if (body) {
            rows.push({ role: 'irc', from, text: body, ...(recordedAt !== undefined && { at: recordedAt }) });
          }
          continue;
        }
        const role = custom ? 'notice' : message.role;
        let images = [], texts = [], unavailableAttachments = skill?.omitted ?? 0, textBlocks = 0;
        function flush() {
          const originalText = texts.join('\n');
          const text = displayText(originalText);
          if ((role === 'assistant' ? /\S/u.test(text) : Boolean(text)) || !textOnly && (images.length || unavailableAttachments)) {
            const originalPrompt = role === 'user' && entryId && textBlocks <= 1 &&
              (!message.attribution || message.attribution === 'user') &&
              !message.command && !message.redacted && text === originalText ?
              { text: originalText, images, unavailableAttachments } : undefined;
            rows.push({ role, text, images, unavailableAttachments,
              ...(recordedAt !== undefined && { at: recordedAt }),
              ...(entryId && (role === 'user' || role === 'assistant') && { entryId }),
              ...(originalPrompt && { originalPrompt }) });
          }
        }
        if (typeof message.content === 'string') { texts.push(message.content); textBlocks++; }
        else if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block?.type === 'text' && typeof block.text === 'string') { texts.push(block.text); textBlocks++; }
            else if (!textOnly && block?.type === 'image') {
              const image = savedImage(block);
              if (image) images.push(image);
              else unavailableAttachments++;
            } else if (message.role === 'assistant' && validToolCall(block)) {
              const card = !textOnly && tools.request(block);
              if (textOnly || card) {
                flush();
                images = []; texts = []; unavailableAttachments = 0;
                if (card) put(card, recordedAt);
              }
            }
          }
        }
        flush();
        if (!textOnly && message.role === 'assistant' && message.stopReason === 'error') {
          const errText = sanitizeTurnError(message.errorMessage) || 'OMP reply failed.';
          rows.push({ role: 'error', text: errText, ...(recordedAt !== undefined && { at: recordedAt }) });
        }
      }
    },
    finish(settled = true) {
      if (!textOnly && settled) for (const card of tools.interrupt()) put(card);
      return rows;
    },
  };
}

function projectMessages(messages) {
  const projection = historyProjection();
  projection.add(messages);
  return projection.finish();
}

function historyPager() {
  const projection = historyProjection(), cursors = new Set();
  let count = 0, total, done = false;
  function invalid() { throw new Error('Incomplete or inconsistent saved messages page. Retry resume.'); }
  return {
    add(page) {
      if (done || !page || !Number.isSafeInteger(page.totalMessages) || page.totalMessages < 0 || !Array.isArray(page.messages)) invalid();
      total ??= page.totalMessages;
      count += page.messages.length;
      const cursor = page.nextCursor;
      if (total !== page.totalMessages || count > total || (cursor === undefined) !== (count === total)) invalid();
      if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !cursor || !page.messages.length || cursors.has(cursor)) invalid();
        cursors.add(cursor);
      }
      projection.add(page.messages);
      done = cursor === undefined;
      return cursor;
    },
    finish() {
      if (!done) invalid();
      return projection.finish();
    },
  };
}

module.exports = { expectedModel, projectMessages, historyPager, historyProjection };
