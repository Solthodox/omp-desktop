'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeVibeWorker,
  normalizeVibeWorkers,
  projectWorkerTranscript,
  sanitizeWorkerMessage,
} = require('./vibe-state.cjs');

test('normalizeVibeWorker preserves fast/good tiers, bounds fields, and drops invalid rows', () => {
  assert.equal(normalizeVibeWorker(null), null);
  assert.equal(normalizeVibeWorker({ id: '   ' }), null);

  const worker = normalizeVibeWorker({
    id: 'vault-math',
    cli: 'good',
    state: 'running',
    killed: false,
    model: 'deepseek/deepseek-flash',
    turns: 3,
    queued: 1,
    currentTool: 'read',
    currentToolArgs: 'src/Vault.sol',
    trace: Array.from({ length: 25 }, (_, i) => `tool-${i}`),
    outputTail: Array.from({ length: 30 }, (_, i) => `line-${i}`),
    lastActivityAt: 1700000000000,
  });
  assert.equal(worker.id, 'vault-math');
  assert.equal(worker.cli, 'good');
  assert.equal(worker.state, 'running');
  assert.equal(worker.turns, 3);
  assert.equal(worker.queued, 1);
  assert.equal(worker.trace.length, 16);
  assert.equal(worker.trace[0], 'tool-9');
  assert.equal(worker.outputTail.length, 20);
  assert.equal(worker.outputTail[0], 'line-10');

  const list = normalizeVibeWorkers([
    { id: 'aux-batch', cli: 'fast', state: 'idle' },
    { id: 'aux-batch', cli: 'good', state: 'dead' },
    { id: 'router', cli: 'invalid', state: 'bogus' },
  ]);
  assert.equal(list.length, 2);
  assert.equal(list[0].cli, 'fast');
  assert.equal(list[1].cli, 'fast');
  assert.equal(list[1].state, 'idle');
});

test('projectWorkerTranscript keeps public turns and tool calls while stripping private channels', () => {
  const entries = projectWorkerTranscript([
    { role: 'system', content: 'SECRET_SYS' },
    { role: 'developer', content: 'SECRET_DEV' },
    { role: 'user', content: 'Check rounding in withdraw()', synthetic: false },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'PRIVATE_REASONING' },
        { type: 'toolCall', name: 'read', arguments: { path: 'src/Vault.sol' } },
        { type: 'text', text: 'Found rounding down on line 42.' },
      ],
    },
    { role: 'assistant', channel: 'reasoning', content: 'HIDDEN' },
    { role: 'user', synthetic: true, content: 'SYNTHETIC_SKIP' },
  ]);

  assert.equal(entries.length, 2);
  assert.equal(entries[0].role, 'user');
  assert.equal(entries[0].text, 'Check rounding in withdraw()');
  assert.equal(entries[1].role, 'assistant');
  assert.equal(entries[1].text, 'Found rounding down on line 42.');
  assert.deepEqual(entries[1].tools, ['read']);
  assert.ok(!JSON.stringify(entries).includes('PRIVATE_REASONING'));
  assert.ok(!JSON.stringify(entries).includes('SECRET_SYS'));
});

test('sanitizeWorkerMessage trims and normalizes CRLF', () => {
  assert.equal(sanitizeWorkerMessage('  hello\r\nworld  '), 'hello\nworld');
  assert.equal(sanitizeWorkerMessage(123), '');
});
