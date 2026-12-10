'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { getBrowserSkillStatus, setBrowserSkillEnabled, skillPaths, MANAGED_MARKER } = require('./browser-skill.cjs');
const { getBrowserPrefs, updateBrowserPrefs, setBrowserPersist, createBrowserTabStore } = require('./browser-prefs.cjs');
const { normalizeBrowserUrl } = require('./browser-url.cjs');

test('browser URL normalization allows only http and https and rejects unsafe schemes', () => {
  assert.equal(normalizeBrowserUrl('https://example.test/docs'), 'https://example.test/docs');
  assert.equal(normalizeBrowserUrl('example.test/path'), 'https://example.test/path');
  assert.equal(normalizeBrowserUrl('localhost:3000/app'), 'http://localhost:3000/app');
  assert.equal(normalizeBrowserUrl('127.0.0.1:8080'), 'http://127.0.0.1:8080/');
  assert.equal(normalizeBrowserUrl('javascript:alert(1)'), null);
  assert.equal(normalizeBrowserUrl('file:///etc/passwd'), null);
  assert.equal(normalizeBrowserUrl('data:text/html,<h1>x</h1>'), null);
  assert.equal(normalizeBrowserUrl('chrome://settings'), null);
  assert.equal(normalizeBrowserUrl(''), null);
  assert.equal(normalizeBrowserUrl('not a url with spaces'), null);
});

test('browser-use skill is off by default, installs cleanly into agentDir, and removes only managed files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-browser-skill-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const initial = await getBrowserSkillStatus(root);
  assert.equal(initial.status, 'ready');
  assert.equal(initial.enabled, false);
  assert.equal(initial.managed, false);

  const enabled = await setBrowserSkillEnabled(root, true);
  assert.equal(enabled.status, 'ready');
  assert.equal(enabled.enabled, true);
  assert.equal(enabled.managed, true);

  const paths = skillPaths(root);
  const skillText = await fs.readFile(paths.skillFile, 'utf8');
  assert.ok(skillText.includes(MANAGED_MARKER));
  assert.ok(skillText.includes('name: browser-use'));
  const scriptStat = await fs.stat(paths.scriptFile);
  assert.ok(scriptStat.isFile());

  const checked = await getBrowserSkillStatus(root);
  assert.equal(checked.enabled, true);
  assert.equal(checked.managed, true);

  const disabled = await setBrowserSkillEnabled(root, false);
  assert.equal(disabled.status, 'ready');
  assert.equal(disabled.enabled, false);
  await assert.rejects(fs.stat(paths.dir));
});

test('browser-use skill refuses to overwrite or delete a user-authored browser-use skill', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-browser-skill-custom-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const paths = skillPaths(root);
  await fs.mkdir(paths.dir, { recursive: true });
  await fs.writeFile(paths.skillFile, '---\nname: browser-use\ndescription: Custom user skill\n---\n', 'utf8');

  const status = await getBrowserSkillStatus(root);
  assert.equal(status.status, 'ready');
  assert.equal(status.enabled, false);
  assert.equal(status.conflict, true);

  const enableResult = await setBrowserSkillEnabled(root, true);
  assert.equal(enableResult.status, 'conflict');
  assert.match(await fs.readFile(paths.skillFile, 'utf8'), /Custom user skill/);

  const disableResult = await setBrowserSkillEnabled(root, false);
  assert.equal(disableResult.status, 'conflict');
  assert.match(await fs.readFile(paths.skillFile, 'utf8'), /Custom user skill/);
});

test('browser preferences default cleanly and persist validated updates', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-browser-prefs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  assert.deepEqual(await getBrowserPrefs(root), {
    persistSessions: true,
    webLinkTarget: 'embedded',
    localLinkTarget: 'embedded',
    screenshots: 'on-request',
    navigationApproval: 'always-allow',
  });
  assert.equal((await setBrowserPersist(root, false)).persistSessions, false);
  const updated = await updateBrowserPrefs(root, {
    webLinkTarget: 'external',
    localLinkTarget: 'embedded',
    screenshots: 'always',
    navigationApproval: 'ask',
  });
  assert.deepEqual(updated, {
    persistSessions: false,
    webLinkTarget: 'external',
    localLinkTarget: 'embedded',
    screenshots: 'always',
    navigationApproval: 'ask',
  });
  assert.deepEqual(await getBrowserPrefs(root), updated);
});

test('browser tab store persists per-chat browser URL across restarts and removes on close', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-browser-tabs-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store1 = createBrowserTabStore(root);
  await store1.set('chat-key-1', { open: true, active: true, url: 'https://example.test/page' });
  await store1.flush();

  const store2 = createBrowserTabStore(root);
  assert.deepEqual(await store2.get('chat-key-1'), { open: true, active: true, url: 'https://example.test/page' });
  await store2.migrate('chat-key-1', 'chat-key-migrated');
  await store2.flush();

  const store3 = createBrowserTabStore(root);
  assert.equal(await store3.get('chat-key-1'), undefined);
  assert.deepEqual(await store3.get('chat-key-migrated'), { open: true, active: true, url: 'https://example.test/page' });
  await store3.remove('chat-key-migrated');
  await store3.flush();

  const store4 = createBrowserTabStore(root);
  assert.equal(await store4.get('chat-key-migrated'), undefined);
});
