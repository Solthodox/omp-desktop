const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createEventProjector } = require('./event-projection.cjs');

test('projects main-agent working, reasoning, responding, and ask-tool events without reasoning bytes', () => {
  const project = createEventProjector();
  const agent = { kind: 'main' };
  assert.deepEqual(project({ type: 'agent_start', agent }), { kind: 'phase', phase: 'working' });
  assert.deepEqual(project({ type: 'message_start', agent, message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' },
  ] } }), null, 'hidden reasoning content is not a public phase');
  assert.deepEqual(project({ type: 'thinking_start', agent }), { kind: 'phase', phase: 'reasoning' });
  assert.equal(project({ type: 'message_update', agent, assistantMessageEvent: {
    type: 'thinking_delta', delta: 'PRIVATE_REASONING_SENTINEL',
  } }), null);
  assert.deepEqual(project({ type: 'thinking_end', agent }), { kind: 'phase', phase: 'working' });
  assert.equal(project({ type: 'message_update', agent, message: { channel: 'analysis' },
    assistantMessageEvent: { type: 'text_delta', delta: 'PRIVATE_CHANNEL_SENTINEL' } }), null);
  assert.deepEqual(project({ type: 'message_update', agent, message: { id: 'answer' }, assistantMessageEvent: {
    type: 'text_delta', delta: 'Visible response',
  } }), { kind: 'delta', messageId: 'answer', text: 'Visible response' });
  const args = { path: 'change.txt', i: 'Reviewing settings scope', input: 'safe patch',
    private: 'PRIVATE_ARGUMENT_SENTINEL' };
  const requestUpdates = project({ type: 'message_update', agent, message: { role: 'assistant' },
    assistantMessageEvent: { type: 'toolcall_end', toolCall: { type: 'toolCall', id: 'edit-1', name: 'edit', arguments: args } } });
  assert.deepEqual(requestUpdates[0], { kind: 'phase', phase: null });
  const requested = requestUpdates.at(-1);
  assert.equal(requested.kind, 'tool');
  assert.equal(requested.intent, 'Reviewing settings scope');
  assert.equal(requested.state, 'requested');
  assert.doesNotMatch(JSON.stringify(requested), /PRIVATE_ARGUMENT_SENTINEL/);
  const start = project({ type: 'tool_execution_start', agent, toolCallId: 'edit-1', toolName: 'edit', args });
  assert.equal(start.state, 'running');
  assert.equal(start.intent, 'Reviewing settings scope');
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
  assert.equal(applied.resultText, 'token=PRIVATE_RESULT_SENTINEL');
  assert.equal(applied.progress, 'token=PRIVATE_RESULT_SENTINEL');
  assert.doesNotMatch(JSON.stringify(applied), /PRIVATE_ARGUMENT_SENTINEL/);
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

test('private reasoning events do not create a visible Thinking phase', () => {
  const project = createEventProjector();
  const agent = { kind: 'main' };
  assert.deepEqual(project({ type: 'thinking_start', agent }), { kind: 'phase', phase: 'reasoning' });
  assert.deepEqual(project({ type: 'message_update', agent, assistantMessageEvent: {
    type: 'thinking_start', channel: 'analysis',
  } }), { kind: 'phase', phase: null }, 'a private block clears the preceding public indicator');
  assert.equal(project({ type: 'message_update', agent, assistantMessageEvent: {
    type: 'thinking_delta', delta: 'PRIVATE_REASONING_SENTINEL',
  } }), null);
  assert.deepEqual(project({ type: 'message_end', agent, message: { role: 'assistant', channel: 'analysis',
    content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING_SENTINEL' }] } }), null);
});

test('a final message containing public text and a tool request keeps both, without reusing its message ID', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  const events = project({ type: 'message_end', agent, message: { role: 'assistant', content: [
    { type: 'text', text: 'I will check the settings.' },
    { type: 'toolCall', id: 'read-call', name: 'read', arguments: { path: 'settings.yml', i: 'Reviewing settings' } },
  ] } });
  assert.equal(events[0].text, 'I will check the settings.');
  assert.ok(events.some(item => item.kind === 'tool' && item.intent === 'Reviewing settings'));
  const next = project({ type: 'message_end', agent, message: { role: 'assistant', content: 'Done.' } });
  assert.notEqual(next.messageId, events[0].messageId);
});

test('projects only the Advisor custom-message details, not its raw steering wrapper', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  const event = project({ type: 'message_end', agent, message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    content: '<advisory severity="concern">DO NOT DISPLAY RAW WRAPPER</advisory>',
    details: { notes: [{ note: 'Keep the parser inert.', severity: 'concern', advisor: 'reviewer' }] },
  } });
  assert.deepEqual(event, { kind: 'advisor', notes: [
    { note: 'Keep the parser inert.', severity: 'concern', advisor: 'reviewer' },
  ] });
  assert.doesNotMatch(JSON.stringify(event), /advisory severity|DO NOT DISPLAY RAW WRAPPER/);
  assert.equal(project({ type: 'message_end', agent, message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    content: '<advisory severity="blocker">PRIVATE FALLBACK</advisory>',
  } }), null);
  assert.equal(project({ type: 'message_end', agent: { kind: 'subagent' }, message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    details: { notes: [{ note: 'child note' }] },
  } }), null);
  assert.equal(project({ type: 'message_end', agent, channel: 'analysis', message: {
    role: 'custom', customType: 'advisor', display: true, attribution: 'agent',
    details: { notes: [{ note: 'PRIVATE_REASONING_SENTINEL' }] },
  } }), null);
});

test('projects assistant stopReason=error and errorMessage through agent_end even when isError is omitted', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  project({ type: 'agent_start', agent });
  const endPhase = project({ type: 'message_end', agent, message: {
    role: 'assistant', content: [], stopReason: 'error',
    errorMessage: 'Codex error event: This content was flagged for possible cybersecurity risk. (code=cyber_policy)',
  } });
  assert.deepEqual(endPhase, { kind: 'phase', phase: null });
  const result = project({ type: 'agent_end', agent, messages: [] });
  assert.equal(result.kind, 'result');
  assert.equal(result.status, 'error');
  assert.equal(result.settled, true);
  assert.match(result.errorHint, /cyber_policy/);
});

test('extracts trailing assistant error from agent_end.messages and redacts credentials', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  project({ type: 'agent_start', agent });
  const result = project({ type: 'agent_end', agent, messages: [
    { role: 'user', content: 'audit' },
    { role: 'assistant', content: [], stopReason: 'error',
      errorMessage: 'Request failed with Bearer SECRET_TOKEN_123 and api_key=MY_SECRET_KEY at https://user:pass@api.example.com' },
  ] });
  assert.equal(result.kind, 'result');
  assert.equal(result.status, 'error');
  assert.doesNotMatch(result.errorHint, /SECRET_TOKEN_123|MY_SECRET_KEY|user:pass/);
  assert.match(result.errorHint, /\[redacted\]/);
});

test('projects assistant stopReason=aborted as interrupted', () => {
  const project = createEventProjector(), agent = { kind: 'main' };
  project({ type: 'agent_start', agent });
  project({ type: 'message_end', agent, message: { role: 'assistant', content: [], stopReason: 'aborted' } });
  const result = project({ type: 'agent_end', agent });
  assert.equal(result.kind, 'result');
  assert.equal(result.status, 'interrupted');
});
