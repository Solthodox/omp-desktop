const assert = require('node:assert/strict');
const { execFile, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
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
async function createLibraryFixture(t) {
  const f = await createResumeFixture(omp);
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
    await until(() => evaluate(enabled));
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
  await drive(['key', '--clearmodifiers', 'Return']);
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
