const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { detect, probe } = require('./discovery.cjs');

const page = path.join(__dirname, 'renderer', 'index.html');
const pageUrl = pathToFileURL(page).href;
let mainWindow;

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
    width: 680, height: 480, minWidth: 480, minHeight: 370,
    title: 'OMP Desktop',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  mainWindow.on('closed', () => { mainWindow = undefined; });
  mainWindow.loadFile(page);
}

app.whenReady().then(() => {
  ipcMain.handle('omp:detect', async (event) => {
    trusted(event);
    return detect();
  });
  ipcMain.handle('omp:locate', async (event) => {
    trusted(event);
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Select the installed omp executable', properties: ['openFile'],
    });
    if (canceled || !filePaths.length) return { status: 'canceled' };
    return probe(filePaths[0]);
  });
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
