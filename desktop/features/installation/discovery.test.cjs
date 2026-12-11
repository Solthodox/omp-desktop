const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { candidatePaths, probe, detect } = require('./discovery.cjs');

async function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp desktop detect '));
  try { return await fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function executable(file, output = 'omp/19.4.4') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output}'\n`, { mode: 0o700 });
}

test('detects a real executable in a spaced PATH; never touches empty CLI state', async () => {
  await fixture(async root => {
    const bin = path.join(root, 'my bin');
    const exe = path.join(bin, 'omp');
    executable(exe);
    const home = path.join(root, 'empty home');
    fs.mkdirSync(home);
    const paths = candidatePaths({ PATH: bin }, home, 'linux');
    assert.equal(paths[0], exe);
    assert.deepEqual(await detect({ candidates: paths, platform: 'linux' }),
      { status: 'ready', path: exe, version: '19.4.4' });
    assert.deepEqual(fs.readdirSync(home), []);
  });
});

test('fallback finds the official user executable when GUI PATH is missing it', async () => {
  await fixture(async root => {
    const home = path.join(root, 'home');
    const exe = path.join(home, '.local', 'bin', 'omp');
    executable(exe, 'omp 20.1.0');
    const candidates = candidatePaths({ PATH: path.join(root, 'empty') }, home, 'linux');
    assert.deepEqual(await detect({ candidates, platform: 'linux' }),
      { status: 'ready', path: exe, version: '20.1.0' });
  });
});

test('darwin candidate paths include Homebrew, MacPorts, ~/.local/bin and ~/.bun/bin', () => {
  const paths = candidatePaths({ PATH: '/usr/bin:/bin' }, '/Users/alice', 'darwin');
  assert.ok(paths.includes('/opt/homebrew/bin/omp'));
  assert.ok(paths.includes('/opt/local/bin/omp'));
  assert.ok(paths.includes('/Users/alice/.local/bin/omp'));
  assert.ok(paths.includes('/Users/alice/.bun/bin/omp'));
});

test('manual selection checks executable and version, no shell interpolation', async () => {
  await fixture(async root => {
    const exe = path.join(root, 'CLI with spaces', 'omp');
    executable(exe);
    assert.equal((await probe(exe)).version, '19.4.4');
    executable(exe, 'not-omp 19.4.4');
    assert.equal((await probe(exe)).status, 'error');
    fs.writeFileSync(exe, 'not executable', { mode: 0o600 });
    assert.equal((await probe(exe)).status, 'error');
    assert.equal((await probe(root)).status, 'error');
    assert.equal((await probe(path.join(root, 'absent'))).status, 'error');
    assert.equal((await probe('relative/omp')).status, 'error');
  });
});

test('rejects errors and hangs; never labels an unavailable binary ready', async () => {
  await fixture(async root => {
    const exe = path.join(root, 'omp');
    executable(exe);
    assert.deepEqual(await detect({ candidates: [path.join(root, 'absent')], platform: 'linux' }),
      { status: 'missing' });
    const result = await probe(exe, { run: async () => { const err = new Error('timed out'); err.code = 'ETIMEDOUT'; throw err; } });
    assert.equal(result.message, 'omp --version timed out');
    assert.equal(result.status, 'error');
    const abort = await probe(exe, { run: async () => { throw new Error('private backend path'); } });
    assert.equal(abort.status, 'error');
    assert.doesNotMatch(abort.message, /private/);
  });
});
