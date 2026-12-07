const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { WebContentsView, session } = require('electron');

const page = path.join(__dirname, 'form.html');
const pageUrl = pathToFileURL(page).href;
const files = new Set([pageUrl, ...['form.css', 'form-renderer.js'].map(file => pathToFileURL(path.join(__dirname, file)).href)]);
const cancel = { cancelled: true };
let isolated;
const active = new WeakMap();

function showForm(parent, { html, signal }, isCurrent, requestId, onState) {
  if (!isCurrent() || signal.aborted) return Promise.resolve(cancel);
  if (!isolated) {
    isolated = session.fromPartition('omp-local-question');
    isolated.setPermissionRequestHandler((_sender, _permission, done) => done(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.webRequest.onBeforeRequest((request, done) => done({ cancel: !files.has(request.url) }));
  }
  const view = new WebContentsView({ webPreferences: { session: isolated,
    sandbox: true, contextIsolation: true, nodeIntegration: false, preload: path.join(__dirname, 'form-preload.cjs') } });
  const contents = view.webContents;
  const trusted = event => !contents.isDestroyed() && isCurrent() && !signal.aborted &&
    event.senderFrame === contents.mainFrame && event.senderFrame.url === pageUrl;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  let loaded = false, shown = false;
  function position() {
    if (!shown || parent.isDestroyed()) return;
    const [w, h] = parent.getContentSize();
    const width = Math.max(1, Math.min(w - 24, 570)), height = Math.max(1, Math.min(h - 32, 480));
    view.setBounds({ x: Math.floor((w - width) / 2), y: Math.floor((h - height) / 2), width, height });
  }
  function show() {
    if (!loaded || !isCurrent() || signal.aborted || contents.isDestroyed()) return false;
    shown = true; position(); view.setVisible(true); contents.focus();
    return true;
  }
  parent.contentView.addChildView(view);
  view.setVisible(false);
  parent.on('resize', position);
  active.set(parent, { id: requestId, show });
  return new Promise(resolve => {
    let settled = false;
    function finish(response) {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      parent.removeListener('resize', position);
      parent.removeListener('closed', abort);
      active.delete(parent);
      if (!parent.isDestroyed()) parent.contentView.removeChildView(view);
      if (!contents.isDestroyed()) contents.close();
      onState(false);
      resolve(response);
    }
    const abort = () => finish(cancel);
    parent.once('closed', abort);
    contents.once('render-process-gone', abort);
    contents.once('destroyed', abort);
    signal.addEventListener('abort', abort, { once: true });
    contents.ipc.handle('omp-question:read', event => trusted(event) ? html : null);
    contents.ipc.on('omp-question:hide', event => {
      if (!trusted(event)) return;
      shown = false; view.setVisible(false); parent.webContents.focus();
    });
    contents.ipc.on('omp-question:finish', (event, data) => {
      if (!trusted(event) || !shown || !data || typeof data !== 'object' || Array.isArray(data) ||
          Object.keys(data).length > 256 || Buffer.byteLength(JSON.stringify(data)) > 64 * 1024 ||
          !Object.values(data).every(value => typeof value === 'boolean' || typeof value === 'string' ||
            Number.isFinite(value) || Array.isArray(value) && value.every(item => typeof item === 'string'))) return abort();
      finish({ data });
    });
    contents.loadFile(page).then(() => {
      loaded = true;
      if (show()) onState(true); else abort();
    }, abort);
  });
}
function reopenForm(parent, id) {
  const form = active.get(parent);
  return Boolean(form && form.id === id && form.show());
}
module.exports = { showForm, reopenForm };
