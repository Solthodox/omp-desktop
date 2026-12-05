const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { detect, probe } = require('./discovery.cjs');
const { inspectWorkspace } = require('./workspace.cjs');
const { inspectGit } = require('./git-panel.cjs');
const { RpcConnection } = require('./rpc-connection.cjs');
const { inspectProjectFiles } = require('./project-files.cjs');
const { SessionCatalog } = require('./session-catalog.cjs');
const { prepareResume } = require('./session-resume.cjs');
const { readChosenJournal, supportsAdapter } = require('./catalog/omp-metadata.cjs');
const { PanelScope } = require('./panel-scope.cjs');

const page = path.join(__dirname, 'renderer', 'index.html');
const pageUrl = pathToFileURL(page).href;
let mainWindow;
let selectedExecutable;
let selectedVersion;
let catalog;
let panels;
let connection;
let generation = 0;
let highlightedHandle;
let launchWarning;

function nextGeneration() {
  launchWarning?.abort();
  return ++generation;
}

async function confirmToolMode(event, owner, mode) {
  if (mode !== 'tools') return true;
  trusted(event);
  const warning = new AbortController();
  launchWarning = warning;
  try {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'warning', title: 'Chat with configured tools',
      message: 'Start OMP with your configured tools?',
      detail: 'Your OMP profile governs execution. It may allow commands and file changes without asking you first.',
      buttons: ['Cancel', 'Start tool-enabled chat'], defaultId: 0, cancelId: 0, noLink: true, signal: warning.signal,
    });
    return !warning.signal.aborted && owner === generation && response === 1;
  } finally { if (launchWarning === warning) launchWarning = undefined; }
}

const declined = () => ({ status: 'canceled', message: 'Tool-enabled chat was not started.' });

function invalidateScope() {
  nextGeneration();
  highlightedHandle = undefined;
  catalog.clear();
  panels.project();
}

const stale = () => ({ status: 'unavailable', message: 'This selection changed. Refresh sessions and retry.' });

async function startWriter(event, owner, selection, options) {
  if (owner !== generation || connection) return stale();
  trusted(event);
  const candidate = new RpcConnection(selectedExecutable, selection, {
    ...options, isOwner: () => current() && !candidate.stopping,
    showDialog: options => {
      if (!current() || candidate.stopping) throw new Error('The requesting OMP session has closed.');
      return dialog.showMessageBox(mainWindow, options);
    },
  });
  connection = candidate;
  const current = () => connection === candidate && owner === generation &&
    mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.mainFrame.url === pageUrl;
  candidate.onClose = message => {
    if (current()) {
      if (candidate.mode !== 'startup') panels.block();
      mainWindow.webContents.send('omp:connection-closed', { generation: owner, message });
    }
    if (connection === candidate) connection = undefined;
  };
  candidate.onTurn = update => {
    if (!current()) return;
    if (update.kind === 'identity-check' || update.kind === 'identity-error') panels.block();
    if (update.kind === 'identity') {
      update = { ...update, panelHandle: panels.writer(candidate, update, selectedVersion) };
    }
    mainWindow.webContents.send('omp:turn-event', { ...update, generation: owner });
  };
  try {
    const result = await candidate.start();
    if (current()) {
      const panelHandle = result.mode === 'startup' ? null : panels.writer(candidate, result, selectedVersion);
      return { ...result, generation: owner, panelHandle };
    }
    await candidate.stop();
    return stale();
  } catch (error) {
    if (connection === candidate) connection = undefined;
    return { status: 'error', message: error.message };
  }
}

function trusted(event) {
  if (!mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      event.senderFrame.url !== pageUrl) {
    throw new Error('Untrusted desktop document');
  }
}

function createWindow() {
  catalog = new SessionCatalog();
  panels = new PanelScope(catalog);
  mainWindow = new BrowserWindow({
    width: 1080, height: 750, minWidth: 520, minHeight: 510,
    title: 'OMP Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  const discardDocument = () => {
    invalidateScope();
    void connection?.stop();
  };
  mainWindow.webContents.on('did-start-navigation', discardDocument);
  mainWindow.webContents.on('render-process-gone', discardDocument);
  mainWindow.on('closed', () => {
    discardDocument();
    mainWindow = undefined;
  });
  mainWindow.loadFile(page);
}

app.whenReady().then(() => {
  ipcMain.handle('omp:detect', async (event) => {
    trusted(event);
    if (connection?.stopping) await connection.stop();
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect before changing the executable.' };
    const revision = generation;
    const result = await detect();
    trusted(event);
    if (revision !== generation || connection) return stale();
    invalidateScope();
    selectedVersion = result.version;
    selectedExecutable = result.status === 'ready' ? result.path : undefined;
    return result;
  });
  ipcMain.handle('omp:locate', async (event) => {
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect before changing the executable.' };
    const revision = generation;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Select the installed omp executable', properties: ['openFile'],
    });
    if (canceled || !filePaths.length) return { status: 'canceled' };
    const result = await probe(filePaths[0]);
    trusted(event);
    if (revision !== generation || connection) return stale();
    if (result.status === 'ready') {
      invalidateScope();
      selectedExecutable = result.path;
      selectedVersion = result.version;
    }
    return result;
  });
  ipcMain.handle('omp:choose-project', async (event) => {
    trusted(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose a project directory', properties: ['openDirectory'],
    });
    return canceled || !filePaths.length ? { status: 'canceled' } :
      { status: 'selected', path: filePaths[0] };
  });
  ipcMain.handle('omp:inspect-workspace', async (event, selection) => {
    trusted(event);
    return inspectWorkspace(selectedExecutable, selection);
  });
  ipcMain.handle('omp:clear-session-selection', event => {
    trusted(event);
    if (!connection) invalidateScope();
  });
  ipcMain.handle('omp:select-session', async (event, request) => {
    trusted(event);
    if (connection || typeof request?.handle !== 'string' || Object.keys(request).length !== 1) return stale();
    const owner = nextGeneration();
    highlightedHandle = request.handle;
    panels.select(highlightedHandle);
    const result = await catalog.resolve(highlightedHandle);
    if (owner !== generation) return stale();
    return result.status === 'ready' ? { status: 'selected', handle: highlightedHandle } : result;
  });
  ipcMain.handle('omp:list-sessions', (event, selection) => {
    trusted(event);
    return catalog.list({
      cwd: selection?.cwd, profile: selection?.profile, cursor: selection?.cursor,
      version: selectedVersion, env: process.env,
    });
  });
  ipcMain.handle('omp:inspect-git', async (event, selection) => {
    trusted(event);
    return panels.inspect(selection, { file: selection?.file }, inspectGit);
  });
  ipcMain.handle('omp:project-files', async (event, selection) => {
    trusted(event);
    return panels.inspect(selection, { relative: selection?.relative, action: selection?.action }, inspectProjectFiles);
  });
  ipcMain.handle('omp:connect', async (event, selection) => {
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect the active OMP session first.' };
    if (highlightedHandle && selection?.newChat !== true) {
      return { status: 'unavailable', message: 'Choose Resume this chat or New chat explicitly.' };
    }
    const owner = nextGeneration();
    if (selection?.mode === 'text' || selection?.mode === 'tools') panels.block();
    else panels.project();
    if (!await confirmToolMode(event, owner, selection?.mode)) return declined();
    if (owner !== generation) return stale();
    highlightedHandle = undefined;
    return startWriter(event, owner, {
      cwd: selection?.cwd, profile: selection?.profile, mode: selection?.mode,
    }, { newSession: selection?.newChat === true || selection?.mode === 'tools' ||
      (selection?.mode === 'text' && supportsAdapter(selectedVersion)), version: selectedVersion });
  });
  ipcMain.handle('omp:resume-session', async (event, request) => {
    trusted(event);
    if (connection) return { status: 'unavailable', message: 'Disconnect the active OMP session first.' };
    if (!request || !['text', 'tools'].includes(request.mode) || typeof request.handle !== 'string' ||
        Object.keys(request).some(key => key !== 'handle' && key !== 'mode')) return stale();
    if (request.handle !== highlightedHandle) return stale();
    const owner = nextGeneration();
    if (!await confirmToolMode(event, owner, request.mode)) return declined();
    if (owner !== generation) return stale();
    const checked = await prepareResume(catalog, request.handle, selectedExecutable, { version: selectedVersion });
    if (owner !== generation) return stale();
    if (checked.status !== 'ready') return checked;
    const { resume } = checked;
    return startWriter(event, owner, { cwd: resume.cwd, profile: resume.profile, mode: request.mode }, { resume });
  });
  ipcMain.handle('omp:inspect-session-file', async event => {
    trusted(event);
    const owner = generation;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Inspect one OMP session (read only)', properties: ['openFile'],
    });
    if (canceled || filePaths.length !== 1) return { status: 'canceled' };
    trusted(event);
    const row = await readChosenJournal(filePaths[0], selectedVersion);
    if (owner !== generation) return stale();
    if (row.status !== 'ready') return row;
    return { status: 'ready', title: row.title, id: row.id, cwd: row.cwd };
  });
  ipcMain.handle('omp:accept-continuation', async (event, owner) => {
    trusted(event);
    if (!connection || owner !== generation) return stale();
    const candidate = connection;
    try {
      const result = await candidate.acceptContinuation();
      return owner === generation && connection === candidate ?
        { ...result, panelHandle: panels.handle } : stale();
    }
    catch (error) { return { status: 'error', message: error.message }; }
  });
  ipcMain.handle('omp:disconnect', async (event, owner, forSwitch = false) => {
    trusted(event);
    if (owner !== generation) return stale();
    if (forSwitch && (connection?.activeTurn || connection?.checking)) {
      return { status: 'unavailable', message: 'Stop the current turn and wait for OMP to settle before switching chats.' };
    }
    await connection?.stop();
    return { status: 'disconnected' };
  });
  ipcMain.handle('omp:prompt', async (event, owner, message, images) => {
    trusted(event);
    if (owner !== generation) return stale();
    if (!connection) return { status: 'error', message: 'Connect to OMP before sending a prompt.' };
    try { return await connection.prompt(message, images); }
    catch (error) { return { status: 'error', message: error.message }; }
  });
  ipcMain.handle('omp:abort-turn', async (event, owner) => {
    trusted(event);
    if (owner !== generation) return stale();
    if (!connection) return { status: 'idle' };
    try { return await connection.abortTurn(); }
    catch (error) { return { status: 'error', message: error.message }; }
  });
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
