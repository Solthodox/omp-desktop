'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_KINDS = new Set(['pointer', 'arrow', 'circle', 'box', 'stroke', 'note']);
const ALLOWED_COLORS = new Set(['blue', 'yellow', 'coral', 'green']);

function plain(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}
function cleanText(value) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069) || code === 0x2028 || code === 0x2029 ||
        (code >= 0xfff9 && code <= 0xfffb)) continue;
    if (out.length >= 200) break;
    out += ch;
  }
  return out.trim();
}
function cleanMark(raw) {
  if (!plain(raw) || !ALLOWED_KINDS.has(raw.kind) || !Array.isArray(raw.points)) return null;
  if (raw.points.length < 1 || raw.points.length > 64) return null;
  const points = [];
  for (const point of raw.points) {
    if (!plain(point) || Object.keys(point).some(key => key !== 'x' && key !== 'y') ||
        !finite(point.x) || !finite(point.y)) return null;
    points.push({ x: point.x, y: point.y });
  }
  const color = raw.color === undefined ? 'blue' : raw.color;
  if (!ALLOWED_COLORS.has(color)) return null;
  const mark = { kind: raw.kind, color, points };
  if (raw.kind === 'note') {
    const text = cleanText(raw.text);
    if (!text) return null;
    mark.text = text;
  } else if (raw.text !== undefined) return null;
  return mark;
}
function cleanScene(raw) {
  if (!plain(raw) || !Number.isSafeInteger(raw.sequence) || raw.sequence < 0) return null;
  if (!finite(raw.width) || !(raw.width > 0) || raw.width > 16384 ||
      !finite(raw.height) || !(raw.height > 0) || raw.height > 16384 ||
      !finite(raw.scaleFactor) || !(raw.scaleFactor > 0 && raw.scaleFactor <= 8) ||
      !Array.isArray(raw.marks) || raw.marks.length > 256) return null;
  const marks = raw.marks.map(cleanMark);
  if (marks.some(mark => !mark)) return null;
  return {
    sequence: raw.sequence, width: raw.width, height: raw.height,
    scaleFactor: raw.scaleFactor, marks,
  };
}

contextBridge.exposeInMainWorld('ompInk', Object.freeze({
  onScene(callback) {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, raw) => {
      const scene = cleanScene(raw);
      if (scene) {
        try { callback(scene); } catch { /* the renderer owns its canvas */ }
      }
    };
    ipcRenderer.on('omp-ink:scene', listener);
    return () => ipcRenderer.removeListener('omp-ink:scene', listener);
  },
  ack(sequence) {
    if (!Number.isSafeInteger(sequence) || sequence < 0) return;
    ipcRenderer.send('omp-ink:ack', sequence);
  },
}));
