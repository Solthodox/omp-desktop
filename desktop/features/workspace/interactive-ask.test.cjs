'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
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
const scoutPrompt = 'INTERACTIVE-ASK-AFTER-SCOUT';
const assignment = 'ASK-SCOUT-ASSIGNMENT';
const scoutResult = 'ASK-SCOUT-RESULT';
const scoutAskId = 'fixture-after-scout-ask';
const reply = content => ({ message: { role: 'assistant', content } });

function call(tool, id, args, intent) {
  if (tool.parameters?.required?.includes('i')) args.i = intent;
  return { message: { role: 'assistant', content: null, tool_calls: [
    { id, type: 'function', function: { name: tool.name, arguments: q(args) } },
  ] }, finish_reason: 'tool_calls' };
}

function isScoutRequest(body) {
  const prompt = body.messages?.findLast(message => message.role === 'user');
  const content = q(prompt?.content) || '';
  return content.includes(assignment) && !content.includes(scoutPrompt);
}

function askModel() {
  let asks = 0;
  return {
    get asks() { return asks; },
    respond(body) {
      if (isScoutRequest(body)) return reply(scoutResult);
      const messages = body.messages || [];
      const last = messages.at(-1);
      const turnStart = messages.findLastIndex(message => message.role === 'user');
      const afterScout = q(messages[turnStart]?.content)?.includes(scoutPrompt);
      const tools = (body.tools || []).map(item => item.function || item);
      const content = q(last?.content) || '';
      if (afterScout) {
        const turn = messages.slice(turnStart);
        const called = name => turn.some(message => message.tool_calls?.some(item => item.function?.name === name));
        if (last?.role === 'tool' && last.tool_call_id === scoutAskId)
          return reply(['COFFEE-MARKER', 'After scout'].every(marker => content.includes(marker)) ?
            'SCOUT-ANSWER-CONFIRMED' : 'NO-SCOUT-ANSWER');
        if (!called('task')) {
          const task = tools.find(tool => tool.name === 'task');
          if (!task) return reply('Task tool unavailable.');
          return call(task, 'fixture-ask-scout', {
            context: 'Disposable Plan Ask fixture.',
            tasks: [{ name: 'FixtureScout', agent: 'scout', task: `Report ${assignment}. Do not edit files.`,
              solutionSpace: 'one read-only fixture report' }],
          }, 'Delegating a fixture report');
        }
        if (!turn.some(message => message.role === 'tool' && q(message.content)?.includes(scoutResult))) {
          const wait = tools.find(tool => tool.name === 'wait');
          if (wait && !called('wait')) return call(wait, 'fixture-ask-wait', {}, 'Waiting for the fixture scout');
          return reply('Fixture scout result unavailable.');
        }
        if (called('ask')) return reply('Fixture Ask receipt unavailable.');
      } else {
        if (last?.role === 'tool') return reply(['COFFEE-MARKER', 'Señal del norte'].every(marker =>
          content.includes(marker)) ? 'ANSWER-CONFIRMED' : 'NO-ANSWER');
        if (!content.includes('INTERACTIVE-ASK-')) return reply('Fixture auxiliary reply.');
      }
      const ask = tools.find(tool => tool.name === 'ask');
      if (!ask) return reply('Ask tool unavailable.');
      asks++;
      return call(ask, afterScout ? scoutAskId : `fixture-ask-${asks}`, {
        html: '<form><label>Site title<input type="text" name="title" required></label><fieldset><legend>Choose a fixture drink</legend><label><input type="radio" name="drink" value="COFFEE-MARKER">Coffee</label><label><input type="radio" name="drink" value="TEA-MARKER" checked>Tea</label></fieldset></form>',
      }, 'Choosing a fixture drink');
    },
  };
}

test('Plan ask keeps the terminal hidden, preserves an unfinished form, and submits only explicit answers', options, async t => {
  const fixture = await createResumeFixture(omp);
  let provider, display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { try { await provider?.close(); } finally { await fixture.close(); } } }
  });
  if (!require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version)) return t.skip('Requires OMP native desktop features.');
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
  await until(() => read('document.querySelector("#composer-plus").disabled === false'), 10000);
  await read('document.querySelector("#composer-plus").click(); document.querySelector("#add-menu [data-mode=plan]").click()');
  await until(() => read('!document.querySelector("#active-mode").hidden && document.querySelector("#active-mode-label").textContent === "Plan mode"'), 15000).catch(async error => {
    throw new Error(`${error.message}; active=${await read('JSON.stringify({hidden:document.querySelector("#active-mode").hidden, connected, cannotSwitch:cannotSwitch(), activeMode, modesDisabled:document.querySelector("#composer-plus").disabled, text:document.querySelector("#connection-status").textContent})')}`);
  });
  assert.equal(await read('document.querySelector("#active-mode-label").textContent'), 'Plan mode');

  const send = prompt => read(`document.querySelector('#prompt-text').value=${q(prompt)};
    document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#send-prompt').click()`);
  let question;
  const formTargets = async () => (await (await fetch(`http://127.0.0.1:${window.debugPort}/json/list`)).json())
    .filter(target => target.url.endsWith('/tools/form.html'));
  const xdotool = promisify(execFile);
  const xenv = { ...fixture.env, PATH: process.env.PATH, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY };
  async function nativeWindowId() {
    const { stdout } = await xdotool('xdotool', ['search', '--all', '--onlyvisible', '--pid',
      String(window.pid), '--name', '^OMP desktop$'], { env: xenv, timeout: 5000 });
    const ids = stdout.trim().split(/\s+/u);
    assert.equal(ids.length, 1, 'interactive forms stay owned by one foreground OMP window');
    assert.match(ids[0], /^\d+$/u, 'the matching OMP top-level window is visible');
    return ids[0];
  }
  const foregroundId = await nativeWindowId();
  const field = async expression => {
    const { result, exceptionDetails } = await question.send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const ask = async prompt => {
    await send(prompt);
    const target = await until(async () => (await formTargets())[0], 15000);
    assert.equal(await nativeWindowId(), foregroundId, 'the Plan Ask form overlays the retained native workspace window');
    question = await connect(target.webSocketDebuggerUrl);
    await until(() => field('document.querySelector("#submit")?.disabled === false'));
    assert.equal(await read('document.querySelector("#close-interactive-view").hidden'), true);
  };
  await ask('INTERACTIVE-ASK-ANSWER');
  assert.ok(provider.requests.some(request => (request.tools || []).some(item =>
    (item.function || item).name === 'ask' && (item.function || item).parameters?.required?.includes('i'))),
  'the live Plan protocol advertises i as the ask tool intent field');
  const summary = await until(() => read('document.querySelector("#turns .processing-activity > summary")?.textContent'));
  assert.match(summary, /^ask\b/u);
  assert.equal(await read('document.querySelector("#turns .processing-activity").open'), false);
  await until(() => read('document.querySelector("#turns [data-tool-name=ask]")?.dataset.toolState === "running"'));
  assert.equal(await read('document.querySelector("#turns .processing-activity").textContent.includes("<form")'), false);
  await field(`document.querySelector('input[type=text][required]').value='Señal del norte';
    document.querySelector('input[value=COFFEE-MARKER]').click(); document.querySelector('#hide').click()`);
  await until(() => read('document.querySelector("#answer-pending-question").checkVisibility()'));
  assert.equal(provider.requests.some(req => req.messages?.at(-1)?.role === 'tool'), false);
  const pendingCalls = provider.requests.length;
  const pending = await read(`Promise.all([
    window.ompDesktop.invokeComposerSkill(owner, 'fixture-review', 'do not submit', []),
    window.ompDesktop.setComposerAdvisor(owner, true),
  ])`);
  assert.ok(pending.every(result => result.status === 'error' && /settle/.test(result.message)));
  assert.equal(await read('promptText.disabled && sendPrompt.disabled && addTrigger.disabled'), true);
  assert.equal(provider.requests.length, pendingCalls);
  await read('openSettings("all")');
  await until(() => read('!settingsView.hidden && !workspaceLayout.checkVisibility()'));
  await read('closeFullSettings()');
  await until(() => read('document.querySelector("#answer-pending-question").checkVisibility()'));
  await read('document.querySelector("#answer-pending-question").click()');
  await until(() => field('document.hasFocus()'));
  assert.equal(await field(`document.querySelector('input[type=text][required]').value`), 'Señal del norte');
  assert.equal(await field('document.querySelector("input[value=COFFEE-MARKER]").checked'), true);
  await field(`setTimeout(() => document.querySelector('#submit').click(), 0); true`);
  await until(() => read('document.querySelector("#turns").textContent.includes("ANSWER-CONFIRMED") && !turnBusy'));
  await until(() => read('document.querySelector("#turns .processing-activity .activity-body li").dataset.toolState === "completed"'));
  assert.equal(await read('document.querySelector("#turns .processing-activity").open'), false);
  assert.equal(await read('document.querySelector("#turns .processing-activity .activity-body li[data-tool-state=completed]") !== null'), true,
    'settlement moves the ask card into collapsed processing history');
  question.close();
  assert.equal(await read('document.querySelector("#question-notice").hidden'), true);
  await ask(scoutPrompt).catch(async error => {
    throw new Error(`${error.message}; ${await read('document.querySelector("#turns").innerText.slice(-1000)')}`);
  });
  assert.equal(provider.requests.filter(isScoutRequest).length, 1, 'a real scout requested the fixture report');
  await read(`window.scoutAskFailed = false; window.ompDesktop.onFormState(update => {
    if (update.generation === owner && update.state === 'failed') window.scoutAskFailed = true;
  }); true`);
  await field(`document.querySelector('input[type=text][required]').value='After scout';
    document.querySelector('input[value=COFFEE-MARKER]').click();
    setTimeout(() => document.querySelector('#submit').click(), 0); true`);
  const outcome = await until(() => read(`window.scoutAskFailed ? 'Retry' :
    document.querySelector('#turns').textContent.includes('SCOUT-ANSWER-CONFIRMED') && !turnBusy ? 'completed' : false`));
  assert.equal(outcome, 'completed', 'the main Ask should settle without a failed acknowledgement');
  assert.equal(await read('document.querySelector("#question-notice").hidden'), true);
  assert.equal(await read('[...document.querySelectorAll("#turns [data-tool-name=ask]")].at(-1)?.dataset.toolState'), 'completed');
  question.close();
  await ask('INTERACTIVE-ASK-CANCEL');
  await field(`setTimeout(() => document.querySelector('#cancel').click(), 0); true`);
  await until(async () => !(await formTargets()).length);
  await until(() => read('!turnBusy && document.querySelector("#close-interactive-view").hidden'));
  question.close();
  await ask('INTERACTIVE-ASK-STOP');
  await field(`document.querySelector('#hide').click()`);
  await until(() => read('document.querySelector("#stop-prompt").checkVisibility() && !document.querySelector("#stop-prompt").disabled'));
  await read('document.querySelector("#stop-prompt").click()');
  await until(() => read('!turnBusy && document.querySelector("#stop-prompt").hidden && document.querySelector("#question-notice").hidden'));
  question.close();
  assert.equal(responder.asks, 4);
  const receipts = provider.requests.map(req => req.messages?.at(-1)).filter(message => message?.role === 'tool');
  assert.equal(receipts.filter(message => message.tool_call_id === scoutAskId).length, 1);
  assert.deepEqual(receipts.filter(message => q(message.content)?.includes('COFFEE-MARKER'))
    .map(message => message.tool_call_id), ['fixture-ask-1', scoutAskId]);
  assert.equal(receipts.some(message => q(message.content)?.includes('TEA-MARKER')), false);
});
