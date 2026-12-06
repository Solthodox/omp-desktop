const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('OMP-produced image content is visible inline live and after saved preview', options, async t => {
  const fixture = await createResumeFixture(omp), cwd = fixture.project('generated-media');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  const png = blobSizedPng(), digest = createHash('sha256').update(png).digest('hex');
  fs.writeFileSync(path.join(cwd, 'fixture.png'), png);
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'images:\n  noAutoResize: true\n');
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...fixture.env, OMP_PROFILE: 'qa', PATH: `${path.dirname(omp)}:${fixture.env.PATH}`,
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const evaluate = window.evaluate;
  const click = selector => evaluate(`${node(selector)}.click()`);
  await until(() => evaluate(`${node('#connection-protocol')}.textContent.includes('configured tools')`));
  await evaluate(`${node('#prompt-text')}.value = 'fixture image'; ${node('#prompt-text')}.dispatchEvent(new Event('input',{bubbles:true}))`);
  await click('#send-prompt');
  await until(() => evaluate(`${node('#turns li[data-tool-name="read"] img')}?.naturalWidth === 32`), 10000)
    .catch(async error => {
      throw new Error(`${error.message}; timeline=${await evaluate(`${node('#turns')}.textContent`)}; status=${await evaluate(`${node('#turn-status')}.textContent`)}`);
    });
  const source = await evaluate(`${node('#turns li[data-tool-name="read"] img')}.src`);
  assert.equal(createHash('sha256').update(Buffer.from(source.split(',')[1], 'base64')).digest('hex'), digest);
  assert.equal(await evaluate(`${node('#turns li[data-tool-name="read"] details')}.open`), false,
    'generated media must be visible without expanding the tool card');
  const owner = await evaluate('owner');
  const sessionId = await evaluate(`${node('#connection-session')}.textContent`);
  await until(() => evaluate(`${node('#stop-prompt')}.hidden && !${node('#prompt-text')}.disabled`));
  await evaluate(`window.ompDesktop.disconnect(${q(owner)})`);
  await until(() => evaluate(`${node('#connection-details')}.hidden`));
  const saved = await evaluate(`${node('#turns li[data-tool-name="read"] img')}.src`);
  assert.equal(createHash('sha256').update(Buffer.from(saved.split(',')[1], 'base64')).digest('hex'), digest);
  assert.equal((await fixture.lease(cwd, sessionId)).held.length, 0);
});
