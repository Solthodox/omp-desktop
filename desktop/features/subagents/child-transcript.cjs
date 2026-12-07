const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { safeTranscript } = require('./roster.cjs');

const PAGE_BYTES = 256 * 1024;
const DIRECT_LIMIT = 4 * 1024 * 1024;

async function openChildTranscript(root, child) {
  if (!root?.identity || typeof root.path !== 'string' || !root.path.endsWith('.jsonl') ||
      typeof child?.id !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(child.id) ||
      typeof child.sessionFile !== 'string') return null;
  const artifacts = root.path.slice(0, -'.jsonl'.length);
  if (child.sessionFile !== path.join(artifacts, `${child.id}.jsonl`)) return null;
  let handle;
  try {
    const parent = await fs.lstat(artifacts);
    if (!parent.isDirectory() || parent.isSymbolicLink() || await fs.realpath(artifacts) !== artifacts) return null;
    handle = await fs.open(child.sessionFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || !Number.isSafeInteger(stat.size)) { await handle.close(); return null; }
    return { handle, stat, file: child.sessionFile };
  } catch { await handle?.close(); return null; }
}

function projectChildMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return safeTranscript(messages.filter(message => message?.role === 'assistant' && Array.isArray(message.content))
    .map(message => ({ role: 'assistant', text: message.content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('').slice(0, 4000) })));
}

async function readTranscriptPage(opened, offset = 0) {
  const { handle, stat } = opened;
  if (!Number.isSafeInteger(offset) || offset < 0) return { status: 'unavailable' };
  const reset = offset > stat.size;
  if (reset) offset = 0;
  const size = Math.min(PAGE_BYTES, stat.size - offset);
  const buffer = Buffer.allocUnsafe(Math.max(size, 0));
  const { bytesRead } = size ? await handle.read(buffer, 0, size, offset) : { bytesRead: 0 };
  const last = buffer.lastIndexOf(10, bytesRead - 1);
  if (bytesRead && last < 0) return { status: 'unavailable', message: 'A child transcript entry exceeds the bounded page.' };
  const complete = last < 0 ? 0 : last + 1;
  const entries = [];
  for (const line of buffer.subarray(0, complete).toString('utf8').split('\n')) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { return { status: 'unavailable' }; }
    const message = entry?.type === 'message' ? entry.message : null;
    entries.push(...projectChildMessages(message ? [message] : []));
  }
  const current = await handle.stat();
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.size < stat.size) return { status: 'unavailable' };
  const nextByte = offset + complete;
  return { status: 'ready', entries: entries.slice(-64), reset, nextByte, more: nextByte < current.size };
}

module.exports = { openChildTranscript, readTranscriptPage, projectChildMessages, DIRECT_LIMIT, PAGE_BYTES };
