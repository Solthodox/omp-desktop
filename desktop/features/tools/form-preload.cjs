const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('question', {
  read: () => ipcRenderer.invoke('omp-question:read'),
  hide: () => ipcRenderer.send('omp-question:hide'),
  finish: answer => ipcRenderer.send('omp-question:finish', answer),
});
