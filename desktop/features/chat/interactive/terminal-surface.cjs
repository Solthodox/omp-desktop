const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { WebContentsView, clipboard, Menu, session, ipcMain } = require('electron');

const MAX_BOUNDS = 100_000;
const OUTPUT_CHUNK = 24 * 1024;
const MAX_OUTPUT = 64 * 1024;
const MAX_COPY = 1024 * 1024;
const MAX_SCROLLBACK = 5000;
const MAX_PENDING = 256 * 1024;
const html = path.join(__dirname, 'terminal.html');
const preload = path.join(__dirname, 'terminal-preload.cjs');
const localFiles = new Set([
  html,
  path.join(__dirname, 'terminal-renderer.js'),
  path.join(__dirname, 'vendor', 'xterm.js'),
  path.join(__dirname, 'vendor', 'xterm.css'),
  path.join(__dirname, 'vendor', 'addon-fit.js'),
]);

function createTerminalSurface({ window, label = 'Interactive OMP terminal', scrollback = 0, onInput, onResize, onCrash = () => {}, onEscape = () => {} }) {
  if (!window || typeof onInput !== 'function' || typeof onResize !== 'function') throw new TypeError('window, onInput, and onResize are required');
  const partition = `omp-terminal-${randomUUID()}`;
  const isolatedSession = session.fromPartition(partition);
  isolatedSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  isolatedSession.webRequest.onBeforeRequest((details, callback) => {
    let allowed = false;
    try { allowed = details.url.startsWith('file:') && localFiles.has(path.resolve(decodeURIComponent(new URL(details.url).pathname))); } catch {}
    callback({ cancel: !allowed });
  });
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
    },
  });
  const contents = view.webContents;
  const terminalLabel = String(label).slice(0, 120);
  const terminalScrollback = String(Number.isInteger(scrollback) ? Math.max(0, Math.min(scrollback, MAX_SCROLLBACK)) : 0);
  const legacyDefault = terminalLabel === 'Interactive OMP terminal' && terminalScrollback === '0';
  const query = new URLSearchParams({ label: terminalLabel, scrollback: terminalScrollback });
  if (!legacyDefault) query.set('workspaceShell', 'true');
  const terminalUrl = legacyDefault ? pathToFileURL(html).href : `${pathToFileURL(html).href}?${query}`;
  let disposed = false;
  let shown = false;
  let focusOnEnable = false;
  let inputEnabled = false;
  let pendingBytes = 0;
  let nextOutputId = 0;
  const pendingAcks = new Map();
  const drainWaiters = new Set();
  let loaded = false;
  const owns = event => !disposed && event.sender === contents &&
    event.senderFrame === contents.mainFrame && contents.mainFrame.url === terminalUrl;
  const drains = new Set();
  contents.setIgnoreMenuShortcuts(true);
  contents.on('will-navigate', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  if (!legacyDefault) {
    contents.on('context-menu', (_event, params) => {
      if (disposed || !shown) return;
      const selection = typeof params?.selectionText === 'string' ? params.selectionText : '';
      const sendPaste = () => {
        setImmediate(() => {
          if (!disposed && shown && inputEnabled && !contents.isDestroyed()) contents.paste();
        });
      };
      Menu.buildFromTemplate([
        {
          label: 'Copy',
          enabled: selection.length > 0,
          click: () => { if (selection) clipboard.writeText(selection.slice(0, MAX_COPY)); },
        },
        {
          label: 'Paste',
          enabled: inputEnabled,
          click: sendPaste,
        },
        { type: 'separator' },
        {
          label: 'Clear',
          click: () => { if (!disposed && shown && !contents.isDestroyed()) contents.send('omp-terminal:clear'); },
        },
      ]).popup({ window });
    });
  }
  contents.on('render-process-gone', (_event, details) => {
    inputEnabled = false;
    onCrash(details || { reason: 'render-process-gone' });
  });
  contents.on('did-finish-load', () => contents.send('omp-terminal:enabled', inputEnabled && shown, focusOnEnable));
  const inputListener = (event, data) => {
    if (!owns(event) || !inputEnabled || typeof data !== 'string' || Buffer.byteLength(data) > MAX_OUTPUT) return;
    onInput(Buffer.from(data));
  };
  const resizeListener = (event, size) => {
    if (!owns(event) || !shown || !size || !Number.isInteger(size.cols) || !Number.isInteger(size.rows) || size.cols < 1 || size.cols > 1000 || size.rows < 1 || size.rows > 1000) return;
    onResize(size.cols, size.rows);
  };
  const escapeListener = event => {
    if (!owns(event) || !shown) return;
    onEscape();
  };
  const copyListener = (event, text) => {
    if (!owns(event) || !shown || !inputEnabled || typeof text !== 'string' || !text.length || Buffer.byteLength(text) > MAX_COPY) return;
    clipboard.writeText(text);
  };
  const pasteListener = event => {
    if (!owns(event) || !shown || !inputEnabled || contents.isDestroyed()) return;
    setImmediate(() => {
      if (!disposed && shown && inputEnabled && !contents.isDestroyed()) contents.paste();
    });
  };
  const outputAckListener = (event, ack) => {
    if (!owns(event) || !Number.isSafeInteger(ack?.id) || !pendingAcks.has(ack.id)) return;
    pendingBytes -= pendingAcks.get(ack.id);
    pendingAcks.delete(ack.id);
    if (pendingBytes < MAX_PENDING / 2) for (const drain of drains) drain();
    if (pendingBytes === 0) {
      for (const resolve of drainWaiters) resolve();
      drainWaiters.clear();
    }
  };
  ipcMain.on('omp-terminal:input', inputListener);
  ipcMain.on('omp-terminal:resize', resizeListener);
  ipcMain.on('omp-terminal:output-ack', outputAckListener);
  ipcMain.on('omp-terminal:escape', escapeListener);
  ipcMain.on('omp-terminal:copy', copyListener);
  ipcMain.on('omp-terminal:paste-request', pasteListener);
  view.setVisible(false);
  window.contentView.addChildView(view);
  const ready = contents.loadURL(terminalUrl).then(() => { loaded = true; });
  function validateBounds(bounds) {
    const { width, height } = window.contentView.getBounds();
    if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]) && Number.isInteger(bounds[key]))) return false;
    const { x, y, width: w, height: h } = bounds;
    return w > 0 && h > 0 && w <= MAX_BOUNDS && h <= MAX_BOUNDS && x >= 0 && y >= 0 && x + w <= width && y + h <= height;
  }
  return {
    show(bounds, options = {}) {
      if (disposed || !validateBounds(bounds)) return false;
      const firstReveal = !shown;
      view.setBounds(bounds);
      if (firstReveal) {
        window.contentView.addChildView(view);
        view.setVisible(true);
      }
      shown = inputEnabled = true;
      const focus = options.focus === undefined ? firstReveal && terminalLabel === 'Interactive OMP terminal' : options.focus === true;
      focusOnEnable = focus;
      contents.send('omp-terminal:enabled', true, focus);
      if (focus) contents.focus();
      return true;
    },
    hide() {
      if (disposed) return;
      focusOnEnable = false;
      inputEnabled = false;
      shown = false;
      contents.send('omp-terminal:enabled', false, false);
      view.setVisible(false);
    },
    write(bytes) {
      if (disposed || !loaded || contents.isDestroyed()) return false;
      const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
      if (!buffer.length) return true;
      if (pendingBytes + buffer.length > MAX_PENDING) return false;
      let offset = 0;
      while (offset < buffer.length) {
        if (pendingBytes >= MAX_PENDING) return false;
        const chunk = buffer.subarray(offset, offset + OUTPUT_CHUNK);
        const id = ++nextOutputId;
        pendingAcks.set(id, chunk.length);
        pendingBytes += chunk.length;
        contents.send('omp-terminal:output', id, chunk.toString('base64'), chunk.length);
        offset += chunk.length;
      }
      return true;
    },
    onDrain(callback) {
      if (typeof callback !== 'function') return () => {};
      drains.add(callback);
      return () => drains.delete(callback);
    },
    whenDrained() {
      if (pendingBytes === 0 || disposed) return Promise.resolve();
      return new Promise(resolve => drainWaiters.add(resolve));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      inputEnabled = false;
      ipcMain.removeListener('omp-terminal:input', inputListener);
      ipcMain.removeListener('omp-terminal:resize', resizeListener);
      ipcMain.removeListener('omp-terminal:output-ack', outputAckListener);
      ipcMain.removeListener('omp-terminal:escape', escapeListener);
      ipcMain.removeListener('omp-terminal:copy', copyListener);
      ipcMain.removeListener('omp-terminal:paste-request', pasteListener);
      pendingAcks.clear();
      drains.clear();
      for (const resolve of drainWaiters) resolve();
      drainWaiters.clear();
      pendingBytes = 0;
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      if (!contents.isDestroyed()) contents.close();
      void isolatedSession.clearStorageData().catch(() => {});
    },
  };
}

module.exports = { createTerminalSurface };
