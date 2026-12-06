import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getActiveProfile, getBlobsDir, getSessionsDir } from '@oh-my-pi/pi-utils';
import { readArchiveEntries } from '@oh-my-pi/pi-utils/ar';
import { unpackSession } from '@oh-my-pi/pi-coding-agent/session/session-transfer';
import { parseSessionContent, readSessionHeaderId } from '@oh-my-pi/pi-coding-agent/session/session-loader';
import { findSessionFiles } from '@oh-my-pi/pi-coding-agent/session/session-listing';
import { FileSessionStorage, isSessionLeaseHeld } from '@oh-my-pi/pi-coding-agent/session/session-storage';
import { sessionDirForCwd } from '@oh-my-pi/pi-coding-agent/session/session-paths';

const DIR = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;
const FILE = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const MAX = 128 * 1024 * 1024;
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const fail = reason => { throw Object.assign(new Error('Restore refused'), { reason }); };
const send = (event, extra = {}) => fs.writeSync(4, JSON.stringify({ event, ...extra }) + '\n');
const lstat = value => fs.lstatSync(value, { bigint: true, throwIfNoEntry: false });
const stamp = stat => ({ dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) });
const sameStamp = (a, b) => Object.keys(a).every(key => a[key] === b[key]);
const sameIdentity = (stat, wanted) => String(stat.dev) === wanted.dev && String(stat.ino) === wanted.ino;

function openDirectory(absolute, missing = false) {
  if (!path.isAbsolute(absolute) || path.resolve(absolute) !== absolute) fail('unsafe');
  const root = path.parse(absolute).root;
  let fd = fs.openSync(root, DIR);
  try {
    for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
      const next = fs.openSync(path.join(`/proc/self/fd/${fd}`, part), DIR);
      fs.closeSync(fd);
      fd = next;
    }
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    if (missing && error.code === 'ENOENT') return;
    throw error;
  }
}
function verifyDir(absolute) {
  const fd = openDirectory(absolute);
  try { return fs.fstatSync(fd, { bigint: true }); } finally { fs.closeSync(fd); }
}
function verifyScope(plan) {
  const root = path.resolve(plan.root);
  if (root !== plan.root || path.resolve(getSessionsDir()) !== root) fail('unsafe');
  const cwd = path.resolve(plan.cwd);
  if (cwd !== plan.cwd) fail('unsafe');
  if (!sameIdentity(verifyDir(cwd), plan.cwdIdentity)) fail('changed');
  // The default resolver performs legacy migrations and mkdir; restore preflight must be read-only.
  const bucket = path.resolve(sessionDirForCwd(cwd, root));
  if (path.dirname(bucket) !== root) fail('unsafe');
  const fd = openDirectory(bucket, true);
  if (fd !== undefined) fs.closeSync(fd);
  return { root, cwd, bucket };
}

function copyArchive(plan) {
  const before = lstat(plan.archive);
  if (!before?.isFile() || before.nlink !== 1n || before.size > BigInt(MAX) || !sameStamp(stamp(before), plan.archiveStamp)) fail('changed');
  const fd = fs.openSync(plan.archive, FILE);
  let out;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameStamp(stamp(opened), plan.archiveStamp)) fail('changed');
    const stage = path.resolve(plan.staging);
    if ((verifyDir(stage).mode & 0o077n) !== 0n) fail('unsafe');
    const copied = path.join(stage, 'archive.tar');
    out = fs.openSync(copied, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!count) break;
      total += count;
      if (total > MAX) fail('invalid');
      let offset = 0;
      while (offset < count) offset += fs.writeSync(out, buffer, offset, count - offset);
    }
    if (!sameStamp(stamp(fs.fstatSync(fd, { bigint: true })), plan.archiveStamp)) fail('changed');
    const afterPath = lstat(plan.archive);
    if (!afterPath || !sameStamp(stamp(afterPath), plan.archiveStamp)) fail('changed');
    fs.fsyncSync(out);
    return copied;
  } finally {
    if (out !== undefined) fs.closeSync(out);
    fs.closeSync(fd);
  }
}

async function validateArchive(archive) {
  let map;
  try { map = await readArchiveEntries({ path: archive, format: 'tar' }, { limits: { maxInMemorySize: MAX, maxMemberSize: MAX } }); }
  catch { fail('invalid'); }
  const manifestBytes = map.get('manifest.json');
  const journalBytes = map.get('session.jsonl');
  if (!manifestBytes || manifestBytes.byteLength > 64 * 1024 || !journalBytes) fail('invalid');
  let manifest;
  try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)); }
  catch { fail('invalid'); }
  if (manifest?.version !== 1 || typeof manifest.cwd !== 'string' || typeof manifest.omp !== 'string' ||
      typeof manifest.id !== 'string' || !idPattern.test(manifest.id)) fail('invalid');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(journalBytes); }
  catch { fail('invalid'); }
  const parsed = parseSessionContent(text);
  const header = parsed.entries[0];
  if (parsed.invalidHeader || parsed.malformedRecords !== 0 || header?.type !== 'session' || header.version !== 3 || header.id !== manifest.id ||
    typeof header.timestamp !== 'string' || !header.timestamp || header.timestamp.length > 64 || header.origin === 'chrome') fail('invalid');
  const blobs = new Map();
  for (const [name, bytes] of map) {
    if (name === 'manifest.json' || name === 'session.jsonl') continue;
    if (name.startsWith('artifacts/')) {
      const rel = name.slice('artifacts/'.length);
      if (!rel || rel.includes('\\') || rel.split('/').some(part => !part || part === '.' || part === '..')) fail('invalid');
    } else if (name.startsWith('blobs/')) {
      const hash = name.slice(6);
      if (!/^[a-f0-9]{64}$/.test(hash) || createHash('sha256').update(bytes).digest('hex') !== hash) fail('invalid');
      blobs.set(hash, bytes.length);
    } else fail('invalid');
  }
  const blobRef = /\bblob:sha256:([a-f0-9]{64})\b/g;
  for (const [name, bytes] of map) {
    if (name !== 'session.jsonl' && !(name.startsWith('artifacts/') && name.endsWith('.jsonl'))) continue;
    for (const match of new TextDecoder().decode(bytes).matchAll(blobRef)) if (!blobs.has(match[1])) fail('invalid');
  }
  return { id: header.id, timestamp: header.timestamp, blobs };
}

function outputPath(bucket, id, timestamp) {
  const stem = `${timestamp.replace(/[^\w-]/g, '-')}_${id}`;
  const journal = path.join(bucket, `${stem}.jsonl`);
  for (const candidate of [journal, path.join(bucket, stem)]) if (lstat(candidate)) fail('duplicate');
  return journal;
}
function isIdCandidate(name, id) {
  const stem = name.endsWith('.bak') ? name.split('.', 1)[0] : name.replace(/\.jsonl$/, '');
  return stem === id || stem.endsWith(`_${id}`);
}
async function scanCollisions(root, bucket, id) {
  let files;
  try { files = await findSessionFiles(id, root); } catch { fail('unsafe'); }
  for (const file of files) {
    const name = path.basename(file);
    if (!name.endsWith(`_${id}.jsonl`) && name !== `${id}.jsonl`) continue;
    // `findSessionFiles` is filename-based; a matching entry is a collision even when its header is unreadable.
    if (lstat(file)) fail('duplicate');
    fail('unsafe');
  }
  try {
    for (const entry of fs.readdirSync(bucket)) if (isIdCandidate(entry, id)) fail('duplicate');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  await scanLegacyHeaders(root, id);
}
async function scanLegacyHeaders(root, id) {
  const rootFd = openDirectory(root, true);
  if (rootFd === undefined) return;
  try {
    const anchor = `/proc/self/fd/${rootFd}`;
    for (const bucket of fs.readdirSync(anchor, { withFileTypes: true })) {
      if (!bucket.isDirectory()) continue;
      const bucketFd = fs.openSync(path.join(anchor, bucket.name), DIR);
      try {
        const dir = `/proc/self/fd/${bucketFd}`;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
          const fd = fs.openSync(path.join(dir, entry.name), FILE);
          try {
            if (!fs.fstatSync(fd).isFile()) fail('unsafe');
            if (await readSessionHeaderId(`/proc/self/fd/${fd}`) === id) fail('duplicate');
          } finally { fs.closeSync(fd); }
        }
      } finally { fs.closeSync(bucketFd); }
    }
  } finally { fs.closeSync(rootFd); }
}

function verifyBlobStore(root, blobs) {
  if (!blobs.size) return;
  const dir = path.resolve(getBlobsDir());
  if (path.dirname(dir) !== path.dirname(root)) fail('unsafe');
  const fd = openDirectory(dir, true);
  if (fd === undefined) return;
  try {
    for (const [hash, bytes] of blobs) {
      const file = path.join(`/proc/self/fd/${fd}`, hash);
      const stat = lstat(file);
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(bytes)) fail('unsafe');
      const existing = fs.openSync(file, FILE);
      try {
        if (!sameStamp(stamp(stat), stamp(fs.fstatSync(existing, { bigint: true }))) ||
            createHash('sha256').update(fs.readFileSync(existing)).digest('hex') !== hash) fail('unsafe');
      } finally { fs.closeSync(existing); }
    }
  } finally { fs.closeSync(fd); }
}
async function readApply() {
  let value = '';
  for await (const chunk of fs.createReadStream(null, { fd: 5, autoClose: false, encoding: 'utf8' })) value += chunk;
  try { return JSON.parse(value); } catch { return null; }
}

export default async function restore(api) {
  let lease;
  let applying = false;
  let terminal;
  try {
    const plan = JSON.parse(fs.readFileSync(3, 'utf8'));
    send('started');
    if (plan?.action !== 'restore' || typeof plan.archive !== 'string' || typeof plan.staging !== 'string' ||
      typeof plan.root !== 'string' || typeof plan.cwd !== 'string' || !['default', 'named'].includes(plan.profile?.mode) ||
      typeof plan.version !== 'string' || !plan.archiveStamp || !plan.cwdIdentity) fail('invalid');
    if (api.pi.VERSION !== plan.version) fail('unsupported');
    if (getActiveProfile() !== plan.profile.name) fail('changed');
    const paths = verifyScope(plan);
    const copied = copyArchive(plan);
    const archive = await validateArchive(copied);
    const expected = outputPath(paths.bucket, archive.id, archive.timestamp);
    await scanCollisions(paths.root, paths.bucket, archive.id);
    if (isSessionLeaseHeld(archive.id) !== false) fail('held');

    try {
      lease = new FileSessionStorage().claimSession(archive.id,
        path.join(path.resolve(plan.staging), `absent-${archive.id}.jsonl`), { draftCwd: paths.cwd });
    } catch { fail('held'); }
    if (!lease) fail('held');
    const prepared = verifyScope(plan);
    if (prepared.bucket !== paths.bucket) fail('changed');
    outputPath(prepared.bucket, archive.id, archive.timestamp);
    await scanCollisions(prepared.root, prepared.bucket, archive.id);
    verifyBlobStore(prepared.root, archive.blobs);
    if (isSessionLeaseHeld(archive.id) !== true) fail('held');
    send('prepared', { id: archive.id });
    const approval = await readApply();
    if (!approval || approval.apply !== true) fail('changed');
    applying = true;

    const current = verifyScope(plan);
    if (current.bucket !== paths.bucket) fail('changed');
    outputPath(current.bucket, archive.id, archive.timestamp);
    await scanCollisions(current.root, current.bucket, archive.id);
    verifyBlobStore(current.root, archive.blobs);
    if (isSessionLeaseHeld(archive.id) !== true) fail('held');
    const result = await unpackSession(copied, { cwd: current.cwd, sessionDir: current.bucket });
    if (result.mode !== 'created' || result.id !== archive.id || path.resolve(result.sessionFile) !== expected ||
      !lstat(expected)?.isFile() || await readSessionHeaderId(expected) !== archive.id) fail('partial');
    terminal = { event: 'done', id: archive.id };
  } catch (error) {
    let reason = error?.reason;
    if (!['unsupported', 'invalid', 'duplicate', 'held', 'changed', 'unsafe', 'partial'].includes(reason)) reason = applying ? 'partial' : 'unsafe';
    terminal = { event: 'failed', reason };
  } finally {
    try { lease?.(); } catch {}
    if (terminal) send(terminal.event, terminal.event === 'done' ? { id: terminal.id } : { reason: terminal.reason });
  }
}
