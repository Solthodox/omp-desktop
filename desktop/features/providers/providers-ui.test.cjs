'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { configureProviderFixture } = require('../../test/helpers/provider-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      response.resume();
      response.on('end', resolve);
    });
    request.on('error', reject);
    request.setTimeout(10000, () => request.destroy(new Error('Fixture callback timed out.')));
  });
}

test('workspace Providers settings: lazy load, filters, API-key and OAuth sign-in, logout and cancellation', {
  skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 180000,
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
  let config = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
  config += `${config.endsWith('\n') ? '' : '\n'}setupVersion: 3\nstartup:\n  setupWizard: false\n`;
  fs.writeFileSync(path.join(agent, 'config.yml'), config);
  configureProviderFixture(agent, path.join(agent, 'config.yml'));

  display = await privateDisplay(fixture.root, fixture.env);
  const env = pinnedCliEnvironment(fixture.root, omp, fixture.env);
  win = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: fixture.project('providers-ui') });
  const read = js => win.evaluate(js);
  const clickByText = async (scopeSelector, labels) => {
    const clicked = await read(`(() => {
      const root = document.querySelector(${JSON.stringify(scopeSelector)});
      if (!root) return false;
      const labels = ${JSON.stringify(labels)};
      const btn = [...root.querySelectorAll('button')].find(button =>
        !button.disabled && labels.some(label => button.textContent.trim() === label || button.textContent.includes(label)));
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assert.ok(clicked, `expected button ${labels.join(' / ')} in ${scopeSelector}`);
  };
  const dialogOpen = () => read('!!document.querySelector(".omp-provider-dialog[open]")');
  const dialogClosed = () => until(() => read('!document.querySelector(".omp-provider-dialog[open]")'), 15000);

  await until(() => read('cliReady && !busy && !setupPurpose'), 35000);
  await read('(async()=>{if(connected) await disconnectChat();})()');
  await read('openSettings("providers")');

  await until(() => read(`(() => {
    const nav = document.querySelector('.omp-settings-full [data-section="providers"]');
    const title = document.querySelector('.omp-settings-title');
    return nav && title && nav.textContent.trim() === 'Providers' && title.textContent.trim() === 'Providers';
  })()`), 15000);
  const sidebar = 'document.querySelector(".omp-settings-full [data-section=providers]")';
  assert.equal(await read(`${sidebar}.textContent.trim()`), 'Providers');
  assert.equal(await read('document.querySelector(".omp-settings-title").textContent.trim()'), 'Providers');

  await until(() => read(`!!document.querySelector('[data-provider-id="deepseek"]') && !!document.querySelector('[data-group-title="OpenAI"]')`), 25000);
  assert.match(await read('document.querySelector(\'[data-provider-id="deepseek"]\').textContent'), /API key/);
  assert.match(await read('document.querySelector(\'[data-group-title="OpenAI"]\').textContent'), /OpenAI/);
  assert.ok(await read('!!document.querySelector(\'[data-provider-id="fixture-key"]\')'));
  assert.ok(await read('!!document.querySelector(\'[data-provider-id="fixture-oauth"]\')'));

  // Search and filters.
  await read(`(() => {
    const input = document.querySelector('.omp-providers-search');
    input.value = 'deepseek';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => read(`!!document.querySelector('[data-provider-id="deepseek"]') && !document.querySelector('[data-group-title="OpenAI"]')`), 5000);
  await read(`(() => {
    const input = document.querySelector('.omp-providers-search');
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await read('document.querySelector(\'.omp-providers-chip[data-filter="connected"]\').click()');
  await until(() => read(`document.querySelector('.omp-providers-state')?.textContent.includes('No connected providers yet.')`), 5000);
  assert.equal(await read('document.querySelector(\'.omp-providers-chip[data-filter="connected"]\').getAttribute("aria-pressed")'), 'true');
  await read('document.querySelector(\'.omp-providers-chip[data-filter="subscriptions"]\').click()');
  await until(() => read(`!!document.querySelector('[data-provider-id="openai-codex"]') && !document.querySelector('[data-provider-id="deepseek"]') && !document.querySelector('[data-provider-id="fixture-key"]')`), 5000);
  await read('document.querySelector(\'.omp-providers-chip[data-filter="api-keys"]\').click()');
  await until(() => read(`!!document.querySelector('[data-provider-id="deepseek"]') && !document.querySelector('[data-group-title="OpenAI"]')`), 5000);
  await read('document.querySelector(\'.omp-providers-chip[data-filter="all"]\').click()');
  await until(() => read(`!!document.querySelector('[data-provider-id="deepseek"]') && !!document.querySelector('[data-group-title="OpenAI"]')`), 5000);

  // Fixture API key: prompt, submit, success without echoing the key, logout with inline confirmation.
  await read('document.querySelector(\'[data-provider-id="fixture-key"]\').click()');
  await until(() => read(`!!document.querySelector('.omp-provider-dialog[open] #omp-provider-prompt-input')`), 15000);
  assert.equal(await read('document.querySelector("#omp-provider-prompt-input").type'), 'password');
  assert.equal(await read('document.querySelector("#omp-provider-prompt-input").placeholder'), 'sk-fixture-...');
  const keyDialogText = await read('document.querySelector(".omp-provider-dialog").textContent');
  assert.match(keyDialogText, /Copy a fixture key from the fixture page/);
  assert.match(keyDialogText, /Paste your Fixture Key API key/);
  assert.match(keyDialogText, /Save & connect/);
  await read(`(() => {
    const input = document.querySelector('#omp-provider-prompt-input');
    input.value = 'sk-fixture-test-key';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await clickByText('.omp-provider-dialog', ['Save & connect']);
  await until(() => read(`document.querySelector('.omp-provider-dialog[open] .omp-providers-result-title')?.textContent === 'API key saved'`), 20000);
  assert.ok(!(await read('document.querySelector(".omp-provider-dialog").textContent')).includes('sk-fixture-test-key'),
    'the dialog must never render the submitted key');
  await clickByText('.omp-provider-dialog', ['Done']);
  await dialogClosed();
  await until(() => read(`document.querySelector('[data-provider-id="fixture-key"]')?.textContent.includes('Connected')`), 15000);

  await read('document.querySelector(\'[data-provider-id="fixture-key"]\').click()');
  await until(() => read(`!!document.querySelector('.omp-provider-dialog[open] .omp-provider-account')`), 10000);
  await clickByText('.omp-provider-dialog', ['Sign out']);
  await until(() => read(`/Remove access for/.test(document.querySelector('.omp-provider-dialog')?.textContent || '')`), 5000);
  await clickByText('.omp-provider-dialog', ['Remove access']);
  await until(() => read(`/Successfully logged out|Disconnected|Signed out/.test(document.querySelector('.omp-provider-dialog')?.textContent || '')`), 15000);
  await read('document.querySelector(".omp-provider-dialog-close").click()');
  await dialogClosed();
  await until(() => read(`!!document.querySelector('[data-provider-id="fixture-key"]') && document.querySelector('[data-provider-id="fixture-key"]').textContent.includes('Sign in') && !document.querySelector('[data-provider-id="fixture-key"]').textContent.includes('Connected')`), 15000);
  const keyList = await read('makeSettingsApi().providersList({})');
  assert.equal(keyList.status, 'ok');
  const fixtureKey = keyList.providers.find(provider => provider.id === 'fixture-key');
  assert.equal(fixtureKey.accounts.length, 0);

  // Fixture OAuth: device code, browser callback, cancel via Escape.
  await read('document.querySelector(\'[data-provider-id="fixture-oauth"]\').click()');
  await until(() => read(`document.querySelector('.omp-provider-dialog[open] .omp-provider-device-code')?.textContent === 'FIXTURE-1234'`), 20000);
  const oauthDialogText = await read('document.querySelector(".omp-provider-dialog").textContent');
  assert.match(oauthDialogText, /Copy code/);
  const oauthUrl = await read('document.querySelector(".omp-provider-dialog .omp-provider-url").textContent');
  assert.match(oauthUrl, /^http:\/\/127\.0\.0\.1:\d+\/fixture-callback$/);
  await httpGet(oauthUrl);
  await until(() => read(`document.querySelector('.omp-provider-dialog[open] .omp-providers-result-title')?.textContent === 'Signed in'`), 20000);
  assert.match(await read('document.querySelector(".omp-provider-dialog").textContent'), /fixture@example\.test/);
  await clickByText('.omp-provider-dialog', ['Done']);
  await dialogClosed();
  await until(() => read(`document.querySelector('[data-provider-id="fixture-oauth"]')?.textContent.includes('Connected')`), 15000);

  await read('document.querySelector(\'[data-provider-id="fixture-oauth"]\').click()');
  await until(() => read(`!!document.querySelector('.omp-provider-dialog[open]') && document.querySelector('.omp-provider-dialog').textContent.includes('Connected accounts')`), 10000);
  await clickByText('.omp-provider-dialog', ['Add another account']);
  await until(() => read(`document.querySelector('.omp-provider-dialog[open] .omp-provider-device-code')?.textContent === 'FIXTURE-1234'`), 20000);
  await win.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await win.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await dialogClosed();
  const oauthList = await read('makeSettingsApi().providersList({})');
  assert.equal(oauthList.status, 'ok');
  assert.equal(oauthList.providers.find(provider => provider.id === 'fixture-oauth').accounts.length, 1,
    'cancelling sign-in must not change the stored account count');

  // Built-in DeepSeek API-key provider: prompt and key page link, closing stores nothing.
  await read('document.querySelector(\'[data-provider-id="deepseek"]\').click()');
  await until(() => read(`!!document.querySelector('.omp-provider-dialog[open] #omp-provider-prompt-input')`), 20000);
  const deepseekDialog = await read('document.querySelector(".omp-provider-dialog").textContent');
  assert.match(deepseekDialog, /Paste your DeepSeek API key/);
  assert.match(deepseekDialog, /Open API key page/);
  assert.equal(await read('document.querySelector("#omp-provider-prompt-input").type'), 'password');
  assert.equal(await read('document.querySelector("#omp-provider-prompt-input").placeholder'), 'sk-...');
  await read('document.querySelector(".omp-provider-dialog-close").click()');
  await dialogClosed();
  const deepseekList = await read('makeSettingsApi().providersList({})');
  const deepseek = deepseekList.providers.find(provider => provider.id === 'deepseek');
  assert.equal(deepseek.stored, false);
  assert.equal(deepseek.accounts.length, 0);
  await until(() => read(`document.querySelector('[data-provider-id="deepseek"]')?.textContent.includes('Sign in')`), 5000);

  // Mounting fails safe: no provider IPC before the section is opened; opening calls list only.
  const spy = await read(`(async () => {
    const base = makeSettingsApi();
    const counts = { list: 0, start: 0, answer: 0, cancel: 0, logout: 0, link: 0, openUrl: 0 };
    const wrapped = {
      ...base,
      providersList: (...args) => { counts.list++; return base.providersList(...args); },
      providersLoginStart: (...args) => { counts.start++; return base.providersLoginStart(...args); },
      providersLoginAnswer: (...args) => { counts.answer++; return base.providersLoginAnswer(...args); },
      providersLoginCancel: (...args) => { counts.cancel++; return base.providersLoginCancel(...args); },
      providersLogout: (...args) => { counts.logout++; return base.providersLogout(...args); },
      providersOpenLink: (...args) => { counts.link++; return base.providersOpenLink(...args); },
      providersOpenLoginUrl: (...args) => { counts.openUrl++; return base.providersOpenLoginUrl(...args); },
    };
    const host = document.createElement('div');
    host.hidden = true;
    document.body.append(host);
    try {
      window.createSettingsPage({ api: wrapped, container: host, initialSection: 'general', mode: 'full' });
      await new Promise(resolve => setTimeout(resolve, 200));
      const before = { ...counts };
      host.querySelector('[data-section="providers"]').click();
      for (let index = 0; index < 100 && counts.list === 0; index++) await new Promise(resolve => setTimeout(resolve, 100));
      const after = { ...counts };
      return { before, after };
    } finally { host.remove(); }
  })()`);
  assert.deepEqual(spy.before, { list: 0, start: 0, answer: 0, cancel: 0, logout: 0, link: 0, openUrl: 0 });
  assert.equal(spy.after.list, 1);
  assert.equal(spy.after.start + spy.after.answer + spy.after.cancel + spy.after.logout + spy.after.link + spy.after.openUrl, 0);
});
