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
test('live RPC and Plan distinguish waiting, private reasoning and visible response phases', {
  skip: process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp || process.platform !== 'linux', timeout: 70000,
}, async t => {
  const f = await createResumeFixture(omp);
  let ui, display, running, marker;
  const server = http.createServer(async (req, res) => {
    const body = []; for await (const piece of req) body.push(piece);
    if (req.method !== 'POST') { res.writeHead(404).end(); return; }
    const request = JSON.parse(Buffer.concat(body));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'phase-fixture', object: 'chat.completion.chunk', created: 1, model: request.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const finish = () => { send({}, 'stop'); res.end('data: [DONE]\n\n'); };
    if (!running && marker && JSON.stringify(request.messages.at(-1)?.content).includes(marker)) {
      running = { send, finish }; res.flushHeaders();
    } else { send({role: 'assistant', content: 'Auxiliary response.'}); finish(); }
  });
  t.after(async () => { server.closeAllConnections(); server.close(); try { await ui?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } } });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const agent = writeModelFixture(f.root, server.address().port, { reasoningModel: 'reasoning-fixture' });
  fs.writeFileSync(path.join(agent, 'config.yml'), 'setupVersion: 3\nmodelRoles:\n  default: localfixture/reasoning-fixture\n');
  display = await privateDisplay(f.root, f.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(f.root, omp, f.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: f.project('stream-phases') });
  const read = ui.evaluate;
  await until(() => read('connected && !cannotSwitch()'));
  for (const surface of ['rpc', 'plan']) {
    if (surface === 'plan') {
      await read(`document.querySelector('#attach-png').click(); document.querySelector('#add-menu [data-mode=plan]').click()`);
      await until(() => read('interactive && activeMode === "plan"'));
    }
    marker = `PHASE-CHECK-${surface}`; running = undefined;
    await read(`document.querySelector('#prompt-text').value=${JSON.stringify(marker)}; document.querySelector('#prompt-text').dispatchEvent(new Event('input',{bubbles:true})); document.querySelector('#send-prompt').click()`);
    await until(() => running);
    const phase = () => read('document.querySelector("#turns .activity-row:last-of-type .activity-title")?.textContent || [...document.querySelectorAll("#turns .activity-title")].at(-1)?.textContent');
    assert.match(await phase(), /^(Waiting|Working)$/);
    running.send({ role: 'assistant', reasoning_content: 'PRIVATE-REASONING-FIXTURE' });
    await until(async () => await phase() === 'Thinking', 6000).catch(async () => { throw new Error(`${surface}: expected Thinking, got ${await phase()}`); });
    assert.equal(await read('document.body.textContent.includes("PRIVATE-REASONING-FIXTURE")'), false);
    running.send({ content: `Visible response ${surface}.` });
    await until(async () => await phase() === 'Responding', 6000).catch(async () => { throw new Error(`${surface}: expected Responding, got ${await phase()}`); });
    assert.equal(await read(`document.querySelector('#turns').textContent.includes('Visible response ${surface}.')`), true);
    running.finish();
    await until(() => read('!turnBusy && !cannotSwitch()'), 15000);
  }
});
