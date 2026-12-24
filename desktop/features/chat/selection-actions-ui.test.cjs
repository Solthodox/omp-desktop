'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };

test('selected transcript text stages main and native side drafts; only explicit sends call the model', options, async t => {
  const fixture = await createResumeFixture(omp);
  t.diagnostic('Installed OMP ' + fixture.version);
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('selection');
  await fixture.seedChat(cwd, { text: 'Selection fixture words', title: 'Selection fixture', expectedReply: 'Hello from OMP.' });
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate;
  const select = async () => {
    await read(`(() => {
      const body = document.querySelector('#turns > li[data-role=user] > .message-body');
      body.scrollIntoView({ block: 'center' });
      const range = document.createRange(); range.selectNodeContents(body);
      const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    })()`);
    await until(() => read('!document.querySelector(".chat-selection-actions").hidden'));
  };
  const click = async selector => {
    const point = await read(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { x: r.x + r.width/2, y: r.y + r.height/2 };
    })()`);
    await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
  };
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(() => read('cliReady && !catalogBusy && !busy && Boolean(document.querySelector("#sessions [data-session-id]:not(:disabled)"))'), 20000);
  await read('document.querySelector("#sessions [data-session-id]").click()');
  await until(() => read('document.querySelector("#app-boot-splash").hidden && !document.querySelector("#turn-preview").hidden && !document.querySelector("#prompt-text").disabled && Boolean(document.querySelector("#turns > li[data-role=assistant]"))'), 20000);
  const baseline = fixture.server.completionCalls;
  const turnsBefore = await read('Array.from(document.querySelectorAll("#turns > li[data-role=user],#turns > li[data-role=assistant]"), li => li.innerText)');
  await read(`(() => { const el = document.querySelector('#prompt-text'); el.value = 'Existing main draft'; el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await select();
  const toolbar = await read(`(() => { const r = document.querySelector('.chat-selection-actions').getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; })()`);
  assert.ok(toolbar.left >= 0 && toolbar.top >= 0 && toolbar.right <= 1440 && toolbar.bottom <= 900);
  if (process.env.OMP_DESKTOP_SELECTION_SCREENSHOT) {
    const shot = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_SELECTION_SCREENSHOT, Buffer.from(shot.data, 'base64'), { flag: 'wx' });
  }
  await read(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'R', altKey: true, shiftKey: true, bubbles: true, cancelable: true }))`);
  assert.equal(await read('document.activeElement.textContent'), 'Add to chat');
  await read(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))`);
  assert.equal(await read('document.activeElement.textContent'), 'Ask in side chat');
  await read(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
  assert.equal(await read('document.querySelector(".chat-selection-actions").hidden'), true);
  // Re-select and exercise a real mouse click after keyboard dismissal.
  await select();
  await click('.chat-selection-actions button:first-child');
  await until(() => read('document.querySelector("#prompt-text").value.includes("> Selection fixture words")'));
  const main = await read('document.querySelector("#prompt-text").value');
  assert.match(main, /^Existing main draft/);
  assert.equal(fixture.server.completionCalls, baseline);

  await select();
  await click('.chat-selection-actions button:nth-child(2)');
  await until(() => read('document.querySelector("#side-chat-panel").checkVisibility() && document.querySelector("#side-chat-input").value.includes("> Selection fixture words")'));
  assert.equal(await read('document.querySelector("#prompt-text").value'), main);
  assert.equal(fixture.server.completionCalls, baseline);
  await read(`(() => { const el = document.querySelector('#side-chat-input'); el.value += 'Explain this.';
    el.dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#side-chat-send').click(); })()`);
  await until(() => read('document.querySelector("#side-chat-feed").textContent.includes("Off-thread reply")'), 30000);
  assert.equal(fixture.server.completionCalls, baseline + 1);
  assert.equal(await read('document.querySelector("#prompt-text").value'), main);
  assert.deepEqual(await read('Array.from(document.querySelectorAll("#turns > li[data-role=user],#turns > li[data-role=assistant]"), li => li.innerText)'), turnsBefore);
  await until(() => read('!document.querySelector("#send-prompt").disabled'));
  await read('document.querySelector("#send-prompt").click()');
  await until(() => read('document.querySelectorAll("#turns > li[data-role=user]").length === 2 && !turnBusy'), 30000);
  assert.equal(fixture.server.completionCalls, baseline + 2);
  assert.match(await read('document.querySelector("#turns > li[data-role=user]:last-of-type")?.textContent || Array.from(document.querySelectorAll("#turns > li[data-role=user]")).at(-1).textContent'), /Selection fixture words/);
});
