'use strict';

// One native, parented review per window. No renderer IPC and no chat activation.
const reviewing = new WeakSet();
function text(value, fallback) {
  return typeof value === 'string' && value.trim()
    ? value.replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 100) || fallback : fallback;
}
async function confirmCompact({ parent, show, current, target, signal, timeoutMs = 45_000 }) {
  if (!parent || parent.isDestroyed() || !parent.isVisible() || parent.isMinimized()) return 'needs_window';
  if (!current() || signal?.aborted || !target || !/^[A-Za-z0-9_-]{1,100}$/.test(target.id)) return 'stale';
  if (reviewing.has(parent)) return 'busy';
  reviewing.add(parent);
  const ac = new AbortController();
  const until = performance.now() + timeoutMs;
  let reason = 'stale';
  const abort = () => ac.abort();
  const timer = setTimeout(() => { reason = 'timeout'; abort(); }, timeoutMs);
  const expired = new Promise(resolve => ac.signal.addEventListener('abort', () => resolve(reason), { once:true }));
  signal?.addEventListener('abort', abort, { once:true });
  try {
    const reply = Promise.resolve(show(parent, {
      type:'question', title:'Dot requests context compaction',
      message:'Compact this OMP chat?',
      detail:`Chat: ${text(target.title, 'Untitled chat')}\nProject: ${text(target.project, 'Project')}\nProfile: ${text(target.profile, 'Default')}\nSession: ${target.id}\n\nOMP may use the selected model to summarize older messages. Your draft and currently selected chat stay as they are.`,
      buttons:['Cancel','Compact this chat'], defaultId:0, cancelId:0, noLink:true, signal:ac.signal,
    })).then(result => result?.response === 1 ? 'approved' : 'declined');
    const result = await Promise.race([reply, expired]);
    if (performance.now() >= until || reason === 'timeout') return 'timeout';
    return !ac.signal.aborted && !parent.isDestroyed() && current() ? result : 'stale';
  } catch { return 'unavailable'; }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    reviewing.delete(parent);
  }
}
module.exports = { confirmCompact };
