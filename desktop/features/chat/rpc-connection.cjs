const { spawn } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const { profileArgs } = require('../workspace/workspace.cjs');
const { RpcFrameDecoder, MAX_PHYSICAL, MAX_LOGICAL } = require('./rpc-frame.cjs');
const { RpcDialogs } = require('../tools/rpc-dialogs.cjs');
const { createToolFeed, validToolCall } = require('../tools/tool-feed.cjs');
const { projectAssistantBlock } = require('./assistant-content.cjs');
const { validatePngImages } = require('../attachments/image-input.cjs');
const { readChosenJournal, newSessionDirectory } = require('../sessions/catalog/omp-metadata.cjs');
const { expectedModel, historyPager } = require('../sessions/session-history.cjs');
const { PICKER_LIMIT, modelOf, sameModel, effortOf, pickerQuery, pickerCatalog, pickerLevels, optionChoice } = require('../models/chat-options.cjs');

const JOURNAL_CHANGED = 'The selected journal was removed, replaced, or no longer matches the OMP writer. Refresh sessions.';
const SNAPSHOT_CHANGED = 'The OMP session changed while loading its history. Retry after it settles.';
class SnapshotChanged extends Error {
  constructor() { super(SNAPSHOT_CHANGED); }
}

class CommandRejected extends Error {}

function modelLabel(model) { return model ? `${model.provider}/${model.id}` : null; }

function requireModel(expected, actual) {
  if (!sameModel(expected, actual)) {
    throw new Error(`Saved model could not be verified. Expected: ${modelLabel(expected) ?? 'unverifiable'}; actual: ${
      modelLabel(actual) ?? 'unavailable'}. Repair the session model in the CLI before sending.`);
  }
}

class RpcConnection {
  // Only the host can provide these options. selection may come from the document;
  // it NEVER supplies resume/new-session flags, an existing journal or a writer cwd.
  constructor(executable, selection, {
    env = process.env, launch = spawn, resume, newSession = false, version, showDialog, isOwner = () => true,
  } = {}) {
    this.executable = executable;
    this.selection = selection;
    this.env = env;
    this.launch = launch;
    if (resume && newSession) throw new Error('Choose either an existing session or a new chat.');
    this.resume = resume;
    this.newSession = newSession;
    this.version = resume?.version ?? version;
    this.target = resume;
    this.revision = 0;
    this.verifiedRevision = 0;
    this.settlements = 0;
    this.optionEpoch = 0;
    this.validated = false;
    this.checking = false;
    this.waiters = new Set();
    this.dialogWaiting = false;
    this.decoder = new RpcFrameDecoder();
    this.maxPhysical = MAX_PHYSICAL;
    this.buffer = '';
    this.closed = false;
    this.stopping = false;
    this.onClose = () => {};
    this.onTurn = () => {};
    this.nextRequest = 0;
    this.activeTurn = null;
    this.isOwner = isOwner;
    this.dialogs = new RpcDialogs({
      showDialog,
      isOwner: () => !this.closed && !this.stopping && !this.failure && this.isOwner(),
      mayApprove: () => this.mode === 'tools' && this.decoder.version === 2 && !this.activeTurn?.aborting &&
        !this.proposed && (!this.resume && !this.newSession || this.validated && !this.checking && this.revision === this.verifiedRevision),
      send: reply => this.child.stdin.write(JSON.stringify(reply) + '\n'),
      onWaiting: waiting => this.#setDialogWaiting(waiting),
      onLimitation: message => this.onTurn({ kind: 'limitation', message }),
    });
  }

  waitFor(matches, timeout = 12000) {
    if (this.failure) return Promise.reject(new Error(this.failure));
    if (this.closed) return Promise.reject(new Error('OMP connection closed.'));
    return new Promise((resolve, reject) => {
      const waiter = { matches, resolve, reject, remaining: timeout };
      this.waiters.add(waiter);
      if (!this.dialogWaiting) this.#armDeadline(waiter, performance.now());
    });
  }

  #armDeadline(waiter, now) {
    waiter.deadline = now + waiter.remaining;
    waiter.timer = setTimeout(() => {
      this.waiters.delete(waiter);
      waiter.reject(new Error('OMP did not respond in time.'));
    }, waiter.remaining);
  }

  // Human decision time is not RPC latency. Preserve the remaining budget
  // across native prompts, including a waiter registered while one is open.
  #setDialogWaiting(waiting) {
    if (this.dialogWaiting === waiting) return;
    this.dialogWaiting = waiting;
    const now = performance.now();
    for (const waiter of this.waiters) {
      if (waiting) {
        clearTimeout(waiter.timer);
        waiter.remaining = Math.max(0, waiter.deadline - now);
      } else this.#armDeadline(waiter, now);
    }
  }

  #assertOpen() {
    if (this.failure || this.closed || this.stopping || !this.isOwner()) throw new Error(this.failure || 'OMP connection closed.');
  }

  // Never expose a generic RPC to the document. Discard (possibly private) wire
  // errors; a paging cursor that went stale is the one recoverable read failure.
  async #command(type, params, message, id = `desktop-${type}-${++this.nextRequest}`, timeout) {
    this.#assertOpen();
    const response = this.waitFor(frame => frame.type === 'response' && frame.id === id && frame.command === type, timeout);
    this.child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n');
    let frame;
    try { frame = await response; }
    catch (error) {
      // A lost admission response is not proof of refusal. Never permit a
      // second prompt to race a turn that this child might already be running.
      if (type === 'prompt' && !this.failure && !this.stopping) {
        this.fail('OMP did not confirm prompt admission. Disconnecting without resubmitting.');
        void this.stop();
      }
      throw error;
    }
    this.#assertOpen();
    if (frame.success !== true) {
      if ((type === 'get_messages_page' && ['stale_cursor', 'session_busy'].includes(frame.code)) ||
          (type === 'get_entries' && params.since !== undefined && frame.code === 'unknown_since')) throw new SnapshotChanged();
      if (frame.success === false) {
        throw new CommandRejected(frame.error === `Unknown command: ${type}` ?
          `This OMP CLI does not support ${type}.` : message);
      }
      throw new Error(message);
    }
    return frame.data;
  }

  async #state(id) {
    const state = await this.#command('get_state', {}, 'OMP could not report its session state.', id);
    if (typeof state?.sessionId !== 'string' || !state.sessionId.trim()) throw new Error('OMP could not report its session state.');
    // Never retain dumpTools, system prompts, queued messages, or model/provider configuration.
    this.toolCount = Array.isArray(state.dumpTools) ? state.dumpTools.length : null;
    return { sessionId: state.sessionId, sessionFile: typeof state.sessionFile === 'string' ? state.sessionFile : null,
      model: modelOf(state.model), effort: effortOf(state.configuredThinkingLevel ?? state.thinkingLevel),
      effectiveEffort: effortOf(state.thinkingLevel), messageCount: state.messageCount, isSettled: state.isSettled };
  }

  async #settledState() {
    const settlements = this.settlements;
    const state = await this.#state();
    if (state.isSettled === true) return state;
    // The response and the settlement can land in a single stdout chunk.
    if (this.settlements === settlements) {
      try { await this.waitFor(frame => frame.type === 'session_settled'); }
      catch { this.#assertOpen(); throw new SnapshotChanged(); }
    }
    const final = await this.#state();
    if (final.isSettled === false) throw new SnapshotChanged();
    return final;
  }

  async #journal(state) {
    const target = this.target;
    const file = state.sessionFile;
    if (!file || !path.isAbsolute(file) || path.normalize(file) !== file ||
        (file === target.path) !== (state.sessionId === target.id) ||
        path.dirname(file) !== path.dirname(target.path)) throw new Error(JOURNAL_CHANGED);
    // A persistence move must stay in the same real bucket as the selected
    // journal. A matching dirname string alone does not survive a symlink swap.
    let directory, header;
    try {
      directory = await fs.open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stat = await directory.stat({ bigint: true });
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
      if (this.bucketIdentity !== undefined && this.bucketIdentity !== identity) throw new Error();
      this.bucketIdentity = identity;
      header = await readChosenJournal(path.join(`/proc/self/fd/${directory.fd}`, path.basename(file)), this.version);
    } catch { throw new Error(JOURNAL_CHANGED); }
    finally { if (directory) await directory.close(); }
    if (header.status !== 'ready' || header.id !== state.sessionId || header.cwd !== target.cwd) throw new Error(JOURNAL_CHANGED);
    if (file === target.path) {
      if ((target.identity !== undefined && header.identity !== target.identity) || this.proposed) throw new Error(JOURNAL_CHANGED);
    } else {
      // A fork has parentSession too. Only OMP's continuation marker proves the
      // move, and only a sibling of this journal can be the new writer.
      if (header.continuationOf !== target.id || header.parentSession !== target.id ||
          (this.proposed && (file !== this.proposed.path || header.id !== this.proposed.id ||
            header.identity !== this.proposed.identity))) throw new Error(JOURNAL_CHANGED);
    }
    return { path: file, id: header.id, cwd: header.cwd, identity: header.identity };
  }

  #installJournal(journal) {
    this.sessionFile = journal.path;
    if (journal.id === this.target.id) this.target = journal;
    else this.proposed = journal;
  }

  #identity() {
    return { sessionId: (this.proposed ?? this.target).id, model: modelLabel(this.model),
      ...(this.proposed && { continuation: { from: this.target.id, to: this.proposed.id } }) };
  }

  #ready(identity, effort) {
    this.sessionId = identity.sessionId;
    if (this.mode === 'tools') this.toolFeed = createToolFeed();
    return { status: 'ready', cwd: this.cwd, protocolVersion: this.decoder.version, mode: this.mode, ...identity,
      ...(this.mode !== 'startup' && typeof effort === 'string' && { effort }) };
  }

  async #snapshot(state) {
    // Stage everything locally. A stale page, lost leaf, notice, wrong model, or
    // closed child must never install a partial transcript from either session.
    for (let attempt = 0;; attempt++) {
      const revision = this.revision;
      try {
        if (state.isSettled === false) throw new SnapshotChanged();
        const journal = await this.#journal(state);
        const entries = await this.#command('get_entries', {}, 'OMP could not report its saved active branch.');
        let expected;
        try { expected = modelOf(expectedModel(entries)); }
        catch { /* Invalid or unprovable active branch; report expected/actual below. */ }
        requireModel(expected, state.model);
        if (this.model) requireModel(this.model, state.model);
        const leaf = entries.leafId;
        const pager = historyPager();
        let cursor, messageCount;
        do {
          const page = await this.#command('get_messages_page', cursor === undefined ? {} : { cursor },
            'OMP could not report the complete saved history. Retry.');
          cursor = pager.add(page);
          messageCount = page.totalMessages;
        } while (cursor !== undefined);
        // Opaque page cursors bind successive pages; this lightweight fence
        // also binds the very first page (even a sole page) to get_entries.
        const fence = await this.#command('get_entries', { since: leaf }, 'OMP could not confirm the saved active branch.');
        const final = await this.#state();
        if (fence?.leafId !== leaf || final.sessionId !== state.sessionId || final.sessionFile !== state.sessionFile ||
            (final.messageCount !== undefined && final.messageCount !== messageCount) || final.isSettled === false) {
          throw new SnapshotChanged();
        }
        requireModel(expected, final.model);
        if ((await this.#journal(final)).identity !== journal.identity) throw new Error(JOURNAL_CHANGED);
        this.#assertOpen();
        if (this.persistenceFailed) throw new Error('OMP reported a session persistence failure. Check the journal in the CLI.');
        if (revision !== this.revision) throw new SnapshotChanged();
        return { journal, model: expected, effort: final.effort, history: pager.finish(), revision };
      } catch (error) {
        if (!(error instanceof SnapshotChanged) || attempt !== 0) throw error;
        state = await this.#settledState();
      }
    }
  }

  #markDirty() {
    const wasClean = this.revision === this.verifiedRevision;
    this.revision++;
    if (this.validated && wasClean && !this.stopping) this.onTurn({ kind: 'identity-check' });
    this.#checkWhenIdle();
  }

  #identityFailure(message) {
    if (this.stopping || this.closed) return;
    this.terminalReason = message;
    this.fail(message);
    this.onTurn({ kind: 'identity-error', message });
    void this.stop();
  }

  #checkWhenIdle() {
    if (!this.validated || this.activeTurn || this.checking || this.stopping || this.failure ||
        this.verifiedRevision === this.revision) return;
    this.checking = true;
    void (async () => {
      try {
        // Notices can arrive during the command itself. Never reopen Send on
        // the strength of a state sampled before the most recent notice.
        for (;;) {
          const revision = this.revision;
          const state = await this.#settledState();
          const journal = await this.#journal(state);
          requireModel(this.model, state.model);
          this.#assertOpen();
          if (this.persistenceFailed) throw new Error('OMP reported a session persistence failure. Check the journal in the CLI.');
          if (revision !== this.revision) continue;
          this.#installJournal(journal);
          this.verifiedRevision = revision;
          this.checking = false;
          this.onTurn({ kind: 'identity', ...this.#identity() });
          return;
        }
      } catch (error) { this.#identityFailure(error.message); }
      finally { this.checking = false; }
    })();
  }

  #finishTurn(invoked) {
    this.#interruptTools();
    this.activeTurn = null;
    if (this.target && invoked && !this.firstWriteChecked) {
      this.firstWriteChecked = true;
      this.#markDirty();
    } else this.#checkWhenIdle();
  }

  async acceptContinuation() {
    this.#assertOpen();
    if (!this.proposed || this.activeTurn || this.checking || !this.validated || this.verifiedRevision !== this.revision) {
      throw new Error('There is no verified continuation ready to accept.');
    }
    this.checking = true;
    try {
      this.onTurn({ kind: 'identity-check' });
      const snapshot = await this.#snapshot(await this.#state());
      this.#assertOpen();
      if (snapshot.revision !== this.revision) throw new SnapshotChanged();
      this.target = snapshot.journal;
      this.proposed = null;
      this.verifiedRevision = snapshot.revision;
      this.checking = false;
      const identity = this.#identity();
      this.onTurn({ kind: 'identity', ...identity });
      return this.#ready({ ...identity, history: snapshot.history }, snapshot.effort);
    } catch (error) { this.#identityFailure(error.message); throw error; }
    finally { this.checking = false; }
  }

  fail(message) {
    this.failure ??= message;
    this.#interruptTools();
    if (this.activeTurn) {
      if (!this.stopping) this.onTurn({ kind: 'error', message });
      this.activeTurn = null;
    }
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.waiters.clear();
    this.dialogs.close();
  }

  frame(frame) {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      this.fail('OMP returned an invalid protocol frame.');
      void this.stop();
      return;
    }
    if (this.stopping || this.failure) return;
    if (frame.type === 'session_settled') this.settlements++;
    if (frame.type === 'notice' && frame.source === 'session-model-restore') {
      const expected = typeof frame.message === 'string' &&
        /^Could not restore model ([\w./:@+-]{1,256})$/.exec(frame.message)?.[1];
      this.terminalReason = `OMP could not restore the saved model. Expected: ${expected || 'unverifiable'}; actual: unavailable. Repair the session model in the CLI.`;
      this.fail(this.terminalReason);
      void this.stop();
      return;
    }
    if (frame.type === 'notice' && frame.source === 'session-persistence' && (this.resume || this.newSession)) {
      this.persistenceFailed ||= frame.level === 'error';
      this.#markDirty();
      return;
    }
    if (frame.type === 'rpc_frame_error') {
      this.fail('OMP could not deliver a complete RPC frame. The connection was closed.');
      void this.stop();
      return;
    }
    if (frame.type === 'extension_ui_request') {
      // Startup hooks and extensions can ask independently of any admitted
      // prompt. Only the owning native dialog can produce the wire response.
      this.dialogs.handle(frame);
      if (this.activeTurn?.aborting) this.dialogs.cancelAll();
      return;
    }
    if (frame.type === 'response' && frame.command === 'negotiate_protocol' &&
        this.negotiating && frame.id === 'desktop-protocol-1' && frame.success === true &&
        frame.data?.protocolVersion === 2) this.decoder.version = 2;
    for (const waiter of this.waiters) {
      if (!waiter.matches(frame)) continue;
      this.waiters.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      break;
    }
    this.turnFrame(frame);
  }

  #emitTools(cards, deferPlacement = false) {
    for (const card of cards) this.onTurn({ kind: 'tool', ...card, ...(deferPlacement && { deferPlacement }) });
  }

  #interruptTools() {
    if (this.toolFeed) this.#emitTools(this.toolFeed.interrupt());
  }

  turnFrame(frame) {
    const turn = this.activeTurn;
    if (!turn) return;
    const { messageId, message } = frame;
    const assistant = message?.role === 'assistant' && typeof messageId === 'string' &&
      messageId.length > 0 && messageId.length <= 1024 && !/\p{C}/u.test(messageId);
    // New cards first seen on this final can be inserted in their canonical
    // position. Cards already placed by streaming/execution keep their place.
    if (this.toolFeed && !turn.aborting) {
      this.#emitTools(this.toolFeed.accept(frame),
        assistant && frame.type === 'message_end' && Array.isArray(message.content));
    }
    if (assistant) {
      if (frame.type === 'message_update') {
        const event = frame.assistantMessageEvent;
        const contentIndex = event?.type === 'text_delta' && event.contentIndex === undefined ? 0 : event?.contentIndex;
        if (!Number.isSafeInteger(contentIndex) || contentIndex < 0) return;
        if (event.type === 'text_delta' && typeof event.delta === 'string' && event.delta) {
          (turn.visibleMessages ??= new Set()).add(messageId);
          this.onTurn({ kind: 'delta', messageId, contentIndex, text: event.delta });
        } else if (!turn.aborting && (event.type === 'thinking_start' || event.type === 'thinking_delta') &&
            event.block?.narration !== true && event.partial?.content?.[contentIndex]?.narration !== true) {
          const messages = turn.thinking ??= new Map();
          const indices = messages.get(messageId) ?? new Set();
          if (!indices.has(contentIndex)) {
            indices.add(contentIndex);
            messages.set(messageId, indices);
            (turn.visibleMessages ??= new Set()).add(messageId);
            this.onTurn({ kind: 'thinking', messageId, contentIndex, state: 'running' });
          }
        }
      } else if (frame.type === 'message_end' && Array.isArray(message.content)) {
        const blocks = [];
        const activeThinking = turn.thinking?.get(messageId);
        const stopped = turn.aborting || message.stopReason === 'aborted' || message.stopReason === 'error';
        for (const [contentIndex, block] of message.content.entries()) {
          const projected = projectAssistantBlock(block);
          if (projected?.role === 'thinking' && stopped && activeThinking?.has(contentIndex)) {
            blocks.push({ role: 'thinking', contentIndex, state: 'interrupted' });
          } else if (projected) blocks.push({ ...projected, contentIndex });
          else if (this.toolFeed && validToolCall(block)) blocks.push({ role: 'tool', contentIndex, toolCallId: block.id });
          if (projected) activeThinking?.delete(contentIndex);
        }
        if (stopped && activeThinking?.size) {
          for (const contentIndex of activeThinking) blocks.push({ role: 'thinking', contentIndex, state: 'interrupted' });
          blocks.sort((a, b) => a.contentIndex - b.contentIndex);
        }
        turn.thinking?.delete(messageId);
        const visible = turn.visibleMessages?.delete(messageId);
        if (blocks.length || visible) this.onTurn({ kind: 'message', messageId, blocks });
      }
    }
    if (frame.type === 'prompt_result' && frame.id === turn.id) {
      if (!['completed', 'aborted', 'error'].includes(frame.status)) {
        this.fail('OMP returned an invalid prompt outcome.');
        void this.stop();
        return;
      }
      if (frame.status !== 'completed') this.#interruptTools();
      if (frame.status === 'aborted') {
        turn.aborting = true;
        this.dialogs.cancelAll();
      }
      turn.status = frame.status;
      turn.errorHint = frame.status === 'error' ?
        frame.error?.code === 'cost_cap' ? 'OMP session cost cap reached.' :
          Number.isInteger(frame.error?.httpStatus) && frame.error.httpStatus >= 100 &&
          frame.error.httpStatus <= 599 ?
            `Model request failed (HTTP ${frame.error.httpStatus}). Check the selected model and provider endpoint.` :
            'OMP model request failed. Check the selected model and provider endpoint.' : null;
      if (frame.sessionSettled === true || frame.agentInvoked === false) this.#finishTurn(frame.agentInvoked !== false);
      this.onTurn({ kind: 'result', status: frame.status, settled: frame.sessionSettled === true,
        errorHint: turn.errorHint });
    }
    if (frame.type === 'session_settled' && turn.status) {
      this.#finishTurn(true);
      this.onTurn({ kind: 'settled', status: turn.status, errorHint: turn.errorHint });
    }
  }

  output(chunk) {
    this.buffer += chunk;
    if (Buffer.byteLength(this.buffer) > this.maxPhysical && !this.buffer.includes('\n')) {
      this.fail('OMP returned an oversized protocol frame.');
      void this.stop();
      return;
    }
    let line;
    while ((line = this.buffer.indexOf('\n')) !== -1) {
      const record = this.buffer.slice(0, line);
      this.buffer = this.buffer.slice(line + 1);
      if (Buffer.byteLength(record) + 1 > this.maxPhysical) {
        this.fail('OMP returned an oversized protocol frame.');
        void this.stop();
        return;
      }
      try {
        const frame = this.decoder.push(JSON.parse(record));
        if (frame) this.frame(frame);
      }
      catch {
        this.fail('OMP returned an invalid protocol frame.');
        void this.stop();
        return;
      }
    }
  }

  async #verifyFresh(state, directory) {
    // --session-dir instructs OMP itself to mint a fresh ID in this bucket,
    // even when autoResume is enabled. Never switch away from an unexpected
    // writer after opening it or silently use its conversation.
    if (!state.sessionFile || path.dirname(state.sessionFile) !== directory || state.messageCount !== 0) {
      throw new Error('OMP reported an unexpected session for this new chat. No prompt was sent.');
    }
    try {
      if (!(await fs.lstat(state.sessionFile)).isFile()) throw new Error(JOURNAL_CHANGED);
    } catch (error) {
      if (error.code === 'ENOENT') return undefined; // ordinary unwritten draft
      throw new Error(JOURNAL_CHANGED);
    }
    const header = await readChosenJournal(state.sessionFile, this.version);
    if (header.status !== 'ready' || header.id !== state.sessionId || header.cwd !== this.cwd) throw new Error(JOURNAL_CHANGED);
    return header.identity;
  }

  async start() {
    if (typeof this.executable !== 'string' || !path.isAbsolute(this.executable)) {
      throw new Error('Locate an installed OMP CLI first.');
    }
    const scope = this.resume ?? this.selection;
    if (typeof scope?.cwd !== 'string' || !path.isAbsolute(scope.cwd)) {
      throw new Error('Choose an existing project directory.');
    }
    const profile = profileArgs(scope.profile);
    const { mode = 'startup' } = this.selection;
    if (!['startup', 'text', 'tools'].includes(mode)) throw new Error('Choose a valid connection mode.');
    this.mode = mode;
    let cwd;
    try { cwd = await fs.realpath(scope.cwd); }
    catch { throw new Error('Choose an existing project directory.'); }
    try { if (!(await fs.stat(cwd)).isDirectory()) throw new Error(); }
    catch { throw new Error('Choose an existing project directory.'); }
    let sessionDir = this.resume?.sessionDir;
    if (this.resume) {
      if (typeof this.resume.identity !== 'string' || !this.resume.identity) throw new Error(JOURNAL_CHANGED);
      await this.#journal({ sessionId: this.resume.id, sessionFile: this.resume.path });
    } else if (this.newSession) {
      try {
        sessionDir = await newSessionDirectory({ cwd, profile: scope.profile, version: this.version, env: this.env });
      } catch { throw new Error('This OMP version or project scope cannot verify a new persistent chat.'); }
    }
    this.#assertOpen(); // stop() may invalidate ownership before the asynchronous preflight finishes.
    this.child = this.launch(this.executable, [...profile, '--mode', 'rpc-ui', ...(mode === 'text' ? ['--no-tools'] : []),
      ...(sessionDir ? ['--session-dir', sessionDir] : []), ...(this.resume ? ['--resume', this.resume.path] : [])], {
      cwd, env: this.env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.cwd = cwd;
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this.output(chunk));
    // stderr is separate from the protocol and never sent verbatim to the renderer.
    this.stderrSuffix = '';
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      this.missingModel ||= (this.stderrSuffix + chunk).includes('No default model selected');
      this.stderrSuffix = chunk.slice(-25);
    });
    this.child.stdin.on('error', () => this.fail('OMP closed its input before it became ready.'));
    this.child.on('error', () => this.fail('Could not start the installed OMP CLI.'));
    this.child.on('close', () => {
      this.closed = true;
      this.fail(this.missingModel ?
        'No default OMP model is selected in this profile. Configure one with the CLI, then retry.' :
        this.validated ? 'OMP connection closed.' : 'OMP connection closed before it became ready.');
      this.onClose(this.terminalReason || (this.stopping ? 'Disconnected from OMP.' : 'OMP connection closed unexpectedly.'));
    });
    try {
      const ready = await this.waitFor(frame => frame.type === 'ready');
      if (ready.protocolVersion !== 1) throw new Error('Unsupported OMP RPC protocol version.');
      if (this.stopping || this.closed) throw new Error(this.failure || 'OMP connection closed before it became ready.');
      if (Array.isArray(ready.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(2)) {
        if (!Number.isSafeInteger(ready.maxFrameBytes) || ready.maxFrameBytes > MAX_PHYSICAL ||
            ready.maxFrameBytes < 1024 || !Number.isSafeInteger(ready.maxReassembledFrameBytes) ||
            ready.maxReassembledFrameBytes > MAX_LOGICAL ||
            ready.maxReassembledFrameBytes < ready.maxFrameBytes) {
          throw new Error('OMP advertised unsupported RPC transport limits.');
        }
        this.maxPhysical = ready.maxFrameBytes;
        this.decoder.frameLimit = ready.maxFrameBytes;
        this.decoder.maxLogical = ready.maxReassembledFrameBytes;
        this.negotiating = true;
        await this.#command('negotiate_protocol', { protocolVersion: 2 }, 'OMP advertised RPC v2 but did not negotiate it.', 'desktop-protocol-1');
        this.negotiating = false;
        if (this.decoder.version !== 2) {
          throw new Error('OMP advertised RPC v2 but did not negotiate it.');
        }
      }
      if (mode === 'tools' && this.decoder.version !== 2) throw new Error('Chat with configured tools requires complete OMP RPC v2 framing.');
      if (this.resume && this.decoder.version !== 2) throw new Error('Resume requires OMP RPC v2 for complete saved history.');
      const startupRevision = this.revision;
      const state = await this.#state('desktop-state-1');
      if (this.resume) {
        const snapshot = await this.#snapshot(state);
        this.#assertOpen();
        if (snapshot.revision !== this.revision) throw new SnapshotChanged();
        this.#installJournal(snapshot.journal);
        this.model = snapshot.model;
        this.validated = true;
        this.verifiedRevision = snapshot.revision;
        return this.#ready({ ...this.#identity(), history: snapshot.history }, snapshot.effort);
      }
      if (this.newSession) {
        const identity = await this.#verifyFresh(state, sessionDir);
        this.#assertOpen();
        if (startupRevision !== this.revision) throw new Error('The OMP writer changed while opening a new chat. Retry.');
        if (this.persistenceFailed) throw new Error('OMP reported a session persistence failure. Check the journal in the CLI.');
        this.target = { id: state.sessionId, path: state.sessionFile, cwd, identity };
        requireModel(state.model, state.model);
        this.verifiedRevision = this.revision;
      }
      this.sessionFile = state.sessionFile;
      this.model = state.model;
      this.validated = true;
      return this.#ready({ sessionId: state.sessionId, model: modelLabel(this.model) }, state.effort);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  #optionGate(locked = false) {
    this.#assertOpen();
    if (!this.validated || this.mode === 'startup') throw new Error('Connect to a live chat to choose its model or effort.');
    if (this.activeTurn || this.dialogWaiting) throw new Error('Wait for this reply or OMP dialog to settle.');
    if (this.proposed || this.verifiedRevision !== this.revision || (this.checking && !locked)) {
      throw new Error('Wait for the OMP writer and its selection to be verified.');
    }
  }

  async #models(query) {
    return pickerCatalog(await this.#command('get_model_picker', { query, limit: PICKER_LIMIT },
      'The installed OMP CLI could not provide its session model picker.'));
  }

  async #levels() {
    return pickerLevels(await this.#command('get_available_thinking_levels', {},
      'The installed OMP CLI could not report supported thinking levels.'));
  }

  #blockOptions(message) {
    this.#identityFailure(message);
    throw new Error(message);
  }

  #checkOptionState(state, expected, pendingMove = false) {
    if (!sameModel(state.model, expected) || (!pendingMove &&
        (state.sessionId !== this.sessionId || state.sessionFile !== this.sessionFile))) {
      this.#blockOptions('The OMP writer or its model no longer matches this chat. Reconnect before sending.');
    }
    if (state.isSettled !== true) throw new Error('OMP could not confirm that this chat is idle. Retry after it settles.');
    if (state.effort === undefined || state.effectiveEffort === undefined) throw new Error('OMP reported an unrecognized effort.');
  }

  async getChatOptions(query = '') {
    this.#optionGate();
    const epoch = this.optionEpoch, revision = this.revision;
    const [catalog, levels] = await Promise.all([this.#models(pickerQuery(query)), this.#levels()]);
    const state = await this.#state();
    // Search requests may overlap each other. A turn, selection or persistence
    // notice invalidates a pending read without holding the composer hostage.
    this.#optionGate();
    if (epoch !== this.optionEpoch || revision !== this.revision) throw new Error('This chat changed. Reopen its model picker.');
    this.#checkOptionState(state, this.model);
    return { status: 'ready', current: state.model, effort: state.effort, levels, ...catalog };
  }

  async setChatOption(value) {
    this.#optionGate();
    const choice = optionChoice(value);
    const modelPick = Object.hasOwn(choice, 'id');
    // Reserve the same fence used by prompt, continuation, approvals and
    // writer switching before any await; #markDirty still records notices.
    this.checking = true;
    this.optionEpoch++;
    try {
      const [offers, oldLevels] = await Promise.all([this.#models(modelPick ? modelLabel(choice) : ''), this.#levels()]);
      if (modelPick ? !offers.models.some(model => sameModel(model, choice)) : !oldLevels.includes(choice.effort)) {
        throw new Error('That choice is not offered by this OMP session. Refresh its model picker.');
      }
      const before = await this.#state();
      this.#optionGate(true);
      this.#checkOptionState(before, this.model);

      let refused, state, levels;
      try {
        let ack;
        try {
          ack = modelPick ?
            await this.#command('set_model', { provider: choice.provider, modelId: choice.id }, 'OMP could not switch to that model.') :
            await this.#command('set_thinking_level', { level: choice.effort }, 'OMP could not select that effort.');
        } catch (error) {
          if (!(error instanceof CommandRejected)) throw error;
          refused = error;
        }
        // An error can follow a partial switch. Even an explicit rejection
        // is recoverable only if the writer still reports the old selection.
        levels = await this.#levels();
        state = await this.#state();
        const pendingMove = !!this.target && this.revision !== this.verifiedRevision;
        this.#checkOptionState(state, !refused && modelPick ? choice : before.model, pendingMove);
        const confirmed = refused ? state.effort === before.effort && state.effectiveEffort === before.effectiveEffort :
          modelPick ? sameModel(modelOf(ack), choice) : ack === undefined && levels.includes(choice.effort) &&
            state.effort === choice.effort && state.effectiveEffort === choice.effort;
        if (!confirmed) throw new Error('Unconfirmed selection.');
        // #checkWhenIdle must compare against the confirmed new model, not
        // the launch model, even if a persistence notice raced set_model.
        this.model = state.model;
      } catch {
        this.#assertOpen();
        this.#blockOptions('OMP did not confirm the model or effort change. Reconnect and verify this chat before sending.');
      }
      if (refused) throw refused;
      this.#optionGate(true);
      const catalog = modelPick ? await this.#models('') : offers;
      this.#optionGate(true);
      return { status: 'ready', current: state.model, effort: state.effort, levels, ...catalog };
    } finally {
      this.checking = false;
      this.#checkWhenIdle();
    }
  }

  async prompt(message, images) {
    if (this.mode === 'startup') throw new Error('Choose a chat mode before connecting to send a prompt.');
    if (!this.validated || this.closed || this.failure || this.stopping) throw new Error('Connect to OMP before sending a prompt.');
    if (this.proposed) throw new Error('Accept the verified continuation before sending another prompt.');
    if (this.checking || this.verifiedRevision !== this.revision) throw new Error('Wait for the OMP writer identity to be verified.');
    if (this.activeTurn) throw new Error('Wait for this reply to settle before sending another prompt.');
    const validatedImages = validatePngImages(images);
    if (typeof message !== 'string' || (!message.trim() && !validatedImages?.length) || message.length > 10000 ||
        /^[\/!$^@]/.test(message.trimStart()) || /(^|\s)@\S/.test(message)) {
      throw new Error('Enter plain text (no slash commands, shell shortcuts or file mentions; max 10000 characters).');
    }
    const id = `desktop-prompt-${++this.nextRequest}`;
    this.optionEpoch++;
    this.activeTurn = { id, status: null };
    try {
      const data = await this.#command('prompt', { message, ...(validatedImages?.length && { images: validatedImages }) },
        'OMP did not accept that prompt.', id, 30000);
      if (data?.agentInvoked === false) {
        if (this.activeTurn?.id === id) this.#finishTurn(false);
        throw new Error('OMP handled the input locally; no model turn started.');
      }
      if (this.activeTurn?.id === id && !this.activeTurn.status) this.onTurn({ kind: 'admitted' });
      return { status: 'admitted' };
    } catch (error) {
      if (this.activeTurn?.id === id) this.#finishTurn(false);
      throw error;
    }
  }

  async abortTurn() {
    if (this.closed || this.stopping) return { status: 'idle' };
    const turn = this.activeTurn;
    if (turn) turn.aborting = true;
    this.#interruptTools();
    this.dialogs.cancelAll();
    if (!turn) return { status: 'idle' };
    await this.#command('abort', {}, 'OMP could not abort this reply.');
    return { status: 'aborting' };
  }

  async stop() {
    if (this.stopping) return this.closePromise;
    this.stopping = true;
    this.dialogs.close();
    this.#interruptTools();
    if (!this.child || this.closed) return;
    this.closePromise = new Promise(resolve => {
      const graceful = setTimeout(() => this.child.kill(), 5000);
      const forced = setTimeout(() => this.child.kill('SIGKILL'), 7000);
      this.child.once('close', () => {
        clearTimeout(graceful);
        clearTimeout(forced);
        resolve();
      });
    });
    this.child.stdin.end();
    return this.closePromise;
  }
}

module.exports = { RpcConnection };
