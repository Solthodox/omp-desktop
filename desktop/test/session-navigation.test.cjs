const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('./helpers/electron-window.cjs');
const { createResumeFixture } = require('./helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || !process.env.DISPLAY || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const title = 'Same title in two worktrees';
const northText = 'Original message in the North worktree';
const southText = 'Original message in the South worktree';
const q = JSON.stringify;
const row = id => `#sessions button[data-session-id=${q(id)}]`;
const group = cwd => `#sessions button[data-session-group=${q(cwd)}]`;
const node = selector => `document.querySelector(${q(selector)})`;
const input = (selector, value, event = 'input') =>
  `${node(selector)}.value=${q(value)}; ${node(selector)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}));`;

async function fixture(t) {
  const f = await createResumeFixture(omp);
  let window;
  t.after(async () => { try { await window?.close(); } finally { await f.close(); } });
  const north = await f.seedChat(f.project('north'), { text: northText, title });
  const south = await f.seedChat(f.project('south'), { text: southText, title });
  async function open() {
    const bin = path.join(f.env.HOME, '.local/bin');
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(omp, path.join(bin, 'omp'));
    window = await fixtureWindow({ ...f.env, OMP_PROFILE: 'qa', PATH: `${bin}:${f.env.PATH}` }, { cwd: north.cwd });
    const { evaluate, cdp } = window;
    const prop = (selector, property) => evaluate(`${node(selector)}.${property}`);
    const click = selector => prop(selector, 'click()');
    const text = selector => prop(selector, 'textContent');
    const enabled = selector => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`);
    const ready = selector => until(() => enabled(selector));
    const see = (selector, value) => until(async () => (await text(selector)).includes(value));
    async function expand(cwd) {
      await ready(group(cwd));
      if (await prop(group(cwd), "getAttribute('aria-expanded')") !== 'true') await click(group(cwd));
    }
    async function select(chat) {
      await expand(chat.cwd);
      await ready(row(chat.id));
      await click(row(chat.id));
      await ready('#resume-session');
      assert.equal(await text('#chat-project'), chat.cwd);
      assert.equal(await prop(row(chat.id), "getAttribute('aria-current')"), 'true');
    }
    async function resume(chat) {
      await ready('#resume-session');
      await click('#resume-session');
      await until(async () => await text('#connection-session') === chat.id && await enabled('#prompt-text'));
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
    await click('#disconnect-omp');
    await see('#connection-status', 'Disconnected');
    await ready('#refresh-sessions');
    await click('#refresh-sessions');
    await ready(group(north.cwd));
    return { ...window, writers: () => projectChildren(window.pid, f.root), prop, click, text, enabled, ready, see, expand, select, resume, send, key };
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
          if (exe.startsWith(electronDir + path.sep) || path.basename(exe) === 'git') continue;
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
  const calls = f.server.completionCalls, before = [north, south].map(chat => fs.readFileSync(chat.file));
  const ui = await f.open();
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 620, height: 740, deviceScaleFactor: 1, mobile: false });
  for (const [toggle, rail] of [['#toggle-workspace', '#workspace-rail'], ['#toggle-sessions', '#sessions-rail']]) {
    assert.equal(await ui.prop(toggle, 'checkVisibility()'), true);
    assert.equal(await ui.prop(rail, 'checkVisibility()'), false);
    await ui.key(toggle);
    assert.equal(await ui.prop(rail, 'checkVisibility()'), true);
    assert.equal(await ui.prop(toggle, "getAttribute('aria-expanded')"), 'true');
    if (toggle === '#toggle-workspace') {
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
  await ui.ready('#resume-session');
  assert.equal(await ui.text('#chat-title'), title);
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.match(await ui.text('#chat-state'), /read.only/i);
  assert.equal(await ui.evaluate('document.activeElement.id'), 'resume-session');
  assert.equal(await ui.prop('#sessions-rail', 'checkVisibility()'), false);
  assert.equal(await ui.enabled('#send-prompt'), false);
  await ui.key('#toggle-sessions');
  await ui.key('#refresh-sessions');
  await until(async () => await ui.prop(row(south.id), "getAttribute('aria-current')") === 'true' && await ui.enabled('#refresh-sessions'));
  assert.equal(await ui.text('#chat-project'), south.cwd, 'refresh revalidates a selection beyond the first page');
  assert.equal(await ui.text('#turns'), '');
  assert.equal(ui.writers().size, 0);
  assert.deepEqual(await f.lease(south.cwd, south.id), { held: [], unknown: [] });
  assert.deepEqual([north, south].map(chat => fs.readFileSync(chat.file)), before);

  // New inode, identical bytes and full ID. A fresh catalog row cannot silently
  // inherit the old selection, nor may a failed highlight fall back to the picker.
  fs.renameSync(south.file, `${south.file}.original`);
  fs.copyFileSync(`${south.file}.original`, south.file);
  await ui.key('#toggle-sessions');
  await ui.key('#resume-session');
  await ui.see('#chat-state', 'unavailable');
  assert.equal(await ui.enabled('#send-prompt'), false);
  assert.equal(ui.writers().size, 0);
  const selection = { profile: { mode: 'inherited' } };
  const fallback = await ui.evaluate(`window.ompDesktop.connect(${q({ ...selection, mode: 'text', newChat: false })})`);
  assert.equal(fallback.status, 'unavailable', 'failed revalidation may not implicitly start a writer in the launch cwd');
  await ui.key('#toggle-sessions');
  await ui.click('#refresh-sessions');
  await until(async () => await ui.enabled('#refresh-sessions') && !(await ui.enabled('#resume-session')));
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(await ui.evaluate(`!!${node('#connect-omp')}`), false);
  assert.equal(await ui.enabled('#send-prompt'), false);

  const oldPage = await ui.evaluate(`window.ompDesktop.listSessions(${q(selection)})`);
  assert.equal(oldPage.status, 'ready');
  assert.ok(oldPage.nextCursor);
  const handle = oldPage.sessions[0].handle;
  // Scope input races a real pending metadata refresh. Consume the new profile's
  // empty listing before testing stale opaque credentials against the host.
  await ui.click('#settings-summary');
  await ui.evaluate(`${node('#refresh-sessions')}.click(); ${input('#profile-mode', 'named', 'change')} ${input('#profile-name', 'other')}`);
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
  await ui.select(oldPage.sessions[0]);
  const replacement = path.join(f.env.HOME, '.local/bin/omp');
  fs.unlinkSync(replacement); // Only this fixture's detector symlink, never its target.
  fs.writeFileSync(replacement, '#!/bin/sh\nprintf "omp/20.1.0\\n"\n', { mode: 0o700 });
  await ui.click('#rescan');
  await ui.see('#version', '20.1.0'); await ui.ready('#rescan');
  assert.equal(await ui.text('#executable'), replacement);
  assert.equal(await ui.prop('#sessions', 'childElementCount'), 0);
  assert.equal(await ui.prop('#more-sessions', 'hidden'), true);
  assert.equal(await ui.prop('#resume-session', 'hidden'), true);
  assert.equal(await ui.enabled('#send-prompt'), false);
  assert.equal(ui.writers().size, 0);
});

test('switching actual writers protects drafts and settlement, then retries held chat without leaking the old timeline', options, async t => {
  const f = await fixture(t), { north, south } = f;
  const held = await f.cliWriter(south.cwd, south.file);
  await held.prompt('CLI holds the South writer');
  const ui = await f.open();
  await ui.expand(north.cwd); await ui.expand(south.cwd);
  // Enqueue both clicks in the very same task, before revalidation replies. Only
  // the admitted click may own the center; the later one is not an implicit resume.
  await ui.evaluate(`${node(row(north.id))}.click(); ${node(row(south.id))}.click()`);
  await ui.ready('#resume-session');
  assert.equal(await ui.text('#chat-project'), north.cwd);
  assert.equal(ui.writers().size, 0);
  await ui.resume(north);
  const originalPid = writerPid(ui, north);
  assert.equal(await ui.text('#chat-model'), 'localfixture/test-local');
  assert.ok((await ui.text('#turns')).includes(northText));
  const calls = f.server.completionCalls;
  const [owner] = await Promise.all([
    ui.evaluate('new Promise(resolve => window.ompDesktop.onTurn(update => resolve(update.generation)))'),
    ui.send('North slow reply: stop before switching'),
  ]);
  await until(() => f.server.completionCalls === calls + 1);
  await ui.ready('#stop-prompt');
  const blocked = await ui.evaluate(`window.ompDesktop.disconnect(${q(owner)}, true)`);
  assert.equal(blocked.status, 'unavailable');
  assert.match(blocked.message, /stop.*settle/i);
  await ui.click(row(south.id));
  assert.equal(await ui.text('#chat-project'), north.cwd);
  assert.equal(writerPid(ui, north), originalPid);
  assert.equal(await ui.prop('#discard-draft', 'open'), false);
  await ui.evaluate(`${node('#stop-prompt')}.click(); ${node(row(south.id))}.click()`);
  await ui.see('#turn-status', 'session settled');
  assert.equal(await ui.text('#chat-project'), north.cwd);
  await ui.ready('#prompt-text');

  const draft = 'Unsent draft for North only';
  await ui.evaluate(input('#prompt-text', draft));
  async function cancelSwitch() {
    await ui.ready(row(south.id)); await ui.click(row(south.id));
    await until(() => ui.prop('#discard-draft', 'open'));
    assert.equal(await ui.evaluate('document.activeElement.id'), 'cancel-switch');
    await ui.key('#cancel-switch');
    await until(async () => !(await ui.prop('#discard-draft', 'open')));
    assert.equal(await ui.text('#chat-project'), north.cwd);
    assert.equal(writerPid(ui, north), originalPid);
    assert.ok((await ui.text('#turns')).includes(northText));
  }
  await cancelSwitch(); // text alone
  assert.equal(await ui.prop('#prompt-text', 'value'), draft);
  await ui.evaluate(input('#prompt-text', ''));
  const corpus = path.join(f.root, 'pictures');
  execFileSync('python3', ['-B', path.resolve(__dirname, '../../scripts/make_file_fixture.py'), corpus]);
  const png = path.join(corpus, 'North project/nested/tile.png');
  const { root } = await ui.cdp.send('DOM.getDocument');
  const { nodeId } = await ui.cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector: '#png-picker' });
  await ui.cdp.send('DOM.setFileInputFiles', { nodeId, files: [png] });
  await until(() => ui.prop('#draft-images img', 'naturalWidth'));
  await cancelSwitch(); // PNG alone
  assert.equal(await ui.prop('#draft-images img', 'naturalWidth'), 2);
  await ui.evaluate(input('#prompt-text', draft));
  await ui.ready(row(south.id));
  await ui.click(row(south.id));
  await until(() => ui.prop('#discard-draft', 'open'));
  await ui.key('#discard-switch');
  await ui.ready('#resume-session');
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(ui.writers().size, 0, 'old OMP process has exited before Resume is offered');
  assert.deepEqual(await f.lease(north.cwd, north.id), { held: [], unknown: [] });
  assert.equal(await ui.text('#turns'), '');
  assert.equal(await ui.prop('#prompt-text', 'value'), '');
  assert.equal(await ui.prop('#draft-images', 'childElementCount'), 0);
  await ui.click('#resume-session');
  await ui.see('#connection-status', 'Retry after closing the other writer');
  assert.equal(ui.writers().size, 0);
  assert.equal(await ui.text('#turns'), '');
  assert.equal(await ui.enabled('#send-prompt'), false);
  assert.equal(await ui.text('#chat-project'), south.cwd);
  assert.equal(f.server.completionCalls, calls + 1);
  await held.close();
  await ui.resume(south);
  writerPid(ui, south);
  const stale = await ui.evaluate(`window.ompDesktop.prompt(${q(owner)}, 'Delayed North submission')`);
  assert.equal(stale.status, 'unavailable');
  assert.equal(f.server.completionCalls, calls + 1);
  const history = await ui.text('#turns');
  assert.ok(history.includes(southText) && !history.includes(northText) && !history.includes(draft));
  const mark = 'Sent once to resumed South';
  await ui.send(mark);
  await ui.see('#turn-status', 'session settled');
  await ui.ready('#prompt-text');
  assert.equal((await ui.text('#turns')).split(mark).length - 1, 1);
  await ui.ready('#new-chat');
  await ui.click('#new-chat');
  await until(async () => await ui.enabled('#prompt-text') && await ui.text('#connection-session') !== south.id);
  const fresh = await ui.text('#connection-session');
  assert.ok(fresh && fresh !== north.id);
  assert.equal(await ui.text('#connection-project'), north.cwd, 'New chat uses the launch folder, not the last highlighted cwd');
  assert.equal(await ui.text('#turns'), '');
  writerPid(ui, north);
  await ui.send('Materialize the separate desktop chat');
  await ui.see('#turn-status', 'session settled');
  await ui.ready(row(fresh));
  await ui.expand(north.cwd);
  assert.equal(await ui.evaluate(`document.querySelectorAll(${q(row(fresh))}).length`), 1);
  assert.equal(await ui.evaluate(`${node(row(fresh))}.closest('ul') === ${node(row(north.id))}.closest('ul')`), true);
  await ui.select(south);
  await ui.resume(south);
  const reopened = await ui.text('#turns');
  assert.equal(reopened.split(mark).length - 1, 1);
  assert.ok(!reopened.includes('Materialize the separate desktop chat') && !reopened.includes(northText));
  await ui.click('#disconnect-omp');
  await ui.see('#connection-status', 'Disconnected');
  assert.equal(ui.writers().size, 0);
  const oracle = JSON.stringify(await f.exportChat(south.file));
  assert.ok(oracle.includes(mark) && !oracle.includes(draft) && !oracle.includes(northText));
});
