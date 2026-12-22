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
  const palette = path.join(cwd, 'Palette.sol');
  fs.writeFileSync(palette, 'contract Palette {\n  uint256 public value = 1;\n}\n');
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\ntools:\n  approvalMode: always-ask\nedit:\n  mode: apply_patch\n');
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
  async function turn(prompt, states, decision) {
    const before = f.server.toolReceipts.length, prior = (await cards()).length;
    await send(prompt);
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
  await click('#workspace-new-tab');
  await click('[data-workspace-tool="changes"]');
  const reported = () => evaluate(`Array.from(document.querySelectorAll('#reported-changes-list li'), li => li.textContent)`);
  assert.equal(await evaluate(`!!document.querySelector('#disconnect-omp')`), false);
  assert.equal(await evaluate(`!!document.querySelector('#profile-disconnect-btn')`), false);
  assert.deepEqual(await reported(), [], 'a saved chat without completed writes has no reported changes');
  const [read] = await turn('fixture read', ['completed']);
  assert.ok(read.content.includes(marker));
  assert.ok((await cards())[0].result.includes(marker));
  const [denied] = await turn('fixture write', ['denied'], 'Deny');
  assert.match(denied.content, /denied by user: write/i); assert.equal(fs.existsSync(approved), false);
  assert.deepEqual(await reported(), [], 'denied writes do not become changes');
  const deniedHeader = await evaluate(`(() => {
    const g = Array.from(document.querySelectorAll('#turns .processing-activity')).at(-1);
    return { open: g.open, issues: g.querySelector('.activity-issues')?.textContent, hidden: g.querySelector('.activity-issues')?.hidden };
  })()`);
  assert.equal(deniedHeader.open, false, 'denied write group starts collapsed');
  assert.equal(deniedHeader.hidden, false, 'denied write exposes issue count without expansion');
  assert.match(deniedHeader.issues, /1 issue/);
  const [written] = await turn('fixture write', ['completed'], 'Approve');
  assert.doesNotMatch(written.content, /denied|failed/i); assert.equal(fs.readFileSync(approved, 'utf8'), 'APPROVED\n');
  assert.equal((await reported()).filter(text => text.includes('approved.txt')).length, 1,
    'completed OMP write is shown in a non-Git project');
  fs.unlinkSync(approved);
  await turn('fixture write', ['denied'], 'Deny'); assert.equal(fs.existsSync(approved), false);
  const [missing] = await turn('fixture missing', ['failed']); assert.match(missing.content, /missing-marker\.txt/);
  const pair = await turn('fixture pair', ['completed', 'failed']);
  assert.notEqual(pair[0].id, pair[1].id); assert.ok(pair[0].content.includes(marker));
  assert.match(pair[1].content, /missing-marker\.txt/);
  const pairSummary = await evaluate(`(() => {
    const g = Array.from(document.querySelectorAll('#turns .processing-activity')).at(-1);
    const collapsed = { open: g.open, count: g.querySelector('.activity-count')?.textContent, issues: g.querySelector('.activity-issues')?.textContent };
    g.open = true;
    const states = Array.from(g.querySelectorAll('.tool-card-summary .tool-card-state'), el => el.textContent);
    g.open = false;
    return { collapsed, states };
  })()`);
  assert.equal(pairSummary.collapsed.open, false);
  assert.match(pairSummary.collapsed.count, /2 calls/);
  assert.match(pairSummary.collapsed.issues, /1 issue/);
  assert.deepEqual(pairSummary.states, ['Done', 'Failed']);
  await turn('fixture edit feed', ['denied'], 'Deny');
  assert.equal(fs.readFileSync(change, 'utf8'), 'before\n');
  const deniedEdit = await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1)?.textContent || ''`);
  assert.doesNotMatch(deniedEdit, /Applied changes/);
  assert.equal((await reported()).filter(text => text.includes('change.txt')).length, 0);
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
  assert.equal((await reported()).filter(text => text.includes('change.txt') && text.includes('after')).length, 1,
    'applied OMP edit diff is shown separately from Git');
  // A real edit in the disposable OMP project, not a DOM-injected diff.
  // Its result uses OMP's numbered patch, not Git unified patch headers.
  await turn('fixture edit palette', ['completed'], 'Approve');
  assert.match(fs.readFileSync(palette, 'utf8'), /value = 2/);
  const detail = "Array.from(document.querySelectorAll('#reported-changes-list details')).find(d=>d.querySelector('.entry-name').textContent.endsWith('Palette.sol'))";
  await until(() => evaluate('!!' + detail)).catch(async () => { throw new Error('Missing applied Solidity edit: ' + (await reported()).join('; ')); });
  if (!await evaluate("document.querySelector('#workspace-rail').checkVisibility()")) await click('#toggle-workspace');
  await click('#tab-changes');
  await evaluate(detail + ".querySelector('summary').click()");
  await until(() => evaluate(detail + ".querySelector('.diff-add .syntax-keyword')?.textContent==='public'"));
  const observed = await evaluate(`(() => {
    const box=${detail}.querySelector('pre'), add=box.querySelector('.diff-add'), del=box.querySelector('.diff-remove');
    const ctx=document.createElement('canvas').getContext('2d');
    function rgb(el) { ctx.fillStyle=getComputedStyle(el).backgroundColor; ctx.fillRect(0,0,1,1); return [...ctx.getImageData(0,0,1,1).data]; }
    return {add:rgb(add),del:rgb(del), literal:box.querySelector('b') === null && add.textContent.includes('<b>literal</b>'),
      marker:add.querySelector('.diff-prefix').textContent, oldNum:del.querySelector('.syntax-number').textContent,
      type:getComputedStyle(add.querySelector('.syntax-type')).color, keyword:getComputedStyle(add.querySelector('.syntax-keyword')).color,
      shown:box.checkVisibility(), text:box.textContent};
  })()`);
  assert.equal(observed.literal && observed.shown, true);
  assert.match(observed.marker, /^\+ *\d+\|$/); assert.equal(observed.oldNum, '1');
  assert.ok(observed.add[1] > observed.add[0], 'green addition'); assert.ok(observed.del[0] > observed.del[1], 'red deletion');
  assert.notEqual(observed.keyword, observed.type, 'syntax palette is active on top of the diff background');
  if (path.isAbsolute(process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS || '')) {
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', {width: 1440, height: 840, deviceScaleFactor: 1, mobile: false});
    await until(() => evaluate('innerWidth === 1440'));
    await evaluate("document.querySelector('#resize-workspace').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}))");
    await evaluate(detail + ".scrollIntoView({block:'nearest'})");
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    fs.mkdirSync(process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS, { recursive: true });
    fs.writeFileSync(path.join(process.env.OMP_DESKTOP_REVIEW_SCREENSHOTS, 'reported-solidity-diff.png'), Buffer.from(data, 'base64'));
  }
  // Unrelated tool activity must leave the current disclosure and DOM intact.
  await evaluate("window.__fixtureOpenDiff = " + detail);
  await turn('fixture read', ['completed']);
  assert.equal(await evaluate(detail + "===window.__fixtureOpenDiff && window.__fixtureOpenDiff.open"), true);
  if (await evaluate("document.querySelector('#workspace-rail').checkVisibility()")) await click('#toggle-workspace');
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 520, height: 740, deviceScaleFactor: 1, mobile: false });
  await until(() => evaluate('innerWidth === 520 && document.querySelector(".conversation").checkVisibility()'));
  const activity = `Array.from(document.querySelectorAll('#turns li[data-tool-name="edit"]')).at(-1)?.closest('.processing-activity')`;
  await until(() => evaluate(`!!${activity} && !turnBusy`));
  if (!await evaluate(`${activity}.open`)) await evaluate(`${activity}.querySelector(':scope > summary').click()`);
  await until(() => evaluate(`${activity}.open && ${activity}.querySelector('.tool-card-details summary').getClientRects().length > 0`));
  await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('.tool-card-details summary').focus()`);
  assert.equal(await evaluate(`document.activeElement.matches('.tool-card-details summary')`), true,
    await evaluate(`(() => { const s=Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('summary'); return JSON.stringify({active:document.activeElement.tagName,rects:s.getClientRects().length,tab:s.tabIndex,rail:${node('#sessions-rail')}.hidden,preview:${node('#turn-preview')}.hidden,width:innerWidth}) })()`));
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' });
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  assert.equal(await evaluate(`Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('details').open`), true,
    await evaluate(`JSON.stringify({active:document.activeElement?.outerHTML.slice(0,200),
      open:Array.from(document.querySelectorAll('#turns li[data-tool-name=\"edit\"]')).at(-1).querySelector('details').open})`));
  // Find a unique output fragment from marker.txt through #chat-find-input -> both disclosure levels open, input stays focused.
  await evaluate(`(() => {
    const firstRead = document.querySelector('#turns li[data-tool-name="read"]');
    firstRead.closest('.processing-activity').open = false;
    firstRead.querySelector('.tool-card-details').open = false;
    document.querySelector('#chat-find-trigger').click();
    const input = document.querySelector('#chat-find-input');
    input.value = 'file content, not an error';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const findState = await evaluate(`(() => {
    const firstRead = document.querySelector('#turns li[data-tool-name="read"]');
    return {
      outerOpen: firstRead.closest('.processing-activity').open,
      innerOpen: firstRead.querySelector('.tool-card-details').open,
      inputFocused: document.activeElement === document.querySelector('#chat-find-input'),
    };
  })()`);
  assert.deepEqual(findState, { outerOpen: true, innerOpen: true, inputFocused: true },
    'chat-find opens both activity and row disclosures without stealing find-input focus');
  await evaluate(`document.querySelector('#chat-find-close')?.click()`);
  const previous = (await cards()).map(({ id, state, name }) => ({ id, state, name }));
  const replies = await assistantTexts();
  assert.ok(replies.every(text => text?.trim()), 'no empty assistant bubble for a tool-only response');
  assert.ok(fs.readFileSync(chat.file, 'utf8').includes(PRIVATE_TOOL_METADATA), 'OMP recorded the non-display metadata');
  assert.equal(await evaluate(`JSON.stringify(window.toolEvents).includes(${q(PRIVATE_TOOL_METADATA)}) || document.body.textContent.includes(${q(PRIVATE_TOOL_METADATA)})`), false);
  await evaluate('disconnectChat()');
  await ready('#refresh-sessions');
  await click(`#sessions [data-session-id=${q(chat.id)}]`);
  await until(() => evaluate(`${node('#turns')}.textContent.includes('Native tools test anchor') && !${node('#prompt-text')}.disabled`));
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
  assert.deepEqual((await cards()).map(({ id, state, name }) => ({ id, state, name })), previous);
  assert.deepEqual(await assistantTexts(), replies);
  assert.equal(await evaluate(`document.body.textContent.includes(${q(PRIVATE_TOOL_METADATA)})`), false);
  assert.equal((await reported()).filter(text => text.includes('change.txt') && text.includes('after')).length, 1,
    'reopened history restores completed changes without duplicates');
  // The modal disables physical clicks on its parent. Exercise the actual Stop
  // and internal writer-release handlers over CDP while the native approval remains open.
  for (const action of ['#stop-prompt', 'disconnectChat']) {
    const initial = (await cards()).length;
    await send('fixture write');
    await native('OMP tool approval', 'Approve', false);
    if (action === 'disconnectChat') await evaluate('disconnectChat()');
    else await click(action);
    if (action === '#stop-prompt') await ready('#prompt-text'); else await ready('#refresh-sessions');
    const last = (await cards()).slice(initial);
    assert.equal(last.length, 1);
    assert.equal(last[0].state, 'interrupted', `${action}: ${last[0].name} returned ${last[0].result}`);
    const interruptedHeader = await evaluate(`(() => {
      const g = Array.from(document.querySelectorAll('#turns .processing-activity')).at(-1);
      return { open: g.open, issues: g.querySelector('.activity-issues')?.textContent, hidden: g.querySelector('.activity-issues')?.hidden };
    })()`);
    assert.equal(interruptedHeader.open, false, `${action}: interrupted group remains collapsed`);
    assert.equal(interruptedHeader.hidden, false, `${action}: interrupted group exposes issue count`);
    assert.match(interruptedHeader.issues, /1 issue/);
    assert.equal(fs.existsSync(approved), false);
    assert.equal(leakedLog, false, 'private tool metadata in page console or Electron diagnostics');
  }
});
