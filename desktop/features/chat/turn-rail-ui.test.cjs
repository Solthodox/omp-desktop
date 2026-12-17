const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('turn rail previews and navigates real user prompts in a longer saved conversation', {
  skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 60000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('rail');
  const writer = await fixture.cliWriter(cwd);
  try {
    await writer.prompt('Rail first prompt ' + 'with enough detail '.repeat(16));
    await writer.prompt('Rail second prompt ' + 'with enough detail '.repeat(16));
    await writer.prompt('Rail third prompt ' + 'with enough detail '.repeat(16));
    await writer.command('set_session_name', { name: 'Turn rail fixture' });
  } finally { await writer.close(); }
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate;
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await until(() => read('cliReady && !catalogBusy && !busy && Boolean(document.querySelector("#sessions [data-session-id]:not(:disabled)"))'), 20000);
  await read('document.querySelector("#sessions [data-session-id]").click()');
  await until(() => read('!document.querySelector("#turn-preview").hidden && document.querySelectorAll("#turns > li[data-role=user]").length === 3 && !document.querySelector("#turn-rail").hidden'), 20000);
  assert.equal(await read('document.querySelectorAll("#turn-rail-list .turn-rail-button").length'), 3);
  assert.equal(await read('document.querySelector("#turn-rail").getBoundingClientRect().right <= document.querySelector(".composer-surface").getBoundingClientRect().left'), true, 'the turn rail sits in the left gutter outside the message column');
  assert.match(await read('document.querySelector("#turn-rail-list .turn-rail-button").getAttribute("aria-label")'), /^Jump to turn 1 of 3: Rail first prompt/);
  assert.equal(await read('document.querySelector("#turn-rail-list .turn-rail-button[aria-current=location]").getAttribute("aria-label")').then(label => label.includes('Rail third prompt')), true);

  const point = await read(`(() => { const r = document.querySelectorAll("#turn-rail-list .turn-rail-button")[1].getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await until(() => read('!document.querySelector("#turn-rail-preview").hidden'));
  assert.equal(await read('document.querySelector("#turn-rail-preview-index").textContent'), 'Turn 2 of 3');
  assert.match(await read('document.querySelector("#turn-rail-preview-text").textContent'), /Rail second prompt/);
  await read('document.querySelectorAll("#turn-rail-list .turn-rail-button")[1].click()');
  await until(() => read('document.querySelectorAll("#turn-rail-list .turn-rail-button")[1].getAttribute("aria-current") === "location"'), 5000);
  await until(() => read('document.querySelector("#turns").scrollTop > 0'), 5000);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 });
  await until(() => read('document.querySelector("#turn-rail-preview").hidden'));
});
