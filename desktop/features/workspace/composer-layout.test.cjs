const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('composer stays aligned with chat messages when Workspace toggles and picker rows accept pointer input above the composer', {
  skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 60000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: path.dirname(fixture.project('composer')) });
  const read = ui.evaluate;
  const frame = () => read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const resize = async (width, height) => {
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await frame();
  };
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
    const picker = await rect('#mode-suggestions'), surface = await rect('.composer-surface');
    assert.ok(picker.top >= 0 && picker.bottom <= surface.top, 'command list clears the composer');
    assert.ok((await rect('.command-menu-hint')).bottom <= picker.bottom, 'keyboard help is visible without scrolling');
    assert.equal(await read('document.querySelector("#mode-suggestions [data-mode=plan]").dataset.description'), 'Enter or exit planning mode');
    assert.equal(await read('document.querySelector("#mode-suggestions .command-menu-hint").textContent'), '↑↓ Navigate · Enter Run · Esc Dismiss');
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
    assert.equal(await read('document.querySelector("#add-menu [data-mode=plan]").dataset.description'), 'Plan before acting');
    assert.deepEqual(await read(`Array.from(document.querySelectorAll('#add-menu button'), b =>
      [b.dataset.mode, b.querySelector('use')?.getAttribute('href')])`), [
      ['plan', '#i-plan'], ['vibe', '#i-layers'], ['autoresearch', '#i-autoresearch'],
      ['goal', '#i-goal'], ['guided-goal', '#i-compass'],
    ]);
    await click('#composer-plus');
    assert.equal(await read('document.querySelector("#add-menu").hidden'), true);
  };
  const alignment = () => read(`(() => {
    const li = Array.from(document.querySelectorAll('#turns > li[data-role="assistant"]')).at(-1).getBoundingClientRect();
    const c = document.querySelector('.composer-surface').getBoundingClientRect();
    const hr = document.querySelector('.conversation-heading').getBoundingClientRect();
    return { messageLeft: li.left, messageRight: li.right, composerLeft: c.left, composerRight: c.right,
      messageCenter: (li.left + li.right) / 2, composerCenter: (c.left + c.right) / 2, windowCenter: innerWidth / 2,
      headerLeft: hr.left, headerRight: hr.right, composerWidth: c.width };
  })()`);
  const assertAligned = async (width, state) => {
    const a = await alignment();
    assert.ok(Math.abs(a.messageLeft - a.composerLeft) < 1 && Math.abs(a.messageRight - a.composerRight) < 1,
      `composer aligns with chat messages at ${width}px (${state}): ${JSON.stringify(a)}`);
    assert.ok(Math.abs(a.headerLeft - a.messageLeft) < 1 && Math.abs(a.headerRight - a.messageRight) < 1,
      `chat header aligns with messages at ${width}px (${state}): ${JSON.stringify(a)}`);
    for (const key of ['messageCenter', 'composerCenter']) {
      assert.ok(Math.abs(a[key] - a.windowCenter) < 1,
        `chat ${key} matches the window center at ${width}px (${state}): ${JSON.stringify(a)}`);
    }
  };
  await until(() => read('connected && !cannotSwitch()'));
  for (const [width, height] of [[480,350],[360,480]]) {
    await resize(width, height);
    const welcome = await rect('.welcome'), settings = await rect('#open-workspace-settings');
    assert.ok(settings.height && settings.bottom <= welcome.bottom, 'welcome actions fit above the composer');
    assert.ok((await rect('#welcome-title')).top >= welcome.top);
  }
  await resize(1024, 680);
  assert.ok(await read('(() => { const name = document.querySelector("#chat-folder-name"); return name.clientWidth > 0 && name.scrollWidth <= name.clientWidth; })()'),
    'a short project name is not truncated beside the New chat title');
  await input('Say fixture greeting'); await click('#send-prompt');
  await until(() => read('!turnBusy && document.querySelector("#turns").textContent.includes("Hello from OMP.")'));
  await until(() => read('document.querySelector("[data-workspace-tool=side-chat]").checkVisibility()'));
  assert.ok((await rect('[data-workspace-tool=side-chat]')).bottom <= 680, 'all available tools fit in a laptop rail');
  for (const [width,height] of [[1280,800],[1550,800],[961,650],[480,350]]) {
    await resize(width, height);
    if (width > 960) {
      if (await read('document.querySelector("#toggle-workspace").ariaExpanded !== "true"')) await click('#toggle-workspace');
      await assertAligned(width, 'open');
      await click('#toggle-workspace');
      await assertAligned(width, 'closed with activity');
      if (await read('!document.querySelector("#activity-popover").hidden')) {
        await click('#activity-popover .activity-dismiss');
        await frame();
        await assertAligned(width, 'closed without activity');
      }
      await click('#toggle-workspace');
      await assertAligned(width, 'reopened');
    }
    const initial = await rect('#prompt-text');
    await input('One line.\n'.repeat(18)); await frame();
    const expanded = await rect('#prompt-text');
    assert.ok(expanded.height > initial.height && expanded.height <= height * .22 + 1,
      `long draft grows within the available height at ${width}px`);
    const send = await rect('#send-prompt');
    assert.ok(send.bottom <= height && send.right <= width, 'send stays on screen');
    await input('A short note'); await frame();
    assert.ok(Math.abs((await rect('#prompt-text')).height - initial.height) < 1, 'composer shrinks again');
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter',
      windowsVirtualKeyCode: 13, text: '\r', autoRepeat: true });
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    assert.equal(await read('promptText.value'), 'A short note', 'held Enter does not add a newline or send');
    await menus();
  }
  await resize(1366, 768);
  for (const divider of ['#resize-workspace', '#resize-sessions']) {
    await read(node(divider) + '.focus()');
    for (const type of ['keyDown', 'keyUp']) await ui.cdp.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End' });
    await frame();
    const a = await alignment(), pane = await rect('.conversation');
    assert.ok(a.composerWidth >= Math.min(440, pane.width - 55), 'wide rails leave room to read and write');
    assert.ok(Math.abs(a.composerLeft - a.headerLeft) < 1 && Math.abs(a.composerRight - a.messageRight) < 1);
    await hit('#send-prompt');
  }
  await menus();
});
