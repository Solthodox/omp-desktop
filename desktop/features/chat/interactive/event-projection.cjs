const { createToolFeed } = require('../../tools/tool-feed.cjs');

const LIMIT = 200000;
const PRIVATE = /^(?:thinking|reasoning|analysis|environment|system|developer)$/i;
function visibleText(content) {
  if (typeof content === 'string') return content.slice(0, LIMIT);
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string' &&
    !PRIVATE.test(part.channel || '')).map(part => part.text).join('').slice(0, LIMIT);
}
function createEventProjector() {
  let nextMessage = 0, activeMessageId, phase;
  const tools = createToolFeed();
  const setPhase = value => {
    if (phase === value) return null;
    phase = value;
    return { kind: 'phase', phase: value };
  };
  return function projectBridgeEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.agent?.kind !== 'main') return null;
    const privateChannel = PRIVATE.test(event.channel || '');
    if (event.type === 'agent_start') return setPhase('working');
    if (event.type === 'thinking_start' || event.type === 'reasoning_start') return setPhase('reasoning');
    if (event.type === 'thinking_end' || event.type === 'reasoning_end') return setPhase('working');
    if (event.type === 'tool_execution_start' || event.type === 'tool_stream_update' ||
        event.type === 'tool_execution_update' || event.type === 'tool_execution_end') {
      const card = tools.accept(event)[0];
      if (!card) return null;
      return { kind: 'tool', ...card, state: event.type === 'tool_execution_start' ? 'running' : card.state };
    }
    if (privateChannel && event.type !== 'message_start' && event.type !== 'message_update' &&
        event.type !== 'message_end') return null;
    if (event.type === 'message_start') {
      const message = event.message;
      if (message?.role !== 'assistant') return null;
      activeMessageId = typeof message.id === 'string' && message.id ? message.id : `interactive-message-${++nextMessage}`;
      return privateChannel || Array.isArray(message.content) && message.content.some(part =>
        part?.type === 'thinking' || part?.type === 'reasoning') ? setPhase('reasoning') : setPhase('working');
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type === 'thinking_start' || update?.type === 'reasoning_start') return setPhase('reasoning');
      if (update?.type === 'thinking_end' || update?.type === 'reasoning_end') return setPhase('working');
      if (update?.type === 'thinking_delta' || update?.type === 'reasoning_delta') return setPhase('reasoning');
      if (privateChannel || PRIVATE.test(update?.channel || '') || PRIVATE.test(event.message?.channel || '') ||
          update?.type !== 'text_delta' || typeof update.delta !== 'string') return null;
      const messageId = event.message?.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = messageId;
      phase = 'responding';
      return { kind: 'delta', messageId, text: update.delta.slice(0, LIMIT) };
    }
    if (event.type === 'message_end') {
      const message = event.message;
      const messageId = message?.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = undefined;
      if (message?.role !== 'assistant') return null;
      if (privateChannel || PRIVATE.test(message.channel || '')) return setPhase('working');
      const text = visibleText(message?.content ?? message?.text);
      if (!text) return setPhase('working');
      phase = 'responding';
      return { kind: 'message', messageId, text };
    }
    if (event.type === 'agent_end') {
      const status = event.isError || event.error ? 'error' : event.aborted ? 'interrupted' : 'completed';
      const updates = tools.interrupt().map(card => ({ kind: 'tool', ...card }));
      const result = { kind: 'result', status, settled: true, ...(status === 'error' ? { errorHint: 'OMP reply failed.' } : {}) };
      phase = undefined;
      return updates.length ? [...updates, result] : result;
    }
    return null;
  };
}
const defaultProject = createEventProjector();
module.exports = { createEventProjector, projectBridgeEvent: event => defaultProject(event) };
