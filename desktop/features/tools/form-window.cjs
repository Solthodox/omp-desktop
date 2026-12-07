const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, session } = require('electron');

const page = path.join(__dirname, 'form.html');
const pageUrl = pathToFileURL(page).href;
const files = new Set([pageUrl, ...['form.css', 'form-renderer.js'].map(file => pathToFileURL(path.join(__dirname, file)).href)]);
const cancel = { cancelled: true };
let isolated;

function showForm(parent, { html, signal }, isCurrent) {
  if (!isCurrent() || signal.aborted) return Promise.resolve(cancel);
  if (!isolated) {
    isolated = session.fromPartition('omp-local-question');
    isolated.setPermissionRequestHandler((_sender, _permission, done) => done(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.webRequest.onBeforeRequest((request, done) => done({ cancel: !files.has(request.url) }));
  }
  const win = new BrowserWindow({ parent, modal: true, show: false, width: 560, height: 480,
    autoHideMenuBar: true, title: 'Question from OMP', webPreferences: { session: isolated,
      sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'form-preload.cjs') } });
  const contents = win.webContents;
  const trusted = event => !win.isDestroyed() && isCurrent() && !signal.aborted && event.senderFrame === contents.mainFrame && event.senderFrame.url === pageUrl;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  const close = () => { if (!win.isDestroyed()) win.destroy(); };
  let response = cancel;
  contents.ipc.handle('omp-question:read', event => trusted(event) ? html : null);
  contents.ipc.on('omp-question:finish', (event, data) => {
    if (!trusted(event)) return close();
    if (data !== null && typeof data === 'object' && !Array.isArray(data) &&
        Object.keys(data).length <= 256 && Buffer.byteLength(JSON.stringify(data)) <= 64 * 1024 &&
        Object.values(data).every(value => typeof value === 'boolean' || typeof value === 'string' ||
          Number.isFinite(value) || Array.isArray(value) && value.every(item => typeof item === 'string'))) response = { data };
    close();
  });
  return new Promise(resolve => {
    win.once('closed', () => { signal.removeEventListener('abort', close); resolve(response); });
    contents.once('render-process-gone', close);
    signal.addEventListener('abort', close, { once: true });
    win.loadFile(page).then(() => { if (isCurrent() && !signal.aborted && !win.isDestroyed()) win.show(); else close(); }, close);
  });
}
module.exports = { showForm };
