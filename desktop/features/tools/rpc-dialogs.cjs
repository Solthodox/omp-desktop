const CANCEL = Object.freeze({ cancelled: true });
const DENY = Object.freeze({ value: 'Deny' });
const PRESENTATION = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'open_url']);
const UNSUPPORTED = 'Desktop cannot safely present this OMP dialog. It was cancelled.';
const UNVERIFIED = 'Desktop could not verify a one-call OMP approval. The request was denied.';
const NO_APPROVAL = 'Tool approval requires a tool-enabled OMP connection with complete RPC v2 framing. The request was denied.';
const MAX_PENDING = 64;
const MAX_IDS = 65536;
const PAGE_SIZE = 4;

// Never truncate the decision the user is being asked to authorize. Reject text
// with hidden direction changes, terminal escapes or other native display hazards.
const plain = (s, max) => typeof s === 'string' && s.length <= max && s.trim() !== '' &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}]/u.test(s);
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;

function page(title, message, detail, buttons, replies) {
  return { options: { type: 'question', title, message, detail, buttons, defaultId: 0, cancelId: 0, noLink: true }, replies };
}

// Compile only displayable fields and the finite choices they authorize. Nothing
// else from the frame (form HTML, secrets, toolCallId, metadata) enters the queue.
function projectDialog({ method, title, message, options, secret, selectionMarker, markableCount, checkedIndices }) {
  const unsupported = { reply: CANCEL, limitation: UNSUPPORTED };
  if (secret !== undefined && secret !== false) return { reply: CANCEL, limitation: 'Desktop does not collect secret input. The OMP request was cancelled.' };
  if (['form', 'ask', 'input', 'editor'].includes(method)) {
    return { reply: CANCEL, limitation: `Desktop does not support the OMP ${method} dialog. It was cancelled.` };
  }
  if (typeof title === 'string' && /^\s*Allow tool\s*:/i.test(title)) {
    if (method !== 'select' || !Array.isArray(options)) return unsupported;
    const deny = options.includes('Deny') ? DENY : CANCEL;
    const tool = /^Allow tool: ([A-Za-z0-9_.-]+)(?:\n|$)/.exec(title)?.[1];
    // In uncached 19.4.5 OMP also offers a session grant for this tool.
    // Recognize its exact position/subject but never present or return it.
    const uncachedSessionMenu = tool && options.length === 3 && options[0] === 'Approve' &&
      options[1] === `Approve ${tool} for this session` && options[2] === 'Deny';
    const once = options.includes('Approve Once') ? 'Approve Once' :
      uncachedSessionMenu || (options.length === 2 && options.includes('Approve')) ? 'Approve' : null;
    if (!plain(title, 8192) || !/^Allow tool: \S/.test(title) || !once || deny !== DENY ||
        options.length > 256 || !options.every(s => plain(s, 512)) || new Set(options).size !== options.length) {
      return { reply: deny, limitation: UNVERIFIED };
    }
    return { approval: true, page: () => page('OMP tool approval', 'Allow this tool call?', title,
      ['Deny', uncachedSessionMenu ? `Approve this ${tool} once` : once], [DENY, { value: once }]) };
  }
  if ((method !== 'confirm' && method !== 'select') || !plain(title, 4096)) return unsupported;
  if (method === 'confirm') {
    if (message !== '' && !plain(message, 8192)) return unsupported;
    return { page: () => page('OMP confirmation', title, message,
      ['Cancel', 'No', 'Yes'], [CANCEL, { confirmed: false }, { confirmed: true }]) };
  }
  if (!Array.isArray(options) || !options.length || options.length > 256 || !options.every(s => plain(s, 512))) return unsupported;
  // Never downgrade a malformed grant menu into an unrestricted extension
  // selection just because its title is missing the canonical approval header.
  if (options.some(s => /^(?:Always Approve\b|Approve (?:Once$|File$|Directory:|.+ for this session$))/.test(s))) {
    return { reply: options.includes('Deny') ? DENY : CANCEL, limitation: UNVERIFIED };
  }
  const marked = markableCount ?? options.length;
  if (selectionMarker === 'checkbox' && (!Number.isInteger(marked) || marked < 0 || marked > options.length ||
      (checkedIndices !== undefined && (!Array.isArray(checkedIndices) || checkedIndices.length > marked ||
        !checkedIndices.every(i => Number.isInteger(i) && i >= 0 && i < marked))))) return unsupported;
  const checked = selectionMarker === 'checkbox' ? new Set(checkedIndices) : null;
  // Native buttons cannot lay out a long arbitrary list. Number the displayed
  // rows instead of trusting option text as a system button (e.g. "Cancel").
  return { page: (start = 0) => {
    const end = Math.min(start + PAGE_SIZE, options.length);
    const buttons = ['Cancel'], replies = [CANCEL], rows = [];
    for (let i = start; i < end; i++) {
      const marker = checked && i < marked ? (checked.has(i) ? '[checked] ' : '[unchecked] ') : '';
      rows.push(`${i + 1}. ${marker}${options[i]}`);
      buttons.push(String(i + 1));
      replies.push({ value: options[i] });
    }
    if (start) { buttons.push('Previous'); replies.push(start - PAGE_SIZE); }
    if (end < options.length) { buttons.push('Next'); replies.push(end); }
    return page('OMP selection', title, rows.join('\n'), buttons, replies);
  } };
}

// A single instance belongs to one exact child/document. OMP can block on a
// dialog before it accepts any command or admits a turn. OMP owns dialog
// timeouts and sends cancel.targetId when one elapses; never synthesize timedOut.
class RpcDialogs {
  #pending = new Map(); // FIFO, including the currently displayed request
  #seen = new Set(); // Never recycle an answered or cancelled wire ID in this child.
  #active;
  #waiting = false;
  #closed = false;

  constructor({ showDialog, isOwner, send, mayApprove = () => false, onWaiting, onLimitation }) {
    this.showDialog = showDialog;
    this.isOwner = isOwner;
    this.send = send;
    this.mayApprove = mayApprove;
    this.onWaiting = onWaiting;
    this.onLimitation = onLimitation;
  }

  #wait(value) {
    if (this.#waiting === value) return;
    this.#waiting = value;
    this.onWaiting(value);
  }

  #reply(id, reply, limitation) {
    if (this.#closed || !this.isOwner()) return;
    this.send({ type: 'extension_ui_response', id, ...reply });
    if (limitation) this.onLimitation(limitation);
  }

  handle(frame) {
    if (this.#closed) return;
    if (!this.isOwner()) { this.close(); return; }
    const { id, method } = frame;
    if (PRESENTATION.has(method)) return; // No reply; never follow URLs or install extension content.
    if (!validId(id) || typeof method !== 'string' || !method || (method === 'cancel' && !validId(frame.targetId))) {
      throw new Error('OMP returned an invalid dialog request.');
    }
    if (this.#seen.has(id)) return;
    // Eviction would let a replayed approval become actionable again.
    if (this.#seen.size >= MAX_IDS) throw new Error('OMP exceeded the dialog request limit. Reconnect to continue.');
    this.#seen.add(id);
    if (method === 'cancel') {
      this.#pending.delete(frame.targetId);
      if (this.#active?.id === frame.targetId) this.#dismiss();
      return; // OMP has already settled the target. Do not reply to either ID.
    }
    const decision = projectDialog(frame);
    if (decision.reply) return this.#reply(id, decision.reply, decision.limitation);
    if (decision.approval && !this.mayApprove()) return this.#reply(id, DENY, NO_APPROVAL);
    if (!this.showDialog || this.#pending.size >= MAX_PENDING) return this.#reply(id, CANCEL, UNSUPPORTED);
    this.#pending.set(id, decision);
    if (!this.#active) void this.#drain();
  }

  async #drain() {
    // Even a dismissed native box must finish closing before we show the next.
    while (this.#pending.size && !this.#closed) {
      if (!this.isOwner()) { this.close(); return; }
      const [id, decision] = this.#pending.entries().next().value;
      const controller = new AbortController();
      this.#active = { id, controller };
      let reply = CANCEL, limitation;
      for (let offset = 0;;) {
        if (decision.approval && !this.mayApprove()) { reply = DENY; limitation = NO_APPROVAL; break; }
        const { options, replies } = decision.page(offset);
        let response;
        try {
          const box = this.showDialog({ ...options, signal: controller.signal });
          if (!controller.signal.aborted) this.#wait(true);
          ({ response } = await box);
        } catch { limitation = UNSUPPORTED; }
        finally { this.#wait(false); }
        if (controller.signal.aborted || !this.isOwner()) break;
        const answer = Number.isInteger(response) ? replies[response] : undefined;
        if (typeof answer === 'number') { offset = answer; continue; }
        if (decision.approval && !this.mayApprove()) { reply = DENY; limitation = NO_APPROVAL; }
        else reply = answer ?? CANCEL;
        break;
      }
      this.#active = undefined;
      if (this.#pending.delete(id)) this.#reply(id, reply, limitation);
    }
  }

  #dismiss() {
    this.#active?.controller.abort();
    this.#wait(false);
  }

  cancelAll() {
    // Invalidate everything first. Neither the pending native answer nor any
    // duplicate frames can turn an abort into an approval, even mid-shutdown.
    const pending = this.#pending;
    this.#pending = new Map();
    this.#dismiss();
    for (const id of pending.keys()) this.#reply(id, CANCEL);
  }

  close() {
    this.#closed = true;
    this.#pending.clear();
    this.#seen.clear();
    this.#dismiss(); // No wire writes on reload, disconnect, error or EOF.
  }
}

module.exports = { projectDialog, RpcDialogs };
