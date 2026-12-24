const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { crc32, deflateSync } = require('node:zlib');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 90000 };
const builtin = ['/autoresearch', '/plan', '/vibe', '/goal', '/guided-goal', '/btw', '/model', '/effort',
  '/advisor on', '/advisor off', '/extended-context on', '/extended-context off', '/compact', '/mcp'];
const q = JSON.stringify;
const digest = data => createHash('sha256').update(data).digest('hex');
const journal = file => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));

function installSkill(root, name, body, description = `Fixture ${name}`) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
  return file;
}

function profileFiles(root) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const file = path.join(entry.parentPath, entry.name);
    return [path.relative(root, file), entry.isFile() ? digest(fs.readFileSync(file)) : null];
  }).sort(([a], [b]) => a.localeCompare(b));
}

async function registry(fixture, cwd, profileName = 'qa') {
  const cli = await fixture.cliWriter(cwd, undefined, profileName);
  try {
    const { commands } = await cli.command('get_available_commands');
    return commands.filter(row => row.source === 'skill').map(row => '/' + row.name).sort((a, b) => a.localeCompare(b));
  } finally { await cli.close(); }
}

// Larger than the original 256 KiB interactive bridge frame. A deterministic
// grayscale PNG exercises the real chooser, bounded image transport and blob.
function largePng(file) {
  const size = 512;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4); header[8] = 8;
  const pixels = Buffer.alloc(size * (size + 1));
  for (let y = 0; y < size; y++) createHash('shake256', { outputLength: size }).update(`composer pixels ${y}`).digest()
    .copy(pixels, y * (size + 1) + 1);
  function chunk(type, data) {
    const bytes = Buffer.alloc(12 + data.length);
    bytes.writeUInt32BE(data.length); bytes.write(type, 4); data.copy(bytes, 8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
    return bytes;
  }
  fs.writeFileSync(file, Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]));
}

async function drive(ui) {
  const read = ui.evaluate;
  const node = selector => `document.querySelector(${q(selector)})`;
  const draft = () => read('composerSkill.text()');
  const opened = () => read(`${node('#mode-suggestions')}.matches(':popover-open')`);
  const rows = group => read(`Array.from(document.querySelectorAll(${q(`#mode-suggestions ${group ? `[aria-label=${q(group)}] ` : ''}[data-command]`)}), option => option.dataset.command)`);
  const state = () => read(`({connected, busy, interactive, turnBusy, admitting, identityBlocked, owner, activeMode,
    id: document.getElementById('connection-session').textContent, draft: composerSkill.text(),
    status: turnStatus.textContent, surface: connectionStatus.textContent})`);
  const check = async (predicate, message, timeout = 10000) => {
    try { return await until(predicate, timeout); }
    catch { assert.fail(`${message}: ${JSON.stringify(await state())}`); }
  };
  const idle = () => check(() => read('connected && !cannotSwitch() && !promptText.disabled'), 'chat did not become ready');
  const click = selector => read(`${node(selector)}.click()`);
  const point = async selector => {
    const coords = await read(`(() => { const el = ${node(selector)}; el.scrollIntoView({block:'nearest'});
      const r = el.getBoundingClientRect(); return { x:r.x + r.width/2, y:r.y + r.height/2 }; })()`);
    assert.ok(await read(`${node(selector)}.contains(document.elementFromPoint(${coords.x}, ${coords.y}))`), `Cannot click ${selector}`);
    for (const type of ['mousePressed', 'mouseReleased']) await ui.cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...coords });
  };
  const insert = text => ui.cdp.send('Input.insertText', { text });
  const type = async text => {
    await check(() => read('!promptText.disabled'), 'editor did not become available');
    await read('promptText.focus(); promptText.select()');
    if (text) await insert(text);
    else await key('Backspace', 'Backspace');
  };
  const key = async (key, code, modifiers = 0) => {
    const virtual = { Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40, Backspace: 8 }[key];
    for (const type of ['keyDown', 'keyUp']) await ui.cdp.send('Input.dispatchKeyEvent', { type, key, code,
      windowsVirtualKeyCode: virtual, nativeVirtualKeyCode: virtual, modifiers,
      ...(type === 'keyDown' && key === 'Enter' && modifiers === 8 && { text: '\r' }) });
  };
  const enter = () => key('Enter', 'Enter');
  const escape = () => key('Escape', 'Escape');
  async function openSaved(saved) {
    const group = `#sessions [data-session-group=${q(saved.cwd)}]`, row = `#sessions [data-session-id=${q(saved.id)}]`;
    await check(() => read(`!!${node(group)}`), 'project group did not load');
    await read(`if (${node(group)}.ariaExpanded === 'false') ${node(group)}.click()`);
    await check(() => read(`!!${node(row)} && !${node(row)}.disabled`), 'saved chat is unavailable');
    await click(row);
    await check(() => read(`!connected && !busy && selected?.id === ${q(saved.id)} && !!highlightedHandle`), 'saved preview did not open');
  }
  async function advisor(enabled, outcome) {
    await idle();
    await type(enabled ? '/advisor on' : '/advisor off');
    await enter();
    await check(() => read(`!busy && turnStatus.textContent.includes(${q(outcome)})`), 'Advisor outcome not confirmed');
    assert.equal(await draft(), '');
  }
  await ui.cdp.send('Page.enable');
  return { read, node, draft, opened, rows, state, check, idle, click, point, insert, type, key, enter, escape, openSaved, advisor };
}

async function launch(fixture, display, cwd, profile = 'qa') {
  return fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env), OMP_PROFILE: profile,
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS, PI_NO_TITLE: '1' }, { ...display, cwd });
}

async function attachPngFile(ui, app, png) {
  const start = ui.events.length;
  await app.point('#attach-png');
  const chooser = await app.check(() => ui.events.slice(start).find(event => event.method === 'Page.fileChooserOpened'), 'no native PNG picker');
  assert.equal(await app.read('addMenu.hidden'), true);
  await ui.cdp.send('DOM.setFileInputFiles', { files: [png], backendNodeId: chooser.backendNodeId });
  await app.check(() => app.read('imageComposer.count() === 1 && !imageComposer.busy()'), 'PNG was not attached');
  assert.equal(ui.events.slice(start).filter(event => event.method === 'Page.fileChooserOpened').length, 1);
}

function observeProvider(server) {
  const requests = [];
  server.prependListener('request', req => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const { model, messages } = JSON.parse(Buffer.concat(chunks));
      const parts = messages.flatMap(message => message.role !== 'user' ? [] :
        typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content || []);
      requests.push({ model, text: parts.filter(part => part.type === 'text').map(part => part.text).join('\n'),
        images: parts.filter(part => part.type === 'image_url').map(part => digest(Buffer.from(part.image_url.url.split(',')[1], 'base64'))) });
    });
  });
  return requests;
}

test('Electron curates scoped commands and invokes the same OMP writer in ordinary, Plan and Goal chats', options, async t => {
  const fixture = await createResumeFixture(omp, { reasoningModel: 'test-reasoning' });
  assert.equal(fixture.version, '19.4.7');
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  const north = fixture.project('north'), south = fixture.project('south');
  const config = path.join(fixture.agent, 'config.yml');
  fs.appendFileSync(config, 'setupVersion: 3\nadvisor:\n  enabled: false\nskills:\n  manualSkills: [manual-check]\n');
  const projectSkills = cwd => path.join(cwd, '.omp', 'skills');
  installSkill(projectSkills(north), 'north-check', 'NORTH_SKILL_BODY_MARKER');
  installSkill(projectSkills(south), 'south-check', 'SOUTH_SKILL_BODY_MARKER');
  installSkill(projectSkills(north), 'shared', 'PROJECT_COLLISION_MARKER');
  installSkill(path.join(fixture.agent, 'skills'), 'shared', 'PROFILE_COLLISION_MARKER');
  installSkill(path.join(fixture.agent, 'skills'), 'manual-check', 'MANUAL_SKILL_BODY_MARKER', 'Read a fixture checklist');
  const disappearing = installSkill(projectSkills(north), 'vanishing', 'SKILL_MUST_NOT_RUN');
  fs.writeFileSync(path.join(north, 'notes.txt'), 'A harmless project note.');
  const png = path.join(fixture.root, 'composer.png'); largePng(png);
  const alternate = path.join(fixture.env.HOME, '.omp', 'profiles', 'alternate', 'agent');
  fs.mkdirSync(alternate, { recursive: true });
  fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(alternate, 'models.yml'));
  fs.writeFileSync(path.join(alternate, 'config.yml'), 'setupVersion: 3\nmodelRoles:\n  default: localfixture/test-local\n');
  installSkill(path.join(alternate, 'skills'), 'alternate-only', 'ALT_PROFILE_SKILL_BODY');
  const saved = await fixture.seedChat(north, { text: 'seed north workspace' });
  const other = await fixture.seedChat(south, { text: 'seed south workspace' });
  const alternateSaved = await fixture.seedChat(south, { text: 'alternate seed', profileName: 'alternate' });
  const expectedNorth = await registry(fixture, north), expectedSouth = await registry(fixture, south);
  const expectedAlternate = await registry(fixture, south, 'alternate');
  const namespaced = expectedNorth.find(token => token.endsWith('/shared'));
  assert.ok(namespaced && expectedNorth.includes('/skill:shared') && expectedNorth.includes('/skill:manual-check'));
  assert.deepEqual(expectedAlternate, ['/skill:alternate-only', '/skill:south-check']);
  const requests = observeProvider(fixture.server);
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await launch(fixture, display, south);
  const app = await drive(ui);
  const { read, draft, opened, rows, state, check, idle, click, point, insert, type, key, enter, escape, openSaved, advisor } = app;
  await idle();
  const attachPng = () => attachPngFile(ui, app, png);
  await ui.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  await point('#composer-plus');
  assert.deepEqual(await read('Array.from(addMenu.querySelectorAll("button"), button => button.textContent)'),
    ['Plan', 'Vibe', 'Autoresearch', 'Goal', 'Guided goal']);
  assert.deepEqual(await read(`Array.from(addMenu.querySelectorAll('button'), button => [
    button.dataset.mode, button.querySelector('use')?.getAttribute('href'), button.querySelector('span')?.textContent,
  ])`), [
    ['plan', '#i-plan', 'Plan'], ['vibe', '#i-layers', 'Vibe'],
    ['autoresearch', '#i-autoresearch', 'Autoresearch'], ['goal', '#i-goal', 'Goal'],
    ['guided-goal', '#i-compass', 'Guided goal'],
  ]);
  assert.equal(ui.events.some(event => event.method === 'Page.fileChooserOpened'), false);
  await point('#composer-plus');
  await attachPng();
  const unfiled = await state();
  const beforeDecline = fixture.server.completionCalls;
  await type('/plan');
  const openingPlan = enter();
  await check(() => ui.events.find(event => event.method === 'Page.javascriptDialogOpening'), 'missing unfiled Plan consent');
  await ui.cdp.send('Page.handleJavaScriptDialog', { accept: false }); await openingPlan;
  await idle();
  assert.equal(await draft(), '/plan');
  assert.equal((await state()).owner, unfiled.owner);
  assert.equal((await state()).id, unfiled.id);
  assert.equal(await read('imageComposer.count()'), 1);
  assert.equal(fixture.server.completionCalls, beforeDecline);
  await type('');
  await click('#draft-images button[aria-label^="Remove"]');

  await openSaved(saved);
  const configBytes = fs.readFileSync(config);
  const bytesBefore = profileFiles(fixture.agent), leaseBefore = await fixture.lease(north, saved.id);
  const beforeBrowse = fixture.server.completionCalls;
  await type('/');
  assert.deepEqual(await rows('Commands'), builtin);
  assert.deepEqual(await read(`Array.from(modeSuggestions.querySelector('[aria-label="Commands"]').querySelectorAll('button'),
    button => [button.textContent, Boolean(button.querySelector('svg'))])`),
  ['Autoresearch', 'Plan', 'Vibe', 'Goal', 'Guided goal', 'Side chat (btw)', 'Model', 'Effort',
    'Advisor on', 'Advisor off', 'Compact', 'MCP'].map(label => [label, true]));
  assert.deepEqual(await read(`Array.from(modeSuggestions.querySelector('[aria-label="Commands"]').querySelectorAll('button[data-mode]'),
    button => [button.dataset.command, button.dataset.mode, button.querySelector('use')?.getAttribute('href')])`), [
    ['/autoresearch', 'autoresearch', '#i-autoresearch'], ['/plan', 'plan', '#i-plan'],
    ['/vibe', 'vibe', '#i-layers'], ['/goal', 'goal', '#i-goal'],
    ['/guided-goal', 'guided-goal', '#i-compass'],
  ]);
  await key('ArrowDown', 'ArrowDown');
  await check(async () => (await rows('Skills')).length === expectedNorth.length, 'North skills not loaded');
  assert.deepEqual(await rows('Skills'), expectedNorth);
  assert.deepEqual(await read(`Array.from(modeSuggestions.querySelector('[aria-label="Skills"]').querySelectorAll('button'),
    button => [button.textContent, button.querySelector('use').getAttribute('href')])`),
  expectedNorth.map(command => [command.slice('/skill:'.length), '#i-skill']));
  assert.equal(await read('document.activeElement === promptText'), true);
  assert.equal(await read('document.getElementById(promptText.getAttribute("aria-activedescendant")).dataset.command'), '/plan');
  assert.deepEqual(await fixture.lease(north, saved.id), leaseBefore);
  assert.deepEqual(profileFiles(fixture.agent), bytesBefore);
  assert.equal(fixture.server.completionCalls, beforeBrowse);
  assert.equal((await state()).connected, false);
  await escape(); assert.equal(await draft(), '/'); assert.equal(await opened(), false);
  await type('/adv'); assert.deepEqual(await rows('Commands'), ['/advisor on', '/advisor off']);
  await type('/ADVISOR'); assert.deepEqual(await rows(), ['/advisor on', '/advisor off']);
  await type('/skill:' + namespaced.split(':')[1].split('/')[0].toUpperCase() + '/');
  await check(async () => (await rows('Skills')).includes(namespaced), 'namespaced skill not found');
  assert.deepEqual(await rows('Commands'), []);
  await type('/no-matching-fixture-command');
  await check(() => read('modeSuggestions.textContent.includes("No matching commands")'), 'missing no-match state');
  await key('Enter', 'Enter', 8); // Shift+Enter is still a newline.
  assert.equal(await draft(), '/no-matching-fixture-command\n');
  await type('/model');
  await ui.cdp.send('Input.imeSetComposition', { text: '日', selectionStart: 1, selectionEnd: 1 });
  await key('Enter', 'Enter');
  assert.equal((await state()).connected, false);
  await ui.cdp.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
  for (const text of ['Look at /tmp/fixture', 'Open https://example.test/path', 'Read nested/manual-check']) {
    await type(text);
    assert.equal(await opened(), false, `unexpected picker for ${text}`);
  }
  await type('Use ');
  await insert('/');
  await check(async () => (await rows('Skills')).includes('/skill:north-check'), 'slash inside a cold draft did not offer skills');
  assert.deepEqual(await rows('Commands'), []);
  await escape();
  assert.equal(await draft(), 'Use /');
  assert.equal(await opened(), false);
  assert.equal((await state()).connected, false);
  for (const text of ['/session info', '/model extra', '/skill:bad/deep/name', '/advisor toggle']) {
    await type(text); await click('#send-prompt');
    assert.equal(await draft(), text);
    assert.equal((await state()).connected, false);
    assert.match((await state()).status, /not available|without arguments|valid \/skill|Advisor|advisor/iu);
  }
  await type('/skill:vanishing');
  await check(async () => (await rows('Skills')).includes('/skill:vanishing'), 'vanishing command not initially offered');
  await point('[data-command="/skill:vanishing"]');
  fs.unlinkSync(disappearing);
  await click('#send-prompt');
  await check(() => read('!busy && turnStatus.textContent.includes("not offered")'), 'missing skill was not refused');
  assert.equal(await draft(), '/skill:vanishing ');
  assert.equal(await read('document.querySelector("#prompt-skill span").textContent'), 'Vanishing');
  assert.equal((await state()).connected, false);
  assert.equal(fixture.server.completionCalls, beforeBrowse);

  await insert('keep unsent instructions');
  await read('promptText.setSelectionRange(5, 11, "backward")');
  await openSaved(other);
  assert.equal(await read('document.getElementById("prompt-skill").hidden'), true);
  await openSaved(saved);
  assert.equal(await draft(), '/skill:vanishing keep unsent instructions');
  assert.deepEqual(await read('[promptText.selectionStart, promptText.selectionEnd, promptText.selectionDirection]'), [5, 11, 'backward']);
  await read('promptText.focus(); promptText.setSelectionRange(0, 0)');
  await key('Backspace', 'Backspace');
  assert.equal(await draft(), 'keep unsent instructions');
  assert.equal(await read('document.getElementById("prompt-skill").hidden'), true);

  // Leave a cold request outstanding while switching previews. It must not
  // reopen the old popover or replace the new project's skills.
  await type('/'); await escape(); await openSaved(other);
  assert.equal(await opened(), false);
  await type('/');
  await check(async () => (await rows('Skills')).includes('/skill:south-check'), 'South skills not loaded');
  assert.deepEqual(await rows('Skills'), expectedSouth);
  await escape();
  await openSaved(saved);

  await type('/model'); await enter();
  await check(() => read('document.activeElement.id === "model-search"'), 'model command opened the wrong stage');
  assert.equal((await state()).id, saved.id);
  assert.equal(await draft(), '/model');
  await read('document.getElementById("model-options").hidePopover()');
  assert.equal(await draft(), '/model');
  await type('/effort'); await point('#send-prompt');
  await check(() => read('document.activeElement.id === "model-options-back" && document.getElementById("model-options-title").textContent === "Effort"'), 'effort command opened the wrong stage');
  await read('document.getElementById("model-options").hidePopover()');
  assert.equal(await draft(), '/effort');
  async function choose(text, label) {
    await type(text); await enter();
    const option = `Array.from(document.querySelectorAll('#model-options-list button')).find(button => button.textContent.includes(${q(label)}) && !button.disabled)`;
    await check(() => read(`Boolean(${option})`), `missing ${label} choice`);
    await read(`(${option}).click()`);
    await check(() => read('!changingOptions && promptText.value === ""'), `${label} choice was not confirmed`);
    await read('document.getElementById("model-options").hidePopover()');
  }
  await choose('/model', 'test-reasoning');
  await choose('/effort', 'High');
  assert.equal(await read('document.getElementById("effort-summary-value").textContent'), 'High');
  await choose('/model', 'test-local');
  for (const enabled of [true, true, false, false]) await advisor(enabled, enabled ? 'no model is assigned' : 'disabled');
  assert.equal(fixture.server.completionCalls, beforeBrowse);

  await type('Review  RPC_ARGUMENT/extra');
  await read('promptText.setSelectionRange(7, 7)');
  await insert('/manual');
  await check(async () => (await rows('Skills')).includes('/skill:manual-check'), 'skill search at the caret did not match');
  assert.deepEqual(await rows('Commands'), []);
  await key('ArrowUp', 'ArrowUp');
  await read('promptText.setSelectionRange(promptText.value.length, promptText.value.length)');
  await check(async () => !await opened(), 'picker did not dismiss when the caret left the query');
  await read('promptText.setSelectionRange(14, 14)');
  await insert('-check');
  await check(async () => (await rows('Skills')).includes('/skill:manual-check'), 'returning to the query did not find the exact skill');
  await key('ArrowUp', 'ArrowUp'); await enter();
  assert.equal(await draft(), '/skill:manual-check Review RPC_ARGUMENT/extra');
  assert.equal(await read('promptText.value'), 'Review RPC_ARGUMENT/extra');
  assert.equal(await read('promptText.selectionStart'), 7);
  await check(() => read(`(() => {
    const chip = document.querySelector('#prompt-skill'), css = getComputedStyle(chip);
    return chip.checkVisibility() && chip.textContent === 'Manual Check' &&
      css.color !== getComputedStyle(promptText).color && chip.querySelector('use').getAttribute('href') === '#i-skill' &&
      parseFloat(getComputedStyle(promptText).textIndent) > chip.getBoundingClientRect().width;
  })()`), 'selected skill was not distinct from the inline instructions or lacked space');
  assert.equal(await opened(), false);
  assert.equal(fixture.server.completionCalls, beforeBrowse);
  await enter();
  await check(() => read('!admitting && !turnBusy && promptText.value === ""'), 'RPC skill did not settle');
  assert.equal(await read('document.getElementById("prompt-skill").hidden'), true);
  assert.ok(requests.some(request => request.text.includes('MANUAL_SKILL_BODY_MARKER') && request.text.includes('Review RPC_ARGUMENT/extra')));
  await idle();

  const held = fixture.server.holdNextReply(observation => observation.markers.includes('composer-held-reply'));
  let heldReply = false;
  void held.entered.then(() => { heldReply = true; });
  try {
    await type('composer-held-reply');
    assert.equal(await draft(), 'composer-held-reply');
    await enter();
    await check(async () => heldReply && await read('turnBusy && !admitting && !promptText.disabled'),
      'busy RPC composer unavailable');
    const baseline = fixture.server.completionCalls;
    for (const [text, status] of [['/skill:manual-check BUSY_SKILL', /settle/], ['/session info', /not available/]]) {
      await type(text); await point('#send-prompt');
      assert.equal(await draft(), text);
      assert.match((await state()).status, status);
    }
    assert.equal(await read('turnBusy && !followUps.hasRows()'), true);
    assert.equal(fixture.server.completionCalls, baseline);
  } finally { held.release(); }
  await idle();
  await type('/plan'); await enter();
  await check(() => read('interactive && activeMode === "plan" && !busy'), 'could not enter Plan');
  assert.equal((await state()).id, saved.id);
  for (const enabled of [true, true, false, false]) await advisor(enabled, enabled ? 'no model is assigned' : 'disabled');
  assert.equal(await read('document.getElementById("close-interactive-view").hidden'), true);

  await attachPng();
  await type('/skill:north');
  await check(async () => (await rows('Skills')).includes('/skill:north-check'), 'Plan skill not offered');
  await point('[data-command="/skill:north-check"]');
  assert.equal(await draft(), '/skill:north-check ');
  await insert('/literal');
  assert.equal(await opened(), false, 'a slash in skill instructions must not reopen command suggestions');
  await point('#prompt-skill');
  assert.equal(await draft(), '/literal');
  assert.equal(await read('imageComposer.count()'), 1);
  await type('/skill:north');
  await check(async () => (await rows('Skills')).includes('/skill:north-check'), 'Plan skill not offered after removal');
  await point('[data-command="/skill:north-check"]');
  await insert('PLAN_ARGUMENT/part @notes');
  await check(() => read('fileMentions.visible() && document.getElementById("file-mention-results").textContent.includes("notes.txt")'), 'direct @ completion missing');
  await enter();
  assert.match(await draft(), /@"\.\/notes\.txt"/u);
  const planStart = requests.length;
  await point('#send-prompt');
  await check(() => read('!admitting && !turnBusy && promptText.value === ""'), 'Plan skill did not settle');
  const planRequests = requests.slice(planStart);
  const planRequest = planRequests.find(request => request.text.includes('NORTH_SKILL_BODY_MARKER') && request.text.includes('PLAN_ARGUMENT/part'));
  assert.ok(planRequest && planRequest.images.length === 1, JSON.stringify({
    state: await state(), observed: planRequests.map(request => ({
      model: request.model, skill: request.text.includes('NORTH_SKILL_BODY_MARKER'),
      args: request.text.includes('PLAN_ARGUMENT/part'), images: request.images.length,
    })),
  }));
  assert.equal((await state()).activeMode, 'plan');
  assert.equal((await state()).id, saved.id);
  await type('/plan'); await enter(); await check(() => read('!busy && activeMode === "tools"'), 'Plan did not exit');
  await type('/goal'); await enter();
  await check(() => read('goalObjectiveDialog.open'), 'Goal objective dialog did not open');
  await point('#goal-objective-dialog button[value=cancel]');
  // Chromium dispatches the close event after the dialog stops being open.
  await check(() => read('!goalObjectiveDialog.open && !goalModeIntent'), 'Goal cancel did not settle');
  assert.equal(await draft(), '/goal');
  assert.equal((await state()).activeMode, 'tools');
  await point('#send-prompt');
  await check(() => read('goalObjectiveDialog.open'), 'Goal did not reopen');
  await insert('Inspect the disposable project for the fixture.');
  await point('#goal-objective-dialog button[value=enter]');
  await check(() => read('!busy && activeMode === "goal"'), 'Goal did not activate');
  const goalStart = requests.length;
  await type('/skill:manual-check ');
  await insert('/north'); // Matches north-check, but is literal inside manual-check's arguments.
  assert.equal(await opened(), false);
  await enter();
  await check(() => read('!admitting && !turnBusy && promptText.value === ""'), 'Goal skill did not settle');
  assert.ok(requests.slice(goalStart).some(request => request.text.includes('MANUAL_SKILL_BODY_MARKER') && request.text.includes('/north')));
  assert.equal((await state()).activeMode, 'goal');
  assert.equal((await state()).id, saved.id);
  assert.equal(await read('document.getElementById("close-interactive-view").hidden'), true);
  assert.deepEqual(fs.readFileSync(config), configBytes);

  const authored = () => read('Array.from(document.querySelectorAll("#turns [data-role=user] .message-body"), node => node.textContent).filter(text => text.startsWith("/skill:"))');
  const live = await authored();
  assert.equal(live[0], '/skill:manual-check Review RPC_ARGUMENT/extra');
  assert.deepEqual(live.map(text => text.split(' ').slice(0, 2).join(' ')), [
    '/skill:manual-check Review', '/skill:north-check PLAN_ARGUMENT/part', '/skill:manual-check /north',
  ]);
  assert.equal(await read('turns.textContent.includes("SKILL_BODY_MARKER")'), false);
  await evaluate('disconnectChat()');
  await check(() => read('!connected && !busy'), 'interactive writer did not close');
  await openSaved(saved);
  assert.deepEqual(await authored(), live);
  const savedImages = await read('Array.from(document.querySelectorAll("#turns [data-role=user] img"), image => image.src)');
  assert.equal(savedImages.length, 1);
  assert.equal(digest(Buffer.from(savedImages[0].split(',')[1], 'base64')), planRequest.images[0]);
  const skillEntries = journal(saved.file).filter(entry => entry.customType === 'skill-prompt');
  assert.equal(skillEntries.length, 3);
  assert.ok(skillEntries.every(entry => entry.attribution === 'user'));
  assert.equal(skillEntries.filter(entry => JSON.stringify(entry.content).includes('PLAN_ARGUMENT/part')).length, 1);
  assert.ok(skillEntries[1].content.some(block => block.type === 'image' && block.data.startsWith('blob:sha256:')));

  await ui.close(); ui = await launch(fixture, display, north, 'alternate');
  const alt = await drive(ui); await alt.idle(); await alt.openSaved(alternateSaved);
  await alt.type('/');
  await alt.check(async () => (await alt.rows('Skills')).includes('/skill:alternate-only'), 'alternate profile skills missing');
  assert.deepEqual(await alt.rows('Skills'), expectedAlternate);
  fs.appendFileSync(path.join(alternate, 'config.yml'), 'skills:\n  enableSkillCommands: false\n');
  await alt.escape(); await alt.type('/skill:');
  await alt.check(() => alt.read('modeSuggestions.textContent.includes("No installed skill commands")'), 'disabled scope not empty');
  assert.deepEqual(await alt.rows('Skills'), []);
  assert.equal((await alt.state()).connected, false);
  const callsBeforeFailure = fixture.server.completionCalls;
  fs.writeFileSync(path.join(fixture.env.HOME, '.env'), 'OMP_AUTH_BROKER_URL=http://127.0.0.1:1\n');
  await alt.escape(); await alt.type('/');
  await alt.check(() => alt.read('modeSuggestions.textContent.includes("Could not load skills")'), 'unsafe passive bootstrap not refused');
  assert.deepEqual(await alt.rows('Commands'), builtin);
  assert.equal(fixture.server.completionCalls, callsBeforeFailure);
  assert.equal((await alt.state()).connected, false);
});

test('configured Advisor gives a native review on each enabled writer, not the next writer', options, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  const notes = [], reviewed = new Set();
  const advisorServer = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404).end(); return;
    }
    const bytes = [];
    for await (const chunk of request) bytes.push(chunk);
    const body = JSON.parse(Buffer.concat(bytes));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) => response.write(`data: ${JSON.stringify({
      id: 'fixture-advisor', object: 'chat.completion.chunk', created: 0, model: body.model,
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`);
    const name = JSON.stringify(body.messages).match(/ADVISOR_(RPC|PLAN|INDEPENDENT)_CHECK/u)?.[1];
    if (name) reviewed.add(name);
    const tool = body.tools?.find(item => item.function?.name === 'advise')?.function;
    if (name && tool && body.messages.at(-1)?.role !== 'tool' && !notes.includes(name)) {
      notes.push(name);
      chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_advice_${name}`, type: 'function',
        function: { name: 'advise', arguments: JSON.stringify({
          note: `Check the synthetic ${name} review marker against the fixture checklist.`, severity: 'nit',
        }) } }] });
      chunk({}, 'tool_calls');
    } else { chunk({ role: 'assistant', content: 'Fixture review finished.' }); chunk({}, 'stop'); }
    response.end('data: [DONE]\n\n');
  });
  advisorServer.listen(0, '127.0.0.1');
  t.after(async () => {
    try { await ui?.close(); }
    finally {
      try { await display?.close(); }
      finally { await fixture.close(); await new Promise(resolve => advisorServer.close(resolve)); }
    }
  });
  await once(advisorServer, 'listening');
  const cwd = fixture.project('advisor'), config = path.join(fixture.agent, 'config.yml');
  fs.writeFileSync(config, `setupVersion: 3
modelRoles:
  default: localfixture/test-local
  advisor: advisorfixture/reviewer
advisor:
  enabled: false
retry:
  enabled: false
`);
  fs.appendFileSync(path.join(fixture.agent, 'models.yml'), `  advisorfixture:
    type: ollama
    api: openai-completions
    baseUrl: http://127.0.0.1:${advisorServer.address().port}/v1
    apiKey: fixture-only
    models:
      - id: reviewer
        name: Fixture Advisor
        input: [text]
        reasoning: false
        contextWindow: 8192
        maxTokens: 1024
`);
  const saved = await fixture.seedChat(cwd, { text: 'first chat seed' });
  const independent = await fixture.seedChat(cwd, { text: 'independent chat seed' });
  const bytes = fs.readFileSync(config);
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await launch(fixture, display, cwd);
  const { idle, openSaved, check, type, enter, advisor, read, state } = await drive(ui);
  await idle();
  await openSaved(saved);
  async function send(text) {
    await type(text); await enter();
    await check(() => read('!admitting && !turnBusy && !identityBlocked && promptText.value === ""'), 'fixture turn did not settle');
  }
  let mainCalls = fixture.server.completionCalls;
  await type('/advisor on'); await enter();
  await check(() => read('!busy && turnStatus.textContent.includes("enabled for this chat")'), 'Advisor did not activate from preview');
  await advisor(true, 'enabled for this chat');
  assert.equal(fixture.server.completionCalls, mainCalls);
  await send('ADVISOR_RPC_CHECK');
  await check(() => read('turns.textContent.includes("Check the synthetic RPC review marker")'), 'native RPC Advisor note did not arrive');
  mainCalls = fixture.server.completionCalls;
  await advisor(false, 'disabled'); await advisor(false, 'disabled'); await advisor(true, 'enabled for this chat');
  assert.equal(fixture.server.completionCalls, mainCalls);
  // Leave this writer enabled. The next chat uses the profile's false default.
  await openSaved(independent);
  await send('ADVISOR_INDEPENDENT_CHECK');
  assert.equal(reviewed.has('INDEPENDENT'), false);
  assert.equal((await state()).id, independent.id);
  assert.equal(await read('turns.querySelector(".advisor-note")'), null);

  await type('/plan'); await enter();
  await check(() => read('interactive && activeMode === "plan" && !busy'), 'Plan writer unavailable');
  mainCalls = fixture.server.completionCalls;
  await advisor(true, 'enabled for this chat'); await advisor(true, 'enabled for this chat');
  assert.equal(fixture.server.completionCalls, mainCalls);
  await send('ADVISOR_PLAN_CHECK');
  await check(() => read('turns.textContent.includes("Check the synthetic PLAN review marker")'), 'native Plan Advisor note did not arrive');
  mainCalls = fixture.server.completionCalls;
  await advisor(false, 'disabled'); await advisor(false, 'disabled');
  assert.equal(fixture.server.completionCalls, mainCalls);
  assert.deepEqual(notes, ['RPC', 'PLAN']);
  assert.equal((await state()).id, independent.id);
  assert.equal((await state()).activeMode, 'plan');
  assert.deepEqual(fs.readFileSync(config), bytes);
});

test('Compact shows saved usage and queues sends while the native writer compacts; MCP stays read-only', options, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display, held;
  t.after(async () => {
    held?.release();
    try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } }
  });
  assert.equal(fixture.version, '19.4.7');
  const cwd = fixture.project('maintenance');
  writeModelFixture(fixture.root, fixture.server.address().port, { vision: true, contextWindow: 65536 });
  const config = path.join(fixture.agent, 'config.yml');
  fs.appendFileSync(config, 'setupVersion: 3\ncompaction:\n  enabled: false\n  methodOrder: [soft]\n  keepRecentTokens: 128\n');
  const server = path.join(fixture.root, 'fixture-mcp.cjs'), toolCalls = path.join(fixture.root, 'tool-calls');
  fs.writeFileSync(server, `
const { createInterface } = require('node:readline');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'tools/call') require('node:fs').appendFileSync(${q(toolCalls)}, 'called\\n');
  const result = method === 'initialize' ? {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'Fixture', version: '1.0.0' },
  } : method === 'tools/list' ? {
    tools: [{ name: 'echo', description: 'Fixture tool', inputSchema: { type: 'object', properties: {} } }],
  } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
});
`);
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({
    mcpServers: { 'fixture-server': { command: process.execPath, args: [server], env: { FIXTURE_TOKEN: 'HIDDEN_SERVER_VALUE' } } },
  }));

  async function seed() {
    const cli = await fixture.cliWriter(cwd);
    try {
      for (let i = 0; i < 4; i++) await cli.prompt(`Fixture turn ${i}. ` +
        'Record the synthetic context decision. '.repeat(72) + (i === 3 ? 'usage compact fixture' : ''));
      const state = await cli.command('get_state');
      return { id: state.sessionId, file: state.sessionFile, cwd };
    } finally { await cli.close(); }
  }
  const rpc = await seed(), plan = await seed();
  const configBytes = fs.readFileSync(config), mcpBytes = fs.readFileSync(path.join(cwd, '.mcp.json'));
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await launch(fixture, display, cwd);
  const { read, draft, type, enter, check, idle, click, openSaved, state } = await drive(ui);
  const usage = () => read(`Number(document.querySelector('[data-command="/compact"] .command-ring-value')?.getAttribute('stroke-dasharray').split(' ')[0])`);
  await idle();
  await type('/compact'); await enter();
  await check(() => read('!compaction && turns.innerText.includes("nothing to compact")'), 'empty chat did not refuse compaction');
  assert.equal(await draft(), '/compact');
  await type('');

  for (const [target, mode] of [[rpc, 'tools'], [plan, 'plan']]) {
    await openSaved(target);
    const passiveCalls = fixture.server.completionCalls;
    const passiveLease = await fixture.lease(cwd, target.id);
    const passiveBytes = profileFiles(fixture.agent);
    await type('/compact');
    assert.ok(Math.abs(await usage() - 24_000 / 65_536 * 100) < 0.01);
    assert.match(await read('usageTrigger.title'), /Last saved/);
    assert.equal((await state()).connected, false);
    assert.deepEqual(await fixture.lease(cwd, target.id), passiveLease);
    assert.deepEqual(profileFiles(fixture.agent), passiveBytes);
    assert.equal(fixture.server.completionCalls, passiveCalls);
    const leftPadded = `Array.from(modeSuggestions.querySelectorAll('button'), row =>
      row.querySelector('svg').getBoundingClientRect().left - row.getBoundingClientRect().left)`;
    await type('/');
    assert.ok((await read(leftPadded)).every(offset => offset >= 8 && offset <= 16));
    await type('/mcp'); await enter();
    assert.equal((await state()).connected, false);
    assert.equal(await draft(), '/mcp');
    await type(mode === 'plan' ? '/plan' : '/model'); await enter();
    await check(() => read(mode === 'plan' ? 'interactive && activeMode === "plan" && !busy' :
      'document.getElementById("model-options").matches(":popover-open")'), 'saved writer did not open');
    if (mode !== 'plan') await read('document.getElementById("model-options").hidePopover()');
    await idle();

    const calls = fixture.server.completionCalls;
    await type('/mcp'); await enter();
    await check(() => read('mcpStatusDialog.open'), 'MCP status did not open');
    await check(async () => {
      if (await read('document.getElementById("mcp-status-servers").textContent === "fixture-serverConnected"')) return true;
      await click('#mcp-status-refresh');
      return false;
    }, 'the fixture’s native MCP connection did not appear');
    assert.deepEqual(await read('Array.from(document.querySelectorAll("#mcp-status-servers dt, #mcp-status-servers dd"), row => row.textContent)'),
      ['fixture-server', 'Connected']);
    assert.doesNotMatch(await read('mcpStatusDialog.textContent'), /HIDDEN_SERVER_VALUE|fixture-mcp\.cjs/);
    assert.equal(fixture.server.completionCalls, calls);
    assert.equal(fs.existsSync(toolCalls), false);
    await click('#mcp-status-dialog button[type=submit]');

    await type('/compact');
    const before = await check(async () => { const value = await usage(); return value > 0 && value; }, 'live context usage was not drawn');
    const reported = await read('window.ompDesktop.getChatSessionInfo(owner)');
    // Reads across the app/CLI boundary can straddle a live context update.
    assert.ok(Math.abs(before - Math.min(100, reported.info.context.percent)) < 1);
    const observationStart = fixture.server.requestObservations.length;
    held = fixture.server.holdNextReply();
    await enter();
    try {
      await held.entered;
      assert.equal(await read("turns.querySelector('.context-divider[role=status]').innerText"), 'Compacting context…');
      assert.doesNotMatch(await read('turnStatus.textContent'), /compacting/i);
      await type('queue-alpha'); await enter();
      await type('queue-beta'); await click('#send-prompt');
      assert.equal(await draft(), '');
      assert.equal(await read('document.querySelectorAll("#follow-up-rows li").length'), 2);
      assert.equal(journal(target.file).some(entry => entry.type === 'compaction'), false);
      assert.equal(fixture.server.requestObservations.slice(observationStart).flatMap(row => row.markers)
        .some(marker => marker.startsWith('queue-')), false);
    } finally {
      held.release();
      held = undefined;
    }
    await check(() => read('!compaction && !turnBusy && !followUps.hasRows()'),
      `compaction or the queued sends did not settle in ${mode}`).catch(async error => {
      assert.fail(`${error.message}\n${await read(`JSON.stringify({
        queueReady, paused: followUps.paused(), head: followUps.head()?.phase, dialogWaiting,
        waitingReview: !document.getElementById('plan-review-card').hidden,
        notice: document.getElementById('queue-status').textContent,
        divider: turns.querySelector('.context-divider')?.innerText
      })`)}`);
    });
    const savedRows = journal(target.file);
    const boundary = savedRows.findIndex(entry => entry.type === 'compaction');
    assert.ok(boundary >= 0);
    const divider = 'turns.querySelector(".context-divider")';
    assert.match(await read(`${divider}.innerText`), /compacted\s*·\s*\S+\s*→\s*\S+ tokens/i);
    assert.equal(await read(`${divider}.querySelector("details").open`), false);
    assert.deepEqual(savedRows.flatMap((entry, index) => {
      const content = JSON.stringify(entry.message?.content);
      return entry.message?.role === 'user' && /queue-(alpha|beta)/.test(content) ?
        [[index > boundary, /queue-(alpha|beta)/.exec(content)[0]]] : [];
    }), [[true, 'queue-alpha'], [true, 'queue-beta']]);
    assert.equal((await state()).id, target.id);
    assert.equal((await state()).activeMode, mode);
    assert.equal(await draft(), '');
    assert.equal(await read('turns.querySelector(\'[data-role="user"]\')?.textContent.includes("Fixture turn 0.")'), true);
    await type('/compact');
    const after = await read('window.ompDesktop.getChatSessionInfo(owner)');
    const expected = Math.min(100, after.info.context.percent);
    assert.ok(expected > 0 && expected < before, `OMP context occupancy after compaction: ${before}% → ${expected}%`);
    await check(async () => { const value = await usage(); return value > 0 && value < before && Math.abs(value - expected) < 1; },
      'the ring did not reflect the new context usage');
    await type('');
  }
  assert.deepEqual(fs.readFileSync(config), configBytes);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.mcp.json')), mcpBytes);
});

test('Plan browser inspects only the visible embedded tab', options, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  const site = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' })
    .end('<title>Plan browser fixture</title><h1>Plan browser fixture heading</h1>'));
  t.after(async () => {
    try { await ui?.close(); }
    finally {
      try { await display?.close(); }
      finally {
        await Promise.all([fixture.close(), new Promise(resolve => site.close(resolve))]);
      }
    }
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const { setBrowserSkillEnabled } = require('../browser/browser-skill.cjs');
  assert.equal((await setBrowserSkillEnabled(fixture.agent, true)).enabled, true);
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\n');
  const cwd = fixture.project('plan-browser');
  const saved = await fixture.seedChat(cwd, { text: 'Plan browser anchor.' });
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await launch(fixture, display, cwd);
  const { read, check, idle, click, point, type, openSaved } = await drive(ui);
  await idle();
  await openSaved(saved);
  const skillStatus = await read('ompDesktop.browserSkillStatus()');
  assert.equal(skillStatus.enabled, true, JSON.stringify(skillStatus));
  await point('#composer-plus');
  await point('#add-menu [data-mode=plan]');
  await check(() => read('interactive && activeMode === "plan" && !busy && !promptText.disabled'), 'Plan writer unavailable');

  const reply = async marker => {
    await check(() => read('!turnBusy && !admitting'), 'Browser inspection did not settle', 15000);
    assert.match(await read(`document.querySelector('#turns').textContent`), new RegExp(marker));
  };
  await type('FIXTURE_PLAN_BROWSER_SNAPSHOT (no tab)');
  await click('#send-prompt');
  await reply('PLAN_BROWSER_TAB_REQUIRED');
  assert.equal(await read('document.querySelector("#browser-panel").hidden'), true, 'inspection does not open a tab');

  const url = `http://127.0.0.1:${site.address().port}/`;
  await read(`workspacePanels.openBrowser(${q(url)})`);
  await check(() => read(`!document.querySelector('#browser-panel').hidden &&
    document.querySelector('#workspace-browser-url').value === ${q(url)}`), 'Browser tab did not open');
  await type('FIXTURE_PLAN_BROWSER_SNAPSHOT (visible tab)');
  await click('#send-prompt');
  await reply('PLAN_BROWSER_PAGE_VISIBLE');

  // Approve a plan and verify the visible Browser tab and write actions survive execution.
  await type('FIXTURE_BROWSER_PLAN_FLOW');
  await click('#send-prompt');
  await check(() => read('!document.querySelector("#plan-review-card").hidden && ' +
    'document.querySelector("#plan-review-content").textContent.includes("Browser Plan")'), 'Plan review did not open', 20000);
  const originalSession = await read('document.querySelector("#connection-session").textContent');
  await click('#plan-review-options [data-choice=execute]');
  await check(() => read(`!turnBusy && document.querySelector('#turns').textContent.includes("PLAN_BROWSER_EXECUTION_READY")`),
    'Approved plan did not regain browser access', 25000);
  assert.notEqual(await read('document.querySelector("#connection-session").textContent'), originalSession,
    'approval executed the plan in the new verified session');
  assert.equal(await read('document.querySelector("#active-mode").hidden'), true, 'execution left Plan mode');
  assert.equal(await read('document.querySelector("#browser-panel").hidden'), false,
    'the active Browser tab survives the approved plan session');
  assert.equal(await read('document.querySelector("#workspace-browser-url").value'), url);
});

test('Plan image sends attached PNGs from a saved preview, supports image-only follow-up, refuses invalid mentions, and persists on reopen', options, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  t.after(async () => { try { await ui?.close(); } finally { try { await display?.close(); } finally { await fixture.close(); } } });
  const cwd = fixture.project('plan-image');
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nimages:\n  noAutoResize: true\n');
  const png = path.join(fixture.root, 'plan-large.png');
  largePng(png);
  const expectedDigest = digest(fs.readFileSync(png));
  const saved = await fixture.seedChat(cwd, { text: 'seed plan image chat' });
  const requests = [];
  fixture.server.prependListener('request', req => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const { messages } = JSON.parse(Buffer.concat(chunks));
      const lastUser = [...messages].reverse().find(m => m.role === 'user');
      const parts = !lastUser ? [] : typeof lastUser.content === 'string'
        ? [{ type: 'text', text: lastUser.content }] : lastUser.content || [];
      requests.push({
        text: parts.filter(p => p.type === 'text').map(p => p.text).join('\n'),
        images: parts.filter(p => p.type === 'image_url').map(p => digest(Buffer.from(p.image_url.url.split(',')[1], 'base64'))),
      });
    });
  });
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await launch(fixture, display, cwd);
  const app = await drive(ui);
  const { read, draft, state, check, idle, click, point, type, openSaved } = app;
  await idle();
  await ui.cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });

  // Open seeded saved preview and select Plan via composer without touching the context chip.
  await openSaved(saved);
  await point('#composer-plus');
  await point('#add-menu [data-mode=plan]');
  await check(() => read(`connected && interactive && activeMode === 'plan' && !busy && !promptText.disabled`), 'Plan mode did not open');
  assert.equal((await state()).id, saved.id);
  assert.equal(await read('document.getElementById("close-interactive-view").hidden'), true, 'no interactive-terminal detour');

  // Attach large PNG and send text + image.
  const beforeFirst = requests.length;
  await attachPngFile(ui, app, png);
  await type('image check PLAN_PLAIN');
  await click('#send-prompt');
  await check(() => read('!admitting && composerSkill.text() === "" && imageComposer.count() === 0'), 'composer did not clear on admission');
  await check(() => requests.length > beforeFirst && read('!turnBusy'), 'first Plan image turn did not settle', 20000);
  const firstReq = requests.slice(beforeFirst).find(r => r.text.includes('PLAN_PLAIN'));
  assert.ok(firstReq, `missing PLAN_PLAIN provider request: ${JSON.stringify(requests.slice(beforeFirst))}`);
  assert.deepEqual(firstReq.images, [expectedDigest]);
  assert.equal((await state()).id, saved.id);
  assert.equal((await state()).activeMode, 'plan');
  assert.equal(await read('document.getElementById("close-interactive-view").hidden'), true);
  assert.equal(await read('document.querySelectorAll("#turns li[data-role=user] img").length'), 1,
    'exactly one visible user thumbnail after optimistic replacement');

  // Send an image-only follow-up.
  const beforeSecond = requests.length;
  await attachPngFile(ui, app, png);
  await type('');
  await click('#send-prompt');
  await check(() => read('!admitting && imageComposer.count() === 0'), 'image-only follow-up did not clear composer');
  await check(() => requests.slice(beforeSecond).some(r => r.images.includes(expectedDigest)) && read('!turnBusy'),
    'image-only Plan follow-up did not settle', 20000);
  const secondReq = requests.slice(beforeSecond).find(r => r.images.includes(expectedDigest));
  assert.deepEqual(secondReq?.images, [expectedDigest]);
  assert.equal(await read('document.querySelectorAll("#turns li[data-role=user] img").length'), 2,
    'one additional user turn with media');

  // Refused request: missing file mention + PNG keeps draft and chip and makes no provider call.
  const beforeRefuse = requests.length;
  await attachPngFile(ui, app, png);
  await type('@missing-plan-file.txt inspect');
  await click('#send-prompt');
  await check(() => read('!admitting && !turnBusy && turnStatus.textContent.length > 0'), 'refusal was not surfaced');
  assert.equal(requests.length, beforeRefuse, 'refused request must not call provider');
  assert.equal(await read('imageComposer.count()'), 1, 'image chip retained on refusal');
  assert.match(await draft(), /@missing-plan-file\.txt/);
  await read('imageComposer.replace([]);');
  await type('');

  // Disconnect and reopen saved chat to verify persisted attachments.
  await read('disconnectChat()');
  await check(() => read('!connected'), 'did not disconnect');
  await openSaved(saved);
  await check(() => read('document.querySelectorAll("#turns li[data-role=user] img").length >= 2'), 'reopened chat did not restore persisted attachments');
});

test('Extended context reads the live OMP policy, preserves drafts and never admits provider prompts', options, async t => {
  const f = await createResumeFixture(omp);
  let d, ui;
  t.after(async () => { try { await ui?.close(); } finally { try { await d?.close(); } finally { await f.close(); } } });
  const cwd = f.project('context'), overridden = f.project('overridden');
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\nextendedContext: true\n');
  fs.mkdirSync(path.join(overridden, '.omp'), { recursive: true });
  fs.writeFileSync(path.join(overridden, '.omp/config.yml'), 'extendedContext: false\n');
  const saved = await f.seedChat(cwd, { text: 'Context policy fixture' });
  const other = await f.seedChat(overridden, { text: 'Override fixture' });
  const calls = f.server.completionCalls;
  d = await privateDisplay(f.root, f.env); ui = await launch(f, d, cwd);
  const app = await drive(ui);
  const { read, check, idle, type, enter, rows, point, draft, openSaved } = app;
  await idle();
  const visible = '!document.getElementById("extended-context-chip").hidden';
  await check(() => read(visible), 'pre-enabled policy was not read from OMP');
  await type('keep my unsent draft');
  await point('#clear-extended-context-chip');
  await check(() => read('!busy && !(' + visible + ') && /context is off/i.test(turnStatus.textContent)'), 'chip did not switch off');
  assert.equal(await draft(), 'keep my unsent draft');
  await type('/extended');
  await check(async () => (await rows('Commands')).length === 2, 'Expected two context choices');
  assert.deepEqual(await rows('Commands'), ['/extended-context on', '/extended-context off']);
  assert.equal(await read('document.querySelector(\'[data-command="/extended-context on"] use\').getAttribute("href")'), '#i-extended-context');
  await point('[data-command="/extended-context on"]');
  await check(() => read('!busy && ' + visible), 'RPC did not verify enabled');
  assert.equal(await draft(), '');
  assert.equal((await read('window.ompDesktop.composerExtendedContext(owner + 100, "off")')).status, 'unavailable');
  await openSaved(saved);
  await type('/plan'); await enter();
  await check(() => read('interactive && activeMode === "plan" && !busy'), 'Plan writer did not open');
  await type('/extended-context off'); await enter();
  await check(() => read('!busy && /context is off/i.test(turnStatus.textContent)'), 'Plan writer did not verify policy');
  await type('/extended-context on'); await enter();
  await check(() => read('!busy && ' + visible), 'Plan writer did not enable policy');
  await openSaved(other);
  assert.equal(await read(visible), false, 'preview exposed another writer’s setting');
  await type('/extended-context on'); await enter();
  await check(() => read('!busy && /still off/i.test(turnStatus.textContent)'), 'effective override was not reported');
  assert.equal(await read(visible), false);
  assert.equal(f.server.completionCalls, calls);
});

test('Extended context confirms exact native replies, with no inferred state on missing or duplicated output', () => {
  const { extendedContextOutput } = require('../chat/composer-commands.cjs');
  for (const [action, text, enabled] of [
    ['on', 'Extended context enabled.', true], ['off', 'Extended context disabled.', false],
    ['status', 'Extended context is on.', true], ['status', 'Extended context is off.', false],
  ]) {
    const output = extendedContextOutput(action);
    output.accept('Ignore this arbitrary model text');
    assert.throws(() => output.confirm());
    output.accept(text);
    assert.equal(output.confirm(), enabled);
    output.accept(text);
    assert.throws(() => output.confirm());
  }
  assert.throws(() => extendedContextOutput('toggle'));
});
