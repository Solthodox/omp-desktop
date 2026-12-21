'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createComputerUseHost } = require('./host.cjs');
const { blobSizedPng } = require('../../test/helpers/png-fixture.cjs');

const PNG = blobSizedPng('computer-use-live');
const PNG_B64 = PNG.toString('base64');

function fakePi() {
  const tools = [];
  const handlers = new Map();
  return {
    pi: { registerTool: tool => tools.push(tool), on: (event, handler) => handlers.set(event, handler) },
    tools, handlers,
  };
}
function context(sessionId = 'sess-1') {
  return { agent: { kind: 'main' }, mode: 'rpc', hasUI: false, sessionManager: { getSessionId: () => sessionId } };
}
function caps() {
  const tools = ['doctor', 'list_apps', 'list_windows', 'focused_window', 'get_app_state', 'screenshot', 'click'];
  return {
    serverName: 'codex-computer-use-linux', version: '0.7.67', tools,
    fields: {
      list_windows: [], get_app_state: ['window_id', 'pid', 'max_nodes', 'max_depth', 'include_screenshot', 'verbose'],
      screenshot: ['window_id', 'pid', 'raise_window', 'full_screen', 'max_width', 'max_height', 'max_bytes', 'scale', 'format'],
      click: ['x', 'y', 'button', 'click_count', 'window_id', 'snapshot_id'],
    },
    supports: { snapshotId: true, pngScreenshot: true, screenshot: true },
  };
}
function fakeBackend() {
  const calls = [];
  const backend = {
    capabilities: caps(),
    async call(action, args) {
      calls.push({ action, args: JSON.parse(JSON.stringify(args)) });
      if (action === 'list_windows') {
        return { ok: true, capabilities: caps(), value: { backend: 'x11', windows: [{
          window_id: 41, title: 'Fixture', app_id: 'fixture', pid: 12,
          bounds: { x: 0, y: 0, width: 400, height: 300 }, focused: true, hidden: false,
        }], error: null } };
      }
      if (action === 'screenshot') {
        const cropped = Boolean(args.window_id);
        return {
          ok: true, capabilities: caps(), image: { data: PNG_B64, mimeType: 'image/png', width: 32, height: 32, bytes: PNG.length },
          value: {
            width: 32, height: 32, coordinate_width: 640, coordinate_height: 640, scale: 0.05,
            format: 'png', source: 'x11', bytes: PNG.length,
            cropped_to_window: cropped, full_screen: false,
            ...(cropped ? { window_title: 'Fixture' } : {}),
          },
        };
      }
      if (action === 'click') return { ok: true, capabilities: caps(), value: { ok: true, implemented: true, action, message: 'clicked' } };
      return { ok: true, capabilities: caps(), value: { ok: true, implemented: true, action, message: 'done' } };
    },
    async close() {},
  };
  return { backend, calls };
}

test('Desktop plugin opens a live epoch on a real live-delegation message without before_agent_start', async () => {
  const { registerComputerUse } = await import('./plugin/tool.mjs');
  const { pi, tools, handlers } = fakePi();
  const sent = [];
  const transport = {
    liveDelegation: true,
    ready: payload => sent.push(['ready', payload]),
    begin: payload => sent.push(['begin', payload]),
    end: payload => sent.push(['end', payload]),
    cancel: () => {},
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    registerAnnotations: deps => sent.push(['annotations', deps]),
    close: async () => sent.push(['close']),
  };
  const registration = registerComputerUse(pi, transport);
  assert.equal(tools.length, 1);
  assert.equal(typeof handlers.get('message_start'), 'function');
  assert.equal(sent.filter(item => item[0] === 'annotations').length, 1);
  const ctx = context();
  handlers.get('session_start')({}, ctx);
  assert.equal(registration.sessionReady, true);
  // Wrong agent, wrong custom type or attribution never opens a live epoch.
  handlers.get('message_start')({ message: { role: 'custom', customType: 'live-delegation', attribution: 'agent', display: true, content: 'x' } },
    { ...ctx, agent: { kind: 'subagent' } });
  handlers.get('message_start')({ message: { role: 'custom', customType: 'other', attribution: 'agent', display: true, content: 'x' } }, ctx);
  handlers.get('message_start')({ message: { role: 'custom', customType: 'live-delegation', attribution: 'user', display: true, content: 'x' } }, ctx);
  assert.equal(sent.some(item => item[0] === 'begin'), false);
  const liveMessage = { role: 'custom', customType: 'live-delegation', attribution: 'agent', display: true, content: 'fixture observe' };
  handlers.get('message_start')({ message: liveMessage }, ctx);
  assert.equal(registration.epoch, 1);
  assert.equal(registration.epochSource, 'live');
  assert.equal(registration.epochOpen, true);
  assert.deepEqual(sent.at(-1)[1].source, 'live');
  // A second delegation in the same autonomous turn reuses the open epoch.
  handlers.get('message_start')({ message: { ...liveMessage, content: 'second' } }, ctx);
  assert.equal(registration.epoch, 1);
  assert.equal(sent.filter(item => item[0] === 'begin').length, 1);
  // In-turn steering/revive must not reset or replace the live epoch.
  handlers.get('before_agent_start')({ reason: 'steer' }, ctx);
  handlers.get('before_agent_start')({ reason: 'revive' }, ctx);
  assert.equal(registration.epoch, 1);
  assert.equal(registration.epochSource, 'live');
  assert.equal(sent.filter(item => item[0] === 'begin').length, 1);
  handlers.get('agent_end')({}, ctx);
  assert.equal(registration.epochOpen, false);
  assert.equal(registration.epochSource, '');
  // After the turn ends a new delegation opens a new live epoch.
  handlers.get('message_start')({ message: liveMessage }, ctx);
  assert.equal(registration.epoch, 2);
  assert.equal(registration.epochSource, 'live');
  // Normal prompt epochs still increment as before.
  handlers.get('before_agent_start')({ reason: 'prompt' }, ctx);
  assert.equal(registration.epoch, 3);
  assert.equal(registration.epochSource, 'prompt');
  handlers.get('before_agent_start')({ reason: 'steer' }, ctx);
  assert.equal(registration.epoch, 4);
  handlers.get('session_switch')({}, ctx);
  assert.equal(registration.epoch, 5);
});

test('standalone CLI registration stays unchanged without Desktop annotation or live hooks', async () => {
  const { registerComputerUse } = await import('./plugin/tool.mjs');
  const { pi, tools, handlers } = fakePi();
  const transport = {
    ready() {}, begin() {}, end() {}, cancel() {},
    call: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    close: async () => {},
  };
  registerComputerUse(pi, transport);
  assert.equal(tools.length, 1);
  assert.equal(handlers.has('message_start'), false);
  assert.equal(handlers.size, 5);
});

test('controller carries live source, activity around real active.call dispatches, readiness refusal and base64-free annotation mapping', async () => {
  const { createTurnController } = await import('./plugin/controller.mjs');
  const env = fakeBackend();
  const activity = [];
  const annotations = [];
  const observations = [];
  let ready = true;
  let paintOk = true;
  const controller = createTurnController({
    env: {}, createBackend: () => env.backend,
    probeBackend: async () => ({ status: 'ready', capabilities: caps(), server: { version: '0.7.67' }, readiness: {}, limitations: [] }),
    confirm: async () => true,
    combinedConsent: true,
    sessionConsent: { isGranted: () => true, grant: () => true, revoke: () => {} },
    onActivity: event => activity.push(event),
    onObservation: event => observations.push(event),
    applyAnnotation: async payload => {
      annotations.push(payload);
      return paintOk ? { status: payload.op === 'clear' ? 'cleared' : 'shown' } : { status: 'error', message: 'ink failed' };
    },
    beforeDispatch: async info => {
      if (!ready) return false;
      return info.source === 'live';
    },
  });
  controller.beginTurn({ epoch: 1, sessionId: 'sess', mode: 'rpc', source: 'live' });
  // Screenshot observation asks no new consent (shared granted) and emits real activity for the helper dispatch.
  const screenshot = await controller.execute({
    callId: 'shot-1', epoch: 1, sessionId: 'sess', action: 'screenshot', params: { action: 'screenshot' }, context: { agentKind: 'main' },
  });
  assert.equal(screenshot.isError, undefined);
  assert.equal(env.calls.some(call => call.action === 'screenshot'), true);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].windowId, null);
  assert.equal(observations[0].image.coordinateWidth, 640);
  assert.equal(observations[0].image.coordinateHeight, 640);
  assert.deepEqual(activity.filter(item => item.callId === 'shot-1').map(item => item.active), [true, false]);
  assert.equal(activity.every(item => item.source === 'live'), true);
  const observationId = observations[0].observationId;
  // Replace annotation maps image pixels through mapPoint once and sends no pixel/base64 data.
  const painted = await controller.execute({
    callId: 'ink-1', epoch: 1, sessionId: 'sess', action: 'annotate_screen',
    params: {
      op: 'replace', observation_id: observationId,
      marks: [{ kind: 'pointer', points: [{ x: 10, y: 20 }], color: 'yellow' },
        { kind: 'note', points: [{ x: 20, y: 20 }], color: 'blue', text: 'Check here' }],
    },
    context: { agentKind: 'main' },
  });
  assert.equal(painted.isError, undefined, painted.content?.[0]?.text);
  assert.equal(annotations.length, 1);
  assert.equal(annotations[0].op, 'replace');
  assert.deepEqual(annotations[0].marks[0], { kind: 'pointer', color: 'yellow', points: [{ x: 200, y: 400 }] });
  assert.equal(annotations[0].marks[1].text, 'Check here');
  assert.equal(JSON.stringify(annotations[0]).includes(PNG_B64), false);
  // Clear works without a screenshot/observation.
  const cleared = await controller.execute({
    callId: 'ink-clear', epoch: 1, sessionId: 'sess', action: 'annotate_screen',
    params: { op: 'clear' }, context: { agentKind: 'main' },
  });
  assert.equal(cleared.isError, undefined);
  assert.equal(annotations.at(-1).op, 'clear');
  // Stale observation id is refused.
  const stale = await controller.execute({
    callId: 'ink-stale', epoch: 1, sessionId: 'sess', action: 'annotate_screen',
    params: { op: 'replace', observation_id: 'obs-999', marks: [{ kind: 'pointer', points: [{ x: 1, y: 1 }] }] },
    context: { agentKind: 'main' },
  });
  assert.equal(stale.isError, true);
  // Unavailable bar refuses before helper dispatch, and no activity is published.
  ready = false;
  const before = activity.length;
  const denied = await controller.execute({
    callId: 'shot-2', epoch: 1, sessionId: 'sess', action: 'screenshot', params: { action: 'screenshot' }, context: { agentKind: 'main' },
  });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Live assistant bar is not ready/);
  assert.equal(activity.length, before);
  // Failed paint never reports success.
  ready = true;
  const shot2 = await controller.execute({
    callId: 'shot-3', epoch: 1, sessionId: 'sess', action: 'screenshot', params: { action: 'screenshot' }, context: { agentKind: 'main' },
  });
  assert.equal(shot2.isError, undefined);
  paintOk = false;
  const failed = await controller.execute({
    callId: 'ink-fail', epoch: 1, sessionId: 'sess', action: 'annotate_screen',
    params: { op: 'replace', observation_id: observations.at(-1).observationId, marks: [{ kind: 'pointer', points: [{ x: 5, y: 5 }] }] },
    context: { agentKind: 'main' },
  });
  assert.equal(failed.isError, true);
  // Window-relative screenshots cannot anchor screen ink.
  paintOk = true;
  controller.endTurn({ epoch: 1 });
  controller.beginTurn({ epoch: 2, sessionId: 'sess', mode: 'rpc', source: 'live' });
  await controller.execute({ callId: 'lw', epoch: 2, sessionId: 'sess', action: 'list_windows', params: { action: 'list_windows' }, context: { agentKind: 'main' } });
  const cropped = await controller.execute({
    callId: 'shot-win', epoch: 2, sessionId: 'sess', action: 'screenshot', params: { action: 'screenshot', window_id: 41 }, context: { agentKind: 'main' },
  });
  assert.equal(cropped.isError, undefined);
  const relative = await controller.execute({
    callId: 'ink-win', epoch: 2, sessionId: 'sess', action: 'annotate_screen',
    params: { op: 'replace', observation_id: observations.at(-1).observationId, marks: [{ kind: 'pointer', points: [{ x: 4, y: 4 }] }] },
    context: { agentKind: 'main' },
  });
  assert.equal(relative.isError, true);
  assert.match(relative.content[0].text, /relative|full-desktop/i);
  // Non-live turns cannot use screen ink.
  controller.endTurn({ epoch: 2 });
  controller.beginTurn({ epoch: 3, sessionId: 'sess', mode: 'rpc', source: 'prompt' });
  await controller.execute({ callId: 'p-shot', epoch: 3, sessionId: 'sess', action: 'screenshot', params: { action: 'screenshot' }, context: { agentKind: 'main' } });
  const promptInk = await controller.execute({
    callId: 'p-ink', epoch: 3, sessionId: 'sess', action: 'annotate_screen',
    params: { op: 'replace', observation_id: observations.at(-1).observationId, marks: [{ kind: 'pointer', points: [{ x: 4, y: 4 }] }] },
    context: { agentKind: 'main' },
  });
  assert.equal(promptInk.isError, true);
  await controller.close();
});

async function hostSetup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp cu live host '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'controller.mjs'), `
export function createTurnController(options) {
  let turn = null, calls = 0;
  return {
    beginTurn(next) { turn = next; options.status({ state: 'ready' }); },
    async execute(req) {
      calls += 1;
      if (!turn || turn.source !== 'live' || !options.guard({ sessionId: req.sessionId, source: turn.source })) {
        return { content: [{ type: 'text', text: 'denied' }], isError: true };
      }
      if (req.action === 'annotate_screen') {
        return { content: [{ type: 'text', text: '{"ok":true,"action":"annotate_screen"}' }] };
      }
      options.onActivity({ active: true, callId: req.callId, action: req.action, label: 'click', source: 'live', sessionId: req.sessionId, epoch: req.epoch });
      options.onActivity({ active: false, callId: req.callId, action: req.action, label: 'click', source: 'live', sessionId: req.sessionId, epoch: req.epoch });
      return { content: [{ type: 'text', text: 'fixture only' }] };
    },
    async stop() { return { status: 'stopped' }; }, async release() { return { status: 'stopped' }; },
    async close() { return { status: 'closed' }; }, endTurn() {}, cancel() { return false; },
  };
}
`);
  fs.writeFileSync(path.join(dir, 'backend.mjs'), [
    'export const resolveHelper = () => ({ ok: true, source: "fixture", path: "/fixture/never" });',
    'export const sanitizeMessage = value => String(value || "safe");',
    'export function probeBackend() { throw new Error("unused"); }',
    'export function createBackend() { throw new Error("unused"); }',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'annotation.mjs'), `
export function validateAnnotationParams(raw) {
  if (!raw || raw.op === 'clear') return { ok: true, params: { op: 'clear' } };
  if (typeof raw.observation_id !== 'string' || !raw.observation_id.startsWith('obs-') || !Array.isArray(raw.marks)) {
    return { ok: false, error: 'bad annotation' };
  }
  return { ok: true, params: raw };
}
`);
  const ok = () => ({ status: 'ready', server: { version: 'fixture' }, readiness: {}, limitations: [] });
  let live = true;
  let turnActive = true;
  const activityEvents = [];
  const host = createComputerUseHost({
    platform: 'linux', env: {}, pluginDir: dir,
    probeBackend: async () => ok(), probeBackendImpl: async () => ok(),
    createBackendImpl: () => ({ call: async () => ({ content: [{ type: 'text', text: 'unused' }] }), close: async () => {} }),
  });
  t.after(async () => { try { await host.shutdown(); } catch {} });
  return { host, ok, setLive: value => { live = value; }, setTurnActive: value => { turnActive = value; },
    isLive: () => live, isTurn: () => turnActive, activityEvents, dir };
}

function hostConnection(host, setup, options = {}) {
  const child = new EventEmitter();
  const input = new PassThrough();
  const output = new PassThrough();
  child.stdio = [null, null, null, null, null, output, input];
  const frames = [];
  let remainder = '';
  output.setEncoding('utf8');
  output.on('data', chunk => {
    remainder += chunk;
    let newline;
    while ((newline = remainder.indexOf('\n')) >= 0) {
      frames.push(JSON.parse(remainder.slice(0, newline)));
      remainder = remainder.slice(newline + 1);
    }
  });
  const writer = host.openWriter({
    isCurrent: sessionId => setup.isLive() && sessionId === 'sess-1',
    isLiveAuthorized: sessionId => setup.isLive() && sessionId === 'sess-1',
    isCallTurnActive: () => setup.isTurn(),
    publishActivity: event => setup.activityEvents.push(event),
    publish: () => {},
    confirm: async () => true,
    ...options,
  });
  writer.attach(child);
  const send = frame => input.write(`${JSON.stringify(frame)}\n`);
  return { writer, child, input, frames, send };
}

function awaitFrame(frames, predicate, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const found = frames.find(predicate);
      if (found) return resolve(found);
      if (Date.now() - start > timeout) return reject(new Error('host frame timed out'));
      setTimeout(check, 5);
    };
    check();
  });
}
function until(check, timeout = 2000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const value = check();
        if (value) return resolve(value);
      } catch { /* retry */ }
      if (Date.now() - start > timeout) return reject(new Error('condition timed out'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('computer-use host accepts a live begin only with a current authorized call and forwards dispatch activity', async t => {
  const setup = await hostSetup(t);
  await setup.host.setEnabled(true);
  const c = hostConnection(setup.host, setup);
  c.send({ type: 'ready', version: 1, sessionId: 'sess-1', mode: 'rpc' });
  await until(() => c.writer.ready);
  // Unauthorized live begin disables the writer instead of granting a call turn.
  setup.setLive(false);
  c.send({ type: 'begin', epoch: 1, sessionId: 'sess-1', mode: 'rpc', source: 'live' });
  await until(() => c.writer.failed);
  assert.equal(c.writer.failed, true);
  assert.equal(setup.activityEvents.length, 0);
  // A fresh writer with authorization accepts source live and forwards activity.
  setup.setLive(true);
  const c2 = hostConnection(setup.host, setup);
  c2.send({ type: 'ready', version: 1, sessionId: 'sess-1', mode: 'rpc' });
  c2.send({ type: 'begin', epoch: 2, sessionId: 'sess-1', mode: 'rpc', source: 'live' });
  await new Promise(resolve => setTimeout(resolve, 30));
  c2.send({ type: 'call', id: 'click-1', epoch: 2, sessionId: 'sess-1', action: 'click', params: { action: 'click', observation_id: 'obs-1', x: 1, y: 1 } });
  const clicked = await awaitFrame(c2.frames, frame => frame.type === 'result' && frame.id === 'click-1');
  assert.equal(clicked.result.isError, undefined);
  assert.equal(setup.activityEvents.length, 2);
  assert.deepEqual(setup.activityEvents.map(event => [event.active, event.callId, event.label]), [
    [true, 'click-1', 'click'],
    [false, 'click-1', 'click'],
  ]);
  // Losing active call-owned turn refuses calls through the guard.
  setup.setTurnActive(false);
  c2.send({ type: 'call', id: 'click-2', epoch: 2, sessionId: 'sess-1', action: 'click', params: { action: 'click', observation_id: 'obs-1', x: 1, y: 1 } });
  const denied = await awaitFrame(c2.frames, frame => frame.type === 'result' && frame.id === 'click-2');
  assert.equal(denied.result.isError, true);
  // Authorized annotation reaches the controller branch; unauthorized annotation is refused before controller.
  setup.setTurnActive(true);
  c2.send({ type: 'call', id: 'ink-1', epoch: 2, sessionId: 'sess-1', action: 'annotate_screen',
    params: { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: 1, y: 1 }] }] } });
  const ink = await awaitFrame(c2.frames, frame => frame.type === 'result' && frame.id === 'ink-1');
  assert.equal(ink.result.isError, undefined);
  setup.setLive(false);
  c2.send({ type: 'call', id: 'ink-2', epoch: 2, sessionId: 'sess-1', action: 'annotate_screen', params: { op: 'clear' } });
  const deniedInk = await awaitFrame(c2.frames, frame => frame.type === 'result' && frame.id === 'ink-2');
  assert.equal(deniedInk.result.isError, true);
  assert.match(deniedInk.result.content[0].text, /refused/i);
  // Malformed annotation parameters are rejected without disabling the writer.
  setup.setLive(true);
  c2.send({ type: 'call', id: 'ink-3', epoch: 2, sessionId: 'sess-1', action: 'annotate_screen', params: { op: 'replace', observation_id: 'bad', marks: [] } });
  const badInk = await awaitFrame(c2.frames, frame => frame.type === 'result' && frame.id === 'ink-3');
  assert.equal(badInk.result.isError, true);
  assert.equal(c2.writer.failed, false);
});
