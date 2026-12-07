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
  const start = project({ type: 'tool_execution_start', agent, toolCallId: 'edit-1', toolName: 'edit',
    args: { path: 'change.txt', input: 'safe patch', private: 'PRIVATE_ARGUMENT_SENTINEL' } });
  assert.equal(start.kind, 'tool');
  assert.equal(start.toolCallId, 'edit-1');
  assert.equal(start.state, 'running');
  assert.equal(start.primaryTarget, 'change.txt');
  assert.doesNotMatch(JSON.stringify(start), /PRIVATE_ARGUMENT_SENTINEL/);
  const progress = project({ type: 'tool_execution_update', agent, toolCallId: 'edit-1', toolName: 'edit',
    partialResult: { content: [{ type: 'text', text: 'Applying the change' }] } });
  assert.equal(progress.state, 'running');
  assert.equal(progress.progress, 'Applying the change');
  const applied = project({ type: 'tool_execution_end', agent, toolCallId: 'edit-1', toolName: 'edit',
    result: { content: [{ type: 'text', text: 'token=PRIVATE_RESULT_SENTINEL' }], details: { perFileResults: [
      { path: 'change.txt', diff: '--- a/change.txt\n+++ b/change.txt\n@@\n-before\n+after\n' },
    ] } } });
  assert.equal(applied.state, 'completed');
  assert.equal(applied.editChanges.kind, 'applied');
  assert.match(applied.editChanges.files[0].diff, /\+after/);
  assert.doesNotMatch(JSON.stringify(applied), /PRIVATE_RESULT_SENTINEL|PRIVATE_ARGUMENT_SENTINEL/);
  assert.equal(project({ type: 'tool_execution_start', agent: { kind: 'subagent' },
    toolCallId: 'other', toolName: 'read' }), null);
  assert.equal(project({ type: 'agent_start', agent: { kind: 'subagent' } }), null);
});

test('terminal agent end interrupts held tools before reporting the settled result', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  project({ type: 'tool_execution_start', agent, toolCallId: 'held-1', toolName: 'read', args: { path: 'notes.txt' } });
  const updates = project({ type: 'agent_end', agent, isError: true });
  assert.equal(updates[0].kind, 'tool');
  assert.equal(updates[0].toolCallId, 'held-1');
  assert.equal(updates[0].state, 'interrupted');
  assert.equal(updates[1].kind, 'result');
  assert.equal(updates[1].status, 'error');
});

test('message start/end distinguish ordinary work from reasoning without disclosing private bytes', () => {
  const project = createEventProjector();
  const agent = { kind: 'main' };
  assert.deepEqual(project({ type: 'thinking_start', agent }), { kind: 'phase', phase: 'reasoning' });
  assert.deepEqual(project({ type: 'message_end', agent, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' },
  ] } }), { kind: 'phase', phase: 'working' });
});
