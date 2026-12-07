'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
function planModel() {
  const stages = new Map();
  let approved = false;
  return {
    approve() { approved = true; },
    respond(body) {
      if (approved) return { message: { role: 'assistant', content: 'PLAN-UI-EXECUTED' } };
      const text = JSON.stringify(body.messages || []);
      if (!text.includes('PLAN-UI-REQUEST')) return { message: { role: 'assistant', content: 'Fixture reply.' } };
      const revision = text.includes('PLAN-UI-REVISION') ? 1 : 0;
      const stage = stages.get(revision) || 0;
      stages.set(revision, stage + 1);
      const tools = (body.tools || []).map(item => item.function || item);
      const target = tools.find(tool => tool.name === (stage === 0 ? 'write' : 'bash'));
      if (!target) return { message: { role: 'assistant', content: 'Fixture tool unavailable.' } };
      const fields = Object.keys(target.parameters?.properties || {});
      const args = stage === 0 ? {
        [fields.find(name => /path|file/iu.test(name)) || 'path']: 'local://fixture-plan.md',
        [fields.find(name => /content|text/iu.test(name)) || 'content']: `# Fixture Plan\n\n${revision ? 'PLAN-UI-REVISION' : 'PLAN-UI-ORIGINAL'}\n`,
      } : { [fields.find(name => /command|cmd/iu.test(name)) || 'command']: 'propose "fixture"' };
      return { message: { role: 'assistant', content: null, tool_calls: [
        { type: 'function', function: { name: target.name, arguments: JSON.stringify(args) } },
      ] }, finish_reason: 'tool_calls' };
    },
  };
}

test('actual desktop plan card revises in OMP and accepts a fresh execution context',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let provider, display, window;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally {
      try { await provider?.close(); } finally { await fixture.close(); }
    } } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    const responder = planModel();
    provider = await createPlanProvider({ respond: responder.respond });
    const planAgent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port));
    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(planAgent, 'models.yml'), path.join(agent, 'models.yml'));
    fs.writeFileSync(path.join(agent, 'config.yml'), `${fs.readFileSync(path.join(planAgent, 'config.yml'), 'utf8')}setupVersion: 3\n`);
    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('plan-ui') });
    const read = source => window.evaluate(source);
    await window.cdp.send('Page.enable');
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await until(() => read('document.querySelector("#plan-mode").disabled === false'), 10000);
    const clickPlan = read('document.querySelector("#plan-mode").click()');
    const dialog = await until(() => window.events.find(event => event.method === 'Page.javascriptDialogOpening'), 5000);
    assert.match(dialog.message, /separate new Plan chat/i);
    await window.cdp.send('Page.handleJavaScriptDialog', { accept: true });
    await clickPlan;
    await until(() => read('document.querySelector("#plan-mode").getAttribute("aria-pressed") === "true"'), 15000);
    const original = await read('document.querySelector("#connection-session").textContent');
    await read(`document.querySelector('#prompt-text').value='PLAN-UI-REQUEST';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input', {bubbles:true}));
      document.querySelector('#send-prompt').click();`);
    try {
      await until(() => read('!document.querySelector("#plan-review-card").hidden && document.querySelector("#plan-review-content").textContent.includes("PLAN-UI-ORIGINAL")'), 20000);
    } catch { throw new Error(`Native plan review not projected: ${await read('JSON.stringify({turn:document.querySelector("#turn-status").textContent,card:document.querySelector("#plan-review-content").textContent})')}; requests=${provider.requests.length}`); }
    await read('document.querySelector("#tab-subagents").click()');
    await until(() => read('document.querySelector("#subagents-status").textContent.includes("embedded OMP Agent Hub")'), 5000);
    assert.equal(await read('document.querySelector("#plan-review-options [data-choice=execute]")?.disabled'), false);
    assert.equal(await read('document.querySelector("#plan-review-options [data-choice=compact]")?.disabled'), false);
    await read('document.querySelector("#plan-review-options [data-choice=refine]").click()');
    try { await until(() => read('document.querySelector(".plan-feedback-dialog")?.open === true'), 3000); }
    catch {
      throw new Error(`Feedback dialog did not open: ${await read(`JSON.stringify({
        count: document.querySelectorAll('.plan-feedback-dialog').length,
        open: document.querySelector('.plan-feedback-dialog')?.open,
        refine: document.querySelector('#plan-review-options [data-choice=refine]')?.disabled,
        planStatus: document.querySelector('#plan-review-status')?.textContent,
        appDialog: document.querySelector('#omp-settings-dialog')?.open,
      })`)}`);
    }
    await read(`document.querySelector('.plan-feedback-dialog textarea').value='PLAN-UI-REVISION';
      document.querySelector('.plan-feedback-dialog textarea').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('.plan-feedback-dialog button[type=submit]').click();`);
    await until(() => read('document.querySelector("#plan-review-content").textContent.includes("PLAN-UI-REVISION") && !document.querySelector("#plan-review-options [data-choice=execute]")?.disabled'), 20000);
    responder.approve();
    await read('document.querySelector("#plan-review-options [data-choice=execute]").click()');
    await until(() => read('document.querySelector("#plan-review-card").hidden && document.querySelector("#turns").textContent.includes("PLAN-UI-EXECUTED")'), 20000);
    await until(() => read(`document.querySelector('#connection-session').textContent !== ${JSON.stringify(original)}`), 10000);
    assert.equal(provider.requests.some(request => JSON.stringify(request.messages).includes('PLAN-UI-REVISION')), true);
  });
