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
  normalizeCodexDotPrefs,
  getCodexDotPrefs,
  updateCodexDotPrefs,
} = require('./preferences.cjs');

const VALID_BINDING = 'a'.repeat(64);

test('codex-dot preferences default computerAccess off and validate binding/target', () => {
  assert.deepEqual(DEFAULTS.computerAccess, { always: false, target: 'current', binding: '' });
  assert.deepEqual(normalizeCodexDotPrefs(null).computerAccess, { always: false, target: 'current', binding: '' });
  assert.deepEqual(normalizeCodexDotPrefs({ computerAccess: { always: true, target: 'private', binding: 'bad' } }).computerAccess, {
    always: false,
    target: 'private',
    binding: '',
  });
  assert.deepEqual(normalizeCodexDotPrefs({ computerAccess: { always: true, target: 'other', binding: VALID_BINDING } }).computerAccess, {
    always: true,
    target: 'current',
    binding: VALID_BINDING,
  });
  assert.deepEqual(normalizeCodexDotPrefs({ computerAccess: { always: false, target: 'private', binding: VALID_BINDING } }).computerAccess, {
    always: false,
    target: 'private',
    binding: '',
  });
});

test('codex-dot preferences merge computerAccess separately and write mode 0600', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-dot-prefs-'));
  try {
    assert.equal(path.basename(prefsPath(root)), FILE_NAME);
    const saved = await updateCodexDotPrefs(root, {
      enabled: true,
      computerAccess: { always: true, target: 'private', binding: VALID_BINDING },
    });
    assert.equal((fs.statSync(prefsPath(root)).mode & 0o777), 0o600);
    assert.deepEqual(saved.computerAccess, { always: true, target: 'private', binding: VALID_BINDING });

    const patchedTop = await updateCodexDotPrefs(root, { dotName: 'My Dot' });
    assert.deepEqual(patchedTop.computerAccess, { always: true, target: 'private', binding: VALID_BINDING });

    const patchedTarget = await updateCodexDotPrefs(root, { computerAccess: { target: 'current' } });
    assert.deepEqual(patchedTarget.computerAccess, { always: true, target: 'current', binding: VALID_BINDING });

    const revoked = await updateCodexDotPrefs(root, { computerAccess: { always: false, binding: '' } });
    assert.deepEqual(revoked.computerAccess, { always: false, target: 'current', binding: '' });
    assert.deepEqual((await getCodexDotPrefs(root)).computerAccess, { always: false, target: 'current', binding: '' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
