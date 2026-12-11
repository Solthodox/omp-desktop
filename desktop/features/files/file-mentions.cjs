const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { withProjectEntry } = require('./project-files.cjs');
const { defaultPins } = require('../platform/pinned-dir.cjs');

const MAX_VISITS = 4096, MAX_DEPTH = 16, MAX_RESULTS = 24;
const FILE_ERROR = 'Choose an available file inside this chat’s project.';
const UNAVAILABLE = { status: 'unavailable', message: FILE_ERROR };
const privateNames = new Set(['node_modules', 'auth.json', 'credentials.json', 'secrets.json', 'id_rsa', 'id_ed25519']);
const privateSuffix = /\.(?:pem|key|p12|pfx)$/iu;
const forbidden = /[\p{Cc}\p{Cf}\p{Cs}\\:@*?\[\]]/u;
const directoryFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const lexical = (a, b) => a === b ? 0 : a < b ? -1 : 1;

function offered(name) {
  return name && name === name.trim() && !name.startsWith('.') && !name.startsWith('~') &&
    !forbidden.test(name) && !privateNames.has(name.toLowerCase()) && !privateSuffix.test(name);
}

function allowedPath(relative) {
  return relative.length <= 2048 && !(relative.includes('"') && relative.includes("'")) &&
    relative.split('/').every(offered);
}

async function completeProjectFiles({ cwd, query }) {
  if (typeof query !== 'string' || query.length > 120 || cwd === undefined) return UNAVAILABLE;
  const prefix = query.startsWith('./') ? query.slice(2) : query;
  if (prefix && prefix.replace(/\/$/u, '').split('/').some(part => !offered(part) || /["']/u.test(part))) return UNAVAILABLE;
  const needle = prefix.toLowerCase(), basenameMatches = [], pathMatches = [];
  let visited = 0, limited = false;
  async function walk(target, parent, depth) {
    const candidates = [];
    for await (const entry of await fs.opendir(target)) {
      if (visited === MAX_VISITS) { limited = true; break; }
      visited++;
      if ((entry.isDirectory() || entry.isFile()) && offered(entry.name)) candidates.push(entry);
    }
    candidates.sort((a, b) => lexical(a.name, b.name));
    for (const entry of candidates) {
      const relative = parent ? `${parent}/${entry.name}` : entry.name;
      if (!allowedPath(relative)) continue;
      if (entry.isFile()) {
        if (entry.name.toLowerCase().startsWith(needle)) basenameMatches.push(relative);
        else if (relative.toLowerCase().startsWith(needle)) pathMatches.push(relative);
      } else {
        if (depth === MAX_DEPTH || visited === MAX_VISITS) { limited = true; continue; }
        let child;
        try { child = await defaultPins.open(path.join(target, entry.name), directoryFlags); }
        catch (error) {
          if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes(error.code)) continue;
          throw error;
        }
        try { await walk(defaultPins.handlePath(child), relative, depth + 1); }
        finally { await child.close(); }
      }
    }
  }
  try {
    await withProjectEntry(cwd, '', (target, stat) => {
      if (!stat.isDirectory()) throw new Error(FILE_ERROR);
      return walk(target, '', 1);
    });
    basenameMatches.sort(lexical);
    pathMatches.sort(lexical);
    const files = basenameMatches.slice(0, MAX_RESULTS);
    if (files.length < MAX_RESULTS) files.push(...pathMatches.slice(0, MAX_RESULTS - files.length));
    return { status: 'ready', files: files.map(relative => ({ relative })),
      limited: limited || basenameMatches.length + pathMatches.length > MAX_RESULTS };
  } catch { return UNAVAILABLE; }
}

// Match the pinned native tokenizer, including punctuation outside bare paths.
// A malformed quote or another native mention namespace is a refusal, not prose.
function fileMentions(message) {
  if (/@s:/iu.test(message)) throw new Error(FILE_ERROR);
  const mentions = [];
  for (const match of message.matchAll(/@(?:"([^"]+)"|'([^']+)'|([^\s@]+))/gu)) {
    if (match.index !== 0 && !/[\s([{<"'`\\]/u.test(message[match.index - 1])) continue;
    const quoted = match[1] ?? match[2];
    if (quoted === undefined && /^["']/u.test(match[3])) throw new Error(FILE_ERROR);
    const bare = match[3]?.replace(/^[`"'([{<]+/u, '');
    if (/^(?:s|f|p|a|m|git|mcp|ssh):/iu.test(bare ?? '')) throw new Error(FILE_ERROR);
    const rawPath = quoted ?? bare.replace(/[)\]}>.,;:!?"'`]+$/u, '');
    if (!rawPath) continue;
    const relative = rawPath.startsWith('./') ? rawPath.slice(2) : rawPath;
    if (!allowedPath(relative)) throw new Error(FILE_ERROR);
    mentions.push({ relative, start: match.index, length: match[0].length,
      trailing: quoted === undefined ? bare.slice(rawPath.length) : '' });
  }
  return mentions;
}

async function validateMentionFiles(cwd, mentions) {
  try {
    for (const relative of new Set(mentions.map(mention => mention.relative))) {
      await withProjectEntry(cwd, relative, async (target, before) => {
        if (!before.isFile()) throw new Error(FILE_ERROR);
        const handle = await fs.open(target, fileFlags);
        try {
          const after = await handle.stat();
          if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino) throw new Error(FILE_ERROR);
        } finally { await handle.close(); }
      });
    }
  } catch { throw new Error(FILE_ERROR); }
}

async function validateSkillMentions(cwd, args) {
  const mentions = fileMentions(args);
  if (mentions.length) await validateMentionFiles(cwd, mentions);
  else if (/^@\S/u.test(args.trimStart())) throw new Error(FILE_ERROR);
}

module.exports = { completeProjectFiles, fileMentions, validateMentionFiles, validateSkillMentions, FILE_ERROR, allowedPath };
