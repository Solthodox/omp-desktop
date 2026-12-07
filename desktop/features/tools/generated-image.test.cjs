const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('tool activity stays expandable while running and retains verified generated images after settlement', options, async t => {
  const fixture = await createResumeFixture(omp), cwd = fixture.project('generated-media');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  const png = blobSizedPng(), digest = createHash('sha256').update(png).digest('hex');
  fs.writeFileSync(path.join(cwd, 'fixture.png'), png);
  const other = await fixture.seedChat(fixture.project('other'), { text: 'other fixture chat' });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nimages:\n  noAutoResize: true\n');
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const evaluate = window.evaluate;
  const click = selector => evaluate(`${node(selector)}.click()`);
  const held = fixture.server.holdNextReply();
  await until(() => evaluate(`${node('#connection-protocol')}.textContent.startsWith('v2') && !${node('#prompt-text')}.disabled`));
  const compact = await evaluate(`(() => {
    const scratch = document.createElement('ul');
    document.body.append(scratch);
    const feed = createConversationActivity({ turns: scratch, onImage() {} });
    feed.start();
    const waiting = scratch.querySelector('.processing-status').textContent;
    const first = document.createElement('li'), second = document.createElement('li');
    feed.tool({ toolCallId: 'read-1', name: 'read', intent: 'Reviewing settings scope', state: 'running', primaryTarget: 'one.txt' }, first);
    feed.tool({ toolCallId: 'edit-2', name: 'edit', intent: 'Preparing disposable profile tests', state: 'running', primaryTarget: 'two.txt' }, second);
    const disclosure = scratch.querySelector('.live-tool'), status = scratch.querySelector('.activity-title');
    const before = { rows: scratch.children.length, title: status.textContent, tool: disclosure.querySelector('summary').textContent,
      tools: disclosure.querySelectorAll('.activity-body > li').length, expanded: disclosure.open };
    feed.phase('responding');
    feed.tool({ toolCallId: 'read-1', name: 'read', state: 'completed' }, first);
    const afterOtherTool = status.textContent;
    feed.tool({ toolCallId: 'edit-2', name: 'edit', state: 'completed' }, second);
    const afterLastTool = status.textContent;
    feed.generated([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }], 'generated-1');
    feed.finish(3500);
    const generated = scratch.querySelector('.processing-activity .activity-vision > summary')?.textContent;
    feed.discard();
    scratch.remove();
    return { waiting, ...before, afterOtherTool, afterLastTool, generated };
  })()`);
  assert.match(compact.waiting, /^Waiting/u, 'a newly admitted turn starts in a neutral phase');
  assert.equal(compact.rows, 1, 'overlapping tools share a single activity row');
  assert.match(compact.title, /^Preparing disposable profile tests/u, 'the authentic intent is displayed above the current tool');
  assert.equal(compact.expanded, false, 'in-progress tool history is expandable but initially collapsed');
  assert.equal(compact.tools, 1, 'only the current full tool card is offered live');
  assert.match(compact.tool, /edit.*two\.txt/);
  assert.match(compact.afterOtherTool, /^Preparing disposable profile tests/u, 'a previous tool completing cannot displace the active intent');
  assert.equal(compact.afterLastTool, '', 'the completed tool clears its stale intent, phase, and duration');
  assert.equal(compact.generated, 'Generated 1 image', 'generated tool output is not labeled as input');
  await evaluate(`${node('#prompt-text')}.value = 'fixture image'; ${node('#prompt-text')}.dispatchEvent(new Event('input',{bubbles:true}))`);
  await click('#send-prompt');
  await held.entered;
  assert.match(await evaluate(`${node('#turns .processing-status')}.textContent`), /^Waiting/u);
  assert.equal(await evaluate(`!!document.querySelector('#turns .activity-row details')`), false);
  assert.equal(await evaluate(`document.querySelectorAll('#turns > li[data-tool-call-id]').length`), 0);
  held.release();
  await until(() => evaluate(`${node('#turns li[data-tool-name="read"] img')}?.naturalWidth === 32`), 10000)
    .catch(async error => {
      throw new Error(`${error.message}; timeline=${await evaluate(`${node('#turns')}.textContent`)}; status=${await evaluate(`${node('#turn-status')}.textContent`)}`);
    });
  const source = await evaluate(`${node('#turns li[data-tool-name="read"] img')}.src`);
  assert.equal(createHash('sha256').update(Buffer.from(source.split(',')[1], 'base64')).digest('hex'), digest);
  await until(() => evaluate(`${node('#stop-prompt')}.hidden && !${node('#prompt-text')}.disabled`));
  assert.equal(await evaluate(`${node('#turns .processing-activity')}.open`), false,
    'the completed tool feed is collapsed by default');
  assert.match(await evaluate(`${node('#turns .processing-activity > summary')}.textContent`), /^Processed for /u);
  assert.equal(await evaluate(`document.querySelectorAll('#turns > li[data-tool-call-id]').length`), 0);
  assert.equal(await evaluate(`document.querySelectorAll('#turns .activity-body > li[data-tool-call-id]').length`), 1);
  await click('#toggle-workspace');
  await until(() => evaluate('!document.querySelector("#activity-float").hidden'));
  if (await evaluate('document.querySelector("#activity-popover").hidden')) await click('#activity-trigger');
  await until(() => evaluate('document.querySelector("#activity-summary")?.innerText.includes("Results")'));
  const sections = await evaluate(`Array.from(document.querySelectorAll('#activity-summary h4'), node => node.textContent)`);
  assert.ok(sections.includes('Sources'));
  assert.match(await evaluate('document.querySelector("#activity-summary").innerText'), /fixture\.png/i);
  await click('#activity-summary .activity-reference');
  assert.equal(await evaluate(`${node('#turns .processing-activity')}.open`), true);
  await click('#turns .processing-activity > summary');
  assert.equal(await evaluate(`${node('#turns > li[data-role=assistant]:last-child .message-body')}.textContent`), 'Hello from OMP.');
  if (process.env.OMP_DESKTOP_ACTIVITY_SCREENSHOT) {
    const { data } = await window.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_ACTIVITY_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  await click('#turns .processing-activity > summary');
  assert.equal(await evaluate(`${node('#turns .activity-vision > summary')}.textContent`), 'Saw 1 image');
  await click('#turns .activity-vision > summary');
  assert.equal(await evaluate(`${node('#turns .activity-vision img')}.src`), source);
  const owner = await evaluate('owner');
  const sessionId = await evaluate(`${node('#connection-session')}.textContent`);
  assert.equal(await evaluate(`${node('#turns .activity-vision img')}.naturalWidth`), 32);
  await evaluate(`window.ompDesktop.disconnect(${q(owner)})`);
  await until(() => evaluate(`${node('#connection-details')}.hidden`));
  const saved = await evaluate(`${node('#turns li[data-tool-name="read"] img')}.src`);
  const otherGroup = `#sessions button[data-session-group=${q(other.cwd)}]`;
  await until(() => evaluate(`!!${node(otherGroup)}`));
  if (await evaluate(`${node(otherGroup)}.ariaExpanded === 'false'`)) await click(otherGroup);
  await click(`#sessions button[data-session-id=${q(other.id)}]`);
  await until(() => evaluate(`selected?.id === ${q(other.id)} && !busy && !catalogBusy`));
  const originalGroup = `#sessions button[data-session-group=${q(cwd)}]`;
  if (await evaluate(`${node(originalGroup)}.ariaExpanded === 'false'`)) await click(originalGroup);
  const savedRow = `#sessions button[data-session-id=${q(sessionId)}]`;
  await click(savedRow);
  await until(() => evaluate(`${node('#turns .activity-vision > summary')}?.textContent === 'Saw 1 image'`));
  assert.equal(await evaluate(`${node('#turns .processing-activity')}.open`), false,
    'reopening history again keeps detailed tool and vision activity collapsed');
  assert.equal(createHash('sha256').update(Buffer.from(saved.split(',')[1], 'base64')).digest('hex'), digest);
  assert.equal((await fixture.lease(cwd, sessionId)).held.length, 0);
});
