'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = {
  skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp,
  timeout: 90000,
};
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('older history chunks render asynchronously while the composer and scrolling stay usable', options, async t => {
  const fixture = await createResumeFixture(omp);
  let display, win;
  t.after(async () => {
    try { await win?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('history');
  const saved = await fixture.seedChat(cwd, { text: 'seed chat for older history' });
  display = await privateDisplay(fixture.root, fixture.env);
  win = await fixtureWindow({
    ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
  }, { ...display, cwd });
  const evaluate = source => win.evaluate(source);
  await until(() => evaluate(`!!${node('#sessions button[data-session-id=' + q(saved.id) + ']')}`), 15000);
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  if (await evaluate(`${node(group)}.ariaExpanded === 'false'`)) await evaluate(`${node(group)}.click()`);
  await evaluate(`${node('#sessions button[data-session-id=' + q(saved.id) + ']')}.click()`);
  await until(() => evaluate(`!${node('#prompt-text')}.disabled`), 15000);

  // Install a synthetic long history. Only the newest 50 entries render initially.
  const installed = await evaluate(`(() => {
    const heavy = Array.from({ length: 24 }, (_, line) =>
      '- ' + 'History item '.repeat(20) + line).join('\\n');
    const entries = [];
    for (let turn = 0; turn < 70; turn++) {
      entries.push({
        role: 'user',
        text: turn === 20 ? 'Older prompt turn 20 OLD_HISTORY_TURN_20' : 'Older prompt turn ' + turn,
        at: 1700000000000 + turn * 2000,
      });
      entries.push({
        role: 'assistant',
        text: turn < 45 ? 'Older reply ' + turn + '\\n\\n' + heavy : 'Current reply ' + turn,
        at: 1700000000000 + turn * 2000 + 1000,
      });
    }
    installHistory(entries, undefined, 'synthetic-leaf');
    return {
      rendered: document.querySelector('#turns').textContent.includes('Current reply 69'),
      oldLoaded: document.querySelector('#turns').textContent.includes('OLD_HISTORY_TURN_20'),
    };
  })()`);
  assert.equal(installed.rendered, true);
  assert.equal(installed.oldLoaded, false);

  const immediate = await evaluate(`(() => {
    const turns = document.querySelector('#turns');
    const prompt = document.querySelector('#prompt-text');
    const t0 = performance.now();
    const started = loadOlderHistoryChunk();
    const callMs = performance.now() - t0;
    const oldLoadedNow = turns.textContent.includes('OLD_HISTORY_TURN_20');
    prompt.value = 'Draft while older history loads';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    turns.scrollTop = turns.scrollHeight;
    turns.dispatchEvent(new Event('scroll'));
    return {
      started,
      callMs,
      oldLoadedNow,
      promptValue: prompt.value,
      sendDisabled: document.querySelector('#send-prompt').disabled,
      atBottom: turns.scrollHeight - turns.clientHeight - turns.scrollTop <= 24,
    };
  })()`);
  assert.equal(immediate.started, true);
  assert.equal(immediate.oldLoadedNow, false, 'older chunk is not rendered synchronously inside the trigger call');
  assert.ok(immediate.callMs < 50, `loading trigger blocked for ${immediate.callMs}ms`);
  assert.equal(immediate.promptValue, 'Draft while older history loads');
  assert.equal(immediate.sendDisabled, false, 'the composer stays usable while the chunk renders');
  assert.equal(immediate.atBottom, true, 'the user can scroll down immediately');

  await until(() => evaluate(`${node('#turns')}.textContent.includes('OLD_HISTORY_TURN_20')`), 20000);
  const settled = await evaluate(`(() => {
    const turns = document.querySelector('#turns');
    return {
      promptValue: document.querySelector('#prompt-text').value,
      atBottom: turns.scrollHeight - turns.clientHeight - turns.scrollTop <= 24,
      order: turns.textContent.indexOf('OLD_HISTORY_TURN_20') < turns.textContent.indexOf('Current reply 69'),
    };
  })()`);
  assert.equal(settled.promptValue, 'Draft while older history loads');
  assert.equal(settled.atBottom, true, 'history publication preserves a reader scrolled down');
  assert.equal(settled.order, true, 'older entries are prepended ahead of current history');
});
