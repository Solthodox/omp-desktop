const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('./helpers/electron-window.cjs');
const { privateDisplay } = require('./helpers/private-display.cjs');
const { createResumeFixture } = require('./helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 120000 };
const q = JSON.stringify;
const node = selector => `document.querySelector(${q(selector)})`;
const row = id => `#sessions [data-session-id=${q(id)}]`;
const file = name => `#git-files [data-path=${q(name)}]`;

// Keep project selection, catalog navigation, and the real writer lifecycle independent
// of the panel under test. Files can exercise the same switches with another corpus.
async function panelFixture(t) {
  const f = await createResumeFixture(omp);
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  const bin = path.join(f.env.HOME, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(omp, path.join(bin, 'omp'));
  async function open(project) {
    display = await privateDisplay(f.root, f.env);
    window = await fixtureWindow({ ...f.env, PATH: `${bin}:${f.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, display);
    const { evaluate } = window;
    const text = selector => evaluate(`${node(selector)}.textContent`);
    const see = (selector, value) => until(async () => (await text(selector)).includes(value));
    const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
    const click = async selector => { await ready(selector); await evaluate(`${node(selector)}.click()`); };
    const set = (selector, value, event) => evaluate(`${node(selector)}.value=${q(value)}; ${node(selector)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}))`);
    const bridge = (method, request) => evaluate(`window.ompDesktop[${q(method)}](${q(request)})`);
    async function select(chat) {
      const group = `#sessions [data-session-group=${q(chat.cwd)}]`;
      await ready(group);
      if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) await click(group);
      await click(row(chat.id));
      await until(async () => await text('#chat-project') === chat.cwd && await evaluate(`${node(row(chat.id))}.getAttribute('aria-current') === 'true'`));
    }
    async function resume(chat) {
      await click('#resume-session');
      await ready('#prompt-text');
      assert.equal(await text('#connection-session'), chat.id);
      assert.ok((await text('#turns')).includes(chat.marker));
    }
    await see('#status', 'OMP is available');
    await click('#settings-summary');
    await set('#project-path', project, 'input'); await set('#profile-mode', 'named', 'change'); await set('#profile-name', 'qa', 'input');
    return { evaluate, text, see, ready, click, set, select, resume, bridge,
      native: (title, label, press) => display.button(window.pid, title, label, press) };
  }
  async function seed(cwd, marker) { return { ...await f.seedChat(cwd, { text: marker }), marker }; }
  return { ...f, bin, open, seed };
}

// Block a real Git subprocess, not the data it returns. Once the old request
// completes we can assert the final state without sleeping to guess IPC timing.
function gitGate(f) {
  const dir = path.join(f.root, 'diff gate');
  fs.mkdirSync(dir);
  const armed = path.join(dir, 'armed'), entered = path.join(dir, 'entered');
  f.env.PANEL_DIFF_GATE = dir;
  fs.writeFileSync(path.join(f.bin, 'git'), `#!/bin/sh
for last do :; done
if [ "$last" = 'split hunks.txt' ] && [ -f "$PANEL_DIFF_GATE/armed" ]; then
  : > "$PANEL_DIFF_GATE/entered"
  while [ -f "$PANEL_DIFF_GATE/armed" ]; do sleep 0.025; done
fi
exec /usr/bin/git "$@"
`, { mode: 0o700 });
  return { arm: () => fs.writeFileSync(armed, ''), entered: () => until(() => fs.existsSync(entered)),
    release: () => fs.rmSync(armed, { force: true }) };
}

function assertRejected(result) {
  assert.ok(['unavailable', 'error'].includes(result.status), `unexpected panel result: ${result.status}`);
  for (const key of ['root', 'files', 'staged', 'unstaged']) assert.ok(!(key in result), `rejected request disclosed ${key}`);
}

test('Git follows the selected journal and writer, never the picker or a previous worktree', options, async t => {
  const f = await panelFixture(t);
  const corpus = path.join(f.root, 'worktrees');
  execFileSync('python3', ['-B', path.resolve(__dirname, '../../scripts/make_git_fixture.py'), corpus], { env: f.env });
  const primary = path.join(corpus, 'Primary project'), nested = path.join(primary, 'empty nested cwd');
  const linked = path.join(corpus, 'Linked project'), plain = path.join(corpus, 'Plain project');
  fs.mkdirSync(nested);
  const magic = ':(glob)*.panel', decoy = 'other.panel';
  fs.writeFileSync(path.join(primary, magic), 'literal staged\n'); fs.writeFileSync(path.join(primary, decoy), 'decoy staged\n');
  execFileSync('git', ['--literal-pathspecs', 'add', '--', magic, decoy], { cwd: primary, env: f.env });
  fs.appendFileSync(path.join(primary, magic), 'literal working\n'); fs.appendFileSync(path.join(primary, decoy), 'decoy working\n');
  const a = await f.seed(nested, 'History from nested Primary'), b = await f.seed(linked, 'History from Linked'), c = await f.seed(plain, 'History from Plain');
  const gate = gitGate(f), ui = await f.open(linked);
  const inspect = request => ui.bridge('inspectGit', request);
  const paths = () => ui.evaluate(`Array.from(document.querySelectorAll('#git-files [data-path]'), b => b.dataset.path).sort()`);
  const expectRoot = async (root, names) => {
    await ui.see('#git-root', root); await ui.ready(file(names[0]));
    assert.deepEqual(await paths(), names.toSorted());
    assert.equal(await ui.evaluate(`${node('#git-root')}.hidden`), false);
  };
  const diff = async (name, marker) => {
    await ui.click(file(name)); await ui.see('#git-staged', marker);
    assert.equal(await ui.text('#git-file'), name);
    return ui.text('#git-unstaged');
  };
  const emptyPanes = async () => {
    assert.equal(await ui.evaluate(`${node('#git-preview')}.hidden`), true);
    for (const id of ['#git-staged', '#git-unstaged']) assert.equal(await ui.text(id), '');
  };
  const primaryNames = ['split hunks.txt', 'new-name.txt', 'removed.txt', 'untracked.txt', magic, decoy];
  await ui.click('#refresh-git');
  await expectRoot(linked, ['linked-only.txt']); await ui.see('#git-heading', 'project');
  await ui.click('#connect-omp'); await ui.see('#connection-status', 'Connected to the installed OMP');
  assert.equal((await inspect({ cwd: linked })).root, linked, 'startup-only inspection is still project-scoped');
  await ui.click('#disconnect-omp'); await ui.see('#connection-status', 'Disconnected');

  // The settings' no-tools Connect action isn't the New chat button. It still
  // needs a chat scope and must be able to inspect the materialized first turn.
  await ui.set('#chat-mode', 'text', 'change'); await ui.click('#connect-omp'); await ui.ready('#prompt-text');
  await ui.see('#git-heading', 'chat'); assertRejected(await inspect({ cwd: primary }));
  assertRejected(await inspect({ cwd: linked })); // Even the actual picker path needs a handle.
  await ui.set('#prompt-text', 'Materialize the direct text connection', 'input'); await ui.click('#send-prompt');
  assertRejected(await inspect({ cwd: linked }));
  await ui.see('#turn-status', 'session settled'); await ui.click('#refresh-git');
  await expectRoot(linked, ['linked-only.txt']);
  assertRejected(await inspect({ cwd: linked }));
  await ui.click('#disconnect-omp'); await ui.see('#connection-status', 'Disconnected');

  const scope = { cwd: linked, profile: f.profile };
  const catalog = await ui.bridge('listSessions', scope);
  assert.equal(catalog.status, 'ready', catalog.message);
  const handles = new Map(catalog.sessions.map(item => [item.id, item.handle]));
  for (const chat of [a, b, c]) assert.ok(handles.get(chat.id));
  await ui.click('#refresh-sessions'); await ui.select(a);
  await expectRoot(primary, primaryNames); await ui.see('#git-heading', 'chat');
  assert.match(await ui.text(file('new-name.txt')), /old-name\.txt → new-name\.txt/);
  assert.deepEqual([(await inspect({ handle: handles.get(a.id) })).cwd, await ui.text('#chat-project')], [nested, nested]);
  for (const request of [{ cwd: linked }, { cwd: linked, handle: handles.get(a.id) }, { handle: handles.get(b.id) }]) {
    assertRejected(await inspect(request));
  }

  // Canceling a native warning while attempting to resume A must not silently
  // grant access to the picker's Linked project, even while the dialog is open.
  await ui.set('#chat-mode', 'tools', 'change'); await ui.click('#resume-session');
  await ui.native('Chat with configured tools', 'Cancel', false);
  assertRejected(await inspect({ cwd: linked }));
  await ui.native('Chat with configured tools', 'Cancel'); await ui.ready('#resume-session');
  assertRejected(await inspect({ cwd: linked }));
  await ui.set('#chat-mode', 'text', 'change'); await ui.resume(a);
  assertRejected(await inspect({ cwd: linked }));
  await ui.click('#refresh-git'); await expectRoot(primary, primaryNames);
  assert.match(await diff('split hunks.txt', '+index: selected'), /^\+working: pending$/m);
  assert.doesNotMatch(await ui.text('#git-staged'), /working: pending/);
  assert.doesNotMatch(await ui.text('#git-unstaged'), /index: selected/);
  await diff('new-name.txt', 'rename from old-name.txt'); await ui.see('#git-staged', 'rename to new-name.txt');
  assert.match(await diff(magic, '+literal staged'), /^\+literal working$/m);
  for (const id of ['#git-staged', '#git-unstaged']) assert.doesNotMatch(await ui.text(id), /decoy|other\.panel/);

  // Observe the promise of the same handler the split-hunks button runs. Hold its
  // Git command until B has painted its own diff, then await the entire old repaint.
  gate.arm();
  const pending = ui.evaluate(`loadGit('split hunks.txt')`);
  try {
    await gate.entered(); await ui.select(b); await expectRoot(linked, ['linked-only.txt']); await emptyPanes();
    await diff('linked-only.txt', '+only staged on side');
  } finally { gate.release(); await pending; }
  assert.equal(await ui.text('#git-file'), 'linked-only.txt');
  assert.match(await ui.text('#git-staged'), /^\+only staged on side$/m);
  assert.equal(await ui.evaluate(`${node('#git-preview')}.hidden`), false);
  assert.deepEqual(await paths(), ['linked-only.txt']);
  assertRejected(await inspect({ handle: handles.get(a.id) }));
  await ui.resume(b); await ui.click('#refresh-git'); await expectRoot(linked, ['linked-only.txt']);
  assertRejected(await inspect({ cwd: linked }));
  await ui.select(c); await ui.see('#git-status', 'not a Git repository');
  await emptyPanes(); assert.deepEqual(await paths(), []);
  await ui.resume(c); await ui.click('#refresh-git'); await ui.see('#git-status', 'not a Git repository');
  assertRejected(await inspect({ cwd: linked }));

  // A fresh writer is a chat context immediately, not a project-only loophole.
  // A real settled write publishes its verified identity and panel capability.
  await ui.click('#new-chat'); await ui.ready('#prompt-text');
  const fresh = await ui.text('#connection-session');
  assert.ok(fresh && !handles.has(fresh)); assert.equal(await ui.text('#connection-project'), linked);
  assertRejected(await inspect({ cwd: linked }));
  assert.equal(await ui.evaluate(`${node('#refresh-git')}.disabled`), true, 'unmaterialized chat has no authorized Git scope');
  await emptyPanes(); assert.deepEqual(await paths(), []);
  const [{ handle: writerHandle, generation }] = await Promise.all([
    ui.evaluate(`new Promise((resolve, reject) => { const timer = setTimeout(() => reject(Error('no identity event')), 15000);
      window.ompDesktop.onTurn(e => { if (e.kind === 'identity' && e.sessionId === ${q(fresh)}) { clearTimeout(timer); resolve({handle:e.panelHandle, generation:e.generation}); } }); })`),
    (async () => {
      await ui.set('#prompt-text', 'Materialize the panel chat', 'input'); await ui.click('#send-prompt');
      assertRejected(await inspect({ cwd: linked }));
    })(),
  ]);
  assert.ok(writerHandle);
  await ui.see('#sessions', fresh); await ui.ready('#refresh-sessions');
  assert.equal((await inspect({ handle: writerHandle })).root, linked);
  assertRejected(await inspect({ handle: writerHandle, cwd: primary }));
  assertRejected(await inspect({ cwd: linked }));
  await diff('linked-only.txt', '+only staged on side');

  // Close through the public bridge, without clicking a button that also relists
  // sessions. No subsequent catalog selection should be needed to revoke a writer.
  assert.equal((await ui.bridge('disconnect', generation)).status, 'disconnected');
  await ui.see('#connection-status', 'Disconnected');
  assertRejected(await inspect({ handle: writerHandle }));
  assertRejected(await inspect({ cwd: linked }));

  // Re-list the closed Plain journal before removing just its working directory,
  // so this is a directory failure, not an intentionally stale journal identity.
  await ui.click('#refresh-sessions'); await ui.ready('#refresh-sessions');
  fs.renameSync(plain, path.join(corpus, 'removed Plain'));
  await ui.select(c); await ui.see('#chat-state', 'unavailable');
  assert.equal(await ui.evaluate(`${node('#refresh-git')}.disabled`), true);
  await emptyPanes(); assert.deepEqual(await paths(), []);
  assert.equal(await ui.evaluate(`${node('#git-root')}.hidden`), true);
  for (const request of [{ handle: writerHandle }, { cwd: linked }, { cwd: linked, handle: handles.get(c.id) }]) assertRejected(await inspect(request));
});
