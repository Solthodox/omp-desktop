const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 180000 };

test('Code Review uses the installed bundled local review command in a separate chat; decline and empty do not contact the fixture provider', options, async t => {
  const fixture = await createResumeFixture(omp);
  let ui, display;
  t.after(async () => {
    try { await ui?.close(); }
    finally {
      try { await display?.close(); }
      finally {
        // OMP/Electron may release the disposable profile files just after
        // the window exits. Retry only removal of this fixture's own root.
        await fixture.close({ preserve: true });
        fs.rmSync(fixture.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
      }
    }
  });
  fs.appendFileSync(path.join(fixture.agent, 'config.yml'), 'setupVersion: 3\nstartup:\n  setupWizard: false\nadvisor:\n  enabled: false\n');
  const cwd = fixture.project('review-workspace'), file = path.join(cwd, 'counter.js');
  const git = (...args) => execFileSync('git', ['-C', cwd, ...args], { env: fixture.env, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.test');
  const initial = 'function nextCounter(n) { return n + 1; }\n';
  const change = 'function nextCounter(n) { return n + 2; } // NATIVE-REVIEW-FIXTURE\n';
  fs.writeFileSync(file, initial);
  git('add', 'counter.js');
  git('commit', '-m', 'Fixture base');
  git('branch', 'review-base');
  fs.writeFileSync(file, change);
  const index = fs.readFileSync(path.join(cwd, '.git/index'));
  const observed = [];
  fixture.server.prependListener('request', req => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return;
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks));
      observed.push(body.messages.filter(msg => msg.role === 'user').map(msg => typeof msg.content === 'string' ?
        msg.content : msg.content?.filter(part => part.type === 'text').map(part => part.text).join('\n')).join('\n'));
    });
  });
  display = await privateDisplay(fixture.root, fixture.env);
  ui = await fixtureWindow({ ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
    OMP_PROFILE: 'qa', DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
  const read = ui.evaluate;
  const click = selector => read('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const idle = () => until(() => read('!document.querySelector("#code-review-nav").disabled && connected && !turnBusy'), 30000);
  await idle();
  const original = await read('owner');
  await read('promptText.value="Keep this unsent draft"; promptText.dispatchEvent(new Event("input",{bubbles:true}));');
  await click('#code-review-nav');
  assert.equal(await read('document.querySelector("#code-review-dialog").open'), true);
  assert.ok(await read('[...document.querySelectorAll("input[name=code-review-target]")].every(el=>el.getBoundingClientRect().width <= 24)'),
    'native target radios must not inherit full-width editor styling');
  assert.equal(await read('promptText.value'), 'Keep this unsent draft');
  await click('#code-review-close');
  assert.equal(await read('owner'), original, 'opening and declining never opens a review writer');
  assert.equal(observed.length, 0);

  await click('#code-review-nav');
  await click('#code-review-action');
  try { await until(() => read('document.querySelector("#code-review-action").textContent === "Start review"'), 30000); }
  catch { assert.fail('Review prepare failed: ' + JSON.stringify(await read(`({ dialog:document.querySelector('#code-review-dialog').open,
    kind:document.querySelector('input[name="code-review-target"]:checked')?.value,
    status:document.querySelector('#code-review-status').textContent, connection:connectionStatus.textContent,
    busy, connected, interactive, identityBlocked, turnBusy, owner, workspace:project, writerProject })`))); }
  assert.equal(observed.length, 0, 'preparing local review does not invoke a provider');
  assert.notEqual(await read('owner'), original, 'review gets a new writer');
  await click('#code-review-action');
  await until(() => observed.length > 0, 30000);
  assert.match(observed[0], /## Code Review Request/);
  assert.match(observed[0], /NATIVE-REVIEW-FIXTURE/);
  assert.match(observed[0], /reviewer/);
  await until(() => read('document.querySelector("#turns").textContent.includes("Hello from OMP.") && !turnBusy'), 30000);
  // OMP may also invoke its native title, prediction or summarization roles.
  // Count the authoritative review request and the persisted user admission,
  // not unrelated automatic model operations owned by OMP.
  const nativeCalls = () => observed.filter(text => text.includes('## Code Review Request') && text.trimEnd().endsWith('</diff>')).length;
  assert.equal(nativeCalls(), 1);
  const history = await read('window.ompDesktop.verifiedChatHistory(owner)');
  assert.equal(history.status, 'ready');
  assert.equal(history.history.filter(row => row.role === 'user' && row.text?.includes('## Code Review Request')).length, 1);
  const reviewId = history.sessionId;
  assert.ok(await read('document.querySelector("#turns").textContent.includes("Code review · Uncommitted changes")'));
  const modelTrafficBeforeEmpty = observed.length;
  assert.equal(fs.readFileSync(file, 'utf8'), change);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);

  // Still in the disposable repo. Restore the marker to make an empty diff.
  fs.writeFileSync(file, initial);
  await idle();
  await click('#code-review-nav');
  await click('#code-review-action');
  try { await until(() => read('document.querySelector("#code-review-action").textContent === "Start review"'), 30000); }
  catch { assert.fail('Review prepare failed: ' + JSON.stringify(await read(`({ dialog:document.querySelector('#code-review-dialog').open,
    kind:document.querySelector('input[name="code-review-target"]:checked')?.value,
    status:document.querySelector('#code-review-status').textContent, connection:connectionStatus.textContent,
    busy, connected, interactive, identityBlocked, turnBusy, owner, workspace:project, writerProject })`))); }
  await click('#code-review-action');
  await until(() => read('document.querySelector("#code-review-status").textContent.includes("No review was sent") || document.querySelector("#code-review-status").textContent.includes("Nothing was sent")'), 30000);
  assert.equal(nativeCalls(), 1);
  assert.equal(observed.length, modelTrafficBeforeEmpty);
  assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), index);
  await click('#code-review-close');

  // Exercise a native branch picker with no provider call, then decline.
  await idle();
  await click('#code-review-nav');
  await click('input[name="code-review-target"][value="base"]');
  await click('#code-review-action');
  try { await until(() => read('document.querySelector("#code-review-action").textContent === "Start review"'), 30000); }
  catch { assert.fail('Review prepare failed: ' + JSON.stringify(await read(`({ dialog:document.querySelector('#code-review-dialog').open,
    kind:document.querySelector('input[name="code-review-target"]:checked')?.value,
    status:document.querySelector('#code-review-status').textContent, connection:connectionStatus.textContent,
    busy, connected, interactive, identityBlocked, turnBusy, owner, workspace:project, writerProject })`))); }
  assert.ok((await read('[...document.querySelector("#code-review-choice").options].map(o=>o.value)')).includes('main'));
  await click('#code-review-close');
  assert.equal(nativeCalls(), 1);
  assert.equal(observed.length, modelTrafficBeforeEmpty);

  // A real local branch comparison and a recent commit both produce native
  // requests, without Desktop constructing or re-running their diffs.
  fs.writeFileSync(file, change);
  git('add', 'counter.js');
  git('commit', '-m', 'Fixture change');
  const committedIndex = fs.readFileSync(path.join(cwd, '.git/index'));
  for (const [kind, expected, offered] of [
    ['base', /Reviewing changes between.*review-base.*main/, value => value === 'review-base'],
    ['commit', /Reviewing commit/, value => value.includes('Fixture change')],
  ]) {
    await idle();
    const before = nativeCalls();
    await click('#code-review-nav');
    await click('input[name="code-review-target"][value="' + kind + '"]');
    await click('#code-review-action');
    try { await until(() => read('document.querySelector("#code-review-action").textContent === "Start review"'), 30000); }
    catch { assert.fail('Could not prepare ' + kind + ': ' + await read('document.querySelector("#code-review-status").textContent')); }
    const options = await read('[...document.querySelector("#code-review-choice").options].map(o=>o.value)');
    const target = options.find(offered);
    assert.ok(target, kind + ' target not offered: ' + JSON.stringify(options));
    await read('document.querySelector("#code-review-choice").value=' + JSON.stringify(target) +
      ';document.querySelector("#code-review-choice").dispatchEvent(new Event("change",{bubbles:true}));');
    assert.equal(nativeCalls(), before);
    await click('#code-review-action');
    await until(() => nativeCalls() === before + 1, 30000);
    const actual = observed.findLast(text => text.trimEnd().endsWith('</diff>'));
    assert.match(actual, expected);
    assert.match(actual, /NATIVE-REVIEW-FIXTURE/);
    await until(() => read('document.querySelector("#turns").textContent.includes("Hello from OMP.") && !turnBusy'), 30000);
    assert.equal(fs.readFileSync(file, 'utf8'), change);
    assert.deepEqual(fs.readFileSync(path.join(cwd, '.git/index')), committedIndex);
  }
  await idle();
  // Reopen the saved first review using actual Sessions controls; the exact
  // native request is preserved in a concise, expandable disclosure.
  await click('#refresh-sessions');
  const group = '#sessions [data-session-group=' + JSON.stringify(cwd) + ']';
  const row = '#sessions [data-session-id=' + JSON.stringify(reviewId) + ']';
  await until(() => read('!!document.querySelector(' + JSON.stringify(group) + ') && !catalogBusy'), 15000);
  await read('if(document.querySelector(' + JSON.stringify(group) + ').ariaExpanded === "false") document.querySelector(' + JSON.stringify(group) + ').click()');
  await until(() => read('!!document.querySelector(' + JSON.stringify(row) + ')'), 15000);
  await click(row);
  await until(() => read('!busy && selected?.id === ' + JSON.stringify(reviewId) + ' && !!document.querySelector(".code-review-request")'), 30000);
  assert.equal(await read('document.querySelector(".code-review-request").open'), false);
  assert.match(await read('document.querySelector(".code-review-request-mode").textContent'), /uncommitted changes/i);
  assert.match(await read('document.querySelector(".code-review-request-source").textContent'), /NATIVE-REVIEW-FIXTURE/);
  assert.ok(await read('document.querySelector("#unsent-chats").textContent.includes("Keep this unsent draft")'));
  await read('[...document.querySelectorAll("#unsent-chats button")].find(b=>b.textContent.includes("Keep this unsent draft")).click()');
  await until(() => read('!busy && promptText.value === "Keep this unsent draft"'), 20000);
  assert.equal(nativeCalls(), 3);
});
