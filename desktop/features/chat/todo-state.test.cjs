'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeTodoPhases, extractTodoPhasesFromToolEnd } = require('./todo-state.cjs');

test('normalizeTodoPhases validates statuses, bounds fields, and drops empty phases', () => {
  const phases = normalizeTodoPhases([
    {
      name: 'Read',
      tasks: [
        { content: 'Read README', status: 'completed', notes: ['Checked root', 'Checked scripts'] },
        { content: 'Check contracts', status: 'in_progress', details: 'Inspect Vault.sol and Router.sol' },
        { content: 'Verify', status: 'bogus' },
        { content: '   ', status: 'pending' },
      ],
    },
    { name: 'Empty phase', tasks: [] },
  ]);
  assert.equal(phases.length, 1);
  assert.equal(phases[0].name, 'Read');
  assert.deepEqual(phases[0].tasks, [
    { content: 'Read README', status: 'completed', notes: ['Checked root', 'Checked scripts'] },
    { content: 'Check contracts', status: 'in_progress', details: 'Inspect Vault.sol and Router.sol' },
    { content: 'Verify', status: 'pending' },
  ]);
});

test('extractTodoPhasesFromToolEnd extracts committed todo snapshots and ignores uncommitted/other tools', () => {
  assert.equal(extractTodoPhasesFromToolEnd({ type: 'tool_execution_end', toolName: 'read', result: { details: { phases: [] } } }), null);
  assert.equal(extractTodoPhasesFromToolEnd({
    type: 'tool_execution_end', toolName: 'todo',
    result: { details: { uncommitted: 'stale', phases: [{ name: 'A', tasks: [{ content: 'x', status: 'pending' }] }] } },
  }), null);
  const extracted = extractTodoPhasesFromToolEnd({
    type: 'tool_execution_end', toolName: 'todo',
    result: { details: { op: 'done', phases: [{ name: 'I. Audit', tasks: [{ content: 'Check vault', status: 'completed' }] }] } },
  });
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].tasks[0].status, 'completed');
});
