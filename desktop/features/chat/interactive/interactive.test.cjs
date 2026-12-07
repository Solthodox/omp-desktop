const test = require('node:test');
const assert = require('node:assert/strict');
const { createPtyTransport } = require('./pty-transport.cjs');

const collect = stream => {
  const chunks = [];
  stream.on('data', chunk => chunks.push(chunk));
  return chunks;
};

test('PTY broker separates terminal input, resize and typed sideband FDs', { skip: process.platform !== 'linux' }, async () => {
  const script = [
    'import os',
    'os.write(4, b"sideband-ready\\n")',
    'received = os.read(3, 128)',
    'print("SIDE:" + received.decode(), flush=True)',
    'print("TTY:" + str(os.isatty(0)), flush=True)',
    'print("INPUT:" + input(), flush=True)',
  ].join(';');
  const transport = await createPtyTransport({
    executable: '/usr/bin/python3', cwd: '/tmp', args: ['-I', '-c', script],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp' }, rows: 24, cols: 80,
  });
  const stdout = collect(transport.stdout);
  const sideband = collect(transport.sideband);
  transport.resize(96, 30);
  transport.writeSideband('typed-bridge');
  transport.write('terminal-input\n');
  const result = await transport.exited;
  assert.equal(result.code, 0);
  assert.match(Buffer.concat(stdout).toString(), /SIDE:typed-bridge/);
  assert.match(Buffer.concat(stdout).toString(), /TTY:True/);
  assert.match(Buffer.concat(stdout).toString(), /INPUT:terminal-input/);
  assert.match(Buffer.concat(sideband).toString(), /sideband-ready/);
  await transport.close();
});

test('PTY broker rejects invalid launch configuration and terminal sizes', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(createPtyTransport({ executable: 'omp', cwd: '/tmp' }), /absolute path/);
  await assert.rejects(createPtyTransport({ executable: '/usr/bin/true', cwd: '/tmp', rows: 0 }), /terminal size/);
});
