const { crc32 } = require('node:zlib');
const { MAX_IMAGE_BYTES } = require('./image-input.cjs');

const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

// Saved attachments can be blob references, partial payloads or omitted data.
// Check chunk boundaries and checksums before advertising IHDR dimensions.
function savedPng({ data, mimeType }) {
  if (mimeType !== 'image/png' || typeof data !== 'string' || data.length < 60 ||
      data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || data.length % 4 !== 0) return;
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length < 45 || bytes.length > MAX_IMAGE_BYTES || !bytes.subarray(0, 8).equals(PNG) ||
      bytes.readUInt32BE(8) !== 13 || bytes.readUInt32BE(12) !== 0x49484452 ||
      bytes.toString('base64') !== data) return;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width * height > 16 * 1024 * 1024) return;
  let hasData = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(pos), end = pos + 8 + size;
    if (end + 4 > bytes.length || crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) return;
    const type = bytes.readUInt32BE(pos + 4);
    pos = end + 4;
    if (type === 0x49444154 && size) hasData = true; // IDAT
    if (type === 0x49454e44) { // IEND
      if (hasData && size === 0 && pos === bytes.length) return { mimeType, data, width, height };
      return;
    }
  }
}

function invalidModel() {
  throw new Error('Saved primary model is unverifiable; repair the session in the CLI.');
}

// OMP supplies the canonical leaf. Never substitute the last physical entry.
function expectedModel({ entries, leafId }) {
  if (!Array.isArray(entries) || typeof leafId !== 'string' || !leafId) invalidModel();
  const indexed = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry.id !== 'string' || !entry.id || indexed.has(entry.id)) invalidModel();
    indexed.set(entry.id, entry);
  }
  // Walking backwards makes the first explicit pick for a role its effective one.
  let role, chosen, explicitDefault, legacy, sawLegacy = false;
  for (let id = leafId; id !== null;) {
    const entry = indexed.get(id);
    if (!entry) invalidModel();
    indexed.delete(id); // a repeated id on this path is a cycle
    if (entry.type === 'model_change') {
      const entryRole = entry.role ?? 'default';
      if (typeof entryRole !== 'string' || !entryRole || typeof entry.model !== 'string' || !entry.model) invalidModel();
      role ??= entryRole === 'fallback' ? 'default' : entryRole;
      if (role === entryRole) chosen ??= entry.model;
      if (entryRole === 'default') explicitDefault ??= entry.model;
    } else if (!sawLegacy && entry.type === 'message' && entry.message?.role === 'assistant' && entry.message.model !== '<synthetic>') {
      sawLegacy = true;
      const { provider, model } = entry.message;
      if (typeof provider === 'string' && provider && !provider.includes('/') && typeof model === 'string' && model) legacy = `${provider}/${model}`;
    }
    id = entry.parentId;
  }
  const spec = chosen ?? explicitDefault ?? legacy;
  if (typeof spec !== 'string' || /[\s\x00-\x1f\x7f]/u.test(spec)) invalidModel();
  const slash = spec.indexOf('/');
  if (slash < 1 || slash === spec.length - 1 || spec.slice(slash + 1) === '<synthetic>') invalidModel();
  return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

// Pages, not raw journal entries, are authoritative for the visible conversation.
function projectMessages(messages) {
  if (!Array.isArray(messages)) throw new Error('Invalid saved messages page.');
  const rows = [];
  for (const message of messages) {
    if (!message || (message.role !== 'user' && message.role !== 'assistant') ||
        message.synthetic === true || (message.role === 'user' && message.attribution === 'agent')) continue;
    const images = [], texts = [];
    let unavailableAttachments = 0;
    if (typeof message.content === 'string' && message.role === 'user') texts.push(message.content);
    else if (Array.isArray(message.content)) {
      for (const block of message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') texts.push(block.text);
        else if (block?.type === 'image') {
          const image = savedPng(block);
          if (image) images.push(image);
          else unavailableAttachments++;
        }
      }
    }
    const text = texts.join('\n');
    if (text || images.length || unavailableAttachments) rows.push({ role: message.role, text, images, unavailableAttachments });
  }
  return rows;
}

function historyPager() {
  const history = [], cursors = new Set();
  let count = 0, total, done = false;
  function invalid() { throw new Error('Incomplete or inconsistent saved messages page. Retry resume.'); }
  return {
    add(page) {
      if (done || !page || !Number.isSafeInteger(page.totalMessages) || page.totalMessages < 0 || !Array.isArray(page.messages)) invalid();
      total ??= page.totalMessages;
      count += page.messages.length;
      const cursor = page.nextCursor;
      if (total !== page.totalMessages || count > total || (cursor === undefined) !== (count === total)) invalid();
      if (cursor !== undefined) {
        if (typeof cursor !== 'string' || !cursor || !page.messages.length || cursors.has(cursor)) invalid();
        cursors.add(cursor);
      }
      for (const row of projectMessages(page.messages)) history.push(row);
      done = cursor === undefined;
      return cursor;
    },
    finish() {
      if (!done) invalid();
      return history;
    },
  };
}

module.exports = { expectedModel, projectMessages, historyPager };
