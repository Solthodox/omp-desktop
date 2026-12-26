'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');
const { newSessionDirectory } = require('../sessions/catalog/omp-metadata.cjs');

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
        [fields.find(name => /content|text/iu.test(name)) || 'content']: [
          '# Fixture Plan',
          '',
          'A proposed implementation with **clear goals**, `small code samples`, and a [reference](https://example.com/plan).',
          '',
          '## Objective',
          revision ? 'PLAN-UI-REVISION' : 'PLAN-UI-ORIGINAL',
          '',
          '## Steps',
          ...Array.from({ length: 18 }, (_, index) => `${index + 1}. Review stage ${index + 1}, preserve existing behavior, and verify the result.`),
          '',
          '### Implementation detail',
          '',
          '```js',
          'const result = await executePlan();',
          '```',
          '',
          'Literal markup stays inert: <img src=x onerror=alert(1)>',
        ].join('\n'),
      } : { [fields.find(name => /command|cmd/iu.test(name)) || 'command']: 'propose "fixture"' };
      return { message: { role: 'assistant', content: null, tool_calls: [
        { type: 'function', function: { name: target.name, arguments: JSON.stringify(args) } },
      ] }, finish_reason: 'tool_calls' };
    },
  };
}

test('actual desktop plan Markdown review renders, stays readable, and accepts fresh execution context',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let provider, display, window;
    t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally {
      try { await provider?.close(); } finally { await fixture.close(); }
    } } });
    if (!require('../installation/version-compat.cjs').supportsNativeDesktopFeatures(fixture.version)) return t.skip('Requires OMP native desktop features.');
    const project = fixture.project('plan-ui');
    fs.writeFileSync(path.join(project, 'composer-attachment.txt'), 'project file attachment');
    const responder = planModel();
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
    const xdotool = promisify(execFile);
    const xenv = { ...fixture.env, PATH: process.env.PATH, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY };
    const foregroundWindows = async () => {
      const { stdout } = await xdotool('xdotool', ['search', '--sync', '--all', '--onlyvisible', '--pid',
        String(window.pid), '--name', '^OMP desktop$'], { env: xenv, timeout: 5000 });
      return stdout.trim().split(/\s+/u);
    };
    const foregroundId = (await foregroundWindows())[0];
    assert.match(foregroundId, /^\d+$/u);
    await window.cdp.send('Page.enable');
    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000)
      .catch(async () => { throw new Error(`Fixture writer unavailable: ${await read('document.body.innerText.slice(0, 1400)')}`); });
    await until(() => read('document.querySelector("#composer-plus").disabled === false'), 10000);
    await read('document.querySelector("#composer-plus").click()');
    assert.equal(await read('document.querySelector("#add-menu").hidden'), false);
    await read('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}))');
    assert.equal(await read('document.querySelector("#add-menu").hidden'), true);
    await read('document.querySelector("#composer-plus").click()');
    await read('document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))');
    assert.equal(await read('document.querySelector("#add-menu").hidden'), true);
    await read(`document.querySelector("#composer-plus").click();
      document.querySelector('#add-menu [data-mode="plan"]').click();`);
    assert.ok((await foregroundWindows()).includes(foregroundId), 'Plan handoff keeps the native workspace window');
    await until(() => read('!document.querySelector("#active-mode").hidden && document.querySelector("#active-mode-label").textContent === "Plan mode"'), 15000);
    assert.equal(await read('document.querySelector("#active-mode").hidden'), false);
    assert.equal(await read('document.querySelector("#clear-active-mode").getAttribute("aria-label")'), 'Exit active mode');
    await read('document.querySelector("#clear-active-mode").click()');
    await until(() => read('document.querySelector("#active-mode").hidden'), 10000);
    await read(`document.querySelector('#prompt-text').value='/goal';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#prompt-text').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));`);
    await until(() => read("pendingGoalDraft === 'enter' && !goalBudgetChip.hidden"), 5000);
    assert.equal(await read('document.querySelector("#prompt-text").value'), '');
    const objective = 'Keep this project chat focused on reviewing the existing workspace and its attached project files.';
    await read(`promptText.value=${JSON.stringify(objective)};
      promptText.dispatchEvent(new Event('input',{bubbles:true}));
      promptText.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));`);
    await until(() => read(`activeMode === 'goal' && !busy && document.querySelector("#active-mode").title === ${JSON.stringify(objective)}`), 10000).catch(async error => {
      throw new Error(error.message + '; ' + await read('JSON.stringify({activeMode, activeGoalObjective, status:turnStatus.textContent, identityBlocked, pendingGoalDraft})'));
    });
    assert.equal(await read('document.querySelector("#prompt-text").value'), '');
    assert.equal(await read('document.querySelector("#prompt-text").placeholder'), `Message for goal: ${objective}`);
    await read('document.querySelector("#clear-active-mode").click()');
    await until(() => read('document.querySelector("#active-mode").hidden'), 10000);
    await read(`document.querySelector('#prompt-text').value='PRE-PLAN-CONVERSATION';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));`);
    await until(() => read('!document.querySelector("#send-prompt").disabled'));
    await read('document.querySelector("#send-prompt").click()');
    await until(() => read('turns.textContent.includes("Fixture reply.") && !turnBusy && !admitting && !identityBlocked'),
      10000).catch(async error => { throw new Error(`${error.message}; ${await read(`JSON.stringify({
        turnBusy, admitting, identityBlocked, status: turnStatus.textContent, identity: identityStatus.textContent })`)}`); });
    await read(`const editor = document.querySelector('#prompt-text'); editor.focus(); editor.value = '@';
      editor.dispatchEvent(new Event('input', { bubbles: true }));`);
    await until(() => read(`!document.querySelector("#file-mentions").hidden &&
      document.querySelector("#file-mention-results").textContent.includes("composer-attachment.txt")`), 10000);
    await read('document.querySelector("#prompt-text").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))');
    await until(() => read('document.querySelector("#prompt-text").value.includes("@\\"./composer-attachment.txt\\"")'), 5000);
    await read(`document.querySelector('#prompt-text').value='/plan';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('#prompt-text').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));`);
    await until(() => read('document.querySelector("#active-mode").hidden === false'), 10000);
    const original = await read('document.querySelector("#connection-session").textContent');
    await read(`document.querySelector('#prompt-text').value='PLAN-UI-REQUEST';
      document.querySelector('#prompt-text').dispatchEvent(new Event('input', {bubbles:true}));`);
    await until(() => read('!document.querySelector("#send-prompt").disabled'), 10000);
    await read(`document.querySelector('#send-prompt').click()`);
    await until(() => read('!document.querySelector("#plan-review-card").hidden'), 20000);
    assert.equal(await read('document.querySelector("#active-mode").hidden'), false);
    try {
      await until(() => read('!document.querySelector("#plan-review-card").hidden && document.querySelector("#plan-review-content").textContent.includes("PLAN-UI-ORIGINAL")'), 20000);
    } catch { throw new Error(`Native plan review not projected: ${await read('JSON.stringify({turn:document.querySelector("#turn-status").textContent,card:document.querySelector("#plan-review-content").textContent})')}; requests=${provider.requests.length}`); }
    // Mission Control is only a navigation surface for the live OMP review.
    const pendingPlan = await until(async () => {
      const rows = await read('window.ompDesktop.missionSnapshot().then(s=>s.rows.filter(r=>r.kind==="decision" && r.source==="plan"))');
      return rows.length === 1 && rows[0];
    }, 10000);
    const reviewOwner = await read('owner'), reviewCalls = provider.requests.length;
    const reviewText = await read('document.querySelector("#plan-review-content").textContent');
    await read('document.querySelector("#mission-nav").click()');
    const planAction = '[data-mc-row=' + JSON.stringify(pendingPlan.id) + '] [data-mc-action=reveal]';
    await until(() => read('missionRoot.checkVisibility() && document.querySelector(' + JSON.stringify(planAction) + ')?.checkVisibility()'), 10000);
    assert.doesNotMatch(await read('missionRoot.innerText'), /PLAN-UI-ORIGINAL/);
    await read('document.querySelector(' + JSON.stringify(planAction) + ').click()');
    await until(() => read(`!missionRoot.checkVisibility() && document.querySelector("#plan-review-card").checkVisibility() &&
      document.querySelector("#plan-review-content").textContent.includes("PLAN-UI-ORIGINAL")`), 10000);
    assert.equal(await read('owner'), reviewOwner, 'reveal preserves native review owner');
    assert.equal(await read('document.querySelector("#plan-review-content").textContent'), reviewText);
    assert.equal(provider.requests.length, reviewCalls, 'reveal did not choose or execute the plan');
    assert.deepEqual(await read('window.ompDesktop.missionSnapshot().then(s=>s.rows.filter(r=>r.source==="plan" && r.kind==="decision"))'), [pendingPlan]);
    await until(() => read(`[...document.querySelectorAll('#turns [data-plan-receipt]')].some(row =>
      row.querySelector('summary span')?.textContent.includes('proposed implementation'))`), 15000);
    assert.equal(await read(`document.querySelectorAll('#turns [data-plan-receipt]').length`), 1);
    assert.equal(await read(`document.querySelector("#turns [data-plan-receipt] details[open]") === null`), true);
    assert.deepEqual(await read(`(() => {
      const row = document.querySelector('#turns [data-plan-receipt]');
      return [...row.querySelectorAll('h1,h2')].map(node => node.textContent);
    })()`), ['Fixture Plan', 'Objective', 'Steps']);
    await read(`document.querySelector('#turns [data-plan-receipt] summary').click()`);
    assert.equal(await read(`document.querySelector('#turns [data-plan-receipt] details').open`), true);
    assert.equal(await read(`document.querySelector('#turns [data-plan-receipt] pre code')?.textContent`),
      'const result = await executePlan();\n');
    await read(`document.querySelector('#turns [data-plan-receipt] summary').click()`);
    assert.deepEqual(await read(`(() => {
      const content = document.querySelector('#plan-review-content');
      return {
        headings: [...content.querySelectorAll('h1,h2,h3')].map(node => [node.tagName, node.textContent]),
        paragraphs: content.querySelectorAll('p').length,
        numberedSteps: content.querySelectorAll('ol > li').length,
        code: content.querySelector('pre code')?.textContent,
        rawHtmlElements: content.querySelectorAll('img').length,
        rawHtmlText: content.textContent.includes('<img src=x onerror=alert(1)>'),
        links: [...content.querySelectorAll('a')].map(link => link.href),
      };
    })()`), {
      headings: [['H1', 'Fixture Plan'], ['H2', 'Objective'], ['H2', 'Steps'], ['H3', 'Implementation detail']],
      paragraphs: 3, numberedSteps: 18, code: 'const result = await executePlan();\n',
      rawHtmlElements: 0, rawHtmlText: true, links: ['https://example.com/plan'],
    });
    for (const viewport of [{ width: 1280, height: 1000 }, { width: 390, height: 480 }]) {
      await window.cdp.send('Emulation.setDeviceMetricsOverride', { ...viewport, deviceScaleFactor: 1, mobile: viewport.width < 520 });
      await until(() => read('document.querySelector("#plan-review-content").clientHeight > 0 && document.querySelector("#plan-review-card").checkVisibility()'));
      const layout = await read(`(() => {
        const card = document.querySelector('#plan-review-card');
        const content = document.querySelector('#plan-review-content');
        const options = document.querySelector('#plan-review-options');
        const buttons = [...options.querySelectorAll('button')].map(button => {
          const rect = button.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, height: rect.height };
        });
        return {
          cardHeight: card.getBoundingClientRect().height,
          cardBottom: card.getBoundingClientRect().bottom,
          contentScrolls: content.scrollHeight > content.clientHeight,
          optionsBottom: options.getBoundingClientRect().bottom,
          buttons,
          viewportHeight: innerHeight,
        };
      })()`);
      assert.equal(layout.contentScrolls, true, `long plan should scroll in ${viewport.height}px viewport`);
      assert.ok(layout.cardHeight > viewport.height * .4, `plan card should use available viewport at ${viewport.height}px`);
      assert.ok(layout.cardBottom <= layout.viewportHeight, `plan card must fit viewport at ${viewport.height}px`);
      assert.ok(layout.optionsBottom <= layout.viewportHeight, `approval actions must stay reachable at ${viewport.height}px`);
      assert.ok(layout.buttons.every(button => button.height > 0 && button.bottom <= layout.viewportHeight),
        `approval buttons must not be clipped at ${viewport.height}px`);
    }
    await read('document.querySelector("#expand-plan-review").click()');
    assert.equal(await read('document.querySelector("#plan-reader").open'), true);
    assert.ok(await read('document.querySelector("#plan-review-content").clientHeight > innerHeight * .5'));
    assert.equal(await read('document.querySelectorAll("#plan-review-card").length'), 1);
    await read('document.querySelector("#expand-plan-review").click()');
    assert.equal(await read('document.querySelector("#plan-reader").open'), false);
    await until(() => read('/No background tasks|verified subagent snapshot/.test(document.querySelector("#subagents-status").textContent)'), 10000);
    assert.match(await read('document.querySelector("#subagents-status").textContent'), /No background tasks|verified subagent snapshot/);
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
    assert.equal(await read('document.querySelector("#active-mode").hidden'), false, 'revising keeps Plan active');
    responder.approve();
    await read('document.querySelector("#plan-review-options [data-choice=execute]").click()');
    await until(() => read(`[...document.querySelectorAll('#turns [data-plan-receipt][data-role=user]')].some(row =>
      row.querySelector('.message-body')?.textContent === 'Yes, implement it')`), 15000);
    await until(() => read('document.querySelector("#plan-review-card").hidden && document.querySelector("#turns").textContent.includes("PLAN-UI-EXECUTED")'), 20000);
    await until(() => read('window.ompDesktop.missionSnapshot().then(s=>!s.rows.some(r=>r.source==="plan" && r.kind==="decision"))'), 10000);
    assert.equal(await read('document.querySelector("#active-mode").hidden'), true, 'approved execution left Plan mode');
    assert.equal(await read('document.querySelector("#prompt-text").placeholder'), 'Message…');
    await until(() => read(`document.querySelector('#connection-session').textContent !== ${JSON.stringify(original)}`), 10000);
    const executionId = await read('document.querySelector("#connection-session").textContent');
    await read('document.querySelector("#session-usage").click()');
    await until(() => read(`document.querySelector('#session-info-body [data-usage=id]')?.textContent === ${JSON.stringify(executionId)}`), 10000)
      .catch(async () => { throw new Error(`Execution usage unavailable: ${await read('document.querySelector("#session-info-dialog").innerText')}`); });
    assert.equal(await read('document.querySelector("[data-usage=capacity]").textContent'), '8,192');
    assert.match(await read('document.querySelector("#session-usage").textContent'), /%\/8\.2K · \$0\.00/);
    assert.equal(await read('document.querySelector("[data-usage=surface]").textContent'), 'Interactive OMP');
    assert.equal(provider.requests.some(request => JSON.stringify(request.messages).includes('PLAN-UI-REVISION')), true);
    const execution = provider.requests.find(request => JSON.stringify(request.messages).includes('Plan approved.'));
    assert.ok(execution && !/PLAN-UI-REQUEST|PRE-PLAN-CONVERSATION/.test(JSON.stringify(execution.messages)),
      'fresh execution does not send earlier messages back to the model');
    await window.close();
    const beforeReopen = provider.requests.length;
    const group = `#sessions [data-session-group=${JSON.stringify(project)}]`;
    const session = `#sessions [data-session-id=${JSON.stringify(executionId)}]`;
    async function reopenExecution() {
      window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
        DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: project });
      await until(() => read(`!!document.querySelector(${JSON.stringify(group)}) && !!canNavigate()`));
      await read(`if (document.querySelector(${JSON.stringify(group)}).ariaExpanded === 'false')
        document.querySelector(${JSON.stringify(group)}).click()`);
      await read(`document.querySelector(${JSON.stringify(session)}).click()`);
      await until(() => read(`!busy && !connected && selected?.id === ${JSON.stringify(executionId)} &&
        document.querySelector('#turns').textContent.includes("PLAN-UI-EXECUTED")`));
    }
    await reopenExecution();
    const timeline = await read('document.querySelector("#turns").textContent');
    const markers = ['PRE-PLAN-CONVERSATION', 'PLAN-UI-REQUEST', 'Fixture Plan', 'Yes, implement it',
      'OMP started execution with fresh context.', 'PLAN-UI-EXECUTED'];
    assert.deepEqual(markers.map(marker => timeline.indexOf(marker)).filter(index => index >= 0).sort((a, b) => a - b),
      markers.map(marker => timeline.indexOf(marker)), 'the reopened transcript contains the complete ordered Plan handoff');
    assert.equal(await read(`document.querySelectorAll('#turns [data-plan-receipt$=":preview"]').length`), 2);
    assert.deepEqual(await read(`Array.from(document.querySelectorAll('#turns > [data-role=user][data-plan-receipt$=":decision:execute"]'),
      row => [row.checkVisibility(), row.querySelector('.message-body').textContent])`), [[true, 'Yes, implement it']]);
    assert.equal(await read(`document.querySelectorAll('#turns .edit-resend-action').length`), 0,
      'earlier-session prompts cannot branch the execution journal');
    await window.close();
    const { directory } = await newSessionDirectory({
      cwd: project, profile: { mode: 'default' }, version: fixture.version, env: fixture.env,
    });
    const source = fs.readdirSync(directory).find(name => name.endsWith(`_${original}.jsonl`));
    assert.ok(source, 'the fixture recorded its planning source');
    fs.renameSync(path.join(directory, source), path.join(directory, `${source}.hidden`));
    await reopenExecution();
    assert.deepEqual(await read(`Array.from(document.querySelectorAll('#turns > [data-plan-receipt^="native-plan:"]'),
      row => [row.dataset.role, row.dataset.planReceipt.split(':').at(-1), row.checkVisibility()])`),
    [['notice', 'preview', true], ['notice', 'approval', true]]);
    assert.equal(await read(`document.querySelector('#turns [data-plan-receipt$=":approval"] .message-body').textContent`), 'Plan approved');
    assert.equal(await read(`document.querySelector('#turns').textContent.includes('Yes, implement it')`), false);
    assert.equal(provider.requests.length, beforeReopen, 'reopening does not start a model turn');
  });
