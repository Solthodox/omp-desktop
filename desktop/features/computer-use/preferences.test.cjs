'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const {
  DEFAULTS,
  FILE_NAME,
  prefsPath,
  normalizeComputerUsePreferences,
  readComputerUsePreferences,
  writeComputerUsePreferences,
} = require('./preferences.cjs');

test('computer-use preferences default off and normalize only an explicit true', async () => {
  assert.deepEqual(DEFAULTS, { enabled: false, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences(null), { enabled: false, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences([]), { enabled: false, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: 'true' }), { enabled: false, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: false, permission: 'always' }), { enabled: false, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: true, permission: 'unknown' }), { enabled: true, permission: 'session' });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: true, permission: 'always' }), { enabled: true, permission: 'always' });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: true, extra: 'ignored' }), { enabled: true, permission: 'session' });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-prefs-'));
  try {
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false, permission: 'session' });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(prefsPath(root), '{bad json');
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false, permission: 'session' });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('computer-use preferences persist enabled state and permission atomically with marker file name', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-prefs-'));
  try {
    assert.equal(path.basename(prefsPath(root)), FILE_NAME);
    assert.deepEqual(await writeComputerUsePreferences(root, { enabled: true }), { enabled: true, permission: 'session' });
    assert.equal((fs.statSync(prefsPath(root)).mode & 0o777), 0o600);
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: true, permission: 'session' });
    assert.deepEqual(await writeComputerUsePreferences(root, { permission: 'always' }), { enabled: true, permission: 'always' });
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: true, permission: 'always' });
    assert.deepEqual(await writeComputerUsePreferences(root, { enabled: false }), { enabled: false, permission: 'session' });
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false, permission: 'session' });
    assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('computer-use preferences reject relative user data paths', async () => {
  assert.throws(() => prefsPath('relative/profile'), /absolute path/);
  await assert.rejects(() => readComputerUsePreferences('relative/profile'), /absolute path/);
  await assert.rejects(() => writeComputerUsePreferences('relative/profile', { enabled: true }), /absolute path/);
});
