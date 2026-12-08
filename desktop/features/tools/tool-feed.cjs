const { stripVTControlCharacters } = require('node:util');
const { isAbsolute } = require('node:path');
const { savedPng, MAX_IMAGES } = require('../attachments/image-input.cjs');

const LIMIT = 4096;
const TRUNCATED = '\n[Preview truncated]';
const WITHHELD = 'Sensitive preview withheld.';
const NONE = Object.freeze([]);
const MAX_FILES = 8;
const EMPTY_RESULT = 'No displayable result.';
// Unknown tools can still show their name, lifecycle and text result. Never
// serialize arbitrary arguments, details, a stream delta or provider metadata.
const INPUTS = new Map(Object.entries({
  read: ['path'], write: ['path', 'content'], edit: ['path', 'input'],
  bash: ['command'], grep: ['pattern', 'path'], glob: ['path'],
}));
const CREDENTIAL_TOOL = /(?:^|[_.-])(?:secrets?|credentials?|passwords?|tokens?|auth)(?:$|[_.-])/i;
const CREDENTIAL_FILE = /(?:^|[\s/\\:'"=])(?:\.env(?:\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.gnupg|\.kube|\.docker[/\\]config\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?|(?:auth|credentials?|secrets?|tokens?)(?:\.(?:json|ya?ml|toml|ini|db|sqlite))?)(?=$|[\s/\\:,;#?'"|&])|\.(?:pem|p12|pfx|key)(?=$|[\s:,;#?'"|&])/i;
const CREDENTIAL_TEXT = /-----BEGIN [^\r\n-]*PRIVATE KEY-----|(?:authorization|password|passwd|secret|cookie|credential|api[-_]?key|private[-_]?key|access[-_]?key|token)[\w-]{0,40}["']?\s*[:=]|\b(?:bearer|basic) +[\w+/=-]+|:\/\/[^/\s@]+@/i;
const NON_DISPLAY = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function validKey(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/\p{C}/u.test(value) && !CREDENTIAL_TEXT.test(value);
}

function validToolCall(block) {
  return block?.type === 'toolCall' && validKey(block.id, 1024) && validKey(block.name, 256);
}

function displayText(value) {
  const clean = stripVTControlCharacters(value).replace(NON_DISPLAY, '');
  return CREDENTIAL_TEXT.test(clean) ? WITHHELD : clean;
}

// Size the complete preview, not each line of a potentially large result.
function preview(parts) {
  let text = '';
  for (const part of parts) {
    if (typeof part !== 'string' || !part) continue;
    const separator = text ? '\n' : '';
    const remaining = LIMIT - text.length - separator.length;
    const prefix = part.slice(0, Math.max(0, remaining));
    const clean = displayText(prefix);
    if (clean === WITHHELD) return WITHHELD;
    text += separator + clean;
    if (part.length > remaining) return text.slice(0, LIMIT - TRUNCATED.length) + TRUNCATED;
  }
  return text;
}

function sensitiveField(key, value) {
  if (typeof value !== 'string') return false;
  // Don't inspect unbounded commands or patches to guess what they touch.
  // A long write body only contributes its bounded prefix to the preview.
  if (value.length > LIMIT && key !== 'content') return true;
  const displayed = stripVTControlCharacters(value.slice(0, LIMIT + 1)).replace(NON_DISPLAY, '');
  return CREDENTIAL_FILE.test(displayed) || CREDENTIAL_TEXT.test(displayed);
}

function* argumentLines(name, args) {
  for (const key of INPUTS.get(name) || NONE) {
    if (typeof args?.[key] === 'string') yield `${key}: ${args[key].slice(0, LIMIT + 1)}`;
  }
}

function sameChanges(a, b) {
  return a === b || Boolean(a && b && a.length === b.length && a.every((change, i) => {
    const other = b[i];
    return change.path === other.path && change.sourcePath === other.sourcePath &&
      change.operation === other.operation && change.diff === other.diff && change.omitted === other.omitted;
  }));
}

function primaryTarget(name, args) {
  const key = name === 'bash' ? 'command' : INPUTS.has(name) ? 'path' : undefined;
  const value = key && args?.[key];
  if (typeof value !== 'string') return;
  const clean = displayText(value).replace(/[\r\n\t]+/g, ' ').trim();
  if (clean && clean !== WITHHELD) return clean.length > 160 ? clean.slice(0, 159) + '…' : clean;
}

// Do not trim or resolve paths: they convey OMP's exact display target, never
// an address the desktop should open. Oversized paths are not excerpts.
function checkedPath(value, max) {
  if (typeof value !== 'string') return;
  if (value.length > max) return;
  const clean = displayText(value);
  if (clean === WITHHELD || sensitiveField('path', clean)) return WITHHELD;
  if (clean === value && /\S/u.test(clean) && !/[\p{C}\r\n]/u.test(clean) && !/^[\w+.-]+:/.test(clean)) return clean;
}

function editChanges(files) {
  let remaining = LIMIT, changesOmitted = files.length > MAX_FILES;
  const changes = [];
  for (let i = 0; i < Math.min(files.length, MAX_FILES); i++) {
    const file = files[i];
    if (!file || typeof file !== 'object' || Array.isArray(file) || file.isError === true) continue;
    const change = {};
    for (const key of ['path', 'sourcePath']) {
      const value = file[key];
      const safe = checkedPath(value, LIMIT);
      if (safe === WITHHELD) return WITHHELD;
      if (safe && safe.length <= remaining) {
        change[key] = safe;
        remaining -= safe.length;
      } else if (typeof value === 'string' && value.length > remaining) changesOmitted = true;
    }
    if (file.op === 'create' || file.op === 'update' || file.op === 'delete') change.operation = file.op;
    if (file.diffOmitted === true) change.omitted = true;
    if (typeof file.diff === 'string' && file.diff) {
      const prefix = displayText(file.diff.slice(0, remaining));
      if (prefix === WITHHELD || sensitiveField('content', prefix) ||
          CREDENTIAL_FILE.test(prefix.replace(/^[+-](?:\d+[|│])?/gm, ''))) return WITHHELD;
      if (!change.omitted) {
        if (file.diff.length > remaining) {
          change.diff = prefix.slice(0, prefix.lastIndexOf('\n') + 1);
          change.omitted = changesOmitted = true;
        } else if (prefix) change.diff = prefix;
        remaining -= change.diff?.length ?? 0;
      }
    }
    if (change.path || change.sourcePath || change.diff !== undefined || change.omitted) changes.push(change);
  }
  return { ...(changes.length && { changes }), ...(changesOmitted && { changesOmitted }) };
}

function fileSource(value, max) {
  const safe = checkedPath(value, max);
  if (safe === WITHHELD) return WITHHELD;
  if (safe && isAbsolute(safe) && !safe.startsWith('//') && !safe.endsWith('/')) return safe;
}

function webSource(value) {
  if (typeof value !== 'string' || value.length > 512 || !/^https?:\/\/[^\s\\?#]+$/iu.test(value) ||
      /[\p{C}]/u.test(value)) return;
  try {
    const url = new URL(value);
    const decoded = decodeURIComponent(value);
    if (url.username || url.password || displayText(decoded) !== decoded || sensitiveField('path', decoded)) return;
    return value;
  } catch { return; }
}

function readSources(details) {
  if (!details || details.isDirectory === true) return;
  if (Array.isArray(details.displayReadTargetLinks)) {
    const sources = [];
    for (const value of details.displayReadTargetLinks) {
      const target = fileSource(value, 512);
      if (target === WITHHELD) return WITHHELD;
      if (target && !sources.some(source => source.target === target)) sources.push({ kind: 'file', target });
      if (sources.length === MAX_FILES) break;
    }
    return sources.length ? sources : undefined;
  }
  const source = details.meta?.source;
  const url = details.finalUrl ?? details.url ?? (source?.type === 'url' ? source.value : undefined);
  if (details.kind === 'url' || url !== undefined) {
    const target = webSource(url);
    if (target) return [{ kind: 'web', target }];
  } else {
    const target = fileSource(details.resolvedPath ?? (source?.type === 'path' ? source.value : undefined), 512);
    if (target === WITHHELD) return WITHHELD;
    if (target) return [{ kind: 'file', target }];
  }
}

function* resultLines(content) {
  for (const part of content) if (part?.type === 'text') yield part.text;
}

function resultHasText(card) {
  return card.resultText !== EMPTY_RESULT && card.resultText !== WITHHELD && /\S/u.test(card.resultText);
}

function outcome(name, result, isError) {
  if (!isError) return 'completed';
  const details = result?.details;
  if (details?.__synthetic === true && (details.source === 'assistant_stop_aborted' || details.source === 'interrupt_skipped') ||
      details?.__interrupted === true && details.source === 'interrupt_skipped') return 'interrupted';
  const part = result?.content?.length === 1 && result.content[0];
  const text = part?.type === 'text' && part.text;
  // Exact pinned wrapper errors. For example, reading those very same words
  // from a file is a successful read; a longer generic error isn't a denial.
  if (text === `Tool call denied by user: ${name}` || text === `Tool call denied by extension: ${name}` ||
      text === `Tool "${name}" is blocked by user policy.\nTo allow: remove "tools.approval.${name}: deny" from config.` ||
      text === `Tool "${name}" is blocked by tool policy.`) return 'denied';
  if (text === 'Tool execution was aborted.' || text === 'Tool was not executed because the run was aborted: Request was aborted.' ||
      text === 'RPC client disconnected before extension UI response completed') return 'interrupted';
  return 'failed';
}

// One reducer per child or staged history snapshot. A terminal ID is retained
// without its payload: a toolResult echo cannot duplicate or revive the card.
function createToolFeed() {
  const pending = new Map(), finished = new Set();

  function update(id, name, state, args, result, stream, isError) {
    if (!validKey(id, 1024) || !validKey(name, 256) || finished.has(id)) return;
    const old = pending.get(id);
    if (old && old.card.name !== name) return;
    const final = state === 'end';
    const sensitive = old?.sensitive || CREDENTIAL_TOOL.test(name) ||
      (args && INPUTS.get(name)?.some(key => sensitiveField(key, args[key])));
    const knownPath = old?.knownPath || typeof args?.path === 'string' && !!args.path;
    const withholdResult = sensitive || (name === 'read' || name === 'write') && !knownPath;
    const argumentsText = args && (name !== 'write' || knownPath) && !sensitive ? preview(argumentLines(name, args)) : '';
    const card = {
      toolCallId: id, name,
      state: final ? outcome(name, result, isError) : old?.card.state === 'running' ? 'running' : state,
      argumentsText: sensitive ? WITHHELD : argumentsText || old?.card.argumentsText || '',
      resultText: sensitive ? WITHHELD : old?.card.resultText === WITHHELD ? '' : old?.card.resultText || '',
    };
    let withheld = sensitive || card.argumentsText === WITHHELD;
    if (!withheld) {
      const target = primaryTarget(name, args) ?? old?.card.target;
      if (target) card.target = target;
    }
    if (result || final) {
      const content = Array.isArray(result?.content) ? result.content : NONE;
      if (withholdResult) card.resultText = WITHHELD;
      else if (result?.details?.__synthetic === true && result.details.source === 'assistant_stop_error') {
        // OMP's synthetic text can include a raw upstream provider error body.
        card.resultText = 'Tool did not execute because the model request failed.';
      } else {
        card.resultText = preview(resultLines(content));
        if (final && card.resultText !== WITHHELD) {
          let seen = 0;
          for (const part of content) {
            if (part?.type !== 'image') continue;
            const image = ++seen <= MAX_IMAGES && savedPng(part);
            if (image) (card.images ??= []).push(image);
            else card.unavailableAttachments = (card.unavailableAttachments ?? 0) + 1;
          }
          if (!card.resultText && !seen) card.resultText = EMPTY_RESULT;
        }
      }
    }
    withheld ||= !withholdResult && card.resultText === WITHHELD;
    if (!withheld && !withholdResult) {
      const details = result?.details;
      if (name === 'edit') {
        let payload;
        if (final && card.state === 'completed' && details) {
          payload = editChanges(Array.isArray(details.perFileResults) ? details.perFileResults : [details]);
        } else if (!final && Array.isArray(stream?.files)) payload = editChanges(stream.files);
        else if (!final && old) payload = {
          ...(old.card.changes && { changes: old.card.changes }),
          ...(old.card.changesOmitted && { changesOmitted: true }),
        };
        if (payload === WITHHELD) withheld = true;
        else if (payload) Object.assign(card, payload);
      } else if (card.state === 'completed' && name === 'write') {
        const path = fileSource(details?.resolvedPath, LIMIT);
        if (path === WITHHELD) withheld = true;
        else if (path) card.changes = [{ path, operation: 'write' }];
      } else if (card.state === 'completed' && name === 'read' && (resultHasText(card) || card.images?.length)) {
        const sources = readSources(details);
        if (sources === WITHHELD) withheld = true;
        else if (sources) card.sources = sources;
      }
    }
    if (withheld) {
      card.argumentsText = card.resultText = WITHHELD;
      delete card.target;
      delete card.changes;
      delete card.changesOmitted;
      delete card.images;
      delete card.unavailableAttachments;
    }
    if (final) {
      finished.add(id);
      pending.delete(id);
    } else {
      // A subsequent partial can omit the header/argument that first revealed
      // this was credential material. Do not expose the remaining value.
      pending.set(id, { card, knownPath, sensitive: withheld });
      if (old && old.card.state === card.state && old.card.argumentsText === card.argumentsText &&
          old.card.resultText === card.resultText && old.card.target === card.target &&
          old.card.changesOmitted === card.changesOmitted &&
          sameChanges(old.card.changes, card.changes)) return;
    }
    return card;
  }

  function request(block) {
    if (block?.type === 'toolCall') return update(block.id, block.name, 'requested', block.arguments);
  }
  function result(message) {
    return update(message.toolCallId, message.toolName, 'end', null, message, null, message.isError === true);
  }
  return {
    request, result,
    accept(event) {
      let card;
      switch (event.type) {
        case 'tool_execution_start': card = update(event.toolCallId, event.toolName, 'requested', event.args); break;
        case 'tool_stream_update': card = update(event.toolCallId, event.toolName, 'requested', null, null, event.update); break;
        case 'tool_execution_update': card = update(event.toolCallId, event.toolName, 'running', event.args, event.partialResult); break;
        case 'tool_execution_end': card = update(event.toolCallId, event.toolName, 'end', null, event.result, null, event.isError === true); break;
        case 'message_update': {
          const delta = event.assistantMessageEvent;
          if (event.message?.role === 'assistant' && delta?.type === 'toolcall_end') card = request(delta.toolCall);
          break;
        }
        case 'message_end':
          if (event.message?.role === 'toolResult') card = result(event.message);
          else if (event.message?.role === 'assistant' && Array.isArray(event.message.content)) {
            const cards = [];
            for (const block of event.message.content) {
              card = request(block);
              if (card) cards.push(card);
            }
            return cards;
          }
      }
      return card ? [card] : NONE;
    },
    interrupt() {
      const cards = [];
      for (const [id, { card }] of pending) {
        finished.add(id);
        const { changes, changesOmitted, ...rest } = card;
        cards.push({ ...rest, state: 'interrupted' });
      }
      pending.clear();
      return cards;
    },
  };
}

module.exports = { createToolFeed, displayText, validToolCall, WITHHELD };
