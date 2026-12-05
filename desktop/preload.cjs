const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompDesktop', Object.freeze({
  detect: () => ipcRenderer.invoke('omp:detect'),
  locate: () => ipcRenderer.invoke('omp:locate'),
}));
