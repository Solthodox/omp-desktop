const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

async function fixture(t) {
  const f = await createResumeFixture(omp);
  await fs.appendFile(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  display = await privateDisplay(f.root, f.env);
  window = await fixtureWindow({ ...f.env, PATH: `${path.dirname(omp)}:${f.env.PATH}`, OMP_PROFILE: 'qa', SHELL: '/bin/bash',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: f.project('tabs') });
  const evaluate = window.evaluate;
  const present = selector => until(() => evaluate(`Boolean(${node(selector)}?.checkVisibility() && !${node(selector)}.disabled)`));
  const click = async selector => {
    await present(selector);
    const { x, y } = await evaluate(`(() => { const element = ${node(selector)};
      element.scrollIntoView({block:'nearest',inline:'nearest'}); const r = element.getBoundingClientRect();
      return {x:r.left+r.width/2,y:r.top+r.height/2}; })()`);
    await window.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
    await window.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
  };
  const key = async (selector, key) => {
    await present(selector);
    await evaluate(`${node(selector)}.focus()`);
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key,
      windowsVirtualKeyCode: ({ ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, Delete: 46, Enter: 13 })[key] });
    await window.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key });
  };
  await present('#prompt-text');
  await present('[data-workspace-tool="git"]');
  return { ...window, evaluate, click, key, completionCalls: f.server.completionCalls,
    native: (title, label, press) => display.button(window.pid, title, label, press) };
}

test('workspace tabs are lazy, singleton, keyboard-operable and closable in both rail layouts', options, async t => {
  const ui = await fixture(t);
  const ids = () => ui.evaluate(`Array.from(document.querySelectorAll('#workspace-tablist [role=tab]'), tab => tab.id)`);
  const selected = () => ui.evaluate(`document.querySelector('#workspace-tablist [role=tab][aria-selected=true]')?.id`);
  const open = async tool => {
    if (await selected() !== 'tab-new') await ui.click('#workspace-new-tab');
    await ui.click(`[data-workspace-tool=${q(tool)}]`);
  };
  const closeButton = tool => `#workspace-tablist button[aria-label=${q(`Close ${tool[0].toUpperCase()}${tool.slice(1)}`)}]`;

  assert.equal(await ui.evaluate(`${node('#workspace-tablist')}?.getAttribute('role')`), 'tablist');
  assert.deepEqual(await ids(), ['tab-new']);
  assert.deepEqual(await ui.evaluate(`Array.from(document.querySelectorAll('[data-workspace-tool]'), b => b.dataset.workspaceTool)`),
    ['git', 'files', 'subagents', 'terminal']);
  assert.equal(await ui.evaluate(`${node('#workspace-new-tab')}.getAttribute('aria-label')`), 'New workspace tab');
  assert.equal(ui.completionCalls, 0, 'painting the chooser must not invoke the model');
  const initialTargets = await (await fetch(`http://127.0.0.1:${ui.debugPort}/json/list`)).json();
  assert.equal(initialTargets.some(target => target.type === 'page' && target.url.split('?')[0].endsWith('/terminal.html')), false,
    'painting the chooser must not create a terminal target');

  // Open in a non-default order, then repeat choices to ensure singleton tabs focus rather than duplicate.
  await open('files'); await open('terminal'); await open('subagents'); await open('git');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git']);
  assert.equal(await selected(), 'tab-git');
  assert.equal(await ui.evaluate(`document.querySelectorAll('#workspace-tablist [role=tab][tabindex="0"]').length`), 1);

  // + is a singleton chooser slot and replacing it with an already-open tool does not duplicate it.
  await ui.click('#workspace-new-tab');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git', 'tab-new']);
  await ui.click('#workspace-new-tab');
  assert.equal((await ids()).filter(id => id === 'tab-new').length, 1);
  assert.equal(await ui.evaluate(`${node('[data-workspace-tool="git"] .workspace-choice-open')}.hidden`), false);
  await open('git');
  assert.deepEqual(await ids(), ['tab-files', 'tab-terminal', 'tab-subagents', 'tab-git']);
  assert.equal(await selected(), 'tab-git');

  await ui.key('#tab-git', 'ArrowRight');
  assert.equal(await ui.evaluate('document.activeElement.id'), 'tab-files');
  assert.equal(await selected(), 'tab-files');
  await ui.key('#tab-files', 'Home');
  assert.equal(await selected(), 'tab-files');
  await ui.key('#tab-files', 'End');
  assert.equal(await selected(), 'tab-git');

  // Deleting a focused background tab leaves the current selection in place.
  await ui.key('#tab-terminal', 'Delete');
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  assert.deepEqual(await ids(), ['tab-files', 'tab-subagents', 'tab-git']);
  await ui.click(closeButton('subagents'));
  assert.deepEqual(await ids(), ['tab-files', 'tab-git']);
  assert.equal(await selected(), 'tab-git');
  await ui.click(closeButton('git'));
  await ui.click(closeButton('files'));
  assert.deepEqual(await ids(), ['tab-new']);
  assert.equal(await selected(), 'tab-new');

  await open('files'); await open('terminal'); await open('git');
  await ui.click('#tab-files');
  await ui.click(closeButton('files'));
  assert.deepEqual(await ids(), ['tab-terminal', 'tab-git']);
  assert.equal(await selected(), 'tab-terminal', 'closing an active tab selects its right-hand neighbor');
  await ui.click(closeButton('terminal'));
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  assert.equal(await selected(), 'tab-git');
  await ui.click(closeButton('git'));
  assert.deepEqual(await ids(), ['tab-new']);

  // Exercise the same tab controller in the compact full-width rail, then restore desktop sizing.
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 580, height: 640, deviceScaleFactor: 1, mobile: false });
  await until(() => ui.evaluate(`${node('#workspace-rail')}.getBoundingClientRect().width === 0`));
  await ui.click('#toggle-workspace');
  await until(() => ui.evaluate(`${node('#workspace-rail')}.getBoundingClientRect().width === 580`));
  await open('files'); await open('git');
  await ui.key('#tab-git', 'ArrowLeft');
  assert.equal(await selected(), 'tab-files');
  assert.equal(await ui.evaluate(`${node('#files-panel')}.checkVisibility()`), true);
  await open('terminal');
  await until(() => ui.evaluate(`${node('#workspace-terminal-status')}.textContent === 'Shell running'`));
  await ui.click(closeButton('terminal'));
  await ui.native('Close terminal', 'Close terminal');
  await until(async () => !(await ids()).includes('tab-terminal'));
  await ui.click(closeButton('files'));
  await ui.click(closeButton('git'));
  assert.deepEqual(await ids(), ['tab-new']);
  await ui.cdp.send('Emulation.clearDeviceMetricsOverride');
});
