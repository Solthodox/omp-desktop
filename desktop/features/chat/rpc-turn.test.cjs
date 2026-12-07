const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createServer, LONG_BODY_LENGTH } = require('../../../scripts/local-text-provider.cjs');
const os = require('node:os');
const path = require('node:path');
const { RpcConnection } = require('./rpc-connection.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
function outcome(connection, events) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`OMP did not settle: ${JSON.stringify(
      events.map(event => ({ kind: event.kind, status: event.status, settled: event.settled }))
    )}`)), 12000);
    connection.onTurn = event => {
      events.push(event);
      if ((event.kind === 'result' && event.settled) || event.kind === 'settled' || event.kind === 'error') {
        clearTimeout(timer);
        resolve(event);
      }
    };
  });
}

test('real OMP streams text into its original session, reports errors and aborts',
  { skip: !omp, timeout: 60000 }, async () => {
    assert.ok(path.isAbsolute(omp));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp text turn '));
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    writeModelFixture(root, server.address().port);
    const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
      XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'),
      TMPDIR: root, PI_TEST_RUNTIME: '1', CI: 'true' };
    const connection = new RpcConnection(omp,
      { cwd: project, profile: { mode: 'named', name: 'qa' }, mode: 'text' }, { env });
    try {
      const ready = await connection.start();
      assert.equal(ready.protocolVersion, 2);
      assert.equal(ready.mode, 'text');
      assert.equal(ready.model, 'localfixture/test-local');
      assert.equal(connection.toolCount, 0);
      const events = [];
      const settled = outcome(connection, events);
      assert.equal((await connection.prompt('Say the fixture greeting')).status, 'admitted');
      assert.equal((await settled).status, 'completed');
      assert.equal(events.filter(event => event.kind === 'delta').map(event => event.text).join(''), 'Hello from OMP.');
      assert.equal(events.find(event => event.kind === 'message')?.text, 'Hello from OMP.');
      assert.equal(server.completionCalls, 1);
      assert.ok(path.isAbsolute(connection.sessionFile));
      assert.equal(fs.existsSync(connection.sessionFile), true);
      const next = [];
      const failed = outcome(connection, next);
      await connection.prompt('provider failure');
      const failure = await failed;
      assert.equal(failure.status, 'error');
      assert.equal(failure.errorHint, 'Model request failed (HTTP 400). Check the selected model and provider endpoint.');
      assert.equal(JSON.stringify(next).includes('LOCAL_TEST_PRIVATE'), false);
      assert.equal(server.completionCalls, 2);
      const stopped = [];
      const aborted = outcome(connection, stopped);
      await assert.rejects(connection.prompt('/commit'), /plain text/);
      await connection.prompt('slow reply');
      await new Promise((resolve, reject) => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (stopped.some(event => event.kind === 'delta')) { clearInterval(timer); resolve(); }
          if (Date.now() - start > 5000) { clearInterval(timer); reject(new Error('No streamed delta before abort')); }
        }, 10);
      });
      assert.equal((await connection.abortTurn()).status, 'aborting');
      assert.equal((await aborted).status, 'aborted');
      assert.equal(server.completionCalls, 3);
      const resumed = [];
      const finished = outcome(connection, resumed);
      await connection.prompt('Say again');
      assert.equal((await finished).status, 'completed');
      assert.equal(server.completionCalls, 4);
      const longEvents = [];
      const longFinished = outcome(connection, longEvents);
      await connection.prompt('large reply');
      assert.equal((await longFinished).status, 'completed');
      const text = longEvents.find(event => event.kind === 'message')?.text;
      assert.ok(text?.startsWith('BEGIN-LARGE:'));
      assert.ok(text.endsWith(':END-LARGE'));
      assert.equal(text.length, LONG_BODY_LENGTH + 'BEGIN-LARGE::END-LARGE'.length);
      assert.equal(longEvents.filter(event => event.kind === 'message').length, 1);
      await connection.stop();
      const transcript = fs.readFileSync(connection.sessionFile, 'utf8');
      assert.equal(transcript.match(/Say the fixture greeting/g)?.length, 1);
      assert.ok(transcript.includes('Hello from OMP.'));
      // OMP itself persists ordinary strings above 500k chars with its truncation notice.
      // Live v2 output is lossless; a resumed CLI sees OMP's same documented journal limit.
      assert.ok(transcript.includes('[Session persistence truncated large content]'));
      assert.equal(transcript.includes('END-LARGE'), false);
      const archive = path.join(root, 'cli-session.tar');
      execFileSync(omp, ['--profile', 'qa', 'session', 'pack', ready.sessionId, archive],
        { cwd: project, env, timeout: 12000 });
      assert.equal(fs.existsSync(archive), true);
    } finally {
      await connection.stop();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

test('installed OMP correlates native steer and restores an undelivered follow-up on stop',
  { skip: !omp, timeout: 60000 }, async () => {
    const fixture = await createResumeFixture(omp);
    let writer;
    let barrier;
    try {
      assert.ok(['19.4.5', '19.4.7'].includes(fixture.version));
      const cwd = fixture.project('queue-native');
      writer = await fixture.cliWriter(cwd);
      await writer.command('negotiate_protocol', { protocolVersion: 2 });

      barrier = fixture.server.holdNextReply();
      const parent = await writer.beginPrompt('queue-parent-one');
      assert.notEqual(parent.admission?.agentInvoked, false);
      await barrier.entered;
      const steer = await writer.beginPrompt('queue-alpha', undefined, 'steer');
      assert.notEqual(steer.admission?.agentInvoked, false);
      barrier.release();
      const [parentResult, steerResult] = await Promise.all([parent.result, steer.result]);
      assert.equal(parentResult?.status, 'completed');
      assert.equal(steerResult?.status, 'completed');
      assert.ok(fixture.server.requestObservations.some(({ markers }) => markers.includes('queue-alpha')),
        'OMP must deliver the native steer to the provider');

      barrier = fixture.server.holdNextReply();
      const stoppedParent = await writer.beginPrompt('queue-parent-stop');
      assert.notEqual(stoppedParent.admission?.agentInvoked, false);
      await barrier.entered;
      const queued = await writer.command('prompt', { message: 'queue-after-stop', streamingBehavior: 'steer' });
      assert.notEqual(queued?.agentInvoked, false);
      const restored = await writer.stopAndRestore();
      assert.deepEqual(restored.steering.map(item => item.text), ['queue-after-stop']);
      assert.deepEqual(restored.followUp, []);
      barrier.release();
      await stoppedParent.result;
      assert.equal(fixture.server.requestObservations.some(({ markers }) => markers.includes('queue-after-stop')), false);
    } finally {
      barrier?.release();
      await writer?.close();
      await fixture.close();
    }
  });
