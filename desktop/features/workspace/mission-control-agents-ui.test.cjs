'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { writeModelFixture } = require('../../test/helpers/model-fixture.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { createPlanProvider } = require('../chat/interactive/plan-provider.cjs');
const { supportsNativeDesktopFeatures } = require('../installation/version-compat.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const qed = JSON.stringify;
const text = content => ({ message: { role: 'assistant', content } });
const call = (name, args) => ({ message: { role: 'assistant', content: null,
  tool_calls: [{ id: 'fixture-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } }] },
  finish_reason: 'tool_calls' });
const names = ['NorthScout', 'SouthScout'];
// Only the dedicated mkdtemp profile, never the local user's transcript directory.
function journalContents(dir) {
  const files = {};
  function visit(root) {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const file = path.join(root, e.name);
      if (e.isDirectory()) visit(file);
      else if (e.isFile() && e.name.endsWith('.jsonl')) files[path.relative(dir,file)] =
        crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  }
  visit(dir); return files;
}

test('Mission Control reveals the selected real native scout, without sending, relaunching or rewriting journals',
  { skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1', timeout: 95000 }, async t => {
    const f = await createResumeFixture(omp);
    const held = new Set();
    let provider, display, win, releaseScouts, delegated = false, waited = false;
    const gate = new Promise(resolve => { releaseScouts = resolve; });
    t.after(async () => {
      releaseScouts();
      try { await win?.close(); } finally { try { await display?.close(); } finally {
        try { await provider?.close(); } finally { await f.close(); }
      } }
    });
    if (!supportsNativeDesktopFeatures(f.version)) return t.skip('Installed OMP does not advertise native desktop support.');
    provider = await createPlanProvider({ respond: async body => {
      const history = JSON.stringify(body.messages || []);
      if (!history.includes('MC-DELEGATE')) {
        const child = names.find(n => history.includes('PRIVATE-TASK-' + n));
        if (child) { held.add(child); await gate; return text('COMPLETE-' + child); }
        return text('Fixture acknowledgement.');
      }
      const has = name => (body.tools || []).some(t => (t.function || t).name === name);
      if (!delegated && has('task')) {
        delegated = true;
        return call('task', { context: 'Disposable read-only UI fixture.', tasks: names.map(name => ({
          name, agent: 'scout', task: 'Report PRIVATE-TASK-' + name + '. No external tools or edits.',
          solutionSpace: 'One short answer.',
        })) });
      }
      if (delegated && !waited && has('wait')) {
        waited = true; return call('wait', { i: 'Waiting for the fixture scouts' });
      }
      return text('MC-PARENT-FINISHED');
    } });
    const agent = writeModelFixture(f.root, Number(new URL(provider.baseUrl).port));
    fs.appendFileSync(path.join(agent,'config.yml'), 'setupVersion: 3\n');
    const cwd = f.project('mission-scouts');
    display = await privateDisplay(f.root, f.env);
    win = await fixtureWindow({ ...pinnedCliEnvironment(f.root, omp, f.env), OMP_PROFILE:'qa', GIO_USE_VFS:'local',
      GSETTINGS_BACKEND:'memory', DBUS_SESSION_BUS_ADDRESS:display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd });
    const read = win.evaluate;
    const snap = () => read('window.ompDesktop.missionSnapshot()');
    const click = selector => read('document.querySelector(' + qed(selector) + ').click()');
    const state = async (label, check) => {
      try { return await until(check, 18000); } catch (err) {
        throw Error(label + ': ' + err.message + '; held=' + [...held] + '; requests=' + provider.requests.length +
          '; rows=' + JSON.stringify((await snap()).rows?.map(r => [r.title,r.kind,r.state])) +
          '; view=' + JSON.stringify(await read(`({board:missionRoot.checkVisibility(),notice:missionRoot.querySelector('.mc-notice')?.textContent, details:[...document.querySelectorAll('.subagent-detail .subagent-task')].map(e=>[e.checkVisibility(),e.textContent]), panel:document.querySelector('#subagents-status').textContent, open:workspaceToggle.ariaExpanded, writer:!!writerPanelHandle, emergency:!!document.querySelector('dialog[open]')})`)));
      }
    };
    await state('disposable project ready', () => read('!promptText.disabled && !busy && !catalogBusy'));
    await read('promptText.value="MC-DELEGATE: Request two independent scouts"; promptText.dispatchEvent(new Event("input",{bubbles:true})); document.querySelector("#send-prompt").click();');
    await state('both real scout requests held at loopback', () => held.size === 2);
    await click('#mission-nav');
    const south = await state('live native scouts in board', async () => {
      const rows = (await snap()).rows.filter(r => r.source === 'agent' && r.kind === 'run' && r.state === 'running');
      return rows.length === 2 && rows.find(r => r.title === 'SouthScout');
    });
    const owner = await read('owner');
    assert.ok(owner);
    const action = (row, section) => '[data-mc-section=' + section + '] [data-mc-row=' + qed(row.id) + '] [data-mc-action=reveal]';
    const reveal = async (row, section) => {
      const selector = action(row,section);
      await state('exact board action visible', () => read('document.querySelector(' + qed(selector) + ')?.checkVisibility()'));
      assert.doesNotMatch(await read('missionRoot.innerText'), /PRIVATE-TASK-|COMPLETE-SouthScout/);
      await click(selector);
      await state('original SouthScout detail visible', () => read(
        '([...document.querySelectorAll(".subagent-detail .subagent-task")].some(e=>e.checkVisibility() && e.textContent.includes("PRIVATE-TASK-SouthScout"))) && !missionRoot.checkVisibility()'));
      assert.equal(await read('owner'), owner);
      assert.equal(await read('document.querySelectorAll(".subagent-detail").length'), 1, 'one exact child, not a new writer or sibling');
    };
    await state('parent issued native wait while scouts held', () => waited);
    const activeRequests = provider.requests.length;
    await reveal(south,'run');
    if (!await read('!!writerPanelHandle')) assert.equal(await read(
      '[...document.querySelectorAll(".subagent-detail .subagent-stop,.subagent-detail .subagent-steer-form")].every(e=>!e.checkVisibility())'),
      true, 'first-turn metadata can be inspected without authorizing stop or steer before journal verification');
    assert.equal(provider.requests.length, activeRequests, 'opening a running child did not prompt or steer the parent or either scout');
    releaseScouts();
    await state('native turn settled', () => read('!turnBusy && document.querySelector("#turns").textContent.includes("MC-PARENT-FINISHED")'));
    await click('#mission-nav');
    const done = await state('same scouts have terminal outcomes', async () => {
      const rows = (await snap()).rows.filter(r => r.source === 'agent');
      return rows.length === 2 && rows.every(r => r.kind === 'outcome' && r.state === 'succeeded') &&
        rows.find(r => r.id === south.id && r.title === south.title);
    });
    const terminalRows = '[data-mc-section=outcome] .mc-section-toggle';
    await state('terminal section ready', () => read('document.querySelector(' + qed(terminalRows) + ')?.checkVisibility()'));
    if (await read('document.querySelector(' + qed(terminalRows) + ').getAttribute("aria-expanded")') !== 'true') await click(terminalRows);
    const requests = provider.requests.length, sessions = path.join(agent,'sessions');
    const before = journalContents(sessions), projectEntries = fs.readdirSync(cwd, { recursive: true }).sort();
    assert.ok(Object.keys(before).length > 0, 'genuine persisted fixture journal(s)');
    await reveal(done,'outcome');
    await state('selected child result visible', () => read('[...document.querySelectorAll(".subagent-detail .subagent-result,.subagent-detail .subagent-transcript")].some(e=>e.checkVisibility() && e.textContent.includes("COMPLETE-SouthScout"))'));
    assert.equal(provider.requests.length, requests, 'revealing an outcome does not invoke any model');
    assert.deepEqual(journalContents(sessions), before, 'revealing an outcome preserves all native fixture session contents');
    assert.deepEqual(fs.readdirSync(cwd, { recursive: true }).sort(), projectEntries, 'viewing a result creates no project entries');
    assert.ok(delegated && waited, 'actual OMP task and wait tools offered and invoked');
  });
