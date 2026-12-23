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
    let provider, display, window, delegated = false, waited = false;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally {
      try { await provider?.close(); } finally { await fixture.close(); }
    } } });
    if (!require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version)) return t.skip('Requires OMP native desktop features.');
    provider = await createPlanProvider({ respond: async body => {
      const messages = JSON.stringify(body.messages || []);
      if (messages.includes('SCOUT-UI-ASSIGNMENT') && !messages.includes('LAUNCH-UI-CHILD')) {
        await new Promise(resolve => setTimeout(resolve, 800));
        return { message: { role: 'assistant', content: 'SCOUT-UI-RESULT' } };
      }
      if (messages.includes('FOLLOW-UP-AFTER-CHILDREN'))
        return { message: { role: 'assistant', content: 'PARENT-FOLLOW-UP-RESULT' } };
      const tools = (body.tools || []).map(item => item.function || item);
      if (delegated && !waited && messages.includes('LAUNCH-UI-CHILD') &&
          body.tools?.some(item => (item.function || item).name === 'wait')) {
        waited = true;
        return { message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-ui-wait', type: 'function',
          function: { name: 'wait', arguments: JSON.stringify({ i: 'Waiting for fixture scouts' }) } }] }, finish_reason: 'tool_calls' };
      }
      if (!messages.includes('LAUNCH-UI-CHILD') || delegated)
        return { message: { role: 'assistant', content: 'PARENT-UI-RESULT [Source](https://example.com/ui-fixture)' } };
      const tool = tools.find(item => item.name === 'task');
      if (!tool) return { message: { role: 'assistant', content: 'Task tool unavailable.' } };
      delegated = true;
      return { message: { role: 'assistant', content: null, tool_calls: [{ type: 'function',
        function: { name: 'task', arguments: JSON.stringify({
          context: 'Disposable UI activity fixture. No external files.',
          tasks: [
            { name: 'FixtureScout', agent: 'scout', task: 'Read and report SCOUT-UI-ASSIGNMENT. Do not edit files.',
              solutionSpace: 'one read-only fixture report' },
            { name: 'FixtureAuditor', agent: 'scout', task: 'Independently verify SCOUT-UI-ASSIGNMENT. Do not edit files.',
              solutionSpace: 'one read-only fixture report' },
          ],
        }) } }] }, finish_reason: 'tool_calls' };
      } });
    const agent = writeModelFixture(fixture.root, Number(new URL(provider.baseUrl).port));
    const defaultAgent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(defaultAgent, { recursive: true });
    fs.copyFileSync(path.join(agent, 'models.yml'), path.join(defaultAgent, 'models.yml'));
    fs.writeFileSync(path.join(defaultAgent, 'config.yml'), `${fs.readFileSync(path.join(agent, 'config.yml'), 'utf8')}setupVersion: 3\n`);
    const project = fixture.project('subagents-ui');
    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: project });
    const read = source => window.evaluate(source);
    try { await until(() => read('!document.querySelector("#new-chat").disabled'), 30000); }
    catch { throw new Error(`CLI did not enable new chat: ${await read('document.body.innerText.slice(0,1200)')}`); }
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await read('document.querySelector("#toggle-workspace").click()');
    await read(`document.querySelector('#prompt-text').value='LAUNCH-UI-CHILD: Have a scout report independently.';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#send-prompt').click();`);
    try { await until(() => read('document.querySelectorAll("#activity-list li").length === 2'), 15000); }
    catch { throw new Error(`Live children did not reach the floating card: ${await read('JSON.stringify({status:document.querySelector("#subagents-status").textContent,float:document.querySelector("#activity-popover").textContent})')}; requests=${provider.requests.length}`); }
    await until(() => read('document.querySelectorAll("#activity-summary .activity-reference").length >= 2'), 15000);
    assert.equal(await read('[...document.querySelectorAll("#activity-list .activity-row")].every(row => row.textContent.includes("SCOUT-UI-ASSIGNMENT") && row.getAttribute("aria-label").includes("SCOUT-UI-ASSIGNMENT"))'), true,
      'floating child rows expose their task to sighted and assistive-technology users');
    await window.cdp.send('Emulation.setDeviceMetricsOverride', { width: 760, height: 640, deviceScaleFactor: 1, mobile: false });
    await until(() => read('document.querySelector("#activity-trigger").checkVisibility()'));
    if (await read('document.querySelector("#activity-popover").hidden')) await read('document.querySelector("#activity-trigger").click()');
    const insideTimeline = () => read(`(() => {
      const card = document.querySelector('#activity-popover').getBoundingClientRect();
      const timeline = document.querySelector('.timeline').getBoundingClientRect();
      return card.width > 0 && card.height > 0 && card.left >= timeline.left && card.right <= timeline.right &&
        card.top >= timeline.top && card.bottom <= document.querySelector('.composer').getBoundingClientRect().top;
    })()`);
    assert.equal(await insideTimeline(), true);
    const names = selector => read(`Array.from(document.querySelectorAll(${JSON.stringify(selector)}), title => title.textContent).sort()`);
    const handles = ['FixtureAuditor', 'FixtureScout'];
    assert.deepEqual(await names('#activity-list button strong'), handles);
    await read('document.querySelector("#activity-agents > summary").click()');
    assert.equal(await read('document.querySelector("#activity-list .activity-row").checkVisibility()'), false);
    await read('subagentsView.show(); publishActivitySummary({});');
    await until(() => read('document.querySelectorAll("#activity-list .activity-row").length === 2'));
    assert.equal(await read('document.querySelector("#activity-agents").open'), false,
      'roster and summary refreshes preserve a collapsed Agents section');
    await read('document.querySelector("#activity-agents > summary").click()');
    assert.equal(await read('document.querySelector("#activity-agents").open'), true);
    assert.equal(await read('document.querySelector("#activity-list .activity-row").checkVisibility()'), true);
    assert.equal(await read('new Set([...document.querySelectorAll("#activity-list .activity-row")].map(row => row.style.getPropertyValue("--agent-color"))).size'), 2);
    assert.equal(await read('document.querySelectorAll("#activity-summary .activity-reference").length >= 2'), true);
    assert.equal(await read(`(() => {
      const popover = document.querySelector('#activity-popover').getBoundingClientRect();
      const child = document.querySelector('#activity-list').getBoundingClientRect();
      const reference = document.querySelector('#activity-summary .activity-reference').getBoundingClientRect();
      return child.top >= popover.top && child.bottom <= popover.bottom &&
        reference.top >= popover.top && reference.bottom <= popover.bottom;
    })()`), true);
    assert.equal(await read('document.querySelector("#activity-list").getBoundingClientRect().top < document.querySelector("#activity-summary").getBoundingClientRect().top'), true);
    await read(`[...document.querySelectorAll("#activity-list .activity-row")].find(row => row.textContent.includes("Read and report")).click()`);
    await until(() => read('[...document.querySelectorAll(".subagent-detail .subagent-task")].some(task => task.textContent.includes("Read and report"))'), 10000);
    await read('document.querySelector("#workspace-new-tab").click(); document.querySelector("[data-workspace-tool=subagents]").click()');
    await until(() => read('document.querySelectorAll("#subagents-list .subagent-row").length === 2'), 10000);
    await read(`[...document.querySelectorAll("#subagents-list .subagent-row")].find(row => row.textContent.includes("Independently verify")).click()`);
    await until(() => read('document.querySelectorAll(".subagent-detail").length === 2'), 10000);
    const taskTexts = () => read('Array.from(document.querySelectorAll(".subagent-detail .subagent-task"), node => node.textContent)');
    assert.equal((await taskTexts()).filter(task => task.includes("Read and report")).length, 1);
    assert.equal((await taskTexts()).filter(task => task.includes("Independently verify")).length, 1);
    await read(`[...document.querySelectorAll("#subagents-list .subagent-row")].find(row => row.textContent.includes("Read and report")).click()`);
    await until(() => read('document.querySelectorAll(".subagent-detail").length === 2'), 10000);
    assert.equal((await taskTexts()).filter(task => task.includes("Read and report")).length, 1,
      'opening the same child from the roster focuses its existing detail tab');
    await until(() => read('[...document.querySelectorAll(".subagent-detail .subagent-result")].some(node => !node.hidden && node.textContent.includes("SCOUT-UI-RESULT"))'), 15000);
    await until(() => read('[...document.querySelectorAll(".subagent-detail .subagent-transcript")].some(node => node.textContent.includes("SCOUT-UI-RESULT"))'), 15000);
    await until(() => read('[...document.querySelectorAll("#activity-list .agent-status")].every(row => /completed/.test(row.textContent))'), 10000);
    const keptTerminalRows = await read(`const verifiedHandle = writerPanelHandle;
      writerPanelHandle = undefined;
      setPanelScope({ handle: undefined });
      const retainedCount = document.querySelectorAll('#activity-list li').length;
      writerPanelHandle = verifiedHandle;
      setPanelScope({ handle: verifiedHandle });
      retainedCount;`);
    assert.equal(keptTerminalRows, 2,
      'same-session identity checks must retain terminal rows during the unavailable interval');
    await until(() => read('document.querySelectorAll("#subagents-list button").length === 2'), 10000);
    await read(`document.querySelector('#prompt-text').value='FOLLOW-UP-AFTER-CHILDREN';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#send-prompt').click();`);
    try {
      await until(() => read(`document.querySelector("#turns").textContent.includes("PARENT-FOLLOW-UP-RESULT") &&
        !turnBusy`), 15000);
    } catch (error) {
      throw new Error(`${error.message}: ${await read(`JSON.stringify({
        turns: document.querySelector("#turns").textContent,
        status: document.querySelector("#turn-status").textContent,
        connection: document.querySelector("#connection-status").textContent,
        prompt: document.querySelector("#prompt-text").value,
        sendDisabled: document.querySelector("#send-prompt").disabled
      })`)}; requests=${provider.requests.length}`);
    }
    await read('document.querySelector("#tab-subagents").click()');
    await until(() => read('document.querySelectorAll("#subagents-list button").length === 2'), 10000);
    assert.equal(await read('[...document.querySelectorAll("#activity-list .agent-status")].every(row => /completed/.test(row.textContent))'), true);
    assert.equal(await read('document.querySelector(".subagent-detail .subagent-stop").hidden'), true);
    assert.equal(await read('document.querySelector("#activity-popover").hidden'), true);
    await read('document.querySelector("#toggle-workspace").click()');
    await until(() => read('document.querySelector("#toggle-workspace").ariaExpanded === "false" && document.querySelector("#activity-trigger").checkVisibility()'));
    await read('document.querySelector("#activity-trigger").click()');
    assert.equal(await insideTimeline(), true);
    assert.equal(await read('[...document.querySelectorAll("#activity-list .activity-row")].every(row => row.textContent.includes("SCOUT-UI-ASSIGNMENT") && row.getAttribute("aria-label").includes("completed"))'), true,
      'finished child tasks remain available with accessible detail in the floating menu');
    await read('document.querySelector(".activity-dismiss").click()');
    assert.equal(await read('document.activeElement.id'), 'activity-trigger');
    await read('document.querySelector("#activity-trigger").click()');
    await read('document.querySelector("#activity-list .activity-row").click()');
    await until(() => read('[...document.querySelectorAll(".subagent-detail .subagent-result")].some(node => !node.hidden && node.textContent.includes("SCOUT-UI-RESULT"))'), 10000);
    await read(`(() => {
      const detail = [...document.querySelectorAll(".subagent-detail")]
        .find(node => node.querySelector(".subagent-task").textContent.includes("Read and report"));
      const tab = document.getElementById(detail.parentElement.getAttribute("aria-labelledby"));
      tab.parentElement.querySelector(".workspace-tab-close").click();
    })()`);
    await until(() => read(`document.querySelectorAll(".subagent-detail").length === 1 &&
      document.querySelector(".subagent-detail .subagent-task").textContent.includes("Independently verify")`), 10000);
    assert.equal(await read('[...document.querySelectorAll("#activity-list .agent-status")].every(row => /completed/.test(row.textContent))'), true,
      'closing a detail tab leaves the child running state untouched');
    assert.equal(waited, true, 'the installed OMP wait tool ran');
    assert.equal(await read(`[...document.querySelectorAll('#turns [data-tool-name=wait] .tool-child-outcome')]
      .some(row => row.querySelector('.tool-child-name').textContent.startsWith('Fixture') &&
        row.querySelector('.tool-child-state').textContent === 'done' &&
        row.querySelector('.tool-child-time').textContent.endsWith('s'))`), true);
    const session = await read('document.querySelector("#connection-session").textContent');
    await window.close();
    const other = await fixture.seedChat(fixture.project('unrelated'), { profileName: 'default', text: 'Independent chat.' });
    const requestCount = provider.requests.length;
    window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: project });
    async function openSaved(cwd, id) {
      const group = `#sessions [data-session-group=${JSON.stringify(cwd)}]`;
      const chat = `#sessions [data-session-id=${JSON.stringify(id)}]`;
      await until(() => read(`!!document.querySelector(${JSON.stringify(group)}) && !!canNavigate()`));
      await read(`if (document.querySelector(${JSON.stringify(group)}).ariaExpanded === 'false')
        document.querySelector(${JSON.stringify(group)}).click()`);
      await read(`document.querySelector(${JSON.stringify(chat)}).click()`);
      await until(() => read(`!busy && !connected && selected?.id === ${JSON.stringify(id)} &&
        document.querySelector('#connection-status').textContent.includes('Viewing saved conversation')`));
    }
    await openSaved(project, session);
    await read('document.querySelector("#workspace-new-tab").click(); document.querySelector("[data-workspace-tool=subagents]").click()');
    await until(() => read(`document.querySelectorAll('#subagents-list button').length === 2 &&
      document.querySelectorAll('#activity-list button').length === 2`));
    assert.deepEqual(await names('#subagents-list button strong'), handles);
    assert.deepEqual(await names('#activity-list button strong'), handles);
    assert.equal(await read(`[...document.querySelectorAll('#activity-list .agent-status')]
      .every(row => row.textContent.startsWith('completed'))`), true);
    assert.equal(await read(`!!document.querySelector('#turns [data-tool-name=wait] .tool-child-outcome')`), true);
    if (await read('document.querySelector("#toggle-workspace").ariaExpanded === "true"')) {
      await read('document.querySelector("#toggle-workspace").click()');
    }
    if (await read('document.querySelector("#activity-popover").hidden')) await read('document.querySelector("#activity-trigger").click()');
    await read('document.querySelector("#activity-list button").click()');
    await until(() => read(`!!document.querySelector('.subagent-detail') &&
      document.querySelector('.subagent-detail .subagent-stop').hidden &&
      document.querySelector('.subagent-detail .subagent-steer-form').hidden`));
    await openSaved(other.cwd, other.id);
    assert.equal(await read('document.querySelectorAll("#subagents-list button, #activity-list button").length'), 0);
    assert.equal(provider.requests.length, requestCount, 'saved previews do not prompt the model or relaunch subagents');
    assert.equal(delegated, true);
  });
