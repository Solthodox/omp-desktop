const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { RpcConnection } = require('../rpc-connection.cjs');
const { fixtureWindow, until } = require('./helpers/electron-window.cjs');
const { privateDisplay } = require('./helpers/private-display.cjs');
const { createResumeFixture } = require('./helpers/resume-fixture.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;
const options = { skip: !omp, timeout: 90000 };
const uiOptions = { ...options, skip: !omp || process.platform !== 'linux' || process.env.OMP_DESKTOP_UI_TEST !== '1' };
const plain = { provider: 'localfixture', id: 'test-local' };
const reasoning = { provider: 'localfixture', id: 'test-reasoning' };
const selector = model => `${model.provider}/${model.id}`;
const run = promisify(execFile);

function ready(result, model) {
  assert.equal(result.status, 'ready', result.message);
  assert.deepEqual(result.current, model);
  assert.ok(typeof result.effort === 'string' || result.effort === null);
  assert.ok(Array.isArray(result.levels) && result.levels.every(level => typeof level === 'string'));
  assert.ok(Number.isSafeInteger(result.total) && result.total >= result.models.length);
  // No provider URL, headers, credentials or unprojected picker metadata cross this surface.
  assert.deepEqual(Object.keys(result).sort(), ['current', 'effort', 'levels', 'models', 'status', 'total']);
  for (const row of result.models) assert.deepEqual(Object.keys(row).sort(), ['id', 'name', 'provider']);
  return result;
}

test('live model search and effort are session-local, survive the next reply, and cannot race its identity check', options, async t => {
  const f = await createResumeFixture(omp, { reasoningModel: reasoning.id });
  const cwd = f.project('picker'), c = new RpcConnection(omp, { cwd, profile: f.profile, mode: 'text' },
    { env: f.env, newSession: true, version: f.version });
  t.after(async () => { try { await c.stop(); } finally { await f.close(); } });
  const start = await c.start();
  const browse = ready(await c.getChatOptions('localfixture'), plain);
  for (const model of [plain, reasoning]) assert.ok(browse.models.some(row => row.provider === model.provider && row.id === model.id));
  const found = ready(await c.getChatOptions(reasoning.id), plain);
  assert.deepEqual(found.models, [{ ...reasoning, name: 'Test Reasoning' }]);
  assert.deepEqual(ready(await c.getChatOptions('no-such-fixture-model-59b4'), plain).models, []);
  assert.ok(!browse.levels.includes('high'), 'plain model should not offer high effort');
  for (const choice of [{ ...plain, id: 'MISSING_MODEL_SENTINEL' }, { effort: 'high' }, { ...reasoning, effort: 'high' }]) {
    await assert.rejects(c.setChatOption(choice));
  }
  ready(await c.getChatOptions(), plain);
  const switched = ready(await c.setChatOption(reasoning), reasoning);
  assert.ok(switched.levels.includes('high') && switched.levels.includes('low'));
  const effort = switched.effort === 'high' ? 'low' : 'high';
  assert.equal(ready(await c.setChatOption({ effort }), reasoning).effort, effort);
  assert.equal(f.server.completionCalls, 0, 'choosing options never submits a user turn');

  const events = [];
  let refused;
  c.onTurn = event => {
    events.push(event);
    // Enter at the first real settlement's identity fence, before asynchronous revalidation.
    if (event.kind === 'identity-check' && !refused) refused = Promise.allSettled([
      c.getChatOptions(), c.setChatOption(plain),
    ]);
  };
  assert.equal((await c.prompt('desktop round trip')).status, 'admitted');
  await until(() => events.some(e => e.kind === 'identity' || e.kind === 'identity-error'));
  assert.equal(events.find(e => e.kind === 'identity')?.sessionId, start.sessionId);
  assert.ok(refused, 'observed the identity check for the same chat');
  assert.deepEqual((await refused).map(outcome => outcome.status), ['rejected', 'rejected']);
  assert.equal(events.find(e => e.kind === 'result')?.status, 'completed');
  assert.ok(events.some(e => e.kind === 'message' && e.text === 'DESKTOP-ROUND-TRIP-REPLY'));
  assert.equal(f.server.lastCompletionModel, reasoning.id);
  assert.equal(ready(await c.getChatOptions(), reasoning).effort, effort);
  await c.stop();

  // Independent OMP client, same exact journal: the selection receipt isn't a renderer preference.
  const reopened = await f.cliWriter(cwd, c.sessionFile);
  const state = await reopened.command('get_state');
  assert.deepEqual([state.sessionId, state.sessionFile, state.model.provider, state.model.id],
    [start.sessionId, c.sessionFile, reasoning.provider, reasoning.id]);
  const { entries } = await reopened.command('get_entries');
  assert.equal(entries.findLast(e => e.type === 'thinking_level_change')?.thinkingLevel, effort);
  await reopened.close();
  const unrelated = await f.cliWriter(f.project('other'));
  assert.equal((await unrelated.command('get_state')).model.id, plain.id, 'selection did not replace the profile default');
});

function blocked(result) {
  assert.ok(['unavailable', 'error'].includes(result.status), `unexpected option status: ${result.status}`);
  assert.deepEqual(Object.keys(result).sort(), ['message', 'status']);
  assert.ok(result.message);
  assert.doesNotMatch(result.message, /MISSING_MODEL_SENTINEL|fixture-only|127\.0\.0\.1/);
}

test('actual Electron picker commits native selections, dismisses by keyboard, and fences busy, disconnected and replaced writers', uiOptions, async t => {
  const f = await createResumeFixture(omp, { reasoningModel: reasoning.id });
  let display, window;
  t.after(async () => { try { await window?.close(); } finally { try { await display?.close(); } finally { await f.close(); } } });
  const cwd = f.project('electron'), bin = path.join(f.env.HOME, '.local/bin');
  const saved = await f.seedChat(cwd, { text: 'seed north workspace', expectedReply: 'NORTH-SAVED-REPLY' });
  fs.appendFileSync(path.join(f.agent, 'config.yml'), 'autoResume: true\n');
  const originalBytes = fs.readFileSync(saved.file);
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(omp, path.join(bin, 'omp'));
  display = await privateDisplay(f.root, f.env);
  const env = { ...f.env, OMP_PROFILE: 'qa', PATH: `${bin}:${f.env.PATH}`, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY,
    DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS };
  window = await fixtureWindow(env, { ...display, cwd });
  const { evaluate, cdp } = window, q = JSON.stringify;
  const node = id => `document.getElementById(${q(id)})`;
  const prop = (id, expr) => evaluate(`${node(id)}.${expr}`);
  const text = id => prop(id, 'textContent');
  const enabled = id => until(() => evaluate(`!${node(id)}.disabled`));
  const click = async id => { await enabled(id); await prop(id, 'click()'); };
  const set = (id, value, event) => evaluate(`${node(id)}.value=${q(value)}; ${node(id)}.dispatchEvent(new Event(${q(event)}, {bubbles:true}))`);
  const bridge = (method, ...args) => evaluate(`window.ompDesktop[${q(method)}](...${q(args)})`);
  const inputEnv = { ...env, PATH: process.env.PATH }; // Test driver tooling, never the OMP child's PATH.
  const keys = (...names) => run('xdotool', ['key', '--clearmodifiers', ...names], { env: inputEnv, timeout: 5000 });
  const popupOpen = () => prop('model-options', "matches(':popover-open')");
  // Exercise native <select> menus, not an injected value/change handler. X input is private to this one Electron fixture.
  async function pointer(id) {
    const point = await evaluate(`(() => { const el = ${node(id)}; el.scrollIntoView({block:'nearest'});
      const r = el.getBoundingClientRect(); return {x:r.x+r.width/2, y:r.y+r.height/2}; })()`);
    for (const type of ['mousePressed', 'mouseReleased']) await cdp.send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, ...point });
  }
  async function choose(id, value) {
    const values = await evaluate(`Array.from(${node(id)}.options).filter(o => !o.disabled).map(o => o.value)`);
    const index = values.indexOf(value);
    assert.notEqual(index, -1, `expected offered ${id} choice ${value}`);
    await pointer(id);
    await keys(...(index === values.length - 1 ? ['End'] : ['Home', ...Array(index).fill('Down')]), 'Return');
  }
  await until(async () => (await text('status')).includes('OMP is available'));
  await run('xdotool', ['search', '--sync', '--onlyvisible', '--all', '--pid', String(window.pid), '--name', '^OMP Desktop$', 'windowfocus', '--sync'], { env: inputEnv, timeout: 5000 });
  await enabled('model-options-trigger');
  assert.equal(await text('connection-project'), cwd);
  assert.notEqual(await text('connection-session'), saved.id);
  assert.equal(f.server.completionCalls, 1, 'automatic connection sent no additional turn');
  assert.deepEqual(fs.readFileSync(saved.file), originalBytes, 'boot must not modify the saved conversation');
  assert.deepEqual(await f.lease(cwd, saved.id), { held: [], unknown: [] });
  const group = `document.querySelector(${q(`[data-session-group=${q(cwd)}]`)})`;
  const row = `document.querySelector(${q(`[data-session-id=${q(saved.id)}]`)})`;
  await until(() => evaluate(`Boolean(${group})`));
  await evaluate(`if (${group}.getAttribute('aria-expanded') !== 'true') ${group}.click()`);
  await evaluate(`${row}.click()`); await enabled('resume-session');
  assert.equal(await prop('model-options-trigger', 'disabled'), true, 'highlighting is read-only');
  await click('resume-session'); await enabled('model-options-trigger');
  const original = saved.id;
  assert.equal(await text('connection-session'), original);
  assert.ok((await text('turns')).includes('NORTH-SAVED-REPLY'));
  await set('prompt-text', 'unsent while searching', 'input');
  await pointer('model-options-trigger');
  await until(popupOpen); await enabled('model-choice');
  await pointer('model-search'); await cdp.send('Input.insertText', { text: 'no-such-fixture-model-59b4' });
  await until(async () => (await text('model-options-status')).includes('No matching models'));
  await keys('Escape'); await until(async () => !await popupOpen());
  assert.equal(await prop('prompt-text', 'value'), 'unsent while searching');
  assert.equal(await text('chat-model'), selector(plain));
  assert.equal(await evaluate(`document.activeElement === ${node('model-options-trigger')}`), true);
  await keys('Return'); await until(popupOpen);
  await until(() => evaluate(`document.activeElement === ${node('model-search')}`));
  await cdp.send('Input.insertText', { text: reasoning.id });
  const optionValue = q([reasoning.provider, reasoning.id]);
  await until(() => evaluate(`!${node('model-choice')}.disabled && Array.from(${node('model-choice')}.options).some(o => o.value === ${q(optionValue)})`));
  await choose('model-choice', optionValue);
  await until(async () => await text('chat-model') === selector(reasoning));
  assert.ok((await text('model-options-label')).includes(reasoning.id));
  await enabled('effort-choice');
  const effort = await prop('effort-choice', 'value') === 'high' ? 'low' : 'high';
  await choose('effort-choice', effort);
  await until(async () => (await text('model-options-label')).toLowerCase().includes(effort));
  assert.equal(await popupOpen(), true);
  await keys('Escape'); await until(async () => !await popupOpen());
  assert.equal(await text('connection-session'), original);

  const send = async message => { await enabled('prompt-text'); await set('prompt-text', message, 'input'); await click('send-prompt'); };
  const [owner] = await Promise.all([
    evaluate('new Promise(resolve => window.ompDesktop.onTurn(event => resolve(event.generation)))'), send('slow reply'),
  ]);
  await until(() => f.server.lastCompletionModel === reasoning.id);
  assert.equal(await prop('model-options-trigger', 'disabled'), true);
  blocked(await bridge('getChatOptions', owner)); blocked(await bridge('setChatOption', owner, plain));
  await click('stop-prompt'); await enabled('model-options-trigger');
  for (const choice of [{ ...reasoning, id: 'MISSING_MODEL_SENTINEL' }, { effort: 'unsupported' }, { ...plain, effort }]) {
    blocked(await bridge('setChatOption', owner, choice));
  }
  assert.equal(ready(await bridge('getChatOptions', owner), reasoning).effort, effort);
  await send('desktop round trip');
  await until(async () => (await text('turns')).includes('DESKTOP-ROUND-TRIP-REPLY'));
  await enabled('model-options-trigger');
  assert.equal(f.server.lastCompletionModel, reasoning.id);
  assert.equal(await text('connection-session'), original);
  await click('disconnect-omp');
  await until(async () => (await text('connection-status')).includes('Disconnected from OMP'));
  blocked(await bridge('getChatOptions', owner)); blocked(await bridge('setChatOption', owner, plain));
  await click('new-chat'); await enabled('model-options-trigger');
  assert.notEqual(await text('connection-session'), original);
  blocked(await bridge('getChatOptions', owner)); blocked(await bridge('setChatOption', owner, reasoning));
  assert.equal(await text('chat-model'), selector(plain));
  await send('new desktop chat');
  await until(async () => (await text('turns')).includes('NEW-DESKTOP-CHAT-REPLY'));
  assert.equal(f.server.lastCompletionModel, plain.id, 'late selection did not reach the replacement writer');
});
