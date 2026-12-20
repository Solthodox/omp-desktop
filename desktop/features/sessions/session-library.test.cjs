const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const run = promisify(execFile);
const omp = process.env.OMP_DESKTOP_TEST_CLI;
const enabled = process.platform === 'linux' && process.env.OMP_DESKTOP_UI_TEST === '1' && omp;
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const digest = value => createHash('sha256').update(value).digest('hex');

// Shared by the later capability cases in this file: each test gets an isolated
// CLI profile, private X server, Electron window, and real DOM/native controls.
async function createLibraryFixture(t, options) {
  const f = await createResumeFixture(omp, options);
  if (options?.testRuntime === false) {
    fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
    f.env.CI = 'true';
  }
  let display, win;
  t.after(async () => {
    try { await win?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  display = await privateDisplay(f.root, f.env);
  win = await fixtureWindow({ ...f.env, PATH: `${path.dirname(omp)}:${f.env.PATH}`, OMP_PROFILE: 'qa',
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
  { ...display, cwd: f.project('launch'), binary: process.env.OMP_DESKTOP_TEST_BINARY });
  const evaluate = win.evaluate;
  const click = async selector => {
    const enabled = `${node(selector)}?.checkVisibility() && !${node(selector)}.disabled`;
    await until(() => evaluate(enabled)).catch(async error => {
      const current = await evaluate(`[document.activeElement?.id, firstRun.hidden, connected, busy, catalogBusy,
        ${node(selector)}?.checkVisibility(), ${node(selector)}?.disabled]`);
      throw new Error(`${error.message}: ${selector}; focus/setupHidden/connected/busy/catalogBusy/visible/disabled: ${JSON.stringify(current)}`);
    });
    await evaluate(`${node(selector)}.click()`);
  };
  const present = selector => evaluate(`Boolean(${node(selector)})`);
  const status = () => evaluate(`${node('#management-status')}.textContent`);
  return { f, display, win, evaluate, present, click, status };
}

async function nativeChooser(env, title, value) {
  const drive = args => run('xdotool', args, { env: { ...env, PATH: process.env.PATH }, timeout: 10000 });
  const { stdout } = await drive(['search', '--sync', '--onlyvisible', '--name', `^${title}$`]);
  const id = stdout.trim();
  assert.match(id, /^\d+$/, `expected native dialog ${title}`);
  await drive(['windowfocus', '--sync', id]);
  if (value === undefined) return drive(['key', '--clearmodifiers', 'Escape']);
  await drive(['key', '--clearmodifiers', 'ctrl+l']);
  await drive(['type', '--clearmodifiers', '--', value]);
  // GTK can select a suggested suffix, including a child of a typed folder.
  // Drop that selection so Return accepts the exact path this test typed.
  await drive(['key', '--clearmodifiers', 'Delete', 'Return']);
}

async function chooseArchive(ui, archive, cwd) {
  await ui.click('#restore-session-archive');
  const env = { ...ui.f.env, DISPLAY: ui.display.DISPLAY, XAUTHORITY: ui.display.XAUTHORITY };
  await nativeChooser(env, 'Choose OMP session archive', archive);
  await nativeChooser(env, 'Choose archive restore workspace', cwd);
}

async function confirmRestore(ui, affirmative = true) {
  await ui.display.button(ui.win.pid, 'Restore saved chat', affirmative ? 'Restore' : 'Cancel');
  await until(() => ui.evaluate(`${node('#refresh-sessions')}.disabled === false`), 30000);
}

function pack(f, profile, file, archive) {
  execFileSync(omp, ['--profile', profile, 'session', 'pack', file, archive], {
    cwd: path.dirname(file), env: f.env, stdio: 'pipe', timeout: 30000,
  });
  assert.ok(fs.statSync(archive).size > 0);
}

function imageFromFixture() {
  return { type: 'image', mimeType: 'image/png', data: blobSizedPng().toString('base64') };
}

function tarMembers(archive) {
  return execFileSync('tar', ['-tf', archive], { encoding: 'utf8' }).trim().split('\n');
}

function rewriteArchive(f, source, output, edit) {
  const unpack = fs.mkdtempSync(path.join(f.root, 'tampered archive '));
  try {
    execFileSync('tar', ['-xf', source, '-C', unpack]);
    edit(unpack);
    execFileSync('tar', ['-cf', output, '-C', unpack, ...tarMembers(source)]);
  } finally { fs.rmSync(unpack, { recursive: true, force: true }); }
}
function copyFixtureProfile(f, name) {
  const destination = path.join(f.env.HOME, '.omp', 'profiles', name, 'agent');
  fs.mkdirSync(destination, { recursive: true });
  for (const file of ['config.yml', 'models.yml']) fs.copyFileSync(path.join(f.agent, file), path.join(destination, file));
}

test('restore imports a verified archive without changing it, its branches, attachments, or existing histories',
  { skip: !enabled, timeout: 180000 }, async t => {
    const ui = await createLibraryFixture(t), { f } = ui;
    const source = f.project('source'), destination = f.project('destination'), second = f.project('second destination');
    const sentinel = path.join(f.project('untouched sibling'), 'leave-me.txt');
    fs.appendFileSync(path.join(f.agent, 'config.yml'), '\nimages:\n  noAutoResize: true\n');
    fs.writeFileSync(sentinel, 'workspace contents are not session history');
    const seeded = await f.seedChat(source, { text: 'Only this saved branch has the image', image: imageFromFixture(),
      branched: true, title: 'Portable branch with PNG' });
    const sidecar = seeded.file.slice(0, -6);
    fs.mkdirSync(path.join(sidecar, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(sidecar, 'nested', 'note.txt'), 'OMP SIDE DATA');
    const archive = path.join(f.root, 'original.tar');
    pack(f, 'qa', seeded.file, archive);
    const intactArchive = fs.readFileSync(archive), intactHash = digest(intactArchive);
    const sourceJournal = fs.readFileSync(seeded.file, 'utf8').trim().split('\n').map(JSON.parse);
    const sourceSidecar = fs.readFileSync(path.join(sidecar, 'nested', 'note.txt'));
    const pngBytes = Buffer.from(imageFromFixture().data, 'base64');
    const pngHash = digest(pngBytes);
    const blob = path.join(f.agent, 'blobs', pngHash);
    assert.deepEqual(fs.readFileSync(blob), pngBytes);
    // Cancellation at either native selection or the final warning is inert.
    const chooserEnv = { ...f.env, DISPLAY: ui.display.DISPLAY, XAUTHORITY: ui.display.XAUTHORITY };
    await ui.click('#restore-session-archive');
    await nativeChooser(chooserEnv, 'Choose OMP session archive');
    assert.deepEqual(fs.readFileSync(archive), intactArchive);
    await ui.click('#restore-session-archive');
    await nativeChooser(chooserEnv, 'Choose OMP session archive', archive);
    await nativeChooser(chooserEnv, 'Choose archive restore workspace');
    assert.equal(findJournal(f.agent, seeded.id, destination), undefined);
    await chooseArchive(ui, archive, destination);
    await confirmRestore(ui, false);
    assert.equal(findJournal(f.agent, seeded.id, destination), undefined);
    await chooseArchive(ui, archive, f.env.TMPDIR);
    await until(() => ui.evaluate(`!${node('#refresh-sessions')}.disabled`));
    assert.match(await ui.status(), /temporary directory itself/i);

    const oversized = path.join(f.root, 'oversized.tar');
    fs.closeSync(fs.openSync(oversized, 'wx', 0o600));
    fs.truncateSync(oversized, 128 * 1024 * 1024 + 1);
    await ui.click('#restore-session-archive');
    await nativeChooser(chooserEnv, 'Choose OMP session archive', oversized);
    await until(() => ui.evaluate(`!${node('#refresh-sessions')}.disabled`));
    assert.match(await ui.status(), /no larger than 128 MiB/i);
    await ui.click('#refresh-sessions');
    await ui.click(`[data-session-group=${q(source)}]`);
    await ui.click(`[data-session-id=${q(seeded.id)}] + .row-actions`);
    await ui.click('#session-actions [data-action=archive]');
    await ui.display.button(ui.win.pid, 'Archive saved chats', 'Archive');
    await until(async () => !(await ui.present(`[data-session-id=${q(seeded.id)}]`)) && !fs.existsSync(seeded.file));
    fs.unlinkSync(blob); // The restore must supply the bytes; it cannot reuse the original blob.

    const chatState = () => ui.evaluate(`${node('#chat-state')}.textContent`);
    const stateBeforeRestore = await chatState();
    await chooseArchive(ui, archive, destination);
    await confirmRestore(ui);
    assert.equal(await ui.status(), 'Chat restored.');
    assert.equal(digest(fs.readFileSync(archive)), intactHash, 'restore never consumes or rewrites the source tar');
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'workspace contents are not session history');
    assert.equal(await chatState(), stateBeforeRestore, 'restore does not open a writer or switch chats');
    const restored = await findJournal(f.agent, seeded.id, destination);
    assert.ok(restored);
    const restoredEntries = fs.readFileSync(restored, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(restoredEntries.find(entry => entry.type === 'session').id, seeded.id);
    assert.equal(restoredEntries.find(entry => entry.type === 'session').cwd, destination);
    assert.equal(restoredEntries.filter(entry => entry.type === 'message').length, sourceJournal.filter(entry => entry.type === 'message').length);
    assert.ok(restoredEntries.some(entry => JSON.stringify(entry).includes('Abandoned CLI branch')), 'restore preserves abandoned branch data');
    assert.ok(!activeEntries(restoredEntries).some(entry => JSON.stringify(entry).includes('Abandoned CLI branch')),
      'the CLI active branch excludes the abandoned turn');
    assert.deepEqual(fs.readFileSync(`${restored.slice(0, -6)}/nested/note.txt`), sourceSidecar);
    const restoredImages = restoredEntries.flatMap(entry => entry.message?.content ?? [])
      .filter(part => part.type === 'image');
    assert.equal(restoredImages.length, 1);
    const imageData = restoredImages[0].data;
    assert.deepEqual(imageData.startsWith('blob:sha256:') ? fs.readFileSync(blob) : Buffer.from(imageData, 'base64'), pngBytes);
    await ui.click(`[data-session-group=${q(destination)}]`);
    await ui.click(`[data-session-id=${q(seeded.id)}]`);
    await until(async () => (await chatState()).includes('Read-only · no writer') &&
      await ui.evaluate(`${node('#turns img')}?.naturalWidth`));
    assert.doesNotMatch(await ui.evaluate(`${node('#turns')}.textContent`), /Abandoned CLI branch/);
    const roundTrip = await f.cliWriter(destination, restored);
    try {
      const state = await roundTrip.command('get_state');
      assert.equal(state.sessionId, seeded.id);
      const entries = await roundTrip.command('get_entries');
      assert.ok(entries.entries.some(entry => entry.message?.role === 'user' &&
        JSON.stringify(entry.message.content).includes('Only this saved branch has the image')));
      assert.ok(!activeEntries(entries.entries).some(entry => JSON.stringify(entry).includes('Abandoned CLI branch')));
      await roundTrip.prompt('A newer turn in the restored journal');
    } finally { await roundTrip.close(); }
    const newer = fs.readFileSync(restored);

    // The same archive cannot replace an active journal in any workspace.
    await chooseArchive(ui, archive, second);
    await confirmRestore(ui, true);
    assert.match(await ui.status(), /already exists in this profile/i);
    assert.equal(findJournal(f.agent, seeded.id, second), undefined);
    assert.deepEqual(fs.readFileSync(restored), newer);

    // Corrupt tar headers and damaged referenced PNG payloads are rejected
    // independently of duplicate-ID checks in the active profile.
    const badTar = path.join(f.root, 'corrupt.tar'); fs.writeFileSync(badTar, 'not a tar archive');
    await chooseArchive(ui, badTar, second); await confirmRestore(ui, true);
    assert.notEqual(await ui.status(), 'Chat restored.');
    copyFixtureProfile(f, 'external');
    const tamperChat = await f.seedChat(f.project('tamper source'), {
      text: 'tampered blob payload', image: imageFromFixture(), profileName: 'external',
    });
    const goodTamperTar = path.join(f.root, 'good-tamper.tar');
    pack(f, 'external', tamperChat.file, goodTamperTar);
    const tampered = path.join(f.root, 'tampered.tar');
    rewriteArchive(f, goodTamperTar, tampered, directory => {
      const file = path.join(directory, 'blobs', pngHash);
      const bytes = fs.readFileSync(file);
      bytes[bytes.length - 1] ^= 0xff;
      fs.writeFileSync(file, bytes);
    });
    await chooseArchive(ui, tampered, second); await confirmRestore(ui, true);
    assert.match(await ui.status(), /valid OMP session tar archive/i);
    assert.equal(findJournal(f.agent, tamperChat.id, second), undefined);
    const badBody = path.join(f.root, 'bad-body.tar');
    rewriteArchive(f, goodTamperTar, badBody, directory => fs.appendFileSync(path.join(directory, 'session.jsonl'), '{invalid record}\n'));
    await chooseArchive(ui, badBody, second); await confirmRestore(ui);
    assert.match(await ui.status(), /valid OMP session tar archive/i);
    assert.equal(findJournal(f.agent, tamperChat.id, second), undefined);

    // Replacing the selected file while the native warning is open cannot
    // substitute another profile's archive for the one the user selected.
    const selectedChat = await f.seedChat(f.project('selected source'), {
      text: 'original selected archive', profileName: 'external',
    });
    const replacementChat = await f.seedChat(f.project('replacement source'), {
      text: 'substituted content', profileName: 'external',
    });
    const replacement = path.join(f.root, 'replacement.tar');
    pack(f, 'external', replacementChat.file, replacement);
    const selectedArchive = path.join(f.root, 'selected.tar');
    pack(f, 'external', selectedChat.file, selectedArchive);
    const stagedReplacement = path.join(f.root, 'replace-selected.tar');
    fs.copyFileSync(selectedArchive, stagedReplacement);
    await chooseArchive(ui, stagedReplacement, second);
    await ui.display.button(ui.win.pid, 'Restore saved chat', 'Restore', false);
    fs.copyFileSync(replacement, stagedReplacement);
    await ui.display.button(ui.win.pid, 'Restore saved chat', 'Restore');
    await until(async () => ui.evaluate(`${node('#refresh-sessions')}.disabled === false`), 30000);
    assert.match(await ui.status(), /archive, workspace or session scope changed/i);
    assert.equal(findJournal(f.agent, selectedChat.id, second), undefined);
    assert.equal(findJournal(f.agent, replacementChat.id, second), undefined);

    // Prepare an absent ID in a second destination bucket for collision and
    // lease refusal without touching the archive's journal.
    const held = await f.seedChat(f.project('held source'), { text: 'held transcript' });
    const heldArchive = path.join(f.root, 'held.tar'); pack(f, 'qa', held.file, heldArchive);
    const heldBytes = fs.readFileSync(held.file), heldArchiveHash = digest(fs.readFileSync(heldArchive));
    fs.rmSync(held.file); fs.rmSync(held.file.slice(0, -6), { recursive: true, force: true });
    const bucketSeed = await f.seedChat(second, { text: 'create destination bucket' });
    const bucketSeedBytes = fs.readFileSync(bucketSeed.file);
    const heldHeader = heldBytes.toString('utf8').trim().split('\n').map(JSON.parse).find(entry => entry.type === 'session');
    const basename = `${heldHeader.timestamp.replace(/[^\w-]/g, '-')}_${held.id}.jsonl`;
    const collision = path.join(path.dirname(bucketSeed.file), basename);
    const collisionBytes = Buffer.from('unrelated occupant: do not replace\n');
    fs.writeFileSync(collision, collisionBytes);
    await chooseArchive(ui, heldArchive, second); await confirmRestore(ui, true);
    assert.match(await ui.status(), /already exists in this profile/i);
    assert.equal(findJournal(f.agent, held.id, second), undefined);
    assert.deepEqual(fs.readFileSync(collision), collisionBytes);
    assert.deepEqual(fs.readFileSync(bucketSeed.file), bucketSeedBytes);
    fs.unlinkSync(collision);

    // Hold the archive's exact ID via an independent writer whose journal is
    // outside the active session tree.
    const leaseFile = path.join(f.root, 'held-lease.jsonl');
    fs.writeFileSync(leaseFile, heldBytes);
    const holder = await f.cliWriter(held.cwd, leaseFile);
    try {
      await chooseArchive(ui, heldArchive, second); await confirmRestore(ui, true);
      assert.match(await ui.status(), /writer or unknown ownership/i);
      assert.equal(findJournal(f.agent, held.id, second), undefined);
      assert.deepEqual(fs.readFileSync(bucketSeed.file), bucketSeedBytes);
    } finally { await holder.close(); fs.rmSync(leaseFile, { force: true }); }
    assert.equal(digest(fs.readFileSync(heldArchive)), heldArchiveHash);

    assert.deepEqual(fs.readFileSync(archive), intactArchive);
    assert.ok(tarMembers(archive).some(name => /session\.jsonl$/.test(name)));
  });

function findJournal(agent, id, cwd) {
  const sessions = path.join(agent, 'sessions');
  if (!fs.existsSync(sessions)) return undefined;
  const queue = [sessions];
  while (queue.length) {
    const dir = queue.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) queue.push(file);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const header = fs.readFileSync(file, 'utf8').split('\n', 2).map(JSON.parse).find(record => record.type === 'session');
          if (header?.id === id && (!cwd || header.cwd === cwd)) return file;
        } catch { /* unrelated unreadable session candidate */ }
      }
    }
  }
  return undefined;
}
function activeEntries(entries) {
  const records = new Map();
  let leaf = null;
  for (const entry of entries) {
    if (entry.type === 'session' || typeof entry.id !== 'string') continue;
    records.set(entry.id, entry);
    leaf = entry.activeLeafId === undefined ? entry.id : entry.activeLeafId;
  }
  const active = [];
  while (leaf !== null) {
    const entry = records.get(leaf);
    if (!entry) break;
    active.push(entry);
    leaf = entry.parentId;
  }
  return active.reverse();
}

test('saved-chat search pages titles and active-branch messages without writers, and rejects stale navigation',
  { skip: !enabled, timeout: 180000 }, async t => {
    // Real lease checks: OMP 19.6.1 skips ownership in PI_TEST_RUNTIME.
    const ui = await createLibraryFixture(t, { testRuntime: false }), { f } = ui;
    await until(() => ui.evaluate('connected && !busy && !catalogBusy'), 30000).catch(async error => {
      throw new Error(`${error.message}: ${await ui.evaluate("connectionStatus.textContent")}`);
    });
    const target = await f.seedChat(f.project('search target'), {
      text: 'Seed a searchable active conversation', title: 'Explicit Saved Search Title', branched: true,
    });
    const other = await f.seedChat(f.project('search other'), {
      text: 'A separate saved conversation', title: 'Explicit Saved Search Title',
    });
    const targetLines = fs.readFileSync(target.file, 'utf8').trimEnd().split('\n').map(JSON.parse);
    const assistant = targetLines.findLast(entry => entry.message?.role === 'assistant');
    assert.ok(assistant, 'the real OMP fixture wrote an assistant entry');
    assistant.message.content = [
      { type: 'thinking', thinking: 'PRIVATE SEARCH MARKER' },
      { type: 'text', text: '**Markdown** Needle [now]. Rendered across Markdown fragments.' },
    ];
    const user = targetLines.findLast(entry => entry.message?.role === 'user');
    const padding = { type: 'text', text: 'Earlier saved context. '.repeat(3600) };
    if (Array.isArray(user.message.content)) user.message.content.push(padding);
    else user.message.content = [{ type: 'text', text: user.message.content }, padding];
    fs.writeFileSync(target.file, `${targetLines.map(entry => JSON.stringify(entry)).join('\n')}\n`);
    fs.utimesSync(target.file, new Date('2000-01-01'), new Date('2000-01-01'));

    // These are valid OMP v3 session headers, deliberately without bodies. They
    // force both title pagination and the bounded journal-by-journal body walk.
    const paddingDir = path.join(f.agent, 'sessions', 'search-pagination');
    fs.mkdirSync(paddingDir, { recursive: true });
    for (let index = 0; index < 55; index++) {
      const id = randomUUID(), cwd = f.project(`search padding ${index}`);
      const header = { type: 'session', version: 3, id, cwd, timestamp: new Date(1_700_000_000_000 + index).toISOString(),
        title: `Pagination fixture ${String(index).padStart(2, '0')}` };
      fs.writeFileSync(path.join(paddingDir, `${id}.jsonl`), `${JSON.stringify(header)}\n`);
    }
    copyFixtureProfile(f, 'different');
    await f.seedChat(f.project('out of scope'), { text: 'OTHER PROFILE MATCH', title: 'OTHER PROFILE MATCH', profileName: 'different' });

    const calls = f.server.completionCalls;
    const inventory = () => fs.readdirSync(path.join(f.agent, 'sessions'), { recursive: true }).sort().map(name => {
      const file = path.join(f.agent, 'sessions', name);
      return [name, fs.statSync(file).isFile() ? digest(fs.readFileSync(file)) : null];
    });
    await ui.click('#refresh-sessions');
    await until(() => ui.evaluate(`${node('#refresh-sessions')}.disabled === false`));
    const resultButtons = () => ui.evaluate(`${node('#sessions-inline-results')}.querySelectorAll('button').length`);
    const setQuery = async (query, runNow = false) => ui.evaluate(`(() => {
      const input = ${node('#sessions-inline-search')};
      input.value = ${q(query)};
      input.dispatchEvent(new Event('input', { bubbles: true }));
      if (${runNow}) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    const resultButton = (id, kind) => `#sessions-inline-results [data-search-session-id=${q(id)}][data-match-kind=${q(kind)}]`;
    const titleResult = id => resultButton(id, 'title');

    const openSearch = async () => {
      if (await ui.evaluate(`${node('#toggle-sessions')}.ariaExpanded === 'false'`)) await ui.click('#toggle-sessions');
      await ui.click('#search-chats');
    };
    await openSearch();
    assert.equal(await ui.evaluate(`${node('#sessions-search')}.checkVisibility()`), true);
    await until(() => ui.evaluate(`document.activeElement === ${node('#sessions-inline-search')}`));
    const writerState = await ui.evaluate(`${node('#chat-state')}.textContent`);
    const filesBeforeSearch = inventory();
    await setQuery('Pagination');
    await until(async () => await resultButtons() === 24);
    await ui.click('#session-search-more');
    await until(async () => await resultButtons() > 24);
    assert.ok(await ui.evaluate(`${node('#sessions-inline-results')}.innerText.includes('Pagination fixture')`));

    // A replacement query must not leave any title result from the old query.
    await setQuery('Pagination fixture 00', true);
    await setQuery('Explicit Saved Search Title', true);
    await until(() => ui.present(titleResult(target.id)));
    assert.equal(await resultButtons(), 2);
    assert.ok(await ui.present(titleResult(other.id)));
    for (const [key, code, target] of [['ArrowDown', 40, '#sessions-inline-results button'], ['ArrowUp', 38, '#sessions-inline-search']]) {
      for (const type of ['keyDown', 'keyUp']) {
        await ui.win.cdp.send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code });
      }
      assert.equal(await ui.evaluate(`document.activeElement === ${node(target)}`), true, key);
    }
    assert.doesNotMatch(await ui.evaluate(`${node('#sessions-inline-results')}.innerText`), /Pagination fixture/);
    assert.equal(await ui.evaluate(`${node('#chat-state')}.textContent`), writerState, 'search does not close or open the current writer');
    assert.deepEqual(inventory(), filesBeforeSearch);
    await ui.click(titleResult(target.id));
    await until(() => ui.evaluate(`${node('#chat-title')}.textContent.includes('Explicit Saved Search Title')`), 20000)
      .catch(async error => {
        const state = await ui.evaluate(`[chatTitle.textContent, connectionStatus.textContent, busy, connected,
          ${node('#sessions-inline-status')}.textContent, ${node('#sessions-search')}.hidden]`);
        throw new Error(`${error.message}: expected a title hit to open, got ${JSON.stringify(state)}`);
      });
    await until(() => ui.evaluate(`${node('#turns')}.textContent.includes('Markdown Needle [now].')`));
    const treeBefore = inventory();

    // Body phase advances across the entire snapshot, not just the 50-row
    // navigator page; the old chat is reached only after multiple continuations.
    await ui.win.cdp.send('Emulation.setDeviceMetricsOverride', { width: 640, height: 740, deviceScaleFactor: 1, mobile: false });
    await until(() => ui.evaluate(`matchMedia('(max-width: 960px)').matches && ${node('#toggle-sessions')}.ariaExpanded === 'false'`));
    const bodyResult = resultButton(target.id, 'message');
    async function findBody() {
      await openSearch();
      await setQuery('  markdown**  \t needle [now].  ');
      let pages = 0;
      while (!(await ui.present(bodyResult))) {
        await until(async () => await ui.present(bodyResult) || await ui.evaluate(`${node('#session-search-more')}.checkVisibility() && !${node('#session-search-more')}.disabled`));
        if (await ui.present(bodyResult)) break;
        await ui.click('#session-search-more');
        assert.ok(++pages < 20, 'body search progresses through bounded journal batches');
      }
      return pages;
    }
    assert.ok(await findBody() > 1, 'the target lies beyond the initial bounded journal batch');
    await ui.click(bodyResult);
    await until(() => ui.evaluate(`document.activeElement.matches('#turns > li') &&
      document.activeElement.textContent.includes('Markdown Needle')`));
    assert.equal(await ui.evaluate(`document.activeElement.dataset.role`), 'assistant');
    assert.equal(await ui.evaluate(`${node('#toggle-sessions')}.getAttribute('aria-expanded')`), 'false');

    // Choosing another search hit parks the original verified chat's draft.
    await ui.evaluate(`${node('#prompt-text')}.value = 'keep this draft'; ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await openSearch();
    await setQuery('Explicit Saved Search Title');
    await ui.click(titleResult(other.id));
    await until(() => ui.evaluate(`${node('#chat-folder-name')}.title === ${q(other.cwd)} && !${node('#prompt-text')}.disabled`));
    assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), '');
    await ui.evaluate(`${node('#prompt-text')}.value = 'other chat draft'; ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await openSearch();
    await setQuery('Explicit Saved Search Title');
    await ui.click(titleResult(target.id));
    await until(() => ui.evaluate(`${node('#chat-folder-name')}.title === ${q(target.cwd)} && !${node('#prompt-text')}.disabled`));
    assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), 'keep this draft');
    assert.deepEqual(inventory(), treeBefore, 'search does not create or rewrite session files');
    assert.equal(f.server.completionCalls, calls, 'passive searching never invokes the provider');

    // The same hit cannot jump after a live OMP writer changes the active leaf.
    await findBody();
    const writer = await f.cliWriter(target.cwd, target.file);
    try {
      await writer.command('navigate_tree', { entryId: user.id, summarize: false });
      // OMP only persists an ordinary tree switch on the next journal append.
      await writer.prompt('Persist the new fixture branch');
      await ui.click(bodyResult);
      await until(() => ui.evaluate(`${node('#connection-status')}.textContent === 'This match changed. Search again.'`));
      assert.equal(await ui.evaluate(`${node('#turns')}.textContent.includes('Markdown Needle')`), false);
      assert.match(await ui.evaluate(`${node('#turns')}.textContent`), /Persist the new fixture branch/);
      assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), 'keep this draft');
      assert.deepEqual(await f.lease(target.cwd, target.id), { held: [target.id], unknown: [] });
    } finally { await writer.close(); }

    await openSearch();
    await setQuery('Pagination', true);
    await ui.win.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await ui.win.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await until(() => ui.evaluate(`${node('#sessions-search')}.hidden && document.activeElement === ${node('#search-chats')}`));

    // Exercise an expired cursor against the narrow preload API after another
    // query has replaced it. Neither call touches the selected conversation.
    const first = await ui.evaluate(`window.ompDesktop.searchSessions({ query: 'Pagination' })`);
    assert.equal(first.status, 'ready');
    assert.ok(first.nextCursor);
    await ui.evaluate(`window.ompDesktop.searchSessions({ query: 'Explicit Saved Search Title' })`);
    const stale = await ui.evaluate(`window.ompDesktop.searchSessions({ query: 'Pagination', cursor: ${q(first.nextCursor)} })`);
    assert.equal(stale.status, 'unavailable');
    assert.match(stale.message, /expired|current|search/i);
    const beforeRefresh = await ui.evaluate(`window.ompDesktop.searchSessions({ query: 'Pagination' })`);
    await ui.evaluate(`window.ompDesktop.listSessions({ profile: { mode: 'named', name: 'qa' } })`);
    assert.equal((await ui.evaluate(`window.ompDesktop.searchSessions({ query: 'Pagination', cursor: ${q(beforeRefresh.nextCursor)} })`)).status, 'unavailable');
    for (const phrase of [OFF_BRANCH, 'PRIVATE SEARCH MARKER', 'OTHER PROFILE MATCH']) {
      let cursor;
      do {
        const response = await ui.evaluate(`window.ompDesktop.searchSessions(${q({ query: phrase, cursor })})`);
        assert.equal(response.status, 'ready', response.message);
        assert.deepEqual(response.hits, []);
        cursor = response.nextCursor;
      } while (cursor);
    }
    assert.deepEqual(await ui.evaluate(`window.ompDesktop.searchSessions({query:'   '})`), { status: 'ready', hits: [], skipped: 0 });

    assert.equal(f.server.completionCalls, calls + 1, 'only the independent CLI branch update invokes the provider');
    assert.deepEqual(await f.lease(target.cwd, target.id), { held: [], unknown: [] });
    assert.deepEqual(await f.lease(other.cwd, other.id), { held: [], unknown: [] });
  });

async function cliPins(f, profile, change) {
  const root = fs.mkdtempSync(path.join(f.root, 'pin oracle '));
  const helper = path.join(root, 'pin.mjs'), result = path.join(root, 'result.json');
  try {
    fs.writeFileSync(helper, `
import fs from 'node:fs';
import { loadPinnedSessionIds, setSessionPinned } from '@oh-my-pi/pi-coding-agent/session/session-pins';
export default async function () {
  ${change ? `await setSessionPinned(${q(change.id)}, ${q(change.pinned)});` : ''}
  fs.writeFileSync(${q(result)}, JSON.stringify([...await loadPinnedSessionIds()]));
}
`);
    const child = run(omp, ['--profile', profile, '--no-session', '--mode', 'rpc', '--no-ui', '--offline',
      '--no-prewalk', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp', '--trusted-extension', helper],
    { cwd: f.root, env: f.env, timeout: 10000 });
    child.child.stdin.end();
    await child;
    return new Set(JSON.parse(fs.readFileSync(result, 'utf8')));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test('session pins are shared with CLI across concurrent changes, pagination, and a restored search result',
  { skip: !enabled, timeout: 90000 }, async t => {
    const ui = await createLibraryFixture(t), { f } = ui;
    const old = await f.seedChat(f.project('older pinned'), { text: 'seed north workspace', title: 'An older pinned chat', expectedReply: 'NORTH-SAVED-REPLY' });
    const live = await f.seedChat(f.project('live pin'), { text: 'Pin while another writer holds this journal', title: 'Live pin test' });
    const peer = await f.seedChat(f.project('concurrent pin'), { text: 'Separate pin entry', title: 'Concurrent CLI change' });
    const inert = randomUUID();
    await cliPins(f, 'qa', { id: old.id, pinned: true });
    await cliPins(f, 'qa', { id: inert, pinned: true });
    copyFixtureProfile(f, 'another');
    const other = await f.seedChat(f.project('other profile'), { text: 'Another profile only', profileName: 'another' });
    await cliPins(f, 'another', { id: other.id, pinned: true });
    const data = path.join(f.agent, 'sessions', 'pin-padding');
    const paddingProject = f.project('unpinned controls'), padding = new Map();
    fs.mkdirSync(data);
    for (let index = 0; index < 54; index++) {
      const id = randomUUID(), file = path.join(data, id + '.jsonl');
      fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id, cwd: paddingProject,
        timestamp: '2026-01-01T00:00:00.000Z', title: `Unpinned control ${index}` }) + '\n');
      padding.set(id, file);
    }
    fs.utimesSync(old.file, 946684800, 946684800);
    for (const chat of [live, peer]) fs.utimesSync(chat.file, 1900000000, 1900000000);
    const row = id => `[data-session-id=${q(id)}]`;
    const pinnedRow = id => `#pinned-sessions ${row(id)}`;
    const group = cwd => `[data-session-group=${q(cwd)}]`;
    const pinButton = '#session-actions [data-action=pin]';
    const refresh = async () => {
      await ui.click('#refresh-sessions');
      await until(() => ui.evaluate(`!${node('#refresh-sessions')}.disabled`));
    };
    const togglePin = async (selector, label) => {
      await ui.click(`${selector} + .row-actions`);
      assert.equal(await ui.evaluate(`${node(pinButton)}.textContent`), label);
      await ui.click(pinButton);
      await until(() => ui.evaluate(`!${node('#refresh-sessions')}.disabled`));
      assert.equal(await ui.status(), label === 'Pin chat' ? 'Chat pinned.' : 'Chat unpinned.');
    };
    const firstPage = await ui.evaluate(`window.ompDesktop.listSessions({ profile: { mode: 'named', name: 'qa' } })`);
    assert.equal(firstPage.sessions[0].id, old.id);
    assert.ok(firstPage.nextCursor);
    await refresh();
    await until(() => ui.present(pinnedRow(old.id)));
    assert.equal(await ui.evaluate(`document.querySelectorAll(${q(row(old.id))}).length`), 1);
    assert.equal(await ui.present(`#sessions ${row(old.id)}`), false);
    await ui.click(group(old.cwd));
    assert.equal(await ui.evaluate(`${node(`${group(old.cwd)} + .row-actions`)}.parentElement.nextElementSibling.textContent`), 'Pinned chats are listed above.');
    await ui.click(`${group(old.cwd)} + .row-actions`);
    assert.equal(await ui.evaluate(`${node(pinButton)}.hidden`), true, 'workspace menus do not offer a pin mutation');
    await ui.evaluate(`${node('#session-actions')}.hidePopover()`);
    await ui.click(pinnedRow(old.id));
    await until(() => ui.evaluate(`${node('#turns')}.textContent.includes('NORTH-SAVED-REPLY')`));
    await ui.evaluate(`${node('#prompt-text')}.value = 'keep the pin draft'; ${node('#prompt-text')}.dispatchEvent(new Event('input', { bubbles: true }))`);

    const writer = await f.cliWriter(live.cwd, live.file);
    try {
      const before = fs.readFileSync(live.file);
      assert.deepEqual(await f.lease(live.cwd, live.id), { held: [live.id], unknown: [] });
      await ui.click(group(live.cwd));
      await Promise.all([togglePin(row(live.id), 'Pin chat'), cliPins(f, 'qa', { id: peer.id, pinned: true })]);
      assert.deepEqual(await cliPins(f, 'qa'), new Set([old.id, inert, live.id, peer.id]));
      assert.ok(await ui.present(pinnedRow(live.id)));
      assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), 'keep the pin draft');
      assert.equal(await ui.evaluate(`${node(pinnedRow(old.id))}.getAttribute('aria-current')`), 'true');
      await cliPins(f, 'qa', { id: live.id, pinned: false });
      await refresh();
      assert.equal(await ui.present(pinnedRow(live.id)), false);
      const controls = await ui.evaluate(`Array.from(${node('#sessions')}.querySelectorAll('[data-session-id]'), button => button.dataset.sessionId)`);
      assert.ok(controls.some(id => padding.has(id)), 'unpinned project rows remain available');
      await togglePin(pinnedRow(peer.id), 'Unpin chat');
      assert.deepEqual(await cliPins(f, 'qa'), new Set([old.id, inert]));
      assert.deepEqual(fs.readFileSync(live.file), before);
      assert.deepEqual(await f.lease(live.cwd, live.id), { held: [live.id], unknown: [] });
      assert.equal(await ui.evaluate(`${node('#prompt-text')}.value`), 'keep the pin draft');
    } finally { await writer.close(); }
    assert.deepEqual(await cliPins(f, 'another'), new Set([other.id]));

    const archive = path.join(f.root, 'pinned-chat.tar'), restoredCwd = f.project('restored pin');
    pack(f, 'qa', old.file, archive);
    const hash = digest(fs.readFileSync(archive));
    await ui.click(`${pinnedRow(old.id)} + .row-actions`);
    await ui.click('#session-actions [data-action=archive]');
    await ui.click('#discard-switch');
    await ui.display.button(ui.win.pid, 'Archive saved chats', 'Archive');
    await until(async () => !(await ui.present(pinnedRow(old.id))) && !fs.existsSync(old.file));
    assert.deepEqual(await cliPins(f, 'qa'), new Set([old.id, inert]), 'archiving leaves unrelated and absent IDs in the shared store');
    await chooseArchive(ui, archive, restoredCwd);
    await confirmRestore(ui);
    assert.equal(await ui.status(), 'Chat restored.');
    assert.equal(digest(fs.readFileSync(archive)), hash);
    assert.ok(await ui.present(pinnedRow(old.id)));
    await ui.click('#search-chats');
    await ui.evaluate(`${node('#sessions-inline-search')}.value = 'NORTH-SAVED-REPLY'; ${node('#sessions-inline-search')}.dispatchEvent(new Event('input', { bubbles: true }))`);
    await ui.click(`[data-search-session-id=${q(old.id)}][data-match-kind=message]`);
    await until(() => ui.evaluate(`document.activeElement.matches('#turns > li') && document.activeElement.textContent.includes('NORTH-SAVED-REPLY')`));
    assert.equal(await ui.evaluate(`${node('#chat-folder-name')}.title`), restoredCwd);

    const page = await ui.evaluate(`window.ompDesktop.listSessions({ profile: { mode: 'named', name: 'qa' } })`);
    const staleRow = page.sessions.find(session => padding.has(session.id));
    assert.equal((await ui.evaluate(`window.ompDesktop.setSessionPinned(${q({ handle: staleRow.handle, pinned: true, profile: 'another' })})`)).status, 'unavailable');
    const gone = padding.get(staleRow.id);
    fs.renameSync(gone, `${gone}.gone`);
    assert.equal((await ui.evaluate(`window.ompDesktop.setSessionPinned(${q({ handle: staleRow.handle, pinned: true })})`)).status, 'unavailable');
    assert.deepEqual(await cliPins(f, 'qa'), new Set([old.id, inert]));

    const pins = path.join(f.agent, 'session-pins.json');
    fs.writeFileSync(pins, 'corrupt pins must never be replaced');
    const restoredHandle = page.sessions.find(session => session.id === old.id).handle;
    const refused = await ui.evaluate(`window.ompDesktop.setSessionPinned(${q({ handle: restoredHandle, pinned: false })})`);
    assert.equal(refused.status, 'unavailable');
    assert.match(refused.message, /pins are unreadable, invalid, or unsafe/i);
    await refresh();
    assert.ok(await ui.present('#pinned-section[hidden]'));
    await ui.click(`${row(old.id)} + .row-actions`);
    assert.equal(await ui.evaluate(`${node(pinButton)}.disabled`), true);
    assert.match(await ui.evaluate(`${node('#pin-unavailable')}.textContent`), /session pins are unavailable/i);
    assert.equal(fs.readFileSync(pins, 'utf8'), 'corrupt pins must never be replaced');
  });
