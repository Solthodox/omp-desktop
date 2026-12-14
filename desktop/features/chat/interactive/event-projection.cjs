const { createToolFeed, projectChildren } = require('../../tools/tool-feed.cjs');
const { advisorNotes } = require('../advisor-notes.cjs');
const { authoredSkill } = require('../../sessions/authored-skill.cjs');
const { sanitizeTurnError } = require('../error-text.cjs');

const LIMIT = 200000;
const PRIVATE = /^(?:thinking|reasoning|analysis|environment|system|developer)$/i;
function visibleText(content) {
  if (typeof content === 'string') return content.slice(0, LIMIT);
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string' &&
    !PRIVATE.test(part.channel || '')).map(part => part.text).join('').slice(0, LIMIT);
}
function trailingAssistantOutcome(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== 'assistant') continue;
    if (msg.stopReason === 'error') {
      return { status: 'error', error: sanitizeTurnError(msg.errorMessage) || '' };
    }
    if (msg.stopReason === 'aborted') {
      return { status: 'interrupted', error: '' };
    }
    return null;
  }
  return null;
}
function createEventProjector() {
  let nextMessage = 0, activeMessageId, phase, lastTurnError = null, lastTurnAborted = false;
  let tools = createToolFeed();
  const setPhase = value => {
    if (phase === value) return null;
    phase = value;
    return { kind: 'phase', phase: value };
  };
  return function projectBridgeEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.agent?.kind !== 'main') return null;
    const privateChannel = [event.channel, event.message?.channel, event.assistantMessageEvent?.channel]
      .some(channel => PRIVATE.test(channel || ''));
    if (event.type === 'agent_start') {
      tools = createToolFeed();
      lastTurnError = null;
      lastTurnAborted = false;
      return setPhase('working');
    }
    if (event.type === 'thinking_start' || event.type === 'reasoning_start')
      return setPhase(privateChannel ? null : 'reasoning');
    if (event.type === 'thinking_end' || event.type === 'reasoning_end') return setPhase('working');
    if (event.type === 'tool_execution_start' || event.type === 'tool_stream_update' ||
        event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const phaseUpdate = setPhase(null);
      const card = tools.accept(event)[0];
      if (!card) return phaseUpdate;
      const toolUpdate = { kind: 'tool', ...card, state: event.type === 'tool_execution_start' ? 'running' : card.state };
      return phaseUpdate ? [phaseUpdate, toolUpdate] : toolUpdate;
    }
    if (!privateChannel && event.type === 'message_update' && event.assistantMessageEvent?.type === 'toolcall_end') {
      const cards = tools.accept(event);
      if (cards.length) {
        const phaseUpdate = setPhase(null);
        const toolUpdates = cards.map(card => ({ kind: 'tool', ...card }));
        return phaseUpdate ? [phaseUpdate, ...toolUpdates] : toolUpdates.length === 1 ? toolUpdates[0] : toolUpdates;
      }
    }
    if (privateChannel && event.type !== 'message_start' && event.type !== 'message_update' &&
        event.type !== 'message_end') return null;
    if (event.type === 'message_start') {
      const message = event.message;
      if (message?.role !== 'assistant') return null;
      activeMessageId = message.id || `interactive-message-${++nextMessage}`;
      return setPhase(privateChannel ? null : 'working');
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type === 'error') {
        const msg = sanitizeTurnError(update.error?.errorMessage || update.error?.message || update.reason || '');
        if (msg) lastTurnError = msg;
        return setPhase(null);
      }
      if (update?.type === 'thinking_start' || update?.type === 'reasoning_start')
        return setPhase(privateChannel ? null : 'reasoning');
      if (update?.type === 'thinking_end' || update?.type === 'reasoning_end') return setPhase('working');
      if (update?.type === 'thinking_delta' || update?.type === 'reasoning_delta') return null;
      if (privateChannel || PRIVATE.test(update?.channel || '') || PRIVATE.test(event.message?.channel || '') ||
          update?.type !== 'text_delta' || typeof update.delta !== 'string') return null;
      const messageId = event.message?.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = messageId;
      phase = 'responding';
      return { kind: 'delta', messageId, text: update.delta.slice(0, LIMIT) };
    }
    if (event.type === 'message_end') {
      const message = event.message;
      const cards = privateChannel ? [] : tools.accept(event).map(card => ({ kind: 'tool', ...card }));
      if (message?.role === 'custom') {
        const skill = !privateChannel && authoredSkill(message);
        if (skill?.text) return { kind: 'user', skill: true,
          messageId: message.id || `interactive-skill-${++nextMessage}`, text: skill.text,
          images: skill.blocks.map(({ data, mimeType }) => ({ data, mimeType })), unavailableAttachments: skill.omitted };
        const notes = privateChannel ? null : advisorNotes(message);
        if (notes) return { kind: 'advisor', notes };
        if (!privateChannel && message.customType === 'async-result' &&
            message.display === true && message.attribution === 'agent') {
          const children = projectChildren(message);
          if (children?.length) return { kind: 'child-outcomes', children };
        }
      }
      if (message?.role !== 'assistant') return cards.length ? cards : null;
      const messageId = message.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = undefined;
      if (message.stopReason === 'error') {
        lastTurnError = sanitizeTurnError(message.errorMessage) || lastTurnError || 'OMP reply failed.';
        const state = setPhase(null);
        if (!cards.length) return state;
        if (state) cards.push(state);
        return cards;
      }
      if (message.stopReason === 'aborted') {
        lastTurnAborted = true;
      }
      const text = privateChannel ? '' : visibleText(message.content ?? message.text);
      if (text) {
        phase = 'responding';
        const reply = { kind: 'message', messageId, text };
        if (!cards.length) return reply;
        cards.unshift(reply);
      }
      const state = setPhase(cards.length || privateChannel ? null : 'working');
      if (!cards.length) return state;
      if (state) cards.push(state);
      return cards;
    }
    if (event.type === 'agent_end') {
      const trailing = trailingAssistantOutcome(event.messages);
      const explicitError = sanitizeTurnError(typeof event.error === 'string' ? event.error : event.error?.message || '');
      const errorText = lastTurnError || trailing?.error || explicitError;
      const status = (event.isError || event.error || lastTurnError || trailing?.status === 'error') ? 'error'
        : (event.aborted || lastTurnAborted || trailing?.status === 'interrupted') ? 'interrupted'
          : 'completed';
      const updates = tools.interrupt().map(card => ({ kind: 'tool', ...card }));
      const result = {
        kind: 'result',
        status,
        settled: true,
        ...(status === 'error' ? { errorHint: errorText || 'OMP reply failed.' } : {}),
      };
      phase = undefined;
      lastTurnError = null;
      lastTurnAborted = false;
      return updates.length ? [...updates, result] : result;
    }
    return null;
  };
}
const defaultProject = createEventProjector();
module.exports = { createEventProjector, projectBridgeEvent: event => defaultProject(event) };
