const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('Files sidebar icon toggles tree by keyboard, preserves find, and leaves compact chat accessible', {
  skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 60000,
}, async t => {
  const f = await createResumeFixture(omp);
  let display, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  const cwd = f.project('Files keyboard'), folder = path.join(cwd, 'nested');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'note.txt'), 'A read-only note.\nSecond note.\n');
  await fs.appendFile(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  display = await privateDisplay(f.root, f.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(f.root, omp, f.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate, el = s => 'document.querySelector(' + JSON.stringify(s) + ')';
  const expect = (expr, message) => until(() => read(expr)).catch(async error => {
    const state = await read('JSON.stringify({tab:document.querySelector("#workspace-tablist [aria-selected=true]")?.id,status:document.querySelector("#files-status").textContent,entries:[...document.querySelectorAll("#files-list [data-path]")].map(b=>b.dataset.path)})');
    throw new Error(message + ': ' + state, { cause: error });
  });
  const enter = async s => {
    const selector = el(s);
    await expect(selector + '?.checkVisibility() && !' + selector + '.disabled', 'Cannot activate ' + s);
    await read(selector + '.focus()');
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'char', ...key, text: '\r' });
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };

  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 800, deviceScaleFactor: 1, mobile: false });
  await expect('connected && !cannotSwitch()', 'Expected a ready disposable workspace');
  // A fresh no-message chat does not yet expose a verified recorded cwd.
  // Bind the synthetic chat using its configured loopback model first.
  await read('promptText.value = "A fixture greeting"; promptText.dispatchEvent(new Event("input",{bubbles:true}))');
  await enter('#send-prompt');
  await expect('!turnBusy && document.querySelector("#turns [data-role=assistant]")', 'Fixture chat must be bound');
  await enter('[data-workspace-tool="files"]');
  await enter('#files-list [data-path="nested"]');
  await enter('#files-list [data-path="nested/note.txt"]');
  const tree = el('#files-toggle-tree'), list = el('#files-list'), preview = el('#file-preview');
  await expect(tree + '?.ariaExpanded === "false" && ' + preview + '.checkVisibility()', 'Drill-down should show the file');
  assert.equal(await read(tree + '.getAttribute("aria-controls")'), 'files-list');
  const label = () => read('[' + tree + '.getAttribute("aria-label"),' + tree + '.title]');
  assert.deepEqual(await label(), ['Expand directory tree', 'Expand directory tree']);
  const iconRef = id => el(id + ' svg use') + '.getAttribute("href")';
  assert.equal(await read(iconRef('#files-toggle-tree')), await read(iconRef('#toggle-sessions')));
  assert.equal(await read(tree + '.textContent.trim()'), '', 'the toolbar has an icon rather than a text button');
  const treeWidth = await read(tree + '.getBoundingClientRect().width');
  assert.ok(treeWidth >= 24, 'keyboard and pointer target is at least 24 CSS pixels');
  assert.equal(treeWidth, await read(el('#toggle-sessions') + '.getBoundingClientRect().width'));
  const chevron = 'getComputedStyle(' + el('#files-toggle-tree .tree-chevron') + ').transform';
  const collapsedChevron = await read(chevron);
  const search = el('#file-search'), match = el('#file-text .file-line-match');
  await read(search + '.value="note";' + search + '.dispatchEvent(new Event("input",{bubbles:true}))');
  await enter('#file-find-next');
  await expect(match + '?.dataset.line === "2"', 'Select second matching line');
  const capture = async name => {
    const folder = process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS;
    if (!folder || !path.isAbsolute(folder)) return;
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, name + '.png'), Buffer.from(data, 'base64'));
  };
  await capture('files-tree-drilldown');
  await enter('#files-toggle-tree');
  await expect(tree + '.ariaExpanded === "true" && ' + list + '.checkVisibility() && !' + preview + '.checkVisibility()', 'Keyboard opens directory');
  assert.equal(await read('document.activeElement.id'), 'files-toggle-tree');
  assert.deepEqual(await label(), ['Collapse directory tree', 'Collapse directory tree']);
  assert.notEqual(await read(chevron), collapsedChevron, 'the disclosure chevron changes direction');
  await capture('files-tree-open');
  await enter('#files-toggle-tree');
  await expect(tree + '.ariaExpanded === "false" && ' + preview + '.checkVisibility()', 'Keyboard returns to the existing file');
  assert.equal(await read(el('#file-name') + '.textContent'), 'nested/note.txt');
  assert.deepEqual(await label(), ['Expand directory tree', 'Expand directory tree']);
  assert.equal(await read(search + '.value'), 'note');
  assert.equal(await read(match + '.dataset.line'), '2');
  await enter('#files-back');
  await expect('document.activeElement.dataset.path === "nested/note.txt" && ' + tree + '.ariaExpanded === "true"', 'Back focuses the selected file');
  // A local disclosure must not keep the conversation hidden after the
  // outer workspace rail closes in full-page (<=960px) mode.
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 800, deviceScaleFactor: 1, mobile: false });
  await expect('innerWidth === 900', 'Compact viewport');
  if (!(await read(el('#files-panel') + '.checkVisibility()'))) await enter('#toggle-workspace');
  await expect(tree + '.ariaExpanded === "true" && ' + list + '.checkVisibility()', 'Expanded tree at compact width');
  await enter('#toggle-workspace');
  await expect(el('.conversation') + '.checkVisibility()', 'Closing the workspace restores the chat');
  await enter('#toggle-workspace');
  await expect(match + '?.dataset.line === "2" && ' + list + '.checkVisibility()', 'Reopening preserves selection and match');
  await capture('files-tree-compact');
  await enter('#files-list [data-path=""]');
  await expect('document.activeElement.dataset.path === "nested" && ' + tree + '.hidden', 'Parent returns focus to the directory we left');
});
