'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const MODEL = 'omp-codex-dictation/codex-dictation';

function syntheticToken() {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-ui-fixture', chatgpt_plan_type: 'plus' },
  })).toString('base64url');
  return `${header}.${payload}.synthetic`;
}

test('Settings exposes the experimental Codex Desktop dictation provider and persists its OMP role',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let display, window;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
    const config = path.join(agent, 'config.yml');
    const baseConfig = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
    fs.writeFileSync(config, `${baseConfig.replace('modelRoles:', 'modelRoles:\n  dictation: local/whisper-small')}setupVersion: 3\nstt:\n  enabled: true\n`);
    fs.mkdirSync(path.join(fixture.env.HOME, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fixture.env.HOME, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: syntheticToken(), refresh_token: 'fixture-only', account_id: 'acct-ui-fixture' },
    }));
    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('codex-dictation-ui'),
        binary: process.env.OMP_DESKTOP_TEST_BINARY });
    const read = source => window.evaluate(source);
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await read('openSettings("all")');
    await until(() => read(`!!document.querySelector('.omp-settings-full [data-section="dictation"]')`), 10000);
    await read(`document.querySelector('.omp-settings-full [data-section="dictation"]').click()`);
    await until(() => read(`!!document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]')`), 20000);
    const detail = await read(`JSON.stringify({
      cardHidden: document.querySelector('[data-testid="dictation-card"]').hidden,
      status: [...document.querySelectorAll('[data-testid="dictation-card"] p')].map(p => p.textContent).join(' '),
      codexDisabled: document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]').disabled,
      codexLabel: document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]').textContent,
    })`);
    const parsed = JSON.parse(detail);
    assert.equal(parsed.cardHidden, false);
    assert.equal(parsed.codexDisabled, false, detail);
    assert.match(parsed.codexLabel, /Codex Desktop · connected \(experimental\)/);
    assert.match(parsed.status, /Codex Desktop dictation: connected \(experimental\)/);
    await read(`(() => { const s = document.querySelector('[data-testid="dictation-card"] select'); s.value = '${MODEL}'; s.dispatchEvent(new Event('change', { bubbles: true })); document.querySelector('[data-testid="dictation-card"] button').click(); })()`);
    await until(() => /modelRoles:[\s\S]*dictation:\s*['"]?omp-codex-dictation\/codex-dictation['"]?/.test(fs.readFileSync(config, 'utf8')), 15000);
    await until(() => read(`document.querySelector('[data-testid="dictation-card"] select').selectedOptions[0]?.value === '${MODEL}' && !document.querySelector('[data-testid="dictation-card"] select').disabled && [...document.querySelectorAll('[data-testid="dictation-card"] p')].some(p => p.textContent.includes('Saved to OMP'))`), 15000);
    assert.equal(await read(`document.querySelector('[data-testid="dictation-card"] select').disabled`), false);

    // A cold/read-only Settings view must not mislabel a found sign-in as a Codex failure.
    await read('closeFullSettings()');
    await read('(async () => { if (connected) await disconnectChat(); })()');
    await until(() => read('!connected && !selected'), 15000);
    await read('openSettings("all")');
    await until(() => read(`!!document.querySelector('.omp-settings-full [data-section="dictation"]')`), 10000);
    await read(`document.querySelector('.omp-settings-full [data-section="dictation"]').click()`);
    await until(() => read(`!!document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]') && [...document.querySelectorAll('[data-testid="dictation-card"] p')].some(p => p.textContent.includes('open a configured-tools chat'))`), 20000);
    const cold = JSON.parse(await read(`JSON.stringify({
      status: [...document.querySelectorAll('[data-testid="dictation-card"] p')].map(p => p.textContent).join(' '),
      label: document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]').textContent,
      disabled: document.querySelector('[data-testid="dictation-card"] option[value="${MODEL}"]').disabled,
    })`));
    assert.equal(cold.disabled, true);
    assert.match(cold.status, /Codex Desktop dictation: sign-in found; open a configured-tools chat/);
    assert.match(cold.label, /Codex Desktop · open a configured-tools chat/);
    assert.doesNotMatch(cold.status, /Reconnect this chat/);
});
