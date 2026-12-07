const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createEventProjector } = require('./event-projection.cjs');

test('projects main-agent working, reasoning, responding, and ask-tool events without reasoning bytes', () => {
  const project = createEventProjector();
  const agent = { kind: 'main' };
  assert.deepEqual(project({ type: 'agent_start', agent }), { kind: 'phase', phase: 'working' });
  assert.deepEqual(project({ type: 'message_start', agent, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' },
  ] } }), { kind: 'phase', phase: 'reasoning' });
  assert.equal(project({ type: 'message_update', agent, assistantMessageEvent: {
    type: 'thinking_delta', delta: 'PRIVATE_REASONING_SENTINEL',
  } }), null, 'repeated reasoning events do not emit duplicate phases');
  assert.deepEqual(project({ type: 'thinking_end', agent }), { kind: 'phase', phase: 'working' });
  assert.equal(project({ type: 'message_update', agent, message: { channel: 'analysis' },
    assistantMessageEvent: { type: 'text_delta', delta: 'PRIVATE_CHANNEL_SENTINEL' } }), null);
  assert.deepEqual(project({ type: 'message_update', agent, message: { id: 'answer' }, assistantMessageEvent: {
    type: 'text_delta', delta: 'Visible response',
  } }), { kind: 'delta', messageId: 'answer', text: 'Visible response' });
  assert.deepEqual(project({ type: 'tool_execution_start', agent, toolCallId: 'ask-1', toolName: 'ask' }), {
    kind: 'tool', toolCallId: 'ask-1', name: 'ask', state: 'running',
  });
  assert.equal(project({ type: 'agent_start', agent: { kind: 'subagent' } }), null);
});

test('message start/end distinguish ordinary work from reasoning without disclosing private bytes', () => {
  const project = createEventProjector();
  const agent = { kind: 'main' };
  assert.deepEqual(project({ type: 'thinking_start', agent }), { kind: 'phase', phase: 'reasoning' });
  assert.deepEqual(project({ type: 'message_end', agent, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' },
  ] } }), { kind: 'phase', phase: 'working' });
});
