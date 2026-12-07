const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompSecret', Object.freeze({
  details: () => ipcRenderer.invoke('omp-secret:details'),
  submit: answer => ipcRenderer.invoke('omp-secret:submit', answer),
  cancel: () => ipcRenderer.invoke('omp-secret:cancel'),
}));
