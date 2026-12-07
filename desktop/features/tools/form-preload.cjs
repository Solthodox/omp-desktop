const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('question', {
  read: () => ipcRenderer.invoke('omp-question:read'),
  finish: answer => ipcRenderer.send('omp-question:finish', answer),
});
