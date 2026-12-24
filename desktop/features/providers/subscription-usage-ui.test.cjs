'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const omp = process.env.OMP_DESKTOP_TEST_CLI;

test('workspace Usage: no chat needed, quotas, missing windows, fast reopen, refresh, stale and empty states', {
  skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 110000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let display, win;
  t.after(async () => {
    try { await win?.close(); } finally {
      try { await display?.close(); } finally { await fixture.close(); }
    }
  });
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
  fs.writeFileSync(path.join(agent, 'config.yml'),
    fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8') + '\nsetupVersion: 3\nstartup:\n  setupWizard: false\n');

  // Only the quota response is synthetic; all other CLI work uses the installed
  // OMP with the disposable fixture HOME. Exercise real preload, IPC and UI.
  const wrapper = path.join(fixture.root, 'fixture-omp');
  const data = path.join(fixture.root, 'quota.json'), calls = path.join(fixture.root, 'quota.calls');
  const gate = path.join(fixture.root, 'hold-quota'), qaData = path.join(fixture.root, 'quota-qa.json');
  fs.writeFileSync(gate, 'hold');
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  fs.writeFileSync(wrapper, [
    '#!/bin/sh', 'qa=false', 'for op in "$@"; do if [ "$op" = qa ]; then qa=true; fi; done',
    'for op in "$@"; do', '  if [ "$op" = usage ]; then',
    '    echo read >> ' + quote(calls), '    if [ "$qa" = true ]; then cat ' + quote(qaData) + '; exit $?; fi',
    '    while [ -e ' + quote(gate) + ' ]; do sleep 0.05; done',
    '    sleep 0.15', '    cat ' + quote(data), '    exit $?',
    '  fi', 'done', 'exec ' + quote(omp) + ' "$@"', '',
  ].join('\n'), { mode: 0o700 });
  const writes = (reports, file = data) => fs.writeFileSync(file, JSON.stringify({
    generatedAt: Date.now(), reports, accountsWithoutUsage: [], disabledCredentials: [],
  }));
  const limit = (label, durationMs, amount, modelId, ends) => ({
    label, scope: { modelId }, window: { durationMs, resetsAt: ends }, amount: { ...amount, unit: 'percent' },
  });
  const now = Date.now();
  const reports = [
    { provider: 'openai-codex', fetchedAt: now, limits: [
      limit('5h', 18000000, { usedFraction: .36 }, null, now + 200000),
      limit('7d', 604800000, { remainingFraction: .73 }), limit('Boost', 50000, {}),
    ] },
    { provider: 'antigravity-cli', fetchedAt: now, limits: [
      limit('Model quota', 604800000, { remainingFraction: .22 }, 'Gemini'),
    ] },
  ];
  // CLI output contains arbitrary metadata; renderer uses only the projected DTO.
  reports[0].accountId = 'fixture-identity-not-for-view@example.invalid';
  writes(reports);
  writes([{ provider: 'openai-codex', fetchedAt: now, limits: [limit('5h', 18000000, { remainingFraction: .91 })] }], qaData);
  display = await privateDisplay(fixture.root, fixture.env);
  const env = pinnedCliEnvironment(fixture.root, wrapper, fixture.env);
  win = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: fixture.project('usage-ui') });
  const read = js => win.evaluate(js);
  const click = suffix => read("document.querySelector('#subscription-usage" + suffix + "').click()");
  const status = () => read("document.querySelector('#subscription-usage-status').textContent");
  const content = () => read("document.querySelector('#subscription-usage-accounts').innerText");
  const totalCalls = () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
  await until(() => read('cliReady && !busy && !setupPurpose && document.querySelector(\'#app-boot-splash\').hidden'), 35000);
  const ringState = () => read("document.querySelector('#subscription-usage-trigger').dataset.state");
  const ringText = () => read("document.querySelector('#subscription-usage-number').textContent");
  const open = () => read("document.querySelector('#subscription-usage').matches(':popover-open')");
  await until(async () => (await ringState()) === 'loading' && totalCalls() >= 1);
  assert.ok(totalCalls() <= 2, 'startup may retry one generation transition, not poll');
  assert.equal(await ringText(), '–');
  assert.equal(await open(), false, 'no surprise popup at startup');
  fs.unlinkSync(gate);
  await until(async () => (await ringState()) === 'ready');
  const startupCalls = totalCalls();
  assert.ok(startupCalls >= 1 && startupCalls <= 2, 'at most one eligible startup retry');
  assert.equal(await ringText(), '22%', 'ring shows the lowest reported percentage, not an average');
  assert.match(await read("document.querySelector('#subscription-usage-trigger').title"), /Lowest reported quota: 22% remaining/);
  assert.equal(await read("document.querySelector('#subscription-usage-trigger').checkVisibility()"), true);
  const point = await until(() => read(`(() => {
    const b = document.querySelector('#subscription-usage-trigger'), r = b.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    return b.contains(document.elementFromPoint(x,y)) && {x,y};
  })()`));
  for (const type of ['mousePressed', 'mouseReleased'])
    await win.cdp.send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
  await until(async () => (await status()).includes('Last checked') && await open());
  assert.equal(totalCalls(), startupCalls, 'opening the ring reuses the prefetched scope cache');
  assert.match(await content(), /Codex/);
  assert.match(await content(), /5-hour limit\s+64% remaining/);
  assert.match(await content(), /Weekly limit\s+73% remaining/);
  assert.match(await content(), /Boost\s+Not reported/);
  assert.match(await content(), /Antigravity[\s\S]*22% remaining[\s\S]*Gemini/);
  assert.doesNotMatch(await content(), /Antigravity: No quota reported by OMP|fixture-identity-not-for-view/);
  const popupPosition = () => read(`(() => {
    const d = document.querySelector('#subscription-usage'), r = d.getBoundingClientRect();
    const b = document.querySelector('#subscription-usage-trigger').getBoundingClientRect();
    const p = document.querySelector('#profile-trigger').getBoundingClientRect();
    const l = document.querySelector('#live-assistant-btn').getBoundingClientRect();
    return { anchored: d.matches(':popover-open') && !d.matches(':modal') && r.left >= 0 && r.right <= innerWidth &&
      r.top >= 0 && r.bottom <= b.top && b.top-r.bottom <= 14 && p.right <= b.left && l.right <= p.left,
      r: { x:r.x,y:r.y,w:r.width,h:r.height }, button:{x:b.x,y:b.y,w:b.width,h:b.height} };
  })()`);
  const bounds = await popupPosition();
  assert.ok(bounds.anchored, JSON.stringify(bounds));
  if (process.env.OMP_DESKTOP_USAGE_SCREENSHOT) {
    await new Promise(resolve => setTimeout(resolve, 220));
    const png = await win.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_USAGE_SCREENSHOT, Buffer.from(png.data, 'base64'), { flag: 'wx', mode: 0o600 });
  }
  for (const type of ['keyDown', 'keyUp'])
    await win.cdp.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => read("!document.querySelector('#subscription-usage').matches(':popover-open') && document.activeElement.id === 'subscription-usage-trigger'"));
  await click('-trigger');
  await until(async () => (await content()).includes('64% remaining') && await open());
  assert.equal(totalCalls(), startupCalls, 'reopening uses the scope cache, not the provider');
  await click('-close');
  await read('(async()=>{if(connected) await disconnectChat();})()');
  assert.equal(await read('connected'), false);
  await click('-trigger');
  await until(() => read("!document.querySelector('#subscription-usage-refresh').disabled"));
  assert.match(await content(), /64% remaining/);
  const baseCalls = totalCalls();
  reports[0].limits[1].amount.remainingFraction = 0;
  writes(reports);
  await click('-refresh');
  await until(async () => (await ringState()) === 'exhausted');
  assert.equal(await ringText(), '!');
  assert.match(await content(), /0% remaining/);
  fs.writeFileSync(data, 'bad-json-fixture');
  await click('-refresh');
  assert.equal(await read("document.querySelector('#subscription-usage-refresh').disabled"), true);
  await until(async () => (await status()).includes('Stale usage.'));
  assert.equal(await ringState(), 'stale');
  assert.equal(await ringText(), '–');
  assert.match(await content(), /64% remaining/, 'a failed refresh retains and labels last known balances');
  writes([{ provider: 'openai-codex', fetchedAt: now, limits: [] }]);
  await click('-refresh');
  await until(async () => (await content()).includes('Antigravity: No quota reported by OMP.'));
  assert.match(await content(), /No quota windows reported for this account/);
  assert.equal(await ringState(), 'unknown');
  assert.equal(await ringText(), '–');
  assert.doesNotMatch(await content(), /(?:22|64)% remaining/);
  const shortReset = Date.now() + 2500;
  writes([{ provider: 'openai-codex', fetchedAt: Date.now(),
    limits: [limit('5h', 18000000, { remainingFraction: .45 }, null, shortReset)] }]);
  await click('-refresh');
  await until(async () => (await ringText()) === '45%');
  await click('-close');
  await until(async () => !(await open()));
  await until(async () => (await ringText()) === '–');
  assert.match(await content(), /Window changed/);
  assert.equal(totalCalls(), baseCalls + 4, 'expiry while popover is hidden must not cause background reads');
  await click('-trigger');
  await until(async () => (await content()).includes('Window changed.'));
  writes([]);
  await click('-refresh');
  await until(async () => (await content()).includes('No subscription limits reported'));
  assert.equal(totalCalls(), baseCalls + 5);

  // Native popovers dismiss without a modal scrim or focus trap.
  const rect = (await popupPosition()).r;
  for (const type of ['mousePressed', 'mouseReleased'])
    await win.cdp.send('Input.dispatchMouseEvent', { type, x: rect.x + rect.w + 15, y: rect.y + 10, button: 'left', clickCount: 1 });
  await until(async () => !(await open()));
  assert.equal(await read("document.querySelector('#profile-trigger').checkVisibility()"), true);

  await win.cdp.send('Emulation.setDeviceMetricsOverride', { width: 500, height: 550, deviceScaleFactor: 1, mobile: false });
  await until(() => read("innerWidth === 500 && document.querySelector('#toggle-sessions').ariaExpanded === 'false'"));
  await read("document.querySelector('#toggle-sessions').click()");
  const compactPoint = await until(() => read(`(() => {
    const b = document.querySelector('#subscription-usage-trigger'), r = b.getBoundingClientRect();
    const x = r.x + r.width/2, y = r.y + r.height/2;
    return b.contains(document.elementFromPoint(x,y)) && {x,y};
  })()`));
  for (const type of ['mousePressed', 'mouseReleased'])
    await win.cdp.send('Input.dispatchMouseEvent', { type, ...compactPoint, button: 'left', clickCount: 1 });
  await until(open);
  const compact = await popupPosition();
  assert.ok(compact.anchored, JSON.stringify(compact));
  await click('-close');

  // A late response from an old selected profile must not repaint the ring.
  await win.cdp.send('Emulation.clearDeviceMetricsOverride');
  await until(() => read("innerWidth > 960 && document.querySelector('#subscription-usage-trigger').checkVisibility()"));
  fs.writeFileSync(gate, 'hold');
  writes(reports);
  await click('-trigger');
  await until(open);
  await click('-refresh');
  await until(() => totalCalls() >= baseCalls + 6);
  await click('-close');
  await read("switchToProfile('named', 'qa')");
  await until(() => read("currentProfile().name === 'qa' && !busy"));
  await until(async () => (await ringText()) === '91%');
  fs.unlinkSync(gate);
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(await ringText(), '91%', 'late former-profile result must not replace selected profile usage');
  assert.equal(await open(), false);
});
