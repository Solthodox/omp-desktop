'use strict';

// The host owns the writer, mic and operation lease. No raw audio or provider
// messages cross this boundary. A preview is ephemeral; only commit edits the draft.
(function expose(root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.defineProperty(root, 'ompInlineDictation', { value: api });
})(globalThis, function factory() {
  const MAX_TEXT = 8192; // UTF-16 code units; host must also cap wire bytes.
  const MSG = Object.freeze({
    busy: 'Another voice session is using the microphone.',
    unavailable: 'Dictation is unavailable. Check the dictation provider in Settings.',
    failed: 'Dictation could not finish. Your draft was not changed.',
    timeout: 'Dictation timed out. Your draft was not changed.',
    changed: 'The chat or draft changed. Dictation was discarded.',
    empty: 'No speech was recognized. Your draft was not changed.',
  });
  const clean = t => typeof t === 'string' && t.length <= MAX_TEXT &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(t);
  const known = (obj, key) => typeof key === 'string' && Object.hasOwn(obj, key);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  // snapshot(): {key, revision, start, end}, using the stable *logical draft*
  // identity (not an Electron ID/connection ID). commit(snapshot, text) is a
  // synchronous compare-and-replace on key+revision, returning a boolean; it
  // replaces [start,end) and moves the caret, never submitting/queueing.
  // view({phase,preview,message}): text-only. host.start/finish/cancel accept
  // only the operation ID. frame() receives a host-normalized tagged event.
  function create({ snapshot, commit, view, host, id = () => globalThis.crypto.randomUUID(),
    setTimer = setTimeout, clearTimer = clearTimeout }) {
    let current = null;
    let disposed = false;
    const publish = (op, message = '') => view({
      phase: op ? op.phase : 'idle', preview: op ? op.preview : '', message,
    });
    const matches = op => !disposed && current === op;
    function disarm(op) {
      if (op.timer != null) clearTimer(op.timer);
      op.timer = null;
    }
    function requestCancel(op) {
      // May be called after an in-flight start; host must handle this by ID.
      try { Promise.resolve(host.cancel(op.id)).catch(() => {}); } catch {}
    }
    function end(op, message = '', cancelHost = false) {
      if (!matches(op)) return false;
      current = null;
      disarm(op);
      if (cancelHost) requestCancel(op);
      publish(null, message);
      return true;
    }
    function arm(op, ms) {
      disarm(op);
      op.timer = setTimer(() => end(op, MSG.timeout, true), ms);
    }
    function unchanged(op) {
      const now = snapshot();
      return now && now.key === op.base.key && now.revision === op.base.revision;
    }
    function result(op, data) {
      if (!matches(op)) return;
      if (!unchanged(op)) return end(op, MSG.changed, true);
      if (!data || data.id !== op.id) return end(op, MSG.failed, true);
      switch (data.kind) {
        case 'recording':
          if (op.phase === 'starting') {
            op.phase = 'recording';
            arm(op, 180000);
            publish(op);
          }
          return;
        case 'transcribing':
          if (op.phase !== 'transcribing') { op.phase = 'transcribing'; arm(op, 65000); publish(op); }
          return;
        case 'partial':
          if (!Number.isSafeInteger(data.sequence) || data.sequence < 0 ||
              !clean(data.text)) return end(op, MSG.failed, true);
          if (data.sequence <= op.sequence || op.phase === 'transcribing') return;
          op.sequence = data.sequence;
          op.preview = data.text;
          publish(op);
          return;
        case 'pending': return;
        case 'cancelled': return end(op);
        case 'error':
          return end(op, known(MSG, data.code) ? MSG[data.code] : MSG.failed, true);
        case 'final': {
          if (!clean(data.text)) return end(op, MSG.failed, true);
          if (!data.text.trim()) return end(op, MSG.empty);
          // Retire the operation before touching editor state, so sync input
          // handlers, a terminal frame and stop's response can't double-insert.
          current = null;
          disarm(op);
          let applied = false;
          try { applied = commit(op.base, data.text) === true; } catch {}
          publish(null, applied ? '' : MSG.changed);
          return;
        }
        default: return end(op, MSG.failed, true);
      }
    }
    function invoke(op, method) {
      try {
        Promise.resolve(host[method](op.id)).then(
          reply => result(op, reply), () => end(op, MSG.failed, true),
        ).catch(() => end(op, MSG.failed, true));
      } catch { end(op, MSG.failed, true); }
    }
    function start() {
      if (current || disposed) return false;
      const s = snapshot(), token = id();
      if (!s || typeof s.key !== 'string' || !s.key || s.key.length > 4096 ||
          !Number.isSafeInteger(s.revision) || s.revision < 0 ||
          !Number.isSafeInteger(s.start) || !Number.isSafeInteger(s.end) ||
          s.start < 0 || s.end < s.start || typeof token !== 'string' || !uuid.test(token)) {
        publish(null, MSG.unavailable);
        return false;
      }
      const op = { id: token, base: Object.freeze({key:s.key, revision:s.revision, start:s.start, end:s.end}),
        phase:'starting', preview:'', sequence:-1, timer:null };
      current = op;
      arm(op, 660000);
      publish(op);
      invoke(op, 'start');
      return true;
    }
    function finish() {
      const op = current;
      if (!op || op.phase !== 'recording') return false;
      if (!unchanged(op)) { end(op, MSG.changed, true); return false; }
      op.phase = 'transcribing';
      arm(op, 605000);
      publish(op);
      invoke(op, 'finish');
      return true;
    }
    function cancel() { return current ? end(current, '', true) : false; }
    function contextChanged() {
      if (current && !unchanged(current)) end(current, MSG.changed, true);
    }
    function frame(data) {
      const op = current;
      if (op && data && data.id === op.id) result(op, data);
    }
    function dispose() { cancel(); disposed = true; }
    return Object.freeze({ start, finish, cancel, contextChanged, frame, dispose });
  }
  // Choose exactly one connection path before any async lookup. A failed saved
  // resume is a failure, never a reason to create a replacement session.
  function openWriter({ connected, owner, highlighted, selected, unfiled, openPreview, openNew }) {
    if (connected) return owner;
    if (highlighted || selected) {
      if (!highlighted || !selected || selected.handle !== highlighted) return undefined;
      return openPreview();
    }
    return unfiled ? openPreview() : openNew();
  }
  return Object.freeze({ create, openWriter });
});
