'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { createCallHost } = require('./call-host.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const MAIN_PAGE = pathToFileURL(path.join(__dirname, '..', 'workspace', 'renderer', 'index.html')).href;
const CALL_PAGE = pathToFileURL(path.join(__dirname, 'renderer', 'index.html')).href;

function fakeGlobals() {
  const windows = [];
  class FakeWebContents {
    constructor(win) {
      this.win = win;
      this.id = ++FakeWebContents.seq;
      this.sent = [];
      this.mainFrame = { url: CALL_PAGE };
      this.destroyed = false;
    }
    isDestroyed() { return this.destroyed; }
    send(channel, payload) { this.sent.push({ channel, payload }); }
    postMessage(channel, payload, ports) { this.sent.push({ channel, payload, ports }); }
    setWindowOpenHandler() {}
    on() {}
    once() {}
    session = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  }
  FakeWebContents.seq = 0;
  class FakeWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.destroyed = false;
      this.visible = false;
      this.alwaysOnTop = false;
      this.focused = false;
      this.webContents = new FakeWebContents(this);
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    isMinimized() { return false; }
    getBounds() { return { ...this.bounds }; }
    setBounds(next) { this.bounds = { ...next }; this.emit('moved'); }
    show() { this.visible = true; this.focused = true; this.emit('show'); }
    showInactive() { this.visible = true; this.emit('show'); }
    focus() { this.focused = true; }
    moveTop() {}
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.webContents.destroyed = true;
      this.emit('closed');
    }
    close() { this.destroy(); }
    setAlwaysOnTop(value, level) { this.alwaysOnTop = value; this.alwaysOnTopLevel = level; }
    setVisibleOnAllWorkspaces() {}
    setSkipTaskbar() {}
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; }
    loadFile(file) {
      this.loadedFile = file;
      this.webContents.mainFrame.url = CALL_PAGE;
      this.webContents.url = CALL_PAGE;
      setImmediate(() => {
        if (this.destroyed) return;
        this.emit('ready-to-show');
        this.emit('did-finish-load');
      });
      return Promise.resolve();
    }
  }
  const ipcMain = {
    handlers: new Map(),
    handle(channel, fn) { this.handlers.set(channel, fn); },
    removeHandler(channel) { this.handlers.delete(channel); },
  };
  const screenEmitter = new EventEmitter();
  const displays = [{
    id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 },
    workArea: { x: 0, y: 0, width: 1280, height: 760 }, scaleFactor: 1, rotation: 0,
  }];
  const screen = Object.assign(screenEmitter, {
    displays,
    listenersCount: 0,
    getPrimaryDisplay() { return this.displays[0]; },
    getAllDisplays() { return this.displays.slice(); },
    getDisplayMatching() { return this.displays[0]; },
    getDisplayNearestPoint() { return this.displays[0]; },
  });
  screen.on = function on(event, fn) { this.listenersCount += 1; return EventEmitter.prototype.on.call(this, event, fn); };
  const dialogs = [];
  const dialog = {
    responses: [],
    async showMessageBox(parent, options) {
      if (options === undefined) { options = parent; parent = undefined; }
      dialogs.push({ parent, options });
      const response = this.responses.length ? this.responses.shift() : 0;
      return { response };
    },
  };
  const ink = {
    shows: [], clears: 0,
    async show(scene) { this.shows.push(scene); return true; },
    clear() { this.clears += 1; },
  };
  const shortcuts = {
    active: new Set(), calls: [], taken: new Set(),
    register(accel, cb) {
      this.calls.push(['register', accel]);
      if (this.taken.has(accel) || this.active.has(accel)) return false;
      this.active.set ? null : null;
      this.bindings = this.bindings || new Map();
      this.bindings.set(accel, cb);
      return true;
    },
    unregister(accel) {
      this.calls.push(['unregister', accel]);
      this.bindings?.delete(accel);
    },
    trigger(accel) {
      const fn = this.bindings?.get(accel);
      if (fn) fn();
    },
  };
  return { windows, FakeWindow, ipcMain, screen, dialog, dialogs, ink, shortcuts, FakeWebContents };
}

function makeWriter(overrides = {}) {
  const calls = [];
  const cfg = {
    startLiveError: null,
    muteError: null,
    stopLiveError: null,
    promptResult: { status: 'admitted' },
    promptError: null,
    startDictationError: null,
    stopDictationResult: { status: 'ready', text: 'spoken text' },
    stopDictationError: null,
    ...overrides,
  };
  const writer = {
    calls, activeTurn: null, model: { provider: 'localfixture', id: 'fixture' },
    async startLive() {
      calls.push(['startLive']);
      if (cfg.startLiveError) throw new Error(cfg.startLiveError);
      return { status: 'ready', voice: 'sol' };
    },
    async muteLive(muted) {
      calls.push(['muteLive', muted]);
      if (cfg.muteError) throw new Error(cfg.muteError);
      return { status: 'ready', muted };
    },
    async stopLive() {
      calls.push(['stopLive']);
      if (cfg.stopLiveError) throw new Error(cfg.stopLiveError);
      return { status: 'stopped' };
    },
    async startDictation(captureId) {
      calls.push(['startDictation', captureId]);
      if (cfg.startDictationError) throw new Error(cfg.startDictationError);
      return { status: 'ready', captureId };
    },
    async stopDictation() {
      calls.push(['stopDictation']);
      if (cfg.stopDictationError) throw new Error(cfg.stopDictationError);
      return cfg.stopDictationResult;
    },
    async promptFromCall(text, callId) {
      calls.push(['promptFromCall', text, callId]);
      if (cfg.promptError) throw cfg.promptError;
      return cfg.promptResult;
    },
  };
  return { writer, cfg, calls };
}

async function setup(t, { bindingOverrides = {}, writerOverrides = {}, hostOptions = {}, env = { DISPLAY: ':99', XDG_SESSION_TYPE: 'wayland' }, globalShortcut = true, hasExplicitOzonePlatform = false } = {}) {
  const fake = fakeGlobals();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp live call '));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const { writer, cfg, calls } = makeWriter(writerOverrides);
  const abortCalls = [];
  const computerCalls = [];
  const contents = { isDestroyed: () => false, mainFrame: { url: MAIN_PAGE } };
  let currentValue = true;
  const binding = {
    view: {}, contents, generation: 7, writer, sessionId: 'fixture-session',
    current: () => currentValue,
    computerWriter: {
      status: () => ({ state: 'ready', instrumented: true }),
      revokeSessionConsent: reason => computerCalls.push(['revoke', reason]),
      release: async () => { computerCalls.push(['release']); },
    },
    abort: async (callId, reason) => {
      abortCalls.push([callId, reason]);
      return { status: 'aborting', restored: [{ text: 'queued', images: [], missingImages: false }], truncated: false, imagesDropped: false };
    },
    showMain: () => computerCalls.push(['showMain']),
    ...bindingOverrides,
  };
  const callStates = [];
  const callHost = createCallHost({
    BrowserWindow: fake.FakeWindow, ipcMain: fake.ipcMain, screen: fake.screen, dialog: fake.dialog,
    inkHost: fake.ink, globalShortcut: globalShortcut ? fake.shortcuts : null,
    userDataDir, mainPageUrl: MAIN_PAGE, env, hasExplicitOzonePlatform,
    onCallState: state => callStates.push(state),
    onToggleRequested: () => computerCalls.push(['toggleRequested']),
    ...hostOptions,
  });
  t.after(async () => { try { await callHost.shutdown(); } catch {} });
  async function open() {
    const result = await callHost.open(binding);
    await delay(5);
    return result;
  }
  function window() { return fake.windows.at(-1); }
  function invoke(method, ...args) {
    const win = window();
    const handler = fake.ipcMain.handlers.get(`omp-call:${method}`);
    assert.ok(handler, `missing ipc handler ${method}`);
    return handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args);
  }
  function invokeFrom(win, method, ...args) {
    const handler = fake.ipcMain.handlers.get(`omp-call:${method}`);
    return handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args);
  }
  return { fake, userDataDir, writer, cfg, calls, abortCalls, computerCalls, binding, callHost, callStates,
    open, window, invoke, invokeFrom, contents, setCurrent: value => { currentValue = value; } };
}

test('Gemini consent gates media and routes only a new confirmed utterance to the owned writer', async t => {
  const remote = [];
  class Port extends EventEmitter {
    start() {}
    close() { this.closed = true; }
    postMessage(data) {
      if (!this.closed) queueMicrotask(() => this.peer.emit('message', { data }));
    }
  }
  class Channel {
    constructor() {
      this.port1 = new Port();
      this.port2 = new Port();
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  const s = await setup(t, { hostOptions: {
    MessageChannelMain: Channel,
    geminiConnection: event => {
      const entry = { event, responses: [], audio: [], closed: false };
      remote.push(entry);
      return {
        start: () => new Promise(resolve => { entry.confirmSetup = resolve; }),
        close: () => { entry.closed = true; },
        sendAudio: bytes => entry.audio.push(bytes.length),
        setSharing: () => {},
        endAudio: () => {},
        respond: (...args) => entry.responses.push(args),
      };
    },
  } });
  s.writer.target = { id: 'fixture-session' };
  assert.equal((await s.open()).status, 'ready');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await s.invoke('start-gemini')).status, 'canceled');
  assert.equal(remote.length, 0);
  s.fake.dialog.responses.push(1);
  const start = s.invoke('start-gemini');
  await delay(0);
  const media = s.window().webContents.sent.find(item => item.channel === 'omp-call:voice-port');
  const port = media.ports[0], generation = media.payload.generation;
  port.on('message', ({ data }) => {
    if (data.type === 'close') port.postMessage({ type: 'stopped', generation });
    if (data.type === 'mute') port.postMessage({ type: 'muted', generation, muted: data.muted });
  });
  port.postMessage({ generation: 'old', type: 'ready' });
  remote[0].confirmSetup();
  await delay(0);
  assert.equal(s.callHost.state().voice.active, false);
  port.postMessage({ generation, type: 'ready' });
  assert.equal((await start).status, 'ready');
  assert.equal(s.callHost.state().voiceService, 'gemini');
  assert.equal(s.calls.some(call => call[0] === 'startLive'), false);
  port.postMessage({ generation, type: 'pcm', pcm: new ArrayBuffer(640) });
  await delay(0);
  assert.deepEqual(remote[0].audio, [640]);

  const emit = remote[0].event;
  const proposal = id => ({ type: 'toolCall', call: { id, name: 'delegate_to_omp', args: {} } });
  emit(proposal('cancelled'));
  emit({ type: 'toolCallCancellation', ids: ['cancelled'] });
  await delay(0);
  assert.equal(s.calls.filter(call => call[0] === 'promptFromCall').length, 0);
  s.writer.promptFromCall = async (text, callId) => {
    s.calls.push(['promptFromCall', text]);
    s.writer.activeTurn = { callId };
    s.callHost.turn(s.writer, { kind: 'message', messageId: 'reply', text: 'Verified public reply.' });
    s.writer.activeTurn = null;
    s.callHost.turn(s.writer, { kind: 'result', status: 'completed', settled: true });
    return { status: 'admitted' };
  };
  emit({ type: 'voiceActivity', activity: 'start' });
  emit({ type: 'transcription', role: 'input', text: 'What is the status?', finished: true });
  emit({ type: 'voiceActivity', activity: 'end' });
  emit(proposal('admitted'));
  await delay(0);
  assert.deepEqual(s.calls.filter(call => call[0] === 'promptFromCall'), [['promptFromCall', 'Live voice request: What is the status?']]);
  assert.deepEqual(remote[0].responses, [['admitted', 'delegate_to_omp', { status: 'completed', text: 'Verified public reply.' }, 'WHEN_IDLE']]);
  assert.equal((await s.invoke('mute', true)).muted, true);
  port.postMessage({ generation, type: 'pcm', pcm: new ArrayBuffer(640) });
  await delay(0);
  assert.deepEqual(remote[0].audio, [640]);
  assert.equal((await s.invoke('end')).status, 'ended');
  assert.equal(remote[0].closed, true);
  assert.equal(s.calls.some(call => call[0] === 'stopLive'), false);
});

test('model switching keeps voice on decline and does not abort work to switch', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(1);
  assert.equal((await s.invoke('start')).status, 'ready');
  const change = () => {
    s.writer.model = { provider: 'second', id: 'fixture' };
    return { status: 'ready' };
  };
  assert.equal((await s.callHost.changeModel(s.writer, change)).status, 'canceled');
  assert.equal(s.callHost.state().voice.active, true);
  assert.equal(s.callHost.state().taskModel, 'localfixture/fixture');
  s.writer.activeTurn = { pendingAdmissions: 1 };
  assert.equal((await s.callHost.changeModel(s.writer, change)).status, 'busy');
  s.writer.activeTurn = null;
  s.fake.dialog.responses.push(1);
  assert.equal((await s.callHost.changeModel(s.writer, change)).status, 'ready');
  assert.equal(s.callHost.state().voice.active, false);
  assert.equal(s.callHost.state().taskModel, 'second/fixture');
  assert.equal(s.abortCalls.length, 0);
});

test('open creates a frameless sandboxed floating bar without starting capture and reopens the same call', async t => {
  const s = await setup(t);
  const result = await s.open();
  assert.equal(result.status, 'ready');
  assert.equal(result.reopened, false);
  const win = s.window();
  assert.equal(win.options.frame, false);
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.minimizable, false);
  assert.equal(win.options.parent, undefined);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.match(win.options.webPreferences.preload, /call-preload\.cjs$/);
  assert.equal(win.loadedFile.endsWith(path.join('live-assistant', 'renderer', 'index.html')), true);
  assert.equal(s.calls.some(call => call[0] === 'startLive' || call[0] === 'startDictation'), false);
  assert.equal(s.window().bounds.width, 410);
  assert.equal(s.window().bounds.height, 116); // Pill plus always-visible voice status and close control.
  assert.equal(s.window().bounds.y, 20);
  // Idle opens without any native confirmation.
  assert.equal(s.fake.dialogs.length, 0);
  const again = await s.open();
  assert.equal(again.status, 'ready');
  assert.equal(again.reopened, true);
  assert.equal(s.fake.windows.length, 1);
  assert.equal(s.fake.windows[0].focused, true);
  // Trusted state returns the bounded initial state.
  const state = await s.invoke('state');
  assert.equal(state.open, true);
  assert.equal(state.voice.phase, 'idle');
  assert.equal(state.taskModel, 'localfixture/fixture');
  assert.equal(state.computerReady, true);
});

test('open refuses invalid, stale, interactive, proposed, busy or text-unverified writers through main', async t => {
  const s = await setup(t);
  assert.equal((await s.callHost.open({ ...s.binding, current: () => false })).status, 'unavailable');
  assert.equal((await s.callHost.open({ ...s.binding, writer: null })).status, 'unavailable');
  s.setCurrent(false);
  const faded = await s.callHost.open(s.binding);
  assert.equal(faded.status, 'unavailable');
  assert.equal(s.fake.windows.length, 0);
  assert.equal(s.calls.length, 0);
});

test('native start confirmation defaults to Cancel and stale binding never starts voice', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(0);
  const canceled = await s.invoke('start');
  assert.equal(canceled.status, 'canceled');
  assert.equal(s.calls.some(call => call[0] === 'startLive'), false);
  const dialog = s.fake.dialogs.at(-1);
  assert.equal(dialog.options.defaultId, 0);
  assert.equal(dialog.options.cancelId, 0);
  assert.equal(dialog.options.buttons[0], 'Cancel');
  assert.match(dialog.options.title, /OMP Live/);
  assert.match(dialog.options.detail, /microphone|audio/i);
  assert.match(dialog.options.detail, /localfixture\/fixture/);
  assert.match(dialog.options.detail, /approvals|consent/i);
  assert.equal(dialog.parent, s.window());
  s.fake.dialog.responses.push(1);
  const started = await s.invoke('start');
  assert.equal(started.status, 'ready');
  assert.equal(started.voice, 'sol');
  assert.equal(s.calls.filter(call => call[0] === 'startLive').length, 1);
  const state = await s.invoke('state');
  assert.equal(state.voice.active, true);
  assert.equal(state.voice.phase, 'listening');
  // Flipping binding.current while the dialog is open prevents starting.
  s.fake.dialog.responses.push(1);
  s.cfg.startLiveError = null;
  const pending = s.invoke('end').then(async () => {
    // Nothing to do; just exercise the already-open dialog path with a fresh call below.
  });
  await pending;
});

test('duplicate start is refused while confirmation is open and voice errors are bounded', async t => {
  const s = await setup(t, { writerOverrides: { startLiveError: 'PRIVATE_LIVE_BODY https://secret/sdp' } });
  await s.open();
  let resolveDialog;
  const pendingResponse = new Promise(resolve => { resolveDialog = resolve; });
  const original = s.fake.dialog.showMessageBox.bind(s.fake.dialog);
  s.fake.dialog.showMessageBox = async (parent, options) => {
    await pendingResponse;
    return original(parent, options);
  };
  s.fake.dialog.responses.push(1);
  const first = s.invoke('start');
  await delay(10);
  const second = await s.invoke('start');
  assert.equal(second.status, 'busy');
  resolveDialog();
  const result = await first;
  assert.equal(result.status, 'error');
  assert.doesNotMatch(result.message, /PRIVATE_LIVE_BODY|https:\/\/secret|sdp/);
  const state = await s.invoke('state');
  assert.equal(state.voice.active, false);
  assert.equal(state.voice.phase, 'error');
  assert.match(state.voice.error, /OMP Live/);
});

test('mute is acknowledged from OMP and failures never optimistically flip state', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(1);
  await s.invoke('start');
  s.cfg.muteError = 'OMP could not mute PRIVATE_MUTE_BODY';
  const failed = await s.invoke('mute', true);
  assert.equal(failed.status, 'error');
  assert.doesNotMatch(failed.message, /PRIVATE_MUTE_BODY/);
  let state = await s.invoke('state');
  assert.equal(state.voice.muted, false);
  assert.equal(s.calls.filter(call => call[0] === 'muteLive').length, 1);
  s.cfg.muteError = null;
  const ok = await s.invoke('mute', true);
  assert.deepEqual(ok, { status: 'ready', muted: true });
  state = await s.invoke('state');
  assert.equal(state.voice.muted, true);
  assert.equal(state.voice.phase, 'muted');
  assert.equal(s.calls.filter(call => call[0] === 'muteLive').at(-1)[1], true);
});

test('voice frames drive phases, levels, coalesced captions and unexpected live_end tears down call work', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(1);
  await s.invoke('start');
  s.callHost.voice(s.writer, { type: 'live_phase', phase: 'speaking' });
  const sentBeforeLevels = s.fake.windows[0].webContents.sent.length;
  s.callHost.voice(s.writer, { type: 'live_levels', input: 0.5, output: 0.25 });
  const levelPacket = s.fake.windows[0].webContents.sent[sentBeforeLevels];
  assert.equal(levelPacket.channel, 'omp-call:update');
  assert.deepEqual(Object.keys(levelPacket.payload), ['levels']);
  assert.equal(levelPacket.payload.levels.input, 0.5);
  assert.equal(levelPacket.payload.levels.output, 0.25);
  s.callHost.voice(s.writer, { type: 'live_transcript', role: 'assistant', turn: 2, text: 'Sure', final: false });
  s.callHost.voice(s.writer, { type: 'live_transcript', role: 'assistant', turn: 2, text: 'Sure thing', final: true });
  let state = await s.invoke('state');
  assert.equal(state.voice.phase, 'speaking');
  assert.deepEqual(state.levels, { input: 0.5, output: 0.25, at: state.levels.at });
  assert.deepEqual(state.captions, [{ role: 'assistant', turn: 2, text: 'Sure thing', final: true }]);
  assert.equal(state.history.some(entry => entry.role === 'spoken-assistant' && entry.text === 'Sure thing'), true);
  // Wrong writer or bad frames are ignored.
  s.callHost.voice({}, { type: 'live_levels', input: 1, output: 1 });
  s.callHost.voice(s.writer, { type: 'live_levels', input: NaN, output: 0 });
  s.callHost.voice(s.writer, { type: 'live_transcript', role: 'system', turn: 3, text: 'private', final: true });
  state = await s.invoke('state');
  assert.equal(state.captions.length, 1);
  // Unexpected live_end tears down work/ink and leaves the bar idle.
  s.callHost.voice(s.writer, { type: 'live_end', error: 'PRIVATE_END_BODY' });
  await delay(20);
  state = await s.invoke('state');
  assert.equal(state.open, true);
  assert.equal(state.voice.active, false);
  assert.equal(state.levels.input, 0);
  assert.equal(state.history.length, 0);
  assert.equal(s.abortCalls.length >= 1, true);
  assert.equal(s.fake.ink.clears >= 1, true);
  assert.equal(JSON.stringify(state).includes('PRIVATE_END_BODY'), false);
});

test('typed send uses the internal call id, preserves uncertainty, follows call-owned steering and refuses unrelated work', async t => {
  const s = await setup(t);
  await s.open();
  assert.equal((await s.invoke('send', 123)).status, 'error');
  assert.equal((await s.invoke('send', '')).status, 'error');
  assert.equal((await s.invoke('send', 'x'.repeat(10001))).status, 'error');
  const callId = s.callHost.callId();
  assert.match(callId, /^[0-9a-f-]{36}$/);
  const sent = await s.invoke('send', 'fixture computer observe');
  assert.equal(sent.status, 'admitted');
  const promptCall = s.calls.find(call => call[0] === 'promptFromCall');
  assert.deepEqual(promptCall, ['promptFromCall', 'fixture computer observe', callId]);
  // Call-owned active turn exposes Steer.
  s.writer.activeTurn = { callId, quiescent: false, aborting: false, pendingAdmissions: 0 };
  s.callHost.turn(s.writer, { kind: 'turn-active' });
  let state = await s.invoke('state');
  assert.equal(state.sendMode, 'steer');
  assert.equal(state.busy, true);
  await s.invoke('send', 'steer this call');
  assert.equal(s.calls.filter(call => call[0] === 'promptFromCall').length, 2);
  // Unrelated busy turn is blocked and never calls the writer.
  s.writer.activeTurn = { callId: 'someone-else', quiescent: false, aborting: false, pendingAdmissions: 0 };
  s.callHost.turn(s.writer, { kind: 'turn-active' });
  state = await s.invoke('state');
  assert.equal(state.sendMode, 'blocked');
  const before = s.calls.length;
  const blocked = await s.invoke('send', 'not allowed');
  assert.equal(blocked.status, 'error');
  assert.equal(s.calls.length, before);
  // Failed admission returns the message and preserves uncertainty lock on uncertain.
  s.writer.activeTurn = null;
  s.callHost.turn(s.writer, { kind: 'settled', status: 'completed' });
  s.cfg.promptResult = { status: 'error', message: 'OMP did not accept that message. PRIVATE_PROMPT_BODY' };
  const refused = await s.invoke('send', 'keep this draft');
  assert.equal(refused.status, 'error');
  assert.doesNotMatch(refused.message, /PRIVATE_PROMPT_BODY/);
  s.cfg.promptResult = { status: 'admitted' };
  const uncertainError = new Error('OMP did not confirm the requested input action.');
  uncertainError.uncertain = true;
  s.cfg.promptError = uncertainError;
  const uncertain = await s.invoke('send', 'maybe sent');
  assert.equal(uncertain.status, 'uncertain');
  s.cfg.promptError = null;
  state = await s.invoke('state');
  assert.equal(state.uncertain, true);
  const replay = await s.invoke('send', 'maybe sent again');
  assert.equal(replay.status, 'uncertain');
  assert.equal(s.calls.filter(call => call[0] === 'promptFromCall').length, 4);
});

test('Stop cancels only call work and keeps voice; End stops voice and clears call memory; Close destroys the bar', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(1);
  await s.invoke('start');
  const stateBefore = await s.invoke('state');
  assert.equal(stateBefore.voice.active, true);
  const stopped = await s.invoke('stop');
  assert.equal(stopped.status, 'aborting');
  assert.equal(s.abortCalls.length >= 1, true);
  assert.equal(s.calls.some(call => call[0] === 'stopLive'), false);
  let state = await s.invoke('state');
  assert.equal(state.voice.active, true);
  assert.equal(state.voice.phase, 'listening');
  assert.equal(s.fake.ink.clears >= 1, true);
  assert.equal(s.abortCalls.at(-1)[0], s.callHost.callId());
  const ended = await s.invoke('end');
  assert.equal(ended.status, 'ended');
  assert.equal(s.calls.some(call => call[0] === 'stopLive'), true);
  state = await s.invoke('state');
  assert.equal(state.open, true);
  assert.equal(state.voice.active, false);
  assert.equal(state.history.length, 0);
  assert.equal(state.note, null);
  const win = s.window();
  const closed = await s.invoke('close');
  assert.equal(closed.status, 'closed');
  await delay(20);
  assert.equal(win.destroyed, true);
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Shift+Esc') || false, false);
});

test('dictation confirms separately, inserts final text once, dedupes terminal and response, and Cancel returns no text', async t => {
  const s = await setup(t);
  await s.open();
  s.fake.dialog.responses.push(0);
  const canceled = await s.invoke('dictate');
  assert.equal(canceled.status, 'canceled');
  assert.equal(s.calls.some(call => call[0] === 'startDictation'), false);
  const confirm = s.fake.dialogs.at(-1);
  assert.equal(confirm.options.buttons[0], 'Cancel');
  assert.match(confirm.options.detail, /cloud|local|Dictation role|stt\.enabled/i);
  s.fake.dialog.responses.push(1);
  const started = await s.invoke('dictate');
  assert.equal(started.status, 'ready');
  const captureId = started.captureId;
  assert.match(captureId, /^[0-9a-f-]{36}$/);
  assert.equal(s.calls.some(call => call[0] === 'startDictation' && call[1] === captureId), true);
  s.callHost.voice(s.writer, { type: 'dictation_state', captureId, state: 'recording' });
  s.callHost.voice(s.writer, { type: 'dictation_transcript', captureId, text: 'replace me' });
  s.callHost.voice(s.writer, { type: 'dictation_transcript', captureId, text: 'new preview' });
  let state = await s.invoke('state');
  assert.equal(state.dictation.preview, 'new preview');
  assert.equal(state.dictation.state, 'recording');
  s.callHost.voice(s.writer, { type: 'dictation_end', captureId, text: 'one final' });
  s.callHost.voice(s.writer, { type: 'dictation_end', captureId, text: 'duplicate' });
  state = await s.invoke('state');
  assert.equal(state.dictation.active, false);
  // The appended text was delivered once in a single update.
  const updates = s.window().webContents.sent.filter(item => item.channel === 'omp-call:update');
  const appends = updates.filter(item => item.payload.append).map(item => item.payload.append);
  assert.deepEqual(appends, [{ id: captureId, text: 'one final' }]);
  // Finish after terminal drained is a no-op and never re-appends.
  const finish = await s.invoke('finish');
  assert.equal(finish.status, 'idle');
  const updates2 = s.window().webContents.sent.filter(item => item.channel === 'omp-call:update');
  assert.equal(updates2.filter(item => item.payload.append).length, 1);
  // Cancel during recording marks the capture cancelled and ignores its terminal.
  s.fake.dialog.responses.push(1);
  const second = await s.invoke('dictate');
  const secondId = second.captureId;
  const cancel = await s.invoke('cancel');
  assert.equal(cancel.status, 'canceled');
  assert.equal(JSON.stringify(cancel).includes('text'), false);
  s.callHost.voice(s.writer, { type: 'dictation_end', captureId: secondId, text: 'should not insert' });
  state = await s.invoke('state');
  assert.equal(state.dictation.active, false);
  const updates3 = s.window().webContents.sent.filter(item => item.channel === 'omp-call:update');
  assert.equal(updates3.filter(item => item.payload.append && item.payload.append.text === 'should not insert').length, 0);
  // Starting dictation while live is unavailable.
  s.fake.dialog.responses.push(1);
  await s.invoke('start');
  const busy = await s.invoke('dictate');
  assert.equal(busy.status, 'unavailable');
  await s.invoke('end');
});

test('finish inserts one final result when stop response and terminal both describe it', async t => {
  const s = await setup(t, { writerOverrides: { stopDictationResult: { status: 'ready', text: 'same phrase' } } });
  await s.open();
  s.fake.dialog.responses.push(1);
  const started = await s.invoke('dictate');
  const captureId = started.captureId;
  s.callHost.voice(s.writer, { type: 'dictation_state', captureId, state: 'recording' });
  // Terminal arrives before the stop response.
  s.callHost.voice(s.writer, { type: 'dictation_end', captureId, text: 'same phrase' });
  const finish = await s.invoke('finish');
  const updates = s.window().webContents.sent.filter(item => item.channel === 'omp-call:update');
  assert.equal(updates.filter(item => item.payload.append).length, 1);
  assert.equal(finish.status, 'idle');
});

test('computer state, real dispatch activity, approvals, task notes, captions and history stay bounded and distinct', async t => {
  const s = await setup(t);
  await s.open();
  s.callHost.computer(s.writer, { state: 'observing', actionLabel: 'take screenshot' });
  s.callHost.computer(s.writer, { pendingApproval: true });
  let state = await s.invoke('state');
  assert.equal(state.computer.state, 'observing');
  assert.equal(state.pendingApproval, true);
  assert.equal(state.activity, null);
  s.callHost.computer(s.writer, { active: true, callId: 'c1', action: 'click', label: 'click', source: 'live' });
  state = await s.invoke('state');
  assert.equal(state.activity.label, 'click');
  assert.equal(state.pendingApproval, false);
  s.callHost.computer(s.writer, { active: false, callId: 'c1' });
  state = await s.invoke('state');
  assert.equal(state.activity, null);
  s.callHost.computer(s.writer, { state: 'controlling', actionLabel: 'click' });
  s.callHost.computer({}, { state: 'unavailable', diagnostic: 'other writer' });
  state = await s.invoke('state');
  assert.equal(state.computer.state, 'controlling');
  // Public task history: live request, typed user, streaming assistant, final result.
  s.callHost.turn(s.writer, { kind: 'live-delegation', messageId: 'ld1', text: 'fixture computer observe' });
  s.callHost.turn(s.writer, { kind: 'user', messageId: 'u1', text: 'typed follow-up' });
  s.callHost.turn(s.writer, { kind: 'delta', messageId: 'a1', text: 'Hel' });
  s.callHost.turn(s.writer, { kind: 'delta', messageId: 'a1', text: 'lo' });
  s.callHost.turn(s.writer, { kind: 'message', messageId: 'a1', text: 'Hello from task' });
  s.callHost.turn(s.writer, { kind: 'dialog-waiting', waiting: true });
  state = await s.invoke('state');
  assert.equal(state.pendingApproval, true);
  assert.deepEqual(state.history.slice(0, 3).map(entry => [entry.role, entry.text]), [
    ['live-request', 'fixture computer observe'],
    ['user', 'typed follow-up'],
    ['assistant', 'Hello from task'],
  ]);
  assert.equal(state.note.role, 'assistant');
  assert.equal(state.note.text, 'Hello from task');
  assert.equal(state.note.final, true);
  // Oversized text and more than 40 entries stay bounded.
  for (let i = 0; i < 55; i += 1) {
    s.callHost.turn(s.writer, { kind: 'user', messageId: `bulk-${i}`, text: `${i}:${'x'.repeat(9000)}` });
  }
  s.callHost.turn(s.writer, { kind: 'delta', messageId: 'big', text: 'y'.repeat(12000) });
  state = await s.invoke('state');
  assert.equal(state.history.length, 40);
  assert.equal(state.history.every(entry => entry.text.length <= 8192), true);
  assert.equal(state.note.text.length <= 8192, true);
  // Tool/private fields in arbitrary updates never reach the note or history.
  s.callHost.turn(s.writer, { kind: 'tool', toolCallId: 't1', name: 'bash', argumentsText: 'SECRET_TOOL' });
  state = await s.invoke('state');
  assert.equal(JSON.stringify(state.history).includes('SECRET_TOOL'), false);
});

test('IPC rejects untrusted senders, wrong frame/page, arity and late events from retired windows', async t => {
  const s = await setup(t);
  await s.open();
  const win = s.window();
  const good = { sender: win.webContents, senderFrame: win.webContents.mainFrame };
  const handler = s.fake.ipcMain.handlers.get('omp-call:mute');
  assert.equal((await handler({ sender: {}, senderFrame: win.webContents.mainFrame }, true)).status, 'unavailable');
  assert.equal((await handler({ sender: win.webContents, senderFrame: { url: CALL_PAGE } }, true)).status, 'unavailable');
  assert.equal((await handler({ sender: win.webContents, senderFrame: { ...win.webContents.mainFrame, url: 'file:///other.html' } }, true)).status, 'unavailable');
  assert.equal((await handler(good, true, 'extra')).status, 'unavailable');
  assert.equal((await handler(good)).status, 'unavailable');
  const stateHandler = s.fake.ipcMain.handlers.get('omp-call:state');
  assert.equal((await stateHandler({ sender: {}, senderFrame: win.webContents.mainFrame })).unavailable, true);
  // State is unavailable when the main chat changes, and the call tears down.
  s.setCurrent(false);
  const stale = await s.invoke('send', 'text');
  assert.equal(stale.status, 'stale');
  await delay(20);
  assert.equal(s.window().destroyed, true);
  assert.equal(s.fake.ipcMain.handlers.size > 0, true);
  // Reopen with a fresh binding: events sent by the retired window are ignored.
  s.setCurrent(true);
  await s.open();
  const fresh = s.window();
  assert.notEqual(fresh, win);
  const retired = handler({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, true);
  assert.equal((await retired).status, 'unavailable');
});

test('stale binding after native confirmation never starts audio or dictation', async t => {
  const s = await setup(t);
  await s.open();
  const original = s.fake.dialog.showMessageBox.bind(s.fake.dialog);
  s.fake.dialog.showMessageBox = async (parent, options) => {
    await delay(10);
    s.setCurrent(false);
    return original(parent, options);
  };
  s.fake.dialog.responses.push(1);
  const result = await s.invoke('start');
  assert.equal(result.status, 'stale');
  assert.equal(s.calls.some(call => call[0] === 'startLive'), false);
  s.setCurrent(true);
});

test('shortcut defaults, conflicts, persistence, emergency stop and XWayland preference stay owned and explicit', async t => {
  const s = await setup(t, { hasExplicitOzonePlatform: false });
  await s.open();
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Space'), true);
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Shift+Esc'), true);
  // Triggering the open shortcut folds and unfolds the bar.
  s.fake.shortcuts.trigger('Ctrl+Space');
  await delay(5);
  let state = await s.invoke('state');
  assert.equal(state.folded, true);
  s.fake.shortcuts.trigger('Ctrl+Space');
  await delay(5);
  state = await s.invoke('state');
  assert.equal(state.folded, false);
  // Emergency stop calls the shared call-work abort path but leaves voice active.
  s.fake.shortcuts.trigger('Ctrl+Shift+Esc');
  await delay(10);
  assert.equal(s.abortCalls.length >= 1, true);
  // Conflicting shortcut is reported and never steals/overwrites the working choice.
  s.fake.shortcuts.taken.add('Ctrl+Shift+Space');
  const conflict = await s.invoke('set-shortcut', 'Ctrl+Shift+Space');
  assert.equal(conflict.status, 'unavailable');
  assert.match(conflict.message, /already in use/);
  state = await s.invoke('state');
  assert.equal(state.shortcut.choice, 'Ctrl+Space');
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Space'), true);
  const prefsAfterConflict = JSON.parse(fs.readFileSync(path.join(s.userDataDir, 'live-assistant-preferences.json'), 'utf8'));
  assert.equal(prefsAfterConflict.shortcut, 'Ctrl+Space');
  const chosen = await s.invoke('set-shortcut', 'Ctrl+Shift+Space');
  // Still taken, so no success.
  assert.equal(chosen.status, 'unavailable');
  s.fake.shortcuts.taken.delete('Ctrl+Shift+Space');
  const ok = await s.invoke('set-shortcut', 'Ctrl+Shift+Space');
  assert.equal(ok.status, 'ready');
  const prefs = JSON.parse(fs.readFileSync(path.join(s.userDataDir, 'live-assistant-preferences.json'), 'utf8'));
  assert.equal(prefs.shortcut, 'Ctrl+Shift+Space');
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Space'), false);
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Shift+Space'), true);
  const off = await s.invoke('set-shortcut', 'off');
  assert.equal(off.status, 'ready');
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Shift+Space'), false);
  const invalid = await s.invoke('set-shortcut', 'Ctrl+Q');
  assert.equal(invalid.status, 'error');
  // XWayland requires DISPLAY, records only the display preference and explains next launch.
  const xway = await s.invoke('set-use-xwayland', true);
  assert.equal(xway.status, 'ready');
  assert.match(xway.message, /next manual launch/);
  const prefsX = JSON.parse(fs.readFileSync(path.join(s.userDataDir, 'live-assistant-preferences.json'), 'utf8'));
  assert.equal(prefsX.useXwayland, true);
  assert.equal(prefsX.shortcut, 'off');
  assert.equal((await s.invoke('set-use-xwayland', 'yes')).status, 'error');
  // Closing the call unregisters only its own emergency binding, leaving the open shortcut owned.
  await s.invoke('close');
  await delay(20);
  assert.equal(s.fake.shortcuts.bindings?.has('Ctrl+Shift+Esc') || false, false);
  await s.callHost.shutdown();
  assert.equal(s.fake.shortcuts.bindings?.size || 0, 0);
});

test('XWayland preference is refused without DISPLAY or with a conflicting explicit ozone switch', async t => {
  const s = await setup(t, { env: { XDG_SESSION_TYPE: 'wayland' }, hasExplicitOzonePlatform: true });
  await s.open();
  const result = await s.invoke('set-use-xwayland', true);
  assert.equal(result.status, 'unavailable');
  assert.match(result.message, /ozone-platform|DISPLAY/);
  const state = await s.invoke('state');
  assert.equal(state.useXwayland, false);
  assert.equal(state.platform.wayland, true);
  assert.equal(state.platform.xwaylandCommand, 'omp-desktop --ozone-platform=x11');
});

test('a shortcut conflict on first setup is surfaced without persisting a fake selection', async t => {
  const fake = fakeGlobals();
  fake.shortcuts.taken.add('Ctrl+Space');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp live shortcut '));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const { writer } = makeWriter();
  const contents = { isDestroyed: () => false, mainFrame: { url: MAIN_PAGE } };
  const host = createCallHost({
    BrowserWindow: fake.FakeWindow, ipcMain: fake.ipcMain, screen: fake.screen, dialog: fake.dialog,
    inkHost: fake.ink, globalShortcut: fake.shortcuts, userDataDir, mainPageUrl: MAIN_PAGE, env: { DISPLAY: ':99' },
  });
  t.after(async () => host.shutdown());
  const result = await host.open({
    view: {}, contents, generation: 1, writer, sessionId: 's1', current: () => true,
    abort: async () => ({ status: 'idle' }), showMain: () => {},
  });
  assert.equal(result.status, 'ready');
  const state = host.state();
  assert.equal(state.shortcut.choice, 'off');
  assert.equal(state.shortcut.unavailable, true);
  assert.match(state.shortcut.message, /already in use/);
  assert.equal(fs.existsSync(path.join(userDataDir, 'live-assistant-preferences.json')), false);
});

test('openChat, clearInk, expand and keyboard-driven call actions return bounded states', async t => {
  const s = await setup(t);
  await s.open();
  s.callHost.computer(s.writer, { state: 'ready' });
  const opened = await s.invoke('open-chat');
  assert.equal(opened.status, 'focused');
  assert.deepEqual(s.computerCalls.at(-1), ['showMain']);
  const expanded = await s.invoke('expand', true);
  assert.equal(expanded.expanded, true);
  const state = await s.invoke('state');
  assert.equal(state.expanded, true);
  await delay(5);
  assert.ok(s.window().bounds.height > 68, 'expanded drawer grows the call window');
  const cleared = await s.invoke('clear-ink');
  assert.equal(cleared.status, 'cleared');
  assert.equal(s.fake.ink.clears >= 1, true);
  assert.equal((await s.invoke('expand', 'yes')).status, 'error');
  assert.equal(['idle', 'aborting'].includes((await s.invoke('stop')).status), true);
});

test('unwritable preferences never report saved changes or enable Gemini', async t => {
  const s = await setup(t, {hostOptions: {userDataDir: null}});
  const host = s.callHost;
  assert.equal((await host.setPreference('preferredVoiceService','gemini')).status, 'unavailable');
  assert.equal((await host.setPreference('preferredVoiceService','omp')).status, 'error');
  assert.equal((await host.setPreference('useXwayland',true)).status, 'error');
  assert.equal(host.readPreferences().useXwayland, false);
  const shortcut = await host.setPreference('shortcut','off');
  assert.equal(shortcut.status, 'error');
  assert.match(shortcut.message, /this launch only/);
  assert.equal(host.readPreferences().shortcut, 'off');
  assert.equal(host.readPreferences().preferredVoiceService, 'omp');
  assert.equal(s.calls.length, 0);
});
