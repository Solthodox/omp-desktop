const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

test('OMP 19.4.7 default profile lists saved chats and creates and resumes exact journals', options, async t => {
  const fixture = await createResumeFixture(omp);
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  if (fixture.version !== '19.4.7') return t.skip('This compatibility case needs standalone OMP 19.4.7.');
  const defaultAgent = path.join(fixture.env.HOME, '.omp', 'agent');
  fs.mkdirSync(defaultAgent, { recursive: true });
  for (const name of ['config.yml', 'models.yml']) fs.copyFileSync(path.join(fixture.agent, name), path.join(defaultAgent, name));
  fs.appendFileSync(path.join(defaultAgent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('default-profile');
  const saved = await fixture.seedChat(cwd, { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY', profileName: 'default' });
  const original = fs.readFileSync(saved.file);
  display = await privateDisplay(fixture.root, fixture.env);
  window = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const evaluate = source => window.evaluate(source);
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
  const click = async selector => { await ready(selector); await evaluate(`${node(selector)}.click()`); };
  await ready('#prompt-text');
  assert.equal(await evaluate(`${node('#version')}.textContent`), '19.4.7');
  assert.equal(await evaluate(`${node('#profile-mode')}.value`), 'inherited');
  const group = `#sessions button[data-session-group=${q(cwd)}]`;
  await ready(group);
  if (await evaluate(`${node(group)}.ariaExpanded === 'false'`)) await click(group);
  const savedRow = `#sessions button[data-session-id=${q(saved.id)}]`;
  await ready(savedRow);
  const freshId = await evaluate(`${node('#connection-session')}.textContent`);
  assert.ok(freshId && freshId !== saved.id, 'a new chat has its own OMP identity');
  await evaluate(`${node('#prompt-text')}.value = 'new desktop chat';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await click('#send-prompt');
  await until(() => evaluate(`${node('#turns > li[data-role=assistant]:last-child .message-body')}?.textContent === 'NEW-DESKTOP-CHAT-REPLY' && !turnBusy`), 30000);
  await click(savedRow);
  await until(() => evaluate(`${node('#turns > li[data-role=assistant]:last-child .message-body')}?.textContent === 'NORTH-SAVED-REPLY'`));
  if (process.env.OMP_DESKTOP_1947_SCREENSHOT) {
    const { data } = await window.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_1947_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  assert.deepEqual(fs.readFileSync(saved.file), original, 'read-only preview does not rewrite the saved CLI journal');
  assert.deepEqual((await fixture.lease(cwd, saved.id)).held, []);
  await evaluate(`${node('#prompt-text')}.value = 'desktop round trip';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await click('#send-prompt');
  await until(() => evaluate(`${node('#turns > li[data-role=assistant]:last-child .message-body')}?.textContent === 'DESKTOP-ROUND-TRIP-REPLY' && !turnBusy`), 30000);
  assert.equal(await evaluate(`${node('#connection-session')}.textContent`), saved.id);
  await evaluate('disconnectChat()');
  await until(() => evaluate(`${node('#connection-details')}.hidden`));
  const reader = await fixture.cliWriter(cwd, saved.file, 'default');
  try {
    const state = await reader.command('get_state');
    const { entries } = await reader.command('get_entries');
    assert.equal(state.sessionId, saved.id);
    assert.equal(state.sessionFile, saved.file);
    assert.equal(entries.filter(entry => entry.message?.role === 'assistant' &&
      entry.message.content?.some?.(block => block.type === 'text' && block.text === 'DESKTOP-ROUND-TRIP-REPLY')).length, 1);
  } finally { await reader.close(); }
});
