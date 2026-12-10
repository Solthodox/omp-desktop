const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPtyTransport } = require('./pty-transport.cjs');

const waitForText = async (chunks, pattern, timeout = 4000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (pattern.test(Buffer.concat(chunks).toString())) return Buffer.concat(chunks).toString();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.match(Buffer.concat(chunks).toString(), pattern);
};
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

test('shell PTY is interactive, resizes, starts without sideband FDs, and drains final output', { skip: process.platform !== 'linux' }, async () => {
  const transport = await createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: [],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp', USER: 'tester', LOGNAME: 'tester' },
    rows: 24, cols: 80,
  });
  const chunks = collect(transport.stdout);
  transport.stderr.resume();
  assert.equal(transport.sideband, null);
  try {
    assert.deepEqual(await transport.started, { started: true });
    assert.equal(transport.write("printf 'SHELL_READY\\n'; pwd -P; stty size; for fd in 3 4 5 6; do test ! -e /proc/$$/fd/$fd || echo LEAK:$fd; done\n"), true);
    const first = await waitForText(chunks, /SHELL_READY[\s\S]*\/tmp[\s\S]*24 80/);
    assert.equal(first.split(/\r?\n/).some(line => line.startsWith('LEAK:')), false);
    assert.equal(transport.resize(101, 37), true);
    assert.equal(transport.write("stty size; printf 'RESIZED\\n'; printf 'FINAL_OUTPUT\\n'; exit 7\n"), true);
    const result = await transport.exited;
    assert.equal(result.code, 7);
    const final = Buffer.concat(chunks).toString();
    assert.match(final, /37 101/);
    assert.match(final, /FINAL_OUTPUT/);
  } finally {
    await transport.close();
  }
});

test('closing a shell PTY terminates its shell and attached foreground job', { skip: process.platform !== 'linux' }, async () => {
  const transport = await createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: [],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
  });
  const chunks = collect(transport.stdout);
  transport.stderr.resume();
  transport.write('sleep 60 & echo JOB:$!; wait\n');
  const output = await waitForText(chunks, /JOB:(\d+)/);
  const pid = Number(output.match(/JOB:(\d+)/)[1]);
  await transport.close();
  const result = await transport.exited;
  assert.ok(result.code !== null || result.signal !== null);
  assert.equal(transport.write('after-close'), false);
  const statPath = `/proc/${pid}/stat`;
  if (require('node:fs').existsSync(statPath)) {
    const stat = require('node:fs').readFileSync(statPath, 'utf8');
    assert.equal(stat.slice(stat.lastIndexOf(') ') + 2).split(' ')[0], 'Z');
  }
});

test('closing a shell with paused output resumes drains before teardown', { skip: process.platform !== 'linux' }, async () => {
  const transport = await createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: [],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
  });
  transport.stdout.pause();
  transport.stderr.resume();
  try {
    assert.deepEqual(await transport.started, { started: true });
    assert.equal(transport.write('yes X\n'), true);
    await new Promise(resolve => setTimeout(resolve, 150));
  } finally {
    await transport.close();
  }
  const result = await transport.exited;
  assert.ok(result.code !== null || result.signal !== null);
});


test('closing during shell startup reaps the broker and any created session', { skip: process.platform !== 'linux' }, async () => {
  const transport = await createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: [],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
  });
  await transport.close();
  const result = await transport.exited;
  assert.ok(result.code !== null || result.signal !== null);
});
test('shell PTY rejects command arguments', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: ['-c', 'echo unsafe'],
  }), /does not accept arguments/);
});

test('shell startup handshake distinguishes exec failure from a normal 127 exit', { skip: process.platform !== 'linux' }, async () => {
  const transport = await createPtyTransport({
    mode: 'shell', executable: '/bin/bash', cwd: '/tmp', args: [],
    env: { PATH: '/usr/bin:/bin', HOME: '/tmp' },
  });
  try {
    assert.deepEqual(await transport.started, { started: true });
    transport.stdout.resume();
    transport.stderr.resume();
    transport.write('exit 127\n');
    assert.equal((await transport.exited).code, 127);
  } finally {
    await transport.close();
  }
});

test('shell startup handshake reports exec failure separately from exit status', { skip: process.platform !== 'linux' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-shell-start-'));
  const executable = path.join(directory, 'bad-shell');
  fs.writeFileSync(executable, '#!/missing/shell-interpreter\n', { mode: 0o755 });
  try {
    const transport = await createPtyTransport({
      mode: 'shell', executable, cwd: directory, args: [], env: { PATH: '/usr/bin:/bin' },
    });
    try {
      const startup = await transport.started;
      assert.equal(startup.started, false);
      assert.match(startup.error, /interpreter|No such file/);
      await transport.exited;
    } finally {
      await transport.close();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('PTY broker rejects invalid launch configuration and terminal sizes', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(createPtyTransport({ executable: 'omp', cwd: '/tmp' }), /absolute path/);
  await assert.rejects(createPtyTransport({ executable: '/usr/bin/true', cwd: '/tmp', rows: 0 }), /terminal size/);
});
