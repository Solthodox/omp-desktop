'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeBtwRecord,
  upsertBtwRecord,
  mergeBtwDelta,
  formatBtwWithFiles,
} = require('./btw-state.cjs');

test('normalizeBtwRecord validates fields, follow-ups, and optional inject text', () => {
  assert.equal(normalizeBtwRecord(null), null);
  assert.equal(normalizeBtwRecord({ question: 'no id' }), null);

  const rec = normalizeBtwRecord({
    id: 'btw-1',
    leafId: 'leaf-a',
    question: 'What does this file do?',
    answer: 'It normalizes BTW records.',
    status: 'complete',
    createdAt: 1000,
    updatedAt: 1100,
    followUps: [{ question: 'Any edge cases?', answer: 'Yes.', status: 'complete', createdAt: 1200, updatedAt: 1300 }],
  }, 'Focus on edge cases.');

  assert.equal(rec.id, 'btw-1');
  assert.equal(rec.leafId, 'leaf-a');
  assert.equal(rec.followUps.length, 1);
  assert.equal(rec.inject, 'Focus on edge cases.');
});

test('upsertBtwRecord orders newest-first and mergeBtwDelta streams into the active turn', () => {
  const older = normalizeBtwRecord({ id: 'a', question: 'First', answer: 'Done', status: 'complete', createdAt: 100 });
  const newer = normalizeBtwRecord({ id: 'b', question: 'Second', answer: '', status: 'running', createdAt: 200 });

  let records = upsertBtwRecord([], older);
  records = upsertBtwRecord(records, newer);
  assert.deepEqual(records.map(r => r.id), ['b', 'a']);

  records = mergeBtwDelta(records, 'b', 'Hello ');
  records = mergeBtwDelta(records, 'b', 'world');
  assert.equal(records[0].answer, 'Hello world');
  assert.equal(records[0].status, 'running');

  const withFollowUp = normalizeBtwRecord({
    id: 'b',
    question: 'Second',
    answer: 'Hello world',
    status: 'complete',
    createdAt: 200,
    followUps: [{ question: 'More?', answer: '', status: 'running', createdAt: 300 }],
  });
  records = upsertBtwRecord(records, withFollowUp);
  records = mergeBtwDelta(records, 'b', 'Sure!');
  assert.equal(records[0].followUps[0].answer, 'Sure!');
});

test('formatBtwWithFiles prefixes unique @file references cleanly', () => {
  assert.equal(formatBtwWithFiles('Explain this', []), 'Explain this');
  assert.equal(
    formatBtwWithFiles('Explain this', ['src/a.js', '@src/b.js', 'src/a.js']),
    '@src/a.js @src/b.js\n\nExplain this',
  );
  assert.equal(
    formatBtwWithFiles('Explain this', ['/home/user/Downloads/spec.pdf', 'src/a.js']),
    '[Attached file: /home/user/Downloads/spec.pdf]\n@src/a.js\n\nExplain this',
  );
});
