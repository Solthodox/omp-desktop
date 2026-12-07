const LIMIT = 200000;
const PRIVATE = /^(?:thinking|reasoning|analysis|environment|system|developer)$/i;

function visibleText(content) {
  if (typeof content === 'string') return content.slice(0, LIMIT);
  if (!Array.isArray(content)) return '';
  return content.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('').slice(0, LIMIT);
}
function createEventProjector() {
  let nextMessage = 0, activeMessageId;
  return function projectBridgeEvent(event) {
    if (!event || typeof event !== 'object' || typeof event.type !== 'string' || event.agent?.kind !== 'main') return null;
    if (PRIVATE.test(event.type) || PRIVATE.test(event.channel || '')) return null;
    if (event.type === 'message_start') {
      const message = event.message;
      if (message?.role !== 'assistant') return null;
      activeMessageId = typeof message.id === 'string' && message.id ? message.id : `interactive-message-${++nextMessage}`;
      return null;
    }
    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent;
      if (update?.type !== 'text_delta' || typeof update.delta !== 'string' || PRIVATE.test(update.channel || '')) return null;
      const messageId = event.message?.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = messageId;
      return { kind: 'delta', messageId, text: update.delta.slice(0, LIMIT) };
    }
    if (event.type === 'message_end') {
      const message = event.message;
      const text = visibleText(message?.content ?? message?.text);
      const messageId = message?.id || activeMessageId || `interactive-message-${++nextMessage}`;
      activeMessageId = undefined;
      return message?.role === 'assistant' && text ? { kind: 'message', messageId, text } : null;
    }
    if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      const toolCallId = event.toolCallId || event.toolCall?.id;
      const name = event.toolName || event.toolCall?.name;
      if (typeof toolCallId !== 'string' || !toolCallId || typeof name !== 'string' || !name) return null;
      const state = event.type === 'tool_execution_start' ? 'running' : event.isError ? 'failed' : 'completed';
      return { kind: 'tool', toolCallId, name: name.slice(0, 120), state };
    }
    if (event.type === 'agent_end') {
      const status = event.isError || event.error ? 'error' : event.aborted ? 'interrupted' : 'completed';
      return { kind: 'result', status, settled: true, ...(status === 'error' ? { errorHint: 'OMP reply failed.' } : {}) };
    }
    return null;
  };
}
const defaultProject = createEventProjector();
module.exports = { createEventProjector, projectBridgeEvent: event => defaultProject(event) };
