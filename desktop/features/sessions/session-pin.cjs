const path = require('node:path');
const { resolveScope, supportsAdapter } = require('./catalog/omp-metadata.cjs');
const { withMaintenanceWorker } = require('./session-management.cjs');

const reasons = {
  unsupported: 'This installed OMP does not provide verified session pin support.',
  scope: 'This saved chat or profile changed. Refresh sessions and retry.',
  pins: 'This profile’s session pins are unreadable, invalid, or unsafe. Check them in OMP and refresh sessions.',
  partial: 'OMP could not verify the pin change. Refresh sessions before retrying.',
};
const unavailable = reason => ({ status: 'unavailable', message: reasons[reason] });

async function setSessionPinned({ handle, pinned }, { catalog, snapshot, executable, version, env = process.env,
  signal, isCurrent, helper }) {
  if (!snapshot) return unavailable('scope');
  if (!executable || !path.isAbsolute(executable) || !supportsAdapter(version)) return unavailable('unsupported');
  if (!snapshot.pinsAvailable) return unavailable('pins');
  const current = () => !signal.aborted && isCurrent() && catalog.currentScope() === snapshot;
  const { request, scope } = snapshot;
  let applied = false, confirmed = false, reason = 'unsupported';
  try {
    const selected = await catalog.resolve(handle);
    if (!current()) return unavailable('scope');
    if (selected.status !== 'ready') return selected;
    const { id } = selected;
    let started = false;
    await withMaintenanceWorker({ executable, helper, env, signal, cwd: request.cwd,
      plan: { action: 'pin', id, pinned, version, profile: scope.profile, agentConfigRoot: scope.agentConfig.root },
    }, async ({ messages, apply }) => {
      for await (const frame of messages) {
        if (frame.event === 'started' && !started) { started = true; reason = 'pins'; }
        else if (frame.event === 'prepared' && started && !applied && frame.id === id) {
          reason = 'scope';
          if (!current()) break;
          const next = await resolveScope(request);
          const verified = await catalog.resolve(handle);
          if (!current() || verified.status !== 'ready' || verified.id !== id || next.agentConfig.root !== scope.agentConfig.root) break;
          applied = apply({ apply: true });
          if (!applied) break;
          reason = 'partial';
        } else if (frame.event === 'done' && applied && frame.pinned === pinned) { confirmed = true; break; }
        else if (frame.event === 'failed' && Object.hasOwn(reasons, frame.reason)) { reason = frame.reason; break; }
        else break;
      }
    });
  } catch { if (applied) reason = 'partial'; }
  if (!current()) return unavailable('scope');
  if (confirmed) return { status: 'done', pinned, message: pinned ? 'Chat pinned.' : 'Chat unpinned.' };
  return reason === 'partial' ? { status: 'partial', message: reasons.partial } : unavailable(reason);
}

module.exports = { setSessionPinned };
