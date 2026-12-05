const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompDesktop', Object.freeze({
  detect: () => ipcRenderer.invoke('omp:detect'),
  locate: () => ipcRenderer.invoke('omp:locate'),
  chooseProject: () => ipcRenderer.invoke('omp:choose-project'),
  inspectWorkspace: (selection) => ipcRenderer.invoke('omp:inspect-workspace', selection),
  inspectGit: (selection) => ipcRenderer.invoke('omp:inspect-git', selection),
  connect: (selection) => ipcRenderer.invoke('omp:connect', selection),
  disconnect: () => ipcRenderer.invoke('omp:disconnect'),
  onConnectionClosed: (callback) => {
    ipcRenderer.on('omp:connection-closed', (_event, message) => callback(message));
  },
}));
