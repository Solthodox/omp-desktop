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
  assert.deepEqual(DEFAULTS, { enabled: false });
  assert.deepEqual(normalizeComputerUsePreferences(null), { enabled: false });
  assert.deepEqual(normalizeComputerUsePreferences([]), { enabled: false });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: 'true' }), { enabled: false });
  assert.deepEqual(normalizeComputerUsePreferences({ enabled: true, extra: 'ignored' }), { enabled: true });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-prefs-'));
  try {
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false });
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(prefsPath(root), '{bad json');
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('computer-use preferences persist enabled state atomically with marker file name', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-cu-prefs-'));
  try {
    assert.equal(path.basename(prefsPath(root)), FILE_NAME);
    assert.deepEqual(await writeComputerUsePreferences(root, { enabled: true }), { enabled: true });
    assert.equal((fs.statSync(prefsPath(root)).mode & 0o777), 0o600);
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: true });
    assert.deepEqual(await writeComputerUsePreferences(root, { enabled: false }), { enabled: false });
    assert.deepEqual(await readComputerUsePreferences(root), { enabled: false });
    assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('computer-use preferences reject relative user data paths', async () => {
  assert.throws(() => prefsPath('relative/profile'), /absolute path/);
  await assert.rejects(() => readComputerUsePreferences('relative/profile'), /absolute path/);
  await assert.rejects(() => writeComputerUsePreferences('relative/profile', { enabled: true }), /absolute path/);
});
