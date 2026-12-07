const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { WebContentsView, session, ipcMain } = require('electron');

const MAX_BOUNDS = 100_000;
const OUTPUT_CHUNK = 24 * 1024;
const MAX_OUTPUT = 64 * 1024;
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

function createTerminalSurface({ window, onInput, onResize }) {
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
  let disposed = false;
  let shown = false;
  let inputEnabled = false;
  let pendingBytes = 0;
  let nextOutputId = 0;
  const pendingAcks = new Map();
  let loaded = false;
  const owns = event => !disposed && event.sender === contents &&
    event.senderFrame === contents.mainFrame && contents.mainFrame.url === pathToFileURL(html).href;
  const drains = new Set();
  contents.on('will-navigate', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.on('render-process-gone', () => { inputEnabled = false; });
  contents.on('did-finish-load', () => contents.send('omp-terminal:enabled', inputEnabled && shown));
  const inputListener = (event, data) => {
    if (!owns(event) || !inputEnabled || typeof data !== 'string' || Buffer.byteLength(data) > MAX_OUTPUT) return;
    onInput(Buffer.from(data));
  };
  const resizeListener = (event, size) => {
    if (!owns(event) || !shown || !size || !Number.isInteger(size.cols) || !Number.isInteger(size.rows) || size.cols < 1 || size.cols > 1000 || size.rows < 1 || size.rows > 1000) return;
    onResize(size.cols, size.rows);
  };
  const outputAckListener = (event, ack) => {
    if (!owns(event) || !Number.isSafeInteger(ack?.id) || !pendingAcks.has(ack.id)) return;
    pendingBytes -= pendingAcks.get(ack.id);
    pendingAcks.delete(ack.id);
    if (pendingBytes < MAX_PENDING / 2) for (const drain of drains) drain();
  };
  ipcMain.on('omp-terminal:input', inputListener);
  ipcMain.on('omp-terminal:resize', resizeListener);
  ipcMain.on('omp-terminal:output-ack', outputAckListener);
  view.setVisible(false);
  window.contentView.addChildView(view);
  const ready = contents.loadFile(html).then(() => { loaded = true; });
  function validateBounds(bounds) {
    const { width, height } = window.contentView.getBounds();
    if (!bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]) && Number.isInteger(bounds[key]))) return false;
    const { x, y, width: w, height: h } = bounds;
    return w > 0 && h > 0 && w <= MAX_BOUNDS && h <= MAX_BOUNDS && x >= 0 && y >= 0 && x + w <= width && y + h <= height;
  }
  return {
    ready,
    show(bounds) {
      if (disposed || !validateBounds(bounds)) return false;
      view.setBounds(bounds);
      if (!shown) {
        view.setVisible(true);
        shown = inputEnabled = true;
        contents.focus();
        contents.send('omp-terminal:enabled', true);
      }
      return true;
    },
    hide() {
      if (disposed) return;
      inputEnabled = false;
      shown = false;
      contents.send('omp-terminal:enabled', false);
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
    dispose() {
      if (disposed) return;
      disposed = true;
      inputEnabled = false;
      ipcMain.removeListener('omp-terminal:input', inputListener);
      ipcMain.removeListener('omp-terminal:resize', resizeListener);
      ipcMain.removeListener('omp-terminal:output-ack', outputAckListener);
      pendingAcks.clear();
      drains.clear();
      pendingBytes = 0;
      if (!contents.isDestroyed()) contents.close();
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      void isolatedSession.clearStorageData().catch(() => {});
    },
  };
}

module.exports = { createTerminalSurface };
