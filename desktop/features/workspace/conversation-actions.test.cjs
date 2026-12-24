const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' || !omp, timeout: 90000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;

async function setup(t, seed, { noAutoResize = true } = {}) {
  const fixture = await createResumeFixture(omp);
  let display, win;
  t.after(async () => {
    try { await win?.close(); }
    finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  const launch = fixture.project('launch');
  const north = fixture.project('north'), south = fixture.project('south');
  fs.mkdirSync(path.join(north, 'output'), { recursive: true });
  fs.mkdirSync(path.join(south, 'output'), { recursive: true });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  if (noAutoResize) fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'images:\n  noAutoResize: true\n');
  const northPng = blobSizedPng('north portrait'), southPng = blobSizedPng('south portrait');
  fs.writeFileSync(path.join(north, 'output/portrait.png'), northPng);
  fs.writeFileSync(path.join(south, 'output/portrait.png'), southPng);
  const chats = await seed(fixture, north, south, northPng);
  display = await privateDisplay(fixture.root, fixture.env);
  win = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd: launch, binary: process.env.OMP_DESKTOP_TEST_BINARY });
  const evaluate = source => win.evaluate(source);
  const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
  async function click(selector) { await ready(selector); await evaluate(`${node(selector)}.click()`); }
  async function choose(chat) {
    if (await evaluate(`${node('#toggle-sessions')}.ariaExpanded`) === 'false') await click('#toggle-sessions');
    const group = `#sessions button[data-session-group=${q(chat.cwd)}]`;
    await ready(group);
    if (await evaluate(`${node(group)}.ariaExpanded`) === 'false') await click(group);
    await click(`#sessions button[data-session-id=${q(chat.id)}]`);
    await ready('#prompt-text');
  }
  await ready('#prompt-text');
  return { fixture, chats, northPng, southPng, evaluate, click, choose, ready, display, win };
}

test('Reconnect chat preserves the verified transcript and draft and reloads Computer Use', options, async t => {
  const ui = await setup(t, async (fixture, north) => {
    const { writeComputerUsePreferences } = require('../computer-use/preferences.cjs');
    const { setBrowserSkillEnabled } = require('../browser/browser-skill.cjs');
    await writeComputerUsePreferences(path.join(fixture.env.HOME, 'electron'), { enabled: true });
    assert.equal((await setBrowserSkillEnabled(fixture.agent, true)).enabled, true);
    return [await fixture.seedChat(north, { text: 'Reconnect fixture anchor' })];
  });
  const [chat] = ui.chats;
  await ui.choose(chat);
  await ui.click('#chat-info-trigger');
  await ui.click('#reconnect-chat');
  await until(() => ui.evaluate('connected && !busy'));
  await until(() => ui.evaluate('ompDesktop.computerUseStatus().then(status => status.instrumented)'));
  assert.equal(await ui.evaluate('ensureInteractive("tools")'), true);
  const status = await ui.evaluate('ompDesktop.computerUseStatus()');
  assert.equal(status.instrumented, false);
  assert.match(status.diagnostic, /Reconnect chat/);
  const draft = 'Keep this unsent draft';
  await ui.evaluate(`${node('#prompt-text')}.value = ${q(draft)};
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }));`);
  const before = await ui.evaluate(`[owner, ${node('#turns')}.querySelectorAll(':scope > li[data-role=user]').length]`);
  let advertised = [];
  let admissions = 0;
  ui.fixture.server.on('request', req => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return;
    admissions++;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      advertised = JSON.parse(Buffer.concat(chunks)).tools?.map(tool => tool.function.name) ?? [];
    });
  });
  await ui.click('#chat-info-trigger');
  await ui.click('#reconnect-chat');
  await until(() => ui.evaluate('connected && !busy && !interactive'));
  await until(() => ui.evaluate('ompDesktop.computerUseStatus().then(status => status.instrumented)'));
  assert.notEqual(await ui.evaluate('owner'), before[0]);
  assert.equal(await ui.evaluate(`${node('#connection-session')}.textContent`), chat.id);
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), draft);
  assert.equal(await ui.evaluate(`${node('#turns')}.querySelectorAll(':scope > li[data-role=user]').length`), before[1]);
  assert.match(await ui.evaluate(`${node('#turns')}.textContent`), /Reconnect fixture anchor/);
  assert.equal(admissions, 0, 'reconnect never submits a prompt');

  const held = ui.fixture.server.holdNextReply();
  try {
    await ui.click('#send-prompt');
    await held.entered;
    await ui.click('#chat-info-trigger');
    assert.equal(await ui.evaluate(`${node('#reconnect-chat')}.disabled`), true, 'do not interrupt an active turn');
  } finally { held.release(); }
  await until(() => ui.evaluate('!turnBusy && !admitting && !settlingHistory'));
  assert.equal(admissions, 1);
  assert.ok(advertised.includes('computer_use_linux'), advertised.join(', '));
});

test('a standalone sandbox image link opens the verified OMP temp image from saved chat', options, async t => {
  const ui = await setup(t, async (fixture, north, _south, png) => {
    const file = path.join(fixture.env.TMPDIR, 'omp-image-e29ca829b20402fc.png');
    fs.writeFileSync(file, png);
    const destination = `sandbox:${encodeURI(file)}`;
    const reply = `[View the image](${destination})\n\n[rejected](sandbox:/etc/private.png)`;
    return [await fixture.seedChat(north, { text: `fixture sandbox image ${destination}`, expectedReply: reply })];
  });
  await ui.choose(ui.chats[0]);
  const link = '#turns [data-role=assistant] a.project-image-link';
  await until(() => ui.evaluate(`!!${node(link)}`));
  assert.equal(await ui.evaluate(`${node(link)}.textContent`), 'View the image');
  assert.equal(await ui.evaluate(`document.querySelectorAll(${q(link)}).length`), 1);
  await ui.click(link);
  await until(() => ui.evaluate(`${node('#image-dialog')}.open`));
  assert.equal(await ui.evaluate(`${node('#image-full')}.src`), `data:image/png;base64,${ui.northPng.toString('base64')}`);
});

test('visible final project-image references load verified thumbnails without a preview button', options, async t => {
  const sourceReply = 'A current project image: [Portrait](./output/portrait.png)\n\nOrdinary output/portrait.png prose; [rejected](../outside.png)\n\n~~~md\n[code](output/not-a-preview.png)\n~~~';
  const ui = await setup(t, async (f, north, south) => [
    await f.seedChat(north, { text: 'fixture portrait mixed reference', expectedReply: sourceReply }),
    await f.seedChat(south, { text: 'fixture portrait mixed reference', expectedReply: sourceReply }),
  ]);
  const [north, south] = ui.chats;
  const image = '.project-image-offer img';
  await ui.choose(north);
  const row = '#turns > li[data-role=assistant]:last-child';
  await until(() => ui.evaluate(`!!${node(image)}`));
  assert.equal(await ui.evaluate(`${node(image)}.src`), `data:image/png;base64,${ui.northPng.toString('base64')}`);
  assert.equal(await ui.evaluate(`${node('.project-image-offer')}.tagName`), 'FIGURE');
  assert.equal(await ui.evaluate(`document.querySelectorAll('.project-image-offer').length`), 1,
    'traversal and fenced examples must not offer a file preview');
  assert.equal(await ui.evaluate(`${node(row)}.querySelector('.message-body .project-image-link').textContent`), 'Portrait',
    'the surrounding sentence retains its readable, clickable illustration label');
  await ui.click(`${row} .project-image-link`);
  assert.equal(await ui.evaluate(`${node('#image-dialog')}.open`), true);
  await ui.click('#close-image');
  assert.equal(await ui.evaluate(`${node(row)}.querySelector('.message-body').textContent.includes('Ordinary output/portrait.png prose; [rejected](../outside.png)')`), true,
    'ordinary prose and rejected path labels remain in the rendered reply');
  const run = promisify(execFile);
  const xenv = { ...ui.fixture.env, PATH: process.env.PATH, DISPLAY: ui.display.DISPLAY, XAUTHORITY: ui.display.XAUTHORITY };
  await ui.click(`${row} .chat-copy-reply`);
  await until(() => ui.evaluate(`${node('#clipboard-status')}.textContent === 'Copied reply.'`));
  const copiedReply = await run('xclip', ['-selection', 'clipboard', '-o'], { env: xenv, encoding: 'buffer', timeout: 5000 });
  assert.deepEqual(copiedReply.stdout, Buffer.from(sourceReply), 'Copy reply retains byte-exact source Markdown');
  if (process.env.OMP_DESKTOP_ACTION_SCREENSHOT) {
    const { data } = await ui.win.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_ACTION_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  assert.equal(await ui.evaluate(`${node('.project-image-offer')}.textContent.includes('Preview project image')`), false);
  const rect = await ui.evaluate(`(() => { const r = ${node('.project-image-view img')}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await ui.win.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', buttons: 2 });
  await ui.win.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', buttons: 0 });
  const copyImage = `.image-context-menu [role="menuitem"]`;
  await until(() => ui.evaluate(`!!${node(copyImage)}`));
  await ui.evaluate(`${node(copyImage)}.click()`);
  await until(() => ui.evaluate(`${node('.project-image-status')}.textContent !== ''`));
  assert.equal(await ui.evaluate(`${node('.project-image-status')}.textContent`), 'Image copied.');
  const copiedImage = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { env: xenv, encoding: 'buffer', timeout: 5000 });
  const samePixels = await ui.evaluate(`(async () => {
    async function pixels(data) {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, data: Array.from(
        context.getImageData(0, 0, canvas.width, canvas.height).data) };
    }
    return JSON.stringify(await pixels(${q(copiedImage.stdout.toString('base64'))})) ===
      JSON.stringify(await pixels(${q(ui.northPng.toString('base64'))}));
  })()`);
  assert.equal(samePixels, true, 'Copy image preserves the verified pixels despite X clipboard PNG re-encoding');
  assert.deepEqual(fs.readFileSync(path.join(north.cwd, 'output/portrait.png')), ui.northPng, 'copy does not change the source');
  await ui.win.cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'right', buttons: 2 });
  await ui.win.cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'right', buttons: 0 });
  await ui.evaluate('window.oldImageHandle = selected.handle');
  await ui.choose(south);
  const staleCopy = await ui.evaluate(`ompDesktop.copyChatImage({
    handle: window.oldImageHandle, relative: 'output/portrait.png',
    data: ${q(ui.northPng.toString('base64'))}
  })`);
  assert.equal(staleCopy.status, 'unavailable', 'host rejects a stale chat scope');
  assert.equal(staleCopy.message, 'Image is no longer available.');
  const staleClipboard = await run('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { env: xenv, encoding: 'buffer', timeout: 5000 });
  assert.deepEqual(staleClipboard.stdout, copiedImage.stdout, 'stale chat refusal does not overwrite the clipboard');
  assert.deepEqual(fs.readFileSync(path.join(north.cwd, 'output/portrait.png')), ui.northPng, 'stale chat refusal leaves its source unchanged');
  await ui.choose(north);
  await ui.click('.project-image-view');
  assert.equal(await ui.evaluate(`${node('#image-dialog')}.open`), true);
  await ui.click('#close-image');
  await ui.evaluate(`(() => {
    const decode = Image.prototype.decode;
    Image.prototype.decode = function() {
      Image.prototype.decode = decode;
      const held = this;
      return new Promise((resolve, reject) => {
        window.releasePreviewDecode = () => decode.call(held).then(resolve, reject);
      });
    };
  })()`);
  await ui.choose(south);
  await until(() => ui.evaluate('typeof window.releasePreviewDecode === \"function\"'));
  await ui.choose(north);
  await ui.evaluate('releasePreviewDecode()');
  await until(() => ui.evaluate(`!!${node(image)}`));
  assert.equal(await ui.evaluate(`${node(image)}.src`), `data:image/png;base64,${ui.northPng.toString('base64')}`,
    'a late South decode cannot place its pixels in North');
  await ui.choose(south);
  await until(() => ui.evaluate(`!!${node(image)}`));
  assert.equal(await ui.evaluate(`${node(image)}.src`), `data:image/png;base64,${ui.southPng.toString('base64')}`);
  fs.writeFileSync(path.join(south.cwd, 'output/portrait.png'), Buffer.from('not an image'));
  await ui.choose(north);
  await ui.choose(south);
  await until(() => ui.evaluate(`${node('.project-image-status')}.textContent.includes('unavailable')`));
  assert.equal(await ui.evaluate(`${node(image)} === null`), true, 'refusal clears previous pixels');
  await ui.choose(north);
  await ui.evaluate(`${node('#prompt-text')}.value = 'fixture portrait mixed reference';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate(`!turnBusy && !admitting && document.querySelectorAll('.project-image-offer img').length >= 2`), 30000);
  assert.equal(await ui.evaluate(`Array.from(document.querySelectorAll('.project-image-offer img')).at(-1).src`),
    `data:image/png;base64,${ui.northPng.toString('base64')}`);
});

test('first PNG prompt settles into visible media, recall, and a hover edit icon without a second turn', options, async t => {
  const ui = await setup(t, async () => [], { noAutoResize: false });
  const file = path.join(ui.fixture.project('north'), 'output/portrait.png');
  const { root } = await ui.win.cdp.send('DOM.getDocument');
  const { nodeId } = await ui.win.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#png-picker' });
  await ui.win.cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
  await until(() => ui.evaluate(`${node('#draft-images')}.childElementCount === 1`));
  await ui.evaluate(`${node('#prompt-text')}.value = 'What is in this picture?';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate(`!turnBusy && !admitting &&
    !!${node('#turns > li[data-role="user"] .image-gallery img')} &&
    !!${node('#turns > li[data-role="user"] .edit-resend-action')}`), 30000).catch(async error => {
    throw new Error(`${error.message}: ${await ui.evaluate(`JSON.stringify({
      turnBusy,admitting,identityBlocked,settlingHistory,settledRefreshStarted,
      user:Array.from(document.querySelectorAll('#turns > li[data-role=user]'),
        row=>({unavailable:row.textContent.includes('Attachment unavailable.'),
          images:row.querySelectorAll('img').length,edit:!!row.querySelector('.edit-resend-action')}))
    })`)}`);
  });
  assert.equal(await ui.evaluate(`${node('#turns > li[data-role="user"]')}.textContent.includes('Attachment unavailable.')`), false);
  assert.match(await ui.evaluate(`${node('#turns > li[data-role="user"] img')}.src`), /^data:image\/webp;base64,/,
    'OMP persisted the original PNG as WebP under its normal image processing');
  assert.equal(await ui.evaluate(`${node('#turns > li[data-role="user"] .edit-resend-action')}.disabled`), false);
  assert.equal(await ui.evaluate(`${node('#turns .activity-vision > summary')}.textContent`), 'Saw 1 image');
  await ui.click('#turns .processing-activity > summary');
  await ui.click('#turns .activity-vision > summary');
  assert.match(await ui.evaluate(`${node('#turns .activity-vision img')}.src`), /^data:image\/webp;base64,/);
  assert.equal(await ui.evaluate(`${node('#chat-state')}.hidden`), true, 'idle writer label stays hidden');
  const rect = await ui.evaluate(`(() => { const r=${node('#turns > li[data-role="user"]')}.getBoundingClientRect();
    return { x: r.right - 8, y: r.top + 8 }; })()`);
  await ui.win.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await until(() => ui.evaluate(`getComputedStyle(${node('.edit-resend-action')}).opacity === '1'`));
  await ui.click('.edit-resend-action');
  assert.equal(await ui.evaluate(`${node('#edit-resend-dialog')}.open`), true);
  await ui.click('#edit-resend-cancel');
  await ui.click('#prompt-history');
  await ui.ready('#prompt-history-results button');
  await ui.click('#prompt-history-results button');
  await until(() => ui.evaluate(`${node('#prompt-text')}.value === 'What is in this picture?' &&
    ${node('#draft-images')}.childElementCount === 1`));
  assert.match(await ui.evaluate(`${node('#draft-images img')}.src`), /^data:image\/png;base64,/,
    'the recalled WebP is an explicit sendable PNG copy');
  assert.equal(ui.fixture.server.completionCalls, 1);
});

test('first WebP-backed input branches with a reviewed PNG copy and keeps its source', options, async t => {
  const ui = await setup(t, async () => [], { noAutoResize: false });
  const file = path.join(ui.fixture.project('north'), 'output/portrait.png');
  const { root } = await ui.win.cdp.send('DOM.getDocument');
  const { nodeId } = await ui.win.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#png-picker' });
  await ui.win.cdp.send('DOM.setFileInputFiles', { nodeId, files: [file] });
  await until(() => ui.evaluate(`${node('#draft-images')}.childElementCount === 1`));
  await ui.evaluate(`${node('#prompt-text')}.value = 'First image request';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate(`!turnBusy && !admitting &&
    ${node('#turns > li[data-role=user] .edit-resend-action')}?.disabled === false`), 30000);
  const originalId = await ui.evaluate('selected.id');
  await ui.click('.edit-resend-action');
  await ui.ready('#edit-resend-send');
  assert.match(await ui.evaluate(`${node('#edit-resend-status')}.textContent`), /PNG copy/);
  await ui.evaluate(`${node('#edit-resend-text')}.value = 'Revised image request'`);
  await ui.click('#edit-resend-send');
  await until(() => ui.evaluate(`!busy && !turnBusy && !admitting &&
    !${node('#view-original-chat')}.hidden &&
    !!${node('#turns > li[data-role=user] img')}`), 30000);
  assert.notEqual(await ui.evaluate('selected.id'), originalId);
  assert.equal(ui.fixture.server.completionCalls, 2);
});

test('saved multiline PNG prompt recall restores the first draft without another provider request', options, async t => {
  const ui = await setup(t, async (f, north, south) => [
    await f.seedChat(north, { branched: true,
      text: 'first line\nsecond line', image: { type: 'image', mimeType: 'image/png', data: blobSizedPng().toString('base64') } }),
    await f.seedChat(south, { text: 'seed south workspace' }),
  ]);
  await ui.choose(ui.chats[0]);
  const editor = node('#prompt-text');
  await ui.evaluate(`${editor}.value='unsent edit'; ${editor}.setSelectionRange(2,5,'backward'); ${editor}.dispatchEvent(new Event('input',{bubbles:true}))`);
  const count = ui.fixture.server.completionCalls;
  await ui.click('#prompt-history');
  await ui.ready('#prompt-history-results button').catch(async error => {
    throw new Error(`${error.message}: ${await ui.evaluate(`JSON.stringify({ rows: ${node('#prompt-history-results')}?.textContent, empty: ${node('#prompt-history-empty')}?.textContent, branch: activeLeafId, turns: [...document.querySelectorAll('#turns > li[data-role=user]')].map(x => x.textContent) })`)}`);
  });
  assert.equal(await ui.evaluate(`${node('#prompt-history-results')}.textContent.includes(${q(OFF_BRANCH)})`), false);
  await ui.click('#prompt-history-results button');
  await until(() => ui.evaluate(`${editor}.value === 'first line\\nsecond line' && !!${node('#draft-images img')}`));
  assert.equal(await ui.evaluate(`${node('#draft-images img')}?.src`), `data:image/png;base64,${blobSizedPng().toString('base64')}`);
  await ui.click('#prompt-history');
  await ui.click('#prompt-history-results li:nth-child(2) button');
  await until(() => ui.evaluate(`${editor}.value === 'CLI branch anchor'`));
  await ui.choose(ui.chats[1]);
  await ui.click('#prompt-history');
  assert.equal(await ui.evaluate(`${node('#prompt-history-results')}.textContent.includes('first line')`), false);
  await ui.click('#prompt-history-close');
  await ui.choose(ui.chats[0]);
  assert.equal(await ui.evaluate(`${editor}.value`), 'CLI branch anchor');
  await ui.click('#restore-previous-draft');
  assert.deepEqual(await ui.evaluate(`[${editor}.value,${editor}.selectionStart,${editor}.selectionEnd,${editor}.selectionDirection]`),
    ['unsent edit', 2, 5, 'backward']);
  assert.equal(await ui.evaluate(`${node('#draft-images')}.childElementCount`), 0);
  await ui.evaluate(`${editor}.value=''; ${editor}.setSelectionRange(0,0); ${editor}.dispatchEvent(new Event('input',{bubbles:true})); ${editor}.focus(); ${editor}.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}))`);
  await until(() => ui.evaluate(`${editor}.value === 'first line\\nsecond line'`));
  await ui.evaluate(`${editor}.setSelectionRange(${editor}.value.length,${editor}.value.length); ${editor}.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}))`);
  await until(() => ui.evaluate(`${editor}.value === ''`));
  await ui.evaluate(`${editor}.dispatchEvent(new KeyboardEvent('keydown',{key:'r',ctrlKey:true,bubbles:true,cancelable:true}))`);
  assert.equal(await ui.evaluate(`${node('#prompt-history-dialog')}.open`), true);
  await ui.win.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await ui.win.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(() => ui.evaluate(`!${node('#prompt-history-dialog')}.open`));
  assert.equal(await ui.evaluate(`${editor}.value`), '', 'Escape leaves the composer untouched');
  assert.equal(ui.fixture.server.completionCalls, count);
});

test('image-only prompt is recallable and a missing saved blob cannot be restored', options, async t => {
  const present = blobSizedPng('only image');
  const missing = blobSizedPng('missing image');
  const ui = await setup(t, async (f, north, south) => {
    const first = await f.seedChat(north, {
      text: '', image: { type: 'image', mimeType: 'image/png', data: present.toString('base64') },
    });
    const second = await f.seedChat(south, {
      text: 'missing attachment', image: { type: 'image', mimeType: 'image/png', data: missing.toString('base64') },
    });
    const blob = path.join(f.agent, 'blobs', createHash('sha256').update(missing).digest('hex'));
    assert.equal(fs.existsSync(blob), true);
    fs.rmSync(blob);
    return [first, second];
  });
  const count = ui.fixture.server.completionCalls;
  await ui.choose(ui.chats[0]);
  await ui.click('#prompt-history');
  await ui.click('#prompt-history-results button');
  await until(() => ui.evaluate(`!!${node('#draft-images img')}`));
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), '');
  assert.equal(await ui.evaluate(`${node('#draft-images img')}.src`), `data:image/png;base64,${present.toString('base64')}`);
  await ui.click('#restore-previous-draft');
  await ui.choose(ui.chats[1]);
  await ui.click('#prompt-history');
  assert.equal(await ui.evaluate(`${node('#prompt-history-results button')}.disabled`), true);
  await ui.click('#prompt-history-close');
  assert.equal(ui.fixture.server.completionCalls, count);
});

test('native reply fork keeps the exact prefix, source draft and stable parent link, with no replay', options, async t => {
  const firstText = 'native fork first marker', lastText = 'native fork later source marker';
  const ui = await setup(t, async (f, north) => {
    const source = await f.seedChat(north, { text: firstText });
    const writer = await f.cliWriter(north, source.file);
    try { await writer.prompt(lastText); }
    finally { await writer.close(); }
    return [source];
  });
  const [source] = ui.chats;
  const read = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  const messages = file => read(file).filter(entry => entry.type === 'message');
  const siblings = () => fs.readdirSync(path.dirname(source.file)).filter(file => file.endsWith('.jsonl'))
    .map(file => path.join(path.dirname(source.file), file));
  const original = messages(source.file);
  const anchor = original.find(entry => entry.message?.role === 'assistant');
  const prefix = original.slice(0, original.indexOf(anchor) + 1);
  const count = ui.fixture.server.completionCalls;
  await ui.choose(source);
  const draft = 'Keep this draft in the original chat';
  await ui.evaluate(`${node('#prompt-text')}.value = ${q(draft)};
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }));`);
  const trigger = `#turns .chat-fork-trigger[data-fork-entry-id=${q(anchor.id)}]`;
  await ui.click(trigger);
  assert.equal(await ui.evaluate(`${node('#chat-fork-action')}.disabled`), true);
  assert.match(await ui.evaluate(`${node('#chat-fork-hint')}.textContent`), /Reconnect chat/i);
  assert.equal(await ui.evaluate('connected'), false);
  await ui.evaluate(`${node('#chat-fork-menu')}.hidePopover()`);
  await ui.click('#chat-info-trigger');
  await ui.click('#reconnect-chat');
  await until(() => ui.evaluate('connected && !busy && !identityBlocked && !settlingHistory'));
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), draft);
  assert.equal(ui.fixture.server.completionCalls, count, 'explicitly connecting does not send a prompt');
  await ui.ready(trigger);
  await ui.evaluate(`${node(trigger)}.focus()`);
  await until(() => ui.evaluate(`getComputedStyle(${node(trigger)}.parentElement).opacity === '1'`));
  await ui.click(trigger);
  assert.equal(await ui.evaluate(`${node(trigger)}.getAttribute('aria-expanded')`), 'true');
  assert.equal(await ui.evaluate(`${node('#chat-fork-menu')}.matches(':popover-open')`), true);
  assert.equal(await ui.evaluate(`${node('#chat-fork-action')}.textContent.trim()`), 'Branch in new chat');
  if (process.env.OMP_DESKTOP_FORK_MENU_SCREENSHOT) {
    const { data } = await ui.win.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_FORK_MENU_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  await ui.evaluate(`${node('#chat-fork-menu')}.dispatchEvent(new KeyboardEvent('keydown', {key:'Escape',bubbles:true,cancelable:true}))`);
  assert.equal(await ui.evaluate(`${node('#chat-fork-menu')}.matches(':popover-open')`), false);
  assert.equal(await ui.evaluate(`document.activeElement === ${node(trigger)}`), true);
  assert.equal(ui.fixture.server.completionCalls, count);
  await ui.click(trigger);
  await ui.click('#chat-fork-action');
  await until(() => ui.evaluate(`!busy && selected?.id !== ${q(source.id)} && !!selected?.handle && !selectionProblem`), 30000)
    .catch(async error => { throw new Error(`${error.message}: ${await ui.evaluate('connectionStatus.textContent + " / " + turnStatus.textContent')}`); });
  const childId = await ui.evaluate('selected.id');
  assert.equal(ui.fixture.server.completionCalls, count, 'branching never asks the provider for a reply');
  const childFiles = siblings().filter(file => read(file).some(entry => entry.type === 'session' && entry.id === childId));
  assert.equal(childFiles.length, 1, 'one native sibling exists');
  assert.equal(siblings().length, 2, 'no extra chat created');
  const childFile = childFiles[0];
  assert.deepEqual(messages(childFile), prefix, 'the installed OMP fork retains the canonical inclusive assistant prefix only');
  assert.deepEqual(messages(source.file), original, 'the original conversation remains unchanged');
  assert.equal(read(childFile).find(entry => entry.type === 'session').parentSession, source.file);
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), '');
  assert.equal(await ui.evaluate(`${node('#chat-parent-link')}.hidden`), false);
  assert.doesNotMatch(await ui.evaluate(`${node('#turns')}.textContent`), /native fork later source marker/);
  if (process.env.OMP_DESKTOP_FORK_SCREENSHOT) {
    const { data } = await ui.win.cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(process.env.OMP_DESKTOP_FORK_SCREENSHOT, Buffer.from(data, 'base64'));
  }
  const childDraft = 'New branch independent draft';
  await ui.evaluate(`${node('#prompt-text')}.value = ${q(childDraft)};
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }));`);
  await ui.click('#chat-parent-link');
  await until(() => ui.evaluate(`!busy && selected?.id === ${q(source.id)} && !promptText.disabled`));
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), draft);
  assert.equal(await ui.evaluate(`${node('#chat-parent-divider')}.hidden`), true);
  const child = { id: childId, cwd: source.cwd };
  await ui.choose(child);
  assert.equal(await ui.evaluate(`${node('#chat-parent-link')}.hidden`), false, 'native lineage survives reopening');
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), childDraft);
  await ui.click('#send-prompt');
  await until(() => ui.evaluate(`!busy && !admitting && !turnBusy && !settlingHistory &&
    document.querySelectorAll('#turns .chat-fork-trigger').length === 2 &&
    Array.from(document.querySelectorAll('#turns .chat-fork-trigger')).every(button => !button.disabled)`), 30000);
  assert.equal(ui.fixture.server.completionCalls, count + 1, 'only the intentional child prompt reaches the provider');
  assert.deepEqual(messages(source.file), original, 'the branch can evolve independently');
  await ui.evaluate('disconnectChat()');
  await until(() => ui.evaluate('!connected && !busy && !catalogBusy'));
  // Expendable fixture history only: removing the source must not invent a
  // replacement, expose an original pathname, or prevent opening its child.
  fs.unlinkSync(source.file);
  await ui.evaluate('loadSessions()');
  await until(() => ui.evaluate(`!catalogBusy && !${node('#chat-parent-unavailable')}.hidden`));
  assert.equal(await ui.evaluate(`${node('#chat-parent-link')}.hidden`), true);
  assert.equal(await ui.evaluate('selected.id'), childId);
  assert.equal(ui.fixture.server.completionCalls, count + 1);
});

test('native reply fork refuses a held source writer without creating a sibling or losing the draft', options, async t => {
  let held;
  const ui = await setup(t, async (f, north) => {
    const chat = await f.seedChat(north, { text: 'held fork source' });
    held = await f.cliWriter(north, chat.file);
    return [chat];
  });
  t.after(() => held.close());
  const [source] = ui.chats;
  await ui.choose(source);
  const files = fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl'));
  const calls = ui.fixture.server.completionCalls;
  await ui.evaluate(`${node('#prompt-text')}.value = 'Draft must survive';
    ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }));`);
  await ui.click('#turns .chat-fork-trigger');
  assert.equal(await ui.evaluate(`${node('#chat-fork-action')}.disabled`), true);
  assert.match(await ui.evaluate(`${node('#chat-fork-hint')}.textContent`), /Reconnect chat.*other writer/i);
  // A synthetic click event cannot bypass the action's own owner/preview gate.
  await ui.evaluate(`${node('#chat-fork-action')}.dispatchEvent(new MouseEvent('click', { bubbles: true }))`);
  await until(() => ui.evaluate('!busy'));
  assert.equal(await ui.evaluate('connected'), false);
  assert.equal(await ui.evaluate('selected.id'), source.id);
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), 'Draft must survive');
  assert.equal(await ui.evaluate(`${node('#chat-parent-divider')}.hidden`), true);
  assert.deepEqual(fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl')), files);
  assert.equal(ui.fixture.server.completionCalls, calls);
});

test('edit and resend branches before the selected user turn without replaying the original', options, async t => {
  let source;
  const ui = await setup(t, async (f, north) => {
    source = await f.seedChat(north, { branched: true, text: 'original final marker' });
    return [source];
  });
  await ui.choose(source);
  const before = fs.readFileSync(source.file);
  const expectedLeaf = await ui.evaluate('activeLeafId');
  const count = ui.fixture.server.completionCalls;
  const first = '#turns > li[data-role="user"] button';
  await ui.click(first);
  assert.equal(await ui.evaluate(`${node('#edit-resend-dialog')}.open`), true);
  await ui.click('#edit-resend-cancel');
  await until(() => ui.evaluate(`!${node('#edit-resend-dialog')}.open && !branchSelection`));
  assert.equal(ui.fixture.server.completionCalls, count, 'Cancel does not ask OMP to branch or send');
  await ui.click(first);
  await ui.evaluate(`${node('#edit-resend-text')}.value = 'edited first marker'`);
  await ui.click('#edit-resend-send');
  await until(() => ui.evaluate('!busy && !admitting && !turnBusy'), 30000).catch(async error => {
    throw new Error(`${error.message}: ${await ui.evaluate(`JSON.stringify({
      edit: ${node('#edit-resend-status')}.textContent, connection: connectionStatus.textContent,
      turn: turnStatus.textContent, identity: identityStatus.textContent
    })`)}`);
  });
  assert.equal(await ui.evaluate(`${node('#view-original-chat')}.hidden`), false,
    await ui.evaluate(`JSON.stringify({edit:${node('#edit-resend-status')}.textContent,connection:connectionStatus.textContent,turn:turnStatus.textContent,identity:identityStatus.textContent,leaf:activeLeafId,expected:${q(expectedLeaf)},selected:selected?.handle,problem:selectionProblem})`));
  const siblingId = await ui.evaluate(`${node('#connection-session')}.textContent`);
  assert.notEqual(siblingId, source.id);
  assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), '',
    await ui.evaluate(`JSON.stringify({turn:turnStatus.textContent,connection:connectionStatus.textContent,
      value:${node('#prompt-text')}.value,identity:identityStatus.textContent,blocked:identityBlocked,
      selected:selected?.id,owner})`));
  const messages = bytes => bytes.toString('utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(entry => entry.type === 'message').map(entry => [entry.id, entry.message?.role, entry.message?.content]);
  assert.deepEqual(messages(fs.readFileSync(source.file)), messages(before), 'the original conversation is unchanged');
  await ui.evaluate('disconnectChat()');
  const candidates = fs.readdirSync(path.dirname(source.file)).filter(file => file.endsWith('.jsonl'))
    .map(file => path.join(path.dirname(source.file), file));
  const siblings = candidates.filter(file => fs.readFileSync(file, 'utf8').trim().split('\n')
    .some(line => { const entry = JSON.parse(line); return entry.type === 'session' && entry.id === siblingId; }));
  assert.equal(siblings.length, 1, `Expected sibling ID ${siblingId} among ${candidates.map(file => path.basename(file)).join(', ')}`);
  const old = await ui.fixture.cliWriter(source.cwd, source.file);
  const fresh = await ui.fixture.cliWriter(source.cwd, siblings[0]);
  try {
    const original = await old.command('get_entries');
    const branched = await fresh.command('get_entries');
    assert.equal(branched.entries.some(row => JSON.stringify(row).includes('edited first marker')), true);
    assert.equal(original.entries.some(row => JSON.stringify(row).includes('edited first marker')), false);
    assert.equal(original.entries.some(row => JSON.stringify(row).includes('original final marker')), true);
    assert.equal(branched.entries.some(row => JSON.stringify(row).includes('original final marker')), false);
  } finally { await fresh.close(); await old.close(); }
});

test('middle prompt edit keeps the verified prefix and does not reuse a duplicate attachment', options, async t => {
  const firstPng = blobSizedPng('first duplicate');
  const secondPng = blobSizedPng('second duplicate');
  let source;
  const ui = await setup(t, async (f, north) => {
    source = await f.seedChat(north, {
      text: 'duplicate marker', image: { type: 'image', mimeType: 'image/png', data: firstPng.toString('base64') },
    });
    const writer = await f.cliWriter(north, source.file);
    try {
      await writer.prompt('duplicate marker', [{ type: 'image', mimeType: 'image/png', data: secondPng.toString('base64') }]);
      await writer.prompt('tail marker');
    } finally { await writer.close(); }
    return [source];
  });
  await ui.choose(source);
  await ui.evaluate(`document.querySelectorAll('#turns > li[data-role=user]')[1].querySelector(':scope > button').click()`);
  assert.equal(await ui.evaluate(`${node('#edit-resend-dialog')}.open`), true);
  assert.equal(await ui.evaluate(`${node('#edit-resend-images img')}.src`),
    `data:image/png;base64,${secondPng.toString('base64')}`);
  await ui.evaluate(`${node('#edit-resend-text')}.value = 'edited middle marker'`);
  await ui.click('#edit-resend-send');
  await until(() => ui.evaluate('!busy && !admitting && !turnBusy'), 30000);
  assert.equal(await ui.evaluate(`${node('#view-original-chat')}.hidden`), false,
    await ui.evaluate(`${node('#edit-resend-status')}.textContent`));
  const siblingId = await ui.evaluate(`${node('#connection-session')}.textContent`);
  await ui.evaluate('disconnectChat()');
  const file = fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl'))
    .map(name => path.join(path.dirname(source.file), name))
    .find(file => fs.readFileSync(file, 'utf8').split('\n').some(line => {
      if (!line) return false;
      const entry = JSON.parse(line);
      return entry.type === 'session' && entry.id === siblingId;
    }));
  assert.ok(file, 'the verified sibling exists');
  const writer = await ui.fixture.cliWriter(source.cwd, file);
  try {
    const { entries } = await writer.command('get_entries');
    const serialized = JSON.stringify(entries);
    assert.match(serialized, /edited middle marker/);
    assert.doesNotMatch(serialized, /tail marker/);
    assert.equal(entries.filter(entry => entry.message?.role === 'user' &&
      JSON.stringify(entry.message.content).includes('duplicate marker')).length, 1,
    'only the first duplicate belongs to the copied prefix');
    const hashes = entries.flatMap(entry => Array.isArray(entry.message?.content) ?
      entry.message.content.filter(block => block.type === 'image').map(block => block.data.startsWith('blob:sha256:') ?
        block.data.slice('blob:sha256:'.length) : createHash('sha256').update(Buffer.from(block.data, 'base64')).digest('hex')) : []);
    assert.deepEqual(hashes.sort(), [firstPng, secondPng].map(bytes => createHash('sha256').update(bytes).digest('hex')).sort());
  } finally { await writer.close(); }
});

test('a held source writer refuses edit and resend without creating a sibling', options, async t => {
  let source, held;
  const ui = await setup(t, async (f, north) => {
    source = await f.seedChat(north, { text: 'held source marker' });
    held = await f.cliWriter(north, source.file);
    return [source];
  });
  t.after(() => held.close());
  await ui.choose(source);
  const files = fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl'));
  const calls = ui.fixture.server.completionCalls;
  await ui.evaluate(`document.querySelector('#turns > li[data-role=user] > button').click()`);
  await ui.evaluate(`${node('#edit-resend-text')}.value = 'revised held marker'`);
  await ui.click('#edit-resend-send');
  await until(() => ui.evaluate('!busy'));
  assert.match(await ui.evaluate(`${node('#edit-resend-status')}.textContent`), /writer|open/i);
  assert.equal(await ui.evaluate('selected?.id'), source.id);
  assert.deepEqual(fs.readdirSync(path.dirname(source.file)).filter(name => name.endsWith('.jsonl')), files);
  assert.equal(ui.fixture.server.completionCalls, calls);
});
