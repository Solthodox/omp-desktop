const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };

async function windowFor(fixture, cwd) {
  const display = await privateDisplay(fixture.root, fixture.env);
  try {
    const window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
    return { window, display };
  } catch (error) { await display.close(); throw error; }
}

test('returning configured CLI profile goes straight to a real chat without an onboarding prompt', options, async t => {
  const fixture = await createResumeFixture(omp);
  let launched;
  t.after(async () => { try { await launched?.window.close(); } finally { try { await launched?.display.close(); } finally { await fixture.close(); } } });
  if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
  const config = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
  fs.writeFileSync(path.join(agent, 'config.yml'), `${config}setupVersion: 3\n`);
  launched = await windowFor(fixture, fixture.project('returning'));
  const read = source => launched.window.evaluate(source);
  await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
  assert.equal(await read('document.querySelector("#first-run").hidden'), true);
  assert.equal(await read('document.querySelector("#connection-model").textContent'), 'localfixture/test-local');
  assert.equal(await read('document.querySelector("#prompt-text").disabled'), false);
});

test('default home workspace: a new chat sends once and its saved reply reopens in Sessions', options, async t => {
  const f = await createResumeFixture(omp);
  let launched;
  t.after(async () => { try { await launched?.window.close(); } finally { try { await launched?.display.close(); } finally { await f.close(); } } });
  const agent = path.join(f.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  for (const name of ['config.yml', 'models.yml']) fs.copyFileSync(path.join(f.agent, name), path.join(agent, name));
  fs.appendFileSync(path.join(agent, 'config.yml'), 'setupVersion: 3\n');
  launched = await windowFor(f, f.env.HOME);
  const { evaluate, cdp } = launched.window;
  const prop = (id, key) => evaluate(`document.getElementById(${JSON.stringify(id)}).${key}`);
  const click = id => prop(id, 'click()');
  const enabled = id => until(() => prop(id, 'disabled').then(disabled => !disabled), 20000);
  await enabled('prompt-text');
  await cdp.send('Page.reload');
  await enabled('new-chat');
  await click('new-chat');
  await enabled('prompt-text');
  assert.equal(await prop('connection-project', 'textContent'), f.env.HOME);
  const id = await prop('connection-session', 'textContent');
  await prop('prompt-text', 'focus()');
  await cdp.send('Input.insertText', { text: 'Remember this home workspace greeting' });
  await enabled('send-prompt');
  await click('send-prompt');
  await until(() => prop('turns', 'textContent').then(s => s.includes('Hello from OMP.')));
  assert.equal(f.server.completionCalls, 1);

  // Drop the renderer and its writer, then reopen the persisted session from the sidebar.
  await cdp.send('Page.reload');
  await enabled('refresh-sessions');
  await click('refresh-sessions');
  const group = `document.querySelector(${JSON.stringify('#sessions button[data-session-group=' + JSON.stringify(f.env.HOME) + ']')})`;
  const row = `document.querySelector(${JSON.stringify('#sessions button[data-session-id=' + JSON.stringify(id) + ']')})`;
  await until(() => evaluate(`Boolean(${group})`));
  if (await evaluate(`${group}.getAttribute('aria-expanded') !== 'true'`)) await evaluate(`${group}.click()`);
  await until(() => evaluate(`!!${row} && !${row}.disabled`));
  await evaluate(`${row}.click()`);
  await until(() => prop('turns', 'textContent').then(s => s.includes('Hello from OMP.') && s.includes('Remember this home workspace greeting')));
  assert.equal(await evaluate(`${row}.getAttribute('aria-current')`), 'true');
  assert.equal(f.server.completionCalls, 1);
});

test('unconfigured profile offers setup or existing configuration, never silently starts a writer', options, async t => {
  const fixture = await createResumeFixture(omp);
  let launched;
  t.after(async () => { try { await launched?.window.close(); } finally { try { await launched?.display.close(); } finally { await fixture.close(); } } });
  if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
  launched = await windowFor(fixture, fixture.project('fresh'));
  const read = source => launched.window.evaluate(source);
  await until(() => read('document.querySelector("#first-run").hidden === false'), 30000);
  assert.equal(await read('document.querySelector("#connection-details").hidden'), true);
  assert.equal(await read('document.querySelector("#prompt-text").disabled'), true);
  assert.match(await read('document.querySelector("#first-run-status").textContent'), /model|setup/i);
  await read('document.querySelector("#first-run-existing").click()');
  await until(() => read('document.querySelector("#connection-status").classList.contains("error")'), 30000);
  assert.equal(await read('document.querySelector("#prompt-text").disabled'), true);
});

test('fresh profile opens real embedded OMP setup and cancel leaves the chat unwritten', options, async t => {
  const fixture = await createResumeFixture(omp);
  let launched, terminal;
  t.after(async () => { try { terminal?.close(); await launched?.window.close(); }
    finally { try { await launched?.display.close(); } finally { await fixture.close(); } } });
  if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
  const config = path.join(fixture.env.HOME, '.omp', 'agent', 'config.yml');
  assert.equal(fs.existsSync(config), false);
  launched = await windowFor(fixture, fixture.project('setup-pty'));
  const read = source => launched.window.evaluate(source);
  await until(() => read('document.querySelector("#first-run").hidden === false'), 30000);
  await read('document.querySelector("#first-run-setup").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden === false && document.querySelector("#close-interactive-view").textContent === "Cancel setup"'), 15000);
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${launched.window.debugPort}/json/list`)).json())
    .find(item => item.url.endsWith('/desktop/features/chat/interactive/terminal.html')));
  terminal = await connect(target.webSocketDebuggerUrl);
  const { result } = await terminal.send('Runtime.evaluate', {
    expression: '!!document.querySelector("#terminal .xterm-screen") && document.querySelector("#terminal").getBoundingClientRect().width > 200',
    returnByValue: true,
  });
  assert.equal(result.value, true, 'the actual installed OMP setup has a visible terminal screen');
  await read('document.querySelector("#close-interactive-view").click()');
  await until(() => read('document.querySelector("#first-run").hidden === false && document.querySelector("#close-interactive-view").hidden === true'), 15000);
  assert.equal(await read('document.querySelector("#connection-details").hidden'), true);
  assert.equal(fs.existsSync(config), false, 'cancel before choosing a setup step must not write profile settings');
});
