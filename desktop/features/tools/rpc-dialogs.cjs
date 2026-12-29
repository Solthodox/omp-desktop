const CANCEL = Object.freeze({ cancelled: true });
const DENY = Object.freeze({ value: 'Deny' });
const PRESENTATION = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'open_url']);
const UNSUPPORTED = 'Desktop cannot safely present this OMP dialog. It was cancelled.';
const UNVERIFIED = 'Desktop could not verify a one-call OMP approval. The request was denied.';
const NO_APPROVAL = 'Tool approval requires a tool-enabled OMP connection with complete RPC v2 framing. The request was denied.';
const MAX_PENDING = 64;
const MAX_IDS = 65536;
const PAGE_SIZE = 4;
const MAX_ASK_INPUT = 10000;

// Never truncate the decision the user is being asked to authorize. Reject text
// with hidden direction changes, terminal escapes or other native display hazards.
const plain = (s, max) => typeof s === 'string' && s.length <= max && s.trim() !== '' &&
  !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}\p{Cs}]/u.test(s);
const validId = id => typeof id === 'string' && id.length > 0 && id.length <= 256;

function page(title, message, detail, buttons, replies) {
  return { options: { type: 'question', title, message, detail, buttons, defaultId: 0, cancelId: 0, noLink: true }, replies };
}

// Structured extension questions and HTML-backed ask-tool forms use separate OMP wire shapes.
function validateAskAnswers(questions, answers) {
  if (!Array.isArray(questions) || !Array.isArray(answers) || answers.length !== questions.length) {
    return null;
  }
  const normalized = [];
  for (let index = 0; index < questions.length; index++) {
    const question = questions[index];
    const answer = answers[index];
    if (!answer || typeof answer !== 'object' || Array.isArray(answer) || answer.id !== question.id) return null;
    if (!Array.isArray(answer.selectedOptions) || answer.selectedOptions.length > question.options.length ||
        new Set(answer.selectedOptions).size !== answer.selectedOptions.length ||
        !answer.selectedOptions.every(value => question.options.some(option => option.label === value))) return null;
    if (answer.customInput !== undefined && (typeof answer.customInput !== 'string' ||
        answer.customInput.length > MAX_ASK_INPUT)) return null;
    if (!question.multi && (answer.selectedOptions.length > 1 ||
        (answer.selectedOptions.length > 0 && Boolean(answer.customInput?.trim())))) return null;
    normalized.push({
      id: answer.id,
      selectedOptions: answer.selectedOptions,
      ...(typeof answer.customInput === 'string' && answer.customInput.length ? { customInput: answer.customInput } : {}),
    });
  }
  return normalized;
}

function projectAsk(questions) {
  if (!Array.isArray(questions) || !questions.length || questions.length > 32) return null;
  const projected = [];
  const ids = new Set();
  for (const question of questions) {
    if (!question || typeof question !== 'object' || Array.isArray(question) ||
        !validId(question.id) || ids.has(question.id) || !plain(question.question, 4096) ||
        question.header !== undefined && !plain(question.header, 512) ||
        !Array.isArray(question.options) || !question.options.length || question.options.length > 64) return null;
    ids.add(question.id);
    const options = question.options.map(option => {
      if (!option || typeof option !== 'object' || Array.isArray(option) || !plain(option.label, 512) ||
          option.description !== undefined && !plain(option.description, 2048) ||
          option.preview !== undefined && !plain(option.preview, 4096)) return null;
      return {
        label: option.label,
        ...(option.description !== undefined ? { description: option.description } : {}),
        ...(option.preview !== undefined ? { preview: option.preview } : {}),
      };
    });
    const labels = options.map(option => option?.label);
    if (!options.every(Boolean) || new Set(labels).size !== labels.length) return null;
    if (question.recommended !== undefined &&
        (!Number.isInteger(question.recommended) || question.recommended < 0 || question.recommended >= options.length)) return null;
    if (question.multi !== undefined && typeof question.multi !== 'boolean') return null;
    projected.push({
      id: question.id, question: question.question,
      ...(question.header !== undefined ? { header: question.header } : {}),
      options, multi: question.multi === true,
      ...(Number.isInteger(question.recommended) ? { recommended: question.recommended } : {}),
    });
  }
  return projected;
}

function projectDialog({ method, title, message, options, questions, html, secret, selectionMarker, markableCount, checkedIndices }) {
  const unsupported = { reply: CANCEL, limitation: UNSUPPORTED };
  if (secret !== undefined && secret !== false) return { reply: CANCEL, limitation: 'Desktop does not collect secret input. The OMP request was cancelled.' };
  if (method === 'ask') {
    const projected = projectAsk(questions);
    return projected ? { ask: projected } : unsupported;
  }
  if (method === 'form') return typeof html === 'string' && html.length > 0 && Buffer.byteLength(html) <= 512 * 1024 ?
    { form: html } : unsupported;
  if (['input', 'editor'].includes(method)) {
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

  constructor({ showDialog, showAsk, showForm, isOwner, send, mayApprove = () => false, onWaiting, onLimitation }) {
    this.showDialog = showDialog;
    this.showAsk = showAsk;
    this.showForm = showForm;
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
    const surface = decision.form ? this.showForm : decision.ask ? this.showAsk : this.showDialog;
    if (!surface || this.#pending.size >= MAX_PENDING)
      return this.#reply(id, CANCEL, UNSUPPORTED);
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
      if (decision.form) {
        try {
          this.#wait(true);
          const result = await this.showForm({ html: decision.form, signal: controller.signal });
          if (!controller.signal.aborted && this.isOwner() && result?.data) reply = { data: result.data };
        } catch { limitation = UNSUPPORTED; }
        finally { this.#wait(false); }
        this.#active = undefined;
        if (this.#pending.delete(id)) this.#reply(id, reply, limitation);
        continue;
      }
      if (decision.ask) {
        try {
          this.#wait(true);
          const result = await this.showAsk({ questions: decision.ask, signal: controller.signal });
          if (!controller.signal.aborted && this.isOwner()) {
            if (result?.cancelled === true) reply = CANCEL;
            else {
              const valid = validateAskAnswers(decision.ask, result?.answers);
              if (valid) reply = { answers: valid };
              else limitation = UNSUPPORTED;
            }
          }
        } catch { limitation = UNSUPPORTED; }
        finally { this.#wait(false); }
        this.#active = undefined;
        if (this.#pending.delete(id)) this.#reply(id, reply, limitation);
        continue;
      }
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
    const pending = this.#pending;
    this.#pending = new Map();
    this.#dismiss();
    for (const id of pending.keys()) this.#reply(id, CANCEL);
  }

  close() {
    this.#closed = true;
    this.#pending.clear();
    this.#seen.clear();
    this.#dismiss();
  }
}

module.exports = { projectAsk, projectDialog, RpcDialogs, validateAskAnswers };
