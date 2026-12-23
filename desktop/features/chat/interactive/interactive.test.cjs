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

test('sidebandReader accepts >256 KiB split image requests for prompt methods and skill, rejects oversized unrelated frames, and recovers', () => {
  const zlib = require('node:zlib');
  const { MAX_LINE, sidebandReader, isImageRequest } = require('./sideband-frames.cjs');

  function makePng(width, height, fillByte = 0x5a) {
    const chunk = (type, data) => {
      const len = Buffer.alloc(4);
      len.writeUInt32BE(data.length, 0);
      const t = Buffer.from(type, 'ascii');
      const crc = Buffer.alloc(4);
      crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
      return Buffer.concat([len, t, data, crc]);
    };
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB
    const row = Buffer.alloc(1 + width * 3, fillByte);
    row[0] = 0;
    const raw = Buffer.alloc(height * row.length);
    for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
    const idat = zlib.deflateSync(raw, { level: 0 });
    return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  }

  // >256 KiB valid PNG (uncompressed deflate level 0 so base64 exceeds 256 KiB)
  const bigPngBase64 = makePng(320, 300).toString('base64');
  assert.ok(Buffer.byteLength(bigPngBase64) > MAX_LINE, 'fixture PNG base64 should exceed 256 KiB');
  const img = { type: 'image', mimeType: 'image/png', data: bigPngBase64 };

  const received = [];
  const feed = sidebandReader(isImageRequest, frame => received.push(frame));

  for (const method of ['send', 'enterPlan', 'steer', 'invokeComposerSkill']) {
    const args = method === 'invokeComposerSkill'
      ? { name: 'demo', args: '', images: [img] }
      : { text: `hello ${method}`, images: [img] };
    const line = Buffer.from(JSON.stringify({ type: 'request', id: received.length + 1, method, args }) + '\n');
    assert.ok(line.length > MAX_LINE);
    // Split directly inside the base64 image data
    const splitAt = Math.floor(line.length / 2);
    feed(line.subarray(0, splitAt));
    feed(line.subarray(splitAt));
  }
  assert.deepEqual(received.map(f => f.method), ['send', 'enterPlan', 'steer', 'invokeComposerSkill']);

  // Oversized non-image/unrelated frames are rejected without breaking subsequent valid frames
  const oversizedText = Buffer.from(JSON.stringify({
    type: 'request', id: 99, method: 'send', args: { text: 'x'.repeat(MAX_LINE + 100), images: [] },
  }) + '\n');
  const oversizedUnrelated = Buffer.from(JSON.stringify({
    type: 'request', id: 100, method: 'getMode', args: { pad: 'y'.repeat(MAX_LINE + 100) },
  }) + '\n');
  const invalidJson = Buffer.from('{not-json\n');
  const recovery = Buffer.from(JSON.stringify({ type: 'request', id: 101, method: 'getMode', args: {} }) + '\n');
  feed(Buffer.concat([oversizedText, oversizedUnrelated, invalidJson, recovery]));
  assert.equal(received.at(-1).id, 101);
  assert.equal(received.length, 5);
});

test('validatePromptInput enforces text, image, count, size, and whole-batch integrity rules', () => {
  const zlib = require('node:zlib');
  const { validatePromptInput } = require('./sideband-frames.cjs');

  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([t, data])) >>> 0, 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const smallPng = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
  const validImg = { type: 'image', mimeType: 'image/png', data: smallPng };

  // Text-only, image-only, mixed
  assert.deepEqual(validatePromptInput('hello', []), { text: 'hello', images: [] });
  assert.deepEqual(validatePromptInput('   ', [validImg]), { text: '   ', images: [validImg] });
  assert.deepEqual(validatePromptInput('describe', [validImg]), { text: 'describe', images: [validImg] });

  // 10,000 vs 10,001 chars
  assert.equal(validatePromptInput('a'.repeat(10000), []).text.length, 10000);
  assert.throws(() => validatePromptInput('a'.repeat(10001), []), /10,000 characters/);

  // Empty
  assert.throws(() => validatePromptInput('', []), /Enter a message or attach an image/);
  assert.throws(() => validatePromptInput('   ', []), /Enter a message or attach an image/);

  // Invalid MIME / base64
  assert.throws(() => validatePromptInput('hi', [{ type: 'image', mimeType: 'image/jpeg', data: smallPng }]), /valid PNG/);
  assert.throws(() => validatePromptInput('hi', [{ type: 'image', mimeType: 'image/png', data: 'not-valid-base64!!!' }]), /valid PNG/);

  // 16 vs 17 small PNGs
  assert.equal(validatePromptInput('', Array(16).fill(validImg)).images.length, 16);
  assert.throws(() => validatePromptInput('', Array(17).fill(validImg)), /at most 16 PNG/);

  // >8 MiB image
  const hugeData = Buffer.alloc(8 * 1024 * 1024 + 32, 0).toString('base64');
  assert.throws(() => validatePromptInput('', [{ type: 'image', mimeType: 'image/png', data: hugeData }]), /valid PNG/);

  // Refusal of bad second image (never silently drops it)
  assert.throws(
    () => validatePromptInput('batch', [validImg, { type: 'image', mimeType: 'image/png', data: 'AAAA' }]),
    /valid PNG/
  );
});
