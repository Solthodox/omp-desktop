const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, ipcMain, session, dialog } = require('electron');

const page = path.join(__dirname, 'secret.html');
const pageUrl = pathToFileURL(page).href;
let active;

async function openSecretEditor({ parent, info, scopeLabel, apply, isCurrent }) {
  if (active || !parent || parent.isDestroyed() || info?.status !== 'ready' || typeof apply !== 'function' ||
      typeof isCurrent !== 'function') return { status: 'unavailable' };
  const partition = `omp-secret-${randomUUID()}`;
  const isolated = session.fromPartition(partition);
  isolated.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  isolated.webRequest.onBeforeRequest((request, reply) => {
    let allowed = false;
    try {
      const url = new URL(request.url);
      allowed = url.protocol === 'file:' && path.resolve(decodeURIComponent(url.pathname)).startsWith(`${__dirname}${path.sep}`);
    } catch { /* No network, navigation, or user-selected files in this editor. */ }
    reply({ cancel: !allowed });
  });
  const child = new BrowserWindow({
    parent, modal: true, show: false, width: 440, height: 440, minWidth: 380, minHeight: 340,
    title: 'OMP credential setting',
    webPreferences: { preload: path.join(__dirname, 'secret-preload.cjs'),
      partition, nodeIntegration: false, contextIsolation: true, sandbox: true },
  });
  child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  child.webContents.on('will-navigate', event => event.preventDefault());
  child.webContents.on('render-process-gone', () => { if (!child.isDestroyed()) child.destroy(); });
  const trusted = event => !child.isDestroyed() && event.sender === child.webContents &&
    event.senderFrame === child.webContents.mainFrame && event.senderFrame.url === pageUrl;
  const channels = ['omp-secret:details', 'omp-secret:submit', 'omp-secret:cancel'];
  let busy = false, last = { status: 'canceled' };
  const result = new Promise(resolve => child.once('closed', () => {
    for (const name of channels) ipcMain.removeHandler(name);
    void isolated.clearStorageData();
    active = undefined;
    resolve(last);
  }));
  active = result;
  ipcMain.handle('omp-secret:details', event => trusted(event) && isCurrent() ? {
    status: 'ready', label: String(info.label || 'Credential setting').slice(0, 120),
    scope: scopeLabel, configured: info.configured === true,
    record: info.record === true, keys: info.keys || [],
  } : { status: 'unavailable' });
  ipcMain.handle('omp-secret:cancel', event => {
    if (!trusted(event)) return { status: 'unavailable' };
    child.close();
    return { status: 'canceled' };
  });
  ipcMain.handle('omp-secret:submit', async (event, answer) => {
    if (!trusted(event) || !isCurrent() || busy || !answer || typeof answer !== 'object' ||
        Object.keys(answer).some(key => !['mode', 'key', 'value'].includes(key)) ||
        !['replace', 'remove'].includes(answer.mode)) return { status: 'unavailable' };
    const record = info.record === true;
    if (record && (typeof answer.key !== 'string' || answer.key.length < 1 || answer.key.length > 128 ||
        /[\x00-\x1f\x7f]/u.test(answer.key))) return { status: 'unavailable' };
    if (answer.mode === 'remove' && record && !info.keys.includes(answer.key)) return { status: 'unavailable' };
    if (answer.mode === 'replace' && (typeof answer.value !== 'string' || !answer.value ||
        Buffer.byteLength(answer.value, 'utf8') > 16 * 1024)) return { status: 'unavailable' };
    busy = true;
    try {
      const { response } = await dialog.showMessageBox(child, {
        type: 'warning', title: 'Change OMP credential setting',
        message: `${answer.mode === 'remove' ? 'Remove' : 'Replace'} ${String(info.label || 'credential setting').slice(0, 120)}?`,
        detail: `Scope: ${scopeLabel}. ${record ? 'Only the named entry changes; sibling entries remain.' : 'Only this registered setting changes.'}`,
        buttons: ['Cancel', answer.mode === 'remove' ? 'Remove' : 'Replace'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (response !== 1 || !isCurrent()) return { status: 'canceled' };
      const edit = record ? { kind: 'setEntry', key: answer.key, value: answer.mode === 'remove' ? undefined : answer.value } :
        answer.mode === 'remove' ? { kind: 'unset' } : { kind: 'set', value: answer.value };
      const outcome = await apply(edit);
      last = outcome?.status === 'saved' ? { status: 'saved' } :
        outcome?.status === 'conflict' ? { status: 'conflict' } : { status: 'unavailable' };
      return last;
    } catch { return { status: 'unavailable' }; }
    finally { busy = false; }
  });
  try {
    await child.loadFile(page);
    child.show();
    return result;
  } catch {
    if (!child.isDestroyed()) child.destroy();
    return { status: 'unavailable' };
  }
}

module.exports = { openSecretEditor };
