const { contextBridge, ipcRenderer } = require('electron');

const outputs = new Set();
let enabled = false;
const stateListeners = new Set();
ipcRenderer.on('omp-terminal:enabled', (_event, value) => {
  enabled = value === true;
  for (const listener of stateListeners) listener(enabled);
});
ipcRenderer.on('omp-terminal:output', (_event, id, value, size) => {
  if (!Number.isSafeInteger(id) || typeof value !== 'string' || value.length > 40_000 || !Number.isInteger(size)) return;
  for (const listener of outputs) listener(value, () => ipcRenderer.send('omp-terminal:output-ack', { id }));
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
  write(text) {
    if (!enabled || typeof text !== 'string' || text.length > 64 * 1024) return false;
    ipcRenderer.send('omp-terminal:input', text);
    return true;
  },
  resize(cols, rows) {
    if (!enabled || !Number.isInteger(cols) || !Number.isInteger(rows)) return false;
    ipcRenderer.send('omp-terminal:resize', { cols, rows });
    return true;
  },
}));
