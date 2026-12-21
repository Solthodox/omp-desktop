const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { createServer } = require('../../../scripts/local-text-provider.cjs');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('installed OMP screen observer uses the bound model without a journal turn', { skip: !omp, timeout: 30000 }, async () => {
  const fixture = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
  const second = createServer(['test-local']);
  try {
    second.listen(0, '127.0.0.1');
    await once(second, 'listening');
    const extra = Array.from({ length: 105 }, (_, i) =>
      `      - { id: overflow-${i}, name: Overflow ${i}, reasoning: false, input: [text], contextWindow: 8192, maxTokens: 1024 }`).join('\n');
    fs.appendFileSync(path.join(fixture.agent, 'models.yml'), `${extra}
  secondfixture:
    type: ollama
    api: openai-completions
    baseUrl: http://127.0.0.1:${second.address().port}/v1
    apiKey: fixture-only
    models:
      - { id: test-local, name: Test Local Second, reasoning: false, input: [text, image], contextWindow: 8192, maxTokens: 1024 }
`);
    const cwd = fixture.project('observer');
    const rpc = new RpcConnection(omp, { cwd, profile: fixture.profile, mode: 'tools' }, {
      newSession: true, env: fixture.env, version: fixture.version,
      observerExtension: path.join(__dirname, 'screen-observer.mjs'),
    });
    try {
      const ready = await rpc.start();
      const scope = { sessionId: ready.sessionId, provider: 'localfixture', modelId: 'test-local' };
      const page = await rpc.getChatOptions({ view: 'model', query: '' });
      assert.equal(page.models.length, 100);
      assert.ok(page.total > 100);
      const tail = await rpc.getChatOptions({ view: 'model', query: 'localfixture/overflow-104' });
      assert.ok(tail.models.some(model => model.provider === 'localfixture' && model.id === 'overflow-104'));
      assert.equal((await rpc.screenObserver.capabilities({ ...scope, sessionId: 'wrong' })).status, 'stale');
      assert.deepEqual(await rpc.screenObserver.capabilities(scope), { status: 'ready', vision: true });
      assert.equal(fs.existsSync(rpc.sessionFile), false);
      // The loopback provider inspects the image envelope without decoding pixels.
      const jpeg = Buffer.from('ffd8ffe000024142ffd9', 'hex');
      assert.deepEqual(await rpc.screenObserver.observe(scope, 'image check', jpeg), { status: 'ready', text: 'RECEIVED_IMAGES:1' });
      assert.equal(fs.existsSync(rpc.sessionFile), false);
      assert.equal((await rpc.setChatOption({ provider: 'localfixture', id: 'test-reasoning' })).status, 'ready');
      assert.equal((await rpc.screenObserver.capabilities(scope)).status, 'stale');
      assert.equal((await rpc.screenObserver.capabilities({ ...scope, modelId: 'test-reasoning' })).status, 'unsupported');
      const firstCalls = fixture.server.completionCalls;
      assert.equal((await rpc.setChatOption({ provider: 'secondfixture', id: 'test-local' })).status, 'ready');
      const secondScope = { ...scope, provider: 'secondfixture' };
      assert.equal((await rpc.screenObserver.capabilities(scope)).status, 'stale');
      const hold = second.holdNextReply();
      try {
        const checking = rpc.screenObserver.observe(secondScope, 'image check', jpeg);
        const observation = await hold.entered;
        assert.deepEqual(observation.roles, ['system', 'user']);
        assert.equal(observation.imageHashes.length, 1);
        assert.equal(fixture.server.completionCalls, firstCalls);
        assert.equal((await rpc.screenObserver.observe(secondScope, 'image check', jpeg)).status, 'busy');
        rpc.screenObserver.cancel();
        assert.equal((await checking).status, 'cancelled');
      } finally { hold.release(); }
      assert.equal((await rpc.screenObserver.capabilities(secondScope)).status, 'ready');
      assert.equal(rpc.target.id, scope.sessionId);
      assert.match(fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8'), /default: localfixture\/test-local/);
    } finally { await rpc.stop(); }
  } finally {
    if (second.listening) await new Promise(resolve => second.close(resolve));
    await fixture.close();
  }
});
