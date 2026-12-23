'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { createComputerUseFixture } = require('../../test/helpers/computer-use-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { readComputerUsePreferences } = require('./preferences.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const helperSource = process.env.OMP_COMPUTER_USE_LINUX_BIN;
const options = {
  skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp || !helperSource,
  timeout: 180000,
};
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('real Electron Desktop: Settings check/enable confirmation, native consent deny/allow, Stop, narrow layout, control effect and disable', options, async t => {
  let resume, computer, ui, evaluate, cdp;
  t.after(async () => {
    try { await ui?.close(); } catch {}
    try { await computer?.close(); } catch {}
    try { await resume?.close(); } catch {}
  });

  resume = await createResumeFixture(omp);
  computer = await createComputerUseFixture({ wm: 'auto' });
  const cwd = resume.project('cu-desktop-work');
  const anchorCwd = resume.project('cu-desktop-anchor');
  fs.appendFileSync(path.join(resume.agent, 'config.yml'), '\nsetupVersion: 3\ntools:\n  approvalMode: yolo\n');
  const work = await resume.seedChat(cwd, { title: 'Computer use desktop work', text: 'Computer use desktop work anchor' });
  await resume.seedChat(anchorCwd, { title: 'Computer use desktop anchor', text: 'Computer use desktop anchor' });
  const wrapper = computer.sandboxHelper(fs.realpathSync(helperSource));
  const binDir = path.join(resume.env.HOME, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const ompLink = path.join(binDir, 'omp');
  if (!fs.existsSync(ompLink)) fs.symlinkSync(omp, ompLink);

  // Link the CLI plugin in the selected profile too: Desktop's managed marker
  // must keep it inert while desktop.mjs remains the single registration.
  const pluginDir = path.resolve(__dirname, 'plugin');
  const linked = spawnSync(omp, ['plugin', 'link', pluginDir], {
    env: { ...resume.env, OMP_PROFILE: 'qa' }, cwd: resume.root, encoding: 'utf8', timeout: 30000,
  });
  assert.equal(linked.status, 0, linked.stderr || linked.stdout);
  assert.match(linked.stdout, /Linked computer-use-linux/);

  const launchEnv = {
    ...resume.env,
    PATH: `${binDir}:${path.dirname(omp)}:${resume.env.PATH}`,
    OMP_PROFILE: 'qa',
    DISPLAY: computer.env.DISPLAY,
    XAUTHORITY: computer.env.XAUTHORITY,
    DBUS_SESSION_BUS_ADDRESS: computer.env.DBUS_SESSION_BUS_ADDRESS,
    AT_SPI_BUS_ADDRESS: computer.env.AT_SPI_BUS_ADDRESS,
    GSETTINGS_BACKEND: computer.env.GSETTINGS_BACKEND,
    OMP_COMPUTER_USE_LINUX_BIN: wrapper,
  };
  ui = await fixtureWindow(launchEnv, {
    DISPLAY: computer.env.DISPLAY, XAUTHORITY: computer.env.XAUTHORITY, cwd,
    binary: process.env.OMP_DESKTOP_TEST_BINARY,
  });
  evaluate = ui.evaluate;
  cdp = ui.cdp;
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`), 15000);
  const click = async selector => { await ready(selector); await evaluate(`${node(selector)}.click()`); };
  const readText = selector => evaluate(`${node(selector)}?.textContent || ''`);
  const assistantTexts = () => evaluate(`Array.from(document.querySelectorAll('#turns > li[data-role="assistant"] .message-body'), el => el.textContent)`);
  const settled = () => until(() => evaluate('!turnBusy && !admitting && (!dailyWire || queueReady)'), 20000);
  const native = (title, accept) => computer.button(ui.pid, title, accept ? 'Allow' : 'Cancel');

  async function sendPrompt(value) {
    await ready('#prompt-text');
    await evaluate(`${node('#prompt-text')}.value = ${q(value)}; ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await click('#send-prompt');
  }

  async function turn(prompt, dialogs, marker) {
    const priorAssistants = (await assistantTexts()).length;
    await sendPrompt(prompt);
    for (const dialog of dialogs) await native(dialog.title, dialog.accept);
    await until(async () => (await assistantTexts()).length > priorAssistants, 30000).catch(async error => {
      throw new Error(`${prompt}: no assistant reply; status=${await evaluate(`['#connection-status','#identity-status','#turn-status','#computer-use-live'].map(id=>document.getElementById(id)?.textContent).join(' / ')`)}`);
    });
    await until(async () => (await assistantTexts()).at(-1)?.includes(marker), 30000).catch(async error => {
      throw new Error(`${prompt}: expected ${marker}; last=${(await assistantTexts()).at(-1)}\n${error.message}`);
    });
    await settled();
    await ready('#prompt-text');
  }

  await until(() => evaluate(`${node('#status')}.textContent.includes('OMP is available')`), 20000);
  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && ${node('#settings-computer-use-toggle')} && !${node('#settings-computer-use-toggle')}.disabled`), 15000);

  // Opening Settings shows cached status only: no automatic doctor probe or readiness result.
  const helperBefore = await readText('#settings-computer-use-helper');
  assert.match(helperBefore, /OMP_COMPUTER_USE_LINUX_BIN override/);
  assert.match(helperBefore, /version not checked/);
  for (const key of ['accessibility', 'windowTargeting', 'screenshot', 'input']) {
    assert.equal(await evaluate(`document.querySelector('[data-readiness="${key}"] dd').dataset.state`), 'unknown');
  }

  await click('#settings-computer-use-check');
  await until(async () => (await readText('#settings-computer-use-status')).includes('Helper handshake succeeded'), 20000);
  const helperAfter = await readText('#settings-computer-use-helper');
  assert.doesNotMatch(helperAfter, /version not checked/);
  assert.match(helperAfter, /version \d+\.\d+\.\d+/);
  assert.equal(await evaluate(`document.querySelector('[data-readiness="accessibility"] dd').dataset.state`), 'ready');
  assert.equal(await evaluate(`document.querySelector('[data-readiness="input"] dd').dataset.state`), 'ready');
  assert.ok(['ready', 'unknown'].includes(await evaluate(`document.querySelector('[data-readiness="screenshot"] dd').dataset.state`)));

  // Enabling requires a native confirmation; Cancel leaves it off.
  await click('#settings-computer-use-toggle');
  await computer.button(ui.pid, 'Enable Linux computer use?', 'Cancel');
  await until(() => evaluate(`${node('#settings-computer-use-toggle')}.checked === false && ${node('#settings-computer-use-status')}.textContent.includes('canceled')`), 15000);

  await click('#settings-computer-use-toggle');
  await computer.button(ui.pid, 'Enable Linux computer use?', 'Enable Computer Use');
  await until(() => evaluate(`${node('#settings-computer-use-toggle')}.checked === true && /Computer Use is enabled|Enabled/.test(${node('#settings-computer-use-status')}.textContent)`), 20000).catch(async error => {
    throw new Error(`enable did not reach ready: ${await evaluate(`JSON.stringify({ checked: document.getElementById('settings-computer-use-toggle').checked, status: document.getElementById('settings-computer-use-status').textContent })`)}`);
  });
  // The app already holds a writer for the most recent saved chat; enabling does not reconnect it.
  assert.match(await readText('#settings-computer-use-status'), /Reconnect chat/);
  await evaluate('closeFullSettings()');

  // Connect the seeded chat after enabling, so its new writer is instrumented.
  await click('#refresh-sessions');
  const group = `#sessions [data-session-group=${q(cwd)}]`;
  await ready(group);
  if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) await click(group);
  await click(`#sessions [data-session-id=${q(work.id)}]`);
  await until(() => evaluate(`${node('#chat-project')}.textContent === ${q(cwd)} && ${node('#turns')}.textContent.includes('Computer use desktop work anchor')`), 15000);
  await ready('#prompt-text');
  assert.equal(await evaluate(`${node('#chat-mode')}.value`), 'tools');

  const userDataDir = path.join(launchEnv.HOME, 'electron');
  assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'session' });

  // 1. Deny the combined Desktop-session permission: nothing captured or changed.
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: false }], 'Fixture Alpha window not observed.');
  assert.equal(computer.changes().some(item => item.event !== 'ready'), false);

  // 2. Allow the combined permission on first use: real accessibility marker reaches the model.
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: true }], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');
  assert.equal(computer.changes().some(item => item.event !== 'ready'), false);

  // 3. Hold the final model reply so the active observation chip is inspectable; verify narrow layout, screenshot and native keyboard Stop.
  const held = resume.server.holdNextReply(obs => obs.toolMessages >= 2);
  const priorAssistants = (await assistantTexts()).length;
  await sendPrompt('fixture computer observe');
  await held.entered;
  await until(() => evaluate(`!${node('#computer-use-chip')}.hidden && ${node('#computer-use-state-label')}.textContent === 'Observing'`), 15000);
  assert.equal(await evaluate(`${node('#computer-use-stop')}.getAttribute('aria-label')`), 'Stop computer use');
  assert.equal(await evaluate(`${node('#computer-use-live')}.textContent`), 'Observing screen');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 540, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(250);
  const narrow = await evaluate(`(() => {
    const chip = document.getElementById('computer-use-chip');
    const stop = document.getElementById('computer-use-stop');
    const composer = document.querySelector('.composer-surface');
    const r = chip.getBoundingClientRect(), s = stop.getBoundingClientRect(), c = composer.getBoundingClientRect();
    return {
      hidden: chip.hidden, label: document.getElementById('computer-use-state-label').textContent,
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      inside: s.left >= c.left - 1 && s.right <= Math.max(c.right, window.innerWidth) + 1 && r.width <= window.innerWidth,
      stopText: stop.textContent,
      bodyLeak: /OPENAI_API_KEY|codex-computer-use-linux|sandboxed-helper|omp-desktop-computer-use/.test((document.getElementById('turns')?.textContent || '') + ' ' + (document.querySelector('.composer-surface')?.textContent || ''))
    };
  })()`);
  assert.deepEqual({ hidden: narrow.hidden, label: narrow.label, overflow: narrow.overflow, inside: narrow.inside, bodyLeak: narrow.bodyLeak },
    { hidden: false, label: 'Observing', overflow: false, inside: true, bodyLeak: false });
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  assert.ok(typeof shot.data === 'string' && shot.data.length > 2000, 'narrow layout screenshot captured');
  await cdp.send('Emulation.clearDeviceMetricsOverride');

  await cdp.send('Page.bringToFront');
  await evaluate(`window.focus(); ${node('#computer-use-stop')}.focus();`);
  assert.equal(await evaluate('document.activeElement?.id'), 'computer-use-stop');
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', unmodifiedText: '\r', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  await until(() => evaluate(`${node('#computer-use-chip')}.hidden && ${node('#computer-use-live')}.textContent === 'Computer use stopped'`), 15000);
  held.release();
  await until(async () => (await assistantTexts()).length > priorAssistants && (await assistantTexts()).at(-1)?.includes('COMPUTER-OBSERVE:'), 30000);
  await settled();

  // 4. Fresh turn after Stop asks for the combined permission again.
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: true }], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');

  // 5. Combined session grant covers control without another native dialog: only Alpha changes.
  await turn('fixture computer set value', [], 'COMPUTER-TOOL-DONE');
  assert.deepEqual(computer.changes().filter(item => item.event === 'changed'), [
    { event: 'changed', widget: 'Alpha entry', value: 'OMP-CU-42' },
  ]);

  // 5b. Switch Permission to Always allow, verify dialog/persistence/skip-prompt, then switch back to session.
  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && ${node('#settings-computer-use-permission')} && !${node('#settings-computer-use-permission')}.disabled`), 15000);
  assert.equal(await evaluate(`${node('#settings-computer-use-permission')}.value`), 'session');
  await evaluate(`(() => { const s = ${node('#settings-computer-use-permission')}; s.value = 'always'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await computer.button(ui.pid, 'Always allow Computer Use?', 'Always allow');
  await until(() => evaluate(`${node('#settings-computer-use-permission')}.value === 'always' && ${node('#settings-computer-use-status')}.textContent.includes('Always allowed')`), 15000);
  assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'always' });
  await evaluate('closeFullSettings()');
  await turn('fixture computer observe', [], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');

  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && ${node('#settings-computer-use-permission')}.value === 'always' && !${node('#settings-computer-use-permission')}.disabled`), 15000);
  await evaluate(`(() => { const s = ${node('#settings-computer-use-permission')}; s.value = 'session'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(() => evaluate(`${node('#settings-computer-use-permission')}.value === 'session' && !${node('#settings-computer-use-permission')}.disabled`), 15000);
  assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'session' });
  await evaluate('closeFullSettings()');
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: true }], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');

  // 6. Disable revokes the existing writer immediately; a call then refuses without any consent dialog.
  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && ${node('#settings-computer-use-toggle')}.checked && !${node('#settings-computer-use-toggle')}.disabled`), 15000);
  await click('#settings-computer-use-toggle');
  await until(() => evaluate(`${node('#settings-computer-use-toggle')}.checked === false && ${node('#settings-computer-use-status')}.textContent.includes('Disabled')`), 15000);
  await evaluate('closeFullSettings()');
  await turn('fixture computer observe', [], 'Fixture Alpha window not observed.');
  assert.match((await assistantTexts()).at(-1), /disabled|Start a new connection/i);
  assert.equal(computer.changes().some(item => item.event === 'changed' && item.widget === 'Beta entry'), false);

  assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: false, permission: 'session' });

  // 7. Re-enable for new writers: existing uninstrumented chat is told to start a new connection.
  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && !${node('#settings-computer-use-toggle')}.checked && !${node('#settings-computer-use-toggle')}.disabled`), 15000);
  await click('#settings-computer-use-toggle');
  await computer.button(ui.pid, 'Enable Linux computer use?', 'Enable Computer Use');
  await until(async () => (await readText('#settings-computer-use-status')).includes('Reconnect chat'), 20000);
  assert.equal(await evaluate(`${node('#settings-computer-use-toggle')}.checked`), true);
  assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'session' });

  await evaluate('closeFullSettings()');
  await click('#chat-info-trigger');
  await click('#reconnect-chat');
  await until(() => evaluate(`!busy && connected && document.getElementById('connection-session').textContent === ${q(work.id)}`));
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: true }], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');

  // 8. Relaunch Desktop with the same profile: enable stays on, but the combined permission is asked once again for the new launch.
  await evaluate('closeFullSettings()');
  await ui.close();
  ui = undefined;
  await sleep(1200);
  ui = await fixtureWindow(launchEnv, {
    DISPLAY: computer.env.DISPLAY, XAUTHORITY: computer.env.XAUTHORITY, cwd,
    binary: process.env.OMP_DESKTOP_TEST_BINARY,
  });
  evaluate = ui.evaluate;
  cdp = ui.cdp;
  await until(() => evaluate(`${node('#status')}.textContent.includes('OMP is available')`), 20000);
  await evaluate('openSettings("computer-use")');
  await until(() => evaluate(`!${node('.omp-settings-computer-use-card')}?.hidden && ${node('#settings-computer-use-toggle')}?.checked && !${node('#settings-computer-use-toggle')}.disabled`), 15000);
  assert.equal(await evaluate(`${node('#settings-computer-use-toggle')}.checked`), true);
  assert.match(await readText('#settings-computer-use-status'), /Enabled|Computer Use is enabled|Start a new connection/);
  await evaluate('closeFullSettings()');
  await click('#refresh-sessions');
  await ready(group);
  if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) await click(group);
  await click(`#sessions [data-session-id=${q(work.id)}]`);
  await until(() => evaluate(`${node('#chat-project')}.textContent === ${q(cwd)} && ${node('#turns')}.textContent.includes('Computer use desktop work anchor')`), 15000);
  await ready('#prompt-text');
  await turn('fixture computer observe', [{ title: 'Allow Linux Computer Use for this Desktop session?', accept: true }], 'COMPUTER-OBSERVE:OMP Fixture Alpha:markers-present');
});
