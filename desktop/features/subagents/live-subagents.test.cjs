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

for (const altered of [false, true]) test(`installed OMP task children: ${altered ? 'altered task journal is refused' : 'verified parent rewrite continues with both child transcripts'}`,
  { skip: !omp || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let provider, writer;
    t.after(async () => { try { await writer?.stop(); } finally { try { await provider?.close(); } finally { await fixture.close(); } } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    let taskSchema, delegated = false, waited = false;
    provider = await createPlanProvider({ respond: async body => {
      const history = JSON.stringify(body.messages || []);
      const latest = JSON.stringify((body.messages || []).slice().reverse().find(message => message.role === 'user')?.content ?? '');
      if (latest.includes('SEED-PARENT-JOURNAL'))
        return { message: { role: 'assistant', content: 'PARENT-JOURNAL-SEEDED' } };
      if (history.includes('SCOUT-FIXTURE-ALPHA') && !history.includes('LAUNCH-CHILD')) {
        await sleep(250);
        return { message: { role: 'assistant', content: 'CHILD-ALPHA-RESULT' } };
      }
      if (history.includes('SCOUT-FIXTURE-BETA') && !history.includes('LAUNCH-CHILD')) {
        return { message: { role: 'assistant', content: 'CHILD-BETA-RESULT' } };
      }
      if (latest.includes('CONTINUE-PARENT-AFTER-CHILDREN'))
        return { message: { role: 'assistant', content: 'PARENT-CONTINUED-SAME-JOURNAL' } };
      if (!altered && delegated && !waited && latest.includes('LAUNCH-CHILD')) {
        const wait = body.tools?.map(item => item.function || item).find(tool => tool.name === 'wait');
        if (wait) {
          waited = true;
          return { message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-wait', type: 'function',
            function: { name: 'wait', arguments: JSON.stringify({ i: 'Waiting for the fixture scouts' }) } }] },
          finish_reason: 'tool_calls' };
        }
      }
      if (delegated && latest.includes('LAUNCH-CHILD'))
        return { message: { role: 'assistant', content: 'PARENT-DELEGATION-RESULT' } };
      if (!latest.includes('LAUNCH-CHILD')) return { message: { role: 'assistant', content: 'Fixture acknowledgement.' } };
      const tools = (body.tools || []).map(item => item.function || item);
      const tool = tools.find(item => item.name === 'task');
      if (!tool) return { message: { role: 'assistant', content: 'Task tool unavailable in OMP.' } };
      taskSchema = tool.parameters;
      const tasks = ['ALPHA', 'BETA'].map(name => ({
        name: `Fixture${name}`, agent: 'scout', task: `Read the fixture and report SCOUT-FIXTURE-${name}. Do not edit files.`,
        solutionSpace: 'one read-only fixture report',
      }));
      const args = { context: 'Disposable two-worker task roster fixture. No external files.', tasks };
      delegated = true;
      return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function',
        function: { name: 'task', arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' };
    } });
    const agent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port), { vision: true });
    fs.appendFileSync(path.join(agent, 'config.yml'), 'setupVersion: 3\n');
    const cwd = fixture.project('subagent-live');
    const events = [];
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
    const seedImages = [{ type: 'image', mimeType: 'image/png', data: png }];
    // Make an otherwise timing-dependent inode change deterministic. OMP's own
    // session manager, not the test process, performs the durable replacement.
    const extension = path.join(fixture.root, 'rewrite-session-fixture.mjs');
    fs.writeFileSync(extension, `import fs from 'node:fs';
    export default api => {
      api.on('tool_result', async (event, ctx) => {
        if (ctx.agent.kind !== 'main' || event.toolName !== 'task') return;
        await ctx.sessionManager.rewriteEntries();
        if (${altered}) {
          const file = ctx.sessionManager.getSessionFile();
          const original = fs.readFileSync(file, 'utf8');
          fs.writeFileSync(file + '.replacement', original.replaceAll('SEED-PARENT-JOURNAL', 'ALTERED-PARENT-CONTENT'));
          fs.renameSync(file + '.replacement', file);
        }
      });
    };`);
    writer = new RpcConnection(omp, { cwd, profile: fixture.profile, mode: 'tools' },
      { env: fixture.env, version: fixture.version, newSession: true, settingsExtension: extension });
    writer.onTurn = event => events.push(event);
    await writer.start();
    assert.equal((await writer.prompt('SEED-PARENT-JOURNAL', seedImages)).status, 'admitted');
    const seeded = Date.now();
    while (!events.some(event => event.kind === 'message' && event.text.includes('PARENT-JOURNAL-SEEDED'))) {
      if (writer.failure) throw new Error(writer.failure);
      if (Date.now() - seeded > 10000) throw new Error('The parent journal was not seeded.');
      await sleep(50);
    }
    while (writer.activeTurn || writer.checking) await sleep(50);
    assert.ok(writer.target?.identity, 'the task rewrite must begin from an already-materialized parent journal');
    const before = fs.statSync(writer.target.path, { bigint: true });
    const parentIdentity = `${before.dev}:${before.ino}:${before.birthtimeNs}`;
    delegated = false;
    assert.equal((await writer.prompt('LAUNCH-CHILD: Ask two scout agents to report ALPHA and BETA independently.')).status, 'admitted');
    const start = Date.now();
    if (altered) {
      while (!writer.failure && Date.now() - start < 15000) await sleep(50);
      assert.match(writer.failure || '', /selected journal/i);
      assert.ok(fs.readFileSync(writer.target.path, 'utf8').includes('ALTERED-PARENT-CONTENT'));
      assert.equal(writer.target.identity, parentIdentity, 'no rebind to altered same-ID history');
      return;
    }
    while (writer.listChildren().filter(row => row.task.includes('SCOUT-FIXTURE-')).length < 2) {
      if (Date.now() - start > 15000) throw new Error(`Two real OMP children did not appear: ${JSON.stringify({
        taskSchema, delegated, requests: provider.requests.length,
        events: events.slice(-8).map(event => ({ kind: event.kind, status: event.status, message: event.message })),
      })}`);
      await sleep(50);
    }
    const rows = writer.listChildren().filter(row => row.task.includes('SCOUT-FIXTURE-'));
    assert.ok(rows.length >= 2);
    assert.equal(new Set(rows.map(row => row.token)).size, rows.length);
    const terminal = Date.now();
    while (writer.listChildren().filter(row => row.task.includes('SCOUT-FIXTURE-')).some(row =>
      !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped', 'idle', 'parked'].includes(row.status))) {
      if (Date.now() - terminal > 20000) throw new Error('OMP children did not settle.');
      await sleep(75);
    }
    const parentSettled = Date.now();
    while (writer.activeTurn || writer.checking) {
      if (writer.failure) throw new Error(writer.failure);
      if (Date.now() - parentSettled > 20000) throw new Error('The parent agent did not settle after its child task.');
      await sleep(50);
    }
    const waitOutcome = events.findLast(event => event.kind === 'tool' && event.name === 'wait' && event.state === 'completed');
    assert.ok(waitOutcome?.children?.some(child => child.status === 'completed' &&
      child.key.startsWith('Fixture') && child.durationMs > 0),
    `Expected a real wait snapshot for completed scouts; wait offered: ${waited}, tools: ${events.filter(event => event.kind === 'tool').map(event => `${event.name}:${event.state}`).join(', ')}`);
    const verified = Date.now();
    while (!writer.target?.identity || !writer.hasVerifiedProject()) {
      if (Date.now() - verified > 10000) throw new Error(`The saved parent journal did not finish identity verification: ${JSON.stringify({
        failure: writer.failure, checking: writer.checking, revision: writer.revision, verifiedRevision: writer.verifiedRevision,
        target: writer.target, activeTurn: Boolean(writer.activeTurn), taskRewritePending: writer.taskRewritePending,
      })}`);
      await sleep(50);
    }
    const taskStat = fs.statSync(writer.target.path, { bigint: true });
    const taskIdentity = `${taskStat.dev}:${taskStat.ino}:${taskStat.birthtimeNs}`;
    assert.notEqual(taskIdentity, parentIdentity, 'the installed writer atomically rewrote its materialized journal');
    assert.equal(writer.target.identity, taskIdentity);
    const parent = { id: writer.target.id, path: writer.target.path };
    assert.equal((await writer.prompt('CONTINUE-PARENT-AFTER-CHILDREN')).status, 'admitted');
    const continued = Date.now();
    while (!events.some(event => event.kind === 'message' && event.text.includes('PARENT-CONTINUED-SAME-JOURNAL'))) {
      if (writer.failure) throw new Error(writer.failure);
      if (Date.now() - continued > 15000) throw new Error('The parent journal could not continue after its real children finished.');
      await sleep(50);
    }
    while (writer.activeTurn || writer.checking) {
      if (writer.failure) throw new Error(writer.failure);
      if (Date.now() - continued > 15000) throw new Error('The continued parent journal did not settle.');
      await sleep(50);
    }
    assert.equal(writer.target.id, parent.id);
    assert.equal(writer.target.path, parent.path);
    assert.equal(writer.failure, undefined);
    assert.ok(writer.hasVerifiedProject());
    assert.equal(writer.taskRewritePending, false);
    const finished = writer.listChildren().filter(row => row.task.includes('SCOUT-FIXTURE-')).slice(0, 2);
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
    const journal = fs.readFileSync(parent.path);
    fs.writeFileSync(parent.path, `${JSON.stringify({ type: 'session', id: 'wrong-session', version: 3, cwd })}\n`);
    await assert.rejects(writer.verifiedJournalForClipboard(), /selected journal/i,
      'a journal with the wrong OMP session ID must remain refused');
    const replacement = `${parent.path}.replacement`;
    fs.writeFileSync(replacement, journal);
    fs.renameSync(replacement, parent.path);
    await assert.rejects(writer.verifiedJournalForClipboard(), /selected journal/i,
      'an unrelated atomic replacement must still invalidate the selected journal');
    await writer.stop();
    assert.ok(writer.listChildren().length >= finished.length, 'terminal results remain available until a new run is selected');
  });
