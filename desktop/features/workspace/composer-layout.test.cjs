const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('composer stays anchored when Workspace closes and picker rows accept pointer input above the composer', {
  skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 60000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('composer') });
  const read = ui.evaluate;
  const frame = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const node = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const rect = selector => read(`${node(selector)}.getBoundingClientRect().toJSON()`);
  const hit = async selector => {
    const { x, y, visible } = await read(`(() => {
      const option = ${node(selector)}; option.scrollIntoView({ block: 'nearest' });
      const r = option.getBoundingClientRect();
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      return { x, y, visible: option.contains(document.elementFromPoint(x, y)) };
    })()`);
    assert.ok(visible, `obscured: ${selector} at ${x}, ${y}`);
    return { x, y };
  };
  const click = async selector => {
    const point = await hit(selector);
    for (const type of ['mousePressed','mouseReleased']) await ui.cdp.send('Input.dispatchMouseEvent', {type, ...point, button:'left', clickCount:1});
    await frame();
  };
  const input = value => read(`(() => { const e=document.querySelector('#prompt-text'); e.focus(); e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  const menus = async () => {
    await input('/'); await frame();
    await hit('#mode-suggestions [data-mode=autoresearch]'); await hit('#mode-suggestions [data-mode=plan]');
    await hit('#mode-suggestions [data-mode=vibe]'); await hit('#mode-suggestions [data-mode=goal]');
    await hit('#mode-suggestions [data-mode=guided-goal]');
    await input('/pl'); await frame(); await hit('#mode-suggestions [data-mode=plan]');
    await input('');
    await click('#composer-plus');
    await hit('#add-menu [data-mode=plan]'); await hit('#add-menu [data-mode=vibe]');
    await hit('#add-menu [data-mode=autoresearch]'); await hit('#add-menu [data-mode=goal]');
    await hit('#add-menu [data-mode=guided-goal]');
    assert.deepEqual(await read('Array.from(document.querySelectorAll("#add-menu button"), b => b.textContent)'),
      ['Plan', 'Vibe', 'Autoresearch', 'Goal', 'Guided goal']);
    assert.deepEqual(await read(`Array.from(document.querySelectorAll('#add-menu button'), b =>
      [b.dataset.mode, b.querySelector('use')?.getAttribute('href')])`), [
      ['plan', '#i-plan'], ['vibe', '#i-layers'], ['autoresearch', '#i-autoresearch'],
      ['goal', '#i-goal'], ['guided-goal', '#i-compass'],
    ]);
    await click('#composer-plus');
    assert.equal(await read('document.querySelector("#add-menu").hidden'), true);
  };
  await until(() => read('connected && !cannotSwitch()'));
  for (const [width,height] of [[1280,800],[1550,800],[961,650],[480,350]]) {
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width,height,deviceScaleFactor:1,mobile:false });
    await frame();
    if (width > 960) {
      if (await read('document.querySelector("#toggle-workspace").ariaExpanded !== "true"')) await click('#toggle-workspace');
      const before = await rect('.composer-surface');
      await click('#toggle-workspace');
      const after = await rect('.composer-surface');
      assert.ok(Math.abs(before.x - after.x) < 1 && Math.abs(before.width - after.width) < 1,
        `composer shifted at ${width}px: ${JSON.stringify({ before, after })}`);
    }
    await menus();
  }
  await input('Say fixture greeting'); await click('#send-prompt');
  await until(() => read('!turnBusy && document.querySelector("#turns").textContent.includes("Hello from OMP.")'));
  await menus();
});
