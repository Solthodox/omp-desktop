const test = require('node:test');
const assert = require('node:assert/strict');
const { summarize } = require('./journal.js');
test('metric comparisons reset at segment boundaries and best results require keep', () => {
  const results = summarize([{ segment: 0, metric: 10, status: 'keep' }, { segment: 0, metric: 7, status: 'discard' },
    { segment: 0, metric: 8, status: 'keep' }, { segment: 1, metric: 100, status: 'keep' }], 'lower');
  assert.deepEqual(results.map(r => r.improvement), [0, 3, 2, 0]);
  assert.deepEqual(results.map(r => r.best), [10, 10, 8, 100]);
  assert.equal(summarize([{ segment: 0, metric: null }, { segment: 0, metric: 2, status: 'keep' }, { segment: 0, metric: 4 }], 'higher')[2].improvement, 2);
});

test('flagged results cannot establish the baseline or best retained metric', () => {
  const rows = summarize([{ segment: 0, metric: 1, status: 'keep', flagged: true },
    { segment: 0, metric: 10, status: 'keep' }, { segment: 0, metric: 7, status: 'discard' }], 'lower');
  assert.equal(rows[0].best, undefined);
  assert.equal(rows[1].baseline, 10);
  assert.equal(rows[2].best, 10);
  assert.equal(rows[2].improvement, 3);
});
