const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('real ask tool shows an isolated form; submit reaches the model and cancel does not submit defaults',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 60000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let display, app, question;
    t.after(async () => { try { question?.close(); await app?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
    fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
    display = await privateDisplay(fixture.root, fixture.env);
    const diagnostics = [];
    app = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: fixture.project('ask') }, line => {
        if (line.includes('exceptionDetails') || line.includes('Error:')) diagnostics.push(line.slice(0, 3000));
      });
    const targets = async () => (await (await fetch(`http://127.0.0.1:${app.debugPort}/json/list`)).json()).filter(item => item.url.endsWith('/tools/form.html'));
    const ask = async () => {
      await app.evaluate(`document.querySelector('#prompt-text').value='fixture ask form';
        document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#send-prompt').click()`);
      const target = await until(async () => (await targets())[0]);
      question = await connect(target.webSocketDebuggerUrl);
      await until(async () => (await question.send('Runtime.evaluate', {expression: 'document.querySelector("#submit")?.disabled === false'})).result.value);
    };
    await until(() => app.evaluate('!document.querySelector("#prompt-text").disabled')).catch(async error => {
      throw new Error(`${error.message}: ${await app.evaluate('document.body.innerText.slice(-800)')} ${diagnostics.slice(-3)}`);
    });
    await ask();
    const evaluate = async expression => (await question.send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
    assert.equal(await evaluate('!!window.ompDesktop || !!document.querySelector("#fields img")'), false);
    assert.match(await evaluate('document.querySelector("#fields").innerText'), /Choose a drink/);
    await evaluate(`document.querySelector('input[value=coffee]').click(); document.querySelector('input[type=number]').value=2; document.querySelector('#hide').click()`);
    await until(() => app.evaluate('document.querySelector("#answer-pending-question").checkVisibility()'));
    assert.equal(fixture.server.toolReceipts.length, 0, 'returning to chat does not submit the question');
    await app.evaluate('document.querySelector("#answer-pending-question").click()');
    await until(() => evaluate('document.hasFocus()'));
    assert.equal(await evaluate('document.querySelector("input[value=coffee]").checked'), true);
    await evaluate(`setTimeout(() => document.querySelector('#submit').click(), 0); true`);
    await until(() => fixture.server.toolReceipts.some(item => item.prompt === 'fixture ask form'));
    const [result] = fixture.server.toolReceipts;
    assert.match(result.content, /"drink":\s*"coffee"/);
    assert.match(result.content, /"cups":\s*2/);
    await until(() => app.evaluate('document.querySelector("#question-notice").hidden'));
    question.close(); question = null;
    await until(() => app.evaluate('!cannotSwitch() && !document.querySelector("#prompt-text").disabled'));
    await ask();
    await evaluate(`setTimeout(() => document.querySelector('#cancel').click(), 0); true`);
    await until(async () => !(await targets()).length);
    await until(() => app.evaluate('!turnBusy && !dialogWaiting'));
    assert.equal(fixture.server.toolReceipts.filter(item => item.content.includes('User answers:')).length, 1);
  });
