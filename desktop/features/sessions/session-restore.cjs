const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { CatalogError, resolveScope, scan, supportsAdapter } = require('./catalog/omp-metadata.cjs');
const { withMaintenanceWorker } = require('./session-management.cjs');

const reasons = {
  unsupported: 'This installed OMP does not provide verified archive restore support.',
  invalid: 'Choose a regular, valid OMP session tar archive no larger than 128 MiB.',
  duplicate: 'A chat with this ID already exists in this profile. Choose a different profile to restore this archive.',
  held: 'This chat has a writer or unknown ownership. Close the writer normally and retry.',
  changed: 'The archive, workspace or session scope changed. Choose the archive again.',
  unsafe: 'Use a normal workspace and session directory without symbolic links or conflicting files.',
  partial: 'OMP could not verify the restore. Refresh sessions and inspect the destination before retrying.',
};
const unavailable = reason => ({ status: 'unavailable', message: reasons[reason] });
const canceled = () => ({ status: 'canceled', message: 'Canceled. No saved chats were changed.' });
const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
const fields = (stat, names) => Object.fromEntries(names.map(name => [name, String(stat[name])]));
const same = (a, b) => Object.keys(a).every(name => a[name] === b[name]);
const displayable = value => !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value);

async function destinationIdentity(cwd) {
  if (await fs.realpath(cwd) !== cwd) return;
  const stat = await fs.lstat(cwd, { bigint: true });
  if (stat.isDirectory()) return fields(stat, ['dev', 'ino']);
}

const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_SCAN_READ_BYTES = 256 * 1024;
const MAX_LIST_ARCHIVES = 100;

function parseTarSize(buf, start, length) {
  if ((buf[start] & 0x80) !== 0) {
    let size = 0;
    for (let i = start + 1; i < start + length; i++) size = size * 256 + buf[i];
    return Number.isSafeInteger(size) && size >= 0 ? size : -1;
  }
  const raw = buf.toString('ascii', start, start + length).replace(/\0.*$/u, '').trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/u.test(raw)) return -1;
  const size = Number.parseInt(raw, 8);
  return Number.isSafeInteger(size) && size >= 0 ? size : -1;
}

function parseTarString(buf, start, length) {
  const end = buf.indexOf(0, start);
  const stop = end >= 0 && end < start + length ? end : start + length;
  return buf.toString('utf8', start, stop);
}

function firstUserSnippet(content) {
  if (typeof content === 'string') return content.replace(/\s+/gu, ' ').trim().slice(0, 120);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
        return part.text.replace(/\s+/gu, ' ').trim().slice(0, 120);
      }
    }
  }
  return '';
}

async function readArchiveSummary(tarPath, stat) {
  let fh;
  try {
    fh = await fs.open(tarPath, 'r');
    const headerBuf = Buffer.alloc(512);
    let offset = 0, bytesRead = 0;
    let manifest, journalChunk;
    while (offset + 512 <= stat.size && bytesRead < MAX_SCAN_READ_BYTES) {
      const { bytesRead: n } = await fh.read(headerBuf, 0, 512, offset);
      if (n < 512) break;
      bytesRead += n;
      offset += 512;
      if (headerBuf.every(byte => byte === 0)) break;
      const namePart = parseTarString(headerBuf, 0, 100);
      const prefixPart = parseTarString(headerBuf, 345, 155);
      const fullName = (prefixPart ? `${prefixPart}/${namePart}` : namePart).replace(/^\.\//u, '');
      const size = parseTarSize(headerBuf, 124, 12);
      if (size < 0 || offset + size > stat.size) break;
      const typeFlag = headerBuf[156];
      const isFile = typeFlag === 0 || typeFlag === 0x30;
      const padded = Math.ceil(size / 512) * 512;
      if (isFile && fullName === 'manifest.json' && size > 0 && size <= 64 * 1024 && !manifest) {
        const buf = Buffer.alloc(size);
        const { bytesRead: readCount } = await fh.read(buf, 0, size, offset);
        bytesRead += readCount;
        if (readCount === size) {
          try { manifest = JSON.parse(buf.toString('utf8')); } catch {}
        }
      } else if (isFile && fullName === 'session.jsonl' && size > 0 && !journalChunk) {
        const toRead = Math.min(size, 64 * 1024);
        const buf = Buffer.alloc(toRead);
        const { bytesRead: readCount } = await fh.read(buf, 0, toRead, offset);
        bytesRead += readCount;
        journalChunk = buf.subarray(0, readCount).toString('utf8');
      }
      offset += padded;
      if (manifest && journalChunk) break;
    }
    if (!manifest || manifest.version !== 1 || typeof manifest.id !== 'string' || !idPattern.test(manifest.id) ||
        typeof manifest.cwd !== 'string' || !displayable(manifest.cwd)) return null;
    let title = '', timestamp = '';
    if (journalChunk) {
      const lines = journalChunk.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (i === 0 && rec?.type === 'session') {
          if (typeof rec.title === 'string' && rec.title.trim()) title = rec.title.trim().slice(0, 160);
          if (typeof rec.timestamp === 'string') timestamp = rec.timestamp;
        } else if (!title && rec?.type === 'message' && rec.message?.role === 'user' &&
            rec.message.attribution !== 'agent' && rec.message.synthetic !== true) {
          title = firstUserSnippet(rec.message.content);
          if (title) break;
        }
      }
    }
    return {
      archivePath: tarPath,
      archiveName: path.basename(tarPath),
      id: manifest.id,
      cwd: manifest.cwd,
      title: title || manifest.id,
      archivedAt: stat.mtime.toISOString(),
      ...(timestamp ? { sessionTimestamp: timestamp } : {}),
      size: stat.size,
    };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function listSessionArchives({ snapshot, isCurrent }) {
  if (!snapshot || snapshot.scope.flat) {
    return { status: 'unavailable', archives: [], message: 'Archived chat listing requires standard profile session storage.' };
  }
  const archiveRoot = path.join(path.dirname(snapshot.scope.root), 'archive', 'packed-sessions');
  let batches;
  try {
    batches = await fs.readdir(archiveRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'ready', archives: [] };
    return { status: 'unavailable', archives: [], message: 'Could not read archived sessions.' };
  }
  const candidates = [];
  for (const batch of batches) {
    if (!batch.isDirectory() || batch.isSymbolicLink() || batch.name.endsWith('.pending') || !batch.name.startsWith('chats-')) continue;
    const batchDir = path.join(archiveRoot, batch.name);
    let files;
    try { files = await fs.readdir(batchDir, { withFileTypes: true }); } catch { continue; }
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith('.tar') || !displayable(file.name)) continue;
      const fullPath = path.join(batchDir, file.name);
      try {
        const stat = await fs.lstat(fullPath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ARCHIVE_BYTES) continue;
        candidates.push({ fullPath, stat });
      } catch { continue; }
    }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const archives = [];
  for (const item of candidates.slice(0, MAX_LIST_ARCHIVES)) {
    if (typeof isCurrent === 'function' && !isCurrent()) {
      return { status: 'unavailable', archives: [], message: reasons.changed };
    }
    const summary = await readArchiveSummary(item.fullPath, item.stat);
    if (summary) archives.push(summary);
  }
  if (typeof isCurrent === 'function' && !isCurrent()) {
    return { status: 'unavailable', archives: [], message: reasons.changed };
  }
  return { status: 'ready', archives };
}

async function restoreSessionArchive({ catalog, snapshot, executable, version, env = process.env, signal,
  isCurrent, pick, confirm, writer, helper, archivePath, cwd: preferredCwd }) {
  if (!snapshot || !executable || !path.isAbsolute(executable) || !supportsAdapter(version)) return unavailable('unsupported');
  if (snapshot.scope.flat) return { status: 'unavailable', message: 'Archive restore is unavailable with a custom session directory. Use the profile’s normal session storage.' };
  const current = () => !signal.aborted && isCurrent() && catalog.currentScope() === snapshot;
  const check = () => { if (!current()) throw new CatalogError(reasons.changed); };
  const { request, scope } = snapshot;
  let staging, applied = false, reason = 'unsafe';
  try {
    let archive;
    if (typeof archivePath === 'string' && archivePath) {
      reason = 'invalid';
      if (!path.isAbsolute(archivePath) || !displayable(path.basename(archivePath))) return unavailable(reason);
      const archiveRoot = path.join(path.dirname(scope.root), 'archive', 'packed-sessions');
      let realRoot, realArchive;
      try {
        realRoot = await fs.realpath(archiveRoot);
        realArchive = await fs.realpath(archivePath);
      } catch { return unavailable(reason); }
      if (!realArchive.startsWith(realRoot + path.sep) || realArchive !== archivePath) return unavailable(reason);
      archive = realArchive;
    } else {
      const file = await pick({ title: 'Choose OMP session archive', properties: ['openFile'],
        filters: [{ name: 'OMP session archive', extensions: ['tar'] }] });
      if (!current() || file.canceled) return canceled();
      [archive] = file.filePaths;
    }
    reason = 'invalid';
    if (!path.isAbsolute(archive) || !displayable(path.basename(archive))) return unavailable(reason);
    const stat = await fs.lstat(archive, { bigint: true });
    if (!stat.isFile() || stat.size > 128n * 1024n * 1024n) return unavailable(reason);
    const archiveStamp = fields(stat, ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']);
    let cwd, cwdIdentity;
    if (typeof preferredCwd === 'string' && preferredCwd && path.isAbsolute(preferredCwd) &&
        displayable(preferredCwd) && preferredCwd !== snapshot.tempRoot) {
      try {
        const directId = await destinationIdentity(preferredCwd);
        if (directId) { cwd = preferredCwd; cwdIdentity = directId; }
      } catch {}
    }
    if (!cwdIdentity) {
      const folder = await pick({ title: 'Choose archive restore workspace', properties: ['openDirectory'], defaultPath: request.cwd });
      if (!current() || folder.canceled) return canceled();
      reason = 'unsafe';
      [cwd] = folder.filePaths;
      if (!path.isAbsolute(cwd) || !displayable(cwd)) return unavailable(reason);
      cwdIdentity = await destinationIdentity(cwd);
      if (!cwdIdentity) return unavailable(reason);
      if (cwd === snapshot.tempRoot) return { status: 'unavailable', message: 'Choose a workspace other than OMP’s temporary directory itself.' };
    }
    check();
    const { response } = await confirm({ type: 'warning', title: 'Restore saved chat', message: 'Restore this archive as a saved chat?',
      detail: `Archive: ${path.basename(archive)}\nProfile: ${scope.profile.name || 'default'}\nWorkspace: ${cwd}\n\nThe archive is kept. An existing chat with the same ID will not be replaced.`,
      buttons: ['Cancel', 'Restore'], defaultId: 0, cancelId: 0, noLink: true, signal });
    if (!current() || response !== 1) return canceled();
    staging = await fs.mkdtemp(path.join(os.tmpdir(), 'omp-desktop-restore-'));
    check();
    reason = 'unsupported';
    let started = false, id, restored;
    await withMaintenanceWorker({ executable, helper, env, signal, cwd: request.cwd,
      plan: { action: 'restore', archive, archiveStamp, cwd, cwdIdentity, root: scope.root, profile: scope.profile, version, staging },
    }, async ({ messages, apply }) => {
      for await (const frame of messages) {
        if (frame.event === 'started' && !started) { started = true; reason = 'unsafe'; }
        else if (frame.event === 'prepared' && started && !id && typeof frame.id === 'string' && idPattern.test(frame.id)) {
          id = frame.id;
          reason = 'changed';
          check();
          const next = await resolveScope(request);
          const destination = await destinationIdentity(cwd);
          if (!destination || !same(cwdIdentity, destination) || next.flat || next.root !== scope.root) break;
          if ((await scan(next, id, check)).length) { reason = 'duplicate'; break; }
          const active = writer();
          if (active && [active.sessionId, active.target?.id, active.proposed?.id].includes(id)) { reason = 'held'; break; }
          check();
          applied = apply({ apply: true });
          if (!applied) break;
          reason = 'partial';
        } else if (frame.event === 'done' && applied && frame.id === id) { restored = id; break; }
        else if (frame.event === 'failed' && Object.hasOwn(reasons, frame.reason)) { reason = frame.reason; break; }
        else break;
      }
    });
    if (!current()) return applied ? unavailable('changed') : canceled();
    if (restored) return { status: 'done', id: restored, message: 'Chat restored.' };
    return reason === 'partial' ? { status: 'partial', message: reasons.partial } : unavailable(reason);
  } catch {
    if (!current()) return applied ? unavailable('changed') : canceled();
    return applied ? { status: 'partial', message: reasons.partial } : unavailable(reason);
  } finally {
    if (staging) await fs.rm(staging, { recursive: true, force: true });
  }
}

module.exports = { restoreSessionArchive, listSessionArchives };
