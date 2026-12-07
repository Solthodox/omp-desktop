'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { test } = require('node:test');
const { once } = require('node:events');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
test('live RPC preserves tool intent, public reasoning, and settled history', {
  skip: process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp || process.platform !== 'linux', timeout: 70000,
}, async t => {
  const f = await createResumeFixture(omp);
  let ui, display, running, marker, stage = 0;
  const cwd = f.project('stream-phases');
  fs.writeFileSync(path.join(cwd, 'intent-private.txt'), 'Authorization: Bearer PRIVATE_TOOL_RESULT');
  const server = http.createServer(async (req, res) => {
    const body = []; for await (const piece of req) body.push(piece);
    if (req.method !== 'POST') { res.writeHead(404).end(); return; }
    const request = JSON.parse(Buffer.concat(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'phase-fixture', object: 'chat.completion.chunk', created: 1, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const finish = finish_reason => { send({}, finish_reason || 'stop'); res.end('data: [DONE]\n\n'); };
    if (stage < 2 && marker && JSON.stringify(request.messages).includes(marker)) {
      running = { send, finish, stage: ++stage }; res.flushHeaders();
    } else { send({role: 'assistant', content: 'Auxiliary response.'}); finish(); }
  });
  t.after(async () => { server.closeAllConnections(); server.close(); try { await ui?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const agent = writeModelFixture(f.root, server.address().port, { reasoningModel: 'reasoning-fixture' });
  fs.writeFileSync(path.join(agent, 'config.yml'), 'setupVersion: 3\nmodelRoles:\n  default: localfixture/reasoning-fixture\n');
  display = await privateDisplay(f.root, f.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(f.root, omp, f.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate;
  await ui.cdp.send('Page.enable');
  await until(() => read('connected && !cannotSwitch()'));
  for (const surface of ['rpc']) {
    marker = `PHASE-CHECK-${surface}`; running = undefined; stage = 0;
    await read(`document.querySelector('#prompt-text').value=${JSON.stringify(marker)}; document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#send-prompt').click()`);
    await until(() => running?.stage === 1);
    const phase = () => read('document.querySelector("#turns .activity-row:last-of-type .activity-title")?.textContent || [...document.querySelectorAll("#turns .activity-title")].at(-1)?.textContent');
    assert.match(await phase(), /^Waiting/u);
    running.send({ tool_calls: [{ index: 0, id: `intent-tool-${surface}`, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 8; cat intent-private.txt',
        i: 'Reviewing settings scope' }) } }] });
    running.finish('tool_calls');
    await until(async () => await phase() === 'Reviewing settings scope', 10000).catch(async error => {
      throw new Error(`${surface}: intent did not reach the live status; stage=${stage}; phase=${await phase()}; timeline=${await read('document.querySelector("#turns").textContent')}`);
    });
    assert.notEqual(await phase(), 'Thinking', 'a tool call does not invent a reasoning phase');
    const latestActivity = 'document.querySelectorAll("#turns .activity-row")[document.querySelectorAll("#turns .activity-row").length - 1]';
    const liveTool = `${latestActivity}.querySelector(".live-tool")`;
    await until(() => read(`${liveTool}?.querySelector(":scope > summary")?.textContent`));
    assert.match(await read(`${liveTool}.querySelector(":scope > summary").textContent`), /bash/i);
    assert.equal(await read(`${liveTool}.open`), false, 'the current tool starts as one compact expandable line');
    await read(`${liveTool}.querySelector(":scope > summary").click()`);
    await until(() => read(`${liveTool}.querySelector(".tool-card-presenter")`));
    assert.ok(await read(`${liveTool}.querySelector(".tool-card-details")`),
      'expanding the current line reveals its full tool card');
    await until(() => read(`${latestActivity}.textContent.includes("Sensitive preview withheld.")`), 10000);
    assert.equal(await read(`${latestActivity}.textContent.includes("PRIVATE_TOOL_RESULT")`), false,
      'credential-bearing tool output is refused in the live timeline');
    await until(() => running?.stage === 2, 15000);
    running.send({ role: 'assistant', reasoning_content: 'PRIVATE-REASONING-FIXTURE' });
    await until(async () => await phase() === 'Thinking', 6000).catch(async () => { throw new Error(`${surface}: expected Thinking, got ${await phase()}`); });
    assert.equal(await read('document.body.textContent.includes("PRIVATE-REASONING-FIXTURE")'), false);
    running.send({ content: `Visible response ${surface}.` });
    await until(async () => await phase() === 'Responding', 6000).catch(async () => { throw new Error(`${surface}: expected Responding, got ${await phase()}`); });
    assert.equal(await read(`document.querySelector('#turns').textContent.includes('Visible response ${surface}.')`), true);
    running.finish();
    await until(() => read('!turnBusy && !cannotSwitch()'), 15000);
    assert.equal(await read('document.querySelector("#turns .processing-activity").open'), false,
      'settled processing history is collapsed by default');
    assert.equal(await read('document.querySelectorAll("#turns .processing-activity .activity-body li[data-tool-call-id]").length'), 1,
      'settled processing history retains the completed tool card');
    assert.match(await read('document.querySelector("#turns .processing-activity > summary").textContent'), /^Processed for /u);
  }
});
