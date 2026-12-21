const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { createResumeFixture, OFF_BRANCH } = require('../../test/helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const title = 'Same title in two worktrees';
const northText = 'seed north workspace';
const southText = 'seed south workspace';
const q = JSON.stringify;
const row = id => `#sessions button[data-session-id=${q(id)}]`;
const group = cwd => `#sessions button[data-session-group=${q(cwd)}]`;
const node = selector => `document.querySelector(${q(selector)})`;
const input = (selector, value, event = 'input') =>
  `${node(selector)}.value=${q(value)}; ${node(selector)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}));`;
const shellQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";

async function fixture(t) {
  const f = await createResumeFixture(omp);
  let display, window;
  t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  const north = await f.seedChat(f.project('north'), { text: northText, branched: true, title, expectedReply: 'NORTH-SAVED-REPLY' });
  const south = await f.seedChat(f.project('south'), { text: southText, title, expectedReply: 'SOUTH-SAVED-REPLY' });
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\nimages:\n  noAutoResize: true\n');
  async function open() {
    const bin = path.join(f.env.HOME, '.local/bin');
    fs.mkdirSync(bin, { recursive: true });
    // Record even a short-lived RPC writer that exits before the page paints. All
    // commands exec the installed OMP against the same disposable profile.
    const log = path.join(f.root, 'desktop-writers');
    fs.writeFileSync(path.join(bin, 'omp'), `#!/bin/sh
case " $* " in *" --mode rpc-ui "*) echo "$$" >> ${shellQuote(log)};; esac
exec ${shellQuote(omp)} "$@"
`, { mode: 0o700 });
    const writerStarts = () => fs.readFileSync(log, 'utf8').trim().split('\n');
    display = await privateDisplay(f.root, f.env);
    window = await fixtureWindow({ ...f.env, OMP_PROFILE: 'qa', PATH: `${bin}:${f.env.PATH}`, FIXTURE_OMP: omp, FIXTURE_WRITERS: log,
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: north.cwd });
    const { evaluate, cdp } = window;
    const prop = (selector, property) => evaluate(`${node(selector)}.${property}`);
    const click = selector => prop(selector, 'click()');
    const text = selector => prop(selector, 'textContent');
    const enabled = selector => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`);
    const ready = selector => until(() => enabled(selector));
    const turnSettled = () => evaluate('new Promise(resolve => window.ompDesktop.onTurn(update => {' +
      'if ((update.kind === "result" && update.settled) || update.kind === "settled") resolve(update); }))');
    const see = (selector, value) => until(async () => (await text(selector)).includes(value));
    async function expand(cwd) {
      await ready(group(cwd));
      if (await prop(group(cwd), "getAttribute('aria-expanded')") !== 'true') await click(group(cwd));
    }
    async function select(chat) {
      await expand(chat.cwd);
      await ready(row(chat.id));
      await click(row(chat.id));
      await ready('#prompt-text');
      assert.equal(await text('#chat-project'), chat.cwd);
      assert.equal(await prop(row(chat.id), "getAttribute('aria-current')"), 'true');
    }
    async function send(message) {
      await evaluate(input('#prompt-text', message));
      await ready('#send-prompt');
      await click('#send-prompt');
    }
    async function key(selector, key = 'Enter') {
      await prop(selector, 'focus()');
      assert.equal(await evaluate(`document.activeElement === ${node(selector)}`), true);
      const fields = { key, code: key, windowsVirtualKeyCode: { Enter: 13, ArrowRight: 39 }[key] };
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
      if (key === 'Enter') await cdp.send('Input.dispatchKeyEvent', { type: 'char', ...fields, text: '\r' });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
    }
    await ready('#prompt-text');
    assert.equal(await text('#connection-project'), north.cwd);
    assert.equal(await text('#chat-model'), 'localfixture/test-local');
    assert.equal(await evaluate(`!!${node('#connect-omp')}`), false);
    await evaluate('disconnectChat()');
    await until(() => projectChildren(window.pid, f.root).size === 0);
    await see('#connection-status', 'Disconnected');
    await ready('#refresh-sessions');
    await click('#refresh-sessions');
    await ready(group(north.cwd));
    const transcript = () => evaluate(`Array.from(document.querySelectorAll('#turns > li[data-role]'),
      li => [li.dataset.role, li.querySelector('.message-body').textContent])`);
    return { ...window, native: (title, label) => display.button(window.pid, title, label),
      writers: () => projectChildren(window.pid, f.root), writerStarts, transcript, prop, click, text, enabled, ready, see, expand, select, send, key, turnSettled };
  }
  return { ...f, north, south, open };
}

// Only inspect children of this test's Electron process. Browsing a session must not
// launch RPC, and a switch is not complete just because the previous UI says "closed".
function projectChildren(pid, fixtureRoot) {
  const base = `/proc/${pid}/task`, result = new Map();
  const electronDir = path.dirname(fs.readlinkSync(`/proc/${pid}/exe`));
  for (const tid of fs.readdirSync(base)) {
    try {
      const children = fs.readFileSync(`${base}/${tid}/children`, 'utf8').trim();
      for (const child of children ? children.split(/\s+/) : []) {
        try {
          // Chromium helpers inherit Electron's physical launch cwd too. Exclude
          // its own binaries rather than matching OMP's mutable Linux argv.
          const exe = fs.readlinkSync(`/proc/${child}/exe`);
          if (exe.startsWith(electronDir + path.sep) || path.basename(exe) === 'git' ||
              exe === '/usr/bin/bwrap') continue; // Chromium's sandbox helper is not an OMP writer.
          const cwd = fs.readlinkSync(`/proc/${child}/cwd`);
          if (cwd.startsWith(fixtureRoot + path.sep)) result.set(child, cwd);
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
  }
  return result;
}
function writerPid(ui, chat) {
  const children = ui.writers();
  assert.equal(children.size, 1, 'Electron owns exactly one OMP writer');
  const [[pid, cwd]] = children;
  assert.equal(cwd, chat.cwd);
  return pid;
}

function sessionTree(agent) {
  const dir = path.join(agent, 'sessions');
  return fs.readdirSync(dir, { recursive: true }).sort().map(name => {
    const file = path.join(dir, name), stat = fs.lstatSync(file);
    return [name, stat.ino, stat.mtimeMs, stat.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null];
  });
}

function cliTranscript(messages) {
  return messages.map(m => [m.role, typeof m.content === 'string' ? m.content : m.content.filter(b => b.type === 'text').map(b => b.text).join('')]);
}

// Enough metadata to put South alone on the next page. Only the two CLI-written
// journals are ever resumed; no need to make fifty provider calls to exercise paging.
function addArchive(f) {
  const dir = path.join(f.agent, 'sessions', 'archive');
  fs.mkdirSync(dir);
  const cwd = f.project('archive');
  for (let i = 0; i < 49; i++) {
    const id = randomUUID(), file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, cwd, id, title: `Archive ${i}` }) + '\n');
  }
  fs.utimesSync(f.south.file, new Date('2000-01-01'), new Date('2000-01-01'));
}

test('grouped keyboard navigation, unseen page and stale catalog results stay read-only', options, async t => {
  const f = await fixture(t), { north, south } = f;
  addArchive(f);
  const calls = f.server.completionCalls;
  const ui = await f.open();
  const before = sessionTree(f.agent), writers = ui.writerStarts();
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 620, height: 740, deviceScaleFactor: 1, mobile: false });
  for (const [toggle, rail] of [['#toggle-workspace', '#workspace-rail'], ['#toggle-sessions', '#sessions-rail']]) {
    assert.equal(await ui.prop(toggle, 'checkVisibility()'), true);
    assert.equal(await ui.prop(rail, 'checkVisibility()'), false);
    await ui.key(toggle);
    assert.equal(await ui.prop(rail, 'checkVisibility()'), true);
    assert.equal(await ui.prop(toggle, "getAttribute('aria-expanded')"), 'true');
    if (toggle === '#toggle-workspace') {
      await ui.ready('[data-workspace-tool="git"]');
      await ui.click('[data-workspace-tool="git"]');
      await ui.ready('#workspace-new-tab');
      await ui.click('#workspace-new-tab');
      await until(() => ui.evaluate(`${node('#workspace-chooser')}.checkVisibility()`));
      await ui.ready('[data-workspace-tool="files"]');
      await ui.click('[data-workspace-tool="files"]');
      await ui.key('#tab-files', 'ArrowLeft');
      assert.equal(await ui.evaluate('document.activeElement.id'), 'tab-git');
      await ui.key('#tab-git', 'ArrowRight');
      assert.equal(await ui.evaluate('document.activeElement.id'), 'tab-files');
      assert.equal(await ui.prop('#files-panel', 'checkVisibility()'), true);
      await ui.key(toggle);
      assert.equal(await ui.prop(rail, 'checkVisibility()'), false);
    }
  }
  assert.equal(await ui.evaluate(`!!${node(group(south.cwd))}`), false);
  await ui.key('#more-sessions');
  await ui.ready(group(south.cwd));
  for (const chat of [north, south]) {
    const selector = group(chat.cwd);
    const visible = await ui.prop(selector, 'innerText');
    assert.ok(visible.includes(path.basename(chat.cwd)) && visible.includes(path.basename(path.dirname(chat.cwd))));
    assert.ok(!visible.includes(f.root), 'the shared absolute prefix is not repeated on each row');
    assert.equal(await ui.prop(selector, 'title'), chat.cwd);
    assert.equal(await ui.prop(selector, "getAttribute('aria-label')"), chat.cwd);
    if (await ui.prop(selector, "getAttribute('aria-expanded')") !== 'true') await ui.key(selector);
    assert.equal(await ui.prop(row(chat.id), 'checkVisibility()'), true);
    assert.equal(await ui.prop(row(chat.id), 'innerText'), title);
    for (const prop of ['title', "getAttribute('aria-label')"]) {
      const identity = await ui.prop(row(chat.id), prop);
      assert.ok(identity.includes(chat.id) && identity.includes(chat.cwd));
    }
  }
  await ui.key(row(south.id));
  await ui.ready('#prompt-text');
  assert.equal(await ui.text('#chat-title'), title);
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.match(await ui.text('#chat-state'), /read.only/i);
  assert.equal(await ui.evaluate('document.activeElement.id'), 'prompt-text');
  assert.equal(await ui.evaluate(`!!${node('#resume-session')}`), false);
  assert.equal(await ui.prop('#sessions-rail', 'checkVisibility()'), false);
  assert.equal(await ui.enabled('#send-prompt'), false);
  await ui.key('#toggle-sessions');
  await ui.key('#refresh-sessions');
  await until(async () => await ui.prop(row(south.id), "getAttribute('aria-current')") === 'true' && await ui.enabled('#refresh-sessions'));
  assert.equal(await ui.text('#chat-project'), south.cwd, 'refresh revalidates a selection beyond the first page');
  assert.deepEqual(await ui.transcript(), [['user', southText], ['assistant', 'SOUTH-SAVED-REPLY']]);
  assert.equal(ui.writers().size, 0);
  assert.deepEqual(await f.lease(south.cwd, south.id), { held: [], unknown: [] });
  assert.deepEqual(sessionTree(f.agent), before);
  assert.deepEqual(ui.writerStarts(), writers);

  // New inode, identical bytes and full ID. A fresh catalog row cannot silently
  // inherit the old selection, nor may a failed highlight fall back to the picker.
  fs.renameSync(south.file, `${south.file}.original`);
  fs.copyFileSync(`${south.file}.original`, south.file);
  await ui.key('#toggle-sessions');
  const staleDraft = 'Must never reach a replacement inode';
  await ui.send(staleDraft);
  await ui.see('#chat-state', 'unavailable');
  assert.equal(await ui.prop('#prompt-text', 'value'), staleDraft);
  assert.deepEqual(ui.writerStarts(), writers);
  assert.equal(f.server.completionCalls, calls);
  assert.equal(await ui.enabled('#send-prompt'), false);
  assert.equal(ui.writers().size, 0);
  const selection = { profile: { mode: 'inherited' } };
  const fallback = await ui.evaluate(`window.ompDesktop.connect(${q({ ...selection, mode: 'text', newChat: false })})`);
  assert.equal(fallback.status, 'unavailable', 'failed revalidation may not implicitly start a writer in the launch cwd');
  await ui.key('#toggle-sessions');
  await ui.click('#refresh-sessions');
  await until(async () => await ui.enabled('#refresh-sessions') && !(await ui.enabled('#prompt-text')));
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(await ui.evaluate(`!!${node('#connect-omp')}`), false);
  assert.equal(await ui.enabled('#send-prompt'), false);
  // Park the stale draft by navigating to another verified chat. This case
  // tests catalog invalidation, not the separate profile-discard dialog.
  await ui.select(north);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');

  const oldPage = await ui.evaluate(`window.ompDesktop.listSessions(${q(selection)})`);
  assert.equal(oldPage.status, 'ready');
  assert.ok(oldPage.nextCursor);
  const handle = oldPage.sessions[0].handle;
  // Scope input races a real pending metadata refresh. Consume the new profile's
  // empty listing before testing stale opaque credentials against the host.
  await ui.evaluate('openSettings("workspace")');
  await ui.evaluate(`${node('#refresh-sessions')}.click(); ${input('#profile-mode', 'named', 'change')}`);
  await until(() => ui.evaluate('!busy'));
  await until(async () => await ui.enabled('#profile-name') && await ui.prop('#profile-mode', 'value') === 'named');
  await ui.evaluate(input('#profile-name', 'other'));
  await ui.ready('#refresh-sessions');
  await ui.click('#refresh-sessions');
  await until(async () => /no saved sessions|no sessions/i.test(await ui.text('#session-list-status')));
  assert.equal(await ui.prop('#sessions', 'childElementCount'), 0);
  assert.equal(await ui.prop('#more-sessions', 'hidden'), true);
  assert.notEqual(await ui.text('#chat-project'), south.cwd);
  const expired = await ui.evaluate(`window.ompDesktop.listSessions(${q({ ...selection, profile: { mode: 'named', name: 'other' }, cursor: oldPage.nextCursor })})`);
  assert.equal(expired.status, 'unavailable');
  assert.equal((await ui.evaluate(`window.ompDesktop.selectSession(${q({ handle })})`)).status, 'unavailable');
  assert.equal((await ui.evaluate(`window.ompDesktop.resumeSession(${q({ handle, mode: 'text' })})`)).status, 'unavailable');
  assert.equal(ui.writers().size, 0);
  assert.equal(f.server.completionCalls, calls);

  await ui.evaluate(input('#profile-mode', 'inherited', 'change'));
  await ui.ready('#refresh-sessions');
  await ui.click('#refresh-sessions');
  await ui.select(south);
  const replacement = path.join(f.env.HOME, '.local/bin/omp');
  fs.unlinkSync(replacement); // Only this fixture's recording launcher.
  fs.writeFileSync(replacement, '#!/bin/sh\nprintf "omp/20.1.0\\n"\n', { mode: 0o700 });
  await ui.click('#rescan');
  await ui.see('#version', '20.1.0'); await ui.ready('#rescan');
  assert.equal(await ui.text('#executable'), replacement);
  assert.equal(await ui.prop('#sessions', 'childElementCount'), 0);
  assert.equal(await ui.prop('#more-sessions', 'hidden'), true);
  assert.equal(await ui.enabled('#send-prompt'), false);
  assert.equal(ui.writers().size, 0);
  assert.deepEqual(ui.writerStarts(), writers);
});

test('saved history is passive; first Send acquires the original journal exactly once or retains the draft on refusal', options, async t => {
  const f = await fixture(t), { north, south } = f;
  const held = await f.cliWriter(south.cwd, south.file);
  await held.prompt('CLI holds the South writer');
  const heldHistory = cliTranscript((await held.command('get_messages_page')).messages);
  const ui = await f.open();
  const bootWriters = ui.writerStarts(), before = sessionTree(f.agent);
  await ui.expand(north.cwd); await ui.expand(south.cwd);
  // Enqueue both clicks in the very same task, before revalidation replies. Only
  // the admitted click may own the center; the later one is not an implicit resume.
  await ui.evaluate(`${node(row(north.id))}.click(); ${node(row(south.id))}.click()`);
  await ui.ready('#prompt-text');
  assert.equal(await ui.text('#chat-project'), north.cwd);
  assert.equal(ui.writers().size, 0);
  assert.deepEqual(await ui.transcript(), [
    ['user', 'CLI branch anchor'], ['assistant', 'Hello from OMP.'],
    ['user', northText], ['assistant', 'NORTH-SAVED-REPLY'],
  ]);
  assert.ok(!(await ui.text('#turns')).includes(OFF_BRANCH));
  assert.deepEqual(sessionTree(f.agent), before);
  assert.deepEqual(ui.writerStarts(), bootWriters);
  assert.deepEqual(await f.lease(north.cwd, north.id), { held: [], unknown: [] });
  const calls = f.server.completionCalls;
  const [owner] = await Promise.all([
    ui.evaluate('new Promise(resolve => window.ompDesktop.onTurn(update => resolve(update.generation)))'),
    ui.send('North slow reply: stop before switching'),
  ]);
  await until(() => f.server.completionCalls === calls + 1);
  await ui.ready('#stop-prompt');
  const originalPid = writerPid(ui, north);
  assert.equal(await ui.text('#connection-session'), north.id);
  assert.equal(await ui.text('#chat-model'), 'localfixture/test-local');
  const blocked = await ui.evaluate(`window.ompDesktop.disconnect(${q(owner)}, true)`);
  assert.equal(blocked.status, 'unavailable');
  assert.deepEqual(await f.lease(north.cwd, north.id), { held: [north.id], unknown: [] });
  assert.equal(await ui.text('#chat-project'), north.cwd);
  assert.equal(writerPid(ui, north), originalPid);
  assert.equal(f.server.completionCalls, calls + 1);
  const stoppedTurn = ui.turnSettled();
  // Retained busy-chat switching has its own real-window test. Here settle
  // before navigating so the local switch must release the original writer.
  await ui.click('#stop-prompt');
  await stoppedTurn;
  await ui.ready('#prompt-text');
  assert.equal(await ui.text('#chat-project'), north.cwd);

  const draft = 'Unsent draft for North only';
  const southDraft = 'Independent draft in South';
  await ui.evaluate(input('#prompt-text', draft));
  await ui.select(south);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  await ui.evaluate(input('#prompt-text', southDraft));
  await ui.select(north);
  assert.equal(await ui.prop('#prompt-text', 'value'), draft);
  const corpus = path.join(f.root, 'pictures');
  execFileSync('python3', ['-B', path.resolve(__dirname, '../../../scripts/make_file_fixture.py'), corpus]);
  const png = path.join(corpus, 'North project/nested/tile.png');
  const { root } = await ui.cdp.send('DOM.getDocument');
  const { nodeId } = await ui.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#png-picker' });
  await ui.cdp.send('DOM.setFileInputFiles', { nodeId, files: [png] });
  await until(() => ui.prop('#draft-images img', 'naturalWidth'));
  const starts = ui.writerStarts(), heldFile = fs.readFileSync(south.file);
  await ui.select(south);
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(ui.writers().size, 0, 'the previous writer exited before the South composer became available');
  assert.deepEqual(ui.writerStarts(), starts);
  assert.deepEqual(await f.lease(north.cwd, north.id), { held: [], unknown: [] });
  assert.deepEqual(await ui.transcript(), heldHistory);
  assert.deepEqual(await f.lease(south.cwd, south.id), { held: [south.id], unknown: [] });
  assert.equal(await ui.prop('#prompt-text', 'value'), southDraft);
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  const mark = 'desktop round trip';
  await ui.cdp.send('DOM.setFileInputFiles', { nodeId, files: [png] });
  await until(() => ui.prop('#draft-images img', 'naturalWidth'));
  await ui.send(mark);
  await ui.see('#connection-status', 'Retry after closing the other writer');
  assert.equal(ui.writers().size, 0);
  assert.deepEqual(await ui.transcript(), heldHistory);
  assert.deepEqual(fs.readFileSync(south.file), heldFile);
  assert.deepEqual(ui.writerStarts(), starts);
  assert.equal(await ui.prop('#prompt-text', 'value'), mark);
  assert.equal(await ui.prop('#draft-images img', 'naturalWidth'), 2);
  await ui.ready('#send-prompt');
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(f.server.completionCalls, calls + 1);
  await held.close();
  // Two rapid activations and an old row click while the real CLI is opening:
  // exactly one admission, to South. Use the preserved draft, not a new input.
  const roundTrip = ui.turnSettled();
  await ui.evaluate(`${node('#send-prompt')}.click(); ${node('#send-prompt')}.click(); ${node(row(north.id))}.click()`);
  await roundTrip;
  await ui.ready('#prompt-text');
  assert.equal(await ui.text('#connection-session'), south.id);
  writerPid(ui, south);
  assert.equal(ui.writerStarts().length, starts.length + 1);
  const stale = await ui.evaluate(`window.ompDesktop.prompt(${q(owner)}, 'Delayed North submission')`);
  assert.equal(stale.status, 'unavailable');
  assert.equal(f.server.completionCalls, calls + 2);
  const history = await ui.text('#turns');
  assert.ok(history.includes(southText) && !history.includes(northText) && !history.includes(draft));
  assert.equal((await ui.text('#turns')).split(mark).length - 1, 1);
  assert.deepEqual(await ui.transcript(), [...heldHistory, ['user', mark], ['assistant', 'DESKTOP-ROUND-TRIP-REPLY']]);
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  await ui.ready('#new-chat');
  await ui.click('#new-chat');
  await ui.click('#new-chat-here');
  await until(async () => await ui.enabled('#prompt-text') && await ui.text('#connection-session') !== south.id);
  const fresh = await ui.text('#connection-session');
  assert.ok(fresh && fresh !== north.id);
  assert.equal(await ui.text('#connection-project'), north.cwd, 'New chat uses the launch folder, not the last highlighted cwd');
  assert.equal(await ui.text('#turns'), '');
  writerPid(ui, north);
  const materialized = ui.turnSettled();
  await ui.send('Materialize the separate desktop chat');
  await materialized;
  await ui.ready('#prompt-text');
  await ui.ready(row(fresh));
  await ui.expand(north.cwd);
  assert.equal(await ui.evaluate(`document.querySelectorAll(${q(row(fresh))}).length`), 1);
  assert.equal(await ui.evaluate(`${node(row(fresh))}.closest('ul') === ${node(row(north.id))}.closest('ul')`), true);
  await ui.select(south);
  const reopened = await ui.text('#turns');
  assert.equal(reopened.split(mark).length - 1, 1);
  assert.ok(!reopened.includes('Materialize the separate desktop chat') && !reopened.includes(northText));
  await until(() => ui.prop('#turns li[data-role="user"] img', 'naturalWidth'));
  assert.equal(await ui.prop('#turns li[data-role="user"] img', 'naturalWidth'), 2);
  assert.equal(ui.writers().size, 0);
  const oracle = await f.cliWriter(south.cwd, south.file);
  const state = await oracle.command('get_state');
  assert.deepEqual([state.sessionId, state.sessionFile], [south.id, south.file]);
  const { messages } = await oracle.command('get_messages_page');
  assert.deepEqual(cliTranscript(messages), [...heldHistory, ['user', mark], ['assistant', 'DESKTOP-ROUND-TRIP-REPLY']]);
  assert.deepEqual(messages.at(-2).content.filter(b => b.type === 'image').map(b => b.data), [fs.readFileSync(png, 'base64')]);
});

test('added workspaces auto-load their older chats instead of claiming the folder is empty', options, async t => {
  const f = await fixture(t), ui = await f.open();
  addArchive(f);
  const empty = f.project('empty');
  await ui.evaluate(`localStorage.setItem('omp-desktop:custom-workspaces', ${q(q([f.south.cwd, empty]))})`);
  assert.equal(await ui.enabled('#refresh-sessions'), true);
  await ui.click('#refresh-sessions');
  await ui.ready(group(f.south.cwd));
  await ui.expand(f.south.cwd);
  await ui.ready(row(f.south.id));
  assert.equal(await ui.text(row(f.south.id)), title);
  assert.equal(await ui.text('#session-list-status'), '51 saved chats.');
  await ui.ready(group(empty));
  assert.match(await ui.evaluate(`document.querySelector(${q(group(empty))}).closest('li').querySelector('.pinned-note').textContent`),
    /No saved chats yet/i);
});

test('an intervening CLI turn on the original journal is not lost when a preview draft is sent', options, async t => {
  const f = await fixture(t), { south } = f, ui = await f.open();
  const starts = ui.writerStarts(), before = sessionTree(f.agent);
  await ui.select(south);
  const mark = 'desktop round trip';
  await ui.evaluate(input('#prompt-text', mark));
  await ui.ready('#send-prompt');
  assert.deepEqual(ui.writerStarts(), starts);
  assert.deepEqual(sessionTree(f.agent), before);
  assert.deepEqual(await f.lease(south.cwd, south.id), { held: [], unknown: [] });

  // The real CLI can still append while the composer contains a pending draft.
  // Its reply was not in the passive snapshot; the newly acquired writer's
  // active history, not that snapshot, must precede the first desktop reply.
  const cli = await f.cliWriter(south.cwd, south.file);
  await cli.prompt('Added from CLI while the desktop composer was open');
  const current = cliTranscript((await cli.command('get_messages_page')).messages);
  await cli.close();
  const calls = f.server.completionCalls;
  assert.equal(await ui.prop('#prompt-text', 'value'), mark);
  const roundTrip = ui.turnSettled();
  await ui.click('#send-prompt');
  await roundTrip;
  assert.equal(await ui.text('#connection-session'), south.id);
  assert.equal(ui.writerStarts().length, starts.length + 1);
  assert.equal(f.server.completionCalls, calls + 1);
  assert.deepEqual(await ui.transcript(), [...current, ['user', mark], ['assistant', 'DESKTOP-ROUND-TRIP-REPLY']]);
});

test('sidebar activity handles busy-before-row, pinned/unpinned, multi-busy, busy-to-unread, collapse/reopen, and reset', options, async t => {
  const f = await fixture(t), ui = await f.open();
  const result = await ui.evaluate(`(() => {
    const cwdA = '/tmp/nav-act-a', cwdB = '/tmp/nav-act-b';
    sessionNavigator.reset();
    // 1. Busy state arrives before rows exist
    sessionNavigator.setActivityState({ busyIds: ['a1', 'a2'], unreadIds: ['a1', 'b1'] });
    sessionNavigator.addRow({ handle: 'h-a1', id: 'a1', cwd: cwdA, title: 'A1 pinned', pinned: true }, '');
    sessionNavigator.addRow({ handle: 'h-a2', id: 'a2', cwd: cwdA, title: 'A2 normal', pinned: false }, '');
    sessionNavigator.addRow({ handle: 'h-b1', id: 'b1', cwd: cwdB, title: 'B1 unread', pinned: false }, '');
    const toggleA = document.querySelector('#sessions button[data-session-group="' + cwdA + '"]');
    const toggleB = document.querySelector('#sessions button[data-session-group="' + cwdB + '"]');
    const btnA1 = document.querySelector('#pinned-sessions button[data-session-id="a1"]');
    const btnB1 = document.querySelector('#sessions button[data-session-id="b1"]');
    const collapsedBusyA = toggleA.dataset.busy;
    const busyBeatsUnreadA1 = btnA1.dataset.busy === 'true' && btnA1.dataset.unread === 'false';
    const unreadB1 = btnB1.dataset.unread === 'true' && toggleB.dataset.busy === 'false';
    // Expand group A: group busy indicator hides while expanded
    toggleA.click();
    const expandedBusyA = toggleA.dataset.busy;
    // Collapse group A again: still busy
    toggleA.click();
    const recollapsedBusyA = toggleA.dataset.busy;
    // Drop a1 from busy (a2 still busy): group A stays busy; a1 becomes unread
    sessionNavigator.setActivityState({ busyIds: ['a2'], unreadIds: ['a1'] });
    const partialBusyA = toggleA.dataset.busy;
    const a1NowUnread = btnA1.dataset.busy === 'false' && btnA1.dataset.unread === 'true';
    // Drop a2 from busy: group A clears busy
    sessionNavigator.setActivityState({ busyIds: [], unreadIds: ['a1'] });
    const clearedBusyA = toggleA.dataset.busy;
    // Clear/reset removes all rows and busy group state
    sessionNavigator.clearRows();
    const afterClear = document.querySelectorAll('#sessions button[data-session-group]').length;
    return { collapsedBusyA, busyBeatsUnreadA1, unreadB1, expandedBusyA, recollapsedBusyA, partialBusyA, a1NowUnread, clearedBusyA, afterClear };
  })()`);
  assert.deepEqual(result, {
    collapsedBusyA: 'true',
    busyBeatsUnreadA1: true,
    unreadB1: true,
    expandedBusyA: 'false',
    recollapsedBusyA: 'true',
    partialBusyA: 'true',
    a1NowUnread: true,
    clearedBusyA: 'false',
    afterClear: 0,
  });
});
