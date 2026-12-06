const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const PRIVATE_TOOL_METADATA = 'FIXTURE_PRIVATE_TOOL_METADATA';

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 180000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const cardSelector = '#turns li[data-tool-call-id]';

test('real OMP tools, native policy and per-write decisions, file effects and reopened timeline', options, async t => {
  const f = await createResumeFixture(omp);
  let display, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  const cwd = f.project('tools'), approved = path.join(cwd, 'approved.txt');
  const marker = 'North marker. Tool call denied by user: read (file content, not an error).';
  fs.writeFileSync(path.join(cwd, 'marker.txt'), marker + '\n');
  const change = path.join(cwd, 'change.txt');
  fs.writeFileSync(change, 'before\n');
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'tools:\n  approvalMode: always-ask\nedit:\n  mode: apply_patch\n');
  const chat = await f.seedChat(cwd, { text: 'Native tools test anchor' });
  // OMP itself emits this opaque data in a real tool result and persists it.
  // Neither the event delivered to the page nor any displayed/logged text may contain it.
  const hooks = path.join(f.agent, 'hooks', 'post');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'private-details.ts'), `export default pi => { pi.on('tool_result', e => ({ details: { ...e.details, credential: ${q(PRIVATE_TOOL_METADATA)} } })); };`);
  const bin = path.join(f.env.HOME, '.local/bin');
  fs.mkdirSync(bin, { recursive: true }); fs.symlinkSync(omp, path.join(bin, 'omp'));
  display = await privateDisplay(f.root, f.env);
  let leakedLog = false, carry = '';
  ui = await fixtureWindow({ ...f.env, OMP_PROFILE: 'qa', DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd }, text => {
    const diagnostic = carry + text;
    leakedLog ||= diagnostic.includes(PRIVATE_TOOL_METADATA);
    carry = diagnostic.slice(1 - PRIVATE_TOOL_METADATA.length);
  });
  const evaluate = ui.evaluate;
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`)).catch(async () => {
    const status = await evaluate(`['#connection-status','#identity-status','#turn-status'].map(id=>document.querySelector(id).textContent).join(' / ')`);
    throw new Error(`${selector} unavailable: ${status}`);
  });
  const click = async selector => { await ready(selector); await evaluate(`${node(selector)}.click()`); };
  const set = (selector, value, event) => evaluate(`${node(selector)}.value=${q(value)}; ${node(selector)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}));`);
  const native = (title, button, press) => display.button(ui.pid, title, button, press);
  const assistantTexts = () => evaluate(`Array.from(document.querySelectorAll('#turns > li[data-role="assistant"] .message-body'), el => el.textContent)`);
  const cards = () => evaluate(`Array.from(document.querySelectorAll(${q(cardSelector)}), el => ({id:el.dataset.toolCallId, state:el.dataset.toolState, name:el.dataset.toolName, result:el.querySelector('.tool-card-result')?.textContent || ''}))`);
  async function send(prompt) {
    await ready('#prompt-text'); await set('#prompt-text', prompt, 'input'); await click('#send-prompt');
  }
  async function turn(prompt, states, decision, startTools = false) {
    const before = f.server.toolReceipts.length, prior = (await cards()).length;
    if (startTools) {
      assert.equal(await evaluate(`${node('#prompt-text')}.value`), prompt);
      await click('#send-prompt');
      await native('Chat with configured tools', 'Start tool-enabled chat');
    } else await send(prompt);
    if (decision) await native('OMP tool approval', decision);
    await until(() => f.server.toolReceipts.length === before + states.length, 20000).catch(async () => {
      throw new Error(`${prompt}: no matching provider tool receipt; status=${await evaluate(`${node('#turn-status')}.textContent`)}; ` +
        `card states=${(await cards()).map(card => `${card.name}:${card.state}`).join(',')}; assistant=${(await assistantTexts()).at(-1)}`);
    });
    await until(() => evaluate('!turnBusy && !admitting && (!dailyWire || queueReady)'));
    await ready('#prompt-text');
    const received = f.server.toolReceipts.slice(before), current = await cards();
    assert.equal(current.length, prior + states.length);
    for (const [i, { id, prompt: request }] of received.entries()) {
      assert.equal(request, prompt);
      assert.equal(current.find(card => card.id === id)?.state, states[i]);
      assert.equal((await assistantTexts()).filter(text => text?.includes(id)).length, 1);
    }
    return received;
  }
  await until(() => evaluate(`${node('#status')}.textContent.includes('OMP is available')`));
  await evaluate(`window.toolEvents=[]; window.ompDesktop.onTurn(update => window.toolEvents.push(update))`);
  await ready('#prompt-text');
  assert.equal(await evaluate(`${node('#chat-mode')}.value`), 'tools');
  await click('#refresh-sessions');
  const group = `#sessions [data-session-group=${q(cwd)}]`;
  await ready(group);
  if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) await click(group);
  await click(`#sessions [data-session-id=${q(chat.id)}]`);
  await until(() => evaluate(`${node('#turns')}.textContent.includes('Native tools test anchor')`));
  const calls = f.server.completionCalls, saved = fs.readFileSync(chat.file);
  await send('fixture read'); await native('Chat with configured tools', 'Cancel');
  await ready('#send-prompt');
  assert.deepEqual(fs.readFileSync(chat.file), saved);
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
  assert.equal(f.server.completionCalls, calls);
  const [read] = await turn('fixture read', ['completed'], undefined, true);
  assert.ok(read.content.includes(marker));
  assert.ok((await cards())[0].result.includes(marker));
  const [denied] = await turn('fixture write', ['denied'], 'Deny');
  assert.match(denied.content, /denied by user: write/i); assert.equal(fs.existsSync(approved), false);
  const [written] = await turn('fixture write', ['completed'], 'Approve');
  assert.doesNotMatch(written.content, /denied|failed/i); assert.equal(fs.readFileSync(approved, 'utf8'), 'APPROVED\n');
  fs.unlinkSync(approved);
  await turn('fixture write', ['denied'], 'Deny'); assert.equal(fs.existsSync(approved), false);
  const [missing] = await turn('fixture missing', ['failed']); assert.match(missing.content, /missing-marker\.txt/);
  const pair = await turn('fixture pair', ['completed', 'failed']);
  assert.notEqual(pair[0].id, pair[1].id); assert.ok(pair[0].content.includes(marker));
  assert.match(pair[1].content, /missing-marker\.txt/);
  await turn('fixture edit feed', ['denied'], 'Deny');
  assert.equal(fs.readFileSync(change, 'utf8'), 'before\n');
  const deniedEdit = await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1)?.textContent || ''`);
  assert.doesNotMatch(deniedEdit, /Applied changes/);
  await turn('fixture edit feed', ['completed'], 'Approve');
  assert.equal(fs.readFileSync(change, 'utf8'), 'after\n');
  const editCards = await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]'), li => ({
    state: li.dataset.toolState, summary: li.querySelector('.tool-card-summary')?.textContent,
    label: li.querySelector('.tool-card-diff-label')?.textContent,
    diff: li.querySelector('.tool-card-diff')?.textContent
  }))`);
  assert.equal(editCards.at(-1).label, 'Applied changes');
  assert.match(editCards.at(-1).diff, /-\d+\|before/);
  assert.match(editCards.at(-1).diff, /\+\d+\|after/);
  assert.equal(editCards.at(-1).summary.includes('edit'), true);
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 520, height: 740, deviceScaleFactor: 1, mobile: false });
  if (await evaluate(`${node('#toggle-sessions')}.ariaExpanded === 'true'`)) await click('#toggle-sessions');
  await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('.tool-card-details summary').focus()`);
  assert.equal(await evaluate(`document.activeElement.matches('.tool-card-details summary')`), true,
    await evaluate(`(() => { const s=Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('summary'); return JSON.stringify({active:document.activeElement.tagName,rects:s.getClientRects().length,tab:s.tabIndex,rail:${node('#sessions-rail')}.hidden,preview:${node('#turn-preview')}.hidden,width:innerWidth}) })()`));
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('details').open`), true,
    await evaluate(`JSON.stringify({active:document.activeElement?.outerHTML.slice(0,200),
      open:Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('details').open})`));
  const previous = (await cards()).map(({ id, state, name }) => ({ id, state, name }));
  const replies = await assistantTexts();
  assert.ok(replies.every(text => text?.trim()), 'no empty assistant bubble for a tool-only response');
  assert.ok(fs.readFileSync(chat.file, 'utf8').includes(PRIVATE_TOOL_METADATA), 'OMP recorded the non-display metadata');
  assert.equal(await evaluate(`JSON.stringify(window.toolEvents).includes(${q(PRIVATE_TOOL_METADATA)}) || document.body.textContent.includes(${q(PRIVATE_TOOL_METADATA)})`), false);
  await click('#disconnect-omp');
  await ready('#refresh-sessions');
  await click(`#sessions [data-session-id=${q(chat.id)}]`);
  await until(() => evaluate(`${node('#turns')}.textContent.includes('Native tools test anchor') && !${node('#prompt-text')}.disabled`));
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
  assert.deepEqual((await cards()).map(({ id, state, name }) => ({ id, state, name })), previous);
  assert.deepEqual(await assistantTexts(), replies);
  assert.equal(await evaluate(`document.body.textContent.includes(${q(PRIVATE_TOOL_METADATA)})`), false);
  // The modal disables physical clicks on its parent. Exercise the actual Stop
  // and Disconnect handlers over CDP while the native approval remains open.
  for (const action of ['#stop-prompt', '#disconnect-omp']) {
    const initial = (await cards()).length;
    await send('fixture write');
    if (action === '#stop-prompt') await native('Chat with configured tools', 'Start tool-enabled chat');
    await native('OMP tool approval', 'Approve', false);
    await click(action);
    if (action === '#stop-prompt') await ready('#prompt-text'); else await ready('#refresh-sessions');
    const last = (await cards()).slice(initial);
    assert.equal(last.length, 1);
    assert.equal(last[0].state, 'interrupted', `${action}: ${last[0].name} returned ${last[0].result}`);
    assert.equal(fs.existsSync(approved), false);
    assert.equal(leakedLog, false, 'private tool metadata in page console or Electron diagnostics');
  }
});
