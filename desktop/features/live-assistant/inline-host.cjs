'use strict';

const { randomUUID } = require('node:crypto');
const validId = value => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const clean = t => typeof t === 'string' && t.length <= 8192 &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(t);
const err = (id, code = 'failed') => ({id, kind:'error', code});

// One process-wide owner, also consulted by the floating assistant. Renderer
// correlation IDs never authorize a writer or become upstream RPC capture IDs.
function createInlineHost({ liveBusy, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let active;
  function release(op) {
    clearTimer(op.timer);
    if (active === op) active = undefined;
  }
  function emit(op, frame) {
    if (active !== op || op.cancelled || !op.current()) return;
    try { op.send(frame); } catch { /* A destroyed renderer cannot interrupt mic cleanup. */ }
  }
  function reset(op) {
    try { op.reset?.(err(op.id, 'changed')); } catch { /* Best-effort UI notification. */ }
  }
  // A nonempty stop response can precede dictation_end. Only the RPC writer
  // knows whether both its start/stop promises and terminal drain have settled.
  function drain(op) {
    if (active !== op || !(op.completed || op.cancelled)) return;
    if (!op.invoked || op.writer.closed || op.writer.dictationIdle()) return release(op);
    if (op.draining) return;
    op.draining = true;
    clearTimer(op.timer);
    op.timer = setTimer(() => {
      if (active !== op) return;
      if (op.writer.closed || op.writer.dictationIdle()) return release(op);
      // Same fail-closed action as the RPC writer's unconfirmed-stop watchdog.
      // Never free the lease for another writer solely on elapsed time.
      void Promise.resolve().then(() => op.writer.stop()).then(() => {
        if (op.writer.closed || op.writer.dictationIdle()) release(op);
      }, () => {});
    }, 20000);
    op.timer?.unref?.();
  }
  function stop(op) {
    if (!op.stop) {
      try { op.stop = Promise.resolve(op.writer.stopDictation()); }
      catch { op.stop = Promise.reject(new Error('Dictation stop failed')); }
    }
    return op.stop;
  }
  function abort(op) {
    if (!op || active !== op || op.cancelled) return;
    op.cancelled = true;
    clearTimer(op.timer);
    if (!op.invoked || op.writer.closed || op.writer.dictationIdle()) return release(op);
    // Keep the mic lease until stop resolves or the owning writer closes.
    if (!op.writer.stopping) void stop(op).then(() => drain(op), () => drain(op));
    drain(op);
  }
  function arm(op, ms) {
    clearTimer(op.timer);
    op.timer = setTimer(() => {
      if (active !== op) return;
      emit(op, err(op.id, 'timeout'));
      abort(op);
    }, ms);
    op.timer?.unref?.();
  }
  async function start(binding, id, confirm) {
    if (!validId(id) || !binding.current() || !binding.ready()) return err(id, 'unavailable');
    if (active || liveBusy()) return err(id, 'busy');
    const op = { ...binding, id, capture:randomUUID(), sequence:0, state:'starting', cancelled:false };
    active = op;
    arm(op, 60000);
    try {
      const ok = await confirm();
      if (active !== op || op.cancelled) return {id, kind:'cancelled'};
      if (!ok) { release(op); return {id, kind:'cancelled'}; }
      if (!op.current() || !op.ready() || liveBusy()) { release(op); return err(id, 'unavailable'); }
      op.invoked = true;
      arm(op, 600000);
      const res = await op.writer.startDictation(op.capture);
      if (op.completed || op.cancelled) { drain(op); return {id, kind:'pending'}; }
      if (active !== op || op.cancelled) return {id, kind:'pending'};
      if (!op.current() || res?.status !== 'ready' || res.captureId !== op.capture) {
        abort(op); return err(id, 'unavailable');
      }
      if (op.state !== 'transcribing') {
        op.state = 'recording';
        arm(op, 135000);
      }
      return {id, kind:op.state};
    } catch {
      if (op.completed || op.cancelled) { drain(op); return {id, kind:'pending'}; }
      if (active !== op) return {id, kind:'pending'};
      // RPC handles start refusal and draining; never expose the raw error.
      if (op.invoked) abort(op); else release(op);
      return err(id, 'unavailable');
    }
  }
  function owned(binding, id) {
    return validId(id) && active && !active.cancelled && active.id === id &&
      active.owner === binding.owner && active.writer === binding.writer &&
      active.view === binding.view && active.session === binding.session ? active : null;
  }
  async function finish(binding, id) {
    const op = owned(binding, id);
    if (!op || !op.current() || op.state !== 'recording') return err(id, 'unavailable');
    op.state = 'transcribing';
    arm(op, 600000);
    try {
      const res = await stop(op);
      if (op.completed || op.cancelled) { drain(op); return {id, kind:'pending'}; }
      if (active !== op || op.cancelled) return {id, kind:'pending'};
      if (!op.current()) { abort(op); return err(id, 'changed'); }
      if (res?.status !== 'ready' || !clean(res.text)) { abort(op); return err(id); }
      // A buffered provider may send its terminal frame after an empty stop
      // response. Keep the lease and watchdog until terminal in that case.
      if (!res.text.trim()) return {id, kind:'pending'};
      op.completed = true; drain(op);
      return {id, kind:'final', text:res.text};
    } catch {
      if (active !== op || op.cancelled) return {id, kind:'pending'};
      abort(op);
      return err(id);
    }
  }
  function frame(writer, f) {
    const op = active;
    if (!op || op.writer !== writer || !f || op.capture !== f.captureId) return;
    if (op.cancelled || op.completed) {
      if (f.type === 'dictation_end') queueMicrotask(() => drain(op));
      return;
    }
    if (!op.current()) { reset(op); abort(op); return; }
    if (f.type === 'dictation_transcript' && clean(f.text)) {
      emit(op, {id:op.id, kind:'partial', text:f.text, sequence:++op.sequence});
    } else if (f.type === 'dictation_state' && f.state === 'transcribing') {
      if (op.state !== 'transcribing') { op.state = 'transcribing'; arm(op, 60000); }
      emit(op, {id:op.id, kind:'transcribing'});
    } else if (f.type === 'dictation_end') {
      emit(op, !f.error && clean(f.text) ? {id:op.id, kind:'final', text:f.text} : err(op.id));
      op.completed = true;
      queueMicrotask(() => drain(op));
    }
  }
  function cancel(binding, id) {
    const op = owned(binding, id);
    if (!op) return err(id, 'unavailable');
    abort(op);
    return {id, kind:'cancelled'};
  }
  function invalidate(writer) {
    if (!active || (writer && active.writer !== writer)) return;
    if (active.writer.closed) release(active);
    else { reset(active); abort(active); }
  }
  return Object.freeze({start, finish, cancel, frame, invalidate, busy:() => !!active});
}

// A workspace-specific authority function (sender, exact main frame and page)
// and binding factory are supplied by main. No generic renderer IPC.
function registerInlineHandlers({ipc, trusted, bind, confirm, host}) {
  for (const action of ['start', 'finish', 'cancel']) {
    ipc.handle('omp:inline-dictation-' + action, async (event, owner, id, ...extra) => {
      trusted(event);
      if (extra.length || !Number.isSafeInteger(owner) || !validId(id)) return {kind:'error', code:'unavailable'};
      const b = bind(event, owner);
      if (!b.current()) return err(id, 'changed');
      try {
        const res = action === 'start' ? await host.start(b, id, confirm) :
          action === 'finish' ? await host.finish(b, id) : host.cancel(b, id);
        return b.current() ? res : err(id,'changed');
      } catch { return err(id); }
    });
  }
}

module.exports = { createInlineHost, registerInlineHandlers };
