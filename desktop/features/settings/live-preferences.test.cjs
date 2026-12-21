'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  normalizeLiveAssistantPreferences, readLiveAssistantPreferences,
  readLiveAssistantPreferencesSync, writeLiveAssistantPreferences, prefsPath,
} = require('../live-assistant/preferences.cjs');

test('Live preferences migrate previous files to OMP without losing shortcut or ink choice', () => {
  assert.deepEqual(normalizeLiveAssistantPreferences({ shortcut: 'off', useXwayland: true }),
    { preferredVoiceService: 'omp', shortcut: 'off', useXwayland: true });
  assert.deepEqual(normalizeLiveAssistantPreferences({ preferredVoiceService: 'unknown', token: 'fixture' }),
    { preferredVoiceService: 'omp', useXwayland: false });
});

test('concurrent Live preference writes merge; credentials are never a preference', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-live-prefs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  assert.equal(readLiveAssistantPreferencesSync(root).preferredVoiceService, 'omp');
  await Promise.all([
    writeLiveAssistantPreferences(root, { preferredVoiceService: 'gemini', apiKey: 'synthetic-only' }),
    writeLiveAssistantPreferences(root, { shortcut: 'off' }),
    writeLiveAssistantPreferences(root, { useXwayland: true }),
  ]);
  const expected = { preferredVoiceService: 'gemini', shortcut: 'off', useXwayland: true };
  assert.deepEqual(await readLiveAssistantPreferences(root), expected);
  assert.deepEqual(JSON.parse(await fs.readFile(prefsPath(root), 'utf8')), expected);
  assert.deepEqual(readLiveAssistantPreferencesSync(root), expected);
});
