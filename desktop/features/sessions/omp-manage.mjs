// Loaded only by the selected installed OMP via its exact --trusted-extension
// allowlist. These imports resolve to that executable's own SDK, not a bundled
// engine. No model prompt, tool call, persistent agent or personal log output.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getSessionsDir } from '@oh-my-pi/pi-utils';
import { readArchiveEntries } from '@oh-my-pi/pi-utils/ar';
import { packSession } from '@oh-my-pi/pi-coding-agent/session/session-transfer';
import { purgeDeletedSessionRows } from '@oh-my-pi/pi-coding-agent/session/session-db-purge';

const dirFlags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;
const pinned = fd => `/proc/self/fd/${fd}`;
const fail = reason => { throw Object.assign(new Error('Scoped management refused'), { reason }); };
const send = (event, extra) => fs.writeSync(4, JSON.stringify({ event, ...extra }) + '\n');
const inside = (root, leaf) => leaf === root || leaf.startsWith(root.endsWith('/') ? root : root + '/');
const displayable = value => !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value);
const noEntry = file => fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
const identity = s => `${s.dev}:${s.ino}:${s.birthtimeNs}`;
const stamp = s => `${identity(s)}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`;
const mount = fd => fs.readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8').match(/^mnt_id:\s*(\d+)$/m)?.[1] || fail('unsafe');

// Pin every directory component (no ancestor symlink, no bucket swap into a
// workspace between checks). Open a fresh private leaf for each archive batch.
function directory(absolute) {
  if (!path.isAbsolute(absolute) || path.resolve(absolute) !== absolute) fail('unsafe');
  let fd = fs.openSync('/', dirFlags);
  try {
    for (const part of absolute.split('/').filter(Boolean)) {
      const next = fs.openSync(path.join(pinned(fd), part), dirFlags);
      fs.closeSync(fd); fd = next;
    }
    return fd;
  } catch (err) { fs.closeSync(fd); throw err; }
}

function archiveDirectory(sessions, fds) {
  let fd = directory(path.dirname(sessions)); fds.push(fd);
  for (const part of ['archive', 'packed-sessions']) {
    const dir = path.join(pinned(fd), part);
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
    fd = fs.openSync(dir, dirFlags); fds.push(fd);
  }
  const dir = fs.mkdtempSync(path.join(pinned(fd), 'chats-'));
  fd = fs.openSync(dir, dirFlags); fds.push(fd);
  const location = fs.realpathSync(pinned(fd));
  if (!displayable(location)) fail('unsafe');
  send('folder', { path: location });
  return pinned(fd);
}

function checkJournal(row) {
  const s = noEntry(row.file);
  if (!s?.isFile() || s.nlink !== 1n || identity(s) !== row.identity || String(s.mtimeNs) !== row.modified ||
      fs.realpathSync(row.file) !== row.path) fail('stale');
}

// OMP removes the sibling whose name is the journal basename minus .jsonl.
// Refuse ambiguous layouts instead of guessing that a project, another chat,
// mount point, symlink or special file is a disposable session attachment.
async function inspect(row, pi, projects, action) {
  checkJournal(row);
  if (await pi.readSessionHeaderId(row.file) !== row.id) fail('stale');
  const parent = path.dirname(row.file), name = path.basename(row.file), stem = name.slice(0, -6);
  if (!stem || stem === '.' || stem === '..' || !name.endsWith('.jsonl')) fail('unsafe');
  const artifacts = path.join(path.dirname(row.path), stem);
  if (projects.some(project => inside(artifacts, project))) fail('unsafe');
  const files = new Map(), nested = [], evidence = [];
  for (const name of fs.readdirSync(parent).sort()) {
    if (!name.startsWith(path.basename(row.file) + '.') || !name.endsWith('.bak')) continue;
    if (action === 'archive') fail('backup'); // transport packs the journal, not its rewrite backups
    const backup = path.join(parent, name), s = noEntry(backup);
    if (!s?.isFile() || await pi.readSessionHeaderId(backup) !== row.id) fail('unsafe');
    evidence.push([name, stamp(s)]);
  }
  const root = path.join(parent, stem), st = noEntry(root);
  if (st) {
    if (!st.isDirectory()) fail('unsafe');
    const topMount = mount(row.parentFd);
    async function walk(dir, prefix) {
      const fd = fs.openSync(dir, dirFlags);
      try {
        if (mount(fd) !== topMount) fail('unsafe');
        evidence.push([prefix, stamp(fs.fstatSync(fd, { bigint: true }))]);
        for (const entry of fs.readdirSync(pinned(fd), { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
          if (entry.name === '.git' || entry.name === '.omp' || entry.name.includes('\\')) fail('unsafe');
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          const here = path.join(pinned(fd), entry.name);
          if (entry.isDirectory()) await walk(here, rel);
          else if (entry.isFile()) {
            const s = noEntry(here);
            if (!s?.isFile() || s.nlink !== 1n) fail('unsafe');
            evidence.push([rel, stamp(s)]); files.set(rel, path.join(root, rel));
            if (entry.name.endsWith('.jsonl')) {
              const id = await pi.readSessionHeaderId(here);
              if (id) nested.push(id);
            }
          } else fail('unsafe');
        }
      } finally { fs.closeSync(fd); }
    }
    await walk(root, '');
  }
  return { files, nested, signature: JSON.stringify(evidence) };
}

// Validate the bytes that would survive deletion, not just process exit or tar
// existence. The limits and sha256 blob names match OMP session unpack v1.
async function verifyArchive(row, archive, files, cwd) {
  const limit = 2 * 1024 ** 3;
  const members = await readArchiveEntries({ path: archive, format: 'tar' }, { limits: { maxMemberSize: limit, maxInMemorySize: limit } });
  const manifest = JSON.parse(new TextDecoder().decode(members.get('manifest.json')));
  if (manifest.id !== row.id || manifest.version !== 1 || manifest.cwd !== cwd || !/^[a-zA-Z0-9_-]{1,128}$/.test(row.id)) fail('archive');
  const targets = new Map([['session.jsonl', row.file]]);
  for (const [rel, file] of files) targets.set(`artifacts/${rel}`, file);
  for (const [key, bytes] of members) {
    if (key === 'manifest.json') continue;
    if (key.startsWith('blobs/')) {
      if (createHash('sha256').update(bytes).digest('hex') !== key.slice(6)) fail('archive');
    } else {
      const file = targets.get(key);
      if (!file || !targets.delete(key)) fail('archive');
      let offset = 0;
      for await (const chunk of fs.createReadStream(file, { flags: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW })) {
        if (!chunk.equals(bytes.subarray(offset, offset + chunk.length))) fail('archive');
        offset += chunk.length;
      }
      if (offset !== bytes.byteLength) fail('archive');
    }
  }
  if (targets.size) fail('archive');
}

function protectProjects(paths, plan) {
  const projects = [...new Set(paths.flatMap(p => {
    try { return [path.resolve(p), fs.realpathSync(p)]; } catch (err) { if (err.code !== 'ENOENT') throw err; return [path.resolve(p)]; }
  }))];
  if (plan.flat && projects.some(p => inside(p, plan.root) || inside(plan.root, p))) fail('unsafe');
  if (plan.targets.some(row => projects.some(p => inside(row.path.slice(0, -6), p)))) fail('unsafe');
  return projects;
}

async function renameChat(pi, plan, fds, leases) {
  if (typeof pi.SessionManager?.renameSessionTitle !== 'function') fail('unsupported');
  const [row] = plan.targets;
  const parent = path.dirname(row.path);
  if ((plan.flat ? parent : path.dirname(parent)) !== plan.root) fail('unsafe');
  const fd = directory(parent);
  fds.push(fd);
  row.file = path.join(pinned(fd), path.basename(row.path));
  checkJournal(row);
  if (fs.readdirSync(pinned(fd)).some(n => n.startsWith(path.basename(row.file) + '.') && n.endsWith('.bak'))) fail('renameBackup');
  if (await pi.readSessionHeaderId(row.file) !== row.id || pi.isSessionLeaseHeld(row.id) !== false) fail('held');
  // Use the same reentrant lease registry as the installed picker API. Keep
  // ownership across the final host revalidation and its own load/write.
  const release = new pi.FileSessionStorage().claimSession(row.id, row.file);
  if (!release) fail('held');
  leases.push({ release });
  if (pi.isSessionLeaseHeld(row.id) !== true) fail('held');
  send('prepared');
  if (JSON.parse(fs.readFileSync(5, 'utf8')).apply !== true) fail('stale');
  checkJournal(row);
  send('removing');
  const title = await pi.SessionManager.renameSessionTitle(row.file, plan.title, { cwd: plan.cwd });
  const stat = noEntry(row.file);
  if (!title || !stat?.isFile() || fs.realpathSync(row.file) !== row.path ||
      await pi.readSessionHeaderId(row.file) !== row.id) fail('rename');
  send('renamed', { title, identity: identity(stat) });
}

export default async function manage(api) {
  const leases = [], fds = [], unpublished = new Set();
  let reason, fallback = 'unsafe';
  try {
    const plan = JSON.parse(fs.readFileSync(3, 'utf8'));
    const pi = api.pi;
    if (pi.VERSION !== plan.version || typeof pi.tryAcquireSessionLease !== 'function' ||
        typeof pi.FileSessionStorage?.prototype.deleteSessionWithArtifacts !== 'function') fail('unsupported');
    send('started');
    const standard = path.resolve(getSessionsDir());
    if (!plan.flat && standard !== plan.root) fail('stale');
    if (plan.action === 'rename') return await renameChat(pi, plan, fds, leases);
    let projects = protectProjects(plan.projects, plan);
    const buckets = new Map(), owners = new Set(), storage = new pi.FileSessionStorage();
    for (const row of plan.targets) {
      const parent = path.dirname(row.path);
      if ((plan.flat ? parent : path.dirname(parent)) !== plan.root) fail('unsafe');
      if (!buckets.has(parent)) { const fd = directory(parent); buckets.set(parent, fd); fds.push(fd); }
      row.parentFd = buckets.get(parent);
      row.file = path.join(pinned(row.parentFd), path.basename(row.path));
      row.before = await inspect(row, pi, projects, plan.action);
      owners.add(row.id);
      for (const id of row.before.nested) owners.add(id);
    }
    const report = pi.probeSessionLeases([...owners]);
    if (report.held.length || report.unknown.length) fail('held');
    // packSession takes its own ownership lease. Reacquire *strict* OMP leases
    // for the entire target set after packing, then verify again while held;
    // never infer ownership from a preflight probe or use a no-op claim.
    if (plan.action === 'archive') {
      fallback = 'archive';
      const out = archiveDirectory(standard, fds);
      for (const row of plan.targets) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(row.id)) fail('archive');
        row.archive = path.join(out, row.id + '.tar');
        row.staging = `${row.archive}.pending`;
        unpublished.add(row.staging);
        const packed = await packSession(row.file, row.staging);
        if (packed.id !== row.id || packed.missingBlobs.length) fail('archive');
      }
    }
    fallback = 'held';
    for (const id of owners) {
      const lease = pi.tryAcquireSessionLease(id);
      if (!lease) fail('held');
      leases.push(lease);
    }
    fallback = 'unsafe';
    for (const row of plan.targets) {
      const scoped = await inspect(row, pi, projects, plan.action);
      if (scoped.signature !== row.before.signature) fail('stale');
      if (row.archive) {
        fallback = 'archive';
        await verifyArchive(row, row.staging, scoped.files, plan.cwd);
        fallback = 'unsafe';
      }
    }
    send('prepared');
    const permission = JSON.parse(fs.readFileSync(5, 'utf8'));
    if (permission.apply !== true) fail('stale');
    projects = protectProjects(permission.projects, plan);
    for (const row of plan.targets) {
      const scoped = await inspect(row, pi, projects, plan.action);
      if (scoped.signature !== row.before.signature) fail('stale');
      if (row.archive) {
        // Only a verified, recoverable archive earns the final .tar name.
        // Publish it BEFORE OMP removes the original; a crash can leave
        // a duplicate or .pending file, never a deleted chat without its tar.
        await storage.rename(row.staging, row.archive);
        unpublished.delete(row.staging);
      }
      send('removing');
      fallback = 'storage';
      try { await storage.deleteSessionWithArtifacts(row.file); }
      catch (err) { if (!noEntry(row.file)) send('removed'); throw err; }
      // The SDK's first purge used the fd-relative path. Also purge stats by
      // the authoritative journal path, using OMP's own scoped best-effort API.
      purgeDeletedSessionRows(row.path, { sessionId: row.id });
      if (noEntry(row.file) || noEntry(row.file.slice(0, -6))) fail('storage');
      send('removed');
      if (fs.readdirSync(path.dirname(row.file)).some(n => n.startsWith(path.basename(row.file) + '.') && n.endsWith('.bak'))) fail('storage');
    }
  } catch (err) { reason = err.reason || fallback; }
  finally {
    for (const lease of leases.reverse()) lease.release();
    for (const file of unpublished) {
      // Only our own unpublished archive in this exclusive, pinned batch dir.
      try { fs.unlinkSync(file); } catch (err) { if (err.code !== 'ENOENT') reason ||= 'storage'; }
    }
    for (const fd of fds.reverse()) fs.closeSync(fd);
    send(reason ? 'failed' : 'done', reason ? { reason } : undefined);
  }
}
