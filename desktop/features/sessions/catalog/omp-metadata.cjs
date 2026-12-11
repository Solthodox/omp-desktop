// Read-only Linux metadata subset of OMP. Source, revision and MIT notice: NOTICE.txt.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DIRECTORY = READ | constants.O_DIRECTORY;
const DISPLAY_BYTES = 4096;
const PROMPT_WINDOW = 32768;
const HEADER_LIMIT = 1024 * 1024;
const INCOMPLETE = Symbol('incomplete metadata prefix');
const decoder = new TextDecoder('utf-8', { fatal: true });
class CatalogError extends Error {}

function normalizeProfile(value) {
  const name = value?.trim();
  if (!name || name === 'default') return undefined;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || name.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(name)) {
    throw new CatalogError('Choose a valid OMP profile name.');
  }
  return name;
}

function inheritedProfile(env) {
  return normalizeProfile(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE);
}

function safeProfile(value) {
  try { return normalizeProfile(value); } catch { return undefined; }
}

const { defaultPins, supportsPinnedFs } = require('../../platform/pinned-dir.cjs');
const fdPath = handle => defaultPins.handlePath(handle);

// Open each profile-derived component relative to its already-open parent. A bucket
// exchanged for a symlink during enumeration must not redirect even a prefix read.
async function openDirectory(anchor, parts) {
  let dir;
  try {
    dir = await defaultPins.open(anchor, DIRECTORY);
    for (const part of parts) {
      const child = await defaultPins.open(path.join(fdPath(dir), part), DIRECTORY);
      await dir.close();
      dir = child;
    }
    return dir;
  } catch (error) {
    if (dir) await dir.close();
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

const { supportsSessionMetadata } = require('../../installation/version-compat.cjs');

function supportsAdapter(version) {
  return supportsSessionMetadata(version, process.platform);
}

function requireAdapter(version) {
  if (!supportsAdapter(version)) {
    throw new CatalogError('Passive session listing is unavailable for this OMP version or platform.');
  }
}

async function resolveScope({ cwd, profile, version, env, sessionDir }) {
  requireAdapter(version);
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new CatalogError('Choose an existing project directory.');
  const project = await fs.realpath(cwd);
  if (!(await fs.stat(project)).isDirectory()) throw new CatalogError('Choose an existing project directory.');
  await fs.access(project, constants.X_OK);
  if (process.platform === 'linux') await fs.access('/proc/self/fd', constants.X_OK);
  else if (!supportsPinnedFs(process.platform)) throw new CatalogError('Passive session listing is unavailable for this OMP version or platform.');
  const mode = profile?.mode ?? 'inherited';
  let name;
  if (mode === 'inherited') name = inheritedProfile(env);
  else if (mode === 'named' && typeof profile.name === 'string' && profile.name.trim()) name = normalizeProfile(profile.name);
  else if (mode !== 'default') throw new CatalogError('Choose a valid OMP profile name.');
  const effective = name ? { mode: 'named', name } : { mode: 'default' };
  const home = env.HOME || os.userInfo().homedir;
  const base = path.resolve(project, path.join(home, env.PI_CONFIG_DIR || '.omp'));
  const profileParts = name ? ['profiles', name] : [];
  const defaultAgent = path.join(base, ...profileParts, 'agent');
  const override = env.PI_CODING_AGENT_DIR;
  let agentRoot = defaultAgent;
  if (!name && override) {
    // Resetting a named profile drops its propagated override, not a genuine user override.
    const source = safeProfile(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE) ?? safeProfile(env.PI_PROFILE);
    const propagated = source && override === path.join(base, 'profiles', source, 'agent');
    const resolved = path.resolve(project, override);
    if (!propagated && resolved !== defaultAgent) agentRoot = resolved;
  }
  const configAnchor = path.parse(agentRoot).root;
  const agentConfig = { root: agentRoot, anchor: configAnchor, parts: agentRoot.slice(configAnchor.length).split(path.sep).filter(Boolean) };

  const flatDir = sessionDir ?? env.PI_CODING_AGENT_SESSION_DIR;
  if (flatDir) {
    const root = path.resolve(project, flatDir);
    return { profile: effective, root, anchor: root, parts: [], flat: true, agentConfig };
  }
  if (agentRoot !== defaultAgent) {
    return { profile: effective, root: path.join(agentRoot, 'sessions'), anchor: agentRoot, parts: ['sessions'], flat: false, agentConfig };
  }
  let anchor = base;
  let parts = [...profileParts, 'agent', 'sessions'];
  if (env.XDG_DATA_HOME) {
    const xdg = path.resolve(project, env.XDG_DATA_HOME);
    const components = ['omp', ...profileParts];
    const initialized = await openDirectory(xdg, components);
    if (initialized) {
      await initialized.close();
      anchor = xdg;
      parts = [...components, 'sessions'];
    }
  }
  return { profile: effective, anchor, parts, root: path.join(anchor, ...parts), flat: false, agentConfig };
}

async function readSessionPins({ anchor, parts }) {
  let dir, file;
  try {
    dir = await openDirectory(anchor, parts);
    if (!dir) return new Set();
    try { file = await fs.open(path.join(fdPath(dir), 'session-pins.json'), READ); }
    catch (error) { if (error.code === 'ENOENT') return new Set(); throw error; }
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1024n * 1024n) return;
    const bytes = Buffer.allocUnsafe(Number(stat.size) + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (BigInt(size) !== stat.size || after.size !== stat.size || after.mtimeNs !== stat.mtimeNs) return;
    const ids = JSON.parse(decoder.decode(bytes.subarray(0, size)));
    if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) return new Set(ids);
  } catch { /* An unsafe or unreadable pin file does not hide journal rows. */ }
  finally { try { await file?.close(); } finally { await dir?.close(); } }
}

// The pinned CLI bypasses autoResume when given an explicit session directory.
// Use its normal sessionDirForCwd bucket, never a desktop-owned session store.
async function newSessionDirectory(options) {
  const scope = await resolveScope(options);
  let parts = scope.parts, root = scope.root;
  if (!scope.flat) {
    const { cwd, env } = options; // cwd is the writer's verified realpath.
    const canonical = async dir => {
      try { return await fs.realpath(path.resolve(cwd, dir)); }
      catch (error) { if (error.code === 'ENOENT') return path.resolve(cwd, dir); throw error; }
    };
    const home = await canonical(env.HOME || os.userInfo().homedir);
    const tmp = await canonical(env.TMPDIR || env.TMP || env.TEMP || '/tmp');
    const within = rel => !rel.startsWith('..') && !path.isAbsolute(rel);
    const encode = rel => rel.replace(/[/\\:]/g, '-');
    const fromTemp = path.relative(tmp, cwd), fromHome = path.relative(home, cwd);
    const bucket = within(fromTemp) ? (fromTemp ? `-tmp-${encode(fromTemp)}` : '-tmp') :
      within(fromHome) ? `-${encode(fromHome)}` : `--${encode(cwd.slice(1))}--`;
    parts = [...parts, bucket];
    root = path.join(root, bucket);
  }
  const existing = await openDirectory(scope.anchor, parts);
  await existing?.close(); // missing is fine: only OMP creates it
  return { directory: root, profile: scope.profile };
}

function parseLine(bytes) {
  try { return JSON.parse(decoder.decode(bytes)); } catch { return undefined; }
}

function singleLine(text) {
  if (typeof text !== 'string') return '';
  return text.slice(0, DISPLAY_BYTES).split('\n', 1)[0].replace(/[\x00-\x1f\x7f]/g, '').trim();
}

function skillInvocation(entry) {
  if (entry.type !== 'custom_message' || entry.customType !== 'skill-prompt' || entry.attribution !== 'user') return '';
  const d = entry.details;
  const name = singleLine(d?.name), args = singleLine(d?.args);
  return singleLine(d?.__queueChipText) || singleLine(d?.prompt) ||
    (name ? `/skill:${name}${args ? ` ${args}` : ''}` : args);
}

// Never guess a title from a partial JSON record: nested provider payloads,
// reasoning and tool results must not become labels. Inspect only complete,
// allowlisted display fields. Start at 4 KiB; if startup metadata crowds out
// the first prompt, allow one bounded recovery window, never a full-file scan.
function displayName(header, slot, prefix, start, eof, mtime) {
  const title = singleLine(slot ? slot.title : header.title);
  if (title) return title;
  let summary, first;
  const limit = Math.min(prefix.length, PROMPT_WINDOW);
  const bytes = prefix.subarray(start, limit);
  for (let i = 0; i < bytes.length;) {
    const nl = bytes.indexOf(10, i);
    if (nl < 0 && !(eof && limit === prefix.length)) break;
    const entry = parseLine(bytes.subarray(i, nl < 0 ? bytes.length : nl));
    if (entry?.type === 'compaction') summary = singleLine(entry.shortSummary) || summary;
    if (entry && !first) {
      first = skillInvocation(entry);
      if (!first && entry.type === 'message' && entry.message?.role === 'user') {
        const content = entry.message.content;
        first = singleLine(Array.isArray(content) ? content.filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join(' ') : content);
      }
    }
    if (nl < 0) break;
    i = nl + 1;
  }
  if (!summary && !first && !eof && prefix.length < PROMPT_WINDOW) return INCOMPLETE;
  const date = new Date(typeof header.timestamp === 'string' ? header.timestamp : NaN);
  return summary || first || `Untitled · ${(Number.isNaN(date.getTime()) ? mtime : date).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

function decode(prefix, eof, stat, wantedId) {
  let start = 0;
  function nextRecord() {
    while (start < prefix.length) {
      const nl = prefix.indexOf(10, start);
      if (nl < 0 && !eof) return INCOMPLETE;
      const bytes = prefix.subarray(start, nl < 0 ? prefix.length : nl);
      start = nl < 0 ? prefix.length : nl + 1;
      if (bytes.length && !bytes.every(b => b === 13 || b === 9 || b === 32)) return parseLine(bytes);
    }
    return eof ? undefined : INCOMPLETE;
  }
  let header = nextRecord();
  let slot;
  if (header?.type === 'title') {
    if (header.v !== 1) throw new CatalogError('This session title format is not supported.');
    if (typeof header.title !== 'string' || typeof header.updatedAt !== 'string' || typeof header.pad !== 'string' ||
        (header.source !== undefined && header.source !== 'user' && header.source !== 'auto')) return null;
    slot = header;
    header = nextRecord();
  }
  if (header === INCOMPLETE) return INCOMPLETE;
  if (header?.type !== 'session' || typeof header.id !== 'string' || !header.id.trim() || header.id.includes('\0')) return null;
  if (header.version !== 3) throw new CatalogError('This session journal format is not supported.');
  if (wantedId !== undefined && wantedId !== header.id) return null;
  if (header.origin === 'chrome') return { id: header.id, foreign: true };
  const cwd = typeof header.cwd === 'string' && path.isAbsolute(header.cwd) && !header.cwd.includes('\0') ? header.cwd : null;
  const savedTitle = singleLine(slot ? slot.title : header.title);
  const title = displayName(header, slot, prefix, start, eof, stat.mtime);
  if (title === INCOMPLETE) return INCOMPLETE;
  return { id: header.id, cwd, title, savedTitle: savedTitle || undefined, mtimeNs: stat.mtimeNs, updatedAt: stat.mtime.toISOString(),
    identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
    ...(typeof header.parentSession === 'string' && { parentSession: header.parentSession }),
    ...(typeof header.continuationOf === 'string' && { continuationOf: header.continuationOf }) };
}

async function readJournal(filePath, wantedId) {
  let file;
  try {
    file = await fs.open(filePath, READ);
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || !stat.size) return null;
    const size = Number(stat.size);
    // Beyond the prompt window only an incomplete header justifies another read.
    let prefix = Buffer.allocUnsafe(Math.min(size, wantedId ? 1024 : DISPLAY_BYTES));
    for (let used = 0;;) {
      while (used < prefix.length) {
        const { bytesRead } = await file.read(prefix, used, prefix.length - used, used);
        if (!bytesRead) return null; // shrank during read; no coherent header
        used += bytesRead;
      }
      const record = decode(prefix, used === size, stat, wantedId);
      if (record !== INCOMPLETE) return record;
      if (used === HEADER_LIMIT) throw new CatalogError('A session header exceeds the supported metadata limit.');
      const next = Buffer.allocUnsafe(Math.min(size, used < DISPLAY_BYTES ? DISPLAY_BYTES : used < PROMPT_WINDOW ? PROMPT_WINDOW : used * 4, HEADER_LIMIT));
      prefix.copy(next);
      prefix = next;
    }
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') return null; // removed or exchanged for a symlink
    throw error;
  } finally { if (file) await file.close(); }
}

// A native single-file choice authorizes just this read, not discovery of the
// parent directory. Identity and lineage are for host revalidation, never IPC.
async function readChosenJournal(filePath, version) {
  try {
    requireAdapter(version);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new CatalogError('Choose a session journal.');
    const record = await readJournal(filePath);
    if (!record || record.foreign) throw new CatalogError('This file is not a supported terminal session journal.');
    const { mtimeNs, ...metadata } = record;
    return { status: 'ready', ...metadata };
  } catch (error) {
    return { status: 'unavailable', message: error instanceof CatalogError ? error.message : 'Could not read the chosen journal.' };
  }
}

async function withSelectedPath(scope, row, read) {
  const parts = scope.flat ? scope.parts : [...scope.parts, path.basename(path.dirname(row.path))];
  const parent = await openDirectory(scope.anchor, parts);
  if (!parent) return null;
  try { return await read(path.join(fdPath(parent), path.basename(row.path))); }
  finally { await parent.close(); }
}

async function readSelected(scope, row) {
  const record = await withSelectedPath(scope, row, file => readJournal(file, row.id));
  if (record) record.path = row.path;
  return record;
}

// Keep only metadata; never open an artifact subtree, a backup, an index, or a
// custom-file registry. Return foreign IDs for collision checks, not for display.
async function scan(scope, wantedId, checkCurrent, onSkipped) {
  const records = [];
  const root = await openDirectory(scope.anchor, scope.parts);
  if (!root) return records;
  async function scanBucket(dir, directoryPath) {
    const entries = await fs.readdir(fdPath(dir), { withFileTypes: true });
    let index = 0, failure;
    async function worker() {
      while (index < entries.length && !failure) {
        const entry = entries[index++];
        if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
        try {
          checkCurrent();
          const record = await readJournal(path.join(fdPath(dir), entry.name), wantedId);
          if (record) {
            record.path = path.join(directoryPath, entry.name);
            records.push(record);
          } else onSkipped?.();
        } catch (error) {
          if (onSkipped && (error.code === 'EACCES' || error.code === 'EPERM')) onSkipped();
          else failure = error;
        }
      }
    }
    // Keep directories pinned until all in-flight fd-relative opens finish,
    // including on a read error or a superseded snapshot.
    const concurrency = Math.min(entries.length, 16);
    if (concurrency <= 1) await worker();
    else await Promise.all(Array.from({ length: concurrency }, worker));
    if (failure) throw failure;
  }
  try {
    if (scope.flat) await scanBucket(root, scope.root);
    else {
      const dirs = (await fs.readdir(fdPath(root), { withFileTypes: true })).filter(entry => entry.isDirectory());
      let dirIndex = 0, dirFailure;
      async function bucketWorker() {
        while (dirIndex < dirs.length && !dirFailure) {
          const entry = dirs[dirIndex++];
          try {
            checkCurrent();
            let dir;
            try { dir = await defaultPins.open(path.join(fdPath(root), entry.name), DIRECTORY); }
            catch (error) {
              if (['ENOENT', 'ELOOP', 'ENOTDIR'].includes(error.code)) continue;
              throw error;
            }
            try { await scanBucket(dir, path.join(scope.root, entry.name)); } finally { await dir.close(); }
          } catch (error) {
            dirFailure = error;
          }
        }
      }
      const bucketConcurrency = Math.min(dirs.length, 8);
      if (bucketConcurrency <= 1) await bucketWorker();
      else await Promise.all(Array.from({ length: bucketConcurrency }, bucketWorker));
      if (dirFailure) throw dirFailure;
    }
  } finally { await root.close(); }
  return records;
}

module.exports = { CatalogError, supportsAdapter, resolveScope, newSessionDirectory, scan, readSelected, readChosenJournal,
  readSessionPins, withSelectedPath, openDirectory, fdPath, READ };
