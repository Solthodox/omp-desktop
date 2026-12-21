'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { installAstraEffortFixture, astra, advertisedEfforts } = require('../../test/helpers/astra-effort-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('Electron offers the installed CLI Astra ladder, applies Persistent, and preserves the unsent draft', {
  skip: process.platform !== 'linux' || !omp || process.env.OMP_DESKTOP_UI_TEST !== '1',
  timeout: 90000,
}, async t => {
  const f = await createResumeFixture(omp);
  let display, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  installAstraEffortFixture(f);
  await fs.appendFile(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = f.project('Astra desktop regression');

  const oracle = await f.cliWriter(f.project('independent CLI oracle'));
  const plainLevels = (await oracle.command('get_available_thinking_levels')).levels;
  assert.equal(plainLevels.some(level => level !== 'off'), false);
  await oracle.command('set_model', { provider: astra.provider, modelId: astra.id });
  const cliLevels = (await oracle.command('get_available_thinking_levels')).levels;
  assert.deepEqual(cliLevels, ['off', ...advertisedEfforts]);
  await oracle.command('set_thinking_level', { level: 'persistent' });
  const cliState = await oracle.command('get_state');
  assert.equal(cliState.configuredThinkingLevel ?? cliState.thinkingLevel, 'persistent');
  await oracle.close();
  assert.equal(f.server.completionCalls, 0);

  display = await privateDisplay(f.root, f.env);
  ui = await fixtureWindow({ ...f.env, PATH: path.dirname(omp) + ':' + f.env.PATH, OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate, q = JSON.stringify;
  const el = selector => 'document.querySelector(' + q(selector) + ')';
  const status = el('#model-options-status');
  const wait = expression => until(() => read(expression)).catch(async cause => {
    const current = await read('JSON.stringify({ status:' + status + '.textContent, connection:' +
      el('#connection-status') + '.textContent, model:' + el('#model-summary-value') + '.textContent })');
    throw new Error('Expected ' + expression + ': ' + current, { cause });
  });
  const name = level => level === 'xhigh' ? 'Extra high' : level[0].toUpperCase() + level.slice(1);
  const buttons = '[...document.querySelectorAll("#model-options-list [role=menuitemradio]")]';
  const click = async expression => {
    await wait(expression + '?.checkVisibility() && !' + expression + '.disabled');
    const point = await read('(() => { const e=' + expression + '; e.scrollIntoView({block:"nearest"});' +
      'const r=e.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
    for (const type of ['mousePressed', 'mouseReleased'])
      await ui.cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  };
  const input = (selector, value) => read(el(selector) + '.value=' + q(value) + ';' +
    el(selector) + '.dispatchEvent(new Event("input",{bubbles:true}))');
  const model = el('#model-summary-value'), effort = el('#effort-summary-value'), popover = el('#model-options');
  const modelPicker = async value => {
    if (!(await read(popover + '.matches(":popover-open")'))) await click(el('#model-options-trigger'));
    await click(el('#browse-models'));
    await input('#model-search', value);
    const item = buttons + '.find(b=>b.querySelector("small")?.textContent.endsWith(' + q('/' + value) + '))';
    await click(item);
    await wait(model + '.textContent===' + q(value));
  };

  await wait('connected && !cannotSwitch()');
  // Bind one synthetic conversation to a real isolated OMP journal.
  await input('#prompt-text', 'Fixture conversation');
  await click(el('#send-prompt'));
  await wait('!turnBusy && document.querySelector("#turns [data-role=assistant]")');
  const session = await read(el('#connection-session') + '.textContent');
  assert.ok(session);
  await input('#prompt-text', 'Unsent draft');
  await modelPicker(astra.id);
  if (!(await read(popover + '.matches(":popover-open")'))) await click(el('#model-options-trigger'));
  await click(el('#browse-efforts'));
  await wait(buttons + '.length===' + cliLevels.length);
  assert.deepEqual(await read(buttons + '.map(b=>b.textContent)'), cliLevels.map(name));
  await click(buttons + '.find(b=>b.textContent==="Persistent")');
  await wait(effort + '.textContent==="Persistent"');
  assert.equal(await read(el('#connection-session') + '.textContent'), session);
  assert.equal(await read(el('#prompt-text') + '.value'), 'Unsent draft');

  await modelPicker('test-local');
  if (!(await read(popover + '.matches(":popover-open")'))) await click(el('#model-options-trigger'));
  await click(el('#browse-efforts'));
  await wait('!' + status + '.textContent.startsWith("Loading")');
  assert.deepEqual(await read(buttons + '.map(b=>b.textContent)'), plainLevels.map(name));
  assert.equal(await read(el('#prompt-text') + '.value'), 'Unsent draft');
  assert.equal(f.server.completionCalls, 1, 'only the initial synthetic fixture message reached the loopback provider');
});
