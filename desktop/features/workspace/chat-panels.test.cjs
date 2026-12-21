const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');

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
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  let display, window;
  t.after(async () => {
    try { await window?.close(); }
    finally { try { await display?.close(); } finally { await f.close(); } }
  });
  const bin = path.join(f.env.HOME, '.local/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(omp, path.join(bin, 'omp'));
  async function open(project, entrypoint) {
    display = await privateDisplay(f.root, f.env);
    window = await fixtureWindow({ ...f.env, OMP_PROFILE: 'qa', PATH: `${bin}:${f.env.PATH}`, DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS },
      { ...display, cwd: project, entrypoint });
    const { evaluate } = window;
    const text = selector => evaluate(`${node(selector)}.textContent`);
    const see = (selector, value) => until(async () => (await text(selector)).includes(value));
    const ready = selector => until(() => evaluate(`!!${node(selector)} && !${node(selector)}.disabled`));
    const click = async selector => { await ready(selector); await evaluate(`${node(selector)}.click()`); };
    const set = (selector, value, event) => evaluate(`${node(selector)}.value=${q(value)}; ${node(selector)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}))`);
    const bridge = (method, request) => evaluate(`window.ompDesktop[${q(method)}](${q(request)})`);
    const workspaceTabs = new Map();
    async function openTool(tool) {
      const tab = `#tab-${tool}`;
      await until(() => evaluate(`!busy && !catalogBusy && !${node('#workspace-new-tab')}.disabled`));
      const sessionId = await evaluate(`selected?.id || ${node('#connection-session')}.textContent`);
      if (await evaluate(`!!${node(tab)} && ${node(tab)}.checkVisibility()`)) {
        if (await evaluate(`${node(tab)}.getAttribute('aria-selected') !== 'true'`)) await click(tab);
      } else {
        await ready('#workspace-new-tab');
        if (!await evaluate(`${node('#workspace-chooser')}.checkVisibility()`)) {
          await click('#workspace-new-tab');
          await until(() => evaluate(`${node('#workspace-chooser')}.checkVisibility()`));
        }
        await click(`[data-workspace-tool=${q(tool)}]`);
      }
      await until(() => evaluate(`${node('#workspace-tablist [role=tab][aria-selected=true]') }?.id === ${q(tab.slice(1))}`)).catch(async error => {
        const state = await evaluate(`JSON.stringify({tabs:Array.from(document.querySelectorAll('#workspace-tablist [role=tab]'), tab => [tab.id,tab.getAttribute('aria-selected')]),
          chooser:${node('#workspace-chooser')}.hidden, plusDisabled:${node('#workspace-new-tab')}.disabled})`);
        throw new Error(`${error.message}; tab state=${state}`);
      });
      if (sessionId) workspaceTabs.set(sessionId, tab.slice(1));
    }
    async function select(chat) {
      const group = `#sessions [data-session-group=${q(chat.cwd)}]`;
      await ready(group);
      if (await evaluate(`${node(group)}.getAttribute('aria-expanded') !== 'true'`)) await click(group);
      await click(row(chat.id));
      await until(async () => await text('#chat-project') === chat.cwd && await evaluate(
        `!busy && !catalogBusy && !${node('#workspace-new-tab')}.disabled &&
         ${node(row(chat.id))}.getAttribute('aria-current') === 'true'`));
      const expectedTab = workspaceTabs.get(chat.id) || 'tab-new';
      await until(() => evaluate(`selectionProblem || ${node('#workspace-tablist [role=tab][aria-selected=true]')}?.id === ${q(expectedTab)}`));
    }
    async function sendFirst(chat) {
      await see('#turns', chat.marker); await ready('#prompt-text');
      if (!await evaluate(`${node('#prompt-text')}.value`)) await set('#prompt-text', 'Inspect this workspace', 'input');
      await click('#send-prompt');
      await until(async () => (await text('#turns')).includes('Hello from OMP.') && await evaluate(`${node('#prompt-text')}.value === ''`));
      await ready('#prompt-text');
      await until(() => evaluate('!turnBusy && !admitting && !identityBlocked && !!writerPanelHandle'));
      assert.equal(await text('#connection-session'), chat.id);
      assert.ok((await text('#turns')).includes(chat.marker));
    }
    await ready('#prompt-text');
    assert.equal(await text('#connection-project'), project);
    assert.equal(await text('#chat-model'), 'localfixture/test-local');
    assert.equal(await evaluate(`!!${node('#connect-omp')}`), false);
    return { cdp: window.cdp, evaluate, text, see, ready, click, set, select, sendFirst, openTool, bridge,
      disconnect: () => evaluate('disconnectChat()'),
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
  for (const key of ['root', 'files', 'staged', 'unstaged', 'entries', 'relative', 'data', 'text']) {
    assert.ok(!(key in result), `rejected request disclosed ${key}`);
  }
}

test('Git follows the selected journal and writer, never the picker or a previous worktree', options, async t => {
  const f = await panelFixture(t);
  const corpus = path.join(f.root, 'worktrees');
  execFileSync('python3', ['-B', path.resolve(__dirname, '../../../scripts/make_git_fixture.py'), corpus], { env: f.env });
  const primary = path.join(corpus, 'Primary project'), nested = path.join(primary, 'empty nested cwd');
  const linked = path.join(corpus, 'Linked project'), plain = path.join(corpus, 'Plain project');
  fs.mkdirSync(nested);
  const magic = ':(glob)*.panel', decoy = 'other.panel';
  fs.writeFileSync(path.join(primary, magic), 'literal staged\n');
  const markup = '<em>literal diff text</em>';
  fs.writeFileSync(path.join(primary, decoy), `${markup}\n${'preview line\n'.repeat(1000)}end of long patch\n`);
  execFileSync('git', ['--literal-pathspecs', 'add', '--', magic, decoy], { cwd: primary, env: f.env });
  fs.appendFileSync(path.join(primary, magic), 'literal working\n'); fs.appendFileSync(path.join(primary, decoy), 'decoy working\n');
  const a = await f.seed(nested, 'History from nested Primary'), b = await f.seed(linked, 'History from Linked'), c = await f.seed(plain, 'History from Plain');
  const gate = gitGate(f), ui = await f.open(linked);
  await ui.openTool('git');
  const inspect = request => ui.bridge('inspectGit', request);
  const paths = () => ui.evaluate(`Array.from(document.querySelectorAll('#git-files [data-path]'), b => b.dataset.path).sort()`);
  const expectRoot = async (root, names) => {
    await ui.openTool('git');
    await ui.click('#refresh-git');
    await ui.openTool('git');
    await ui.see('#git-root', root); await ui.ready(file(names[0]));
    assert.deepEqual(await paths(), names.toSorted());
    assert.equal(await ui.evaluate(`${node('#git-root')}.hidden`), false);
  };
  const diff = async (name, marker) => {
    await ui.openTool('git');
    if (await ui.evaluate('document.querySelector("#git-back").checkVisibility()')) await ui.click('#git-back');
    const scopeBefore = await ui.evaluate('writerPanelHandle');
    await ui.click(file(name));
    try { await ui.see('#git-staged', marker); }
    catch (error) {
      const scopeAfter = await ui.evaluate('writerPanelHandle');
      if (!scopeBefore || scopeBefore === scopeAfter) throw error;
      // An OMP identity recheck invalidated this request. The new handle
      // must be verified before retrying the same selected file.
      await until(() => ui.evaluate('!identityBlocked && !!writerPanelHandle'));
      await ui.click('#refresh-git');
      await ui.click(file(name));
      await ui.see('#git-staged', marker);
    }
    assert.equal(await ui.text('#git-file'), name);
    await ui.evaluate(`${node('#git-layer')}.value = 'unstaged'; ${node('#git-layer')}.dispatchEvent(new Event('change'));`);
    const unstagedText = await ui.text('#git-unstaged');
    await ui.evaluate(`${node('#git-layer')}.value = 'staged'; ${node('#git-layer')}.dispatchEvent(new Event('change'));`);
    return unstagedText;
  };
  const emptyPanes = async () => {
    assert.equal(await ui.evaluate(`${node('#git-preview')}.hidden`), true);
    for (const id of ['#git-staged', '#git-unstaged']) assert.equal(await ui.text(id), '');
  };
  const primaryNames = ['split hunks.txt', 'new-name.txt', 'removed.txt', 'untracked.txt', magic, decoy];
  // Boot is already a configured-tools chat, but has not yet written a journal to authorize Git.
  assertRejected(await inspect({}));
  await ui.disconnect(); await ui.see('#connection-status', 'Disconnected');
  await ui.openTool('git');
  await ui.click('#refresh-git');
  await expectRoot(linked, ['linked-only.txt']); await ui.see('#git-heading', 'project');
  assert.equal((await inspect({})).root, linked, 'pre-chat inspection uses the host launch folder');
  assertRejected(await inspect({ cwd: linked }));
  assertRejected(await inspect({ cwd: primary }));

  await ui.click('#new-chat'); await ui.click('#new-chat-here');
  await ui.ready('#prompt-text');
  await ui.openTool('git');
  await ui.see('#git-heading', 'chat'); assertRejected(await inspect({}));
  assertRejected(await inspect({ cwd: linked })); // Even the actual launch folder needs a handle.
  await ui.set('#prompt-text', 'Materialize the new text chat', 'input'); await ui.click('#send-prompt');
  assertRejected(await inspect({}));
  await ui.see('#turns', 'Hello from OMP.');
  await ui.ready('#prompt-text');
  await ui.click('#refresh-git');
  await expectRoot(linked, ['linked-only.txt']);
  assertRejected(await inspect({ cwd: linked }));
  await ui.disconnect(); await ui.ready('#refresh-sessions');
  assert.equal(await ui.evaluate(`!!document.querySelector('#disconnect-omp')`), false);
  assert.match(await ui.text('#chat-state'), /Read-only/);

  const scope = { profile: { mode: 'inherited' } };
  const catalog = await ui.bridge('listSessions', scope);
  assert.equal(catalog.status, 'ready', catalog.message);
  const handles = new Map(catalog.sessions.map(item => [item.id, item.handle]));
  for (const chat of [a, b, c]) assert.ok(handles.get(chat.id));
  await ui.click('#refresh-sessions'); await ui.select(a);
  await expectRoot(primary, primaryNames); await ui.see('#git-heading', 'chat');
  assert.match(await ui.text(file('new-name.txt')), /old-name\.txt → new-name\.txt/);
  assert.match(await ui.evaluate(`${node(file('new-name.txt'))}.getAttribute('aria-label')`), /index: renamed/i);
  assert.match(await ui.evaluate(`${node(file('split hunks.txt'))}.getAttribute('aria-label')`), /index: modified.*worktree: modified/i);
  assert.match(await ui.evaluate(`${node(file('untracked.txt'))}.getAttribute('aria-label')`), /untracked/i);
  assert.deepEqual([(await inspect({ handle: handles.get(a.id) })).cwd, await ui.text('#chat-project')], [nested, nested]);
  for (const request of [{}, { cwd: linked }, { cwd: linked, handle: handles.get(a.id) }, { handle: handles.get(b.id) }]) {
    assertRejected(await inspect(request));
  }

  // The saved preview still cannot borrow the launch folder before Send.
  assertRejected(await inspect({ cwd: linked }));
  await ui.sendFirst(a);
  assertRejected(await inspect({ cwd: linked }));
  await ui.openTool('git');
  await diff(decoy, markup);
  assert.match(await ui.text('#git-staged'), /preview truncated/i);
  assert.doesNotMatch(await ui.text('#git-staged'), /end of long patch/);
  assert.equal(await ui.evaluate(`!!${node('#git-staged em')}`), false);
  assert.match(await diff('split hunks.txt', '+index: selected'), /^\+working: pending$/m);
  assert.equal(await ui.evaluate(`${node(file('split hunks.txt'))}.getAttribute('aria-pressed')`), 'true');
  assert.equal(await ui.evaluate(`${node(file(decoy))}.getAttribute('aria-pressed')`), 'false');
  assert.doesNotMatch(await ui.text('#git-staged'), /working: pending/);
  assert.doesNotMatch(await ui.text('#git-unstaged'), /index: selected/);
  await diff('new-name.txt', 'rename from old-name.txt'); await ui.see('#git-staged', 'rename to new-name.txt');
  assert.match(await diff(magic, '+literal staged'), /^\+literal working$/m);
  for (const id of ['#git-staged', '#git-unstaged']) assert.doesNotMatch(await ui.text(id), /decoy|other\.panel/);

  // Observe the promise of the same handler the split-hunks button runs. Hold its
  // Git command until B has painted its own diff, then await the entire old repaint.
  gate.arm();
  const pending = ui.evaluate(`gitView.preview('split hunks.txt')`);
  try {
    await gate.entered(); await ui.select(b); await expectRoot(linked, ['linked-only.txt']); await emptyPanes();
    await diff('linked-only.txt', '+only staged on side');
  } finally { gate.release(); await pending; }
  assert.equal(await ui.text('#git-file'), 'linked-only.txt');
  assert.match(await ui.text('#git-staged'), /^\+only staged on side$/m);
  assert.equal(await ui.evaluate(`${node('#git-preview')}.hidden`), false);
  assert.deepEqual(await paths(), ['linked-only.txt']);
  assertRejected(await inspect({ handle: handles.get(a.id) }));
  await ui.sendFirst(b); await ui.openTool('git'); await ui.click('#refresh-git'); await expectRoot(linked, ['linked-only.txt']);
  assertRejected(await inspect({ cwd: linked }));
  await ui.select(c); await ui.openTool('git'); await ui.see('#git-status', 'not a Git repository');
  await emptyPanes(); assert.deepEqual(await paths(), []);
  await ui.sendFirst(c); await ui.openTool('git'); await ui.click('#refresh-git'); await ui.see('#git-status', 'not a Git repository');
  assertRejected(await inspect({ cwd: linked }));

  // A fresh writer is a chat context immediately, not a project-only loophole.
  // A real settled write publishes its verified identity and panel capability.
  await ui.click('#new-chat'); await ui.click('#new-chat-here');
  await ui.ready('#prompt-text');
  await until(async () => {
    const id = await ui.text('#connection-session');
    return id && !handles.has(id);
  });
  const fresh = await ui.text('#connection-session');
  assert.ok(fresh && !handles.has(fresh)); assert.equal(await ui.text('#connection-project'), linked);
  await ui.openTool('git');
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
  await ui.ready(row(fresh)); await ui.ready('#refresh-sessions');
  assert.equal((await inspect({ handle: writerHandle })).root, linked);
  assertRejected(await inspect({ handle: writerHandle, cwd: primary }));
  assertRejected(await inspect({ cwd: linked }));
  await diff('linked-only.txt', '+only staged on side');

  // Close through the public bridge, without clicking a button that also relists
  // sessions. No subsequent catalog selection should be needed to revoke a writer.
  assert.equal((await ui.bridge('disconnect', generation)).status, 'disconnected');
  await ui.see('#connection-status', 'Disconnected');
  assertRejected(await inspect({ handle: writerHandle }));
  assertRejected(await inspect({}));
  assertRejected(await inspect({ cwd: linked }));

  // Re-list the closed Plain journal before removing just its working directory,
  // so this is a directory failure, not an intentionally stale journal identity.
  await ui.click('#refresh-sessions'); await ui.ready('#refresh-sessions');
  fs.renameSync(plain, path.join(corpus, 'removed Plain'));
  await ui.select(c); await ui.openTool('git'); await ui.see('#chat-state', 'unavailable');
  assert.equal(await ui.evaluate(`${node('#refresh-git')}.disabled`), true);
  await emptyPanes(); assert.deepEqual(await paths(), []);
  assert.equal(await ui.evaluate(`${node('#git-root')}.hidden`), true);
  for (const request of [{}, { handle: writerHandle }, { cwd: linked }, { cwd: linked, handle: handles.get(c.id) }]) assertRejected(await inspect(request));
});

// Delay only the completion of a real FileHandle.read on this fixture inode;
// both the bytes and the error path are Node's. The rest of the app (including
// preloads, IPC authorization and journal revalidation) runs unmodified.
function fileReadGate(root, filename) {
  const armed = path.join(root, 'hold read'), entered = path.join(root, 'read completed ');
  const entrypoint = path.join(root, 'file-read-gate.cjs');
  fs.writeFileSync(entrypoint, `
    const fs = require('node:fs'), delay = require('node:timers/promises').setTimeout;
    const files = require('node:fs/promises'), open = files.open;
    let count = 0;
    files.open = async function (...args) {
      const handle = await open.apply(this, args);
      if (fs.existsSync(${q(armed)}) && fs.realpathSync('/proc/self/fd/' + handle.fd) === ${q(filename)}) {
        const read = handle.read;
        handle.read = async function (...args) {
          delete handle.read;
          const result = await read.apply(this, args);
          fs.writeFileSync(${q(entered)} + ++count, '');
          while (fs.existsSync(${q(armed)})) await delay(10);
          return result;
        };
      }
      return handle;
    };
    require(${q(path.resolve(__dirname, '../../main.cjs'))});
  `);
  return { entrypoint, arm: () => fs.writeFileSync(armed, ''),
    entered: n => until(() => fs.existsSync(entered + n)), release: () => fs.rmSync(armed, { force: true }) };
}

test('Files follows the recorded chat directory and discards old reads and image decodes on switch', options, async t => {
  const f = await panelFixture(t);
  const corpus = path.join(f.root, 'file corpus'), north = f.project('North'), south = f.project('South');
  execFileSync('python3', ['-B', path.resolve(__dirname, '../../../scripts/make_file_fixture.py'), corpus], { env: f.env });
  for (const [name, cwd] of [['North project', north], ['South project', south]]) {
    fs.renameSync(path.join(corpus, name, 'nested'), path.join(cwd, 'nested'));
  }
  fs.writeFileSync(path.join(north, 'nested/app.ts'), 'const answer = 42; // <script>NOT-EXECUTED</script>\n');
  // The recorded North cwd is a subdirectory, not the Git worktree root.
  execFileSync('git', ['init', '-q'], { cwd: path.dirname(north), env: f.env });
  fs.writeFileSync(path.join(path.dirname(north), 'worktree-root-only'), 'not in the recorded cwd');
  const empty = path.join(north, 'empty');
  fs.mkdirSync(empty);
  const a = await f.seed(north, 'North files history'), b = await f.seed(south, 'South files history');
  const picker = f.project('Picker');
  fs.writeFileSync(path.join(picker, 'picker.txt'), 'PRE-CHAT-PICKER\n');
  const northGuide = path.join(north, 'nested/guide.txt'), gate = fileReadGate(f.root, northGuide);
  const ui = await f.open(picker, gate.entrypoint);
  await ui.openTool('files');
  const inspect = request => ui.bridge('projectFiles', { action: 'list', relative: '', ...request });
  const fileButton = relative => node(`#files-list button[data-path=${q(relative)}]`);
  const entry = async label => {
    if (await ui.evaluate('document.querySelector("#files-back").checkVisibility()')) await ui.click('#files-back');
    await until(() => ui.evaluate(`!!${fileButton(label)} && ${fileButton(label)}.checkVisibility()`));
    await ui.evaluate(`${fileButton(label)}.click()`);
  };
  const rootListing = async cwd => {
    await ui.openTool('files');
    await ui.click('#refresh-files');
    await ui.openTool('files');
    await ui.see('#files-location', cwd);
    await until(() => ui.evaluate(`${node('#files-location')}.checkVisibility() && ${node('#files-location')}.textContent.endsWith(${q(cwd)}) &&
      !${fileButton('')} && !!${fileButton('nested')}`));
    assert.doesNotMatch(await ui.text('#files-list'), /picker\.txt|worktree-root-only/);
  };
  const blankPreview = async () => {
    assert.equal(await ui.evaluate(`${node('#file-preview')}.hidden && !${node('#file-image')}.hasAttribute('src')`), true);
    for (const id of ['#file-text', '#file-name', '#file-note']) assert.equal(await ui.text(id), '');
    assert.equal(await ui.evaluate(`${node('#file-image')}.alt`), '');
  };
  const guide = async region => {
    await entry('nested/guide.txt'); await ui.see('#file-text', `${region}-FILE-MARKER`);
    assert.equal(await ui.evaluate(`${fileButton('nested/guide.txt')}.getAttribute('aria-current')`), 'true');
    assert.equal(await ui.evaluate(`${node('#file-text')}.checkVisibility()`), true);
    assert.equal(await ui.evaluate(`${node('#file-text')}.querySelector('[data-line="1"]')?.dataset.line`), '1');
    assert.doesNotMatch(await ui.text('#file-text'), region === 'NORTH' ? /SOUTH/ : /NORTH/);
  };
  const tile = async pixels => {
    await entry('nested/tile.png');
    await ui.see('#files-status', '2 × 1');
    assert.equal(await ui.evaluate(`${fileButton('nested/tile.png')}.getAttribute('aria-current')`), 'true');
    assert.equal(await ui.evaluate(`${fileButton('nested/guide.txt')}.hasAttribute('aria-current')`), false);
    assert.equal(await ui.evaluate(`${node('#file-image')}.checkVisibility()`), true);
    assert.match(await ui.evaluate(`${node('#file-image')}.alt`), /tile\.png/);
    assert.deepEqual(await ui.evaluate(`(() => {
      const c = document.createElement('canvas'); c.width = 2; c.height = 1;
      const ctx = c.getContext('2d'); ctx.drawImage(${node('#file-image')}, 0, 0);
      return Array.from(ctx.getImageData(0, 0, 2, 1).data);
    })()`), pixels);
  };

  assertRejected(await inspect({}));
  await ui.disconnect(); await ui.see('#connection-status', 'Disconnected');
  await ui.openTool('files'); await entry('picker.txt'); await ui.see('#file-text', 'PRE-CHAT-PICKER');
  await ui.see('#files-heading', 'project');
  assert.equal((await inspect({})).root, picker);
  assertRejected(await inspect({ cwd: picker }));
  assertRejected(await inspect({ cwd: south }));
  const catalog = await ui.bridge('listSessions', { profile: { mode: 'inherited' } });
  assert.equal(catalog.status, 'ready', catalog.message);
  const handles = new Map(catalog.sessions.map(s => [s.id, s.handle]));
  await ui.click('#refresh-sessions'); await ui.select(a);
  await rootListing(north); await blankPreview(); await ui.see('#files-heading', 'chat');
  assert.equal((await inspect({ handle: handles.get(a.id) })).root, north);
  for (const request of [{}, { cwd: picker }, { handle: handles.get(a.id), cwd: south }, { handle: handles.get(b.id) }]) {
    assertRejected(await inspect(request));
  }
  await entry('empty'); await ui.see('#files-status', 'empty');
  await entry(''); await rootListing(north);
  // Disappear between listing and opening the directory; don't show a stale
  // listing or silently substitute the still-readable picker.
  fs.rmdirSync(empty);
  await entry('empty'); await ui.see('#files-status', 'no longer exists');
  assert.equal(await ui.text('#files-list'), '');
  await ui.click('#refresh-files'); await rootListing(north);
  await entry('nested'); await entry('nested/escape-link'); await ui.see('#files-status', 'Symlinks are not previewed');
  assert.doesNotMatch(await ui.text('#files-panel'), /OUTSIDE-PROJECT-SENTINEL/);
  if (process.getuid() !== 0) {
    fs.chmodSync(northGuide, 0);
    try {
      await entry('nested/guide.txt'); await ui.see('#files-status', 'Permission denied');
      assert.equal(await ui.evaluate(`${node('#file-preview')}.hidden`), true);
    } finally { fs.chmodSync(northGuide, 0o600); }
  }
  await guide('NORTH'); await tile([255, 0, 0, 255, 0, 0, 0, 0]);
  assert.equal(await ui.evaluate(`${fileButton('nested/app.ts')}.querySelector('.file-type-typescript')?.textContent`), 'TS');
  await entry('nested/app.ts');
  await ui.see('#file-text', 'NOT-EXECUTED');
  assert.equal(await ui.evaluate(`${node('#file-text')}.querySelector('.syntax-keyword')?.textContent`), 'const');
  assert.equal(await ui.evaluate(`${node('#file-text')}.querySelector('.syntax-number')?.textContent`), '42');
  assert.equal(await ui.evaluate(`${node('#file-text')}.querySelector('script')`), null);
  assert.match(await ui.text('#file-text'), /<script>NOT-EXECUTED<\/script>/);

  await ui.sendFirst(a); await rootListing(north);
  // Observe the real capability issued to this renderer on resume, solely to
  // replay the hostile IPC inputs after changing the selected row.
  const writer = await ui.evaluate('writerPanelHandle');
  assert.ok(writer && writer !== handles.get(a.id));
  assert.equal((await inspect({ handle: writer })).root, north);
  assertRejected(await inspect({ handle: writer, cwd: north }));
  await entry('nested');
  gate.arm();
  const pending = ui.evaluate(`filesView.preview('nested/guide.txt')`);
  const wire = inspect({ handle: writer, action: 'preview', relative: 'nested/guide.txt' });
  try {
    await gate.entered(2); await ui.select(b); await rootListing(south); await blankPreview();
    assertRejected(await inspect({ handle: writer }));
    await entry('nested'); await guide('SOUTH');
  } finally { gate.release(); await pending; }
  assertRejected(await wire);
  // The old read has completed, including its renderer continuation.
  assert.match(await ui.text('#files-status'), /text preview/i);
  assert.match(await ui.text('#file-text'), /SOUTH-FILE-MARKER/);
  assert.equal(await ui.evaluate(`${node('#file-text')}.checkVisibility()`), true);
  await tile([0, 0, 255, 255, 255, 255, 0, 255]);

  // Hold only the delivery of one *native* decode completion. No substitute
  // pixels, load/error events, preview text, application state or IPC replies.
  await ui.evaluate(`(() => {
    const image = ${node('#file-image')}, decode = image.decode;
    const gate = Promise.withResolvers();
    globalThis.fileDecodeGate = { entered: false, release: gate.resolve };
    image.decode = async function () {
      delete image.decode;
      await decode.call(this);
      fileDecodeGate.entered = true;
      await gate.promise;
    };
  })()`);
  const decoding = ui.evaluate(`filesView.preview('nested/tile.png')`);
  try {
    await until(() => ui.evaluate('fileDecodeGate.entered'));
    await ui.select(a); await rootListing(north); await blankPreview();
    await entry('nested'); await guide('NORTH');
  } finally { await ui.evaluate('fileDecodeGate.release(); delete globalThis.fileDecodeGate'); await decoding; }
  assert.match(await ui.text('#files-status'), /text preview/i);
  assert.equal(await ui.evaluate(`${node('#file-image')}.hidden && !${node('#file-image')}.hasAttribute('src')`), true);
  assert.match(await ui.text('#file-text'), /NORTH-FILE-MARKER/);

  // Switch to South with the workspace rail hidden. Opening it by keyboard
  // must fetch the current root, not resurrect North's nested listing.
  await ui.cdp.send('Emulation.setDeviceMetricsOverride', { width: 620, height: 740, deviceScaleFactor: 1, mobile: false });
  const key = async element => {
    await ui.evaluate(`${element}.focus()`);
    assert.equal(await ui.evaluate(`document.activeElement === ${element} && ${element}.checkVisibility()`), true);
    const fields = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...fields });
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'char', ...fields, text: '\r' });
    await ui.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...fields });
  };
  await until(() => ui.evaluate(`innerWidth === 620 && !${node('#workspace-rail')}.checkVisibility()`));
  await key(node('#toggle-sessions')); await key(node(row(b.id)));
  await until(async () => await ui.text('#chat-project') === south &&
    await ui.evaluate(`!${node('#prompt-text')}.disabled && ${node('#toggle-sessions')}.getAttribute('aria-expanded') === 'false'`));
  await key(node('#toggle-workspace')); await rootListing(south); await blankPreview();
  await key(fileButton('nested')); await until(() => ui.evaluate(`!!${fileButton('nested/guide.txt')}`));
  await key(fileButton('nested/guide.txt')); await ui.see('#file-text', 'SOUTH-FILE-MARKER');
  await key(node('#toggle-sessions'));
  fs.renameSync(north, path.join(path.dirname(north), 'removed app'));
  await key(node(row(a.id))); await ui.see('#chat-state', 'unavailable');
  await key(node('#toggle-workspace')); await blankPreview();
  assert.equal(await ui.evaluate(`${node('#refresh-files')}.disabled && ${node('#files-location')}.hidden`), true);
  assert.equal(await ui.text('#files-list'), '');
  for (const request of [{}, { cwd: picker }, { handle: writer }, { handle: handles.get(a.id), cwd: picker }]) {
    assertRejected(await inspect(request));
  }
});
