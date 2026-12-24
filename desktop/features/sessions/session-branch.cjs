const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');

const MAX_JOURNAL = 512 * 1024 * 1024;
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const changed = () => new Error('The saved chat changed while verifying its branch. Refresh sessions.');

async function readSessionBranch(filePath, expected = {}) {
  let file;
  try {
    file = await fs.open(filePath, READ);
    const before = await file.stat({ bigint: true });
    const identity = `${before.dev}:${before.ino}:${before.birthtimeNs}`;
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(MAX_JOURNAL) ||
        expected.identity && identity !== expected.identity) throw changed();
    const bytes = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
      if (!bytesRead) throw changed();
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== before.size || after.ctimeNs !== before.ctimeNs) throw changed();
    let records;
    try { records = bytes.toString('utf8').trimEnd().split('\n').map(line => JSON.parse(line)); }
    catch { throw changed(); }
    const headerIndex = records.findIndex(record => record?.type === 'session');
    const header = records[headerIndex];
    if (headerIndex < 0 || header.version !== 3 || typeof header.id !== 'string' ||
        expected.id && header.id !== expected.id || expected.cwd && header.cwd !== expected.cwd) throw changed();
    const entries = new Map();
    let leaf = null, self = null;
    for (const record of records.slice(headerIndex + 1)) {
      if (!record || typeof record.id !== 'string' || !record.id || entries.has(record.id) ||
          !(record.parentId === null || typeof record.parentId === 'string') ||
          !(record.activeLeafId === undefined || record.activeLeafId === null || typeof record.activeLeafId === 'string')) throw changed();
      entries.set(record.id, record);
      leaf = record.activeLeafId === undefined ? record.id : record.activeLeafId;
      if (leaf === record.id) self = record.id;
    }
    if (leaf !== null && !entries.has(leaf)) leaf = self;
    const branch = [];
    const seen = new Set();
    while (leaf !== null) {
      const record = entries.get(leaf);
      if (!record || seen.has(leaf)) throw changed();
      seen.add(leaf);
      branch.push(record);
      if (record.type === 'reset_boundary') break;
      leaf = record.parentId;
    }
    branch.reverse();
    return { id: header.id, cwd: header.cwd, identity, parentSession: header.parentSession,
      continuationOf: header.continuationOf, digest: createHash('sha256').update(bytes).digest('hex'),
      entries: branch.map(record => ({ entryId: record.id, type: record.type,
        ...(record.type === 'custom' && { customType: record.customType }),
        ...(record.type === 'message' && { role: record.message?.role, synthetic: record.message?.synthetic,
          attribution: record.message?.attribution, stopReason: record.message?.stopReason,
          ...(record.message?.role === 'assistant' && { toolCallIds: Array.isArray(record.message.content) ?
            record.message.content.filter(block => block?.type === 'toolCall').map(block => block.id) : [] }),
          ...(record.message?.role === 'toolResult' && { toolCallId: record.message.toolCallId }),
          text: typeof record.message?.content === 'string' ? record.message.content :
            Array.isArray(record.message?.content) ? record.message.content.filter(block => block?.type === 'text' &&
              typeof block.text === 'string').map(block => block.text).join('') : '' }) })),
    };
  } finally { await file?.close(); }
}

// Mirror OMP's native inclusive fork cut only to verify the requested result;
// never construct or write a journal here. OMP follows the recorded tool-result
// children through lone bookkeeping entries. Do not accept a cut that follows an
// inactive branch, an incomplete batch, or an unverified/synthetic answer.
function inclusiveForkPrefix(branch, entries, entryId) {
  const unverifiable = () => new Error('This assistant message is not a complete, verifiable entry on the active branch.');
  if (!Array.isArray(entries) || !Array.isArray(branch)) throw unverifiable();
  const byId = new Map(), children = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || byId.has(entry.id)) throw unverifiable();
    byId.set(entry.id, entry);
    const siblings = children.get(entry.parentId) ?? [];
    siblings.push(entry);
    children.set(entry.parentId, siblings);
  }
  const startIndex = branch.findIndex(entry => entry.entryId === entryId);
  const selected = branch[startIndex], actual = byId.get(entryId);
  if (!selected || selected.type !== 'message' || selected.role !== 'assistant' ||
      selected.synthetic || selected.attribution === 'agent' ||
      ['error','aborted'].includes(selected.stopReason) ||
      actual?.type !== 'message' || actual.message?.role !== 'assistant' ||
      !Array.isArray(selected.toolCallIds) ||
      selected.toolCallIds.some(id => typeof id !== 'string' || !id)) throw unverifiable();
  const calls = selected.toolCallIds;
  const rpcCalls = Array.isArray(actual.message.content) ? actual.message.content
    .filter(block => block?.type === 'toolCall').map(block => block.id) : [];
  if (calls.length !== new Set(calls).size || JSON.stringify(calls) !== JSON.stringify(rpcCalls)) throw unverifiable();
  const pending = new Set(calls);
  let leaf = entryId, cursor = entryId;
  const visited = new Set([entryId]);
  while (pending.size) {
    const siblings = children.get(cursor) ?? [];
    const result = siblings.findLast(child => child.type === 'message' &&
      child.message?.role === 'toolResult' && pending.has(child.message.toolCallId));
    if (result) {
      pending.delete(result.message.toolCallId);
      leaf = cursor = result.id;
    } else if (siblings.length === 1 && siblings[0].type !== 'message') {
      cursor = siblings[0].id;
    } else throw unverifiable();
    if (visited.has(cursor) || !branch.some(entry => entry.entryId === cursor)) throw unverifiable();
    visited.add(cursor);
  }
  const endIndex = branch.findIndex(entry => entry.entryId === leaf);
  if (endIndex < startIndex) throw unverifiable();
  return branch.slice(0, endIndex + 1).map(entry => entry.entryId);
}

module.exports = { readSessionBranch, inclusiveForkPrefix };
