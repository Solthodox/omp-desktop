'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { asyncJobRows } = require('./async-jobs.cjs');

const context = {
  agent: { kind: 'main', id: 'parent-agent' },
  sessionManager: { getSessionId: () => 'session-1' },
};

test('interactive child snapshots preserve safe progress and finished results without claiming transcripts', () => {
  const rows = asyncJobRows(context, {
    running: [{
      type: 'task', id: 'job-1', agentId: 'agent-1', ownerId: 'parent-agent',
      intent: 'Inspect the selected module', status: 'running',
      progress: { text: 'Reviewed two files', completed: 2, total: 5 }, result: 'not yet final',
    }],
    recent: [{
      type: 'task', id: 'job-2', agentId: 'agent-2', ownerId: 'parent-agent',
      intent: 'Summarize the selected module', status: 'completed',
      progress: { recentOutput: ['Finished summary.'] }, result: 'Finished summary.',
    }, {
      type: 'task', id: 'foreign-job', agentId: 'agent-3', ownerId: 'other-agent',
      intent: 'Must stay private', status: 'completed', result: 'Private result.',
    }],
  });
  assert.equal(rows.sessionId, 'session-1');
  assert.deepEqual(rows.children.map(row => row.name), ['agent-1', 'agent-2']);
  assert.deepEqual(rows.children.map(({ key, task, status, progress, result, transcriptAvailable }) =>
    ({ key, task, status, progress, result, transcriptAvailable })), [
    { key: 'agent-1', task: 'Inspect the selected module', status: 'running',
      progress: { text: 'Reviewed two files', completed: 2, total: 5 }, result: '', transcriptAvailable: false },
    { key: 'agent-2', task: 'Summarize the selected module', status: 'completed',
      progress: null, result: 'Finished summary.', transcriptAvailable: false },
  ]);
});

test('interactive child projection keeps credential-like result text and rejects non-owner snapshots', () => {
  const rows = asyncJobRows(context, [{
    type: 'task', id: 'job-1', ownerId: 'parent-agent', status: 'completed',
    label: 'Safe label', result: 'Authorization: Bearer private-value',
  }]);
  assert.equal(rows.children[0].result, 'Authorization: Bearer private-value');
  assert.equal(asyncJobRows({ ...context, agent: { kind: 'child', id: 'child-agent' } }, []), null);
});
