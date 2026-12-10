const { spawn } = require('node:child_process');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { profileArgs } = require('../workspace/workspace.cjs');
const { supportsAdapter } = require('./catalog/omp-metadata.cjs');

const stale = 'The saved selection or its contents changed. Refresh sessions and retry.';
const held = 'An affected chat has a writer or unknown ownership. Close the writer normally and retry.';
const unsafe = 'OMP could not verify that only the selected session data would be affected. No further chats were changed.';
const reasons = {
  held, stale, unsafe,
  backup: 'A recovery backup exists. Archive cannot preserve it in an OMP transport archive. Keep the chat and resolve the backup first.',
  archive: 'OMP could not pack and verify every journal, attachment and referenced blob. The affected original was not removed.',
  storage: 'OMP could not finish the storage operation. Refresh sessions before retrying.',
  unsupported: 'This installed OMP does not provide the required safe session management APIs.',
  rename: 'OMP could not verify the new title. Refresh sessions before retrying.',
  renameBackup: 'A recovery backup exists. Resolve it in OMP before renaming this chat.',
};
const unavailable = message => ({ status: 'unavailable', changed: 0, message });
const displayable = value => typeof value === 'string' && !/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value);

function touchesWriter(plan, writer) {
  if (!writer) return false;
  const ids = [writer.sessionId, writer.target?.id, writer.proposed?.id].filter(Boolean);
  return !ids.length || plan.targets.some(row => ids.includes(row.id) || row.path === writer.sessionFile);
}

// Only fd 3 carries the frozen host plan, 4 returns bounded progress (no CLI
// stdout/stderr), and 5 authorizes the final mutation after lease acquisition.
// No commands, paths or filesystem primitives are exposed to the renderer.
async function withMaintenanceWorker({ executable, helper, plan, env, signal, cwd = plan.project }, exchange) {
  if (signal?.aborted) return;
  const child = spawn(executable, [...profileArgs(plan.profile), '--no-session', '--mode', 'rpc', '--no-ui', '--offline',
    '--no-prewalk', '--no-skills', '--no-rules', '--no-context-files', '--no-lsp', '--trusted-extension', helper],
  { cwd, env, shell: false, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let authorized = false, terminal = false, cancellation;
  const stop = () => { if (!child.killed) child.kill('SIGKILL'); };
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', () => {}); // close also follows a spawn error
  const lines = createInterface({ input: child.stdio[4], crlfDelay: Infinity });
  const input = lines[Symbol.asyncIterator]();
  child.stdio[3].on('error', stop);
  child.stdio[3].end(JSON.stringify(plan));
  const startup = setTimeout(stop, 25000);
  // EOF denies authorization and lets an already-prepared worker release
  // any strict draft lease before exiting. Reload cannot interrupt a write.
  const cancel = () => {
    if (authorized || cancellation) return;
    child.stdio[5].end();
    cancellation = setTimeout(stop, 25000);
  };
  child.stdio[5].on('error', cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  async function* messages() {
    while (!terminal) {
      const { value, done } = await input.next();
      if (done) return;
      const message = JSON.parse(value);
      if (message.event === 'started') clearTimeout(startup);
      terminal = message.event === 'done' || message.event === 'failed';
      yield message;
    }
  }
  function apply(payload) {
    if (authorized || cancellation || signal?.aborted || child.killed || child.exitCode !== null) return false;
    authorized = true;
    child.stdio[5].end(JSON.stringify(payload));
    return true;
  }
  try { return await exchange({ messages: messages(), apply }); }
  finally {
    if (!terminal && !authorized) {
      cancel();
      try { for await (const _ of messages()) { /* drain through lock release */ } } catch { /* invalid worker stream */ }
    }
    clearTimeout(cancellation);
    clearTimeout(startup);
    signal?.removeEventListener('abort', cancel);
    // The terminal frame follows lock release. Do not allow the ordinary CLI
    // to proceed to idle startup when the one-shot extension returns.
    stop(); await closed; lines.close();
  }
}

async function runManagement(executable, helper, plan, action, title, version, env, signal, revalidate) {
  let changed = 0, destination, renamed, authorized = false, finished = false, reason = 'unsupported', inFlight = false;
  try {
    await withMaintenanceWorker({ executable, helper, plan: { ...plan, action, title, version }, env, signal }, async ({ messages, apply }) => {
      for await (const msg of messages) {
        if (msg.event === 'started') reason = 'storage';
        else if (msg.event === 'folder' && path.isAbsolute(msg.path) && displayable(msg.path)) destination = msg.path;
        else if (msg.event === 'prepared' && !authorized) {
          const error = await revalidate();
          if (error) { reason = error; break; }
          authorized = apply({ apply: true, projects: plan.projects });
          if (!authorized) break;
        } else if (msg.event === 'removing' && authorized && !inFlight) inFlight = true;
        else if (msg.event === 'removed' && inFlight && changed < plan.targets.length) { changed++; inFlight = false; }
        else if (msg.event === 'renamed' && action === 'rename' && authorized && inFlight &&
            displayable(msg.title) && /^\d+:\d+:-?\d+$/.test(msg.identity)) {
          renamed = { title: msg.title, identity: msg.identity };
          changed = 1;
          inFlight = false;
        } else if (msg.event === 'done' && authorized && !inFlight &&
            changed === plan.targets.length && (action !== 'archive' || destination)) {
          finished = true; break;
        } else if (msg.event === 'failed') { reason = Object.hasOwn(reasons, msg.reason) ? msg.reason : 'storage'; break; }
        else break;
      }
    });
  } catch { reason = 'storage'; }
  if (action === 'rename') {
    return finished && renamed ? { status: 'done', changed, message: 'Chat renamed.', renamed } :
      { status: authorized ? 'partial' : 'unavailable', changed, message: reasons[reason] };
  }
  const n = plan.targets.length, profile = plan.profile.name || 'default';
  let message = finished ? `${action === 'archive' ? 'Archived' : 'Deleted'} ${changed} saved chat${changed === 1 ? '' : 's'}.` :
    `${reasons[signal?.aborted ? 'stale' : reason]} ${changed} of ${n} removals confirmed.${inFlight ? ' One removal was interrupted; inspect its journal and artifacts before retrying.' : ''}`;
  if (destination) message += ` ${finished ? 'Archives' : 'Inspect any archives already written'}: ${destination}. Restore a verified tar with omp --profile ${profile} session unpack <archive.tar> --cwd <project>.`;
  return { status: finished ? 'done' : changed || inFlight || destination ? 'partial' : 'unavailable', changed, message };
}

async function manageSessions(request, { catalog, executable, version, env = process.env, signal,
  writer = () => null, confirm, onRemoved, onRename, helper = path.join(__dirname, './omp-manage.mjs') }) {
  if (!request || typeof request !== 'object' || typeof request.handle !== 'string' ||
      !['session', 'workspace'].includes(request.scope)) return unavailable(stale);
  const { scope, handle, action } = request;
  const rename = action === 'rename';
  if (Object.keys(request).length !== (rename ? 4 : 3) ||
      !(rename ? scope === 'session' : ['archive', 'delete'].includes(action))) return unavailable(stale);
  const title = rename && typeof request.title === 'string' && request.title.trim();
  if (rename && (!title || title.length > 120 || !displayable(title))) {
    return unavailable('Enter a title between 1 and 120 characters.');
  }
  if (!executable || !path.isAbsolute(executable) || !supportsAdapter(version)) return unavailable(reasons.unsupported);
  const plan = await catalog.managementPlan(handle, scope);
  if (plan.status !== 'ready') return unavailable(plan.message);
  if (signal?.aborted || !displayable(plan.cwd) || !plan.targets.every(row => displayable(row.id))) return unavailable(stale);
  if (touchesWriter(plan, writer())) return unavailable(held);
  async function revalidate() {
    if (signal?.aborted) return 'stale';
    const next = await catalog.managementPlan(handle, scope);
    if (signal?.aborted || next.status !== 'ready' || next.root !== plan.root || next.cwd !== plan.cwd ||
        JSON.stringify(next.profile) !== JSON.stringify(plan.profile) || JSON.stringify(next.targets) !== JSON.stringify(plan.targets)) return 'stale';
    if (touchesWriter(next, writer())) return 'held';
    plan.projects = next.projects; // protect newly recorded workspaces without adding mutation targets
  }
  try {
    if (rename) {
      const result = await runManagement(executable, helper, plan, action, title, version, env, signal, revalidate);
      if (!result.renamed) return result;
      const { renamed, ...response } = result;
      const rekey = await catalog.acknowledgeRename(handle, plan.targets[0], renamed);
      if (!rekey) return { status: 'partial', changed: 1, message: reasons.rename };
      if (onRename) {
        const before = { ...plan.targets[0], cwd: plan.cwd, profile: plan.profile };
        onRename(before, { ...before, identity: renamed.identity });
      }
      return { ...response, ...(rekey.before !== rekey.after && { rekey }) };
    }
    const verb = action === 'delete' ? 'Delete' : 'Archive';
    const n = plan.targets.length, label = `${n} saved chat${n === 1 ? '' : 's'}`;
    const detail = `${scope === 'workspace' ? 'All saved chats with this exact recorded project' : `Session ID: ${plan.id}\nRecorded project`}: ${plan.cwd}\nProfile: ${plan.profile.name || 'default'}\n\n` +
      (action === 'archive' ? 'OMP will pack each journal, its artifacts and referenced blobs into a restorable tar under this profile’s archive folder, then remove the verified original from active chats.' :
        'OMP will permanently delete the selected saved journals, their session artifacts and recovery backups. This cannot be undone.') + '\nProject files and the project directory will not be removed.';
    const { response } = await confirm({ type: 'warning', title: `${verb} saved chats`, message: `${verb} ${label}?`, detail,
      buttons: ['Cancel', verb], defaultId: 0, cancelId: 0, noLink: true, signal });
    if (response !== 1) return { status: 'canceled', changed: 0, message: 'Canceled. No saved chats were changed.' };
    const error = await revalidate();
    if (error) return unavailable(reasons[error]);
    const result = await runManagement(executable, helper, plan, action, undefined, version, env, signal, revalidate);
    if (onRemoved) for (let i = 0; i < result.changed; ++i)
      onRemoved({ ...plan.targets[i], cwd: plan.cwd, profile: plan.profile });
    return result;
  } catch { return unavailable(signal?.aborted ? stale : reasons.storage); }
}

module.exports = { manageSessions, withMaintenanceWorker };
