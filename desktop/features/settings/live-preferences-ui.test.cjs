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
test('workspace Live preferences: no chat or key, guidance and local preference persistence', {
  skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let display, win;
  t.after(async () => { try { await win?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
  fs.writeFileSync(path.join(agent, 'config.yml'), fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8') + '\nsetupVersion: 3\n');
  display = await privateDisplay(fixture.root, fixture.env);
  const env = pinnedCliEnvironment(fixture.root, omp, fixture.env);
  win = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
    { ...display, cwd: fixture.project('live-prefs') });
  const read = js => win.evaluate(js);
  await until(() => read('cliReady && !busy && !setupPurpose'), 35000);
  await read('(async()=>{if(connected) await disconnectChat();})()');
  await read('document.querySelector("#profile-trigger").click();document.querySelector("#profile-settings-btn").click()');
  const section = 'document.querySelector(".omp-settings-full [data-section=live-assistant]")';
  await until(() => read('!!' + section), 15000);
  await read(section + '.click()');
  const card = 'document.querySelector("[data-testid=live-preferences]")';
  await until(() => read(card + '.offsetHeight > 0 && !document.querySelector("#live-preferred-service").disabled'), 15000);
  assert.equal(await read('document.querySelector("#live-preferred-service").value'), 'omp');
  assert.equal(await read('document.querySelector("#live-preferred-service option[value=gemini]").disabled'), true);
  assert.match(await read('document.querySelector("#live-gemini-key-status").textContent'), /no key/i);
  await read(card + '.querySelector("summary").click()');
  const help = await read(card + '.innerText');
  for (const term of ['aistudio.google.com/apikey', 'OMP_DESKTOP_GEMINI_API_KEY', 'Bash', 'separate confirmation', 'billing']) assert.ok(help.includes(term));
  assert.equal(await read(card + '.querySelectorAll("input:not([type=checkbox])").length'), 0);
  const shortcut = 'document.querySelector("#live-shortcut")';
  await read(shortcut + '.value="off";' + shortcut + '.dispatchEvent(new Event("change", {bubbles:true}))');
  await until(() => read('!'+shortcut+'.disabled && '+shortcut+'.value==="off"'), 10000);
  assert.equal((await read('window.ompDesktop.readLivePreferences()')).shortcut, 'off');
  const invalid = await read('window.ompDesktop.setLivePreference("apiKey","synthetic-only")');
  assert.notEqual(invalid.status, 'ready');
  assert.equal((await read('window.ompDesktop.setLivePreference("preferredVoiceService","gemini")')).status, 'unavailable');
  assert.equal(await read('!connected && !liveAssistantSummary.open'), true);

  // Launch again with the same private profile. A synthetic marker lets us check
  // configured vs connected without sending a request to Google or opening media.
  await win.close(); win = null;
  const marker = 'not-an-api-key-fixture';
  win = await fixtureWindow({ ...env, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
    OMP_DESKTOP_GEMINI_API_KEY: marker }, { ...display, cwd: fixture.project('live-prefs') });
  await until(() => read('cliReady && !busy && !setupPurpose'), 35000);
  await read('openSettings("live-assistant")');
  await until(() => read('!document.querySelector("#live-preferred-service")?.disabled && !!document.querySelector("#live-preferred-service option[value=gemini]:not(:disabled)")'), 15000);
  assert.equal(await read(shortcut + '.value'), 'off', 'a fresh launch must restore the shortcut');
  assert.match(await read('document.querySelector("#live-gemini-key-status").textContent'), /not verified/);
  const service = 'document.querySelector("#live-preferred-service")';
  await read(service + '.value="gemini";' + service + '.dispatchEvent(new Event("change", {bubbles:true}))');
  await until(() => read('!'+service+'.disabled && '+service+'.value==="gemini"'), 10000);
  const saved = await read('window.ompDesktop.readLivePreferences()');
  assert.equal(saved.preferredVoiceService, 'gemini');
  assert.equal(saved.geminiAvailable, true);
  assert.ok(!JSON.stringify(saved).includes(marker));
  assert.ok(!(await read(card + '.innerText')).includes(marker));
  assert.equal(await read('liveAssistantSummary.open'), false);

  // Mounting settings on General must not eagerly read Browser skill status/catalog;
  // navigating to Browser calls each once.
  const browserCalls = await read(`(async () => {
    const base = makeSettingsApi();
    const counts = { status: 0, prefs: 0 };
    const wrapped = {
      ...base,
      browserSkillStatus: (...a) => { counts.status++; return base.browserSkillStatus(...a); },
      getBrowserPrefs: (...a) => { counts.prefs++; return base.getBrowserPrefs(...a); },
    };
    const host = document.createElement('div');
    host.hidden = true;
    document.body.append(host);
    try {
      const page = window.createSettingsPage({ api: wrapped, container: host, initialSection: 'general', mode: 'full' });
      await new Promise(r => setTimeout(r, 150));
      const onGeneral = { ...counts };
      host.querySelector('[data-section="browser"]').click();
      await new Promise(r => setTimeout(r, 150));
      const onBrowser = { ...counts };
      page?.dispose?.();
      return { onGeneral, onBrowser };
    } finally {
      host.remove();
    }
  })()`);
  assert.deepEqual(browserCalls.onGeneral, { status: 0, prefs: 0 });
  assert.deepEqual(browserCalls.onBrowser, { status: 1, prefs: 1 });
});
