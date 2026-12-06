const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompDesktop', Object.freeze({
  detect: () => ipcRenderer.invoke('omp:detect'),
  locate: () => ipcRenderer.invoke('omp:locate'),
  chooseProject: () => ipcRenderer.invoke('omp:choose-project'),
  inspectWorkspace: (selection) => ipcRenderer.invoke('omp:inspect-workspace', selection),
  clearSessionSelection: () => ipcRenderer.invoke('omp:clear-session-selection'),
  listSessions: selection => ipcRenderer.invoke('omp:list-sessions', selection),
  inspectGit: (selection) => ipcRenderer.invoke('omp:inspect-git', selection),
  projectFiles: (selection) => ipcRenderer.invoke('omp:project-files', selection),
  connect: (selection) => ipcRenderer.invoke('omp:connect', selection),
  disconnect: () => ipcRenderer.invoke('omp:disconnect'),
  prompt: (message, images) => ipcRenderer.invoke('omp:prompt', message, images),
  abortTurn: () => ipcRenderer.invoke('omp:abort-turn'),
  onTurn: (callback) => {
    ipcRenderer.on('omp:turn-event', (_event, update) => callback(update));
  },
  onConnectionClosed: (callback) => {
    ipcRenderer.on('omp:connection-closed', (_event, message) => callback(message));
  },
}));
