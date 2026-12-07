'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const q = JSON.stringify;

function askModel() {
  let asks = 0;
  return {
    get asks() { return asks; },
    respond(body) {
      const last = body.messages?.at(-1);
      if (last?.role === 'tool')
        return { message: { role: 'assistant', content: JSON.stringify(last.content).includes('COFFEE-MARKER') ?
          'ANSWER-CONFIRMED' : 'NO-ANSWER' } };
      if (!String(JSON.stringify(last?.content)).includes('INTERACTIVE-ASK-'))
        return { message: { role: 'assistant', content: 'Fixture auxiliary reply.' } };
      const tools = (body.tools || []).map(item => item.function || item);
      const ask = tools.find(tool => tool.name === 'ask');
      if (!ask) return { message: { role: 'assistant', content: 'Ask tool unavailable.' } };
      asks++;
      const args = { html: '<form><fieldset><legend>Choose a fixture drink</legend><label><input type="radio" name="drink" value="COFFEE-MARKER" checked>Coffee</label><label><input type="radio" name="drink" value="TEA-MARKER">Tea</label></fieldset></form>' };
      if (ask.parameters?.required?.includes('i')) args.i = 'Choosing a fixture drink';
      return { message: { role: 'assistant', content: null, tool_calls: [
        { type: 'function', function: { name: ask.name, arguments: JSON.stringify(args) } },
      ] }, finish_reason: 'tool_calls' };
    },
  };
}

test('Plan ask auto-surfaces, takes keyboard input, and resumes only after an explicit answer or cancellation', options, async t => {
  const fixture = await createResumeFixture(omp);
  let provider, display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { try { await provider?.close(); } finally { await fixture.close(); } } }
  });
  if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
  const project = fixture.project('interactive-ask');
  const responder = askModel();
  provider = await createPlanProvider({ respond: responder.respond });
  const planAgent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port));
  const agent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(agent, { recursive: true });
  fs.copyFileSync(path.join(planAgent, 'models.yml'), path.join(agent, 'models.yml'));
  fs.writeFileSync(path.join(agent, 'config.yml'), `${fs.readFileSync(path.join(planAgent, 'config.yml'), 'utf8')}setupVersion: 3\n`);
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: project });
  const read = source => window.evaluate(source);
  await window.cdp.send('Page.enable');
  await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
  await until(() => read('document.querySelector("#attach-png").disabled === false'), 10000);
  const clickPlan = read('document.querySelector("#attach-png").click(); document.querySelector("#add-menu [data-mode=plan]").click()');
  const dialog = await until(() => window.events.find(event => event.method === 'Page.javascriptDialogOpening'), 5000);
  assert.match(dialog.message, /separate new Plan chat/i);
  await window.cdp.send('Page.handleJavaScriptDialog', { accept: true });
  await clickPlan;
  await until(() => read('document.querySelector("#active-mode").hidden === false'), 15000);
  assert.equal(await read('document.querySelector("#active-mode-label").textContent'), 'Plan mode');

  const send = prompt => read(`document.querySelector('#prompt-text').value=${q(prompt)};
    document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#send-prompt').click()`);
  const page = await until(async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json()).find(item => item.url.endsWith('/interactive/terminal.html')));
  const terminalErrors = [];
  const terminal = await connect(page.webSocketDebuggerUrl, msg => {
    if (msg.method === 'Runtime.exceptionThrown') terminalErrors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
  });
  await terminal.send('Runtime.enable');
  t.after(() => terminal.close());
  const screen = async () => (await terminal.send('Runtime.evaluate', {expression: 'document.querySelector(\".xterm-rows\")?.textContent || \"\"', returnByValue: true})).result.value;
  const key = async (key, keyCode) => {
    const info = { key, code: key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await terminal.send('Input.dispatchKeyEvent', {type: 'keyDown', ...info});
    await terminal.send('Input.dispatchKeyEvent', {type: 'keyUp', ...info});
  };
  const ask = async prompt => {
    await send(prompt);
    await until(() => read('!document.querySelector("#close-interactive-view").hidden'), 12000).catch(async error => {
      throw new Error(`${error.message}; ask calls=${responder.asks}; turn=${await read('document.querySelector("#turn-status").textContent')}`);
    });
    await until(async () => (await screen()).includes('Coffee'), 5000).catch(async () => {
      const {result} = await terminal.send('Runtime.evaluate', {expression: '({body:document.body.innerText.slice(-1600), screen:document.querySelector(".xterm-screen")?.innerHTML.slice(0,500), focus:document.activeElement.className})',returnByValue:true});
      throw new Error(`Question not visible on fixture terminal: ${JSON.stringify(result.value)}; errors=${terminalErrors.slice(-2)}`);
    });
    const focused = (await terminal.send('Runtime.evaluate', {expression: 'document.activeElement.matches(".xterm-helper-textarea")'})).result.value;
    assert.equal(focused, true);
  };
  await ask('INTERACTIVE-ASK-ANSWER');
  await read('document.querySelector("#close-interactive-view").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden && document.querySelector("#answer-pending-question").checkVisibility()'));
  await read('document.querySelector("#answer-pending-question").click()');
  await until(() => read('!document.querySelector("#close-interactive-view").hidden'));
  await until(async () => (await terminal.send('Runtime.evaluate', {
    expression: 'document.hasFocus() && document.activeElement.matches(".xterm-helper-textarea") && document.querySelector(".xterm-rows").textContent.includes("Coffee")',
  })).result.value);
  assert.equal(provider.requests.some(req => req.messages?.at(-1)?.role === 'tool'), false);
  await key('Enter', 13);
  await until(() => read('document.querySelector("#close-interactive-view").hidden && document.querySelector("#turns").textContent.includes("ANSWER-CONFIRMED") && !turnBusy'), 10000).catch(async () => {
    throw new Error(`After answering: ${await read('JSON.stringify({terminalClosed:document.querySelector("#close-interactive-view").hidden,turnBusy,dialogWaiting,status:document.querySelector("#turn-status").textContent})')}; fixture screen=${(await screen()).slice(-900)}`);
  });
  assert.equal(await read('document.querySelector("#question-notice").hidden'), true);
  await ask('INTERACTIVE-ASK-CANCEL');
  await read('document.querySelector("#cancel-interactive-ask").click()');
  await until(() => read('document.querySelector("#close-interactive-view").hidden && !turnBusy'), 6500).catch(async () => {
    throw new Error(`Cancel state: ${await read('JSON.stringify({terminalClosed:document.querySelector("#close-interactive-view").hidden,turnBusy,admitting,identityBlocked,status:document.querySelector("#turn-status").textContent})')}; fixture screen=${(await screen()).slice(-900)}`);
  });
  assert.equal(responder.asks, 2);
  assert.equal(provider.requests.filter(req => req.messages?.at(-1)?.role === 'tool' && JSON.stringify(req.messages.at(-1).content).includes('COFFEE-MARKER')).length, 1);
});
