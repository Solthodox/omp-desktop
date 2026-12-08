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

test('real OMP tools, native decisions, diffs and provenance across reopen', options, async t => {
  const f = await createResumeFixture(omp);
  let display, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  const cwd = f.project('tools'), approved = path.join(cwd, 'approved.txt');
  const changed = path.join(cwd, 'change.txt');
  const marker = 'North marker. Tool call denied by user: read (file content, not an error).';
  fs.writeFileSync(path.join(cwd, 'marker.txt'), marker + '\n');
  fs.writeFileSync(changed, 'before\n');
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
  const cards = () => evaluate(`Array.from(document.querySelectorAll(${q(cardSelector)}), el => ({
    id:el.dataset.toolCallId, state:el.dataset.toolState, name:el.dataset.toolName,
    result:el.querySelector('.tool-result')?.textContent || '',
    changes:Array.from(el.querySelectorAll('.tool-change, .tool-written:not([hidden])'), change => change.textContent),
  }))`);
  const footers = () => evaluate(`Array.from(document.querySelectorAll('#turns > li.turn-evidence'), el => el.textContent)`);
  async function jumpFrom(title, target, id) {
    const selector = `${cardSelector}[data-tool-call-id=${q(id)}]`;
    assert.equal(await evaluate(`(() => {
      const section = Array.from(document.querySelectorAll('.turn-evidence > details')).reverse()
        .find(el => el.firstElementChild.textContent.startsWith(${q(title + ' · ')}));
      const control = Array.from(section?.querySelectorAll('button') || []).find(button => button.textContent.includes(${q(target)}));
      if (!control) return false;
      section.firstElementChild.click();
      control.click();
      const card = ${node(selector)};
      return card.firstElementChild.open && document.activeElement === card.querySelector(':scope > details > summary');
    })()`), true);
    return selector;
  }
  const screenshots = process.env.OMP_DESKTOP_FEED_SCREENSHOTS;
  if (screenshots) {
    await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  }
  async function capture(name) {
    if (!screenshots) return;
    await evaluate(`document.querySelector('#turns > .turn-evidence:last-child').scrollIntoView({block:'end',container:'nearest'})`);
    const { data } = await ui.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(screenshots, `${name}-1280.png`), Buffer.from(data, 'base64'));
  }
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
  await click('#settings-summary');
  await set('#chat-mode', 'tools', 'change');
  await click('#settings-summary');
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
  await jumpFrom('Sources', 'marker.txt', read.id);
  await capture('tool-sources');
  await turn('fixture read change', ['completed']);
  const [deniedEdit] = await turn('fixture edit feed', ['denied'], 'Deny');
  assert.equal(fs.readFileSync(changed, 'utf8'), 'before\n');
  assert.deepEqual((await cards()).find(card => card.id === deniedEdit.id).changes, []);
  await jumpFrom('Results', 'edit · Denied', deniedEdit.id);
  const [edited] = await turn('fixture edit feed', ['completed'], 'Approve');
  assert.equal(fs.readFileSync(changed, 'utf8'), 'after\n');
  const editedCard = await jumpFrom('Results', 'change.txt', edited.id);
  const changeSummary = `${editedCard} .tool-change > summary`;
  await evaluate(`${node(changeSummary)}.focus({preventScroll:true})`);
  assert.equal(await evaluate(`document.activeElement === ${node(changeSummary)}`), true);
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...enter });
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'char', ...enter, text: '\r' });
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  assert.equal(await evaluate(`${node(changeSummary)}.parentElement.open`), true);
  const diffLines = await evaluate(`Array.from(${node(editedCard)}.querySelectorAll('.tool-diff code span'), line => [line.className,line.textContent])`);
  assert.ok(diffLines.some(([kind, line]) => kind === 'diff-remove' && /^-\d+[|│]\s*before\s*$/.test(line)));
  assert.ok(diffLines.some(([kind, line]) => kind === 'diff-add' && /^\+\d+[|│]\s*after\s*$/.test(line)));
  assert.equal(await evaluate('document.scrollingElement.scrollHeight === document.scrollingElement.clientHeight'), true);
  await capture('tool-results');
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
  const previous = await cards(), previousFooters = await footers();
  const replies = await assistantTexts();
  assert.ok(replies.every(text => text?.trim()), 'no empty assistant bubble for a tool-only response');
  assert.ok(fs.readFileSync(chat.file, 'utf8').includes(PRIVATE_TOOL_METADATA), 'OMP recorded the non-display metadata');
  assert.equal(await evaluate(`JSON.stringify(window.toolEvents).includes(${q(PRIVATE_TOOL_METADATA)}) || document.body.textContent.includes(${q(PRIVATE_TOOL_METADATA)})`), false);
  await click('#disconnect-omp');
  await ready('#refresh-sessions');
  const closedJournal = fs.readFileSync(chat.file);
  await click(`#sessions [data-session-id=${q(chat.id)}]`);
  await until(() => evaluate(`${node('#turns')}.textContent.includes('Native tools test anchor') && !${node('#prompt-text')}.disabled`));
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
  const reopened = await cards();
  assert.deepEqual(reopened.map(card => {
    // OMP 19.4.5 may compact an older read of the same file in saved history.
    // Keep the newer read and every unrelated output/diff byte-for-byte.
    if ([read.id, missing.id].includes(card.id) && card.result === '[Superseded by a newer read of this file]') {
      return { ...card, result: previous.find(old => old.id === card.id).result };
    }
    return card;
  }), previous);
  assert.deepEqual(await footers(), previousFooters);
  await jumpFrom('Sources', 'marker.txt', pair[0].id);
  assert.deepEqual(fs.readFileSync(chat.file), closedJournal);
  assert.deepEqual(await f.lease(cwd, chat.id), { held: [], unknown: [] });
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
