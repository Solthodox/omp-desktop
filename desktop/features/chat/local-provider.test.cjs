const assert = require('node:assert/strict');
const { test } = require('node:test');
const { spawnSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const script = path.resolve(__dirname, '../../../scripts/local-text-provider.cjs');

test('fixture reports an occupied loopback port without changing endpoints', async () => {
  const blocker = net.createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  try {
    const port = blocker.address().port;
    const result = spawnSync(process.execPath, [script, String(port)], {
      encoding: 'utf8', timeout: 3000,
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(`Port ${port} is already in use`));
    assert.match(result.stderr, /same port in your disposable models\.yml baseUrl/);
    assert.doesNotMatch(result.stderr, /Unhandled 'error' event|EADDRINUSE: address already in use/);
    assert.equal(blocker.listening, true);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
});
