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
  const fixture = await createResumeFixture(omp);
  let window, display, terminal;
  t.after(async () => {
    terminal?.close();
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
  fs.writeFileSync(path.join(agent, 'config.yml'),
    `${fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8')}setupVersion: 3\n`);
  const cwd = fixture.project('handoff');
  const saved = await fixture.seedChat(cwd, { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY', profileName: 'default' });
  const logs = [];
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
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
  await read(`document.querySelector('#prompt-text').value='desktop round trip';
    document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
    document.querySelector('#send-prompt').click();`);
  await until(() => read('document.querySelector("#turns > li[data-role=assistant]:last-child .message-body")?.textContent === "DESKTOP-ROUND-TRIP-REPLY" && !turnBusy'), 30000);
  assert.equal(await read('document.querySelector("#connection-session").textContent'), saved.id);
  await until(() => read('!document.querySelector("#plan-mode").disabled'));
  await read('document.querySelector("#plan-mode").click()');
  const entered = await Promise.race([
    until(() => read('document.querySelector("#plan-mode").getAttribute("aria-pressed") === "true"'), 8000)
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
      planDisabled: document.querySelector('#plan-mode').disabled,
      connected, interactive, busy, turnBusy, owner,
    })`).catch(error => `CDP unavailable: ${error.message}`);
    throw new Error(`Interactive handoff did not enter Plan: ${state}; logs: ${JSON.stringify(logs.slice(-8))}`);
  }
  assert.equal(await read('document.querySelector("#connection-session").textContent'), saved.id);
  assert.equal(await read('document.querySelector("#prompt-text").value'), '');
  await read('document.querySelector("#chat-info-trigger").click(); document.querySelector("#open-interactive-omp").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden === false'));
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
    .find(item => item.url.endsWith('/desktop/features/chat/interactive/terminal.html')));
  terminal = await connect(target.webSocketDebuggerUrl);
  await terminal.send('Runtime.enable');
  const { result } = await terminal.send('Runtime.evaluate', {
    expression: '!!document.querySelector("#terminal .xterm-screen") && document.querySelector("#terminal").getBoundingClientRect().width > 200',
    returnByValue: true,
  });
  assert.equal(result.value, true, 'a visible isolated xterm screen is mounted');
  await read('document.querySelector("#close-interactive-view").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden === true'));
  await read('document.querySelector("#disconnect-omp").click()');
  await until(() => read('document.querySelector("#connection-details").hidden === true'));
  const cli = await fixture.cliWriter(cwd, saved.file, 'default');
  try { assert.equal((await cli.command('get_state')).sessionId, saved.id); }
  finally { await cli.close(); }
});
