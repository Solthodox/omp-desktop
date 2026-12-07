'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');
const { RpcConnection } = require('../chat/rpc-connection.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('installed OMP starts two real children and scopes live roster and transcripts to their owner',
  { skip: !omp || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let provider, writer;
    t.after(async () => { try { await writer?.stop(); } finally { try { await provider?.close(); } finally { await fixture.close(); } } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    let taskSchema, delegated = false;
    provider = await createPlanProvider({ respond: async body => {
      const messages = JSON.stringify(body.messages || []);
      if (messages.includes('SCOUT-FIXTURE-ALPHA') && !messages.includes('LAUNCH-CHILD')) {
        await sleep(250);
        return { message: { role: 'assistant', content: 'CHILD-ALPHA-RESULT' } };
      }
      if (messages.includes('SCOUT-FIXTURE-BETA') && !messages.includes('LAUNCH-CHILD')) {
        await sleep(250);
        return { message: { role: 'assistant', content: 'CHILD-BETA-RESULT' } };
      }
      if (!messages.includes('LAUNCH-CHILD')) return { message: { role: 'assistant', content: 'Fixture acknowledgement.' } };
      if (delegated) return { message: { role: 'assistant', content: 'PARENT-DELEGATION-RESULT' } };
      const tools = (body.tools || []).map(item => item.function || item);
      const tool = tools.find(item => item.name === 'task');
      if (!tool) return { message: { role: 'assistant', content: 'Task tool unavailable in OMP.' } };
      taskSchema = tool.parameters;
      delegated = true;
      const tasks = ['ALPHA', 'BETA'].map(name => ({
        name: `Fixture${name}`, agent: 'scout', task: `Read the fixture and report SCOUT-FIXTURE-${name}. Do not edit files.`,
        solutionSpace: 'one read-only fixture report',
      }));
      const args = { context: 'Disposable two-worker task roster fixture. No external files.', tasks };
      return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function',
        function: { name: 'task', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' };
    } });
    const agent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port));
    fs.appendFileSync(path.join(agent, 'config.yml'), 'setupVersion: 3\n');
    const cwd = fixture.project('subagent-live');
    const events = [];
    writer = new RpcConnection(omp, { cwd, profile: fixture.profile, mode: 'tools' },
      { env: fixture.env, version: fixture.version, newSession: true });
    writer.onTurn = event => events.push(event);
    const ready = await writer.start();
    assert.equal(ready.status, 'ready');
    assert.equal((await writer.prompt('LAUNCH-CHILD: Ask two scout agents to report ALPHA and BETA independently.')).status, 'admitted');
    const start = Date.now();
    while (writer.listChildren().length < 2) {
      if (Date.now() - start > 15000) throw new Error(`Two real OMP children did not appear: ${JSON.stringify({
        taskSchema, delegated, requests: provider.requests.length,
        events: events.slice(-8).map(event => ({ kind: event.kind, status: event.status, message: event.message })),
      })}`);
      await sleep(50);
    }
    const rows = writer.listChildren();
    assert.equal(new Set(rows.map(row => row.token)).size, 2);
    assert.ok(rows.every(row => row.token && row.task.includes('SCOUT-FIXTURE-')));
    const terminal = Date.now();
    while (writer.listChildren().some(row => !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'idle', 'parked'].includes(row.status))) {
      if (Date.now() - terminal > 20000) throw new Error(`OMP children did not settle: ${JSON.stringify(writer.listChildren())}`);
      await sleep(75);
    }
    const verified = Date.now();
    while (!writer.target?.identity || !writer.hasVerifiedProject()) {
      if (Date.now() - verified > 10000) throw new Error('The saved parent journal did not finish identity verification.');
      await sleep(50);
    }
    const finished = writer.listChildren();
    assert.equal(finished.length, 2);
    for (const row of finished) {
      assert.equal(row.canStop, false);
      assert.equal(row.transcriptAvailable, true,
        `OMP did not expose a verified transcript for ${row.task}: ${JSON.stringify({
          status: row.status, id: writer.subagents.resolve(row.token)?.id,
          progressId: writer.subagents.resolve(row.token)?.progress?.id,
          sessionFile: writer.subagents.resolve(row.token)?.sessionFile,
          target: writer.target?.path, targetVerified: Boolean(writer.target?.identity),
        })}`);
      const transcript = await writer.readChild(row.token);
      assert.equal(Array.isArray(transcript.entries), true);
      const marker = row.task.includes('ALPHA') ? 'CHILD-ALPHA-RESULT' : 'CHILD-BETA-RESULT';
      assert.ok(row.result.includes(marker), `OMP did not report ${marker} as this child’s final output.`);
      assert.equal(row.result.includes(marker === 'CHILD-ALPHA-RESULT' ? 'CHILD-BETA-RESULT' : 'CHILD-ALPHA-RESULT'), false,
        'a sibling result must not appear under this child');
      assert.ok(transcript.entries.some(entry => entry.role === 'assistant' && entry.text.includes(marker)),
        `The child transcript did not contain ${marker}: ${JSON.stringify(transcript)}`);
    }
    await writer.stop();
    assert.equal(writer.listChildren().length, 2, 'terminal results remain available until a new run is selected');
  });
