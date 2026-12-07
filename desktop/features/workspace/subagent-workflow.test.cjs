'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SubagentRoster } = require('../subagents/roster.cjs');

test('roster tokens scope completed child reads to the current run and terminal rows cannot resurrect', async () => {
  const roster = new SubagentRoster();
  roster.beginRun();
  roster.ingestSnapshot([{ id: 'worker-1', task: 'compile', status: 'running', capabilities: { transcript: true } }]);
  const [running] = roster.list();
  assert.ok(running.token);
  assert.notEqual(running.token, 'worker-1');
  roster.ingestEvent({ type: 'subagent_end', payload: { id: 'worker-1', status: 'completed' } });
  roster.ingestSnapshot([{ id: 'worker-1', task: 'compile', status: 'running' }]);
  assert.equal(roster.list()[0].status, 'completed');
  assert.equal(await roster.read(running.token, async () => 'transcript'), 'transcript');
});

test('roster rejects a read that completes after run invalidation', async () => {
  const roster = new SubagentRoster();
  roster.beginRun();
  roster.ingestSnapshot([{ id: 'child-a', task: 'task', status: 'running', capabilities: { transcript: true } }]);
  const [child] = roster.list();
  let finish;
  const read = roster.read(child.token, () => new Promise(resolve => { finish = resolve; }));
  roster.beginRun();
  finish('late transcript');
  await assert.rejects(read, /changed while loading/);
});

test('child controls require explicit capabilities and terminal tasks are not actionable', () => {
  const roster = new SubagentRoster();
  roster.beginRun();
  roster.ingestSnapshot([
    { id: 'unverified', task: 'unverified', status: 'running', canStop: true },
    { id: 'verified', task: 'verified', status: 'running', capabilities: { steer: true, stop: true } },
  ]);
  const rows = roster.list();
  assert.equal(rows.find(row => row.task === 'unverified').canStop, false);
  assert.equal(rows.find(row => row.task === 'verified').canSteer, true);
  roster.ingestEvent({ type: 'subagent_end', payload: { id: 'verified', status: 'completed' } });
  const terminal = roster.list().find(row => row.task === 'verified');
  assert.equal(terminal.canStop, false);
  assert.equal(terminal.canSteer, false);
});
test('transcript projection keeps only bounded public text entries', () => {
  const { safeTranscript } = require('../subagents/roster.cjs');
  const entries = safeTranscript([
    { role: 'assistant', text: 'public result', reasoning: 'private thought' },
    { role: 'system', text: 'system prompt' },
    { role: 'assistant', content: [{ type: 'text', text: 'unsupported compound body' }] },
  ]);
  assert.deepEqual(entries, [{ role: 'assistant', text: 'public result' }]);
});

test('parent task output appears only for matching child ID and owning tool call', () => {
  const roster = new SubagentRoster();
  roster.beginRun();
  roster.ingestSnapshot([
    { id: 'child-a', task: 'first', status: 'running', parentToolCallId: 'call-a' },
    { id: 'child-b', task: 'second', status: 'running', parentToolCallId: 'call-b' },
  ]);
  roster.attachParentResults('call-a', [
    { id: 'child-b', output: 'OTHER_PARENT_SENTINEL' },
    { id: 'child-a', output: 'MATCHED_RESULT' },
  ]);
  assert.equal(roster.list().find(row => row.task === 'first').result, 'MATCHED_RESULT');
  assert.equal(roster.list().find(row => row.task === 'second').result, '');
});
