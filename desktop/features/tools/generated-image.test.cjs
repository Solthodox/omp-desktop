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
    const disclosure = scratch.querySelector('.processing-activity'), status = scratch.querySelector('.activity-title');
    const before = { rows: scratch.children.length, title: status.textContent,
      tools: disclosure.querySelectorAll('.activity-body > li').length, expanded: disclosure.open,
      trace: Array.from(disclosure.querySelectorAll('.tool-trace-row'), row => [
        row.querySelector('.tool-trace-name').textContent,
        row.querySelector('.tool-trace-target').textContent,
        row.querySelector('.tool-trace-state').textContent,
      ]) };
    feed.phase('responding');
    feed.tool({ toolCallId: 'read-1', name: 'read', state: 'completed' }, first);
    const afterOtherTool = status.textContent;
    feed.tool({ toolCallId: 'edit-2', name: 'edit', state: 'completed' }, second);
    const afterLastTool = status.textContent;
    feed.generated([{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }], 'generated-1');
    feed.finish(3500);
    const completedTrace = Array.from(disclosure.querySelectorAll('.tool-trace-row'), row =>
      row.querySelector('.tool-trace-state').textContent);
    const generated = scratch.querySelector('.processing-activity .activity-vision > summary')?.textContent;
    feed.reset();
    scratch.replaceChildren();
    feed.start();
    const answer = document.createElement('li');
    answer.textContent = 'Final answer';
    scratch.append(answer);
    feed.assistant(answer);
    const note = document.createElement('li');
    note.textContent = 'Advisor concern';
    scratch.append(note);
    feed.event(note);
    const answerRemainsVisible = answer.parentElement === scratch && note.parentElement === scratch;
    const followingTool = document.createElement('li');
    followingTool.textContent = 'read';
    feed.tool({ toolCallId: 'later', name: 'read', state: 'running' }, followingTool);
    const ordered = [...scratch.querySelector('.processing-activity .activity-body').children]
      .map(row => row.textContent);
    feed.discard();
    scratch.remove();
    return { waiting, ...before, afterOtherTool, afterLastTool, completedTrace, generated, answerRemainsVisible, ordered };
  })()`);
  assert.match(compact.waiting, /^Waiting/u, 'a newly admitted turn starts in a neutral phase');
  assert.equal(compact.rows, 1, 'overlapping tools share a single activity row');
  assert.equal(compact.title, 'edit · two.txt', 'the summary shows the current tool');
  assert.equal(compact.expanded, false, 'tool history is initially collapsed');
  assert.equal(compact.tools, 2, 'the collapsed history retains both tool cards');
  assert.deepEqual(compact.trace, [['read', 'one.txt', 'Running'], ['edit', 'two.txt', 'Running']],
    'the timeline records real tool names, targets and running states');
  assert.deepEqual(compact.completedTrace, ['Done', 'Done'], 'completed tools update the timeline state');
  assert.equal(compact.afterOtherTool, 'edit · two.txt', 'a previous tool completing cannot displace the active tool');
  assert.equal(compact.afterLastTool, 'Responding', 'the completed tool clears its stale title');
  assert.equal(compact.generated, 'Generated 1 image', 'generated tool output is not labeled as input');
  assert.equal(compact.answerRemainsVisible, true, 'a trailing Advisor note must not hide the final answer');
  assert.deepEqual(compact.ordered, ['Final answer', 'Advisor concern', 'read'],
    'the note stays between the final answer and later work when more actions follow');
  const advisory = await evaluate(`(() => {
    const body = addTurnMessage('Advisor');
    const row = body.parentElement;
    renderAdvisorNotes(body, [{ severity: 'concern', note: '<img src=x> Check the boundary.' }]);
    const card = row.querySelector('section[aria-label="Advisor feedback"]');
    const result = { title: card.querySelector('.tool-card-name').textContent,
      badge: card.querySelector('[data-severity="concern"]').textContent,
      bordered: parseFloat(getComputedStyle(card).borderInlineStartWidth) > 1,
      note: card.querySelector('p').textContent, injected: Boolean(card.querySelector('img')) };
    row.remove();
    return result;
  })()`);
  assert.deepEqual(advisory, { title: 'Advisor', badge: 'concern', bordered: true,
    note: '<img src=x> Check the boundary.', injected: false });
  await evaluate(`${node('#prompt-text')}.value = 'fixture image'; ${node('#prompt-text')}.dispatchEvent(new Event('input',{bubbles:true}))`);
  await click('#send-prompt');
  await held.entered;
  assert.match(await evaluate(`${node('#turns .processing-status')}.textContent`), /^(Waiting|Working)/u);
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
