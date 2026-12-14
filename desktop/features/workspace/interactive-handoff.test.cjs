const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const q = JSON.stringify;

test('saved CLI chat hands off once to the embedded interactive owner with its exact OMP identity', options, async t => {
  const fixture = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
  let window, display, terminal, workspaceShell;
  t.after(async () => {
    terminal?.close();
    workspaceShell?.close();
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  if (!require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version)) return t.skip('Requires OMP native desktop features.');
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
  const configFile = path.join(agent, 'config.yml');
  const configBefore = `${fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8')}setupVersion: 3\n`;
  fs.writeFileSync(configFile, configBefore);
  const cwd = fixture.project('handoff');
  const saved = await fixture.seedChat(cwd, { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY', profileName: 'default' });
  const other = await fixture.seedChat(cwd, { text: 'seed south workspace', expectedReply: 'SOUTH-SAVED-REPLY', profileName: 'default' });
  const logs = [];
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), SHELL: '/bin/bash',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd }, line => {
    logs.push(line.slice(0, 500));
    if (logs.length > 24) logs.shift();
  });
  await window.cdp.send('Page.enable');
  const read = source => {
    let timer;
    return Promise.race([window.evaluate(source), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`CDP evaluation blocked: ${source.slice(0, 100)}`)), 4000);
    })]).finally(() => clearTimeout(timer));
  };
  const savedRow = `#sessions button[data-session-id=${q(saved.id)}]`;
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  try { await until(() => read(`!!document.querySelector(${q(group)})`), 15000); }
  catch {
    const state = await read(`JSON.stringify({
      version: document.querySelector('#version')?.textContent,
      executable: document.querySelector('#executable')?.textContent,
      status: document.querySelector('#status')?.textContent,
      sessionList: document.querySelector('#session-list-status')?.textContent,
      firstRun: document.querySelector('#first-run')?.hidden,
      connection: document.querySelector('#connection-status')?.textContent,
      groups: [...document.querySelectorAll('#sessions [data-session-group]')].map(x => x.dataset.sessionGroup),
    })`);
    throw new Error(`Saved chat group did not load: ${state}`);
  }
  if (await read(`document.querySelector(${q(group)}).ariaExpanded === 'false'`))
    await read(`document.querySelector(${q(group)}).click()`);
  await until(() => read(`!!document.querySelector(${q(savedRow)})`), 30000);
  await until(() => read('!busy && document.querySelector("#connection-details").hidden === false'), 30000);
  await read(`document.querySelector(${q(savedRow)}).click()`);
  try { await until(() => read('document.querySelector("#connection-status").textContent.includes("Viewing saved conversation")'), 10000); }
  catch {
    const state = await read(`JSON.stringify({
      version: document.querySelector('#version').textContent,
      firstRun: document.querySelector('#first-run').hidden,
      status: document.querySelector('#first-run-status').textContent,
      selection: document.querySelector('#connection-status').textContent,
      title: document.querySelector('#chat-title').textContent,
      row: document.querySelector(${q(savedRow)})?.getAttribute('aria-current'),
      writer: document.querySelector('#connection-details').hidden,
    })`);
    throw new Error(`Saved preview did not open: ${state}`);
  }
  await until(() => read('document.querySelector("[data-workspace-tool=terminal]").checkVisibility()'));
  await read('document.querySelector("[data-workspace-tool=terminal]").click()');
  await until(() => read('document.querySelector("#workspace-terminal-status").textContent === "Shell running"'));
  const shellTarget = await until(async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
    .find(item => item.url.includes('/terminal.html?')));
  workspaceShell = await connect(shellTarget.webSocketDebuggerUrl);
  async function shellInput(text) {
    await workspaceShell.send('Runtime.evaluate', { expression: 'document.querySelector(".xterm-helper-textarea").focus()' });
    await workspaceShell.send('Input.insertText', { text });
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await workspaceShell.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
    await workspaceShell.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  }
  const originalShell = path.join(fixture.root, 'original workspace shell');
  const hiddenInput = path.join(fixture.root, 'hidden workspace shell input');
  const restoredShell = path.join(fixture.root, 'restored workspace shell');
  await shellInput(`echo "$$" > ${q(originalShell)}`);
  await until(() => fs.existsSync(originalShell));
  await read(`document.querySelector('#prompt-text').value='desktop round trip';
    document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#send-prompt').click();`);
  await until(() => read('document.querySelector("#turns > li[data-role=assistant]:last-child .message-body")?.textContent === "DESKTOP-ROUND-TRIP-REPLY" && !turnBusy'), 30000);
  assert.equal(await read('document.querySelector("#connection-session").textContent'), saved.id);
  await until(() => read('!document.querySelector("#add-menu [data-mode=plan]").disabled'));
  assert.deepEqual(await read(`document.querySelector("#composer-plus").click(); document.querySelector("#add-menu [data-mode=plan]").click();
    [document.querySelector("#active-mode-label").textContent, document.querySelector("#prompt-text").disabled,
     document.querySelector("#send-prompt").disabled]`), ['Entering Plan…', false, true]);
  const entered = await Promise.race([
    until(() => read('document.querySelector("#active-mode-label").textContent === "Plan mode"'), 8000)
      .then(() => true, () => false),
    new Promise(resolve => setTimeout(() => resolve(false), 8500)),
  ]);
  const dialog = window.events.find(event => event.method === 'Page.javascriptDialogOpening');
  if (dialog) {
    await window.cdp.send('Page.handleJavaScriptDialog', { accept: false });
    throw new Error(`Unexpected JavaScript dialog during saved-chat handoff: ${JSON.stringify(dialog)}`);
  }
  if (!entered) {
    const state = await read(`JSON.stringify({
      turn: document.querySelector('#turn-status').textContent,
      connection: document.querySelector('#connection-status').textContent,
      identity: document.querySelector('#identity-status').textContent,
      planDisabled: document.querySelector('#add-menu [data-mode=plan]').disabled,
      connected, interactive, busy, turnBusy, owner,
    })`).catch(error => `CDP unavailable: ${error.message}`);
    throw new Error(`Interactive handoff did not enter Plan: ${state}; logs: ${JSON.stringify(logs.slice(-8))}`);
  }
  assert.equal(await read('document.querySelector("#connection-session").textContent'), saved.id);
  assert.equal(await read('document.querySelector("#prompt-text").value'), '');
  await until(() => read('!document.querySelector("#model-options-trigger").disabled'));
  await read(`document.querySelector("#model-options-trigger").click();
    document.querySelector("#browse-models").click();
    document.querySelector("#model-search").value="test-reasoning";
    document.querySelector("#model-search").dispatchEvent(new Event("input",{bubbles:true}));`);
  await until(() => read('!!document.querySelector("#model-options-list button[aria-checked=false]")'));
  await read('document.querySelector("#model-options-list button[aria-checked=false]").click()');
  await until(() => read('document.querySelector("#connection-model").textContent.endsWith("test-reasoning")'));
  await read('document.querySelector("#browse-efforts").click()');
  await until(() => read('!![...document.querySelectorAll("#model-options-list [role=menuitemradio]")].find(node => node.textContent.trim() === "High")'));
  await read('[...document.querySelectorAll("#model-options-list [role=menuitemradio]")].find(node => node.textContent.trim() === "High").click()');
  try { await until(() => read('document.querySelector("#effort-summary-value").textContent === "High"')); }
  catch {
    throw new Error(`Effort selection did not persist: ${await read(`JSON.stringify({
      effort: document.querySelector("#effort-summary-value").textContent,
      status: document.querySelector("#model-options-status").textContent,
      options: [...document.querySelectorAll("#model-options-list [role=menuitemradio]")].map(node => [node.textContent, node.ariaChecked]),
      model: document.querySelector("#model-summary-value").textContent
    })`)}`);
  }
  await read('document.querySelector("#chat-info-trigger").click(); document.querySelector("#open-interactive-omp").click()');
  try {
    await until(() => read('document.querySelector("#close-interactive-view").hidden === false'));
  } catch (error) {
    const geometry = await read(`(() => {
      const rect = document.querySelector('.conversation').getBoundingClientRect();
      return { x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height),
        viewport: [innerWidth, innerHeight], status: document.querySelector('#connection-status').textContent };
    })()`);
    const retry = await window.evaluate(`window.ompDesktop.showInteractive(owner, ${JSON.stringify(geometry)})`);
    throw new Error(`${error.message}; showInteractive=${JSON.stringify(retry)}; geometry=${JSON.stringify(geometry)}`);
  }
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
    .find(item => item.url.endsWith('/desktop/features/chat/interactive/terminal.html')));
  terminal = await connect(target.webSocketDebuggerUrl);
  await terminal.send('Runtime.enable');
  const { result } = await terminal.send('Runtime.evaluate', {
    expression: '!!document.querySelector("#terminal .xterm-screen") && document.querySelector("#terminal").getBoundingClientRect().width > 200',
    returnByValue: true,
  });
  assert.equal(result.value, true, 'a visible isolated xterm screen is mounted');
  await shellInput(`echo blocked > ${q(hiddenInput)}`);
  await read('document.querySelector("#close-interactive-view").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden === true'));
  await read('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  await shellInput(`echo "$$" > ${q(restoredShell)}`);
  await until(() => fs.existsSync(restoredShell));
  assert.equal(fs.existsSync(hiddenInput), false);
  assert.equal(fs.readFileSync(restoredShell, 'utf8'), fs.readFileSync(originalShell, 'utf8'));
  const turnCount = await read('document.querySelector("#turns").children.length');
  await read(`document.querySelector('#prompt-text').value='plan a follow-up request';
    document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#send-prompt').click();`);
  await until(() => read(`document.querySelector("#turns").children.length >= ${turnCount + 2} && !turnBusy && document.querySelector("#active-mode-label").textContent === "Plan mode"`), 30000);
  const otherRow = `#sessions button[data-session-id=${q(other.id)}]`;
  await until(() => read(`!!canNavigate() && document.querySelector(${q(otherRow)})?.disabled === false`), 30000);
  await read(`document.querySelector(${q(otherRow)}).click()`);
  await until(() => read('document.querySelector("#connection-status").textContent.includes("Viewing saved conversation")'), 30000);
  const cli = await fixture.cliWriter(cwd, saved.file, 'default');
  try {
    const state = await cli.command('get_state');
    assert.deepEqual([state.sessionId, state.sessionFile, state.model.id], [saved.id, saved.file, 'test-reasoning']);
    const { entries } = await cli.command('get_entries');
    assert.equal(state.configuredThinkingLevel, 'high');
    assert.ok(entries.some(entry => entry.type === 'thinking_level_change'));
  } finally { await cli.close(); }
  assert.equal(fs.readFileSync(configFile, 'utf8'), configBefore, 'chat selections did not write profile config');
});
