'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ompMascot', {
  getState: () => ipcRenderer.invoke('omp-mascot:get-state'),
  onState: listener => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, payload) => listener(payload);
    ipcRenderer.on('omp-mascot:state', wrapped);
    return () => ipcRenderer.removeListener('omp-mascot:state', wrapped);
  },
  sendFollowUp: text => ipcRenderer.invoke('omp-mascot:follow-up', typeof text === 'string' ? text : ''),
  openMainWindow: sessionId => ipcRenderer.invoke('omp-mascot:open-main', typeof sessionId === 'string' ? sessionId : ''),
  dismissNotification: () => ipcRenderer.invoke('omp-mascot:dismiss'),
  showContextMenu: () => ipcRenderer.invoke('omp-mascot:context-menu'),
  setLayoutMode: mode => ipcRenderer.send('omp-mascot:layout-mode', typeof mode === 'string' ? mode : 'compact'),
  dragStart: () => ipcRenderer.send('omp-mascot:drag-start'),
  dragMove: () => ipcRenderer.send('omp-mascot:drag-move'),
  dragEnd: () => ipcRenderer.send('omp-mascot:drag-end'),
  close: () => ipcRenderer.invoke('omp-mascot:close'),
});
