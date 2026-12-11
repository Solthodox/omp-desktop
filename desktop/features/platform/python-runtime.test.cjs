'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolvePython, MACOS_PYTHON_ERROR, LINUX_PYTHON_ERROR } = require('./python-runtime.cjs');

function fakeFs(files) {
  const set = new Set(files);
  return {
    async stat(file) {
      if (!set.has(file)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return { isFile: () => true };
    },
    async access(file) {
      if (!set.has(file)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    },
  };
}

test('linux resolves /usr/bin/python3 or throws clear error', async () => {
  assert.equal(await resolvePython({ platform: 'linux', fsImpl: fakeFs(['/usr/bin/python3']) }), '/usr/bin/python3');
  await assert.rejects(() => resolvePython({ platform: 'linux', fsImpl: fakeFs([]) }), { message: LINUX_PYTHON_ERROR });
});

test('darwin prefers CLT python3 when xcode-select -p succeeds', async () => {
  const clt = '/Library/Developer/CommandLineTools/usr/bin/python3';
  const result = await resolvePython({
    platform: 'darwin',
    fsImpl: fakeFs([clt, '/usr/bin/python3', '/opt/homebrew/bin/python3']),
    run: async () => ({ stdout: '/Library/Developer/CommandLineTools\n' }),
  });
  assert.equal(result, clt);
});

test('darwin falls back to Homebrew python3 without touching /usr/bin/python3 stub when CLT is absent', async () => {
  const result = await resolvePython({
    platform: 'darwin',
    fsImpl: fakeFs(['/usr/bin/python3', '/opt/homebrew/bin/python3']),
    run: async () => { throw new Error('xcode-select: error: unable to get active developer directory'); },
  });
  assert.equal(result, '/opt/homebrew/bin/python3');
});

test('darwin refuses /usr/bin/python3 stub when neither CLT nor Homebrew python3 is installed', async () => {
  await assert.rejects(() => resolvePython({
    platform: 'darwin',
    fsImpl: fakeFs(['/usr/bin/python3']),
    run: async () => { throw new Error('no clt'); },
  }), { message: MACOS_PYTHON_ERROR });
});
