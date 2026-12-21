'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (method, ...args) => ipcRenderer.invoke(`omp-call:${method}`, ...args);

contextBridge.exposeInMainWorld('ompCall', Object.freeze({
  state: () => invoke('state'),
  onState(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => {
      try { callback(state); } catch { /* the renderer owns its own errors */ }
    };
    ipcRenderer.on('omp-call:update', listener);
    return () => ipcRenderer.removeListener('omp-call:update', listener);
  },
  start: () => invoke('start'),
  mute: muted => invoke('mute', muted),
  end: () => invoke('end'),
  send: text => invoke('send', text),
  dictate: () => invoke('dictate'),
  finish: () => invoke('finish'),
  cancel: () => invoke('cancel'),
  stop: () => invoke('stop'),
  expand: expanded => invoke('expand', expanded),
  openChat: () => invoke('open-chat'),
  close: () => invoke('close'),
  clearInk: () => invoke('clear-ink'),
  setShortcut: choice => invoke('set-shortcut', choice),
  setUseXwayland: value => invoke('set-use-xwayland', value),
}));
