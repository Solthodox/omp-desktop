'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const { projectAnnotationScene } = require('../computer-use/host.cjs');
const { createInkHost, normalizeScene } = require('./ink-host.cjs');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const INK_PAGE = pathToFileURL(path.join(__dirname, 'renderer', 'ink.html')).href;

function display(bounds, scaleFactor = 1) {
  return { id: 1, bounds, workArea: bounds, scaleFactor, rotation: 0 };
}
function image(width, height, { originX = 0, originY = 0, coordinateWidth = width, coordinateHeight = height, scale = 1 } = {}) {
  return {
    width, height, coordinateWidth, coordinateHeight, scale, relative: false, originX, originY,
  };
}
function mark(kind, points, extra = {}) {
  return { kind, points, color: 'blue', ...extra };
}

test('annotation schema validates all six marks atomically and rejects extra keys, bad text and oversized scenes', async () => {
  const { validateAnnotationParams, ANNOTATE_PARAMETERS_SCHEMA, MAX_PAYLOAD_BYTES } = await import('../computer-use/plugin/annotation.mjs');
  assert.equal(ANNOTATE_PARAMETERS_SCHEMA.additionalProperties, false);
  const valid = validateAnnotationParams({
    op: 'replace', observation_id: 'obs-12',
    marks: [
      { kind: 'pointer', points: [{ x: 10, y: 20 }] },
      { kind: 'arrow', points: [{ x: 1, y: 2 }, { x: 30, y: 40 }], color: 'yellow' },
      { kind: 'circle', points: [{ x: 5, y: 5 }, { x: 50, y: 50 }], color: 'coral' },
      { kind: 'box', points: [{ x: 8, y: 9 }, { x: 60, y: 70 }], color: 'green' },
      { kind: 'stroke', points: [{ x: 0, y: 0 }, { x: 5, y: 6 }, { x: 9, y: 5 }] },
      { kind: 'note', points: [{ x: 100, y: 100 }], text: 'Check <b>here</b> literally' },
    ],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.params.marks[0].color, 'blue');
  assert.equal(valid.params.marks[1].color, 'yellow');
  assert.equal(valid.params.marks[5].text, 'Check <b>here</b> literally');
  assert.deepEqual(validateAnnotationParams({ op: 'clear' }), { ok: true, params: { op: 'clear' } });
  for (const bad of [
    { op: 'clear', marks: [] },
    { op: 'replace', observation_id: 'obs-1', marks: [] },
    { op: 'replace', observation_id: 'bad', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }], extra: 1 }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: NaN, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'arrow', points: [{ x: 1, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'stroke', points: [{ x: 1, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'note', points: [{ x: 1, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'note', points: [{ x: 1, y: 2 }], text: 'line\nbreak' }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'note', points: [{ x: 1, y: 2 }], text: '\u202eRTL' }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'note', points: [{ x: 1, y: 2 }], text: 'x'.repeat(201) }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }], text: 'not allowed' }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }], color: 'purple' }] },
    { op: 'replace', observation_id: 'obs-1', marks: [{ kind: 'script', points: [{ x: 1, y: 2 }] }] },
    { op: 'replace', observation_id: 'obs-1', marks: Array.from({ length: 17 }, () => ({ kind: 'pointer', points: [{ x: 1, y: 2 }] })) },
  ]) {
    assert.equal(validateAnnotationParams(bad).ok, false, JSON.stringify(bad).slice(0, 80));
  }
  const huge = {
    op: 'replace', observation_id: 'obs-1',
    marks: Array.from({ length: 16 }, () => ({
      kind: 'stroke',
      points: Array.from({ length: 64 }, (_, i) => ({ x: -123456.7890123456 + i, y: 987654.3210987654 - i })),
    })),
  };
  const rejected = validateAnnotationParams(huge);
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /32 KiB/);
  assert.ok(MAX_PAYLOAD_BYTES <= 32 * 1024);
});

test('annotation tool is registered for Desktop only, main-agent only, exec approval, and bounded text output', async () => {
  const { registerScreenAnnotations, ANNOTATE_TOOL_NAME } = await import('../computer-use/plugin/annotation.mjs');
  const tools = [];
  const pi = { registerTool: tool => tools.push(tool), on: () => {} };
  const calls = [];
  const transport = {
    async call(payload) {
      calls.push(payload);
      return { content: [{ type: 'text', text: '{"ok":true}' }, { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] };
    },
  };
  registerScreenAnnotations(pi, transport, { getEpoch: () => 4, getSessionId: () => 'sess' });
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.equal(tool.name, ANNOTATE_TOOL_NAME);
  assert.equal(tool.loadMode, 'essential');
  assert.equal(tool.approval({ op: 'clear' }), 'exec');
  assert.equal(tool.parameters.additionalProperties, false);
  const mainCtx = { agent: { kind: 'main' }, sessionManager: { getSessionId: () => 'sess' } };
  const sub = await tool.execute('c1', { op: 'clear' }, undefined, undefined, { agent: { kind: 'subagent' } });
  assert.equal(sub.isError, true);
  assert.equal(calls.length, 0);
  const invalid = await tool.execute('c1', { op: 'replace', observation_id: 'bad', marks: [] }, undefined, undefined, mainCtx);
  assert.equal(invalid.isError, true);
  assert.equal(calls.length, 0);
  const ok = await tool.execute('c2', {
    op: 'replace', observation_id: 'obs-7', marks: [{ kind: 'pointer', points: [{ x: 1, y: 2 }] }],
  }, undefined, undefined, mainCtx);
  assert.equal(ok.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].action, 'annotate_screen');
  assert.equal(calls[0].epoch, 4);
  assert.equal(calls[0].sessionId, 'sess');
  assert.equal(ok.content.length, 1);
  assert.equal(ok.content[0].type, 'text');
  assert.equal(JSON.stringify(ok).includes('aGVsbG8='), false);
  const aborted = new AbortController(); aborted.abort();
  const canceled = await tool.execute('c3', { op: 'clear' }, aborted.signal, undefined, mainCtx);
  assert.equal(canceled.isError, true);
  assert.equal(calls.length, 1);
});

test('scene projection maps logical, negative-origin and scaled physical displays to local DIP once', () => {
  const marks = [
    mark('pointer', [{ x: 100, y: 100 }]),
    mark('arrow', [{ x: 20, y: 30 }, { x: 200, y: 120 }], { color: 'yellow' }),
    mark('circle', [{ x: 10, y: 10 }, { x: 80, y: 70 }], { color: 'coral' }),
    mark('box', [{ x: 300, y: 200 }, { x: 420, y: 280 }], { color: 'green' }),
    mark('stroke', [{ x: 500, y: 100 }, { x: 520, y: 140 }, { x: 560, y: 160 }]),
    mark('note', [{ x: 600, y: 300 }], { text: '<script>literal</script>' }),
  ];
  const logical = projectAnnotationScene({
    displays: [display({ x: 0, y: 0, width: 1280, height: 800 })],
    image: image(1280, 800), marks,
  });
  assert.equal(logical.ok, true);
  assert.equal(logical.displays.length, 1);
  assert.equal(logical.displays[0].width, 1280);
  assert.deepEqual(logical.displays[0].marks.map(item => item.kind), ['pointer', 'arrow', 'circle', 'box', 'stroke', 'note']);
  assert.deepEqual(logical.displays[0].marks[0].points, [{ x: 100, y: 100 }]);
  assert.deepEqual(logical.displays[0].marks[5].text, '<script>literal</script>');
  // Negative origin monitor: absolute coordinate maps back to display-local DIP.
  const negative = projectAnnotationScene({
    displays: [display({ x: -1920, y: -100, width: 1920, height: 1080 })],
    image: image(1920, 1080, { originX: -1920, originY: -100 }),
    marks: [mark('pointer', [{ x: -1800, y: -50 }])],
  });
  assert.equal(negative.ok, true);
  assert.deepEqual(negative.displays[0].bounds, { x: -1920, y: -100, width: 1920, height: 1080 });
  assert.deepEqual(negative.displays[0].marks[0].points, [{ x: 120, y: 50 }]);
  // Scaled physical display: 2x screen reports physical pixels and converts to DIP once.
  const scaled = projectAnnotationScene({
    displays: [display({ x: 0, y: 0, width: 960, height: 540 }, 2)],
    image: image(1920, 1080, { coordinateWidth: 1920, coordinateHeight: 1080 }),
    marks: [mark('pointer', [{ x: 100, y: 100 }]), mark('box', [{ x: 0, y: 0 }, { x: 400, y: 200 }])],
  });
  assert.equal(scaled.ok, true);
  assert.equal(scaled.displays[0].width, 960);
  assert.equal(scaled.displays[0].height, 540);
  assert.deepEqual(scaled.displays[0].marks[0].points, [{ x: 50, y: 50 }]);
  assert.deepEqual(scaled.displays[0].marks[1].points, [{ x: 0, y: 0 }, { x: 200, y: 100 }]);
});

test('scene projection rejects window-relative, mixed-DPI, ambiguous, off-display-gap and changed-layout screenshots', () => {
  const okImage = image(1920, 1080);
  const baseMarks = [mark('pointer', [{ x: 50, y: 60 }])];
  assert.equal(projectAnnotationScene({
    displays: [display({ x: 0, y: 0, width: 1920, height: 1080 })],
    image: { ...okImage, relative: true }, marks: baseMarks,
  }).ok, false);
  const mixed = [
    { ...display({ x: 0, y: 0, width: 1920, height: 1080 }, 1), id: 1 },
    { ...display({ x: 1920, y: 0, width: 960, height: 540 }, 2), id: 2 },
  ];
  assert.match(projectAnnotationScene({
    displays: mixed, image: image(3840, 1080, { coordinateWidth: 3840, coordinateHeight: 1080 }), marks: baseMarks,
  }).error, /mixed-DPI/);
  // Gapped layout: the full-union screenshot includes a gap no point may occupy.
  const gapped = [
    { ...display({ x: 0, y: 0, width: 100, height: 100 }), id: 1 },
    { ...display({ x: 200, y: 0, width: 100, height: 100 }), id: 2 },
  ];
  assert.match(projectAnnotationScene({
    displays: gapped,
    image: image(300, 100, { coordinateWidth: 300, coordinateHeight: 100 }),
    marks: [mark('pointer', [{ x: 150, y: 50 }])],
  }).error, /outside the captured displays/);
  // A layout that does not match the screenshot coordinate space is rejected.
  assert.match(projectAnnotationScene({
    displays: [display({ x: 0, y: 0, width: 1000, height: 700 })], image: okImage, marks: baseMarks,
  }).error, /does not match the current display layout/);
  assert.match(projectAnnotationScene({
    displays: [], image: okImage, marks: baseMarks,
  }).error, /No current display layout/);
});

test('scene projection clips strokes and arrows across adjacent displays without out-of-bounds points', () => {
  const displays = [
    { ...display({ x: 0, y: 0, width: 800, height: 600 }), id: 1 },
    { ...display({ x: 800, y: 0, width: 800, height: 600 }), id: 2 },
  ];
  const scene = projectAnnotationScene({
    displays, image: image(1600, 600, { coordinateWidth: 1600, coordinateHeight: 600 }),
    marks: [
      mark('line-invalid', [{ x: 0, y: 0 }]),
    ].slice(0, 0).concat([
      { kind: 'stroke', color: 'blue', points: [{ x: 700, y: 100 }, { x: 900, y: 100 }] },
      { kind: 'arrow', color: 'yellow', points: [{ x: 700, y: 200 }, { x: 900, y: 200 }] },
    ]),
  });
  assert.equal(scene.ok, true);
  assert.equal(scene.displays.length, 2);
  for (const layer of scene.displays) {
    for (const item of layer.marks) {
      for (const point of item.points) {
        assert.ok(point.x >= 0 && point.x <= layer.width, `${item.kind} x=${point.x} on ${layer.id}`);
        assert.ok(point.y >= 0 && point.y <= layer.height, `${item.kind} y=${point.y} on ${layer.id}`);
      }
    }
  }
  const first = scene.displays.find(layer => layer.id === 1);
  const second = scene.displays.find(layer => layer.id === 2);
  assert.ok(first.marks.some(item => item.kind === 'stroke' && item.points.at(-1).x === 800));
  assert.ok(second.marks.some(item => item.kind === 'stroke' && item.points[0].x === 0));
  assert.ok(first.marks.some(item => item.kind === 'arrow' && item.points.at(-1).x === 800));
  assert.ok(second.marks.some(item => item.kind === 'arrow' && item.points[0].x === 0));
});

test('ink host creates click-through nonfocusable layers, waits for a matching paint ACK, clears pending layers and never repaints stale scenes', async t => {
  const windows = [];
  class FakeInkWebContents {
    constructor(win) {
      this.win = win;
      this.sent = [];
      this.mainFrame = { url: INK_PAGE };
    }
    isDestroyed() { return this.win.destroyed; }
    send(channel, payload) { this.sent.push({ channel, payload }); }
    on() {}
    once() {}
    setWindowOpenHandler() {}
    session = { setPermissionRequestHandler() {}, setPermissionCheckHandler() {} };
  }
  class FakeInkWindow extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
      this.destroyed = false;
      this.visible = false;
      this.calls = [];
      this.webContents = new FakeInkWebContents(this);
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    setIgnoreMouseEvents(value) { this.ignoreMouse = value; this.calls.push(['ignore', value]); }
    setAlwaysOnTop(value, level) { this.alwaysOnTopLevel = level; this.calls.push(['always', value, level]); }
    setVisibleOnAllWorkspaces() {}
    setSkipTaskbar() {}
    showInactive() { this.calls.push(['showInactive', this.ignoreMouse]); this.visible = true; }
    loadFile(file) { this.file = file; return Promise.resolve(); }
    close() { this.destroy(); }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.emit('closed');
    }
  }
  const ipc = new EventEmitter();
  const host = createInkHost({ BrowserWindow: FakeInkWindow, ipcMain: ipc, screen: { getAllDisplays: () => [] } });
  t.after(() => host.shutdown());
  const scene = {
    sequence: 1, callId: 'c1',
    displays: [{
      id: 11, bounds: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, scaleFactor: 1,
      marks: [mark('pointer', [{ x: 10, y: 20 }]), mark('note', [{ x: 30, y: 40 }], { text: 'Check here' })],
    }],
  };
  assert.equal(normalizeScene(scene).displays.length, 1);
  assert.equal(normalizeScene({ ...scene, sequence: -1 }), null);
  const showing = host.show(scene);
  await delay(5);
  assert.equal(windows.length, 1);
  const win = windows[0];
  assert.equal(win.options.frame, false);
  assert.equal(win.options.transparent, true);
  assert.equal(win.options.focusable, false);
  assert.equal(win.options.skipTaskbar, true);
  assert.equal(win.options.alwaysOnTop, true);
  assert.equal(win.options.webPreferences.sandbox, true);
  assert.equal(win.options.webPreferences.contextIsolation, true);
  assert.equal(win.options.webPreferences.nodeIntegration, false);
  assert.match(win.options.webPreferences.preload, /ink-preload\.cjs$/);
  assert.equal(win.file.endsWith(path.join('live-assistant', 'renderer', 'ink.html')), true);
  assert.deepEqual(win.calls.find(call => call[0] === 'ignore'), ['ignore', true]);
  assert.deepEqual(win.calls.find(call => call[0] === 'showInactive'), ['showInactive', true]);
  const sent = win.webContents.sent.find(item => item.channel === 'omp-ink:scene');
  assert.ok(sent);
  assert.equal(sent.payload.sequence, 1);
  assert.equal(sent.payload.marks.length, 2);
  assert.deepEqual(sent.payload.marks[0].points, [{ x: 10, y: 20 }]);
  // Wrong sequence, wrong sender or wrong frame never acknowledges.
  ipc.emit('omp-ink:ack', { sender: win.webContents, senderFrame: win.webContents.mainFrame }, 2);
  ipc.emit('omp-ink:ack', { sender: {}, senderFrame: win.webContents.mainFrame }, 1);
  ipc.emit('omp-ink:ack', { sender: win.webContents, senderFrame: { url: INK_PAGE } }, 1);
  await delay(10);
  ipc.emit('omp-ink:ack', { sender: win.webContents, senderFrame: win.webContents.mainFrame }, 1);
  assert.equal(await showing, true);
  // Clear destroys layers and rejects a pending paint without success.
  const second = host.show({ ...scene, sequence: 2, callId: 'c2' });
  await delay(5);
  host.clear();
  assert.equal(await second, false);
  await delay(5);
  assert.equal(windows.every(item => item.destroyed), true);
  // A queued show issued before clear must not repaint after clear.
  const stale = host.show({ ...scene, sequence: 3, callId: 'c3' });
  host.clear();
  assert.equal(await stale, false);
  await delay(5);
  assert.equal(windows.every(item => item.destroyed), true);
});
