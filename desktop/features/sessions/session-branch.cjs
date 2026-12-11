const fs = require('node:fs/promises');
const { constants } = require('node:fs');

const MAX_JOURNAL = 512 * 1024 * 1024;
const READ = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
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
      continuationOf: header.continuationOf,
      entries: branch.map(record => ({ entryId: record.id, type: record.type,
        ...(record.type === 'custom' && { customType: record.customType }),
        ...(record.type === 'message' && { role: record.message?.role, synthetic: record.message?.synthetic,
          attribution: record.message?.attribution, text: typeof record.message?.content === 'string' ? record.message.content :
            Array.isArray(record.message?.content) ? record.message.content.filter(block => block?.type === 'text' &&
              typeof block.text === 'string').map(block => block.text).join('') : '' }) })),
    };
  } finally { await file?.close(); }
}

module.exports = { readSessionBranch };
