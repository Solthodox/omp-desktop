'use strict';

// One native, parented review per window. No renderer IPC and no chat activation.
const reviewing = new WeakSet();
function text(value, fallback) {
  return typeof value === 'string' && value.trim()
    ? value.replace(/[\p{C}\p{Z}]+/gu, ' ').trim().slice(0, 100) || fallback : fallback;
}
async function confirmReviewedCommand({ parent, show, current, target, signal, timeoutMs = 45_000 }, options) {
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
      type:'question', ...options(target), defaultId:0, cancelId:0, noLink:true, signal:ac.signal,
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
function targetDetail(target) {
  return `Chat: ${text(target.title, 'Untitled chat')}\nProject: ${text(target.project, 'Project')}\nProfile: ${text(target.profile, 'Default')}\nSession: ${target.id}`;
}
function confirmCompact(args) {
  return confirmReviewedCommand(args,target=>({title:'Dot requests context compaction',message:'Compact this OMP chat?',
    detail:`${targetDetail(target)}\n\nOMP may use the selected model to summarize older messages. Your draft and currently selected chat stay as they are.`,
    buttons:['Cancel','Compact this chat']}));
}
function confirmServiceTier(args) {
  const {name,enabled,scope,model}=args;
  if (!['fast','ultrafast','slow'].includes(name) || typeof enabled!=='boolean' || !['session','global'].includes(scope) ||
      typeof model?.provider!=='string' || typeof model?.id!=='string') return 'unavailable';
  const tier=({fast:'Fast',ultrafast:'Ultrafast',slow:'Slow'})[name];
  return confirmReviewedCommand(args,target=>({title:'Dot requests service-tier change',message:`Turn ${tier} ${enabled?'on':'off'}?`,
    detail:`${targetDetail(target)}\nModel: ${text(model.provider,'Provider')}/${text(model.id,'Model')}\nScope: ${scope==='global'?'Entire selected OMP profile':'This chat'}\n\n${name==='slow'?'This changes the model’s low-priority usage behavior.':'Priority service may increase charges or subscription usage; turning Fast off clears a selected fast tier.'} No prompt is sent.`,
    buttons:['Cancel','Change service tier']}));
}
module.exports = { confirmCompact, confirmServiceTier };
