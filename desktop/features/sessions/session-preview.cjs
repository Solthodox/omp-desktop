// Read-only Linux v3 display adapter. Source pin and license: session-history-NOTICE.txt.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setImmediate: yieldToWindow } = require('node:timers/promises');
const { CatalogError, READ, fdPath, openDirectory, withSelectedPath, resolveScope } = require('./catalog/omp-metadata.cjs');
const { MAX_IMAGE_BYTES, MAX_IMAGES } = require('../attachments/image-input.cjs');
const { historyProjection } = require('./session-history.cjs');
const { authoredSkill } = require('./authored-skill.cjs');
const { latestFailedAssistant } = require('./session-failure.cjs');
const { messageSnippet } = require('./session-search.cjs');

const MiB = 1024 * 1024;
const MAX_RECORD = 16 * MiB;
const MAX_ENTRIES = 250_000;
const MAX_BLOCKS = 500_000;
const MAX_PICTURES = 4096;
const MEDIA_BUDGET = 512 * MiB;
const BLOB = /^blob:sha256:([a-f0-9]{64})$/;
const decoder = new TextDecoder('utf-8', { fatal: true });
const changed = () => new CatalogError('The saved chat changed while it was being read. Refresh sessions and retry.');
const malformed = () => new CatalogError('The saved conversation contains an incomplete or invalid journal record. No partial history was shown.');
const privateRoles = new Set(['system', 'developer']);
const metadata = new Set(['model_usage', 'model_change', 'thinking_level_change', 'service_tier_change', 'sampling_change',
  'custom', 'label', 'title_change', 'ttsr_injection', 'session_init', 'mode_change', 'credential_pin']);

// Fixed-size positional reads: a growing live file cannot bypass the size observed by fstat.
async function readBytes(file, size, check, startOffset = 0) {
  const bytes = Buffer.allocUnsafe(size);
  for (let offset = 0; offset < size;) {
    check();
    const { bytesRead } = await file.read(bytes, offset, Math.min(MiB, size - offset), startOffset + offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  return bytes;
}

function parseBuffer(buf) {
  if (buf.length > MAX_RECORD) throw new CatalogError('One saved record exceeds the 16 MiB passive preview limit. No partial history was shown.');
  try {
    const text = decoder.decode(buf);
    if (!text.trim()) return;
    const value = JSON.parse(text);
    if (!value || typeof value.type !== 'string') throw malformed();
    return value;
  } catch { throw malformed(); }
}

async function readRecord(file, start, end, check) {
  const size = end - start;
  if (size > MAX_RECORD) throw new CatalogError('One saved record exceeds the 16 MiB passive preview limit. No partial history was shown.');
  const buf = await readBytes(file, size, check, start);
  if (!buf) throw changed();
  return parseBuffer(buf);
}

// Branch entries are normally visited in journal order. Keep one bounded
// read-ahead chunk so a long conversation does not issue one async syscall per
// saved record, while large single records still use exact-size reads.
function createRecordReader(file, fileSize, check, chunkSize = MiB) {
  let cached, cachedStart = 0;
  return {
    async read(start, end) {
      const size = end - start;
      if (size > MAX_RECORD) throw new CatalogError('One saved record exceeds the 16 MiB passive preview limit. No partial history was shown.');
      if (cached && start >= cachedStart && end <= cachedStart + cached.length) {
        return parseBuffer(cached.subarray(start - cachedStart, end - cachedStart));
      }
      if (size > chunkSize) return readRecord(file, start, end, check);
      check();
      const length = Math.min(chunkSize, fileSize - start);
      if (length < size) throw changed();
      const buf = Buffer.allocUnsafe(length);
      for (let offset = 0; offset < length;) {
        const { bytesRead } = await file.read(buf, offset, length - offset, start + offset);
        if (!bytesRead) throw changed();
        offset += bytesRead;
      }
      cached = buf;
      cachedStart = start;
      return parseBuffer(buf.subarray(0, size));
    },
  };
}

// Stream the journal in 1 MiB chunks, indexing only byte ranges so arbitrarily
// large journals never need to be buffered in full in RAM.
async function streamActiveBranch(file, fileSize, row, check, checkpoint) {
  const index = new Map();
  let slot = false, header = false, leaf = null, self = null;
  const chunkBuf = Buffer.allocUnsafe(MiB);
  let filePos = 0;
  let lineStart = 0;
  let carry = [];
  let carryLen = 0;

  function processLine(lineBuf, start, end) {
    const entry = parseBuffer(lineBuf);
    if (!entry) return;
    if (!header) {
      if (!slot && entry.type === 'title' && entry.v === 1) { slot = true; return; }
      if (entry.type !== 'session' || entry.version !== 3 || entry.id !== row.id || entry.cwd !== row.cwd || entry.origin === 'chrome') throw changed();
      header = true;
      return;
    }
    const { id, parentId, activeLeafId } = entry;
    if (typeof id !== 'string' || !id || index.has(id) || entry.type === 'session' || entry.type === 'title' ||
        !(parentId === null || typeof parentId === 'string' && parentId) ||
        !(activeLeafId === undefined || activeLeafId === null || typeof activeLeafId === 'string' && activeLeafId)) throw malformed();
    if (index.size >= MAX_ENTRIES) throw new CatalogError(`This chat exceeds the passive preview limit of ${MAX_ENTRIES.toLocaleString()} saved entries.`);
    index.set(id, { id, parentId, start, end, reset: entry.type === 'reset_boundary' });
    leaf = activeLeafId === undefined ? id : activeLeafId;
    if (leaf === id) self = id;
  }

  while (filePos < fileSize) {
    await yieldToWindow();
    check();
    const toRead = Math.min(MiB, fileSize - filePos);
    const { bytesRead } = await file.read(chunkBuf, 0, toRead, filePos);
    if (!bytesRead) throw changed();
    let segStart = 0;
    while (segStart < bytesRead) {
      const nl = chunkBuf.indexOf(10, segStart);
      if (nl >= 0 && nl < bytesRead) {
        const piece = chunkBuf.subarray(segStart, nl);
        const lineEnd = filePos + nl;
        if (carryLen > 0) {
          if (carryLen + piece.length > MAX_RECORD) throw new CatalogError('One saved record exceeds the 16 MiB passive preview limit. No partial history was shown.');
          carry.push(Buffer.from(piece));
          const full = Buffer.concat(carry, carryLen + piece.length);
          carry = [];
          carryLen = 0;
          processLine(full, lineStart, lineEnd);
        } else {
          processLine(piece, lineStart, lineEnd);
        }
        segStart = nl + 1;
        lineStart = filePos + segStart;
      } else {
        const piece = chunkBuf.subarray(segStart, bytesRead);
        if (carryLen + piece.length > MAX_RECORD) throw new CatalogError('One saved record exceeds the 16 MiB passive preview limit. No partial history was shown.');
        carry.push(Buffer.from(piece));
        carryLen += piece.length;
        segStart = bytesRead;
      }
    }
    filePos += bytesRead;
  }
  if (carryLen > 0) {
    const full = Buffer.concat(carry, carryLen);
    processLine(full, lineStart, fileSize);
  }
  if (!header) throw malformed();
  if (checkpoint) {
    const anchor = index.get(checkpoint.decisionId);
    if (!anchor) throw changed();
    const entry = await readRecord(file, anchor.start, anchor.end, check);
    if (entry.type !== 'custom' || entry.customType !== 'omp-desktop.plan-review' ||
        entry.data?.kind !== 'decision' ||
        entry.data.recordId !== `omp-desktop-plan-review:${checkpoint.reviewId}:decision:execute`) throw changed();
    leaf = anchor.id;
  }
  if (leaf !== null && !index.has(leaf)) leaf = self; // OMP's rollback/rewrite fallback.
  const branch = [];
  while (leaf !== null) {
    const entry = index.get(leaf);
    if (!entry) throw malformed();
    index.delete(leaf); // a cycle is a corrupt path, not a reason to show a partial branch
    branch.push(entry);
    if (entry.reset) break;
    leaf = entry.parentId;
  }
  return branch.reverse();
}

function blobReader(scope, request, check) {
  let directory, initialized = false, count = 0, remaining = MEDIA_BUDGET, limited = false, external = false;
  let readSinceYield = 0;
  const cache = new Map();
  async function openStore() {
    // A CLI --session-dir/PI_CODING_AGENT_SESSION_DIR changes journals, never blobs.
    const data = scope.flat ? await resolveScope({ ...request, sessionDir: '' }) : scope;
    return openDirectory(data.anchor, [...data.parts.slice(0, -1), 'blobs']);
  }
  return {
    get external() { return external; },
    async hydrate(block) {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(block.mimeType) || typeof block.data !== 'string') return;
      const hash = BLOB.exec(block.data)?.[1];
      if (!hash && block.data.startsWith('blob:')) return; // never resolve a path or URL
      if (hash) external = true;
      if (hash && cache.has(hash)) {
        const cached = cache.get(hash);
        if (cached) block.data = cached;
        return;
      }
      if (++count > MAX_PICTURES) { limited = true; block.data = undefined; return; }
      if (!hash) {
        const size = Buffer.byteLength(block.data, 'base64');
        if (size > MAX_IMAGE_BYTES) return; // savedPng reports unavailable
        if (size > remaining) { limited = true; block.data = undefined; }
        else remaining -= size;
        return;
      }
      let file;
      try {
        if (!initialized) { initialized = true; directory = await openStore(); }
        if (!directory) return;
        file = await fs.open(path.join(fdPath(directory), hash), READ);
        const stat = await file.stat();
        if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) { cache.set(hash, null); return; }
        if (stat.size > remaining) { limited = true; return; }
        remaining -= stat.size;
        const bytes = await readBytes(file, stat.size, check);
        readSinceYield += stat.size;
        if (readSinceYield >= 4 * MiB) { readSinceYield = 0; await yieldToWindow(); check(); }
        if (bytes && createHash('sha256').update(bytes).digest('hex') === hash) {
          const b64 = bytes.toString('base64');
          cache.set(hash, b64);
          block.data = b64;
        } else {
          cache.set(hash, null);
        }
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ENXIO'].includes(error.code)) throw error;
        cache.set(hash, null);
      } finally { await file?.close(); }
    },
    get limited() { return limited; },
    close: () => { cache.clear(); return directory?.close(); },
  };
}

const validPlanId = value => typeof value === 'string' && /^[a-z\d_-]{1,128}$/iu.test(value);

// Older execution journals may lack Desktop receipts. Recover only the plan
// and approval from OMP's native envelope corroborated by its mode entry.
function inlineApprovedPlan(message, planPath) {
  if (!planPath || message?.role !== 'developer' || message.synthetic !== true) return;
  const text = message.content?.length === 1 && message.content[0]?.type === 'text' && message.content[0].text;
  if (typeof text !== 'string' || !/^Plan approved\.\n(?:- History usable; the plan below authoritative if it conflicts with earlier exploration\.\n)?\n<instruction>\n/u.test(text)) return;
  const opener = `\n</instruction>\n\n<plan path="${planPath}">\n`;
  const start = text.indexOf(opener), end = text.lastIndexOf('\n</plan>\n\n<critical>');
  if (start < 0 || end <= start + opener.length || !text.endsWith('</critical>')) return;
  return text.slice(start + opener.length, Math.min(end, start + opener.length + 100000));
}

// A preview can show the last saved occupancy, not the live tokenizer's
// current estimate (which also includes unsaved messages and tool schemas).
function recordContextUsage(saved, message) {
  if (message?.role !== 'assistant' || message.synthetic === true || message.model === '<synthetic>') return;
  const { provider, model, usage, contextSnapshot } = message;
  const cost = Number(usage?.cost?.total);
  if (Number.isFinite(cost) && cost >= 0) saved.cost = (saved.cost || 0) + cost;
  if (!['stop', 'length', 'toolUse'].includes(message.stopReason)) return;
  if (typeof provider !== 'string' || typeof model !== 'string' ||
      !/^[\w.-]{1,100}$/u.test(provider) || !/^[^\s\p{C}]{1,512}$/u.test(model)) return;
  saved.model = { provider, id: model };
  const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
  const providerTokens = count(usage?.contextTokens) ||
    (count(usage?.input) + count(usage?.cacheRead) + count(usage?.cacheWrite));
  const tokens = count(contextSnapshot?.promptTokens) || providerTokens;
  if (tokens > 0 && Number.isSafeInteger(tokens)) {
    saved.tokens = Math.max(0, tokens - count(contextSnapshot?.historyRewriteTokensRemoved));
  }
}

async function projectBranch(reader, branch, blobs, check, textOnly = false, plan, savedContext, tailEntries) {
  const projection = historyProjection({ textOnly });
  let blocks = 0, nextYield = MiB, work = 0;
  for (const { start, end, id } of branch) {
    work += end - start;
    if (work >= nextYield) { await yieldToWindow(); check(); nextYield = work + MiB; }
    const entry = await reader.read(start, end);
    if (tailEntries) {
      tailEntries.push(entry);
      if (tailEntries.length > 32) tailEntries.shift();
    }
    let message;
    switch (entry.type) {
      case 'message':
        message = entry.message;
        if (savedContext) recordContextUsage(savedContext, message);
        break;
      case 'mode_change':
        if (plan) {
          const file = entry.data?.approvedPlanFilePath;
          plan.path = entry.mode === 'none' && typeof file === 'string' && file.length < 4096 &&
            !/["<>\p{C}]/u.test(file) ? file : undefined;
          if (entry.mode === 'plan') plan.reviewed = false;
        }
        continue;
      case 'custom_message': message = entry; message.role = 'custom'; break;
      case 'custom':
        if (plan && entry.customType === 'omp-desktop.plan-origin') {
          const { sourceId, reviewId, decisionId } = entry.data ?? {};
          if ([sourceId, reviewId, decisionId].every(validPlanId)) {
            plan.origin = plan.origin === undefined ? { sourceId, reviewId, decisionId } : null;
          }
        }
        if (!textOnly && entry.customType === 'omp-desktop.plan-review' &&
            typeof entry.data?.content === 'string' && ['preview', 'decision'].includes(entry.data.kind) &&
            typeof entry.data.recordId === 'string') {
          projection.notice(entry.data.content, {
            planReceipt: { recordId: entry.data.recordId, kind: entry.data.kind },
          });
          if (plan) {
            if (entry.data.kind === 'preview') {
              const reviewId = (typeof entry.data.reviewId === 'string' && entry.data.reviewId) ||
                /^omp-desktop-plan-review:([^:]+):preview$/u.exec(entry.data.recordId)?.[1];
              if (reviewId) {
                const match = /^# Plan review:\s*([^\n]+)\n\n([\s\S]*)$/u.exec(entry.data.content);
                const title = (typeof entry.data.title === 'string' && entry.data.title.trim()) ||
                  (match?.[1]?.trim()) || 'Plan review';
                const planBody = match ? match[2] : entry.data.content;
                plan.pendingReview = {
                  reviewId,
                  title: title.slice(0, 200),
                  content: planBody,
                  options: sanitizeReopenedPlanOptions(entry.data.options),
                };
              }
            } else if (entry.data.kind === 'decision') {
              if (/:decision:(execute|compact|keep)$/u.test(entry.data.recordId)) plan.reviewed = true;
              if (/:decision:(execute|compact|keep|refine)$/u.test(entry.data.recordId)) plan.pendingReview = null;
            }
          }
        }
        continue;
      case 'reset_boundary': if (!textOnly) projection.notice('OMP cleared the conversation before this point.'); continue;
      case 'compaction':
        if (!textOnly) projection.compaction(entry);
        if (savedContext) savedContext.tokens = Number.isSafeInteger(entry.tokensAfter) && entry.tokensAfter >= 0 ? entry.tokensAfter : undefined;
        continue;
      case 'branch_summary':
        if (!textOnly) projection.notice(typeof entry.summary === 'string' && entry.summary ?
          `Branch summary\n${entry.summary}` : 'Branch summary');
        continue;
      case 'model_change':
        if (savedContext && typeof entry.provider === 'string' && typeof entry.modelId === 'string' &&
            /^[\w.-]{1,100}$/u.test(entry.provider) && /^[^\s\p{C}]{1,512}$/u.test(entry.modelId)) {
          savedContext.model = { provider: entry.provider, id: entry.modelId };
        }
        continue;
      case 'thinking_level_change':
        if (savedContext && typeof entry.thinkingLevel === 'string' && /^[a-z]{1,16}$/u.test(entry.thinkingLevel)) {
          savedContext.effort = entry.thinkingLevel;
        }
        continue;
      default:
        if (!textOnly && !metadata.has(entry.type)) projection.notice('A saved OMP event cannot be displayed in this desktop preview.');
        continue;
    }
    if (plan?.path && message?.role === 'developer' && message.synthetic === true) {
      const content = !plan.reviewed && inlineApprovedPlan(message, plan.path);
      plan.path = undefined;
      const originFallback = Boolean(plan.origin && !plan.originApproved && content);
      if (originFallback) plan.originApproved = true;
      plan.reviewed = false;
      if (content) {
        const receipt = { fallback: true, ...(originFallback && { originFallback: true }) };
        projection.notice(`# Plan review: Approved plan\n\n${content}`, {
          planReceipt: { ...receipt, kind: 'preview', recordId: `native-plan:${id}:preview` },
        });
        // The native directive establishes approval, not a user quote.
        projection.notice('Plan approved', {
          planReceipt: { ...receipt, kind: 'approval', recordId: `native-plan:${id}:approval` },
        });
        plan.pendingReview = null;
      }
    }
    if (!message || typeof message.role !== 'string') throw malformed();
    if (message.synthetic === true || privateRoles.has(message.role) || message.role === 'user' && message.attribution === 'agent') continue;
    if (plan?.pendingReview && message.role === 'user') plan.pendingReview = null;
    const syntheticFailure = message.role === 'assistant' && message.stopReason === 'error' && message.model === '<synthetic>';
    if (textOnly && syntheticFailure) continue;
    if (message.role === 'custom' && message.customType === 'skill-prompt') {
      const skill = authoredSkill(message);
      if (!skill?.text) {
        if (skill && !textOnly) projection.notice('The saved skill invocation has no displayable prompt.');
        continue;
      }
      if (!textOnly) for (const block of skill.blocks) await blobs.hydrate(block);
      projection.add([message], id, entry.timestamp);
      continue;
    }
    if (textOnly) {
      if (Array.isArray(message.content)) {
        blocks += message.content.length;
        if (blocks > MAX_BLOCKS) throw new CatalogError('This conversation exceeds the passive preview limit of 100,000 content blocks.');
      }
      if (message.role === 'user' || message.role === 'assistant') projection.add([message], id, entry.timestamp);
      continue;
    }
    if (message.role === 'custom' && message.display !== true) continue;
    if (!['user', 'assistant', 'toolResult', 'custom'].includes(message.role)) {
      projection.notice('A saved OMP message cannot be displayed in this desktop preview.');
      continue;
    }
    const content = message.content;
    let unsupported = false;
    if (Array.isArray(content)) {
      blocks += content.length;
      if (blocks > MAX_BLOCKS) throw new CatalogError('This conversation exceeds the passive preview limit of 100,000 content blocks.');
      let images = 0;
      for (const block of content) {
        if (block?.type === 'image') {
          if (message.role !== 'toolResult' || ++images <= MAX_IMAGES) await blobs.hydrate(block);
        } else if (block?.type === 'text') unsupported ||= typeof block.text !== 'string';
        else if (block?.type === 'toolCall') unsupported ||= message.role !== 'assistant' || typeof block.name !== 'string' || typeof block.id !== 'string';
        else if (block?.type !== 'thinking' && block?.type !== 'redactedThinking') unsupported = true;
      }
    } else if (typeof content !== 'string') unsupported = true;
    if (!syntheticFailure) projection.add([message], id, entry.timestamp);
    if (unsupported) projection.notice('This saved message contains content the desktop cannot display.');
    if (message.role === 'assistant') {
      if (message.stopReason === 'error') projection.notice('The saved model request failed.');
      if (message.stopReason === 'aborted') projection.notice('The saved model request was interrupted.');
    }
  }
  if (!textOnly && blobs.limited) projection.notice(`Additional saved images exceed the passive preview limit of ${MAX_PICTURES.toLocaleString()} images or ${MEDIA_BUDGET / MiB} MiB.`);
  return projection.finish(false);
}

async function readBranch(scope, row, check, project, checkpoint) {
  return withSelectedPath(scope, row, async selected => {
    const file = await fs.open(selected, READ);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || `${before.dev}:${before.ino}:${before.birthtimeNs}` !== row.identity) throw changed();
      check();
      const fileSize = Number(before.size);
      const branch = await streamActiveBranch(file, fileSize, row, check, checkpoint);
      const reader = createRecordReader(file, fileSize, check);
      const result = await project(file, branch, reader);
      const after = await file.stat({ bigint: true });
      if (after.size !== before.size || after.ctimeNs !== before.ctimeNs) throw changed();
      return result;
    } finally { await file.close(); }
  }).then(result => { if (!result) throw changed(); return result; });
}

async function readSessionPreview(scope, request, row, check, checkpoint) {
  const blobs = blobReader(scope, request, check);
  try {
    return await readBranch(scope, row, check, async (file, branch, reader) => {
      const plan = {}, savedContext = {}, tailEntries = [];
      const history = await projectBranch(reader, branch, blobs, check, false, plan, savedContext, tailEntries);
      if (checkpoint && !history.some(entry =>
        entry.planReceipt?.recordId === `omp-desktop-plan-review:${checkpoint.reviewId}:preview`)) throw changed();
      const failedEntryId = latestFailedAssistant(tailEntries.reverse());
      return { history, leafId: branch.at(-1)?.id ?? null, ...(failedEntryId && { failedEntryId }),
        ...((savedContext.model || savedContext.tokens !== undefined) && { contextAnchor: savedContext }),
        ...(plan.origin && { planOrigin: plan.origin }),
        ...(plan.pendingReview && { pendingPlanReview: plan.pendingReview }),
        ...(blobs.external && { hasBlobs: true }) };
    }, checkpoint);
  } finally { await blobs.close(); }
}

function defaultReopenedPlanOptions() {
  return [
    { id: 'execute', label: 'Yes, implement it', enabled: true },
    { id: 'compact', label: 'Yes, implement and compact context', enabled: true },
    { id: 'keep', label: 'Yes, implement and keep context', enabled: true },
    { id: 'save', label: 'Save this plan', enabled: true },
    { id: 'refine', label: 'Request changes', enabled: true },
  ];
}

function sanitizeReopenedPlanOptions(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return defaultReopenedPlanOptions();
  const valid = [];
  for (const option of raw) {
    if (!option || typeof option !== 'object' ||
        !['execute', 'compact', 'keep', 'save', 'refine'].includes(option.id) ||
        typeof option.label !== 'string' || !option.label.trim() ||
        typeof option.enabled !== 'boolean') continue;
    valid.push({
      id: option.id,
      label: option.label.slice(0, 200),
      enabled: option.enabled,
      ...(typeof option.reason === 'string' ? { reason: option.reason.slice(0, 500) } : {}),
      ...(Array.isArray(option.roleTiers) ? {
        roleTiers: option.roleTiers.filter(role => typeof role === 'string' && role.trim()).map(role => role.slice(0, 80)).slice(0, 16),
      } : {}),
    });
  }
  return valid.length ? valid : defaultReopenedPlanOptions();
}

async function searchSavedMessages(scope, row, query, check) {
  const history = await readBranch(scope, row, check, (file, branch, reader) => projectBranch(reader, branch, null, check, true));
  let work = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i];
    work += message.text.length;
    if (work >= MiB) { await yieldToWindow(); check(); work = 0; }
    const snippet = messageSnippet(message.text, query);
    if (snippet !== undefined) return { entryId: message.entryId, snippet };
  }
  return undefined;
}

async function statSelected(scope, row) {
  return withSelectedPath(scope, row, async selected => {
    const file = await fs.open(selected, READ);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || `${info.dev}:${info.ino}:${info.birthtimeNs}` !== row.identity) return null;
      return `${row.path}\0${row.identity}\0${info.size}\0${info.mtimeNs}\0${info.ctimeNs}`;
    } finally { await file.close(); }
  });
}

module.exports = { readSessionPreview, searchSavedMessages, statSelected };
