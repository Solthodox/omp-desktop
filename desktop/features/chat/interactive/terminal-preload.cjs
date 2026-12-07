const { contextBridge, ipcRenderer } = require('electron');

const subscriptions = new Map();
let enabled = false;
const stateListeners = new Set();
ipcRenderer.on('omp-terminal:enabled', (_event, value) => {
  enabled = value === true;
  for (const listener of stateListeners) listener(enabled);
});
ipcRenderer.on('omp-terminal:output', (_event, id, value, size) => {
  if (!Number.isSafeInteger(id) || typeof value !== 'string' || value.length > 40_000 || !Number.isInteger(size)) return;
  const bytes = Uint8Array.from(Buffer.from(value, 'base64'));
  for (const listener of subscriptions.get('output') || []) listener(bytes, () => ipcRenderer.send('omp-terminal:output-ack', { id }));
});
contextBridge.exposeInMainWorld('ompTerminal', Object.freeze({
  onData(listener) {
    if (typeof listener !== 'function') return () => {};
    subscriptions.set('data', [...(subscriptions.get('data') || []), listener]);
    return () => subscriptions.set('data', (subscriptions.get('data') || []).filter(item => item !== listener));
  },
  onOutput(listener) {
    if (typeof listener !== 'function') return () => {};
    subscriptions.set('output', [...(subscriptions.get('output') || []), listener]);
    return () => subscriptions.set('output', (subscriptions.get('output') || []).filter(item => item !== listener));
  },
  onEnabled(listener) {
    if (typeof listener !== 'function') return () => {};
    stateListeners.add(listener);
    listener(enabled);
    return () => stateListeners.delete(listener);
  },
  onResize(listener) {
    if (typeof listener !== 'function') return () => {};
    subscriptions.set('resize', [...(subscriptions.get('resize') || []), listener]);
    return () => subscriptions.set('resize', (subscriptions.get('resize') || []).filter(item => item !== listener));
  },
  write(text) {
    if (!enabled || typeof text !== 'string' || Buffer.byteLength(text) > 64 * 1024) return false;
    ipcRenderer.send('omp-terminal:input', text);
    return true;
  },
  resize(cols, rows) {
    if (!enabled || !Number.isInteger(cols) || !Number.isInteger(rows)) return false;
    ipcRenderer.send('omp-terminal:resize', { cols, rows });
    return true;
  },
  setInputEnabled(value) { enabled = value === true; },
  dispose() { enabled = false; subscriptions.clear(); },
}));
