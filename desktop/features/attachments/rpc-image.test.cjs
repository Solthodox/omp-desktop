const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RpcConnection } = require('../chat/rpc-connection.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { createServer } = require('../../../scripts/local-text-provider.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;

test('real installed OMP sends distinct PNG input through its own persisted session',
  { skip: !omp, timeout: 60000 }, async () => {
    assert.ok(path.isAbsolute(omp));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp rpc png '));
    const corpus = path.join(root, 'corpus');
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    execFileSync('python3', ['-B', 'scripts/make_file_fixture.py', corpus],
      { cwd: path.resolve(__dirname, '../../..'), timeout: 15000 });
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    writeModelFixture(root, server.address().port, { vision: true });
    const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
      XDG_CONFIG_HOME: path.join(root, 'config'), XDG_DATA_HOME: path.join(root, 'data'),
      XDG_CACHE_HOME: path.join(root, 'cache'), XDG_STATE_HOME: path.join(root, 'state'),
      TMPDIR: root, PI_TEST_RUNTIME: '1', CI: 'true' };
    const paths = ['North project', 'South project'].map(name => path.join(corpus, name, 'nested', 'tile.png'));
    const originals = paths.map(file => fs.readFileSync(file));
    const images = originals.map(bytes => ({ type: 'image', mimeType: 'image/png', data: bytes.toString('base64') }));
    const connection = new RpcConnection(omp,
      { cwd: project, profile: { mode: 'named', name: 'qa' }, mode: 'text' }, { env });
    try {
      const ready = await connection.start();
      assert.equal(ready.protocolVersion, 2);
      const events = [];
      const settled = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Image turn did not settle')), 12000);
        connection.onTurn = event => {
          events.push(event);
          if ((event.kind === 'result' && event.settled) || event.kind === 'settled' || event.kind === 'error') {
            clearTimeout(timer);
            resolve(event);
          }
        };
      });
      assert.equal((await connection.prompt('image check', images)).status, 'admitted');
      assert.equal((await settled).status, 'completed');
      assert.equal(events.find(event => event.kind === 'message')?.blocks[0]?.text, 'RECEIVED_IMAGES:2');
      assert.equal(server.lastImageHashes.length, 2);
      assert.notEqual(server.lastImageHashes[0], server.lastImageHashes[1]);
      await connection.stop();
      const journal = fs.readFileSync(connection.sessionFile, 'utf8');
      const entries = journal.trim().split('\n').map(line => JSON.parse(line));
      const user = entries.find(entry => entry.type === 'message' && entry.message?.role === 'user' &&
        entry.message.content?.filter(block => block.type === 'image').length === 2);
      assert.ok(user, 'OMP persisted the original user turn with two images');
      const persisted = user.message.content.filter(block => block.type === 'image');
      const hashes = persisted.map(block => block.data.startsWith('blob:sha256:') ?
        block.data.slice('blob:sha256:'.length) :
        createHash('sha256').update(Buffer.from(block.data, 'base64')).digest('hex'));
      assert.deepEqual(server.lastImageHashes, hashes, 'provider received the normalized images OMP persisted');
      assert.notEqual(originals[0].toString('base64'), originals[1].toString('base64'));
      const archive = path.join(root, 'session.tar');
      execFileSync(omp, ['--profile', 'qa', 'session', 'pack', ready.sessionId, archive],
        { cwd: project, env, timeout: 12000 });
      assert.equal(fs.existsSync(archive), true);
    } finally {
      await connection.stop();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
