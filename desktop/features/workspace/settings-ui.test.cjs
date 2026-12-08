'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const { visibleSettingIds } = require('../settings/settings-coverage.cjs');
const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('model gear shows real OMP role choices and pages the registered settings inventory',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let display, window;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
    const config = path.join(agent, 'config.yml');
    const sentinel = 'FIXTURE-SECRET-NOT-FOR-DOM';
    fs.writeFileSync(config, `${fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8')}setupVersion: 3\nlive:\n  apiKey: ${sentinel}\n`);
    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('settings-ui') });
    const read = source => window.evaluate(source);
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await read(`window.__originalCreateSettingsPage = window.createSettingsPage;
      window.createSettingsPage = options => {
        const knownRoles = options.api.knownRoles, listSettings = options.api.listSettings, applySetting = options.api.applySetting;
        return window.__originalCreateSettingsPage({...options, api: {...options.api,
          knownRoles: async request => { await new Promise(resolve => setTimeout(resolve, 1500)); return knownRoles(request); },
          listSettings: async request => { const result = await listSettings(request); const item = result.items?.find(candidate => candidate.id === 'advisor.enabled'); if (item) window.__latestAdvisorToken = item.token; return result; },
          applySetting: async request => { window.__appliedAdvisorToken = request.token; const result = await applySetting(request); window.__lastSettingApply = result; return result; }}});
      };`);
    await read('document.querySelector("#model-settings-gear").click()');
    await until(() => read('document.querySelector("#omp-settings-dialog").open && document.querySelectorAll(".omp-settings-content fieldset[aria-busy=true]").length > 0'), 15000);
    assert.equal(await read(`(() => {
      const rows = [...document.querySelectorAll('.omp-settings-content fieldset[aria-busy=true]')];
      return document.querySelector('.omp-settings-page [role=status]').textContent === 'Loading settings…' &&
        rows.every(row => [...row.querySelectorAll('input, select, textarea, button')].every(control => control.disabled));
    })()`), true);
    try { await until(() => read('document.querySelector("#omp-settings-dialog").open && !!document.querySelector(".omp-settings-roles select[aria-label^=plan]") && !!document.querySelector(".omp-settings-roles select[aria-label^=vision]")'), 15000); }
    catch {
      const view = await read(`JSON.stringify({
        open: document.querySelector('#omp-settings-dialog').open,
        status: document.querySelector('.omp-settings-page [role=status]')?.textContent,
        roles: document.querySelector('.omp-settings-roles')?.textContent.slice(0, 500),
        content: document.querySelector('.omp-settings-content')?.textContent.slice(0, 200),
      })`);
      const api = await read(`(async () => {
        const profile = { mode: 'default' };
        const roles = await window.ompDesktop.getKnownRoleIds({ profile, scope: 'global' });
        const choice = await window.ompDesktop.roleChoices({ profile, scope: 'global', role: 'plan' });
        return JSON.stringify({ roles, choice: { status: choice?.status, role: choice?.role,
          count: choice?.choices?.length, message: choice?.message } });
      })()`).catch(error => error.message);
      throw new Error(`Settings model roles unavailable: ${view}; api: ${api}`);
    }
    assert.equal(await read('document.querySelector(".omp-settings-roles select[aria-label^=plan]") !== null'), true);
    assert.equal(await read('document.querySelector(".omp-settings-roles select[aria-label^=vision]") !== null'), true);
    await read(`window.__planRoleSelect = document.querySelector('.omp-settings-roles select[aria-label="plan model"]');
      window.__planCandidates = [...window.__planRoleSelect.options].map(option => option.value);`);
    assert.equal(await read('window.__planCandidates.some(value => !value.startsWith("@"))'), true);
    await read(`document.querySelector('.omp-settings-roles select[aria-label="plan model"]').value='@vision';
      [...document.querySelectorAll('.omp-settings-roles fieldset')].find(node => node.querySelector('select[aria-label="plan model"]')).querySelector('button').click();`);
    await until(() => /modelRoles:[\s\S]*plan:.*vision/.test(fs.readFileSync(config, 'utf8')), 15000);
    await until(() => read('document.querySelector(".omp-settings-roles [role=status]").textContent.includes("Eligible choices and effective values come from OMP")'), 15000);
    await read(`document.querySelector('.omp-settings-page input[type=search]').value='advisor.enabled';
      document.querySelector('.omp-settings-page input[type=search]').dispatchEvent(new Event('input', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), 15000);
    assert.equal(await read(`window.__planRoleSelect === document.querySelector('.omp-settings-roles select[aria-label="plan model"]')`), true);
    assert.equal(await read(`window.__planRoleSelect.value === '@vision'`), true);
    await read(`document.querySelector('.omp-settings-page input[type=search]').value='';
      document.querySelector('.omp-settings-page input[type=search]').dispatchEvent(new Event('input', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent !== "Loading settings…"'), 15000);
    await read(`document.querySelector('.omp-settings-page nav [data-section="all"]').click()`);
    const total = visibleSettingIds('all').length;
    await until(() => read(`document.querySelector('.omp-settings-page [role=status]').textContent === '100 of ${total} settings'`), 15000);
    assert.equal(await read('document.querySelectorAll(".omp-settings-content fieldset").length'), 100);
    for (let shown = 200; shown <= total + 100; shown += 100) {
      const expected = Math.min(shown, total);
      if (expected <= 100) break;
      await read('document.querySelector(".omp-settings-page > button:last-child").click()');
      await until(() => read(`document.querySelector('.omp-settings-page [role=status]').textContent === '${expected} of ${total} settings'`), 10000);
      assert.equal(await read('document.querySelectorAll(".omp-settings-content fieldset").length'), expected);
      if (expected === total) break;
    }
    await read(`document.querySelector('.omp-settings-page input[type=search]').value='advisor.enabled';
      document.querySelector('.omp-settings-page input[type=search]').dispatchEvent(new Event('input', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-content legend")?.textContent.toLowerCase().includes("advisor")'), 15000);
    assert.equal(await read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), true);
    await read(`window.__advisorCheckbox = document.querySelector('.omp-settings-content input[type=checkbox]');
      document.querySelector('.omp-settings-page input[type=search]').dispatchEvent(new Event('input', {bubbles:true}));
      window.__advisorControlsRetained = document.querySelector('.omp-settings-content input[type=checkbox]') === window.__advisorCheckbox;`);
    assert.equal(await read('window.__advisorControlsRetained'), true);
    await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), 15000);
    assert.equal(await read('window.__advisorCheckbox === document.querySelector(".omp-settings-content input[type=checkbox]")'), true);
    assert.equal(await read('document.querySelector(".omp-settings-content fieldset").dataset.token === window.__latestAdvisorToken'), true);
    assert.notEqual(await read('document.querySelector(".omp-settings-content fieldset input[type=checkbox]")'), null);
    assert.equal(await read('document.querySelector(".omp-settings-content fieldset button").disabled'), false);
    const rendered = await read('document.querySelector(".omp-settings-content fieldset").textContent');
    assert.match(rendered, /advisor/i);
    assert.doesNotMatch(rendered, /api[_ -]?key|secret value/i);
    const initialAdvisorValue = await read('document.querySelector(".omp-settings-content fieldset input[type=checkbox]").checked');
    for (const enabled of [!initialAdvisorValue, initialAdvisorValue]) {
      await read(`window.__advisorField = document.querySelector('.omp-settings-content fieldset');
        window.__tokenAtClick = window.__advisorField.dataset.token;
        window.__advisorField.querySelector('input[type=checkbox]').checked = ${enabled};
        window.__advisorField.querySelector('button').click();`);
      await display.button(window.pid, 'Change OMP settings', 'Apply setting');
      await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), 15000);
      assert.equal(await read('window.__lastSettingApply?.status'), 'saved',
        await read('JSON.stringify({applied:window.__appliedAdvisorToken,latest:window.__latestAdvisorToken,node:document.querySelector(".omp-settings-content fieldset")?.dataset.token})'));
      assert.equal(await read('window.__appliedAdvisorToken === window.__tokenAtClick'), true);
      const cliValue = execFileSync(omp, ['--profile', 'default', 'config', 'get', 'advisor.enabled'], {
        cwd: fixture.project('settings-ui'), env: pinnedCliEnvironment(fixture.root, omp, fixture.env), encoding: 'utf8', timeout: 15000,
      }).trim();
      assert.equal(cliValue, String(enabled));
    }
    await read(`document.querySelector('.omp-settings-page select[aria-label="Settings scope"]').value='project';
      document.querySelector('.omp-settings-page select[aria-label="Settings scope"]').dispatchEvent(new Event('change', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), 15000);
    assert.equal(await read('document.querySelector(".omp-settings-content fieldset button").disabled'), true);
    await read(`document.querySelector('.omp-settings-page select[aria-label="Settings scope"]').value='global';
      document.querySelector('.omp-settings-page select[aria-label="Settings scope"]').dispatchEvent(new Event('change', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-page [role=status]").textContent.startsWith("1 of ")'), 15000);
    assert.equal(await read('document.querySelector(".omp-settings-content fieldset button").disabled'), false);
    await read(`document.querySelector('.omp-settings-page input[type=search]').value='live.apiKey';
      document.querySelector('.omp-settings-page input[type=search]').dispatchEvent(new Event('input', {bubbles:true}));`);
    await until(() => read('document.querySelector(".omp-settings-content button")?.textContent === "Open isolated editor"'), 10000);
    assert.equal(await read(`document.body.textContent.includes('${sentinel}')`), false);
    await read('document.querySelector(".omp-settings-content button").click()');
    const secretTarget = await until(async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
      .find(item => item.url.endsWith('/desktop/features/settings/secret.html')), 10000);
    const secretPage = await connect(secretTarget.webSocketDebuggerUrl);
    try {
      const state = await until(async () => {
        const { result, exceptionDetails } = await secretPage.send('Runtime.evaluate', {
          expression: 'document.querySelector("#setting-state")?.textContent', returnByValue: true,
        });
        return !exceptionDetails && typeof result.value === 'string' && /configured/i.test(result.value) ? result.value : null;
      }, 10000);
      assert.match(state, /configured/i);
      const { result: body } = await secretPage.send('Runtime.evaluate', { expression: 'document.body.innerText', returnByValue: true });
      assert.doesNotMatch(body.value, new RegExp(sentinel));
      await secretPage.send('Runtime.evaluate', { expression: 'document.querySelector("#cancel").click()' });
      await until(async () => !(await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
        .some(item => item.url.endsWith('/desktop/features/settings/secret.html')), 10000);
    } finally { secretPage.close(); }
    assert.match(fs.readFileSync(config, 'utf8'), new RegExp(sentinel));
    await read('document.querySelector("#omp-settings-dialog").close()');
    await read('document.querySelector("#model-settings-gear").click()');
    await until(() => read(`document.querySelector("#omp-settings-dialog").open &&
      document.querySelector('.omp-settings-roles select[aria-label="plan model"]')?.value === '@vision' &&
      document.querySelector('.omp-settings-roles [role=status]').textContent !== 'Loading OMP model roles…'`), 15000);
    assert.equal(await read(`window.__planRoleSelect === document.querySelector('.omp-settings-roles select[aria-label="plan model"]')`), true);
    assert.equal(await read('window.__planCandidates.some(value => !value.startsWith("@"))'), true);
  });
