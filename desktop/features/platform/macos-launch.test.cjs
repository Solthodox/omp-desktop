'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { candidatePaths } = require('../installation/discovery.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');

const options = {
  skip: process.platform !== 'darwin' || process.env.OMP_DESKTOP_UI_TEST !== '1',
  timeout: 60000,
};

test('macOS native launch: Finder-like missing CLI state, shortcut hints and settings', options, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'omp mac launch ')));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const project = path.join(root, 'project with spaces');
  let ui;
  t.after(async () => {
    try { await ui?.close(); } catch { /* fixture cleanup is best-effort */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* fixture cleanup is best-effort */ }
  });
  const env = {
    HOME: home,
    TMPDIR: tmp,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    SHELL: '/bin/zsh',
    LANG: process.env.LANG || 'en_US.UTF-8',
  };
  const existing = candidatePaths(env, home, process.platform).filter(candidate => fs.existsSync(candidate));
  if (existing.length) {
    throw new Error(`This macOS launch fixture requires a disposable environment without an installed omp; found ${existing[0]}`);
  }
  const binary = process.env.OMP_DESKTOP_TEST_BINARY;
  if (binary !== undefined) {
    if (!path.isAbsolute(binary) || !fs.existsSync(binary) || !fs.statSync(binary).isFile()) {
      throw new Error('OMP_DESKTOP_TEST_BINARY must be an existing absolute executable path.');
    }
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  fs.mkdirSync(project, { recursive: true, mode: 0o700 });

  ui = await fixtureWindow(env, {
    DISPLAY: '', XAUTHORITY: '', cwd: project, ...(binary !== undefined ? { binary } : {}),
  });
  const { evaluate, cdp, debugPort } = ui;
  const workspacePages = async () => (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json())
    .filter(item => item.type === 'page' && item.url.endsWith('/desktop/features/workspace/renderer/index.html'));
  assert.equal((await workspacePages()).length, 1, 'exactly one workspace renderer page should start');

  const connection = await until(() => evaluate(`(() => {
    const el = document.querySelector('#connection-status');
    if (!el || !el.getClientRects().length) return '';
    return el.textContent;
  })()`), 20000);
  assert.match(connection, /No OMP CLI found/);
  assert.equal(await evaluate(`document.querySelector('#send-prompt')?.disabled === true`), true);
  assert.deepEqual(await evaluate(`(() => {
    const locate = document.querySelector('#locate');
    const rescan = document.querySelector('#rescan');
    return { locate: !!locate && !locate.disabled, rescan: !!rescan && !rescan.disabled };
  })()`), { locate: true, rescan: true });

  assert.equal(await evaluate(`document.querySelector('#profile-settings-btn .profile-menu-hint')?.textContent`), '⌘,');
  assert.equal(await evaluate(`document.querySelector('#profile-stats-btn .profile-menu-hint')?.textContent`), '/stats');

  await evaluate(`document.querySelector('#profile-trigger').click()`);
  await until(() => evaluate(`(() => {
    const el = document.querySelector('#profile-settings-btn');
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })()`), 10000);
  await evaluate(`document.querySelector('#profile-settings-btn').click()`);
  await until(() => evaluate(`(() => {
    const el = document.querySelector('#settings-view');
    if (!el || el.hidden) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  })()`), 15000);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
  });
  await until(() => evaluate(`document.querySelector('#settings-view')?.hidden === true`), 10000);
  assert.equal((await workspacePages()).length, 1, 'opening and closing settings must not start an extra workspace page');

  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  assert.ok(typeof shot.data === 'string' && shot.data.length > 2000, 'workspace screenshot should be non-blank');
  if (binary !== undefined && process.env.GITHUB_ACTIONS === 'true') {
    const dist = path.resolve(__dirname, '../../..', 'dist');
    fs.mkdirSync(dist, { recursive: true });
    fs.writeFileSync(path.join(dist, `mac-launch-${process.arch}.png`), Buffer.from(shot.data, 'base64'));
  }
});
