const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompDesktop', Object.freeze({
  detect: () => ipcRenderer.invoke('omp:detect'),
  locate: () => ipcRenderer.invoke('omp:locate'),
  chooseProject: () => ipcRenderer.invoke('omp:choose-project'),
  inspectWorkspace: (selection) => ipcRenderer.invoke('omp:inspect-workspace', selection),
  inspectGit: (selection) => ipcRenderer.invoke('omp:inspect-git', selection),
}));
