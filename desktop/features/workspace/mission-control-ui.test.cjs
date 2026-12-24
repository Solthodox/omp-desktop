'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { fixtureWindow, until, connect } = require('../../test/helpers/electron-window.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const gated = { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 100000 };
const q = JSON.stringify;
const node = selector => 'document.querySelector(' + q(selector) + ')';
const readWith = cdp => async expression => {
  const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
  return result.value;
};
async function expectPhase(label, check) {
  try { return await until(check, 15000); } catch (e) { throw Error(label + ': ' + e.message, { cause: e }); }
}
const click = (read, selector) => read(node(selector) + '.click()');
const typeDraft = (read, value) => read('promptText.value=' + q(value) + '; promptText.dispatchEvent(new Event("input",{bubbles:true}))');
const snapshot = 'window.ompDesktop.missionSnapshot()';
const saved = 'Second view draft. Do not send.';

// Only traverse this isolated Electron's own children; never inspect another process tree.
function fixtureWriters(rootPid) {
  const exe = fs.realpathSync(omp), visited = new Set(), writers = [];
  function walk(pid) {
    if (visited.has(pid)) return;
    visited.add(pid);
    try {
      if (fs.readlinkSync('/proc/' + pid + '/exe') === exe) {
        const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0');
        if (args.includes('--mode') && args[args.indexOf('--mode') + 1] === 'rpc-ui') writers.push(pid);
      }
      for (const tid of fs.readdirSync('/proc/' + pid + '/task')) {
        let ids;
        try { ids = fs.readFileSync('/proc/' + pid + '/task/' + tid + '/children', 'utf8'); }
        catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        for (const id of ids.trim().split(/\s+/)) if (/^\d+$/.test(id)) walk(Number(id));
      }
    } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw e; }
  }
  walk(rootPid);
  return writers.sort((a,b)=>a-b);
}

// Genuine installed OMP, two OMP projects, one retained RPC writer, a loopback-only provider
// and a private X server. No sampled/pushed fake Mission Control records or private journals.
test('Mission Control follows a retained native run, reveals its real question, and never sends a draft', gated, async t => {
  const f = await createResumeFixture(omp);
  let display, win, secondCdp, formCdp, hold;
  t.after(async () => {
    hold?.release(); formCdp?.close(); secondCdp?.close();
    try { await win?.close(); } finally { try { await display?.close(); } finally { await f.close(); } }
  });
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'setupVersion: 3\n');
  const defaultAgent = path.join(f.env.HOME,'.omp','agent');
  fs.mkdirSync(defaultAgent,{recursive:true});
  for (const file of ['config.yml','models.yml']) fs.copyFileSync(path.join(f.agent,file),path.join(defaultAgent,file));
  const home = f.project('north'), other = await f.seedChat(f.project('south'), { title: 'South fixture', text: 'South workspace fixture' });
  display = await privateDisplay(f.root, f.env);
  win = await fixtureWindow({ ...pinnedCliEnvironment(f.root, omp, f.env), OMP_PROFILE: 'qa', GIO_USE_VFS: 'local',
    GSETTINGS_BACKEND: 'memory', DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS }, { ...display, cwd: home });
  const read = win.evaluate;
  const targets = async () => (await (await fetch('http://127.0.0.1:' + win.debugPort + '/json/list')).json());
  const chats = async () => (await targets()).filter(p => p.type === 'page' && p.url.endsWith('/desktop/features/workspace/renderer/index.html'));
  await expectPhase('disposable chat ready', () => read('!promptText.disabled && !catalogBusy && !busy'));
  const first = (await chats())[0].id, calls = f.server.completionCalls;
  hold = f.server.holdNextReply();
  await typeDraft(read, 'fixture ask form'); await click(read, '#send-prompt');
  await expectPhase('provider received first request', () => f.server.completionCalls === calls + 1);
  await hold.entered;
  await expectPhase('native owner running', () => read('connected && turnBusy && !!owner'));
  const writer = await read('owner');
  const group = '#sessions button[data-session-group=' + q(other.cwd) + ']';
  await expectPhase('second workspace listed', () => read('!!' + node(group)));
  if (await read(node(group) + '.ariaExpanded') === 'false') await click(read, group);
  await click(read, '#sessions button[data-session-id=' + q(other.id) + ']');
  const otherTarget = await expectPhase('retained second view', async () => (await chats()).find(p => p.id !== first));
  secondCdp = await connect(otherTarget.webSocketDebuggerUrl);
  const second = readWith(secondCdp);
  await expectPhase('saved chat preview active', () => second('selected?.id === ' + q(other.id) +
    ' && document.hasFocus() && !busy && !catalogBusy && !selectionProblem && !missionScopePending'));
  assert.equal(await second('connected'), false, 'opening the saved preview does not connect a writer');
  const retainedWriters = fixtureWriters(win.pid);
  assert.equal(retainedWriters.length,1,'one fixture-owned native RPC process');
  await typeDraft(second, saved);
  await click(second, '#mission-nav');
  await expectPhase('running row visible in second project', () => second('!!' + node('[data-mc-section=run] [data-mc-row]') +
    ' && document.body.classList.contains("mission-active")'));
  assert.equal(await second(node('#mission-nav') + '.getAttribute("aria-current")'), 'page');
  assert.equal(await second(node('#mission-nav-badge') + '.hidden'), true);
  await click(second, '.mc-return');
  assert.equal(await second('promptText.value'), saved);
  assert.equal(await second('connected'), false);
  for (let i = 0; i < 4; i++) {
    await click(second, '#mission-nav'); await expectPhase('dashboard reopened', () => second('missionRoot.checkVisibility()'));
    await click(second, '.mc-return');
    assert.deepEqual(fixtureWriters(win.pid),retainedWriters);
  }
  assert.equal((await chats()).length, 2);
  assert.equal(f.server.completionCalls, calls + 1, 'opening and leaving the board did not prompt the provider');
  hold.release(); hold = undefined;
  await expectPhase('pending-question badge updates while closed', () => second('!' + node('#mission-nav-badge') +
    '.hidden && ' + node('#mission-nav-badge') + '.textContent==="1"'));
  await click(second, '#mission-nav');
  const decisionSelector = '[data-mc-section=decision] [data-mc-action=reveal]';
  await expectPhase('real ask appears in inbox', () => second('!!' + node(decisionSelector) + ' && !' + node(decisionSelector) + '.disabled'));
  assert.doesNotMatch(await second(node('#mission-view') + '.innerText'), /fixture ask form|Choose a drink|example.invalid|Second view draft/);
  const row = await second('(' + snapshot + ').then(s=>s.rows.find(r=>r.kind==="decision"))');
  assert.equal(row.source, 'form');
  const absent = { id: row.id, revision: row.revision + 50 };
  const stale = await second('window.ompDesktop.missionReveal(' + q(absent) + ')');
  assert.ok(['unavailable','stale'].includes(stale.status));
  assert.equal(await second('missionRoot.checkVisibility()'), true, 'stale request did not exit the board');
  assert.ok((await second(snapshot)).rows.some(r => r.id === row.id), 'the host still identifies the second chat as active');
  await click(second, '[data-mc-filter=inbox]');
  assert.equal(await second(node('[data-mc-section=run]') + '.hidden'), true);
  await click(second, '[data-mc-filter=overview]');
  for (const width of [1366, 1024, 800, 480]) {
    await secondCdp.send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false });
    await expectPhase('all board controls fit at ' + width, () => second('innerWidth===' + width + ' && ' + node('.mc-search') +
      '.checkVisibility() && missionRoot.scrollWidth<=missionRoot.clientWidth+2 && ' +
      node(decisionSelector) + '.getBoundingClientRect().right<=innerWidth+2'));
    if (process.env.OMP_MISSION_SCREENSHOT_DIR) {
      const image = await secondCdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
      fs.writeFileSync(path.join(process.env.OMP_MISSION_SCREENSHOT_DIR, 'mission-' + width + '.png'),
        Buffer.from(image.data,'base64'), { flag:'wx', mode:0o600 });
    }
  }
  await secondCdp.send('Emulation.clearDeviceMetricsOverride');
  assert.equal(f.server.toolReceipts.length, 0);
  await click(second, decisionSelector);
  await expectPhase('reveal activates only the native owning workspace', async () =>
    !(await second(snapshot)).rows.length && (await read(snapshot)).rows.some(r => r.id === row.id))
    .catch(async e => { throw Error(e.message + '; board=' + await second(node('.mc-notice') + '.textContent') +
      ', counts=' + JSON.stringify([(await second(snapshot)).rows.length,(await read(snapshot)).rows.length])); });
  const form = await expectPhase('native form exists', async () => (await targets()).find(p => p.url.endsWith('/tools/form.html')));
  formCdp = await connect(form.webSocketDebuggerUrl);
  const field = readWith(formCdp);
  await expectPhase('reveal focused the original native form', () => field('document.hasFocus() && document.querySelector("#submit")?.disabled === false'));
  assert.match(await field(node('#fields') + '.innerText'), /Choose a drink/);
  assert.equal(await read('turnBusy && connected && owner===' + q(writer)), true);
  assert.equal(f.server.toolReceipts.length, 0, 'reveal is not an answer');
  await field('document.querySelector("input[value=coffee]").click(); setTimeout(()=>document.querySelector("#submit").click(),0);true');
  await expectPhase('one real native answer', () => f.server.toolReceipts.filter(r => r.prompt === 'fixture ask form').length === 1)
    .catch(async e => { throw Error(e.message + '; calls=' + f.server.completionCalls + ',receipts=' + JSON.stringify(f.server.toolReceipts) +
      ',turn=' + await read('JSON.stringify({turnBusy,dialogWaiting,text:turnStatus.textContent,card:document.querySelector("#turns").textContent.slice(-300)})')); });
  assert.match(f.server.toolReceipts.find(r=>r.prompt==='fixture ask form').content, /"drink":\s*"coffee"/);
  await expectPhase('settled and decision removed', async () =>
    await read('connected && !turnBusy && owner===' + q(writer)) && !(await read(snapshot)).rows.some(r => r.kind === 'decision'));
  assert.equal(f.server.completionCalls, calls + 2, 'one admitted request plus its one native tool-result follow-up');
  const retired = await read('window.ompDesktop.missionReveal(' + q({id:row.id, revision:row.revision}) + ')');
  assert.ok(['unavailable','stale'].includes(retired.status));
  assert.equal(await second('promptText.value'), saved);
  assert.equal(await second('connected'), false, 'reviewing a decision never attaches the preview');
  assert.equal((await chats()).length, 2, 'no additional workspace was created');
  assert.deepEqual(fixtureWriters(win.pid),retainedWriters, 'same sole writer for the entire reveal');
  const previousRows = (await read(snapshot)).rows;
  assert.ok(previousRows.some(r=>r.kind==='outcome'));
  // Existing Desktop profile-switch flow, with only synthetic profiles configured.
  await read("switchToProfile('default')");
  await expectPhase('default OMP profile scope verified', () => read("currentProfile().mode==='default' && !busy && !missionScopePending"));
  const newScope = await read(snapshot);
  for (const old of previousRows) {
    assert.ok(!newScope.rows.some(r => r.id === old.id), 'new profile must not expose old rows');
    const denied = await read('window.ompDesktop.missionReveal(' + q({id:old.id, revision:old.revision}) + ')');
    assert.ok(['unavailable','stale'].includes(denied.status));
  }
  assert.equal(await read(node('#mission-nav-badge') + '.hidden'),true);
});
