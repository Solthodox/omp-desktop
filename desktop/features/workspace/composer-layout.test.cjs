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
  const cwd = path.dirname(fixture.project('composer'));
  fs.writeFileSync(path.join(cwd, 'notes.md'), '# Workspace notes\n\nA read-only file preview next to the conversation.\n');
  const longToken = 'UNBROKEN_' + 'X'.repeat(220) + '_END';
  fs.writeFileSync(path.join(cwd, 'marker.txt'), `Compact feed geometry check: ${longToken}\n`);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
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
    const pane = document.querySelector('.conversation').getBoundingClientRect();
    const card = document.querySelector('.timeline.activity-gutter #activity-popover')?.getBoundingClientRect();
    const contentRight = card?.width ? card.left : pane.right;
    return { paneWidth: pane.width, paneLeft: pane.left, paneRight: pane.right, contentRight, messageLeft: li.left, messageRight: li.right, composerLeft: c.left, composerRight: c.right,
      messageCenter: (li.left + li.right) / 2, composerCenter: (c.left + c.right) / 2, paneCenter: (pane.left + contentRight) / 2,
      headerLeft: hr.left, headerRight: hr.right, composerWidth: c.width };
  })()`);
  const assertAligned = async (width, state) => {
    const a = await alignment();
    assert.ok(Math.abs(a.messageLeft - a.composerLeft) < 1 && Math.abs(a.messageRight - a.composerRight) < 1,
      `composer aligns with chat messages at ${width}px (${state}): ${JSON.stringify(a)}`);
    assert.ok(Math.abs(a.headerLeft - a.messageLeft) < 1 && Math.abs(a.headerRight - a.messageRight) < 1,
      `chat header aligns with messages at ${width}px (${state}): ${JSON.stringify(a)}`);
    for (const key of ['messageCenter', 'composerCenter']) {
      assert.ok(Math.abs(a[key] - a.paneCenter) < 5,
        `chat ${key} matches the available pane center at ${width}px (${state}): ${JSON.stringify(a)}`);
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
  await input('fixture read'); await click('#send-prompt');
  await until(() => read('!turnBusy && !!document.querySelector("#turns .processing-activity") && !!document.querySelector("#turns li[data-tool-name=read]")'), 15000);
  await input('What should I review in this workspace?'); await click('#send-prompt');
  await until(() => read('!turnBusy && document.querySelector("#turns").textContent.includes("Inspecting a change does not stage it.")'));
  await until(() => read('document.querySelector("[data-workspace-tool=side-chat]").checkVisibility()'));
  assert.ok((await rect('[data-workspace-tool=side-chat]')).bottom <= 680, 'all available tools fit in a laptop rail');
  const assertToolFeedGeometry = async (width, state) => {
    const geom = await read(`(() => {
      const turns = document.querySelector('#turns');
      const group = document.querySelector('#turns .processing-activity');
      const row = group.querySelector('li[data-tool-name="read"]');
      const presenter = row.querySelector('.tool-card-presenter');
      const details = row.querySelector('.tool-card-details');
      const summary = row.querySelector('.tool-card-summary');
      const composer = document.querySelector('.composer-surface').getBoundingClientRect();
      const assistant = Array.from(document.querySelectorAll('#turns > li[data-role="assistant"]')).at(-1).getBoundingClientRect();
      group.open = false;
      details.open = false;
      const closedOverflow = turns.scrollWidth - turns.clientWidth;
      group.open = true;
      const groupRect = group.getBoundingClientRect();
      const presenterRect = presenter.getBoundingClientRect();
      const summaryRect = summary.getBoundingClientRect();
      details.open = true;
      const contentRect = row.querySelector('.tool-card-content').getBoundingClientRect();
      const openOverflow = turns.scrollWidth - turns.clientWidth;
      group.open = false;
      details.open = false;
      return {
        closedOverflow, openOverflow,
        composerLeft: composer.left, composerRight: composer.right,
        assistantLeft: assistant.left, assistantRight: assistant.right,
        groupLeft: groupRect.left, groupRight: groupRect.right,
        presenterLeft: presenterRect.left, presenterRight: presenterRect.right,
        summaryLeft: summaryRect.left, summaryRight: summaryRect.right,
        contentLeft: contentRect.left, contentRight: contentRect.right,
      };
    })()`);
    assert.ok(geom.closedOverflow <= 1, `no horizontal overflow when closed at ${width}px (${state}): ${JSON.stringify(geom)}`);
    assert.ok(geom.openOverflow <= 1, `no horizontal overflow when open at ${width}px (${state}): ${JSON.stringify(geom)}`);
    for (const prefix of ['group', 'presenter', 'summary']) {
      assert.ok(Math.abs(geom[`${prefix}Left`] - geom.composerLeft) <= 1 && Math.abs(geom[`${prefix}Right`] - geom.composerRight) <= 1,
        `${prefix} aligns with composer at ${width}px (${state}): ${JSON.stringify(geom)}`);
      assert.ok(Math.abs(geom[`${prefix}Left`] - geom.assistantLeft) <= 1 && Math.abs(geom[`${prefix}Right`] - geom.assistantRight) <= 1,
        `${prefix} aligns with assistant at ${width}px (${state}): ${JSON.stringify(geom)}`);
    }
    assert.ok(geom.contentLeft >= geom.composerLeft - 1 && geom.contentRight <= geom.composerRight + 1,
      `expanded details stay within column at ${width}px (${state}): ${JSON.stringify(geom)}`);
  };
  for (const [width,height] of [[1280,800],[1550,800],[961,650],[480,350]]) {
    await resize(width, height);
    if (width > 960) {
      if (await read('document.querySelector("#toggle-workspace").ariaExpanded !== "true"')) await click('#toggle-workspace');
      await assertAligned(width, 'open');
      await assertToolFeedGeometry(width, 'open');
      await click('#toggle-workspace');
      await assertAligned(width, 'closed with activity');
      await assertToolFeedGeometry(width, 'closed with activity');
      if (await read('!document.querySelector("#activity-popover").hidden')) {
        await click('#activity-popover .activity-dismiss');
        await frame();
        await assertAligned(width, 'closed without activity');
        await assertToolFeedGeometry(width, 'closed without activity');
      }
      await click('#toggle-workspace');
      await assertAligned(width, 'reopened');
    } else {
      await assertToolFeedGeometry(width, 'narrow');
    }
    if (process.env.OMP_TOOL_FEED_SCREENSHOT_DIR && (width === 1280 || width === 480)) {
      const dir = process.env.OMP_TOOL_FEED_SCREENSHOT_DIR;
      fs.mkdirSync(dir, { recursive: true });
      const tag = width === 1280 ? 'desktop' : 'narrow';
      await read(`(() => {
        const g = document.querySelector('#turns .processing-activity');
        g.open = false; g.querySelector('.tool-card-details').open = false;
        g.scrollIntoView({ block: 'start' });
      })()`);
      await frame();
      fs.writeFileSync(path.join(dir, `${tag}-collapsed.png`),
        Buffer.from((await ui.cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      await read(`(() => {
        const g = document.querySelector('#turns .processing-activity');
        g.open = true; g.querySelector('.tool-card-details').open = false;
        g.querySelector('.tool-card-summary').focus();
      })()`);
      await frame();
      fs.writeFileSync(path.join(dir, `${tag}-list-open.png`),
        Buffer.from((await ui.cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      await read(`(() => {
        const g = document.querySelector('#turns .processing-activity');
        g.open = true; g.querySelector('.tool-card-details').open = true;
      })()`);
      await frame();
      fs.writeFileSync(path.join(dir, `${tag}-detail-open.png`),
        Buffer.from((await ui.cdp.send('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
      await read(`(() => {
        const g = document.querySelector('#turns .processing-activity');
        g.open = false; g.querySelector('.tool-card-details').open = false;
      })()`);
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
  // Real fixture turns yield scrollable history rather than injecting DOM rows.
  await input('fixture links'); await click('#send-prompt');
  await until(() => read('!turnBusy && document.querySelector("#turns").textContent.includes("Size comparison")'));
  await click('[data-workspace-tool=files]');
  await until(() => read('Array.from(document.querySelectorAll("#files-list button")).some(b => b.textContent.includes("notes.md"))'));
  await read('Array.from(document.querySelectorAll("#files-list button")).find(b => b.textContent.includes("notes.md")).click()');
  await until(() => read('document.querySelector("#file-preview").checkVisibility()'));
  const draft = 'Keep this draft while resizing.';
  await input(draft);
  const owner = await read('document.querySelector("#connection-session").textContent');
  await read('document.querySelector("#turns").scrollTop = 100');
  const top = await read('document.querySelector("#turns").scrollTop');
  assert.ok(top > 0);
  for (const divider of ['#resize-workspace', '#resize-sessions']) {
    await read(node(divider) + '.focus()');
    for (const type of ['keyDown', 'keyUp']) await ui.cdp.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End' });
    await frame();
    const a = await alignment(), pane = await rect('.conversation');
    assert.ok(a.composerWidth >= Math.min(440, pane.width - 55), 'wide rails leave room to read and write');
    assert.ok(Math.abs(a.composerLeft - a.headerLeft) < 1 && Math.abs(a.composerRight - a.messageRight) < 1);
    await hit('#send-prompt');
  }
  const measure = await read('parseFloat(getComputedStyle(document.documentElement).fontSize) * 61');
  for (const width of [1920, 1440, 1366, 1280, 1024, 961]) {
    await resize(width, 800);
    for (const id of ['#resize-sessions', '#resize-workspace']) {
      await read(node(id) + '.focus()');
      for (const type of ['keyDown', 'keyUp']) await ui.cdp.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End' });
    }
    await frame();
    const a = await alignment();
    assert.ok(a.paneWidth >= Math.min(704, Math.max(540, Math.round(width * .49))), JSON.stringify({ width, ...a }));
    assert.ok(a.composerWidth >= Math.min(measure - 32, a.paneWidth - 76), JSON.stringify({ width, ...a }));
    assert.equal(await read('document.documentElement.scrollWidth'), width);
    await assertAligned(width, 'expanded Files and Sessions');
    assert.equal(await read('document.querySelector("#file-preview").checkVisibility()'), true);
    if (width === 1366 && process.env.OMP_LAYOUT_PROOF) {
      const png = await ui.cdp.send('Page.captureScreenshot', {format: 'png', captureBeyondViewport: false});
      fs.writeFileSync(process.env.OMP_LAYOUT_PROOF, Buffer.from(png.data, 'base64'));
    }
    t.diagnostic('expanded ' + width + 'px: center=' + a.paneWidth + ', composer=' + a.composerWidth.toFixed(1));
  }
  await resize(800, 800);
  await click('#toggle-workspace');
  assert.equal(await read('document.querySelector("#file-preview").checkVisibility()'), true);
  await click('#toggle-workspace');
  await resize(1366, 768);
  await click('#toggle-sessions');
  // The right rail can expand farther alone without consuming the chat budget.
  await read(node('#resize-workspace') + '.focus()');
  for (const type of ['keyDown', 'keyUp']) await ui.cdp.send('Input.dispatchKeyEvent', { type, key: 'End', code: 'End' });
  await frame(); await assertAligned(1366, 'Files only at maximum');
  assert.ok((await alignment()).paneWidth >= Math.round(1366 * .49));
  await click('#toggle-sessions');
  assert.equal(await read('document.querySelector("#file-preview").checkVisibility()'), true);
  assert.equal(await read('document.querySelector("#file-name").textContent.includes("notes.md")'), true);
  assert.equal(await read('promptText.value'), draft);
  assert.equal(await read('document.querySelector("#connection-session").textContent'), owner);
  assert.ok(Math.abs(await read('document.querySelector("#turns").scrollTop') - top) <= 2, 'preserve reading position');
  await menus();
});
