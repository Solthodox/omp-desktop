const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { detect, probe } = require('./discovery.cjs');
const { inspectWorkspace } = require('./workspace.cjs');
const { inspectGit } = require('./git-panel.cjs');
const { RpcConnection } = require('./rpc-connection.cjs');
const { inspectProjectFiles } = require('./project-files.cjs');

const page = path.join(__dirname, 'renderer', 'index.html');
const pageUrl = pathToFileURL(page).href;
let mainWindow;
let selectedExecutable;
let connection;

function trusted(event) {
  if (!mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
      event.senderFrame.url !== pageUrl) {
    throw new Error('Untrusted desktop document');
  }
}

function createWindow() {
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
  mainWindow.webContents.on('did-start-navigation', () => { void connection?.stop(); });
  mainWindow.webContents.on('render-process-gone', () => { void connection?.stop(); });
  mainWindow.on('closed', () => {
    void connection?.stop();
    mainWindow = undefined;
  });
  mainWindow.loadFile(page);
}

app.whenReady().then(() => {
  ipcMain.handle('omp:detect', async (event) => {
    trusted(event);
    const result = await detect();
    selectedExecutable = result.status === 'ready' ? result.path : undefined;
    return result;
  });
  ipcMain.handle('omp:locate', async (event) => {
    trusted(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Select the installed omp executable', properties: ['openFile'],
    });
    if (canceled || !filePaths.length) return { status: 'canceled' };
    const result = await probe(filePaths[0]);
    if (result.status === 'ready') selectedExecutable = result.path;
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
  ipcMain.handle('omp:inspect-git', async (event, selection) => {
    trusted(event);
    return inspectGit(selection);
  });
  ipcMain.handle('omp:project-files', async (event, selection) => {
    trusted(event);
    return inspectProjectFiles(selection);
  });
  ipcMain.handle('omp:connect', async (event, selection) => {
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect the active OMP session first.' };
    const candidate = new RpcConnection(selectedExecutable, selection);
    connection = candidate;
    candidate.onClose = message => {
      if (connection === candidate) connection = undefined;
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('omp:connection-closed', message);
    };
    candidate.onTurn = update => {
      if (connection === candidate && mainWindow && !mainWindow.isDestroyed() &&
          mainWindow.webContents.mainFrame.url === pageUrl) {
        mainWindow.webContents.send('omp:turn-event', update);
      }
    };
    try {
      return await candidate.start();
    } catch (error) {
      if (connection === candidate) connection = undefined;
      return { status: 'error', message: error.message };
    }
  });
  ipcMain.handle('omp:disconnect', async event => {
    trusted(event);
    await connection?.stop();
    return { status: 'disconnected' };
  });
  ipcMain.handle('omp:prompt', async (event, message, images) => {
    trusted(event);
    if (!connection) return { status: 'error', message: 'Connect to OMP before sending a prompt.' };
    try { return await connection.prompt(message, images); }
    catch (error) { return { status: 'error', message: error.message }; }
  });
  ipcMain.handle('omp:abort-turn', async event => {
    trusted(event);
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
