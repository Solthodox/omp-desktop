const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { RpcConnection } = require('./rpc-connection.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp rpc connection '));
  try {
    const project = path.join(root, 'project with spaces');
    fs.mkdirSync(project);
    const executable = path.join(root, 'omp executable');
    fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(process.env.RPC_ARGV_FILE, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));
process.stderr.write('PRIVATE_STDERR_SENTINEL\\n');
if (process.env.RPC_MODE === 'early') process.exit(1);
if (process.env.RPC_MODE === 'no-model') { process.stderr.write('No default model selected\\n'); process.exit(1); }
process.stdout.write(JSON.stringify({ type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1] }) + '\\n');
process.stdout.write(JSON.stringify({ type: 'extension_ui_request', method: 'setWidget', id: 'widget-1' }) + '\\n');
if (process.env.RPC_MODE === 'malformed') process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'dialog-1' }) + '\\n');
if (process.env.RPC_MODE === 'overflow') process.stdout.write(JSON.stringify({ type: 'rpc_frame_error', error: 'PRIVATE_STDERR_SENTINEL' }) + '\\n');
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  while (buffer.includes('\\n')) {
    const index = buffer.indexOf('\\n');
    const command = JSON.parse(buffer.slice(0, index));
    buffer = buffer.slice(index + 1);
    if (process.env.RPC_MODE === 'failure') process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: 'get_state', success: false, error: 'PRIVATE_STDERR_SENTINEL' }) + '\\n');
    else process.stdout.write(JSON.stringify({ type: 'response', id: command.id, command: 'get_state', success: true, data: { sessionId: 'fixture-session', model: { provider: 'fixture', id: 'local' }, systemPrompt: 'PRIVATE_STATE_SENTINEL' } }) + '\\n');
  }
});
process.stdin.on('end', () => { fs.writeFileSync(process.env.RPC_CLOSED, 'closed'); });
`, { mode: 0o700 });
    const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'),
      RPC_ARGV_FILE: path.join(root, 'argv.json'), RPC_CLOSED: path.join(root, 'closed') };
    return await fn({ root, project, executable, env });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('installed executable starts in the selected profile/cwd and closes by EOF', async () => {
  await fixture(async ({ project, executable, env }) => {
    const connection = new RpcConnection(executable, { cwd: project, profile: { mode: 'named', name: 'work' } }, { env });
    const result = await connection.start();
    assert.deepEqual(result, { status: 'ready', cwd: project, protocolVersion: 1, mode: 'startup',
      sessionId: 'fixture-session', model: 'fixture/local' });
    assert.deepEqual(JSON.parse(fs.readFileSync(env.RPC_ARGV_FILE)), {
      argv: ['--profile', 'work', '--mode', 'rpc-ui'], cwd: project,
    });
    assert.equal(JSON.stringify(result).includes('PRIVATE_'), false);
    await connection.stop();
    assert.equal(fs.readFileSync(env.RPC_CLOSED, 'utf8'), 'closed');
    assert.equal(connection.closed, true);
  });
});

test('invalid scope never starts the child; early exit, v1 tools and framing errors fail closed', async () => {
  await fixture(async ({ project, executable, env }) => {
    const invalid = new RpcConnection(executable, { cwd: project, profile: { mode: 'named', name: '../bad' } }, { env });
    await assert.rejects(invalid.start(), /valid OMP profile/);
    assert.equal(fs.existsSync(env.RPC_ARGV_FILE), false);
    const missing = new RpcConnection(executable, { cwd: path.join(project, 'absent') }, { env });
    await assert.rejects(missing.start(), /existing project/);
    assert.equal(fs.existsSync(env.RPC_ARGV_FILE), false);
    for (const mode of ['early', 'no-model', 'malformed', 'tools', 'failure', 'overflow']) {
      fs.rmSync(env.RPC_CLOSED, { force: true });
      const connection = new RpcConnection(executable, { cwd: project, mode: mode === 'tools' ? 'tools' : 'startup' },
        { env: { ...env, RPC_MODE: mode } });
      await assert.rejects(connection.start(), error => {
        assert.equal(error.message.includes('PRIVATE_'), false);
        if (mode === 'no-model') assert.match(error.message, /No default OMP model/);
        if (mode === 'tools') assert.match(error.message, /v2/);
        return true;
      });
      assert.equal(connection.closed, true);
      if (mode !== 'early' && mode !== 'no-model') assert.equal(fs.readFileSync(env.RPC_CLOSED, 'utf8'), 'closed');
    }
  });
});

test('provider error projection shows safe status but never raw provider text', () => {
  const connection = new RpcConnection('/unused/omp', {});
  const events = [];
  connection.onTurn = event => events.push(event);
  connection.activeTurn = { id: 'req-1', status: null };
  connection.turnFrame({ type: 'prompt_result', id: 'req-1', status: 'error', agentInvoked: true,
    sessionSettled: false, error: { httpStatus: 404, message: 'PRIVATE_SERVER_SENTINEL' } });
  connection.turnFrame({ type: 'session_settled' });
  assert.deepEqual(events.map(event => [event.kind, event.status, event.errorHint]), [
    ['result', 'error', 'Model request failed (HTTP 404). Check the selected model and provider endpoint.'],
    ['settled', 'error', 'Model request failed (HTTP 404). Check the selected model and provider endpoint.'],
  ]);
  assert.equal(connection.activeTurn, null);
  assert.equal(JSON.stringify(events).includes('PRIVATE_SERVER_SENTINEL'), false);
});

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('real installed OMP answers get_state in a disposable profile and exits on EOF',
  { skip: !omp, timeout: 60000 }, async () => {
    assert.ok(path.isAbsolute(omp));
    await fixture(async ({ root, project }) => {
      writeModelFixture(root, 1);
      const env = { PATH: '/usr/bin:/bin', HOME: path.join(root, 'home'),
        USERPROFILE: path.join(root, 'home'), XDG_CONFIG_HOME: path.join(root, 'config'),
        XDG_DATA_HOME: path.join(root, 'data'), XDG_CACHE_HOME: path.join(root, 'cache'),
        XDG_STATE_HOME: path.join(root, 'state'), TMPDIR: root, PI_TEST_RUNTIME: '1', CI: 'true' };
      const connection = new RpcConnection(omp, { cwd: project, profile: { mode: 'named', name: 'qa' } }, { env });
      try {
        const result = await connection.start();
        assert.equal(result.status, 'ready');
        assert.equal(result.cwd, project);
        assert.match(result.sessionId, /^[0-9a-f-]{36}$/);
        assert.equal(result.protocolVersion, 2);
      } finally { await connection.stop(); }
      assert.equal(connection.closed, true);
    });
  });
