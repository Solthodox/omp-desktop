const { stripVTControlCharacters } = require('node:util');
const { savedImage, MAX_IMAGES } = require('../attachments/image-input.cjs');

const LIMIT = 4096;
const MAX_EDIT_FILES = 8;
const MAX_TARGET = 160;
const MAX_PROGRESS = 160;
const TRUNCATED = '\n[Preview truncated]';
const WITHHELD = 'Sensitive preview withheld.';
const NONE = Object.freeze([]);
// Unknown tools can still show their name, lifecycle and text result. Never
// serialize arbitrary arguments, details, a stream delta or provider metadata.
const INPUTS = new Map(Object.entries({
  read: ['path'], write: ['path', 'content'], edit: ['path', 'input'],
  bash: ['command'], grep: ['pattern', 'path'], glob: ['path'],
}));
const CREDENTIAL_TOOL = /(?:^|[_.-])(?:secrets?|credentials?|passwords?|tokens?|auth)(?:$|[_.-])/i;
const CREDENTIAL_FILE = /(?:^|[\s/\\:'"=])(?:\.env(?:\.[\w.-]+)?|\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.ssh|\.aws|\.gnupg|\.kube|\.docker[/\\]config\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:_sk)?|(?:auth|credentials?|secrets?|tokens?)\.(?:json|ya?ml|toml|ini|db|sqlite|env|conf|cfg))(?=$|[\s/\\:,;#?'"|&])|\.(?:pem|p12|pfx|key)(?=$|[\s:,;#?'"|&])/i;
const CREDENTIAL_ALWAYS = /-----BEGIN [^\r\n-]*PRIVATE KEY-----|\bauthorization["']?\s*:(?!:)|\b(?:bearer|basic) +[A-Za-z0-9+/_.-]{4,}=*|:\/\/[^/\s@:]+:[^/\s@]+@|\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/i;
const CREDENTIAL_ASSIGNMENT = /\b(?:(?:access|refresh|id|auth|api|bearer|oauth|session|client|csrf|gh|github|npm|slack|discord|openai|anthropic|deepseek)[-_]?)?(?:token|api[-_]?key|private[-_]?key|access[-_]?key|secret[-_]?key|client[-_]?secret|secret|password|passwd|cookie|credential)["']?\s*(?:(?<!:):(?!:)|=(?![=>]))\s*([^\r\n,;\])}>]+)/gi;
const NON_SECRET_VALUE = /^(?:true|false|null|undefined|none|nil|nan|[+-]?(?:\d+(?:[._]\d+)*|0x[0-9a-f]{1,8})|0x[0-9a-f]{40}|(?:string|number|boolean|bool|int\d*|uint\d*|bytes\d*|address|unknown|any|void|never|object|symbol|bigint|ierc\d+|erc\d+|msg\.sender|address\s*\(\s*0\s*\))(?:\s*(?:\[\]|\?|\|\s*(?:null|undefined)))?)$/i;
const NON_DISPLAY = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function isNonSecretValue(raw) {
  let text = String(raw || '').trim();
  if (!text || text === '{' || text === '[' || text === '{}' || text === '[]') return true;
  if ((text.startsWith('"') && text.endsWith('"')) ||
      (text.startsWith("'") && text.endsWith("'")) ||
      (text.startsWith('`') && text.endsWith('`'))) {
    text = text.slice(1, -1).trim();
    if (!text) return true;
  }
  return NON_SECRET_VALUE.test(text);
}

function hasCredentialText(value) {
  if (typeof value !== 'string' || !value) return false;
  if (CREDENTIAL_ALWAYS.test(value)) return true;
  CREDENTIAL_ASSIGNMENT.lastIndex = 0;
  let match;
  while ((match = CREDENTIAL_ASSIGNMENT.exec(value)) !== null) {
    if (!isNonSecretValue(match[1])) return true;
  }
  return false;
}

function validKey(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !/\p{C}/u.test(value) && !hasCredentialText(value);
}

function validToolCall(block) {
  return block?.type === 'toolCall' && validKey(block.id, 1024) && validKey(block.name, 256);
}

function displayText(value) {
  if (typeof value !== 'string') return '';
  const clean = stripVTControlCharacters(value).replace(NON_DISPLAY, '');
  return hasCredentialText(clean) ? WITHHELD : clean;
}

function boundedText(value, max) {
  if (typeof value !== 'string') return '';
  const clipped = value.length > max ? value.slice(0, max) : value;
  return displayText(clipped);
}

function primaryTarget(name, args) {
  const values = INPUTS.get(name) || NONE;
  const key = values.includes('path') ? 'path' : values[0];
  const value = typeof args?.[key] === 'string' ? args[key] : '';
  if (!value || sensitiveField(key, value)) return '';
  return boundedText(value.replace(/\s+/g, ' ').trim(), MAX_TARGET);
}

function editChanges(files, kind) {
  if (!Array.isArray(files)) return undefined;
  const output = [];
  let size = 0, truncated = false;
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || typeof file.diff !== 'string') continue;
    if (output.length >= MAX_EDIT_FILES) { truncated = true; break; }
    if (sensitiveField('path', file.path) || sensitiveField('content', file.diff)) return { withheld: true, kind };
    const path = boundedText(file.path, LIMIT);
    const remaining = LIMIT - size - path.length;
    if (remaining <= 0) { truncated = true; break; }
    const diff = boundedText(file.diff, remaining);
    if (diff === WITHHELD) return { withheld: true, kind };
    output.push({ path, diff });
    size += path.length + diff.length;
    if (diff.length < file.diff.length) { truncated = true; break; }
  }
  return output.length || truncated ? { kind, files: output, truncated } : undefined;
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
  const displayed = value.slice(0, LIMIT + 1);
  return CREDENTIAL_FILE.test(displayed) || hasCredentialText(displayed);
}

function* argumentLines(name, args) {
  for (const key of INPUTS.get(name) || NONE) {
    if (typeof args?.[key] === 'string') yield `${key}: ${args[key].slice(0, LIMIT + 1)}`;
  }
}

function* streamLines(name, update) {
  // edit's streamed batch describes a proposed change, not tool execution.
  if (name === 'edit' && Array.isArray(update?.files)) {
    for (const file of update.files) {
      yield file?.path;
      yield file?.diff;
    }
  }
}

function* resultLines(content) {
  for (const part of content) if (part?.type === 'text') yield part.text;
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
function subagentHandle(id, nested = true) {
  if (!validKey(id, 256)) return 'Subagent';
  const handle = boundedText(id, MAX_TARGET);
  return nested ? handle.replaceAll('.', '>') : handle;
}

const CHILD_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled']);
function projectChildren(result) {
  const details = result?.details || result;
  const taskResults = !Array.isArray(result) && !Array.isArray(details?.jobs) && Array.isArray(details?.results);
  const jobs = Array.isArray(result) ? result : taskResults ? details.results : details?.jobs;
  if (!Array.isArray(jobs)) return undefined;
  const children = [];
  for (const job of jobs) {
    if (children.length >= 64) break;
    const id = job?.jobId ?? job?.id;
    if ((!taskResults && job?.type !== 'task') || !validKey(id, 256)) continue;
    const status = CHILD_STATUSES.has(job.status) ? job.status :
      Number.isFinite(job.exitCode) ? job.exitCode === 0 ? 'completed' : 'failed' : undefined;
    if (!status) continue;
    const child = { key: id, name: subagentHandle(id, taskResults), status };
    const task = boundedText(job.intent || job.task || job.label || '', MAX_PROGRESS);
    const childResult = boundedText(job.resultText || job.errorText || job.output || job.result || '', MAX_PROGRESS);
    if (task && task !== WITHHELD) child.task = task;
    if (childResult && childResult !== WITHHELD) child.result = childResult;
    if (Number.isFinite(job.durationMs) && job.durationMs >= 0) child.durationMs = job.durationMs;
    children.push(child);
  }
  return children;
}



function createToolFeed() {
  const pending = new Map(), finished = new Set();

  function update(id, name, state, args, result, stream, isError, partialResult) {
    if (!validKey(id, 1024) || !validKey(name, 256) || finished.has(id)) return;
    const old = pending.get(id);
    if (old && old.card.name !== name) return;
    const final = state === 'end';
    const partialParts = Array.isArray(partialResult?.content) ? partialResult.content : NONE;
    const partialText = partialResult ? preview(resultLines(partialParts)) : '';
    const sensitive = old?.sensitive || CREDENTIAL_TOOL.test(name) ||
      (args && (INPUTS.get(name)?.some(key => sensitiveField(key, args[key])) || sensitiveField('i', args.i))) ||
      (name === 'edit' && Array.isArray(stream?.files) && stream.files.some(file => sensitiveField('path', file?.path) || sensitiveField('content', file?.diff))) ||
      partialText === WITHHELD || partialParts.some(part => part?.type === 'text' && sensitiveField('content', part.text));
    const children = !sensitive && ['wait', 'task'].includes(name) ?
      projectChildren(partialResult) ?? projectChildren(result) : undefined;
    const knownPath = old?.knownPath || typeof args?.path === 'string' && !!args.path;
    const withholdResult = sensitive || (name === 'read' || name === 'write') && !knownPath;
    const argumentsText = args && (name !== 'write' || knownPath) && !sensitive ? preview(argumentLines(name, args)) : '';
    const intent = sensitive ? '' : boundedText(args?.i, 160) || old?.card.intent || '';
    const card = {
      toolCallId: id, name, intent,
      state: final ? outcome(name, result, isError) : old?.card.state === 'running' ? 'running' : state,
      argumentsText: sensitive ? WITHHELD : argumentsText || old?.card.argumentsText || '',
      resultText: sensitive ? WITHHELD : old?.card.resultText || '',
      ...(children ? { children } : !sensitive && ['wait', 'task'].includes(name) && old?.card.children ?
        { children: old.card.children } : {}),
      primaryTarget: sensitive ? '' : primaryTarget(name, args) || old?.card.primaryTarget || '',
      progress: sensitive ? '' : old?.card.progress || '',
    };
    if (partialResult && !sensitive) {
      const progress = boundedText(partialText.replace(/\s+/g, ' ').trim(), MAX_PROGRESS);
      if (progress) card.progress = progress;
    }
    if (stream && !sensitive && name === 'edit') {
      card.argumentsText = preview(streamLines(name, stream)) || card.argumentsText;
      const changes = editChanges(stream.files, 'proposed');
      if (changes?.withheld) {
        card.argumentsText = WITHHELD;
        card.editChanges = { kind: 'proposed', withheld: true };
      } else if (changes) card.editChanges = changes;
      else card.editChanges = old?.card.editChanges;
    } else if (old?.card.editChanges) card.editChanges = old.card.editChanges;
    if (result && !sensitive) {
      const progress = boundedText(preview(resultLines(Array.isArray(result.content) ? result.content : NONE))
        .replace(/\s+/g, ' ').trim(), MAX_PROGRESS);
      if (progress) card.progress = progress;
    }
    if (result || final) {
      const content = Array.isArray(result?.content) ? result.content : NONE;
      if (withholdResult) card.resultText = WITHHELD;
      else if (result?.details?.__synthetic === true && result.details.source === 'assistant_stop_error') {
        card.resultText = 'Tool did not execute because the model request failed.';
      } else {
        card.resultText = preview(resultLines(content));
        if (final && card.resultText !== WITHHELD) {
          let seen = 0;
          for (const part of content) {
            if (part?.type !== 'image') continue;
            const image = ++seen <= MAX_IMAGES && savedImage(part);
            if (image) (card.images ??= []).push(image);
            else card.unavailableAttachments = (card.unavailableAttachments ?? 0) + 1;
          }
          if (!card.resultText && !seen) card.resultText = 'No displayable result.';
        }
      }
      if (final && name === 'edit' && !sensitive && card.state === 'completed') {
        const details = result?.details;
        let files;
        if (Array.isArray(details?.perFileResults)) {
          files = details.perFileResults.filter(file => file?.success !== false && file?.error == null)
            .map(file => ({ path: file.path, diff: file.diff }));
        } else if (typeof details?.diff === 'string' && typeof details?.path === 'string') {
          files = [{ path: details.path, diff: details.diff }];
        }
        const changes = editChanges(files, 'applied');
        if (changes?.withheld) card.editChanges = { kind: 'applied', withheld: true };
        else if (changes) card.editChanges = changes;
      }
    }
    if (card.resultText === WITHHELD || card.editChanges?.withheld) {
      card.argumentsText = WITHHELD;
      card.primaryTarget = '';
      card.progress = '';
    }
    if (final) {
      finished.add(id);
      pending.delete(id);
    } else {
      // Redaction is sticky across partials that omit the sensitive field.
      pending.set(id, { card, knownPath, sensitive: sensitive || card.argumentsText === WITHHELD ||
        card.editChanges?.withheld === true || (!withholdResult && card.resultText === WITHHELD) });
      if (old && JSON.stringify(old.card) === JSON.stringify(card)) return;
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
        case 'tool_execution_start': card = update(event.toolCallId, event.toolName, 'running', event.args); break;
        case 'tool_stream_update': card = update(event.toolCallId, event.toolName, 'requested', null, null, event.update); break;
        case 'tool_execution_update': card = update(event.toolCallId, event.toolName, 'running', event.args, null, null, false, event.partialResult); break;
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
        cards.push({ ...card, state: 'interrupted' });
      }
      pending.clear();
      return cards;
    },
  };
}

module.exports = { createToolFeed, displayText, validToolCall, projectChildren, subagentHandle, WITHHELD, MAX_EDIT_FILES, primaryTarget };
