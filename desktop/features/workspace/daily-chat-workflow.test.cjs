const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const { MAX_LOGICAL } = require('../chat/rpc-frame.cjs');
const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

async function setup(t, fixtureOptions) {
  const fixture = await createResumeFixture(omp, fixtureOptions);
  let display, win;
  t.after(async () => {
    try { await win?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  const launch = fixture.project('launch');
  const north = await fixture.seedChat(fixture.project('north'), { title: 'North draft fixture', text: 'seed north workspace' });
  const south = await fixture.seedChat(fixture.project('south'), { title: 'South draft fixture', text: 'seed south workspace' });
  const bytes = blobSizedPng(), png = path.join(launch, 'draft.png');
  fs.writeFileSync(png, bytes);
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nimages:\n  noAutoResize: true\n');
  display = await privateDisplay(fixture.root, fixture.env);
  win = await fixtureWindow({ ...fixture.env, PATH: `${path.dirname(omp)}:${fixture.env.PATH}`, OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd: launch, binary: process.env.OMP_DESKTOP_TEST_BINARY });
  const { evaluate, cdp } = win;
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
  async function click(selector) {
    await ready(selector);
    const previous = selector === '#new-chat-here' ? await evaluate('owner') : undefined;
    await evaluate(`${node(selector)}.click()`);
    if (selector === '#new-chat-here') await until(() => evaluate(
      `connected && !busy && owner !== ${q(previous)} && !identityBlocked`));
  }
  const settled = () => until(() => evaluate('!busy && !turnBusy && !admitting')).catch(async error => {
    throw new Error(`${error.message}; ${await evaluate('JSON.stringify({busy, turnBusy, admitting, queueReady, status: turnStatus.textContent, connection: connectionStatus.textContent})')}`);
  });
  const prop = (selector, value) => evaluate(`${node(selector)}?.${value}`);
  const text = (selector, value) => until(() => evaluate(`${node(selector)}.textContent.includes(${q(value)})`)).catch(async () => {
    throw new Error(`Expected ${selector} to contain ${q(value)}; actual: ${await prop(selector, 'textContent')}`);
  });
  const editor = '#prompt-text';
  async function type(value) {
    await ready(editor);
    await evaluate(`${node(editor)}.value = ${q(value)}; ${node(editor)}.dispatchEvent(new Event('input', { bubbles: true }))`);
  }
  async function openRail() {
    if (await prop('#toggle-sessions', 'ariaExpanded') === 'false') await click('#toggle-sessions');
  }
  async function choose(chat) {
    await openRail();
    const group = `#sessions button[data-session-group=${q(chat.cwd)}]`;
    await ready(group);
    if (await prop(group, 'ariaExpanded') === 'false') await click(group);
    await click(`#sessions button[data-session-id=${q(chat.id)}]`);
    await ready(editor);
    assert.equal(await prop('#chat-project', 'textContent'), chat.cwd);
  }
  async function search(value, chat, kind) {
    await openRail();
    await click('#search-chats');
    const query = node('#sessions-inline-search');
    await evaluate(`${query}.value = ${q(value)}; ${query}.dispatchEvent(new Event('input', { bubbles: true }));`);
    await click(`[data-search-session-id=${q(chat.id)}][data-match-kind=${q(kind)}]`);
    await ready(editor);
  }
  async function attach(file = png) {
    const { root } = await cdp.send('DOM.getDocument');
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#png-picker' });
    await cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
  }
  await ready(editor);
  return { fixture, launch, north, south, png, bytes, evaluate, prop, text, click, ready, settled, search, choose, openRail, attach, type,
    native: (title, label) => display.button(win.pid, title, label), cdp, win, display };
}
for (const saved of [false, true]) test(`a held writer stays live across another chat (${saved ? 'return via saved row after background completion' : 'return to unfiled turn'})`, options, async t => {
  const ui = await setup(t), { fixture, north, south } = ui;
  if (saved) await ui.choose(south);
  let secondCdp;
  const running = fixture.server.holdNextReply();
  let released = false;
  const release = () => { if (!released) { released = true; running.release(); } };
  const calls = fixture.server.completionCalls;
  try {
    const pages = async () => (await (await fetch(`http://127.0.0.1:${ui.win.debugPort}/json/list`)).json())
      .filter(page => page.type === 'page' && page.url.endsWith('/desktop/features/workspace/renderer/index.html'));
    const initial = await pages();
    assert.equal(initial.length, 1);
    const originalTarget = initial[0].id;
    const xdotool = promisify(execFile);
    const xenv = { ...fixture.env, PATH: process.env.PATH, DISPLAY: ui.display.DISPLAY, XAUTHORITY: ui.display.XAUTHORITY };
    async function nativeWindowId() {
      const { stdout } = await xdotool('xdotool', ['search', '--all', '--onlyvisible', '--pid',
        String(ui.win.pid), '--name', '^OMP desktop$'], { env: xenv, timeout: 5000 });
      const ids = stdout.trim().split(/\s+/u);
      assert.equal(ids.length, 1, 'the foreground chat remains one native OMP window');
      assert.match(ids[0], /^\d+$/u);
      return ids[0];
    }
    const originalNativeWindow = await nativeWindowId();
    await ui.type('held original chat turn');
    await ui.click('#send-prompt');
    await running.entered;
    await until(() => ui.evaluate('connected && turnBusy && !!document.getElementById("connection-session").textContent'));
    const originalOwner = await ui.evaluate('owner');
    const originalId = await ui.prop('#connection-session', 'textContent');

    await ui.openRail();
    const group = `#sessions button[data-session-group=${q(north.cwd)}]`;
    await ui.ready(group);
    if (await ui.prop(group, 'ariaExpanded') === 'false') await ui.click(group);
    await ui.click(`#sessions button[data-session-id=${q(north.id)}]`);

    const secondTarget = await until(async () => (await pages()).find(page => page.id !== originalTarget), 20000);
    assert.equal(await nativeWindowId(), originalNativeWindow, 'switching chats reuses the same native window');
    secondCdp = await connect(secondTarget.webSocketDebuggerUrl);
    const inSecond = async expression => {
      const { result, exceptionDetails } = await secondCdp.send('Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true });
      if (exceptionDetails) throw new Error(exceptionDetails.text);
      return result.value;
    };
    await until(() => inSecond(`selected?.id === ${q(north.id)} && selected?.cwd === ${q(north.cwd)} &&
      !busy && !catalogBusy && !selectionProblem`), 20000);
    assert.equal(await inSecond('connected'), false, 'the saved target opens as a preview, not an auto-started writer');
    assert.equal(await inSecond('document.hasFocus()'), true, 'the selected chat window is actually activated');
    assert.equal(await ui.evaluate('turnBusy && owner === ' + q(originalOwner)), true,
      'the original writer and its held turn remain alive behind the other chat');

    const secondPrompt = 'independent second chat turn';
    await inSecond(`promptText.value = ${q(secondPrompt)}; promptText.dispatchEvent(new Event('input', { bubbles: true }))`);
    await inSecond('document.getElementById("send-prompt").click()');
    await until(() => inSecond(`connected && !busy && !turnBusy && !admitting &&
      Array.from(document.querySelectorAll('#turns [data-role=user] .message-body')).some(node => node.textContent.includes(${q(secondPrompt)}))`), 20000);
    assert.equal(fixture.server.completionCalls, calls + 2, 'each chat submitted exactly one provider request');
    assert.equal(await inSecond('selected.id'), north.id);
    assert.equal(await inSecond('document.getElementById("connection-session").textContent'), north.id);
    const secondMessages = await inSecond(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'))
      .map(node => node.textContent)`);
    assert.equal(secondMessages.some(message => message.includes('held original chat turn')), false,
      `the retained chat's live turn must not leak into the second view: ${JSON.stringify(secondMessages)}`);
    assert.equal(await inSecond('document.getElementById("return-to-other-chat").hidden'), false);

    if (saved) {
      release();
      await ui.settled();
      assert.equal(await inSecond('document.hasFocus()'), true, 'background completion does not steal focus');
      await inSecond('disconnectChat()');
      await until(() => inSecond('!connected && !busy'));
      const group = `#sessions button[data-session-group=${q(south.cwd)}]`;
      const chat = `#sessions button[data-session-id=${q(south.id)}]`;
      await inSecond(`if (${node(group)}.ariaExpanded === 'false') ${node(group)}.click()`);
      await until(() => inSecond(`!!${node(chat)} && !${node(chat)}.disabled`));
      await inSecond(`${node(chat)}.click()`);
    } else {
      await inSecond('document.getElementById("return-to-other-chat").click()');
    }
    await until(() => ui.evaluate(`document.hasFocus() && connected && owner === ${q(originalOwner)} && turnBusy === ${!saved}`), 20000);
    assert.equal(await nativeWindowId(), originalNativeWindow, 'returning to the held chat reuses that same native window');
    assert.equal(await ui.prop('#connection-session', 'textContent'), originalId);
    assert.equal(await ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'))
      .filter(node => node.textContent.includes('held original chat turn')).length`), 1);
    assert.equal(fixture.server.completionCalls, calls + 2, 'returning did not replay either prompt');
    release();
    await ui.settled();
    assert.equal(fixture.server.completionCalls, calls + 2);
    assert.equal(await ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'))
      .filter(node => node.textContent.includes('held original chat turn')).length`), 1);
  } finally {
    release();
    secondCdp?.close();
  }
});

test('drafts restore text, selection and PNGs only for the original saved chat or local unsent composer', options, async t => {
  const ui = await setup(t), { fixture, north, south } = ui;
  const calls = fixture.server.completionCalls;
  const local = 'Unwritten α draft: image check';
  await ui.type(local);
  const discardedEmptyId = await ui.prop('#connection-session', 'textContent');
  await ui.choose(north);
  const draft = 'North 世界\nsecond line';
  await ui.type(draft);
  const selection = () => ui.evaluate(`['selectionStart','selectionEnd','selectionDirection'].map(key => ${node('#prompt-text')}[key])`);
  await ui.evaluate(`${node('#prompt-text')}.setSelectionRange(2, 7, 'backward')`);
  assert.deepEqual(await selection(), [2, 7, 'backward'], 'initial selection');
  await ui.attach();
  await ui.text('#image-status', '1 PNG attachment ready');
  assert.deepEqual(await selection(), [2, 7, 'backward'], 'after PNG preparation');
  await ui.search('South draft fixture', south, 'title');
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  await ui.type('South only');
  await ui.choose(north);
  assert.deepEqual(await ui.evaluate(`['value','selectionStart','selectionEnd','selectionDirection'].map(key => ${node('#prompt-text')}[key])`),
    [draft, 2, 7, 'backward']);
  assert.equal(await ui.prop('#draft-images img', 'src'), `data:image/png;base64,${ui.bytes.toString('base64')}`);
  await ui.search('NORTH-SAVED-REPLY', north, 'message');
  await until(() => ui.evaluate(`document.activeElement.matches('#turns > li[data-role="assistant"]')`));
  assert.equal(await ui.prop('#prompt-text', 'value'), draft);

  for (const fail of [false, true]) {
    // Hold only the real picker's decode promise so both late outcomes occur
    // after navigation. No mock writer, file chooser result, or IPC response.
    await ui.evaluate(`(() => {
      const decode = Image.prototype.decode;
      Image.prototype.decode = function() {
        Image.prototype.decode = decode;
        return new Promise((resolve, reject) => {
          window.finishFixtureDecode = () => ${fail} ? reject(new Error('fixture decode')) : decode.call(this).then(resolve, reject);
        });
      };
    })()`);
    await ui.attach();
    await until(() => ui.evaluate('typeof window.finishFixtureDecode === "function"'));
    await ui.choose(south);
    await ui.evaluate('window.finishFixtureDecode(); delete window.finishFixtureDecode');
    assert.equal(await ui.prop('#prompt-text', 'value'), 'South only');
    assert.equal(await ui.prop('#image-status', 'textContent'), '');
    assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
    await ui.choose(north);
    assert.equal(await ui.prop('#draft-images', 'childElementCount'), 1);
  }
  await ui.choose(south);
  fs.renameSync(north.file, `${north.file}.original`);
  fs.copyFileSync(`${north.file}.original`, north.file);
  await ui.openRail();
  await ui.click('#refresh-sessions');
  await ui.ready('#refresh-sessions');
  await ui.choose(north);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  assert.equal(fixture.server.completionCalls, calls);
  assert.deepEqual(await fixture.lease(north.cwd, north.id), { held: [], unknown: [] });
  assert.deepEqual(await fixture.lease(south.cwd, south.id), { held: [], unknown: [] });

  await ui.openRail();
  await ui.click('#unsent-chats button');
  await ui.ready('#prompt-text');
  assert.equal(await ui.prop('#prompt-text', 'value'), local);
  assert.equal(await ui.prop('#connection-session', 'textContent'), '');
  assert.equal(fixture.server.completionCalls, calls);
  await ui.attach();
  await ui.text('#image-status', '1 PNG attachment ready');
  await ui.click('#send-prompt');
  await ui.settled();
  await ui.ready('#prompt-text');
  assert.notEqual(await ui.prop('#connection-session', 'textContent'), discardedEmptyId);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  assert.equal(fixture.server.completionCalls, calls + 1);
  assert.deepEqual(fixture.server.lastImageHashes, [createHash('sha256').update(ui.bytes).digest('hex')]);
  await ui.choose(south);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'South only');
});

test('file-only drafts stay with their chat, display the filename in the queue and survive editing', options, async t => {
  const ui = await setup(t), { fixture, north, south } = ui;
  const file = path.join(ui.launch, 'roadmap.md'), saved = path.join(north.cwd, 'North notes.txt');
  fs.writeFileSync(file, 'local fixture');
  fs.writeFileSync(saved, 'saved-chat fixture');
  const calls = fixture.server.completionCalls;
  const attach = async file => {
    await ui.attach(file);
    await ui.text('#draft-images .file-tile-name', path.basename(file));
    await ui.ready('#send-prompt');
  };
  await attach(file);
  await ui.choose(north);
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  await ui.text('#unsent-chats button', 'roadmap.md');
  await attach(saved);
  await ui.choose(south);
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  await ui.choose(north);
  assert.equal(await ui.prop('#draft-images .file-tile-name', 'textContent'), 'North notes.txt');
  await ui.click('#unsent-chats button');
  await ui.ready('#prompt-text');
  assert.equal(await ui.prop('#draft-images .file-tile-name', 'textContent'), 'roadmap.md');
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(fixture.server.completionCalls, calls, 'parking a file never sends it');
  await ui.click('#draft-images .file-tile-remove');
  const running = fixture.server.holdNextReply();
  try {
    await ui.type('hold the file queue');
    await ui.click('#send-prompt');
    await running.entered;
    await ui.ready('#prompt-text');
    await attach(file);
    await ui.click('#send-prompt');
    await ui.text('.follow-up-text', 'File follow-up');
    assert.equal(await ui.prop('.follow-up-images span', 'textContent'), 'roadmap.md');
    await ui.click('.follow-up-row button[popovertarget]');
    await ui.click('.follow-up-menu button');
    assert.equal(await ui.prop('#save-follow-up', 'disabled'), false);
    await ui.click('#save-follow-up');
    await until(() => ui.evaluate("!document.getElementById('edit-follow-up').open"));
    assert.equal(fixture.server.completionCalls, calls + 1);
  } finally { running.release(); }
  await until(() => fixture.server.completionCalls === calls + 2);
  await ui.settled();
  await ui.text('#turns .file-tile-name', 'roadmap.md');
  assert.equal(await ui.prop('#follow-up-rows', 'childElementCount'), 0);
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
});

test('project file mentions expand only the verified chat file and retain refused drafts', options, async t => {
  const ui = await setup(t), { fixture, launch, north, south } = ui;
  const relative = 'nested/quoted ü test.txt', reference = `@"./${relative}" `;
  const outside = path.join(fixture.root, 'outside.txt');
  fs.writeFileSync(outside, 'MENTION-OUTSIDE');
  for (const [cwd, marker] of [[north.cwd, 'NORTH'], [south.cwd, 'SOUTH'], [launch, 'LAUNCH']]) {
    fs.mkdirSync(path.join(cwd, 'nested'));
    fs.writeFileSync(path.join(cwd, relative), `MENTION-${marker}`);
  }
  fs.writeFileSync(path.join(north.cwd, 'nested', 'auth.json'), 'MENTION-OUTSIDE');
  fs.symlinkSync(outside, path.join(north.cwd, 'nested', 'link.txt'));
  const calls = fixture.server.completionCalls;
  const editor = node('#prompt-text');
  const fill = async value => {
    await ui.evaluate(`${editor}.focus()`);
    await ui.type(value);
    await ui.evaluate(`${editor}.setSelectionRange(${value.length}, ${value.length})`);
  };
  const key = name => ui.evaluate(`${editor}.dispatchEvent(new KeyboardEvent('keydown', { key: ${q(name)}, bubbles: true, cancelable: true }))`);
  async function insert() {
    await fill('file mention fixture @nested/quo');
    await ui.text('#file-mention-results', relative);
    // A previous prompt can also match as a chat; round-trip the selection
    // and verify which option is active before inserting it.
    await key('ArrowDown');
    await key('ArrowUp');
    assert.equal(await ui.prop('.mention-option[aria-selected="true"] .mention-option-label', 'textContent'), relative);
    await key('Enter');
    assert.equal(await ui.prop('#prompt-text', 'value'), `file mention fixture ${reference}`);
  }
  async function sendAndCheck(marker, count) {
    await ui.click('#send-prompt');
    await ui.settled();
    await ui.ready('#prompt-text');
    await until(() => fixture.server.completionCalls === calls + count);
    assert.equal(await ui.evaluate(`Array.from(document.querySelectorAll('#turns .message-body')).at(-1).textContent`),
      `Fixture file context: MENTION-${marker}`);
  }
  await fill('file mention fixture @nested/quo');
  await ui.text('#file-mention-results', relative);
  const stale = await ui.evaluate(`(() => {
    const field = ${editor};
    field.value = '@different-file';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const consumed = !field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return [consumed, field.value, field.getAttribute('aria-activedescendant')];
  })()`);
  assert.deepEqual(stale, [true, '@different-file', null], 'a stale option cannot be inserted into a new token');
  await insert();
  assert.equal(fixture.server.completionCalls, calls, 'accepting the autocomplete does not send');
  await sendAndCheck('LAUNCH', 1);
  await ui.choose(north);
  await fill('name@example.test');
  assert.equal(await ui.prop('#file-mentions', 'hidden'), true);
  for (const input of [`@${outside}`, '@../outside.txt', '@nested/auth.json', '@nested/link.txt', '@s:example', '@\"unfinished']) {
    await fill(input);
    await ui.click('#send-prompt');
    await ui.text('#turn-status', 'Choose an available file');
    await ui.ready('#prompt-text');
    assert.equal(await ui.prop('#prompt-text', 'value'), input);
    assert.equal(fixture.server.completionCalls, calls + 1);
  }
  const filename = path.join(north.cwd, relative);
  for (const replaceWithLink of [true, false]) {
    await insert();
    fs.renameSync(filename, `${filename}.original`);
    if (replaceWithLink) fs.symlinkSync(path.join(south.cwd, relative), filename);
    await ui.click('#send-prompt');
    await ui.text('#turn-status', 'Choose an available file');
    await ui.ready('#prompt-text');
    assert.equal(await ui.prop('#prompt-text', 'value'), `file mention fixture ${reference}`);
    assert.equal(fixture.server.completionCalls, calls + 1);
    fs.renameSync(`${filename}.original`, filename);
  }
  await insert();
  await sendAndCheck('NORTH', 2);
  await ui.choose(south);
  await fill('@nested/quo');
  await fill('no mention here');
  await insert();
  await sendAndCheck('SOUTH', 3);
});

test('Steer interrupts a held reply immediately, sends the selected PNG, and preserves the FIFO', options, async t => {
  const ui = await setup(t), { fixture } = ui;
  const second = path.join(ui.launch, 'second.png');
  const pixel = await ui.evaluate(`(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 2; canvas.height = 1;
    const context = canvas.getContext('2d');
    context.fillStyle = '#abc123'; context.fillRect(0, 0, 2, 1);
    return canvas.toDataURL('image/png').split(',')[1];
  })()`);
  fs.writeFileSync(second, Buffer.from(pixel, 'base64'));
  fs.writeFileSync(path.join(ui.launch, 'queue marker.txt'), 'MENTION-LAUNCH');
  const duplicate = 'queue-duplicate file mention fixture @"./queue marker.txt"';
  const send = async text => { await ui.type(text); await ui.click('#send-prompt'); };
  const add = async (text, image) => {
    await ui.type(text);
    if (image) { await ui.attach(image); await ui.text('#image-status', 'PNG attachment ready'); }
    await ui.click('#send-prompt');
    await until(() => ui.evaluate(`${node('#prompt-text')}.value === ''`));
  };
  const queueTexts = () => ui.evaluate(`Array.from(document.querySelectorAll('.follow-up-text'), node => node.textContent)`);
  const action = async (row, name) => {
    const locator = `.follow-up-row:nth-child(${row})`;
    await ui.click(`${locator} button[popovertarget]`);
    await ui.evaluate(`Array.from(${node(`${locator} .follow-up-menu`)}.querySelectorAll('button')).find(b => b.textContent === ${q(name)}).click()`);
  };
  const steer = row => ui.click(`.follow-up-row:nth-child(${row}) .follow-up-steer`);
  const calls = fixture.server.completionCalls;
  const before = fixture.server.requestObservations.length;
  const running = fixture.server.holdNextReply();
  await send('queue-parent-one');
  await running.entered;
  await until(() => ui.evaluate(`${node('#send-prompt')}.hidden && !${node('#stop-prompt')}.hidden`));
  await ui.evaluate(`${node('#prompt-text')}.value = 'unsent follow-up'; ${node('#prompt-text')}.dispatchEvent(new Event('input'))`);
  assert.equal(await ui.evaluate(`${node('#stop-prompt')}.checkVisibility() && ${node('#send-prompt')}.checkVisibility()`), true);
  await add('queue-alpha');
  await add('queue-beta');
  await add('queue-gamma');
  await add(duplicate, ui.png);
  await add(duplicate, second);
  await action(1, 'Edit message');
  await ui.evaluate(`${node('#edit-follow-up-text')}.value = 'queue-alpha edited'`);
  await ui.click('#save-follow-up');
  await until(() => ui.evaluate(`!${node('#edit-follow-up')}.open`));
  await action(2, 'Move up');
  await action(3, 'Remove');
  assert.deepEqual(await queueTexts(), ['queue-beta', 'queue-alpha edited', duplicate, duplicate]);
  assert.equal(fixture.server.completionCalls, calls + 1, 'held follow-ups never reach the provider');
  const replacement = fixture.server.holdNextReply();
  await steer(4);
  await replacement.entered;
  assert.equal(fixture.server.completionCalls, calls + 2, 'replacement starts before the original reply is released');
  running.release();
  await until(async () => (await queueTexts()).length === 3);
  assert.deepEqual(await queueTexts(), ['queue-beta', 'queue-alpha edited', duplicate]);
  await action(1, 'Edit message');
  replacement.release();
  await ui.settled();
  assert.equal(fixture.server.completionCalls, calls + 2, 'the FIFO waits while a held row is being edited');
  await ui.click('#edit-follow-up button[value=cancel]');
  await until(() => fixture.server.completionCalls === calls + 5, 18000);
  await ui.settled();
  await until(async () => (await queueTexts()).length === 0);
  const transcriptUsers = () => ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'), node => node.textContent)`);
  assert.deepEqual(await transcriptUsers(), ['queue-parent-one', duplicate, 'queue-beta', 'queue-alpha edited', duplicate]);
  const received = await ui.evaluate(`document.querySelectorAll('#turns [data-role=user]')[1].querySelector('img').src`);
  await ui.text('#turns', 'Fixture file context: MENTION-LAUNCH');
  assert.equal(createHash('sha256').update(Buffer.from(received.split(',')[1], 'base64')).digest('hex'),
    createHash('sha256').update(fs.readFileSync(second)).digest('hex'));
  assert.ok(fixture.server.requestObservations.slice(before + 1, before + 2)
    .some(request => request.imageHashes.includes(createHash('sha256').update(fs.readFileSync(second)).digest('hex'))));

  const held = fixture.server.holdNextReply();
  await send('queue-parent-stop');
  await held.entered;
  await add('queue-after-stop');
  await add('queue-gamma');
  assert.equal(await ui.prop('#stop-prompt', 'ariaLabel'), 'Stop reply');
  const stopCalls = fixture.server.completionCalls;
  await ui.click('#stop-prompt');
  await ui.text('#queue-status', 'Queue paused');
  await until(async () => (await queueTexts()).length === 2);
  held.release();
  await ui.ready('#resume-queue');
  assert.deepEqual(await queueTexts(), ['queue-after-stop', 'queue-gamma']);
  assert.equal((await transcriptUsers()).includes('queue-gamma'), false);
  assert.equal(fixture.server.completionCalls, stopCalls);
  await ui.type('independent composer draft');
  await ui.click('#resume-queue');
  await until(() => fixture.server.completionCalls === stopCalls + 2);
  await ui.settled();
  assert.deepEqual((await transcriptUsers()).slice(-3), ['queue-parent-stop', 'queue-after-stop', 'queue-gamma']);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'independent composer draft');
});

test('retry recovers a live or saved failed reply without replaying input or draining the queue', options, async t => {
  const ui = await setup(t), { fixture, north, south } = ui;
  const send = async text => { await ui.type(text); await ui.click('#send-prompt'); };
  const users = () => ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'), row => row.textContent)`);
  const waitRetry = async () => {
    await ui.ready('#retry-reply');
    assert.equal(await ui.prop('#retry-reply', 'hidden'), false);
  };
  const held = fixture.server.holdNextReply();
  const before = fixture.server.completionCalls;
  await send('retry-once live');
  await held.entered;
  await send('queue-after-stop');
  await ui.type('Draft survives Retry');
  await ui.attach();
  await ui.text('#image-status', 'PNG attachment ready');
  held.release();
  await ui.text('#turn-status', 'HTTP 503'); await ui.settled();
  await waitRetry();
  await ui.text('#queue-status', 'Queue paused');
  await ui.click('#retry-reply');
  await ui.native('Retry failed OMP reply', 'Retry reply');
  await ui.settled();
  await ui.ready('#prompt-text');
  assert.deepEqual(await users(), ['retry-once live']);
  assert.equal(await ui.prop('#retry-reply', 'hidden'), true);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'Draft survives Retry');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 1);
  assert.equal(await ui.prop('.follow-up-text', 'textContent'), 'queue-after-stop');
  assert.equal(fixture.server.completionCalls, before + 2);

  for (const [chat, marker] of [[north, 'retry-once saved'], [south, 'retry-once stale']]) {
    const writer = await fixture.cliWriter(chat.cwd, chat.file);
    assert.equal((await writer.promptOutcome(marker)).result.status, 'error');
    await writer.close();
  }
  await ui.choose(north);
  await waitRetry();
  assert.equal(await ui.prop('#connection-details', 'hidden'), true);
  assert.deepEqual(await fixture.lease(north.cwd, north.id), { held: [], unknown: [] });
  const beforeSaved = fixture.server.completionCalls;
  const deniedOwner = await ui.evaluate('window.ompDesktop.retryReply(-1)');
  assert.equal(deniedOwner.status, 'unavailable');
  await ui.type('Saved preview draft');
  await ui.click('#retry-reply');
  await ui.native('Retry failed OMP reply', 'Retry reply');
  await ui.settled();
  assert.deepEqual(await users(), ['seed north workspace', 'retry-once saved']);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'Saved preview draft');
  assert.equal(fixture.server.completionCalls, beforeSaved + 1);

  await ui.choose(south);
  await waitRetry();
  const newer = await fixture.cliWriter(south.cwd, south.file);
  await newer.prompt('Valid newer turn');
  await newer.close();
  const beforeStale = fixture.server.completionCalls;
  await ui.click('#retry-reply');
  await ui.text('#turn-status', 'The failed reply changed');
  assert.equal(fixture.server.completionCalls, beforeStale);
  assert.deepEqual(await users(), ['seed south workspace', 'retry-once stale', 'Valid newer turn']);

  fs.writeFileSync(path.join(ui.launch, 'marker.txt'), 'Completed fixture read');
  await ui.openRail();
  await ui.click('#new-chat');
  await ui.click('#new-chat-here');
  await send('fixture read');
  await ui.settled();
  const completedTools = fixture.server.toolReceipts.length;
  assert.equal(completedTools, 1);
  await send('retry-once tools');
  await ui.text('#turn-status', 'HTTP 503'); await ui.settled();
  await waitRetry();
  const toolsCalls = fixture.server.completionCalls;

  await ui.click('#retry-reply');
  await ui.native('Retry failed OMP reply', 'Cancel');
  await ui.text('#turn-status', 'Retry canceled');
  assert.equal(fixture.server.completionCalls, toolsCalls);
  await ui.click('#retry-reply');
  await ui.native('Retry failed OMP reply', 'Retry reply');
  await ui.settled();
  assert.equal(fixture.server.completionCalls, toolsCalls + 1);
  assert.equal(fixture.server.toolReceipts.length, completedTools);
  assert.deepEqual(await users(), ['fixture read', 'retry-once tools']);

  await ui.choose(north);
  const oracle = await fixture.cliWriter(north.cwd, north.file);
  const entries = (await oracle.command('get_entries')).entries;
  await oracle.close();
  const original = entries.filter(entry => entry.message?.role === 'user')
    .filter(entry => JSON.stringify(entry.message.content).includes('retry-once saved'));
  assert.equal(original.length, 1, 'OMP retains exactly one original user entry');
  assert.equal(entries.some(entry => entry.message?.role === 'user' && JSON.stringify(entry.message.content).includes('/retry')), false);
});

test('streaming follows the tail while at bottom and leaves a scrolled-up reader in place until Jump to latest', options, async t => {
  const ui = await setup(t);
  await ui.choose(ui.north);
  const state = () => ui.evaluate(`(() => {
    const el = document.querySelector('#turns');
    const replies = Array.from(document.querySelectorAll('#turns > li[data-role=assistant]'));
    const last = replies.at(-1);
    const jump = document.querySelector('#jump-reply');
    return { scrollTop: el.scrollTop, distance: el.scrollHeight - el.clientHeight - el.scrollTop,
      overflow: el.scrollHeight - el.clientHeight, jumpHidden: jump.hidden,
      lastText: last?.textContent || '', replies: replies.length };
  })()`);

  const initial = await state();
  await ui.type('scroll follow fixture');
  await ui.click('#send-prompt');
  await until(async () => {
    const s = await state();
    return s.replies > initial.replies && s.lastText.includes('Paragraph 3');
  });
  const samples = [];
  let sawOverflow = false, stayedAtBottom = true;
  const firstDeadline = Date.now() + 20000;
  while (Date.now() < firstDeadline) {
    const s = await state();
    if (s.overflow > 24) {
      sawOverflow = true;
      if (s.distance > 24 || !s.jumpHidden) stayedAtBottom = false;
      samples.push({ scrollTop: s.scrollTop, distance: s.distance, jumpHidden: s.jumpHidden, length: s.lastText.length });
    }
    if (s.lastText.includes('END-SCROLL') && await ui.evaluate('!busy && !turnBusy && !admitting')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await ui.settled();
  const finished = await state();
  assert.ok(sawOverflow, 'streamed reply must overflow the viewport to test follow behavior');
  assert.equal(stayedAtBottom, true, `streaming stayed at the bottom: ${q(samples.slice(0, 8))}`);
  assert.ok(finished.distance <= 24, `settled reply remains at the bottom: ${q(finished)}`);
  assert.equal(finished.jumpHidden, true);

  await ui.type('scroll follow fixture');
  await ui.click('#send-prompt');
  await until(async () => {
    const s = await state();
    return s.replies > finished.replies && s.lastText.includes('Paragraph 6');
  });
  assert.equal((await state()).jumpHidden, true, 'a new response follows while the reader is at the bottom');
  const box = await ui.evaluate(`(() => {
    const r = document.querySelector('#turns').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: -1600 });
  await until(() => ui.evaluate(`!${node('#jump-reply')}.hidden`));
  const scrolledUp = await state();
  assert.ok(scrolledUp.distance > 100, `wheel-up moved away from the tail: ${q(scrolledUp)}`);
  await until(async () => (await state()).lastText.length > scrolledUp.lastText.length + 100);
  const whileScrolled = await state();
  assert.ok(Math.abs(whileScrolled.scrollTop - scrolledUp.scrollTop) <= 2,
    `new deltas do not yank a scrolled-up reader down: ${q({ scrolledUp, whileScrolled })}`);
  assert.equal(whileScrolled.jumpHidden, false);

  await ui.click('#jump-reply');
  await until(async () => {
    const s = await state();
    return s.jumpHidden && s.distance <= 24;
  });
  let resumedFollowing = true;
  const secondDeadline = Date.now() + 20000;
  while (Date.now() < secondDeadline) {
    const s = await state();
    if (s.overflow > 24 && (s.distance > 24 || !s.jumpHidden)) resumedFollowing = false;
    if (s.lastText.includes('END-SCROLL') && await ui.evaluate('!busy && !turnBusy && !admitting')) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await ui.settled();
  assert.equal(resumedFollowing, true, 'Jump to latest resumes following the streaming tail');
  const finalState = await state();
  assert.ok(finalState.distance <= 24, `settled streaming reply stays at the bottom: ${q(finalState)}`);
});

test('copy reply and code use the real clipboard for live and saved exact source text', options, async t => {
  const ui = await setup(t);
  const body = '  const word = "λ";  \n' +
    Array.from({ length: 20 }, (_, i) => 'const line' + i + ' = "' + 'x'.repeat(90) + '";').join('\n') + '\n\n';
  const reply = 'Keep **Unicode 世界** and `punctuation`.\n\n```js\n' + body + '```\n\n> A final line.';
  const xdotool = promisify(execFile);
  const { DISPLAY, XAUTHORITY } = ui.display;
  const xenv = { ...ui.fixture.env, PATH: process.env.PATH, DISPLAY, XAUTHORITY };
  const { stdout: windowId } = await xdotool('xdotool', ['search', '--sync', '--onlyvisible', '--pid', String(ui.win.pid),
    '--name', '^OMP desktop$'], { env: xenv, timeout: 5000 });
  assert.match(windowId.trim(), /^\d+$/u);
  await ui.evaluate(`(() => {
    const scratch = document.createElement('textarea');
    scratch.id = 'clipboard-scratch';
    scratch.setAttribute('aria-label', 'Fixture clipboard scratchpad');
    document.body.append(scratch);
  })()`);
  async function paste() {
    await ui.evaluate(`${node('#clipboard-scratch')}.value = ''; ${node('#clipboard-scratch')}.focus()`);
    await xdotool('xdotool', ['windowfocus', '--sync', windowId.trim(), 'key', 'ctrl+v'], { env: xenv, timeout: 5000 });
    await until(() => ui.prop('#clipboard-scratch', 'value'));
    return ui.prop('#clipboard-scratch', 'value');
  }
  async function copy(selector, label, expected) {
    await ui.evaluate(`${node(selector)}.focus(); ${node(selector)}.click()`);
    await ui.text('#clipboard-status', `Copied ${label}.`);
    assert.equal(await ui.evaluate(`document.activeElement === ${node(selector)}`), true);
    assert.equal(await paste(), expected);
  }

  await ui.choose(ui.north);
  await ui.type('slow reply');
  await ui.click('#send-prompt');
  const liveRow = '#turns > li:last-child[data-role=assistant]';
  await ui.text(`${liveRow} .message-body`, 'Hello ');
  assert.equal(await ui.evaluate(`!!${node(`${liveRow} .chat-copy`)}`), false, 'a speculative delta has no copy action');
  await ui.click('#stop-prompt');
  await ui.settled();

  await ui.type('copy markdown fixture');
  await ui.click('#send-prompt');
  await ui.settled();
  const replyButton = `${liveRow} .message-footer > .chat-copy-reply`, codeButton = `${liveRow} .fenced-code .chat-copy-code`;
  const fencedCode = `${liveRow} .fenced-code`;
  await until(() => ui.evaluate(`!!${node(replyButton)}`));
  assert.equal(await ui.prop(`${liveRow} .fenced-code .fenced-code-head`, 'parentElement.classList.contains("fenced-code")'), true);
  assert.equal(await ui.prop(`${liveRow} .fenced-code-language`, 'textContent'), 'js');
  assert.equal(await ui.prop(replyButton, 'ariaLabel'), 'Copy reply');
  assert.equal(await ui.prop(replyButton, 'textContent'), '');
  assert.equal(await ui.prop(codeButton, 'ariaLabel'), 'Copy code');
  assert.equal(await ui.prop(codeButton, 'textContent'), '');
  assert.equal(await ui.evaluate(`${node(codeButton)}.querySelector('use')?.getAttribute('href')`), '#i-copy');
  assert.equal(await ui.prop(`${liveRow} pre code`, 'textContent'), body);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 });
  await ui.evaluate(`document.activeElement?.blur?.()`);
  const codeLayout = await ui.evaluate(`(() => {
    const wrap = ${node(fencedCode)}, pre = ${node(`${fencedCode} pre`)}, button = ${node(codeButton)};
    const style = getComputedStyle(pre);
    return { position: getComputedStyle(wrap).position, whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap,
      scrollWidth: pre.scrollWidth, clientWidth: pre.clientWidth, buttonOpacity: getComputedStyle(button).opacity,
      buttonPointerEvents: getComputedStyle(button).pointerEvents };
  })()`);
  assert.equal(codeLayout.position, 'relative');
  assert.equal(codeLayout.whiteSpace, 'pre-wrap');
  assert.equal(codeLayout.overflowWrap, 'anywhere');
  assert.ok(codeLayout.scrollWidth <= codeLayout.clientWidth + 1, `code wrapped without lateral overflow: ${q(codeLayout)}`);
  assert.equal(codeLayout.buttonOpacity, '1', 'Copy code is discoverable before hovering');
  assert.equal(codeLayout.buttonPointerEvents, 'auto');
  await ui.evaluate(`${node(fencedCode)}.scrollIntoView({block: 'center'})`);
  const codeBox = await ui.evaluate(`(() => { const r = ${node(fencedCode)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: codeBox.x, y: codeBox.y });
  await until(() => ui.evaluate(`getComputedStyle(${node(codeButton)}).opacity === '1'`));
  assert.equal(await ui.evaluate(`getComputedStyle(${node(codeButton)}).pointerEvents`), 'auto');
  await ui.evaluate(`(() => {
    const turns = document.querySelector('#turns'), wrap = ${node(fencedCode)};
    turns.scrollTop += wrap.getBoundingClientRect().top - turns.getBoundingClientRect().top + 90;
  })()`);
  const visibleCode = await ui.evaluate(`(() => {
    const turns = document.querySelector('#turns').getBoundingClientRect(), wrap = ${node(fencedCode)}.getBoundingClientRect();
    return { x: wrap.left + wrap.width / 2, y: Math.min(wrap.bottom - 20, Math.max(wrap.top + 80, turns.top + 80)) };
  })()`);
  await ui.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: visibleCode.x, y: visibleCode.y });
  await until(() => ui.evaluate(`getComputedStyle(${node(codeButton)}).opacity === '1'`));
  const stickyCode = await ui.evaluate(`(() => {
    const turns = document.querySelector('#turns').getBoundingClientRect(), wrap = ${node(fencedCode)}.getBoundingClientRect();
    const button = ${node(codeButton)}.getBoundingClientRect();
    return { turnsTop: turns.top, turnsRight: turns.right, wrapTop: wrap.top, wrapRight: wrap.right,
      buttonTop: button.top, buttonRight: button.right };
  })()`);
  assert.ok(stickyCode.wrapTop < stickyCode.turnsTop - 20, `long code scrolled under the viewport: ${q(stickyCode)}`);
  assert.ok(stickyCode.buttonTop >= stickyCode.turnsTop && stickyCode.buttonTop <= stickyCode.turnsTop + 32,
    `copy icon floats at the top of the scrolled code: ${q(stickyCode)}`);
  assert.ok(stickyCode.buttonTop > stickyCode.wrapTop + 20, `copy icon followed the block top instead of floating: ${q(stickyCode)}`);
  assert.ok(stickyCode.buttonRight <= stickyCode.turnsRight && stickyCode.buttonRight >= stickyCode.wrapRight - 40,
    `copy icon stays in the top-right corner: ${q(stickyCode)}`);
  await copy(replyButton, 'reply', reply);
  await copy(codeButton, 'code', body);
  assert.equal(await ui.evaluate(`${node(codeButton)}.querySelector('use')?.getAttribute('href')`), '#i-check');
  assert.equal(await ui.prop(codeButton, 'ariaLabel'), 'Copied code');

  await ui.evaluate('disconnectChat()');
  await ui.text('#connection-status', 'Viewing saved conversation');
  assert.equal(await ui.prop('#connection-details', 'hidden'), true);
  await copy(replyButton, 'reply', reply);
  await copy(codeButton, 'code', body);
  assert.equal(await ui.evaluate(`!!document.querySelector('#turns [data-role=user] .chat-copy-code')`), false);

  // Exercise an actual host refusal through the action on the same X display.
  // The input fits in fewer than MAX_LOGICAL JavaScript characters but not UTF-8 bytes.
  await ui.evaluate(`(() => {
    const button = window.createChatCopyButton('界'.repeat(${Math.floor(MAX_LOGICAL / 3) + 1}), 'reply');
    button.id = 'oversized-clipboard-fixture';
    document.body.append(button);
    button.focus();
    button.click();
  })()`);
  await ui.text('#clipboard-status', 'Could not copy text.');
  assert.equal(await ui.evaluate(`document.activeElement.id`), 'oversized-clipboard-fixture');
  assert.equal(await paste(), body, 'a refused write did not replace the clipboard');
});

test('Session Info reports installed OMP context and priced usage for the current writer only', options, async t => {
  const ui = await setup(t, { usageModels: true });
  const usage = '#session-usage', dialog = '#session-info-dialog';
  const data = key => ui.prop(`[data-usage=${q(key)}]`, 'textContent');
  const raw = await ui.evaluate(`[
    window.formatCompactSessionUsage({context:{tokens:50000,capacity:200000,percent:25},stats:{cost:0.42}}),
    window.formatCompactSessionUsage({context:{tokens:70000,capacity:50000,percent:140},stats:{cost:0}}),
    window.formatCompactSessionUsage({context:{tokens:1234}}),
    window.formatCompactSessionUsage({context:{capacity:16384}}),
    window.formatCompactSessionUsage()
  ]`);
  assert.deepEqual(raw, ['25.0%/200K · $0.42', '140.0%/50K · $0.00', '1.2K/? · —', '?/16K · —', '— · —']);
  await ui.text(usage, '$0.00');
  const id = await ui.prop('#connection-session', 'textContent');
  const originalOwner = await ui.evaluate('owner');
  const selectModel = async id => {
    await ui.click('#model-options-trigger');
    await ui.click('#browse-models');
    await until(() => ui.evaluate(`Array.from(document.querySelectorAll('#model-options-list button')).some(b => b.textContent.includes(${q(id)}))`));
    await ui.evaluate(`Array.from(document.querySelectorAll('#model-options-list button')).find(b => b.textContent.includes(${q(id)})).click()`);
    await ui.text('#chat-model', `localfixture/${id}`);
  };
  const send = async text => { await ui.type(text); await ui.click('#send-prompt'); };
  await selectModel('usage-8k');
  await ui.text(usage, '/8.2K · $0.00');
  await send('usage');
  await ui.settled();
  await until(async () => {
    const compact = await ui.prop(usage, 'textContent');
    return /\d+\.\d%\/8\.2K · \$/u.test(compact) && !compact.endsWith('$0.00');
  });
  const first = await ui.prop(usage, 'textContent');
  await selectModel('usage-16k');
  assert.notEqual(await ui.prop(usage, 'textContent'), first, 'the old model’s occupancy is cleared immediately');
  await ui.text(usage, '/16K');
  await send('slow reply');
  await ui.text('#turns', 'Hello ');
  await ui.click('#stop-prompt');
  await ui.settled();
  await send('provider failure');
  await ui.text('#turn-status', 'HTTP 400'); await ui.settled();
  // Check the persisted comparison after a fresh priced success: OMP can
  // recompute occupancy on resume after an aborted or failed response.
  await send('usage');
  await ui.settled();
  await ui.click(usage);
  await ui.text('#session-info-body', 'localfixture/usage-16k');
  await until(async () => await data('userMessages') === '4');
  assert.equal(await data('id'), id);
  assert.equal(await data('profile'), 'qa');
  assert.equal(await data('cwd'), ui.launch);
  await ui.text(dialog, 'Additional diagnostics available in interactive OMP');
  await ui.click('#copy-journal-path');
  await ui.text('#journal-copy-status', 'Copied journal path.');
  assert.equal(await data('journal'), path.basename(await data('journal')));
  const shown = Object.fromEntries(await ui.evaluate(`Array.from(document.querySelectorAll('#session-info-body [data-usage]'), item => [item.dataset.usage, item.textContent])`));
  const compact = await ui.prop(usage, 'textContent');
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => ui.evaluate(`!${node(dialog)}.open && document.activeElement === ${node(usage)}`));
  await ui.evaluate('disconnectChat()');
  await ui.text('#connection-status', 'Viewing saved conversation');
  // A passive preview exposes its last recorded token count without inheriting
  // the old live writer's price or percentage.
  assert.equal(await ui.prop(usage, 'textContent'), '512/?');
  assert.equal((await ui.evaluate(`window.ompDesktop.getChatSessionInfo(${q(originalOwner)})`)).status, 'unavailable');

  const root = path.join(ui.fixture.agent, 'sessions');
  const journal = fs.readdirSync(root, { recursive: true }).find(name => path.basename(name) === shown.journal);
  assert.ok(journal);
  const oracle = await ui.fixture.cliWriter(ui.launch, path.join(root, journal));
  const state = await oracle.command('get_state'), stats = await oracle.command('get_session_stats');
  await oracle.close();
  assert.equal(stats.sessionId, id);
  assert.equal(state.model.id, 'usage-16k');
  assert.equal(shown.capacity, state.contextUsage.contextWindow.toLocaleString('en-US'));
  // A newly resumed CLI may not have rebuilt the last live writer's context
  // occupancy yet; compare when OMP supplies it, never replace the live figure.
  if (state.contextUsage.tokens > 0) {
    assert.equal(shown.tokensUsed, state.contextUsage.tokens.toLocaleString('en-US'));
    assert.equal(shown.percent, `${state.contextUsage.percent.toFixed(1)}%`);
  } else assert.ok(Number(shown.tokensUsed.replaceAll(',', '')) > 0);
  assert.ok(Number(shown.input.replaceAll(',', '')) > 0);
  assert.equal(shown.userMessages, String(stats.userMessages));
  // OMP's resumed RPC stats may start a fresh usage ledger even while the
  // persisted active-branch context and message counts remain unchanged.
  if (stats.tokens.input > 0) assert.equal(shown.input, stats.tokens.input.toLocaleString('en-US'));
  if (stats.cost > 0) assert.equal(shown.cost, `$${stats.cost.toFixed(2)}`);
  else assert.ok(Number(shown.cost.slice(1)) > 0, 'the live writer reported its actual priced turn');
  assert.equal(compact, `${shown.percent}/16K · ${shown.cost}`);
  await ui.choose(ui.south);
  const passiveUsage = await ui.evaluate(`window.ompDesktop.previewSession(highlightedHandle).then(preview =>
    preview.context ? window.formatSessionContextUsage(preview.context) : 'Session Info')`);
  assert.equal(await ui.prop(usage, 'textContent'), passiveUsage);
  assert.notEqual(await ui.prop(usage, 'textContent'), compact);
  assert.deepEqual(await ui.fixture.lease(ui.south.cwd, ui.south.id), { held: [], unknown: [] });
  const calls = ui.fixture.server.completionCalls;
  await ui.click(usage);
  await ui.text('#session-info-body', ui.south.id);
  assert.equal(ui.fixture.server.completionCalls, calls, 'opening saved-chat usage never sends a prompt');
});

test('fullscreen reply batches deltas, handles dismiss/reopen, flushes on interruption, and prevents stale writes', options, async t => {
  const ui = await setup(t);
  const res = await ui.evaluate(`(async () => {
    const browserPanel = document.getElementById('browser-panel');
    browserPanel.hidden = false;
    setBrowserFullscreen(true);
    const popup = document.getElementById('browser-reply-popup');
    const body = document.getElementById('browser-reply-popup-body');
    const reopen = document.getElementById('browser-reply-reopen');
    const closeBtn = document.getElementById('browser-reply-popup-close');

    // Burst of deltas schedules at most one rAF paint.
    const origRender = window.renderMessageText;
    let popupRenders = 0;
    window.renderMessageText = (el, ...rest) => {
      if (el === body) popupRenders++;
      return origRender(el, ...rest);
    };
    try {
      const msgId = 'fs-burst-1';
      for (let i = 0; i < 12; i++) {
        applyTurn({ kind: 'delta', messageId: msgId, role: 'assistant', text: 'chunk' + i + ' ', generation: owner });
      }
      const rendersBeforeFrame = popupRenders;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rendersAfterFrame = popupRenders;
      const textAfterBurst = body.textContent;

      // Dismiss and reopen
      closeBtn.click();
      const hiddenWhenDismissed = popup.hidden && !reopen.hidden;
      reopen.click();
      const shownWhenReopened = !popup.hidden && reopen.hidden;

      // Pending frame followed by interruption flushes synchronously
      const msgId2 = 'fs-interrupt-2';
      applyTurn({ kind: 'delta', messageId: msgId2, role: 'assistant', text: 'partial before abort', generation: owner });
      applyTurn({ kind: 'result', status: 'interrupted', settled: true, generation: owner });
      const textAfterInterrupt = body.textContent;

      // Pending frame followed by final renders final once, no stale write after
      const msgId3 = 'fs-final-3';
      applyTurn({ kind: 'delta', messageId: msgId3, role: 'assistant', text: 'stale partial', generation: owner });
      applyTurn({ kind: 'message', messageId: msgId3, role: 'assistant', text: 'canonical final text', generation: owner });
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const textAfterFinal = body.textContent;

      // Pending frame followed by exiting fullscreen produces zero deferred writes
      const msgId4 = 'fs-exit-4';
      const rendersBeforeExit = popupRenders;
      applyTurn({ kind: 'delta', messageId: msgId4, role: 'assistant', text: 'must not write after exit', generation: owner });
      setBrowserFullscreen(false);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rendersAfterExit = popupRenders - rendersBeforeExit;

      return {
        rendersBeforeFrame,
        rendersAfterFrame,
        hasBurstText: textAfterBurst.includes('chunk0') && textAfterBurst.includes('chunk11'),
        hiddenWhenDismissed,
        shownWhenReopened,
        hasInterruptText: textAfterInterrupt.includes('partial before abort'),
        textAfterFinal: textAfterFinal.trim(),
        rendersAfterExit,
      };
    } finally {
      window.renderMessageText = origRender;
      setBrowserFullscreen(false);
    }
  })()`);
  assert.equal(res.rendersBeforeFrame, 0);
  assert.equal(res.rendersAfterFrame, 1);
  assert.equal(res.hasBurstText, true);
  assert.equal(res.hiddenWhenDismissed, true);
  assert.equal(res.shownWhenReopened, true);
  assert.equal(res.hasInterruptText, true);
  assert.equal(res.textAfterFinal, 'canonical final text');
  assert.equal(res.rendersAfterExit, 0);
});
