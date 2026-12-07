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
test('real child appears in collapsed workspace activity and opens its scoped detail panel',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let provider, display, window, delegated = false;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally {
      try { await provider?.close(); } finally { await fixture.close(); }
    } } });
    if (fixture.version !== '19.4.7') return t.skip('Requires standalone OMP 19.4.7.');
    provider = await createPlanProvider({ respond: async body => {
      const messages = JSON.stringify(body.messages || []);
      if (messages.includes('SCOUT-UI-ASSIGNMENT') && !messages.includes('LAUNCH-UI-CHILD')) {
        await new Promise(resolve => setTimeout(resolve, 800));
        return { message: { role: 'assistant', content: 'SCOUT-UI-RESULT' } };
      }
      if (!messages.includes('LAUNCH-UI-CHILD') || delegated)
        return { message: { role: 'assistant', content: 'PARENT-UI-RESULT' } };
      const tools = (body.tools || []).map(item => item.function || item);
      const tool = tools.find(item => item.name === 'task');
      if (!tool) return { message: { role: 'assistant', content: 'Task tool unavailable.' } };
      delegated = true;
      return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function',
        function: { name: 'task', arguments: JSON.stringify({
          context: 'Disposable UI activity fixture. No external files.',
          tasks: [{ name: 'FixtureScout', agent: 'scout', task: 'Read and report SCOUT-UI-ASSIGNMENT. Do not edit files.',
            solutionSpace: 'one read-only fixture report' }],
        }) } }] }, finish_reason: 'tool_calls' };
    } });
    const agent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port));
    const defaultAgent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(defaultAgent, { recursive: true });
    fs.copyFileSync(path.join(agent, 'models.yml'), path.join(defaultAgent, 'models.yml'));
    fs.writeFileSync(path.join(defaultAgent, 'config.yml'), `${fs.readFileSync(path.join(agent, 'config.yml'), 'utf8')}setupVersion: 3\n`);
    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('subagents-ui') });
    const read = source => window.evaluate(source);
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await read('document.querySelector("#toggle-workspace").click()');
    await read(`document.querySelector('#prompt-text').value='LAUNCH-UI-CHILD: Have a scout report independently.';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#send-prompt').click();`);
    try { await until(() => read('document.querySelectorAll("#activity-list li").length === 1'), 15000); }
    catch { throw new Error(`Live child did not reach the floating card: ${await read('JSON.stringify({status:document.querySelector("#subagents-status").textContent,float:document.querySelector("#activity-popover").textContent})')}; requests=${provider.requests.length}`); }
    if (await read('document.querySelector("#activity-popover").hidden')) await read('document.querySelector("#activity-trigger").click()');
    const insideTimeline = () => read(`(() => {
      const card = document.querySelector('#activity-popover').getBoundingClientRect();
      const timeline = document.querySelector('.timeline').getBoundingClientRect();
      return card.width > 0 && card.height > 0 && card.left >= timeline.left && card.right <= timeline.right &&
        card.top >= timeline.top && card.bottom <= document.querySelector('.composer').getBoundingClientRect().top;
    })()`);
    assert.equal(await insideTimeline(), true);
    assert.match(await read('document.querySelector("#activity-popover").textContent'), /FixtureScout|SCOUT-UI-ASSIGNMENT/);
    await read('document.querySelector("#activity-list button").click()');
    await until(() => read('document.querySelector("#toggle-workspace").getAttribute("aria-expanded") === "true" && document.querySelector("#tab-subagents").getAttribute("aria-selected") === "true" && !document.querySelector("#subagent-detail").hidden'), 10000);
    assert.match(await read('document.querySelector("#subagent-task").textContent'), /SCOUT-UI-ASSIGNMENT/);
    await until(() => read('!document.querySelector("#subagent-result").hidden && document.querySelector("#subagent-result").textContent.includes("SCOUT-UI-RESULT")'), 15000);
    await until(() => read('document.querySelector("#subagent-transcript").textContent.includes("SCOUT-UI-RESULT")'), 15000);
    assert.equal(await read('document.querySelector("#activity-popover").hidden'), true);
    await window.cdp.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 640, deviceScaleFactor: 1, mobile: false });
    await until(() => read('document.querySelector("#toggle-workspace").ariaExpanded === "false" && document.querySelector("#activity-trigger").checkVisibility()'));
    await read('document.querySelector("#activity-trigger").click()');
    assert.equal(await insideTimeline(), true);
    await read('document.querySelector(".activity-dismiss").click()');
    assert.equal(await read('document.activeElement.id'), 'activity-trigger');
    assert.equal(delegated, true);
  });
