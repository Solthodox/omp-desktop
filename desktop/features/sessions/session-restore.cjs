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

async function restoreSessionArchive({ catalog, snapshot, executable, version, env = process.env, signal,
  isCurrent, pick, confirm, writer, helper }) {
  if (!snapshot || !executable || !path.isAbsolute(executable) || !supportsAdapter(version)) return unavailable('unsupported');
  if (snapshot.scope.flat) return { status: 'unavailable', message: 'Archive restore is unavailable with a custom session directory. Use the profile’s normal session storage.' };
  const current = () => !signal.aborted && isCurrent() && catalog.currentScope() === snapshot;
  const check = () => { if (!current()) throw new CatalogError(reasons.changed); };
  const { request, scope } = snapshot;
  let staging, applied = false, reason = 'unsafe';
  try {
    const file = await pick({ title: 'Choose OMP session archive', properties: ['openFile'],
      filters: [{ name: 'OMP session archive', extensions: ['tar'] }] });
    if (!current() || file.canceled) return canceled();
    const [archive] = file.filePaths;
    reason = 'invalid';
    if (!path.isAbsolute(archive) || !displayable(path.basename(archive))) return unavailable(reason);
    const stat = await fs.lstat(archive, { bigint: true });
    if (!stat.isFile() || stat.size > 128n * 1024n * 1024n) return unavailable(reason);
    const archiveStamp = fields(stat, ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']);
    const folder = await pick({ title: 'Choose archive restore workspace', properties: ['openDirectory'], defaultPath: request.cwd });
    if (!current() || folder.canceled) return canceled();
    reason = 'unsafe';
    const [cwd] = folder.filePaths;
    if (!path.isAbsolute(cwd) || !displayable(cwd)) return unavailable(reason);
    const cwdIdentity = await destinationIdentity(cwd);
    if (!cwdIdentity) return unavailable(reason);
    if (cwd === snapshot.tempRoot) return { status: 'unavailable', message: 'Choose a workspace other than OMP’s temporary directory itself.' };
    check();
    const { response } = await confirm({ type: 'warning', title: 'Restore saved chat', message: 'Restore this archive as a saved chat?',
      detail: `Archive: ${path.basename(archive)}\nProfile: ${scope.profile.name || 'default'}\nWorkspace: ${cwd}\n\nThe archive is kept. An existing chat with the same ID will not be replaced.`,
      buttons: ['Cancel', 'Restore'], defaultId: 0, cancelId: 0, noLink: true, signal });
    if (!current() || response !== 1) return canceled();
    staging = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'omp-desktop-restore-'));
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

module.exports = { restoreSessionArchive };
