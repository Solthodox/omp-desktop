'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MAX_DISPLAYS = 8;
const MAX_MARKS_PER_DISPLAY = 256;
const ACK_TIMEOUT_MS = 2000;
const ALLOWED_KINDS = new Set(['pointer', 'arrow', 'circle', 'box', 'stroke', 'note']);
const ALLOWED_COLORS = new Set(['blue', 'yellow', 'coral', 'green']);

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function validMark(mark) {
  if (!plain(mark) || !ALLOWED_KINDS.has(mark.kind)) return false;
  if (!Array.isArray(mark.points) || mark.points.length < 1 || mark.points.length > 64) return false;
  if (!mark.points.every(point => plain(point) && finite(point.x) && finite(point.y))) return false;
  if (mark.color !== undefined && !ALLOWED_COLORS.has(mark.color)) return false;
  if (mark.kind === 'note') {
    if (typeof mark.text !== 'string' || !mark.text.trim() || mark.text.length > 200) return false;
  } else if (mark.text !== undefined) return false;
  return true;
}
function validDisplay(display) {
  if (!plain(display)) return null;
  if (!Number.isSafeInteger(display.id) || !plain(display.bounds)) return null;
  const { x, y, width, height } = display.bounds;
  if (!finite(x) || !finite(y) || !(width > 0) || !(height > 0) ||
      width > 16384 || height > 16384 || Math.abs(x) > 100000 || Math.abs(y) > 100000) return null;
  if (!finite(display.scaleFactor) || !(display.scaleFactor > 0 && display.scaleFactor <= 8)) return null;
  if (!Array.isArray(display.marks) || !display.marks.length || display.marks.length > MAX_MARKS_PER_DISPLAY) return null;
  if (!display.marks.every(validMark)) return null;
  return {
    id: display.id,
    bounds: { x, y, width, height },
    width, height, scaleFactor: display.scaleFactor,
    marks: display.marks,
  };
}
function normalizeScene(scene) {
  if (!plain(scene) || !Array.isArray(scene.displays) || !scene.displays.length || scene.displays.length > MAX_DISPLAYS) return null;
  if (!Number.isSafeInteger(scene.sequence) || scene.sequence < 0) return null;
  const displays = [];
  const ids = new Set();
  for (const raw of scene.displays) {
    const display = validDisplay(raw);
    if (!display || ids.has(display.id)) return null;
    ids.add(display.id);
    displays.push(display);
  }
  return {
    sequence: scene.sequence,
    callId: typeof scene.callId === 'string' ? scene.callId.slice(0, 64) : '',
    displays,
  };
}

function createInkHost(options = {}) {
  const BrowserWindow = options.BrowserWindow;
  if (typeof BrowserWindow !== 'function') throw new TypeError('BrowserWindow is required for screen ink.');
  const ipcMain = options.ipcMain || (() => {
    try { return require('electron').ipcMain; } catch { return null; }
  })();
  const page = options.pagePath || path.join(__dirname, 'renderer', 'ink.html');
  const preload = path.join(__dirname, 'ink-preload.cjs');
  const pageUrl = pathToFileURL(page).href;
  const layers = new Map();
  let pending = null;
  let sequenceCounter = 0;
  let lastSequence = -1;
  let destroyed = false;
  let chain = Promise.resolve();
  let clearToken = 0;
  let ipcHandler = null;

  function settle(value, { destroy = false } = {}) {
    const current = pending;
    if (!current) return;
    pending = null;
    clearTimeout(current.timer);
    if (destroy) destroyLayers();
    if (!current.settled) {
      current.settled = true;
      current.resolve(value);
    }
  }

  function destroyLayers() {
    const entries = [...layers.values()];
    layers.clear();
    for (const entry of entries) {
      entry.disposed = true;
      try { if (!entry.win.isDestroyed?.()) entry.win.close?.(); } catch { /* best-effort */ }
      try { if (!entry.win.isDestroyed?.()) entry.win.destroy?.(); } catch { /* ignore */ }
    }
  }

  function isAuthorizedAck(event) {
    if (!event || !event.sender || event.sender.isDestroyed?.()) return null;
    for (const entry of layers.values()) {
      if (entry.disposed || !entry.win || entry.win.isDestroyed?.()) continue;
      if (event.sender !== entry.win.webContents) continue;
      if (event.senderFrame !== entry.win.webContents.mainFrame) return null;
      if (event.senderFrame.url !== pageUrl) return null;
      return entry;
    }
    return null;
  }

  function attachFrameGuards(window) {
    const contents = window.webContents;
    contents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    contents.on?.('will-navigate', event => event.preventDefault());
    contents.on?.('will-redirect', event => event.preventDefault());
    contents.session?.setPermissionRequestHandler?.((_contents, _permission, answer) => answer(false));
    contents.on?.('render-process-gone', () => failPendingAndDestroy());
    contents.on?.('unresponsive', () => failPendingAndDestroy());
  }

  function failPendingAndDestroy() {
    if (pending) settle(false, { destroy: true });
    else destroyLayers();
  }

  function ensureLayer(display) {
    const bounds = display.bounds;
    const key = JSON.stringify([bounds, display.width, display.height, display.scaleFactor]);
    const existing = layers.get(display.id);
    if (existing && !existing.disposed && !existing.win.isDestroyed?.() && existing.key === key) return existing;
    if (existing) {
      existing.disposed = true;
      try { existing.win.destroy?.(); } catch { /* ignore */ }
      layers.delete(display.id);
    }
    const win = new BrowserWindow({
      x: bounds.x, y: bounds.y, width: display.width, height: display.height,
      frame: false, transparent: true, backgroundColor: '#00000000', alwaysOnTop: true,
      skipTaskbar: true, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, focusable: false, hasShadow: false, show: false,
      enableLargerThanScreen: true, title: 'OMP Screen Ink',
      webPreferences: {
        preload,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    try { win.setIgnoreMouseEvents?.(true, { forward: false }); } catch { /* ignore */ }
    try { win.setAlwaysOnTop?.(true, 'floating'); } catch { /* ignore */ }
    try { win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true }); } catch { /* ignore */ }
    try { win.setSkipTaskbar?.(true); } catch { /* ignore */ }
    attachFrameGuards(win);
    const entry = {
      id: display.id, key, win, disposed: false, loaded: false,
      loadPromise: null, sceneSequence: -1,
    };
    entry.closedHandler = () => {
      if (entry.disposed) return;
      entry.disposed = true;
      if (layers.get(display.id) === entry) layers.delete(display.id);
      if (pending) settle(false, { destroy: true });
    };
    win.once?.('closed', entry.closedHandler);
    entry.loadPromise = Promise.resolve()
      .then(() => win.loadFile(page))
      .then(() => {
        entry.loaded = true;
        try { win.setIgnoreMouseEvents?.(true, { forward: false }); } catch { /* ignore */ }
        return true;
      })
      .catch(() => false);
    layers.set(display.id, entry);
    return entry;
  }

  async function showScene(scene, token) {
    if (destroyed || token !== clearToken) return false;
    const normalized = normalizeScene(scene);
    if (!normalized) return false;
    if (pending) return false;
    if (normalized.sequence <= lastSequence) return false;
    lastSequence = normalized.sequence;
    const wanted = new Set(normalized.displays.map(display => display.id));
    for (const [id, entry] of layers) {
      if (!wanted.has(id)) {
        entry.disposed = true;
        try { entry.win.destroy?.(); } catch { /* ignore */ }
        layers.delete(id);
      }
    }
    const entries = normalized.displays.map(display => ({ display, entry: ensureLayer(display) }));
    const loadResults = await Promise.all(entries.map(({ entry }) => entry.loadPromise));
    if (destroyed || token !== clearToken) return false;
    if (loadResults.some(ok => !ok)) {
      destroyLayers();
      return false;
    }
    if (entries.some(({ entry }) => entry.disposed || entry.win.isDestroyed?.())) {
      destroyLayers();
      return false;
    }
    const result = Promise.withResolvers();
    pending = {
      sequence: normalized.sequence,
      remaining: new Set(entries.map(({ display }) => display.id)),
      settled: false,
      resolve: result.resolve,
      timer: null,
      entries: new Map(entries.map(({ display, entry }) => [display.id, entry])),
    };
    pending.timer = setTimeout(() => settle(false, { destroy: true }), ACK_TIMEOUT_MS);
    pending.timer.unref?.();
    for (const { display, entry } of entries) {
      try {
        entry.win.showInactive?.();
        entry.sceneSequence = normalized.sequence;
        entry.win.webContents.send('omp-ink:scene', {
          sequence: normalized.sequence,
          width: display.width,
          height: display.height,
          scaleFactor: display.scaleFactor,
          marks: display.marks,
        });
      } catch {
        settle(false, { destroy: true });
        break;
      }
    }
    if (!pending) return false;
    return result.promise;
  }

  function show(scene) {
    // Serialize shows so an earlier pending paint either completes or fails
    // before a newer scene can replace its layers.
    const token = clearToken;
    const run = chain.then(() => showScene(scene, token));
    chain = run.catch(() => false);
    return run;
  }

  function clear() {
    clearToken += 1;
    lastSequence = -1;
    sequenceCounter = 0;
    if (pending) settle(false, { destroy: true });
    else destroyLayers();
  }

  function shutdown() {
    if (destroyed) return;
    destroyed = true;
    clear();
    if (ipcMain && ipcHandler) {
      try { ipcMain.removeListener('omp-ink:ack', ipcHandler); } catch { /* ignore */ }
    }
    ipcHandler = null;
  }

  if (ipcMain && typeof ipcMain.on === 'function') {
    ipcHandler = (event, sequence) => {
      if (!pending || !Number.isSafeInteger(sequence) || sequence !== pending.sequence) return;
      const entry = isAuthorizedAck(event);
      if (!entry) return;
      if (!pending.entries.has(entry.id)) return;
      if (entry.sceneSequence !== pending.sequence) return;
      pending.remaining.delete(entry.id);
      if (!pending.remaining.size) settle(true);
    };
    ipcMain.on('omp-ink:ack', ipcHandler);
  }

  return { show, clear, shutdown };
}

module.exports = { createInkHost, normalizeScene, ACK_TIMEOUT_MS };
