const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

async function setup(t) {
  const fixture = await createResumeFixture(omp);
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
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'images:\n  noAutoResize: true\n');
  display = await privateDisplay(fixture.root, fixture.env);
  win = await fixtureWindow({ ...fixture.env, PATH: `${path.dirname(omp)}:${fixture.env.PATH}`, OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd: launch, binary: process.env.OMP_DESKTOP_TEST_BINARY });
  const { evaluate, cdp } = win;
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
  async function click(selector) { await ready(selector); await evaluate(`${node(selector)}.click()`); }
  const prop = (selector, value) => evaluate(`${node(selector)}?.${value}`);
  const text = (selector, value) => until(() => evaluate(`${node(selector)}.textContent.includes(${q(value)})`));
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
    const query = node('#session-search-query');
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
  return { fixture, launch, north, south, png, bytes, evaluate, prop, text, click, ready, search, choose, openRail, attach, type };
}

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
  await ui.text('#turn-status', 'session settled');
  await ui.ready('#prompt-text');
  assert.notEqual(await ui.prop('#connection-session', 'textContent'), discardedEmptyId);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  assert.equal(fixture.server.completionCalls, calls + 1);
  assert.deepEqual(fixture.server.lastImageHashes, [createHash('sha256').update(ui.bytes).digest('hex')]);
  await ui.choose(south);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'South only');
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
    await key('ArrowDown');
    await key('Enter');
    assert.equal(await ui.prop('#prompt-text', 'value'), `file mention fixture ${reference}`);
  }
  async function sendAndCheck(marker, count) {
    await ui.click('#send-prompt');
    await ui.text('#turn-status', 'session settled');
    await ui.ready('#prompt-text');
    assert.equal(fixture.server.completionCalls, calls + count);
    assert.equal(await ui.evaluate(`Array.from(document.querySelectorAll('#turns .message-body')).at(-1).textContent`),
      `Fixture file context: MENTION-${marker}`);
  }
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

test('follow-up rows edit and drain in order, steer the selected duplicate and restore on Stop', options, async t => {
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
  const steeredDuplicate = 'queue-duplicate file mention fixture "./queue marker.txt"';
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
  await until(() => ui.evaluate(`${node('#send-prompt')}.ariaLabel === 'Queue follow-up'`));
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
  await steer(4);
  await ui.text('#native-steering', '1 pending');
  assert.deepEqual(await queueTexts(), ['queue-beta', 'queue-alpha edited', duplicate]);
  assert.equal(fixture.server.completionCalls, calls + 1);
  await action(1, 'Edit message');
  running.release();
  await ui.text('#turn-status', 'session settled');
  assert.equal(fixture.server.completionCalls, calls + 2, 'the FIFO waits while a held row is being edited');
  await ui.click('#edit-follow-up button[value=cancel]');
  await until(() => fixture.server.completionCalls === calls + 5, 18000);
  await ui.text('#turn-status', 'session settled');
  await until(async () => (await queueTexts()).length === 0);
  const transcriptUsers = () => ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=user] .message-body'), node => node.textContent)`);
  assert.deepEqual(await transcriptUsers(), ['queue-parent-one', steeredDuplicate, 'queue-beta', 'queue-alpha edited', duplicate]);
  assert.deepEqual(await ui.evaluate(`Array.from(document.querySelectorAll('#turns [data-role=assistant] .message-body'), node => node.textContent)
    .filter(text => text.startsWith('Fixture file context:')).filter((text, index, all) => index === 0 || index === all.length - 1)`),
    ['Fixture file context: none', 'Fixture file context: MENTION-LAUNCH']);
  assert.equal(await ui.evaluate(`document.querySelectorAll('.steered-label').length`), 1);
  const received = await ui.prop('#turns [data-role=user]:nth-child(n+2):has(.steered-label) img', 'src');
  assert.equal(createHash('sha256').update(Buffer.from(received.split(',')[1], 'base64')).digest('hex'),
    createHash('sha256').update(fs.readFileSync(second)).digest('hex'));
  assert.ok(fixture.server.requestObservations.slice(before + 1, before + 2)
    .some(request => request.imageHashes.includes(createHash('sha256').update(fs.readFileSync(second)).digest('hex'))));

  const held = fixture.server.holdNextReply();
  await send('queue-parent-stop');
  await held.entered;
  await add('queue-after-stop');
  await add('queue-gamma');
  await steer(2);
  await ui.text('#native-steering', '1 pending');
  await ui.type('independent composer draft');
  const stopCalls = fixture.server.completionCalls;
  await ui.click('#stop-prompt');
  await ui.text('#queue-status', 'Queue paused');
  await until(async () => (await queueTexts()).length === 2);
  held.release();
  await ui.ready('#resume-queue');
  assert.deepEqual(await queueTexts(), ['queue-gamma', 'queue-after-stop']);
  assert.equal((await transcriptUsers()).includes('queue-gamma'), false);
  assert.equal(fixture.server.completionCalls, stopCalls);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'independent composer draft');
  await ui.click('#resume-queue');
  await until(() => fixture.server.completionCalls === stopCalls + 2);
  await ui.text('#turn-status', 'session settled');
  assert.deepEqual((await transcriptUsers()).slice(-3), ['queue-parent-stop', 'queue-gamma', 'queue-after-stop']);
  assert.equal(await ui.prop('#prompt-text', 'value'), 'independent composer draft');
});
