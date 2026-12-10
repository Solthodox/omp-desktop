const { contextBridge, ipcRenderer } = require('electron');

const outputs = new Set();
let enabled = false;
const stateListeners = new Set();
const clearListeners = new Set();
ipcRenderer.on('omp-terminal:enabled', (_event, value, focus) => {
  enabled = value === true;
  for (const listener of stateListeners) listener(enabled, focus === true);
});
ipcRenderer.on('omp-terminal:output', (_event, id, value, size) => {
  if (!Number.isSafeInteger(id) || typeof value !== 'string' || value.length > 40_000 || !Number.isInteger(size)) return;
  for (const listener of outputs) listener(value, () => ipcRenderer.send('omp-terminal:output-ack', { id }));
});
ipcRenderer.on('omp-terminal:clear', () => {
  for (const listener of clearListeners) listener();
});
contextBridge.exposeInMainWorld('ompTerminal', Object.freeze({
  onOutput(listener) {
    if (typeof listener !== 'function') return () => {};
    outputs.add(listener);
    return () => outputs.delete(listener);
  },
  onEnabled(listener) {
    if (typeof listener !== 'function') return () => {};
    stateListeners.add(listener);
    listener(enabled);
    return () => stateListeners.delete(listener);
  },
  onClear(listener) {
    if (typeof listener !== 'function') return () => {};
    clearListeners.add(listener);
    return () => clearListeners.delete(listener);
  },
  write(text) {
    if (!enabled || typeof text !== 'string' || text.length > 64 * 1024) return false;
    ipcRenderer.send('omp-terminal:input', text);
    return true;
  },
  copy(text) {
    if (!enabled || typeof text !== 'string' || !text.length || text.length > 1024 * 1024) return false;
    ipcRenderer.send('omp-terminal:copy', text);
    return true;
  },
  requestPaste() {
    if (enabled) ipcRenderer.send('omp-terminal:paste-request');
  },
  escape() {
    if (enabled) ipcRenderer.send('omp-terminal:escape');
  },
  resize(cols, rows) {
    if (!enabled || !Number.isInteger(cols) || !Number.isInteger(rows)) return false;
    ipcRenderer.send('omp-terminal:resize', { cols, rows });
    return true;
  },
}));
