const assert = require('node:assert/strict');
const { test } = require('node:test');
const { projectAssistantBlock } = require('./assistant-content.cjs');
const { RpcConnection } = require('./rpc-connection.cjs');
const { historyProjection } = require('../sessions/session-history.cjs');
const { createToolFeed } = require('../tools/tool-feed.cjs');

const text = text => ({ type: 'text', text });
const thinking = (thinking, fields) => ({ type: 'thinking', thinking, ...fields });
const tool = { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'test.txt' } };
const opaque = { type: 'redactedThinking', data: 'ENCRYPTED_SENTINEL' };
const assistant = (...content) => ({ role: 'assistant', content });

test('only a bounded, safe provider summary can disclose reasoning prose', () => {
  assert.deepEqual(projectAssistantBlock(thinking('PRIVATE_TRACE', { thinkingSignature: 'PRIVATE_SIGNATURE', duration: 23 })),
    { role: 'thinking', state: 'completed' });
  assert.deepEqual(projectAssistantBlock(opaque), { role: 'thinking', state: 'unavailable' });
  assert.deepEqual(projectAssistantBlock(thinking('Narration', { narration: true, summary: true })),
    { role: 'assistant', text: 'Narration' });
  const input = { summary: true };
  assert.equal(projectAssistantBlock(thinking('\x1b[31mSafe summary\x1b[0m', input)).summary, 'Safe summary');
  for (const value of [' \n ', 'password: PRIVATE_SENTINEL', ' '.repeat(4096) + 'PRIVATE_SUFFIX']) {
    assert.equal(projectAssistantBlock(thinking(value, input)).summary, undefined);
  }
  const bounded = projectAssistantBlock(thinking('x'.repeat(4096) + 'PRIVATE_SUFFIX', input)).summary;
  assert.equal(bounded.length, 4096);
  assert.match(bounded, /\n\[Preview truncated\]$/);
});

test('saved reasoning and tool boundaries retain entry IDs, without promoting reasoning or narration to search', () => {
  const messages = [assistant(text('first'), thinking('private'), text('second'),
    thinking('Narration', { narration: true }), text('third'), tool, opaque, text('last'))];
  const full = historyProjection();
  full.add(messages, 'entry');
  assert.deepEqual(full.finish().map(row => [row.role, row.text, row.entryId]), [
    ['assistant', 'first', 'entry'], ['thinking', undefined, undefined],
    ['assistant', 'second\nNarration\nthird', 'entry'], ['tool', undefined, undefined],
    ['thinking', undefined, undefined], ['assistant', 'last', 'entry'],
  ]);
  const search = historyProjection({ textOnly: true });
  search.add(messages, 'entry');
  assert.deepEqual(search.finish().map(row => [row.role, row.text, row.entryId]), [
    ['assistant', 'first\nsecond\nthird', 'entry'], ['assistant', 'last', 'entry'],
  ]);
});

test('live block indices survive interleaved messages, tool references and an empty authoritative final', () => {
  const events = [];
  const connection = new RpcConnection('/unused/omp', {});
  connection.onTurn = event => events.push(event);
  connection.activeTurn = { id: 'turn' };
  connection.toolFeed = createToolFeed();
  function delta(messageId, type, contentIndex, body) {
    connection.turnFrame({ type: 'message_update', messageId, message: assistant(),
      assistantMessageEvent: { type, contentIndex, delta: body, partial: assistant(opaque) } });
  }
  function final(messageId, ...blocks) {
    connection.turnFrame({ type: 'message_end', messageId, message: assistant(...blocks) });
  }
  delta('first', 'text_delta', undefined, 'speculative');
  delta('second', 'thinking_start', 0, 'PRIVATE_TRACE');
  delta('second', 'thinking_delta', 0, 'PRIVATE_TRACE');
  delta('second', 'text_delta', -1, 'INVALID_INDEX');
  delta('second', 'text_delta', 2, 'live prose');
  final('first');
  final('second', thinking('PRIVATE_TRACE'), tool, text('final prose'));
  assert.deepEqual(events.slice(0, 4), [
    { kind: 'delta', messageId: 'first', contentIndex: 0, text: 'speculative' },
    { kind: 'thinking', messageId: 'second', contentIndex: 0, state: 'running' },
    { kind: 'delta', messageId: 'second', contentIndex: 2, text: 'live prose' },
    { kind: 'message', messageId: 'first', blocks: [] },
  ]);
  assert.equal(events[4].kind, 'tool');
  assert.deepEqual(events[5], { kind: 'message', messageId: 'second', blocks: [
    { role: 'thinking', state: 'completed', contentIndex: 0 },
    { role: 'tool', contentIndex: 1, toolCallId: 'call' },
    { role: 'assistant', text: 'final prose', contentIndex: 2 },
  ] });
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE_TRACE|ENCRYPTED_SENTINEL|INVALID_INDEX/);
});
