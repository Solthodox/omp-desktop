const { stopRpcProcess } = require('./rpc-process-stop.cjs');
const { createScreenHost } = require('../live-assistant/screen-host.cjs');
const { spawn } = require('node:child_process');
const { constants } = require('node:fs');
const fs = require('node:fs/promises');
const readline = require('node:readline');
const { isDeepStrictEqual } = require('node:util');
const path = require('node:path');
const { profileArgs } = require('../workspace/workspace.cjs');
const { supportsDailyChat, supportsNativeDesktopFeatures } = require('../installation/version-compat.cjs');
const { RpcFrameDecoder, MAX_PHYSICAL, MAX_LOGICAL } = require('./rpc-frame.cjs');
const { RpcDialogs } = require('../tools/rpc-dialogs.cjs');
const { createToolFeed, projectChildren } = require('../tools/tool-feed.cjs');
const { validatePngImages, savedPng, savedImage } = require('../attachments/image-input.cjs');
const { fileMentions, validateMentionFiles, validateSkillMentions, FILE_ERROR } = require('../files/file-mentions.cjs');
const { readChosenJournal, newSessionDirectory } = require('../sessions/catalog/omp-metadata.cjs');
const { expectedModel, historyPager } = require('../sessions/session-history.cjs');
const { advisorNotes } = require('./advisor-notes.cjs');
const { normalizeBtwRecord, formatBtwWithFiles } = require('./btw-state.cjs');
const { extractTodoPhasesFromToolEnd } = require('./todo-state.cjs');
const { nativeChatTitle, assistantCommandPage, projectSkillCommands, SKILLS_UNAVAILABLE, SKILL_PREFIX, skillInvocation, advisorOutput, extendedContextOutput, compactError } = require('./composer-commands.cjs');
const { authoredSkill, skillTurn } = require('../sessions/authored-skill.cjs');
const { isInspection, offeredInspection, projectRpcInspection } = require('./assistant-native-inspection.cjs');
const { readSessionBranch, inclusiveForkPrefix } = require('../sessions/session-branch.cjs');
const { canonicalFailedAssistant, validFailedEntryId } = require('../sessions/session-failure.cjs');
const { PICKER_LIMIT, pickerRead, modelOf, sameModel, effortOf, pickerQuery, pickerCatalog, pickerLevels, modelEfforts, optionChoice } = require('../models/chat-options.cjs');
const { NATIVE_CONTROLS } = require('./assistant-native-control.cjs');
const { projectUsageState, projectSessionStats, safeName, safeCounterName } = require('./session-info.cjs');
const { VOICE_COMMANDS, VOICE_FAILURE_TEXT, mapVoiceFailure } = require('./voice-errors.cjs');

const { SubagentRoster } = require('../subagents/roster.cjs');
const { openChildTranscript, readTranscriptPage, projectChildMessages, DIRECT_LIMIT } =
  require('../subagents/child-transcript.cjs');
const PRIVATE_CHANNEL = /^(?:thinking|reasoning|analysis|environment|system|developer)$/i;
const JOURNAL_CHANGED = 'The selected journal was removed, replaced, or no longer matches the OMP writer. Refresh sessions.';
const SNAPSHOT_CHANGED = 'The OMP session changed while loading its history. Retry after it settles.';
class SnapshotChanged extends Error {
  constructor() { super(SNAPSHOT_CHANGED); }
}

class CommandRejected extends Error {}
class MutationUncertain extends Error {
  constructor() { super('OMP did not confirm the requested input action. Disconnecting without resubmitting.'); this.uncertain = true; }
}

function modelLabel(model) { return model ? `${model.provider}/${model.id}` : null; }

function requireModel(expected, actual) {
  if (!sameModel(expected, actual)) {
    throw new Error(`Saved model could not be verified. Expected: ${modelLabel(expected) ?? 'unverifiable'}; actual: ${
      modelLabel(actual) ?? 'unavailable'}. Repair the session model in the CLI before sending.`);
  }
}

async function readJournalEntryStubs(file, expectedIdentity, sessionId, cwd) {
  let handle, input;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const identityOf = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    if (!before.isFile() || before.size <= 0n || identityOf(before) !== expectedIdentity) return null;
    input = handle.createReadStream({ start: 0, end: Number(before.size) - 1, autoClose: false, encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    const entries = [];
    let sawHeader = false, sawTitle = false, lastId = null;
    for await (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!sawHeader) {
        if (!sawTitle && record.type === 'title' && record.v === 1) { sawTitle = true; continue; }
        if (record.type !== 'session' || record.version !== 3 || record.id !== sessionId || record.cwd !== cwd) return null;
        sawHeader = true;
        continue;
      }
      if (!record || typeof record.id !== 'string' || !record.id) return null;
      const stub = { id: record.id, parentId: record.parentId ?? null, type: record.type };
      if (record.type === 'model_change') {
        if (record.role !== undefined) stub.role = record.role;
        if (record.model !== undefined) stub.model = record.model;
      } else if (record.type === 'custom_message') {
        if (record.customType !== undefined) stub.customType = record.customType;
        if (record.attribution !== undefined) stub.attribution = record.attribution;
      } else if (record.type === 'message' && record.message && typeof record.message === 'object') {
        const m = record.message;
        stub.message = {
          role: m.role,
          ...(m.provider !== undefined && { provider: m.provider }),
          ...(m.model !== undefined && { model: m.model }),
          ...(m.stopReason !== undefined && { stopReason: m.stopReason }),
          ...(m.synthetic !== undefined && { synthetic: m.synthetic }),
          ...(m.attribution !== undefined && { attribution: m.attribution }),
        };
      }
      entries.push(stub);
      lastId = record.id;
    }
    if (!sawHeader) return null;
    const after = await handle.stat({ bigint: true });
    if (!after.isFile() || after.size !== before.size || identityOf(after) !== expectedIdentity) return null;
    return { entries, lastId };
  } catch { return null; }
  finally {
    input?.destroy();
    await handle?.close().catch(() => {});
  }
}

async function journalMatchesWriter(file, expectedIdentity, sessionId, cwd, entries, leafId) {
  let handle, input;
  try {
    handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const before = await handle.stat({ bigint: true });
    const identityOf = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(MAX_LOGICAL) ||
        identityOf(before) !== expectedIdentity || !Array.isArray(entries)) return false;
    if (leafId !== null && (typeof leafId !== 'string' || !entries.some(entry => entry?.id === leafId))) return false;
    input = handle.createReadStream({ start: 0, end: Number(before.size) - 1, autoClose: false, encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    let index = -1, sawTitle = false;
    for await (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (index === -1) {
        // readChosenJournal already validated the optional v1 title slot.
        // It precedes the v3 header and isn't an entry in OMP's get_entries.
        if (!sawTitle && record.type === 'title' && record.v === 1) { sawTitle = true; continue; }
        if (record.type !== 'session' || record.version !== 3 || record.id !== sessionId || record.cwd !== cwd) return false;
      } else {
        const entry = entries[index];
        // In 19.4.7 the RPC codec returns errorId: 0 for an assistant
        // message whose journal JSON omits that optional scalar.
        if (record.type === 'message' && record.message?.role === 'assistant' &&
            !Object.hasOwn(record.message, 'errorId') && entry?.message?.errorId === 0)
          record.message.errorId = 0;
        if (!isDeepStrictEqual(record, entry)) return false;
      }
      index++;
    }
    if (index !== entries.length) return false;
    const after = await handle.stat({ bigint: true });
    const current = await fs.lstat(file, { bigint: true });
    return identityOf(after) === expectedIdentity && identityOf(current) === expectedIdentity && current.isFile() &&
      after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
  } catch { return false; }
  finally { input?.destroy(); await handle?.close(); }
}

class RpcConnection {
  // Only the host can provide these options. selection may come from the document;
  // it NEVER supplies resume/new-session flags, an existing journal or a writer cwd.
  constructor(executable, selection, {
    env = process.env, launch = spawn, resume, newSession = false, version, showDialog, showAsk, isOwner = () => true,
    settingsExtension, browserExtension, computerUse, codexDictationExtension, observerExtension, showForm, modelRecovery, onVoice = () => {},
  } = {}) {
    this.executable = executable;
    this.selection = selection;
    this.env = env;
    this.launch = launch;
    if (resume && newSession) throw new Error('Choose either an existing session or a new chat.');
    this.resume = resume;
    this.modelRecovery = modelRecovery;
    this.newSession = newSession;
    this.version = resume?.version ?? version;
    this.target = resume;
    this.settingsExtension = settingsExtension;
    this.observerExtension = observerExtension;
    this.codexDictationExtension = codexDictationExtension;
    this.browserExtension = browserExtension;
    this.computerUse = computerUse;
    this.computerUseEnabled = false;
    this.settingsRequests = new Map();
    this.settingsNextId = 0;
    this.settingsBuffer = '';
    this.settingsChannelFailed = false;
    this.revision = 0;
    this.verifiedRevision = 0;
    this.settlements = 0;
    this.optionEpoch = 0;
    this.echoIds = new Set();
    this.taskRewritePending = false;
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
    this.onVoice = typeof onVoice === 'function' ? onVoice : () => {};
    this._voiceState = {
      epoch: 0,
      live: {
        stage: 'idle', phase: null, muted: false, epoch: 0, commandId: null,
        startPending: false, stopPending: false, stopRequested: false, terminalSeen: false, terminalError: '',
        stopPromise: null, drainTimer: null, drainMessage: '',
      },
      dictation: {
        stage: 'idle', captureId: null, transcript: '', startPending: false, stopPending: false,
        terminalSeen: false, terminalError: '', terminalText: '', stopRequested: false,
        stopPromise: null, drainTimer: null, recordTimer: null,
      },
    };
    this._pendingLiveDelegation = null;
    this._seenLiveDelegations = new Set();
    this.nextRequest = 0;
    this.subagents = new SubagentRoster();
    this.subagentCursors = new Map();
    this.subagentHistory = new Map();
    this.isOwner = isOwner;
    this.dialogs = new RpcDialogs({
      showForm,
      showDialog,
      showAsk,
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
    let waiter;
    const promise = new Promise((resolve, reject) => {
      waiter = { matches, resolve, reject, remaining: timeout };
      this.waiters.add(waiter);
      if (!this.dialogWaiting) this.#armDeadline(waiter, performance.now());
    });
    promise.cancel = () => { this.waiters.delete(waiter); clearTimeout(waiter.timer); };
    return promise;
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
    this.onTurn({ kind: 'dialog-waiting', waiting });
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
    const mutating = ['prompt', 'abort', 'abort_and_restore_queue', 'abort_and_prompt', 'branch', 'fork', 'compact'].includes(type);
    const voiceCommand = VOICE_COMMANDS.has(type);
    const response = this.waitFor(frame => frame.type === 'response' && frame.id === id && frame.command === type, timeout);
    try { this.child.stdin.write(JSON.stringify({ id, type, ...params }) + '\n'); }
    catch { response.cancel(); throw new CommandRejected(message); }
    let frame;
    try { frame = await response; }
    catch (error) {
      if (mutating) throw this.#uncertainInput();
      if (voiceCommand) throw new CommandRejected(mapVoiceFailure(type, error?.message || '', error?.code));
      throw error;
    }
    this.#assertOpen();
    if (frame.success !== true) {
      if (frame.success === false) {
        if (voiceCommand) throw new CommandRejected(mapVoiceFailure(type, frame.error, frame.code));
        if ((type === 'get_messages_page' && ['stale_cursor', 'session_busy'].includes(frame.code)) ||
            (type === 'get_entries' && (frame.code === 'session_busy' || (params.since !== undefined && frame.code === 'unknown_since')))) throw new SnapshotChanged();
        if (type === 'compact') throw new CommandRejected(compactError(frame.error));
        throw new CommandRejected(frame.error === `Unknown command: ${type}` ?
          `This OMP CLI does not support ${type}.` : message);
      }
      if (mutating) throw this.#uncertainInput();
      throw new Error(message);
    }
    return frame.data;
  }

  #uncertainInput() {
    const error = new MutationUncertain();
    if (!this.failure && !this.stopping) {
      this.fail(error.message);
      void this.stop();
    }
    return error;
  }
  async #state(id, includeUsage = false) {
    const state = await this.#command('get_state', {}, 'OMP could not report its session state.', id, includeUsage ? 4000 : undefined);
    if (typeof state?.sessionId !== 'string' || !state.sessionId.trim()) throw new Error('OMP could not report its session state.');
    // Never retain dumpTools, system prompts, queued messages, or model/provider configuration.
    if (!includeUsage) this.toolCount = Array.isArray(state.dumpTools) ? state.dumpTools.length : null;
    const queued = state.queuedMessages;
    const queuesKnown = queued && Array.isArray(queued.steering) && Array.isArray(queued.followUp) &&
      (typeof queued.liveSteered === 'boolean' || Number.isSafeInteger(queued.liveSteered) && queued.liveSteered >= 0);
    return { sessionId: state.sessionId, sessionFile: typeof state.sessionFile === 'string' ? state.sessionFile : null,
      model: modelOf(state.model), effort: effortOf(state.configuredThinkingLevel ?? state.thinkingLevel),
      modelLevels: modelEfforts(state.model),
      effectiveEffort: effortOf(state.thinkingLevel), messageCount: state.messageCount, isSettled: state.isSettled,
      queuedMessageCount: Number.isSafeInteger(state.queuedMessageCount) ? state.queuedMessageCount : undefined,
      hasPendingAsyncWork: typeof state.hasPendingAsyncWork === 'boolean' ? state.hasPendingAsyncWork : undefined,
      queuesEmpty: state.queuedMessageCount === 0 && queuesKnown &&
        queued.steering.length === 0 && queued.followUp.length === 0 &&
        (queued.liveSteered === false || queued.liveSteered === 0),
      ...(includeUsage && { usage: projectUsageState(state) }) };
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

  async #journal(state, intentionalFork = false) {
    const target = this.target;
    const file = state.sessionFile;
    if (!file || !path.isAbsolute(file) || path.normalize(file) !== file ||
        (file === target.path) !== (state.sessionId === target.id) ||
        path.dirname(file) !== path.dirname(target.path)) throw new Error(JOURNAL_CHANGED);
    let directory, header;
    try {
      directory = await fs.open(path.dirname(file), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const stat = await directory.stat({ bigint: true });
      const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
      if (this.bucketIdentity !== undefined && this.bucketIdentity !== identity) throw new Error();
      this.bucketIdentity = identity;
      const pinnedFile = path.join(`/proc/self/fd/${directory.fd}`, path.basename(file));
      header = await readChosenJournal(pinnedFile, this.version);
      if (header.status !== 'ready' || header.id !== state.sessionId || header.cwd !== target.cwd)
        throw new Error(JOURNAL_CHANGED);
      if (file === target.path) {
        if (this.proposed) throw new Error(JOURNAL_CHANGED);
        // A root task completion only authorizes a verification attempt. Rebind
        // only while this OMP process holds the lease and its append-history
        // exactly matches the descriptor-pinned journal.
        if (target.identity !== undefined && header.identity !== target.identity) {
          if (!this.taskRewritePending) throw new Error(JOURNAL_CHANGED);
          const [entries, lease] = await Promise.all([
            this.#command('get_entries', {}, 'OMP could not verify its task journal rewrite.'),
            this.#command('get_session_lease', { sessionIds: [target.id] }, 'OMP could not verify its task journal lease.'),
          ]);
          if (!Array.isArray(lease?.held) || !lease.held.includes(target.id) ||
              !Array.isArray(lease?.unknown) || lease.unknown.includes(target.id) ||
              !await journalMatchesWriter(pinnedFile, header.identity, target.id, target.cwd,
                entries?.entries, entries?.leafId)) throw new Error(JOURNAL_CHANGED);
        }
      } else if (intentionalFork) {
        if (header.continuationOf || header.parentSession !== target.path || this.proposed)
          throw new Error(JOURNAL_CHANGED);
      } else if (header.continuationOf !== target.id || header.parentSession !== target.id ||
          (this.proposed && (file !== this.proposed.path || header.id !== this.proposed.id ||
            header.identity !== this.proposed.identity))) throw new Error(JOURNAL_CHANGED);
      return { path: file, id: header.id, cwd: header.cwd, identity: header.identity };
    } catch (error) {
      if (error.message === JOURNAL_CHANGED) throw error;
      throw new Error(JOURNAL_CHANGED);
    } finally { if (directory) await directory.close(); }
  }

  #installJournal(journal) {
    this.sessionFile = journal.path;
    if (journal.id !== this.target.id) { this.proposed = journal; return; }
    const materialized = !this.target.identity && Boolean(journal.identity);
    this.target = journal;
    if (this.taskRewritePending) this.taskRewritePending = false;
    if (!materialized || !this.subagents.list().length) return;
    const children = this.subagents.list().map(row => {
      const source = this.subagents.resolve(row.token);
      return { ...source, capabilities: this.#childCapabilities(source) };
    });
    this.subagents.ingestSnapshot(children);
    this.onTurn({ kind: 'subagents', children: this.subagents.list() });
  }

  #identity() {
    return { sessionId: (this.proposed ?? this.target).id, model: modelLabel(this.model),
      ...(this.proposed && { continuation: { from: this.target.id, to: this.proposed.id } }) };
  }

  #ready(identity, effort) {
    this.sessionId = identity.sessionId;
    if (this.mode === 'tools') this.toolFeed = createToolFeed();
    return { status: 'ready', cwd: this.cwd, protocolVersion: this.decoder.version, mode: this.mode,
      dailyWire: this.dailyWire, ...identity,
      ...(this.mode !== 'startup' && typeof effort === 'string' && { effort }) };
  }

  async #readEntriesForSnapshot(journal, state) {
    try {
      return await this.#command('get_entries', {}, 'OMP could not report its saved active branch.');
    } catch (error) {
      if (!(error instanceof CommandRejected) || !journal?.path || !journal?.identity) throw error;
      const disk = await readJournalEntryStubs(journal.path, journal.identity, journal.id, journal.cwd);
      if (!disk?.lastId) throw error;
      const probe = await this.#command('get_entries', { since: disk.lastId }, 'OMP could not report its saved active branch.');
      if (!probe || (probe.leafId !== null && typeof probe.leafId !== 'string')) throw error;
      const seen = new Set(disk.entries.map(e => e.id));
      if (Array.isArray(probe.entries)) {
        for (const extra of probe.entries) {
          if (extra && typeof extra.id === 'string' && !seen.has(extra.id)) {
            seen.add(extra.id);
            disk.entries.push(extra);
          }
        }
      }
      return { entries: disk.entries, leafId: probe.leafId };
    }
  }

  async #snapshot(state) {
    // Stage everything locally. A stale page, lost leaf, notice, wrong model, or
    // closed child must never install a partial transcript from either session.
    for (let attempt = 0;; attempt++) {
      const revision = this.revision;
      try {
        if (state.isSettled === false) throw new SnapshotChanged();
        const journal = await this.#journal(state);
        const entries = await this.#readEntriesForSnapshot(journal, state);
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
        return { journal, model: expected, effort: final.effort, history: pager.finish(), revision,
          failedEntryId: this.dailyWire && this.proposed ? canonicalFailedAssistant(entries) : undefined };
      } catch (error) {
        if (!(error instanceof SnapshotChanged) || attempt !== 0) throw error;
        state = await this.#settledState();
      }
    }
  }

  #markDirty() {
    const wasClean = this.revision === this.verifiedRevision;
    this.revision++;
    if (this.branchTransition) return;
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
          if (this.proposed) this.#setRetryEligible(false);
          this.verifiedRevision = revision;
          this.checking = false;
          this.onTurn({ kind: 'identity', ...this.#identity() });
          this.#queueReady();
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
    } else if (this.taskRewritePending) this.#markDirty();
    else this.#checkWhenIdle();
  }

  #queueReady() {
    if (!this.activeTurn && this.hasVerifiedProject()) {
      this.onTurn({ kind: 'queue-ready' });
      if (this.retryEligible) void this.#publishRetryOffer();
    }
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
      this.echoIds.clear();
      this.#setRetryEligible(false);
      this.target = snapshot.journal;
      this.proposed = null;
      this.verifiedRevision = snapshot.revision;
      this.checking = false;
      const identity = this.#identity();
      this.onTurn({ kind: 'identity', ...identity });
      this.#queueReady();
      const { failedEntryId } = snapshot;
      const retryAvailable = failedEntryId && await this.#hasRetryBuiltin().catch(() => false);
      return this.#ready({ ...identity, history: snapshot.history, ...(retryAvailable && { failedEntryId }) }, snapshot.effort);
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
    this.#clearVoiceTimers();
  }

  #clearVoiceTimers() {
    for (const kind of [this._voiceState.live, this._voiceState.dictation]) {
      if (kind.drainTimer) { clearTimeout(kind.drainTimer); kind.drainTimer = null; }
      if (kind.recordTimer) { clearTimeout(kind.recordTimer); kind.recordTimer = null; }
    }
  }

  #voiceEmit(frame) {
    try { this.onVoice(frame); } catch { /* call window delivery is best-effort */ }
  }

  #voiceArmDrain(kind, message) {
    const state = this._voiceState[kind];
    clearTimeout(state.drainTimer);
    state.drainMessage = message;
    state.drainTimer = setTimeout(() => {
      state.drainTimer = null;
      if (state.stage === 'idle' || this.closed) return;
      this.fail(message);
      void this.stop();
    }, 10_000);
    state.drainTimer.unref?.();
  }

  #voiceClearDrain(kind) {
    const state = this._voiceState[kind];
    if (state.drainTimer) { clearTimeout(state.drainTimer); state.drainTimer = null; }
    state.drainMessage = '';
  }

  #voiceTryIdle(kind) {
    const state = this._voiceState[kind];
    if (state.stage === 'idle') return;
    if (!state.terminalSeen || state.startPending || state.stopPending) return;
    if (state.drainTimer) { clearTimeout(state.drainTimer); state.drainTimer = null; }
    if (state.recordTimer) { clearTimeout(state.recordTimer); state.recordTimer = null; }
    state.stage = 'idle';
    if (kind === 'live') {
      state.phase = null;
      state.muted = false;
      state.terminalError = '';
      state.terminalSeen = false;
      state.commandId = null;
      state.epoch = 0;
      state.stopRequested = false;
      state.stopPromise = null;
      this._pendingLiveDelegation = null;
    } else {
      state.captureId = null;
      state.transcript = '';
      state.terminalError = '';
      state.terminalText = '';
      state.terminalSeen = false;
      state.stopRequested = false;
      state.startPending = false;
      state.stopPending = false;
    }
  }

  #voiceFrame(frame) {
    const live = this._voiceState.live, dictation = this._voiceState.dictation;
    if (frame.type === 'live_phase') {
      if (live.stage === 'idle' || live.terminalSeen === true) return true;
      if (!['connecting', 'listening', 'working', 'speaking', 'muted', 'error'].includes(frame.phase)) return true;
      live.phase = frame.phase;
      this.#voiceEmit({ type: 'live_phase', phase: frame.phase });
      return true;
    }
    if (frame.type === 'live_levels') {
      if (live.stage === 'idle' || live.terminalSeen) return true;
      if (!Number.isFinite(frame.input) || !Number.isFinite(frame.output)) return true;
      const input = Math.min(1, Math.max(0, frame.input));
      const output = Math.min(1, Math.max(0, frame.output));
      this.#voiceEmit({ type: 'live_levels', input, output });
      return true;
    }
    if (frame.type === 'live_transcript') {
      if (live.stage === 'idle') return true;
      if (!['user', 'assistant'].includes(frame.role) ||
          !Number.isSafeInteger(frame.turn) || frame.turn < 0 || frame.turn > 1_000_000_000 ||
          typeof frame.text !== 'string' || typeof frame.final !== 'boolean') return true;
      this.#voiceEmit({ type: 'live_transcript', role: frame.role, turn: frame.turn,
        text: frame.text.slice(0, 8192), final: frame.final });
      return true;
    }
    if (frame.type === 'live_end') {
      if (live.terminalSeen) return true;
      live.terminalSeen = true;
      const mapped = typeof frame.error === 'string' && frame.error.trim()
        ? mapVoiceFailure('live_start', frame.error, frame.code) : '';
      live.terminalError = mapped;
      this.#voiceEmit({ type: 'live_end', ...(mapped && { error: mapped }) });
      this.#voiceTryIdle('live');
      return true;
    }
    if (frame.type === 'dictation_state') {
      if (dictation.stage === 'idle' || dictation.terminalSeen) return true;
      if (frame.captureId !== dictation.captureId || !['starting', 'recording', 'transcribing'].includes(frame.state)) return true;
      if (frame.state === 'recording' && !dictation.startPending && !dictation.stopPending) dictation.stage = 'active';
      this.#voiceEmit({ type: 'dictation_state', captureId: frame.captureId, state: frame.state });
      return true;
    }
    if (frame.type === 'dictation_transcript') {
      if (dictation.stage === 'idle' || dictation.terminalSeen) return true;
      if (frame.captureId !== dictation.captureId || typeof frame.text !== 'string') return true;
      const text = frame.text.slice(0, 8192);
      dictation.transcript = text;
      this.#voiceEmit({ type: 'dictation_transcript', captureId: frame.captureId, text });
      return true;
    }
    if (frame.type === 'dictation_end') {
      if (dictation.terminalSeen) return true;
      if (dictation.stage === 'idle' || frame.captureId !== dictation.captureId || typeof frame.text !== 'string') return true;
      dictation.terminalSeen = true;
      const text = frame.text.slice(0, 8192);
      dictation.terminalText = text;
      const mapped = typeof frame.error === 'string' && frame.error.trim()
        ? mapVoiceFailure('dictation_start', frame.error, frame.code) : '';
      dictation.terminalError = mapped;
      if (dictation.recordTimer) { clearTimeout(dictation.recordTimer); dictation.recordTimer = null; }
      this.#voiceEmit({ type: 'dictation_end', captureId: frame.captureId, text, ...(mapped && { error: mapped }) });
      this.#voiceTryIdle('dictation');
      return true;
    }
    return false;
  }

  frame(frame) {
    if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
      this.fail('OMP returned an invalid protocol frame.');
      void this.stop();
      return;
    }
    if (frame.type === 'command_output' && this.extendedContextReply) {
      this.extendedContextReply(frame.text);
      return;
    }
    if (frame.type === 'command_output' && this.composerAdvisorOutput) {
      this.composerAdvisorOutput(frame.text);
      return;
    }
    if (this.stopping || this.failure) return;
    if (this.#voiceFrame(frame)) return;
    if (frame.type.startsWith('subagent_')) {
      const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : frame;
      const enriched = { ...frame, payload: { ...payload,
        ...(typeof payload.sessionFile === 'string' && { capabilities: this.#childCapabilities(payload) }),
      } };
      this.subagents.ingestEvent(enriched);
      const childStatus = String(payload.status ?? payload.state ?? payload.progress?.status ?? '').toLowerCase();
      if (['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(childStatus) ||
          /(?:end|complete|fail|cancel|stop)/.test(frame.type)) {
        this.taskRewritePending = true;
        if (!this.activeTurn) this.#markDirty();
      }
      this.onTurn({ kind: 'subagents', children: this.subagents.list() });
      return;
    }
    if (frame.type === 'btw_delta' && typeof frame.recordId === 'string' && typeof frame.delta === 'string') {
      this.onTurn({ kind: 'btw-delta', recordId: frame.recordId, delta: frame.delta });
      return;
    }
    if (frame.type === 'btw_record' && frame.record) {
      const record = normalizeBtwRecord(frame.record, frame.inject);
      if (record) {
        const latest = record.followUps.at(-1) || record;
        if (latest.status === 'running') this.btwRunningId = record.id;
        else if (this.btwRunningId === record.id) this.btwRunningId = undefined;
        this.onTurn({ kind: 'btw-record', record });
      }
      return;
    }
    if (frame.type === 'notice' && frame.source === 'btw-history' && typeof frame.message === 'string') {
      this.onTurn({ kind: 'btw-notice', message: frame.message.slice(0, 400) });
      return;
    }
    if (frame.type === 'message_end' && frame.message?.role === 'custom' &&
        !PRIVATE_CHANNEL.test(frame.channel || frame.message.channel || '')) {
      const message = frame.message;
      const notes = advisorNotes(message);
      if (notes) this.onTurn({ kind: 'advisor', notes });
      if (message.customType === 'async-result' && message.display === true && message.attribution === 'agent') {
        const children = projectChildren(message);
        if (children?.length) this.onTurn({ kind: 'child-outcomes', children });
      }
    }
    if (this.dailyWire && (frame.type === 'auto_compaction_end' || frame.type === 'manual_compaction_end' ||
        frame.type === 'message_end' && frame.message?.role === 'assistant')) this.onTurn({ kind: 'usage-refresh' });
    if (frame.type === 'session_settled') this.settlements++;
    if (frame.type === 'notice' && frame.source === 'session-model-restore') {
      const expected = typeof frame.message === 'string' &&
        /^Could not restore model ([\w./:@+-]{1,256})$/.exec(frame.message)?.[1];
      this.unavailableSavedModel = expected || null;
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
    // Subagent lifecycle is routed above as subagent_*; tool execution frames
    // on this writer's RPC stream belong to its root agent.
    if (frame.type === 'tool_execution_end' && frame.toolName === 'todo') {
      const phases = extractTodoPhasesFromToolEnd(frame);
      if (phases) this.onTurn({ kind: 'todo', phases });
    }
    if (frame.type === 'tool_execution_end' && frame.toolName === 'task' &&
        Array.isArray(frame.result?.details?.results) &&
        (frame.result.details.results.length > 0 || frame.result.details.async === true)) {
      this.taskRewritePending = true;
      if (!this.activeTurn) this.#markDirty();
      this.subagents.attachParentResults(frame.toolCallId, frame.result.details.results);
      this.onTurn({ kind: 'subagents', children: this.subagents.list() });
    }
    this.turnFrame(frame);
  }

  #emitTools(cards) {
    for (const card of cards) this.onTurn({ kind: 'tool', ...card });
  }
  #setTurnPhase(turn, phase, notify = true) {
    if (turn.phase === phase) return;
    turn.phase = phase;
    if (notify) this.onTurn({ kind: 'phase', phase });
  }

  #interruptTools() {
    if (this.toolFeed) this.#emitTools(this.toolFeed.interrupt());
  }

  #liveDelegationFrame(frame) {
    if (frame.type !== 'message_start' && frame.type !== 'message_end') return;
    const message = frame.message;
    if (!message || message.role !== 'custom' || message.customType !== 'live-delegation' ||
        message.attribution !== 'agent' || message.display !== true || typeof message.content !== 'string') return;
    const live = this._voiceState.live;
    if (live.stage === 'idle' || live.terminalSeen) return;
    const text = message.content.trim().slice(0, 8192);
    if (!text) return;
    const messageId = typeof frame.messageId === 'string' && frame.messageId.length <= 256 ? frame.messageId : null;
    const key = messageId || `live:${live.epoch}:${text}`;
    const first = !this._seenLiveDelegations.has(key);
    if (first) {
      this._seenLiveDelegations.add(key);
      while (this._seenLiveDelegations.size > 32)
        this._seenLiveDelegations.delete(this._seenLiveDelegations.values().next().value);
      this.onTurn({ kind: 'live-delegation', messageId: messageId || key, text });
    }
    if (!this.activeTurn) {
      if (!this._pendingLiveDelegation || this._pendingLiveDelegation.epoch !== live.epoch)
        this._pendingLiveDelegation = { epoch: live.epoch };
    } else if (this.activeTurn.autonomous) {
      this.activeTurn.liveEpoch = live.epoch;
    }
  }

  turnFrame(frame) {
    this.#liveDelegationFrame(frame);
    let turn = this.activeTurn;
    if (!turn) {
      if (frame.type !== 'agent_start' || !this.validated || this.stopping || this.closed) return;
      const live = this._voiceState.live;
      const pendingDelegation = this._pendingLiveDelegation && live.stage !== 'idle' &&
        this._pendingLiveDelegation.epoch === live.epoch ? this._pendingLiveDelegation : null;
      turn = {
        tickets: new Map(),
        pendingAdmissions: 0,
        invoked: true,
        autonomous: true,
        aborting: false,
        phase: null,
        quiescent: false,
        streamedMessages: new Set(),
        lastResult: { status: 'completed', invoked: true },
        callId: undefined,
        liveEpoch: pendingDelegation?.epoch,
        callAbortPending: false,
      };
      if (pendingDelegation) this._pendingLiveDelegation = null;
      this.activeTurn = turn;
      this.onTurn({ kind: 'turn-active' });
    }
    if (frame.type === 'agent_start') this.#setTurnPhase(turn, 'working');
    if (frame.type === 'thinking_start' || frame.type === 'reasoning_start') {
      this.#setTurnPhase(turn, PRIVATE_CHANNEL.test(frame.channel || '') ? null : 'reasoning');
    }
    if (frame.type === 'thinking_end' || frame.type === 'reasoning_end')
      this.#setTurnPhase(turn, 'working');
    if (frame.type === 'tool_execution_start' || frame.type === 'tool_stream_update' ||
        frame.type === 'tool_execution_update' || frame.type === 'tool_execution_end')
      this.#setTurnPhase(turn, null);
    if (frame.type === 'message_start' && frame.message?.role === 'assistant' &&
        PRIVATE_CHANNEL.test(frame.channel || frame.message.channel || ''))
      this.#setTurnPhase(turn, null);
    if (frame.type === 'message_update' && frame.message?.role === 'assistant') {
      const update = frame.assistantMessageEvent;
      const channel = update?.channel || frame.channel || frame.message.channel || '';
      if (['thinking_start', 'reasoning_start'].includes(update?.type)) {
        this.#setTurnPhase(turn, PRIVATE_CHANNEL.test(channel) ? null : 'reasoning');
      } else if (['thinking_end', 'reasoning_end'].includes(update?.type))
        this.#setTurnPhase(turn, 'working');
      else if (update?.type === 'text_delta' && typeof update.delta === 'string' && update.delta &&
          typeof frame.messageId === 'string' && !PRIVATE_CHANNEL.test(channel)) {
        this.#setTurnPhase(turn, 'responding', false);
        (turn.streamedMessages ??= new Set()).add(frame.messageId);
        this.onTurn({ kind: 'delta', messageId: frame.messageId, text: update.delta });
      }
    }
    if (this.dailyWire && frame.type === 'message_end' && typeof frame.messageId === 'string' &&
        frame.messageId.length <= 256 && !this.echoIds.has(frame.messageId) &&
        !PRIVATE_CHANNEL.test(frame.channel || frame.message?.channel || '')) {
      const skill = authoredSkill(frame.message);
      if (skill?.text) {
        this.echoIds.add(frame.messageId);
        this.onTurn(skillTurn(skill, frame.messageId));
      }
    }
    if (this.dailyWire && frame.type === 'message_end' && typeof frame.messageId === 'string' &&
        frame.message?.role === 'user' && frame.message.synthetic !== true &&
        frame.message.attribution !== 'agent' && Array.isArray(frame.message.content)) {
      if (frame.messageId.length <= 256 && !this.echoIds.has(frame.messageId)) {
        this.echoIds.add(frame.messageId);
        const text = frame.message.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join('');
        const imageBlocks = frame.message.content.filter(block => block?.type === 'image');
        const images = imageBlocks.slice(0, 4).map(savedImage).filter(Boolean);
        this.onTurn({ kind: 'user', messageId: frame.messageId, text, images,
          ...(images.length < imageBlocks.length && { unavailableAttachments: imageBlocks.length - images.length }),
          steered: frame.message.steering === true });
      }
    }
    if (frame.type === 'message_end' && frame.message?.role === 'assistant' &&
        Array.isArray(frame.message.content)) {
      turn.assistantFailed = frame.message.stopReason === 'error' && frame.message.model !== '<synthetic>';
      const privateMessage = PRIVATE_CHANNEL.test(frame.channel || frame.message.channel || '');
      const text = privateMessage ? '' : frame.message.content
        .filter(part => part?.type === 'text' && typeof part.text === 'string' && !PRIVATE_CHANNEL.test(part.channel || ''))
        .map(part => part.text).join('');
      if (text.trim()) this.#setTurnPhase(turn, 'responding', false);
      else this.#setTurnPhase(turn, 'working');
      if (typeof frame.messageId === 'string') {
        const streamed = turn.streamedMessages?.delete(frame.messageId);
        const imageBlocks = frame.message.content.filter(block => block?.type === 'image');
        const images = imageBlocks.slice(0, 4).map(savedImage).filter(Boolean);
        const unavailableAttachments = imageBlocks.length - images.length;
        if (text || streamed || images.length || unavailableAttachments) this.onTurn({
          kind: 'message', messageId: frame.messageId, text, images,
          ...(unavailableAttachments > 0 && { unavailableAttachments }),
        });
      }
    }
    if (turn.replacing && frame.type === 'agent_start') {
      turn.replacing = turn.aborting = false;
    }
    if (this.toolFeed && !turn.aborting) this.#emitTools(this.toolFeed.accept(frame));
    if (this.dailyWire && frame.type === 'queue_update' && Array.isArray(frame.steering) &&
        frame.steering.length <= 64 && frame.steering.every(item => typeof item === 'string')) {
      turn.steeringCount = frame.steering.length;
      this.onTurn({ kind: 'steering-count', count: turn.steeringCount });
    }
    if (frame.type === 'session_settled' && frame.id === undefined) {
      turn.quiescent = true;
      if (turn.autonomous && turn.aborting) turn.lastResult = { status: 'aborted', invoked: true };
      this.#settleTickets();
      return;
    }
    if (turn.autonomous && !this.dailyWire && frame.type === 'agent_end') {
      turn.quiescent = true;
      if (turn.aborting) turn.lastResult = { status: 'aborted', invoked: true };
      this.#settleTickets();
      return;
    }
    if (frame.type !== 'prompt_result') return;
    const ticket = turn.tickets.get(frame.id);
    if (!ticket || ticket.result) return;
    if (!['completed', 'aborted', 'error'].includes(frame.status) ||
        (frame.sessionSettled !== undefined && typeof frame.sessionSettled !== 'boolean') ||
        (frame.agentInvoked !== undefined && typeof frame.agentInvoked !== 'boolean')) {
      this.fail('OMP returned an invalid prompt outcome.');
      void this.stop();
      return;
    }
    const errorCode = frame.error?.code === 'cost_cap' ? 'cost_cap' : undefined;
    const errorHint = frame.status === 'error' ?
      errorCode ? 'OMP session cost cap reached.' :
        Number.isInteger(frame.error?.httpStatus) && frame.error.httpStatus >= 100 && frame.error.httpStatus <= 599 ?
          `Model request failed (HTTP ${frame.error.httpStatus}). Check the selected model and provider endpoint.` :
          'OMP model request failed. Check the selected model and provider endpoint.' : null;
    if (ticket.interrupted && frame.status === 'aborted') {
      ticket.result = { status: 'aborted' };
      // A replacement ticket is already outstanding. The interrupted
      // reply's terminal result cannot settle or pause the replacement.
      return;
    }
    const result = { status: frame.status, invoked: frame.agentInvoked !== false, errorHint, errorCode, promptKind: ticket.kind };
    turn.latestMayRetry = result.status === 'error' && !errorCode && result.invoked && turn.assistantFailed;
    ticket.result = result;
    turn.lastResult = result;
    if (result.invoked) turn.invoked = true;
    if (frame.status !== 'completed') {
      turn.failed = result;
      this.#interruptTools();
    }
    if (frame.status === 'aborted') { turn.aborting = true; this.dialogs.cancelAll(); }
    turn.quiescent = frame.sessionSettled === true || !result.invoked && turn.tickets.size === 1;
    if (!this.#settleTickets(result)) this.onTurn({ kind: 'result', ...result, settled: false });
  }

  #settleTickets(result) {
    const turn = this.activeTurn;
    if (!turn || !turn.quiescent || turn.pendingAdmissions || !turn.lastResult) return false;
    for (const ticket of turn.tickets.values()) if (!ticket.result) return false;
    const outcome = turn.failed ?? turn.lastResult;
    this.#setRetryEligible(this.dailyWire && !turn.aborting && turn.latestMayRetry === true);
    this.#finishTurn(turn.invoked);
    if (turn.steeringCount) this.onTurn({ kind: 'steering-count', count: 0 });
    this.onTurn({ kind: result ? 'result' : 'settled', ...outcome, settled: true });
    this.#queueReady();
    return true;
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

  #settingsOutput(chunk) {
    this.settingsBuffer += chunk;
    if (Buffer.byteLength(this.settingsBuffer, 'utf8') > 1024 * 1024) {
      this.settingsChannelFailed = true;
      this.settingsBuffer = '';
      for (const pending of this.settingsRequests.values()) pending.resolve({ status: 'unavailable' });
      this.settingsRequests.clear();
      return;
    }
    let index;
    while ((index = this.settingsBuffer.indexOf('\n')) !== -1) {
      const line = this.settingsBuffer.slice(0, index);
      this.settingsBuffer = this.settingsBuffer.slice(index + 1);
      let reply;
      try { reply = JSON.parse(line); } catch { continue; }
      if (!reply || typeof reply.id !== 'string') continue;
      const pending = this.settingsRequests.get(reply.id);
      if (!pending) continue;
      this.settingsRequests.delete(reply.id);
      pending.resolve(reply.result && typeof reply.result === 'object' ?
        reply.result : { status: 'unavailable' });
    }
  }

  async settingsRequest(operation, payload) {
    if (!['listSettings', 'applySetting', 'roleChoices', 'setRole', 'eligibility', 'refreshModels'].includes(operation) ||
        !this.hasVerifiedProject() ||
        !payload || payload.operation !== operation || typeof payload.scope !== 'object' || typeof payload.payload !== 'object')
      return { status: 'unavailable' };
    if ((this.activeTurn || this.dialogWaiting) && ['applySetting', 'setRole'].includes(operation))
      return { status: 'busy' };
    return this.#requestBridge(operation, payload.scope, payload.payload);
  }

  #requestBridge(operation, scope, payload = {}) {
    if (!this.settingsEnabled || this.settingsChannelFailed || !this.child?.stdio?.[3] || this.settingsRequests.size >= 16)
      return Promise.resolve({ status: 'unavailable' });
    const id = `desktop-setting-${++this.settingsNextId}`;
    const frame = JSON.stringify({ id, operation, scope, payload }) + '\n';
    if (Buffer.byteLength(frame) > 65536) return { status: 'unavailable' };
    const result = new Promise(resolve => {
      const timer = setTimeout(() => {
        this.settingsRequests.delete(id);
        resolve({ status: ['applySetting', 'setRole'].includes(operation) ? 'uncertain' : 'unavailable' });
      }, operation === 'refreshModels' ? 45000 : 12000);
      timer.unref?.();
      this.settingsRequests.set(id, { resolve: value => { clearTimeout(timer); resolve(value); } });
    });
    try { this.child.stdio[3].write(frame); }
    catch { this.settingsRequests.get(id)?.resolve({ status: 'unavailable' }); this.settingsRequests.delete(id); }
    return result;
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
      this.effectiveProfile = this.resume.profile;
      await this.#journal({ sessionId: this.resume.id, sessionFile: this.resume.path });
    } else if (this.newSession) {
      try {
        ({ directory: sessionDir, profile: this.effectiveProfile } =
          await newSessionDirectory({ cwd, profile: scope.profile, version: this.version, env: this.env }));
      } catch { throw new Error('This OMP version or project scope cannot verify a new persistent chat.'); }
    }
    this.#assertOpen(); // stop() may invalidate ownership before the asynchronous preflight finishes.
    this.settingsEnabled = mode === 'tools' && supportsNativeDesktopFeatures(this.version) &&
      typeof this.settingsExtension === 'string' && path.isAbsolute(this.settingsExtension);
    const browserExt = mode === 'tools' && typeof this.browserExtension === 'string' && path.isAbsolute(this.browserExtension)
      ? this.browserExtension : null;
    const computerUseExt = mode === 'tools' && this.computerUse &&
      typeof this.computerUse.extension === 'string' && path.isAbsolute(this.computerUse.extension) &&
      this.computerUse.writer && typeof this.computerUse.writer.attach === 'function'
      ? this.computerUse.extension : null;
    this.computerUseEnabled = Boolean(computerUseExt);
    const codexDictationExt = typeof this.codexDictationExtension === 'string' &&
      path.isAbsolute(this.codexDictationExtension) ? this.codexDictationExtension : null;
    const stdio = computerUseExt
      ? ['pipe', 'pipe', 'pipe', this.settingsEnabled ? 'pipe' : 'ignore', this.settingsEnabled ? 'pipe' : 'ignore', 'pipe', 'pipe']
      : this.settingsEnabled ? ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];
    // The installed CLI rejects --no-tools together with --extension.
    const observerExt = process.platform === 'linux' && mode === 'tools' &&
      supportsNativeDesktopFeatures(this.version) && typeof this.observerExtension === 'string' &&
      path.isAbsolute(this.observerExtension) ? this.observerExtension : null;
    if (observerExt) {
      while (stdio.length < 7) stdio.push('ignore');
      stdio.push('pipe', 'pipe');
    }
    this.child = this.launch(this.executable, [...profile, '--mode', 'rpc-ui', ...(mode === 'text' ? ['--no-tools'] : []),
      ...(this.modelRecovery ? ['--model', modelLabel(this.modelRecovery.model)] : []),
      // OMP may otherwise leave HOME for a temp directory and stamp the wrong cwd in the first journal.
      ...(this.newSession || this.resume ? ['--cwd', cwd] : []),
      ...(sessionDir ? ['--session-dir', sessionDir] : []), ...(this.resume ? ['--resume', this.resume.path] : []),
      ...(this.settingsEnabled ? ['--extension', this.settingsExtension] : []),
      ...(codexDictationExt ? ['--extension', codexDictationExt] : []),
      ...(browserExt ? ['--extension', browserExt] : []),
      ...(computerUseExt ? ['--extension', computerUseExt] : []),
      ...(observerExt ? ['--extension', observerExt] : [])], {
      cwd, env: this.env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio,
    });
    if (computerUseExt) this.computerUse.writer.attach(this.child);
    if (observerExt) this.screenObserver = createScreenHost(this.child, scope =>
      Boolean(scope && this.isOwner() && this.validated && !this.stopping && !this.closed && !this.failure &&
        !this.proposed && !this.checking && this.verifiedRevision === this.revision &&
        this.target?.id === scope.sessionId && this.model?.provider === scope.provider && this.model?.id === scope.modelId));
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
    if (this.settingsEnabled) {
      this.child.stdio[3].on('error', () => { this.settingsChannelFailed = true; });
      this.child.stdio[4].setEncoding('utf8');
      this.child.stdio[4].on('data', data => this.#settingsOutput(data));
      this.child.stdio[4].on('error', () => { this.settingsChannelFailed = true; });
    }
    this.child.stdin.on('error', () => this.fail('OMP closed its input before it became ready.'));
    this.child.on('error', () => this.fail('Could not start the installed OMP CLI.'));
    this.child.on('close', () => {
      this.screenObserver?.close();
      for (const pending of this.settingsRequests.values()) pending.resolve({ status: 'unavailable' });
      this.settingsRequests.clear();
      this.closed = true;
      this.fail(this.missingModel ?
        'No default OMP model is selected in this profile. Configure one with the CLI, then retry.' :
        this.validated ? 'OMP connection closed.' : 'OMP connection closed before it became ready.');
      this.onClose(this.terminalReason || (this.stopping ? 'Disconnected from OMP.' : 'OMP connection closed unexpectedly.'));
    });
    try {
      const ready = await this.waitFor(frame => frame.type === 'ready');
      if (ready.protocolVersion !== 1 && ready.protocolVersion !== 2) throw new Error('Unsupported OMP RPC protocol version.');
      if (this.stopping || this.closed) throw new Error(this.failure || 'OMP connection closed before it became ready.');
      if (ready.protocolVersion === 2) {
        if (Number.isSafeInteger(ready.maxFrameBytes) && ready.maxFrameBytes >= 1024 && ready.maxFrameBytes <= MAX_PHYSICAL) {
          this.maxPhysical = ready.maxFrameBytes;
          this.decoder.frameLimit = ready.maxFrameBytes;
        }
        if (Number.isSafeInteger(ready.maxReassembledFrameBytes) && ready.maxReassembledFrameBytes >= this.decoder.frameLimit &&
            ready.maxReassembledFrameBytes <= MAX_LOGICAL) {
          this.decoder.maxLogical = ready.maxReassembledFrameBytes;
        }
        this.decoder.version = 2;
      } else if (Array.isArray(ready.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(2)) {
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
      if (mode === 'tools' && supportsNativeDesktopFeatures(this.version) && this.dialogs.showAsk)
        await this.#command('set_ask_dialog', { enabled: true }, 'OMP could not enable interactive questions.');
      const startupRevision = this.revision;
      let state = await this.#state('desktop-state-1');
      if (this.modelRecovery) {
        const { model, from } = this.modelRecovery;
        requireModel(model, state.model);
        if (!(await this.#models(modelLabel(model))).models.some(row => sameModel(row, model)))
          throw new Error('That model is not offered by this OMP profile. No prompt was sent.');
        if (this.resume) {
          if (state.sessionId !== this.resume.id || state.sessionFile !== this.resume.path) throw new Error(JOURNAL_CHANGED);
          const journal = await this.#journal(state);
          const entries = await this.#readEntriesForSnapshot(journal, state);
          if (!from || modelLabel(modelOf(expectedModel(entries))) !== from)
            throw new Error('The saved model changed before replacement. Refresh the chat.');
          const fence = await this.#command('get_entries', { since: entries.leafId }, 'OMP could not verify this branch.');
          const before = await this.#state();
          if (fence?.leafId !== entries.leafId || before.isSettled === false ||
              before.sessionId !== journal.id || before.sessionFile !== journal.path ||
              (await this.#journal(before)).identity !== journal.identity) throw new Error(JOURNAL_CHANGED);
          requireModel(model, before.model);
          this.#assertOpen();
          const ack = await this.#command('set_model', { provider: model.provider, modelId: model.id },
            'OMP could not persist the replacement for this chat.');
          requireModel(model, modelOf(ack));
          state = await this.#state();
          if (state.sessionId !== journal.id || state.sessionFile !== journal.path) throw new Error(JOURNAL_CHANGED);
        }
      }
      if (this.resume) {
        const snapshot = await this.#snapshot(state);
        this.#assertOpen();
        if (snapshot.revision !== this.revision) throw new SnapshotChanged();
        this.#installJournal(snapshot.journal);
        this.model = snapshot.model;
        this.validated = true;
        this.verifiedRevision = snapshot.revision;
        if (mode === 'tools') await this.#startSubagents();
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
      if (mode === 'tools' && this.decoder.version === 2) await this.#startSubagents();
      return this.#ready({ sessionId: state.sessionId, model: modelLabel(this.model) }, state.effort);
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  #optionGate(locked = false) {
    this.#assertOpen();
    if (!this.validated || this.mode === 'startup') throw new Error('Connect to a live chat to choose its model or effort.');
    if (this.dialogWaiting) throw new Error('Wait for this OMP dialog to settle.');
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
      'The installed OMP CLI could not report supported thinking levels.', undefined, 1500));
  }

  async #optionalLevels() {
    try { return { levels: await this.#levels() }; }
    catch { return { levels: [], effortUnavailable: true }; }
  }

  #liveLevels(probe, state) {
    // Only use explicit offers from the exact model in this gated get_state
    // response. Do not infer a vocabulary for an unknown reasoning model.
    return probe.effortUnavailable && state.modelLevels !== undefined ?
      { levels: state.modelLevels } : probe;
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
    if (!this.activeTurn && state.isSettled !== true) throw new Error('OMP could not confirm that this chat is idle. Retry after it settles.');
    // Effort metadata is advisory, never a writer identity or model-selection gate.
  }

  async getChatOptions(query = '') {
    this.#optionGate();
    const epoch = this.optionEpoch, revision = this.revision;
    const read = pickerRead(query);
    const [catalog, levelInfo] = await Promise.all([
      read.view === 'effort' ? { models: [], total: 0, catalogOmitted: true } :
        this.#models(read.query).catch(() => ({ models: [], total: 0, catalogUnavailable: true })),
      ['all', 'effort'].includes(read.view) ? this.#optionalLevels() : { levels: [] },
    ]);
    const state = await this.#state();
    // Search requests may overlap each other. A turn, selection or persistence
    // notice invalidates a pending read without holding the composer hostage.
    this.#optionGate();
    if (epoch !== this.optionEpoch || revision !== this.revision) throw new Error('This chat changed. Reopen its model picker.');
    this.#checkOptionState(state, this.model);
    return { status: 'ready', current: state.model, effort: state.effort ?? null, ...this.#liveLevels(levelInfo, state), ...catalog };
  }
  #childCapabilities(child) {
    const id = child?.progress?.id ?? child?.id;
    const file = child?.sessionFile;
    const target = this.target;
    const owned = target?.identity && typeof id === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(id) &&
      typeof file === 'string' && target.path?.endsWith('.jsonl') &&
      file === path.join(target.path.slice(0, -'.jsonl'.length), `${id}.jsonl`);
    const status = String(child?.status ?? child?.state ?? child?.progress?.status ?? '').toLowerCase();
    const active = ['running', 'pending', 'started'].includes(status);
    return { transcript: Boolean(owned), steer: Boolean(owned && active), stop: Boolean(owned && active) };
  }

  async #startSubagents() {
    this.subagentCursors.clear();
    this.subagentHistory.clear();
    this.subagents.beginRun();
    try {
      await this.#command('set_subagent_subscription', { level: 'progress' },
        'OMP could not subscribe to background task progress.');
      const snapshot = await this.#command('get_subagents', {},
        'OMP could not list background tasks.');
      const children = Array.isArray(snapshot) ? snapshot : snapshot?.subagents;
      this.subagents.ingestSnapshot(Array.isArray(children) ?
        children.map(child => ({ ...child, capabilities: this.#childCapabilities(child) })) : children);
      this.onTurn({ kind: 'subagents', children: this.subagents.list() });
    } catch {
      // Child support is optional for older installed OMP builds.
    }
  }

  listChildren() { return this.subagents.list(); }

  async readChildPage(token, cursors = this.subagentCursors, historyMap = this.subagentHistory) {
    this.#assertOpen();
    if (!this.hasVerifiedProject() || !this.target?.identity) throw new Error('This background task is not in a verified chat.');
    const child = this.subagents.resolve(token), target = this.target, revision = this.revision;
    if (!child || !this.#childCapabilities(child).transcript) throw new Error('That background task is no longer available.');
    return this.subagents.read(token, async source => {
      const journal = await this.#journal({ sessionId: target.id, sessionFile: target.path });
      if (journal.identity !== target.identity || target !== this.target || revision !== this.revision)
        throw new Error('The parent chat changed while loading a background task.');
      const opened = await openChildTranscript(target, source);
      if (!opened) throw new Error('This child transcript cannot be verified.');
      try {
        const fromByte = cursors.get(source.id) ?? 0;
        let response, entries, more = false;
        if (opened.stat.size - fromByte > DIRECT_LIMIT) {
          const page = await readTranscriptPage(opened, fromByte);
          if (page.status !== 'ready') throw new Error('This child transcript cannot be read safely.');
          response = page;
          entries = page.entries;
          more = page.more;
        } else {
          response = await this.#command('get_subagent_messages',
            { subagentId: source.id, fromByte }, 'OMP could not read this background task transcript.');
          entries = projectChildMessages(response?.messages);
          more = Number.isSafeInteger(response?.nextByte) && response.nextByte < opened.stat.size;
        }
        if (!this.hasVerifiedProject() || target !== this.target || revision !== this.revision)
          throw new Error('The parent chat changed while loading a background task.');
        let history = historyMap.get(source.id);
        if (response?.reset === true || !history) history = new Map();
        for (const entry of entries) history.set(`${response?.nextByte ?? 0}:${history.size}`, entry);
        while (history.size > 64) history.delete(history.keys().next().value);
        historyMap.set(source.id, history);
        if (Number.isSafeInteger(response?.nextByte) && response.nextByte >= 0)
          cursors.set(source.id, response.nextByte);
        return { entries: [...history.values()], reset: response?.reset === true, more };
      } finally { await opened.handle.close(); }
    });
  }

  readChild(token) {
    return this.readChildPage(token, this.subagentCursors, this.subagentHistory);
  }

  async #childMutationReady(token, capability) {
    const source = this.subagents.resolve(token), target = this.target, revision = this.revision;
    if (!this.hasVerifiedProject() || !source || !this.#childCapabilities(source)[capability]) return false;
    try {
      const journal = await this.#journal({ sessionId: target.id, sessionFile: target.path });
      return this.hasVerifiedProject() && target === this.target && revision === this.revision &&
        journal.identity === target.identity;
    } catch { return false; }
  }

  async steerChild(token, text) {
    this.#assertOpen();
    if (typeof text !== 'string' || !text.trim() || text.length > 10000 ||
        /^[\\/!$^]/.test(text.trimStart())) throw new Error('Enter plain text for the background task.');
    if (!await this.#childMutationReady(token, 'steer'))
      throw new Error('The background task is no longer in this verified chat.');
    return this.subagents.mutate(token, 'canSteer', async child => {
      const result = await this.#command('steer_subagent',
        { subagentId: child.id, message: text },
        'OMP could not steer this background task.');
      return { status: result?.status === 'completed' ? 'completed' : 'accepted' };
    });
  }

  async stopChild(token) {
    this.#assertOpen();
    if (!await this.#childMutationReady(token, 'stop'))
      throw new Error('The background task is no longer in this verified chat.');
    return this.subagents.mutate(token, 'canStop', async child => {
      const result = await this.#command('cancel_subagent', { subagentId: child.id },
        'OMP could not stop this background task.');
      return { status: result?.status === 'completed' ? 'completed' : 'accepted' };
    });
  }


  async setChatOption(value, admission = null) {
    this.#optionGate();
    const choice = optionChoice(value);
    const modelPick = Object.hasOwn(choice, 'id');
    // Reserve the same fence used by prompt, continuation, approvals and
    // writer switching before any await; #markDirty still records notices.
    this.checking = true;
    this.optionEpoch++;
    try {
      const candidates = modelPick ? await this.#models(modelLabel(choice)) : await this.#optionalLevels();
      const before = await this.#state();
      this.#optionGate(true);
      this.#checkOptionState(before, this.model);
      const offered = modelPick ? candidates.models.some(model => sameModel(model, choice)) :
        this.#liveLevels(candidates, before).levels.includes(choice.effort);
      if (!offered) {
        throw new Error('That choice is not offered by this OMP session. Refresh its model picker.');
      }

      if (admission && !admission()) return { status: 'stale' };
      let refused, state;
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
        state = await this.#state();
        const pendingMove = !!this.target && this.revision !== this.verifiedRevision;
        this.#checkOptionState(state, !refused && modelPick ? choice : before.model, pendingMove);
        const confirmed = refused ? state.effort === before.effort && state.effectiveEffort === before.effectiveEffort :
          modelPick ? sameModel(modelOf(ack), choice) : ack === undefined &&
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
      const [catalog, levelInfo] = await Promise.all([
        this.#models('').catch(() => ({ models: [], total: 0, catalogUnavailable: true })), this.#optionalLevels(),
      ]);
      this.#optionGate(true);
      return { status: 'ready', current: state.model, effort: state.effort ?? null, ...this.#liveLevels(levelInfo, state), ...catalog };
    } finally {
      this.checking = false;
      this.#checkWhenIdle();
    }
  }

  get dailyWire() {
    return supportsDailyChat(this.version, process.platform) && this.decoder.version === 2;
  }

  hasVerifiedProject() {
    return this.dailyWire && this.target && this.cwd && this.mode !== 'startup' && this.validated &&
      !this.stopping && !this.closed && !this.failure && this.isOwner() && !this.proposed &&
      !this.checking && this.verifiedRevision === this.revision;
  }

  async handoffReady({ allowUnmaterialized = false } = {}) {
    if (!this.hasVerifiedProject() || !this.target || !this.target.identity && !allowUnmaterialized ||
        this.activeTurn || this.dialogWaiting || this.listChildren().some(child =>
          !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(child.status))) return false;
    const target = this.target, revision = this.revision;
    try {
      const state = await this.#state();
      if (!this.hasVerifiedProject() || this.activeTurn || target !== this.target || revision !== this.revision ||
          state.sessionId !== target.id || state.sessionFile !== target.path ||
          state.isSettled !== true || state.queuedMessageCount !== 0 ||
          state.hasPendingAsyncWork !== false || state.queuesEmpty !== true) return false;
      if (!target.identity) return allowUnmaterialized && this.newSession && !this.firstWriteChecked;
      const journal = await this.#journal(state);
      return this.hasVerifiedProject() && target === this.target && revision === this.revision &&
        journal.identity === target.identity;
    } catch { return false; }
  }

  async getSessionInfo() {
    const unavailable = { status: 'unavailable', message: 'Session usage is unavailable for this chat.' };
    if (!this.hasVerifiedProject() || this.dialogWaiting) return unavailable;
    const target = this.target, epoch = this.optionEpoch, revision = this.revision, model = this.model;
    const current = () => this.target === target && this.optionEpoch === epoch && this.revision === revision &&
      sameModel(model, this.model) && this.hasVerifiedProject() && !this.dialogWaiting;
    const sameFile = file => target.identity ? file === target.path : file == null || file === target.path;
    let state;
    try { state = await this.#state(undefined, true); }
    catch { return unavailable; }
    if (!current() || state.sessionId !== target.id || !sameFile(state.sessionFile) || !sameModel(model, state.model)) return unavailable;
    let stats;
    try { stats = await this.#command('get_session_stats', {}, 'OMP could not report session cost.', undefined, 4000); }
    catch { /* Unsupported or delayed stats do not suppress valid context. */ }
    if (!current()) return unavailable;
    if (typeof stats?.sessionId === 'string' && (stats.sessionId !== target.id || !sameFile(stats.sessionFile) ||
        (stats.model !== undefined && !sameModel(model, modelOf(stats.model))))) return unavailable;
    const profile = this.effectiveProfile;
    const label = modelLabel(model);
    return { status: 'ready', info: {
      ...state.usage, id: target.id, cwd: target.cwd, model: safeCounterName(label),
      ...(profile && { profile: { mode: profile.mode, name: safeName(profile.name) } }),
      ...(target.identity && { journal: safeName(path.basename(target.path)) }),
      effort: state.effort, effectiveEffort: state.effectiveEffort,
      protocolVersion: this.decoder.version, mode: this.mode, version: this.version,
      ...(stats?.sessionId === target.id && { stats: projectSessionStats(stats) }),
    } };
  }

  async verifiedJournalForClipboard() {
    const target = this.target;
    if (!this.hasVerifiedProject() || this.dialogWaiting || !target.identity || this.sessionFile !== target.path) return;
    const revision = this.revision;
    const verified = await this.#journal({ sessionFile: target.path, sessionId: target.id });
    if (revision === this.revision && target === this.target && this.hasVerifiedProject() && !this.dialogWaiting &&
        verified.identity === target.identity && this.sessionFile === verified.path) return verified.path;
  }

  #promptGate({ steering = false, locked = false } = {}) {
    if (this.mode === 'startup') throw new Error('Choose a chat mode before connecting to send a prompt.');
    if (!this.validated || this.closed || this.failure || this.stopping || !this.isOwner()) throw new Error('Connect to OMP before sending a prompt.');
    if (this.proposed) throw new Error('Accept the verified continuation before sending another prompt.');
    if ((this.checking && !locked) || this.verifiedRevision !== this.revision) throw new Error('Wait for the OMP writer identity to be verified.');
    if (this.dialogWaiting || (steering ? !this.activeTurn || this.activeTurn.quiescent || this.activeTurn.aborting ||
        this.activeTurn.pendingAdmissions > 0 : !!this.activeTurn)) {
      throw new Error('Wait for this reply or OMP dialog to settle before sending another prompt.');
    }
  }

  #setRetryEligible(eligible) {
    if (eligible === this.retryEligible) return;
    this.retryEligible = eligible;
    if (!eligible && this.dailyWire) this.onTurn({ kind: 'retry-available', available: false });
  }

  async #withComposerAction(action) {
    this.#promptGate();
    if (!supportsNativeDesktopFeatures(this.version) || !this.hasVerifiedProject()) throw new Error('This chat cannot verify composer commands.');
    const target = this.target, revision = this.revision;
    this.checking = true;
    ++this.optionEpoch;
    const gate = () => {
      this.#promptGate({ locked: true });
      if (target !== this.target || revision !== this.revision) throw new Error('This chat changed. Reopen it before retrying.');
    };
    const verify = async () => {
      gate();
      const state = await this.#state();
      if (state.sessionId !== target.id || state.sessionFile !== target.path)
        throw new Error('This chat changed. Reopen it before retrying.');
      if (state.isSettled !== true || state.queuesEmpty !== true || state.hasPendingAsyncWork !== false)
        throw new Error('Wait for this chat’s reply and queued work to settle.');
      const identity = target.identity ? (await this.#journal(state)).identity :
        await this.#verifyFresh(state, path.dirname(target.path));
      gate();
      if (identity !== target.identity) throw new Error('This chat changed. Reopen it before retrying.');
    };
    try { return await action(verify, gate); }
    finally {
      this.checking = false;
      this.#checkWhenIdle();
    }
  }

  async invokeComposerSkill(name, args, images) {
    const message = skillInvocation(name, args);
    const validatedImages = validatePngImages(images);
    return this.#withComposerAction(async (verify, gate) => {
      await validateSkillMentions(this.cwd, args);
      await verify();
      const result = await this.#command('get_available_commands', {}, SKILLS_UNAVAILABLE);
      gate();
      if (!Array.isArray(result?.commands) ||
          !result.commands.some(command => command?.source === 'skill' && command.name === SKILL_PREFIX + name))
        throw new Error('This skill is no longer offered in this chat. Reopen the command picker and choose again.');
      return this.#submitPrompt('skill', { message, images: validatedImages, skill: name });
    });
  }

  async composerExtendedContext(action, admission = null) {
    if (!supportsNativeDesktopFeatures(this.version) || !this.hasVerifiedProject()) return { status: 'unavailable' };
    if (action === 'read') {
      // Passive reads never send a prompt or lock the writer. Text-only mode
      // has no extension pipe; only display that writer's last verified state.
      const target = this.target, revision = this.revision;
      if (!this.settingsEnabled) return target.id === this.contextPolicy?.id && target.path === this.contextPolicy?.path
        ? { status: 'ready', enabled: this.contextPolicy.enabled } : { status: 'unknown' };
      const result = await this.#requestBridge('readComposerContextPolicy', {
        cwd: this.cwd, sessionId: target.id, sessionFile: target.path,
      });
      if (!this.hasVerifiedProject() || target !== this.target || revision !== this.revision) return { status: 'unavailable' };
      return result?.status === 'ready' && typeof result.enabled === 'boolean'
        ? { status: 'ready', enabled: result.enabled } : { status: 'unavailable' };
    }
    if (!['on', 'off', 'status'].includes(action)) return { status: 'refused' };
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      const offers = await this.#command('get_available_commands', {}, 'OMP could not verify Extended context.');
      gate();
      if (!Array.isArray(offers?.commands) ||
          !offers.commands.some(c => c?.source === 'builtin' && c.name === 'extended-context'))
        return { status: 'unsupported', message: 'This OMP writer does not offer /extended-context.' };
      const native = async value => {
        const output = extendedContextOutput(value);
        this.extendedContextReply = output.accept;
        try {
          const data = await this.#command('prompt', { message: '/extended-context ' + value },
            'OMP refused the Extended context command.', undefined, 10000);
          if (data?.agentInvoked !== false) throw this.#uncertainInput();
          gate();
          return output.confirm();
        } finally { this.extendedContextReply = undefined; }
      };
      if (admission && !admission()) return {status:'stale'};
      this.contextPolicy = undefined;
      if (action !== 'status') await native(action);
      const enabled = await native('status');
      this.contextPolicy = { id: this.target.id, path: this.target.path, enabled };
      return { status: 'ready', enabled };
    });
  }

  controlAssistantCommand(name, request, admission = null) {
    if (!NATIVE_CONTROLS.includes(name) || !['inspect','run'].includes(request?.action)) return {status:'unavailable'};
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      const target = this.target;
      if (!target.identity) return {status:'unfiled'};
      if (!this.settingsEnabled || admission && !admission()) return {status:this.settingsEnabled?'stale':'unavailable'};
      const result = await this.#requestBridge('assistantNativeControl',{cwd:this.cwd,sessionId:target.id,sessionFile:target.path},
        {...request,name,deadline:Date.now()+10000});
      gate();
      const after = await readChosenJournal(target.path,this.version);
      gate();
      return after.status==='ready' && after.id===target.id && after.cwd===target.cwd && after.identity===target.identity ? result : {status:'unconfirmed'};
    });
  }
  renameChat(value, admission = null) {
    const title = nativeChatTitle(value);
    if (!title) return { status: 'refused' };
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      const target = this.target;
      if (!target.identity) return { status: 'unfiled' };
      const saved = await readChosenJournal(target.path, this.version);
      gate();
      if (saved.status !== 'ready' || saved.id !== target.id || saved.cwd !== target.cwd || saved.identity !== target.identity)
        return { status: 'stale' };
      // OMP may atomically replace a legacy journal to insert a title slot.
      // Do not renegotiate a connected writer's inode on a metadata command.
      if (!saved.hasTitleSlot) return { status: 'legacy' };
      if (admission && !admission()) return { status: 'stale' };
      const ack = await this.#command('set_session_name', { name: title }, 'OMP could not rename this chat.');
      if (ack !== undefined) return { status: 'unconfirmed' };
      const state = await this.#state(undefined, true);
      await verify();
      const after = await readChosenJournal(target.path, this.version);
      gate();
      return state.sessionId === target.id && state.sessionFile === target.path && state.usage?.name === title &&
        after.status === 'ready' && after.id === target.id && after.cwd === target.cwd &&
        after.identity === target.identity && after.savedTitle === title ? { status: 'changed', title } : { status: 'unconfirmed' };
    });
  }

  async setComposerAdvisor(enabled, admission = null) {
    const output = advisorOutput(enabled);
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      const result = await this.#command('get_available_commands', {}, 'OMP could not verify Advisor for this chat.');
      gate();
      if (!Array.isArray(result?.commands) ||
          !result.commands.some(command => command?.source === 'builtin' && command.name === 'advisor'))
        throw new Error('OMP does not offer Advisor in this chat.');
      if (admission && !admission()) return { status: 'stale' };
      this.composerAdvisorOutput = output.accept;
      try {
        const data = await this.#command('prompt', { message: enabled ? '/advisor on' : '/advisor off' },
          'OMP refused the Advisor change.', undefined, 30000);
        if (data?.agentInvoked !== false) throw this.#uncertainInput();
        gate();
        return output.confirm();
      } finally { this.composerAdvisorOutput = undefined; }
    });
  }

  compactComposerContext(admission = null) {
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      if (admission && !admission()) return {status:'stale'};
      const result = await this.#command('compact', {}, 'OMP could not compact this chat.', undefined, 120000);
      if (typeof result?.firstKeptEntryId !== 'string' || !result.firstKeptEntryId) throw this.#uncertainInput();
      gate();
      await verify();
      this.#setRetryEligible(false);
      return { status: 'completed' };
    });
  }

  async btwAsk({ question, recordId, files, inject = false } = {}) {
    if (!supportsNativeDesktopFeatures(this.version)) {
      return { status: 'unavailable', message: 'Side chat (/btw) requires OMP 19.4.7 or newer.' };
    }
    if (this.closed || this.stopping) {
      return { status: 'unavailable', message: 'This chat is not connected.' };
    }
    const rawQuestion = typeof question === 'string' ? question.trim() : '';
    const fileList = Array.isArray(files) ? files.filter(f => typeof f === 'string' && f.trim()) : [];
    const formatted = formatBtwWithFiles(rawQuestion, fileList);
    if (!formatted) return { status: 'error', message: 'Enter a side question first.' };
    if (fileList.length && this.cwd) {
      const mentions = fileMentions(formatted);
      if (mentions.length) {
        try {
          await validateMentionFiles(this.cwd, mentions);
        } catch (error) {
          return { status: 'error', message: error?.message || FILE_ERROR };
        }
      }
    }
    try {
      const payload = {
        question: formatted,
        ...(typeof recordId === 'string' && recordId.trim() ? { recordId: recordId.trim() } : {}),
        ...(inject ? { inject: true } : {}),
      };
      const data = await this.#command('btw', payload, 'OMP could not start the side question.', undefined, 30000);
      const record = normalizeBtwRecord(data?.record || data);
      return record ? { status: 'started', record } : { status: 'started' };
    } catch (error) {
      return { status: 'error', message: error?.message || 'OMP could not start the side question.' };
    }
  }

  async btwCancel(recordId) {
    if (this.closed || this.stopping) return { status: 'idle' };
    try {
      const payload = typeof recordId === 'string' && recordId.trim() ? { recordId: recordId.trim() } : {};
      const result = await this.#command('btw_cancel', payload, 'Could not cancel the side question.', undefined, 10000);
      return { status: result?.cancelled === false ? 'idle' : 'cancelled' };
    } catch (error) {
      return { status: 'error', message: error?.message || 'Could not cancel the side question.' };
    }
  }

  async btwHistory() {
    if (!supportsNativeDesktopFeatures(this.version) || this.closed || this.stopping) {
      return { status: 'ready', records: [] };
    }
    try {
      const data = await this.#command('get_btw_history', {}, 'Could not load side chat history.', undefined, 15000);
      const rawList = Array.isArray(data?.records) ? data.records : Array.isArray(data) ? data : [];
      const records = rawList.map(item => normalizeBtwRecord(item)).filter(Boolean);
      return { status: 'ready', records, runningRecordId: this.btwRunningId };
    } catch {
      return { status: 'error', message: 'Could not load side chat history.' };
    }
  }

  listComposerMcp() {
    return this.#withComposerAction(async (verify, gate) => {
      await verify();
      if (this.mode === 'text') return { status: 'ready', servers: [], toolsDisabled: true };
      const result = await this.#requestBridge('listComposerMcp', {
        cwd: this.cwd, sessionId: this.target.id, sessionFile: this.target.path,
      });
      gate();
      return result;
    });
  }

  async inspectAssistantCommand(name) {
    const unavailable = { status: 'unavailable' };
    if (!isInspection(name) || !this.hasVerifiedProject()) return unavailable;
    const target = this.target, revision = this.revision, epoch = this.optionEpoch;
    const current = () => this.hasVerifiedProject() && !this.dialogWaiting &&
      this.target === target && this.revision === revision && this.optionEpoch === epoch;
    const sameFile = file => target.identity ? file === target.path : file == null || file === target.path;
    try {
      this.#optionGate();
      const offered = await this.#command('get_available_commands', {}, 'OMP command discovery is unavailable.');
      if (!current() || !offeredInspection(offered?.commands,name)) return unavailable;
      const state = await this.#command('get_state', {}, 'OMP could not report its session state.', undefined, 4000);
      if (!current() || state?.sessionId !== target.id || !sameFile(state.sessionFile)) return unavailable;
      if (target.identity && (await this.#journal(state)).identity !== target.identity) return unavailable;
      if (!current()) return unavailable;
      return projectRpcInspection(name,state,offered.commands,this.listChildren());
    } catch { return unavailable; }
  }

  async listAssistantCommands(page) {
    this.#optionGate();
    const target = this.target, revision = this.revision, epoch = this.optionEpoch;
    const result = await this.#command('get_available_commands', {}, 'OMP command discovery is unavailable.');
    this.#optionGate();
    if (target !== this.target || revision !== this.revision || epoch !== this.optionEpoch) return { status: 'unavailable' };
    let commands=result?.commands;
    const term=page.query||'';
    if(Array.isArray(commands) && this.settingsEnabled && target?.identity && ['plan','goal','vibe'].some(name=>name.includes(term.toLowerCase()))) {
      try {
        const modes=await this.#requestBridge('listAssistantTuiModes',{cwd:this.cwd,sessionId:target.id,sessionFile:target.path},{});
        this.#optionGate();
        if(target!==this.target || revision!==this.revision || epoch!==this.optionEpoch) return {status:'unavailable'};
        if(modes?.status==='ready' && Array.isArray(modes.commands)) commands=[...commands,...modes.commands.filter(c=>c?.source==='tui'&&['plan','goal','vibe'].includes(c.name))];
      } catch {
        if(target!==this.target || revision!==this.revision || epoch!==this.optionEpoch) return {status:'unavailable'};
      }
    }
    return assistantCommandPage(commands, page);
  }

  async listComposerSkills() {
    if (!supportsNativeDesktopFeatures(this.version) || !this.hasVerifiedProject()) throw new Error(SKILLS_UNAVAILABLE);
    const target = this.target, revision = this.revision;
    const result = await this.#command('get_available_commands', {}, SKILLS_UNAVAILABLE);
    if (target !== this.target || revision !== this.revision || !this.hasVerifiedProject()) throw new Error(SKILLS_UNAVAILABLE);
    return { status: 'ready', skills: projectSkillCommands(result?.commands) };
  }

  async #hasRetryBuiltin() {
    const result = await this.#command('get_available_commands', {}, 'This OMP writer cannot verify its built-in Retry command.');
    return Array.isArray(result?.commands) && result.commands.some(command => command?.name === 'retry' && command.source === 'builtin');
  }

  async #publishRetryOffer() {
    if (this.retryProbePending) return;
    this.retryProbePending = true;
    const epoch = this.optionEpoch, revision = this.revision;
    try {
      const available = await this.#hasRetryBuiltin();
      if (this.retryEligible && this.optionEpoch === epoch && this.revision === revision &&
          !this.activeTurn && this.hasVerifiedProject()) this.onTurn({ kind: 'retry-available', available });
    } catch { /* No verified command, no offer. Optional metadata cannot stop the writer. */ }
    finally { this.retryProbePending = false; }
  }

  async retry(expected, confirm) {
    const staleFailure = 'The failed reply changed. Reopen the chat and try again.';
    if (expected !== undefined && !validFailedEntryId(expected)) throw new Error(staleFailure);
    const epoch = this.optionEpoch, revision = this.revision;
    const gate = () => {
      this.#promptGate();
      if (!this.hasVerifiedProject()) throw new Error('Retry reply requires a verified OMP RPC v2 chat.');
      if ((!expected && !this.retryEligible) || this.optionEpoch !== epoch || this.revision !== revision) throw new Error(staleFailure);
    };
    const verify = async () => {
      gate();
      if (!await this.#hasRetryBuiltin()) throw new Error('This OMP writer has no available built-in Retry command.');
      const entries = await this.#command('get_entries', {}, staleFailure);
      const state = await this.#state();
      const journal = await this.#journal(state);
      gate();
      if (state.isSettled !== true || journal.id !== this.target.id || journal.identity !== this.target.identity) throw new Error(staleFailure);
      requireModel(modelOf(expectedModel(entries)), state.model);
      requireModel(this.model, state.model);
      const actual = canonicalFailedAssistant(entries);
      if (!actual || (expected && actual !== expected)) throw new Error(staleFailure);
    };
    await verify();
    if (this.mode === 'tools') {
      if (!await confirm()) return { status: 'canceled' };
      await verify();
    }
    gate();
    return this.#submitPrompt('retry', { message: '/retry' });
  }

  async forkAtMessage(entryId, expectedLeafId) {
    this.#assertOpen();
    if (!this.hasVerifiedProject() || this.decoder.version !== 2) {
      throw new Error('Branch in new chat requires a verified OMP RPC v2 chat.');
    }
    if (this.mode === 'startup' || this.activeTurn || this.dialogWaiting || this.checking ||
        this.proposed || this.verifiedRevision !== this.revision) {
      throw new Error('Wait for the verified chat writer to become idle before branching.');
    }
    if (typeof entryId !== 'string' || !entryId || entryId.length > 256 ||
        typeof expectedLeafId !== 'string' || !expectedLeafId || expectedLeafId.length > 256) {
      throw new Error('The selected conversation entry is no longer available.');
    }
    this.checking = true;
    this.branchTransition = true;
    const revision = this.revision, source = this.target, model = this.model;
    let issued = false;
    const idle = state => state.isSettled === true && state.hasPendingAsyncWork === false &&
      state.queuedMessageCount === 0 && state.queuesEmpty === true;
    const gate = () => {
      this.#assertOpen();
      if (this.revision !== revision || this.target !== source || this.proposed ||
          this.activeTurn || this.dialogWaiting || this.verifiedRevision !== revision) {
        throw new Error('The selected chat changed. Refresh it before branching.');
      }
    };
    const readSource = () => readSessionBranch(source.path, {
      id: source.id, cwd: this.cwd, identity: source.identity,
    });
    try {
      const before = await this.#state();
      const journal = await this.#journal(before);
      if (!idle(before) || journal.id !== source.id || journal.identity !== source.identity ||
          !sameModel(model, before.model)) {
        throw new Error('Wait for the original chat to settle and clear any queued follow-ups before branching.');
      }
      const saved = await readSource();
      const rpc = await this.#command('get_entries', {}, 'OMP could not verify the selected conversation branch.');
      if (rpc?.leafId !== expectedLeafId || rpc.leafId !== saved.entries.at(-1)?.entryId) {
        throw new Error('The selected conversation branch changed. Refresh it.');
      }
      const prefix = inclusiveForkPrefix(saved.entries, rpc.entries, entryId);
      const lease = await this.#command('get_session_lease', { sessionIds: [source.id] },
        'OMP could not verify the original chat writer lease.');
      if (!Array.isArray(lease?.held) || !lease.held.includes(source.id) || !Array.isArray(lease.unknown) || lease.unknown.includes(source.id)) {
        throw new Error('The original chat writer lease is unavailable.');
      }
      const latest = await this.#state();
      if (!idle(latest) || latest.sessionId !== source.id || latest.sessionFile !== source.path ||
          !sameModel(model, latest.model) || (await readSource()).digest !== saved.digest) {
        throw new Error('The selected conversation branch changed. Refresh it.');
      }
      gate();
      // One native inclusive fork; do not replay any prompt, copy a journal, or
      // start another source writer. The existing process changes its lease.
      issued = true;
      let result;
      try {
        result = await this.#command('fork', { entryId }, 'OMP refused to branch this chat.');
      } catch (error) {
        if (!(error instanceof CommandRejected)) throw error;
        // Even an explicit native refusal must leave the original source active.
        const after = await this.#state();
        const stillSource = await this.#journal(after);
        if (stillSource.id !== source.id || stillSource.identity !== source.identity ||
            (await readSource()).digest !== saved.digest) throw new MutationUncertain();
        gate();
        issued = false;
        throw error;
      }
      if (result?.cancelled === true) {
        const after = await this.#state();
        const stillSource = await this.#journal(after);
        if (stillSource.id !== source.id || stillSource.identity !== source.identity ||
            (await readSource()).digest !== saved.digest) throw new MutationUncertain();
        gate();
        issued = false;
        return { status: 'cancelled' };
      }
      if (result?.cancelled !== false) throw new MutationUncertain();
      const state = await this.#settledState();
      if (!state.sessionFile || !path.isAbsolute(state.sessionFile) || path.normalize(state.sessionFile) !== state.sessionFile ||
          path.dirname(state.sessionFile) !== path.dirname(source.path) || state.sessionId === source.id ||
          state.sessionFile === source.path || !idle(state) || !sameModel(model, state.model)) {
        throw new MutationUncertain();
      }
      const verifiedFork = await this.#journal(state, true);
      const child = await readSessionBranch(state.sessionFile, {
        id: state.sessionId, cwd: this.cwd, identity: verifiedFork.identity,
      });
      const branchLeafId = child.entries.at(-1)?.entryId ?? null;
      const copied = child.entries.filter(item => !(item.type === 'custom' &&
        item.customType === 'session_activation' && !prefix.includes(item.entryId)));
      if (child.parentSession !== source.path || child.continuationOf ||
          copied.length !== prefix.length || prefix.some((id, index) => copied[index]?.entryId !== id)) {
        throw new MutationUncertain();
      }
      const afterEntries = await this.#command('get_entries', {}, 'OMP could not verify the new branch history.');
      const afterLease = await this.#command('get_session_lease', { sessionIds: [source.id, child.id] },
        'OMP could not verify the new chat writer lease.');
      if (afterEntries?.leafId !== branchLeafId || !Array.isArray(afterLease?.held) ||
          !afterLease.held.includes(child.id) || afterLease.held.includes(source.id) ||
          !Array.isArray(afterLease.unknown) || afterLease.unknown.some(id => id === source.id || id === child.id) ||
          (await readSource()).digest !== saved.digest ||
          (await readSessionBranch(verifiedFork.path, verifiedFork)).digest !== child.digest) throw new MutationUncertain();
      this.#assertOpen();
      // Do not use the continuation-adoption path: this is an explicitly
      // requested fork with a distinct identity, not a lease-conflict sibling.
      const next = verifiedFork;
      this.target = next;
      this.proposed = null;
      this.sessionFile = next.path;
      this.model = state.model;
      this.echoIds.clear();
      this.#setRetryEligible(false);
      this.revision++;
      this.verifiedRevision = this.revision;
      if (this.mode === 'tools' && this.decoder.version === 2) await this.#startSubagents();
      const branchResult = { status: 'branched', sessionId: next.id, sourceSessionId: source.id,
        sourceIdentity: source.identity, branchIdentity: child.identity, branchLeafId,
        prefixEntryIds: prefix };
      Object.defineProperties(branchResult, {
        sourcePath: { value: source.path }, branchPath: { value: next.path },
      });
      return branchResult;
    } catch (error) {
      if (issued) {
        this.#identityFailure('OMP did not verify the requested fork. Refresh sessions before sending.');
        throw new MutationUncertain();
      }
      throw error;
    } finally {
      this.checking = false;
      this.branchTransition = false;
      this.#checkWhenIdle();
    }
  }

  async branchForEdit(owner, entryId, expectedLeafId, message, images) {
    this.#assertOpen();
    if (!this.hasVerifiedProject() || this.decoder.version !== 2) {
      throw new Error('Edit and resend requires a verified OMP RPC v2 chat.');
    }
    if (this.mode === 'startup' || this.activeTurn || this.dialogWaiting || this.checking ||
        this.proposed || this.verifiedRevision !== this.revision) {
      throw new Error('Wait for the verified chat writer to become idle before branching.');
    }
    if (typeof entryId !== 'string' || !entryId || entryId.length > 256 ||
        typeof expectedLeafId !== 'string' || !expectedLeafId || expectedLeafId.length > 256) {
      throw new Error('The selected conversation entry is no longer available.');
    }
    const validatedImages = validatePngImages(images);
    if (typeof message !== 'string' || (!message.trim() && !validatedImages?.length) ||
        message.length > 10000 || /^[\/!$^]/.test(message.trimStart())) {
      throw new Error('Enter plain text (no slash commands, shell shortcuts or delegated input; max 10000 characters).');
    }
    const mentions = fileMentions(message);
    if (!mentions.length && /^@\S/.test(message.trimStart())) throw new Error(FILE_ERROR);
    this.checking = true;
    this.branchTransition = true;
    const revision = this.revision, source = this.target, model = this.model;
    let branchIssued = false;
    const gate = () => {
      this.#assertOpen();
      if (this.revision !== revision || this.target !== source || this.proposed ||
          this.activeTurn || this.dialogWaiting || this.verifiedRevision !== revision) {
        throw new Error('The selected chat changed. Refresh it before branching.');
      }
    };
    try {
      if (mentions.length) await validateMentionFiles(this.cwd, mentions);
      gate();
      const beforeState = await this.#state();
      const beforeJournal = await this.#journal(beforeState);
      if (beforeState.isSettled !== true || beforeState.hasPendingAsyncWork !== false ||
          beforeState.queuedMessageCount !== 0 || beforeState.queuesEmpty !== true) {
        throw new Error('Clear queued follow-ups and pending async work before editing this message.');
      }
      if (beforeJournal.id !== source.id || beforeJournal.identity !== source.identity ||
          !sameModel(model, beforeState.model)) {
        throw new Error('The source writer is not idle and verified.');
      }
      const entries = await this.#command('get_entries', {}, 'OMP could not verify the selected conversation branch.');
      if (entries?.leafId !== expectedLeafId) throw new Error('The selected conversation branch changed. Refresh it.');
      const branchMessages = await this.#command('get_branch_messages', {},
        'OMP could not verify the selected user message.');
      const messages = branchMessages?.messages;
      if (!Array.isArray(messages) || !messages.some(item => item?.entryId === entryId &&
          typeof item.text === 'string')) {
        throw new Error('The selected entry is not an available user message.');
      }
      const sourceBranch = await readSessionBranch(source.path, {
        id: source.id, cwd: this.cwd, identity: source.identity,
      });
      const sourceIndex = sourceBranch.entries.findIndex(item => item.entryId === entryId);
      const original = sourceBranch.entries[sourceIndex];
      const rpcOriginal = messages.find(item => item?.entryId === entryId);
      if (sourceBranch.id !== source.id || sourceBranch.cwd !== this.cwd ||
          entries.leafId !== sourceBranch.entries.at(-1)?.entryId || sourceIndex < 0 ||
          original.type !== 'message' || original.role !== 'user' || original.synthetic === true ||
          original.attribution === 'agent' || rpcOriginal.text !== original.text) {
        throw new Error('The selected user message is not verifiable on the active saved branch.');
      }
      gate();
      branchIssued = true;
      const result = await this.#command('branch', { entryId }, 'OMP could not create a new branch.');
      if (!result || typeof result !== 'object') throw new Error('OMP did not create the requested branch.');
      if (result.cancelled === true) return { status: 'cancelled' };
      if (typeof result.text !== 'string') throw new Error('OMP did not confirm the requested branch.');
      const state = await this.#settledState();
      if (!state.sessionFile || !path.isAbsolute(state.sessionFile) ||
          path.dirname(state.sessionFile) !== path.dirname(source.path) ||
          state.sessionId === source.id || state.isSettled !== true ||
          state.hasPendingAsyncWork !== false || state.queuedMessageCount !== 0 || state.queuesEmpty !== true ||
          !sameModel(model, state.model)) {
        throw new Error('OMP created an unverifiable edit branch. Refresh sessions before sending.');
      }
      const header = await readChosenJournal(state.sessionFile, this.version);
      if (header.status !== 'ready' || header.id !== state.sessionId || header.cwd !== this.cwd ||
          header.parentSession !== source.path || header.continuationOf) {
        throw new Error('OMP created an unverifiable edit branch. Refresh sessions before sending.');
      }
      const branched = await readSessionBranch(state.sessionFile, {
        id: state.sessionId, cwd: this.cwd, identity: header.identity,
      });
      const prefix = sourceBranch.entries.slice(0, sourceIndex).map(item => item.entryId);
      const copied = branched.entries.filter(item => !(item.type === 'custom' &&
        item.customType === 'session_activation' && !prefix.includes(item.entryId)));
      if (branched.parentSession !== source.path || branched.continuationOf ||
          copied.length !== prefix.length ||
          prefix.some((id, index) => copied[index]?.entryId !== id)) {
        throw new Error('OMP created an unexpected edit branch history. Refresh sessions before sending.');
      }
      const afterEntries = await this.#command('get_entries', {}, 'OMP could not verify the new branch history.');
      const branchLeafId = branched.entries.at(-1)?.entryId ?? null;
      if (afterEntries?.leafId !== branchLeafId) {
        throw new Error('OMP created an unverifiable edit branch history. Refresh sessions before sending.');
      }
      const journal = { path: state.sessionFile, id: state.sessionId, cwd: header.cwd, identity: header.identity };
      this.target = journal;
      this.proposed = null;
      this.sessionFile = journal.path;
      this.model = state.model;
      this.echoIds.clear();
      this.revision++;
      this.verifiedRevision = this.revision;
      this.checking = false;
      if (this.mode === 'tools' && this.decoder.version === 2) await this.#startSubagents();
      this.branchTransition = false;
      const branchResult = { status: 'branched', sessionId: journal.id, sourceSessionId: source.id,
        sourceIdentity: sourceBranch.identity, branchIdentity: branched.identity, branchLeafId,
        sourceEntryIds: sourceBranch.entries.map(item => item.entryId), prefixEntryIds: prefix };
      Object.defineProperties(branchResult, {
        sourcePath: { value: source.path },
        branchPath: { value: journal.path },
      });
      return branchResult;
    } catch (error) {
      if (branchIssued) {
        this.#identityFailure('OMP did not verify the new branch. Refresh sessions before sending.');
        throw error instanceof MutationUncertain ? error : new MutationUncertain();
      }
      throw error;
    } finally {
      this.checking = false;
      this.branchTransition = false;
    }
  }

  async #submitPrompt(kind, payload) {
    let turn = this.activeTurn;
    if (!turn) {
      turn = { tickets: new Map(), pendingAdmissions: 0, quiescent: false, aborting: false, streamedMessages: new Set(),
        callId: payload.callId, liveEpoch: undefined, callAbortPending: false };
      this.activeTurn = turn;
    } else if (turn.autonomous) {
      turn.autonomous = false;
      turn.lastResult = undefined;
      if (payload.callId) {
        if (!(turn.callId === payload.callId || turn.liveEpoch))
          throw new Error('This chat is working on an unrelated task. Wait for it to settle before sending from Live.');
        turn.callId = payload.callId;
      } else {
        turn.callId = undefined;
        turn.liveEpoch = undefined;
      }
    } else if (kind === 'steer') {
      const owned = payload.callId && (turn.callId === payload.callId || Boolean(turn.liveEpoch));
      if (payload.callId && !owned)
        throw new Error('This chat is working on an unrelated task. Wait for it to settle before sending from Live.');
      if (payload.callId) turn.callId = payload.callId;
      else { turn.callId = undefined; turn.liveEpoch = undefined; }
    } else if (payload.callId) {
      throw new Error('Wait for the current reply to settle before sending.');
    }
    if (turn.callId === undefined && payload.callId) turn.callId = payload.callId;
    const id = `desktop-${kind}-${++this.nextRequest}`;
    const ticket = { kind, result: null, callId: payload.callId || undefined };
    turn.tickets.set(id, ticket);
    turn.pendingAdmissions++;
    turn.quiescent = false;
    this.optionEpoch++;
    this.#setRetryEligible(false);
    if (kind === 'steer') {
      for (const prior of turn.tickets.values()) if (prior !== ticket && !prior.result) prior.interrupted = true;
      turn.replacing = turn.aborting = true;
      turn.failed = undefined;
      this.#interruptTools();
      this.dialogs.cancelAll();
    }
    // The command response is not proof of admission: OMP sends it even
    // when preflight finishes without admitting a custom prompt.
    const confirmSkill = payload.skill ? this.waitFor(frame =>
      frame.type === 'prompt_result' && frame.id === id ||
      frame.type === 'message_end' && frame.message?.details?.name === payload.skill &&
        Boolean(authoredSkill(frame.message)?.text), 30000) : null;
    if (confirmSkill) void confirmSkill.catch(() => {});
    try {
      const data = await this.#command(kind === 'steer' ? 'abort_and_prompt' : 'prompt', { message: payload.message,
        ...(payload.images?.length && { images: payload.images }),
      }, confirmSkill ? 'OMP could not load or start this skill. The draft was kept.' : 'OMP did not accept that prompt.', id, 30000);
      if (data !== undefined && (!data || typeof data !== 'object' || Array.isArray(data) ||
          typeof data.agentInvoked !== 'boolean')) throw this.#uncertainInput();
      if (data?.agentInvoked === false) {
        if (ticket.result) throw this.#uncertainInput();
        throw new CommandRejected(kind === 'retry' ? 'OMP did not start a retry.' : 'OMP handled the input locally; no model turn started.');
      }
      if (kind === 'retry' && data?.agentInvoked !== true) throw this.#uncertainInput();
      if (confirmSkill) {
        let proof;
        try { proof = await confirmSkill; } catch { throw this.#uncertainInput(); }
        if (proof.type === 'prompt_result') {
          if (this.activeTurn === turn) this.activeTurn = null;
          if (proof.agentInvoked !== true || proof.status === 'aborted')
            throw new CommandRejected('OMP did not start this skill. The draft was kept.');
          throw this.#uncertainInput();
        }
      }
    } catch (error) {
      if (this.activeTurn === turn) {
        if (kind === 'steer') {
          turn.replacing = turn.aborting = false;
          for (const prior of turn.tickets.values()) prior.interrupted = false;
        }
        if (ticket.result) throw this.#uncertainInput();
        turn.tickets.delete(id);
        turn.pendingAdmissions--;
        if (!turn.tickets.size) this.activeTurn = null;
        else this.#settleTickets();
      }
      throw error;
    } finally { confirmSkill?.cancel(); }
    turn.pendingAdmissions--;
    if (!ticket.result) {
      this.onTurn({ kind: 'admitted', promptKind: kind });
      if (turn.callAbortPending) {
        turn.callAbortPending = false;
        const ownsTurn = ticket.callId ? turn.callId === ticket.callId : Boolean(turn.liveEpoch);
        if (this.activeTurn === turn && ownsTurn) {
          queueMicrotask(() => {
            if (this.activeTurn !== turn || this.closed || this.stopping) return;
            if (ticket.callId ? turn.callId !== ticket.callId : !turn.liveEpoch) return;
            void this.#abortOwnedTurn(turn).catch(() => {});
          });
        }
      }
    }
    this.#settleTickets();
    return { status: 'admitted' };
  }

  async #submitUserPrompt(message, images, steering, options = {}) {
    this.#promptGate({ steering });
    const validatedImages = validatePngImages(images);
    if (typeof message !== 'string' || (!message.trim() && !validatedImages?.length) || message.length > 10000 ||
        /^[\/!$^]/.test(message.trimStart())) {
      throw new Error('Enter plain text (no slash commands, shell shortcuts or delegated input; max 10000 characters).');
    }
    const mentions = fileMentions(message);
    if (mentions.length) {
      if (!this.hasVerifiedProject()) throw new Error(`${FILE_ERROR} File mentions require a verified OMP RPC v2 chat.`);
      const epoch = this.optionEpoch, revision = this.revision;
      await validateMentionFiles(this.cwd, mentions);
      this.#promptGate({ steering });
      if (epoch !== this.optionEpoch || revision !== this.revision) throw new Error(FILE_ERROR);
    } else if (/^@\S/.test(message.trimStart())) throw new Error(FILE_ERROR);
    return this.#submitPrompt(steering ? 'steer' : 'ordinary', { message, images: validatedImages,
      ...(options.callId && { callId: options.callId }) });
  }

  prompt(message, images) { return this.#submitUserPrompt(message, images, false); }

  async steer(message, images) {
    if (!this.dailyWire || !this.activeTurn) throw new Error('Steering is unavailable for this OMP writer.');
    return this.#submitUserPrompt(message, images, true);
  }

  async promptFromCall(message, callId) {
    if (!this.dailyWire || !this.hasVerifiedProject()) {
      throw new Error('Connect to a verified OMP RPC v2 chat before using the Live assistant.');
    }
    if (typeof callId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(callId)) {
      throw new Error('This Live call is no longer active.');
    }
    if (typeof message !== 'string' || !message.trim() || message.length > 10000 ||
        /^[\/!$^]/.test(message.trimStart())) {
      throw new Error('Enter plain text (no slash commands, shell shortcuts or delegated input; max 10000 characters).');
    }
    const turn = this.activeTurn;
    if (turn) {
      const owned = turn.callId === callId || Boolean(turn.liveEpoch);
      if (!owned) throw new Error('This chat is working on something else. Wait for it to settle before sending from Live.');
      return this.#submitUserPrompt(message, undefined, true, { callId });
    }
    return this.#submitUserPrompt(message, undefined, false, { callId });
  }

  async startLive() {
    const live = this._voiceState.live, dictation = this._voiceState.dictation;
    if (live.stage !== 'idle' || dictation.stage !== 'idle') throw new CommandRejected(VOICE_FAILURE_TEXT.busy);
    const epoch = ++this._voiceState.epoch;
    Object.assign(live, {
      stage: 'starting', phase: 'connecting', muted: false, epoch, commandId: null,
      startPending: true, stopPending: false, stopRequested: false, terminalSeen: false,
      terminalError: '', stopPromise: null,
    });
    this.#voiceClearDrain('live');
    const id = `desktop-live-start-${++this.nextRequest}`;
    try {
      return await this.#withComposerAction(async verify => {
        await verify();
        live.commandId = id;
        const request = this.#command('live_start', {}, 'OMP could not start Live voice.', id, 60_000);
        // Audio connection can take a while; admission is settled, so do not
        // hold the composer lock for the whole signaling exchange.
        this.checking = false;
        this.#checkWhenIdle();
        let data;
        try { data = await request; }
        catch (error) {
          const stopped = live.stopRequested;
          const terminalError = live.terminalError;
          const hadTerminal = live.terminalSeen;
          const mapped = error instanceof CommandRejected ? error.message : mapVoiceFailure('live_start', error?.message || '', error?.code);
          live.startPending = false;
          if (hadTerminal) {
            this.#voiceTryIdle('live');
            if (stopped) throw new CommandRejected(VOICE_FAILURE_TEXT.liveStopped);
            if (terminalError) throw new CommandRejected(terminalError);
            if (error instanceof CommandRejected) throw error;
            throw new CommandRejected(mapped);
          }
          if (stopped) throw new CommandRejected(VOICE_FAILURE_TEXT.liveStopped);
          if (mapped === VOICE_FAILURE_TEXT.unsupportedLive || mapped === VOICE_FAILURE_TEXT.busy) {
            // The command was never admitted to a live controller, so no
            // terminal live_end is guaranteed to drain it.
            live.stage = 'idle';
            live.epoch = 0;
            live.terminalSeen = false;
            live.stopRequested = false;
            live.stopPending = false;
            live.commandId = null;
            live.phase = null;
          } else {
            live.stage = 'draining';
            this.#voiceArmDrain('live', VOICE_FAILURE_TEXT.liveStopUnconfirmed);
            if (mapped === VOICE_FAILURE_TEXT.timeout) {
              // The server may still be opening the realtime call. Cancel it.
              try { await this.#command('live_stop', {}, 'OMP could not cancel Live voice.', undefined, 10_000); }
              catch { /* the drain deadline disconnects an uncertain writer */ }
            }
          }
          if (terminalError) throw new CommandRejected(terminalError);
          if (error instanceof CommandRejected) throw error;
          throw new CommandRejected(mapped);
        }
        live.startPending = false;
        if (live.terminalSeen || live.stopRequested || live.epoch !== epoch || live.stage !== 'starting') {
          const terminalError = live.terminalError;
          const stopped = live.stopRequested;
          live.stopPending = false;
          this.#voiceTryIdle('live');
          throw new CommandRejected(terminalError || (stopped ? VOICE_FAILURE_TEXT.liveStopped : VOICE_FAILURE_TEXT.liveStopped));
        }
        live.stage = 'active';
        return { status: 'ready', voice: typeof data?.voice === 'string' ? data.voice.slice(0, 64) : '' };
      });
    } catch (error) {
      if (live.epoch === epoch && live.stage === 'starting' && live.startPending && !live.commandId) {
        live.startPending = false;
        live.stage = 'idle';
        live.epoch = 0;
      }
      throw error instanceof CommandRejected ? error : new CommandRejected(mapVoiceFailure('live_start', error?.message || '', error?.code));
    }
  }

  async stopLive() {
    const live = this._voiceState.live;
    if (live.stage === 'idle') return { status: 'idle' };
    if (live.stopPromise) return live.stopPromise;
    live.stopRequested = true;
    live.stopPending = true;
    const id = `desktop-live-stop-${++this.nextRequest}`;
    live.stopPromise = (async () => {
      try {
        await this.#command('live_stop', {}, 'OMP could not stop Live voice.', id, 10_000);
        live.stopPending = false;
        live.stopPromise = null;
        if (live.terminalSeen) this.#voiceTryIdle('live');
        else {
          live.stage = 'draining';
          this.#voiceArmDrain('live', VOICE_FAILURE_TEXT.liveStopUnconfirmed);
        }
        return { status: 'stopped' };
      } catch {
        live.stopPending = false;
        live.stopPromise = null;
        const message = VOICE_FAILURE_TEXT.liveStopUnconfirmed;
        if (live.terminalSeen) this.#voiceTryIdle('live');
        else {
          live.stage = 'draining';
          this.#voiceArmDrain('live', message);
        }
        // Never leave a possibly live microphone behind an unacknowledged stop.
        this.fail(message);
        void this.stop();
        throw new CommandRejected(message);
      }
    })();
    return live.stopPromise;
  }

  async muteLive(muted) {
    if (typeof muted !== 'boolean') throw new CommandRejected('Choose whether to mute the microphone.');
    const live = this._voiceState.live;
    if (live.stage !== 'active') throw new CommandRejected(VOICE_FAILURE_TEXT.busy);
    let data;
    try {
      data = await this.#command('live_mute', { muted }, 'OMP could not change the microphone mute state.', undefined, 10_000);
    } catch (error) {
      throw error instanceof CommandRejected ? error : new CommandRejected(mapVoiceFailure('live_mute', error?.message || '', error?.code));
    }
    if (typeof data?.muted !== 'boolean') throw new CommandRejected(VOICE_FAILURE_TEXT.unknownLive);
    live.muted = data.muted;
    return { status: 'ready', muted: data.muted };
  }

  dictationIdle() { return this._voiceState.dictation.stage === 'idle'; }

  async startDictation(captureId) {
    if (typeof captureId !== 'string' || !captureId.trim() || captureId.length > 128) {
      throw new CommandRejected('Choose a valid dictation capture id.');
    }
    const live = this._voiceState.live, d = this._voiceState.dictation;
    if (live.stage !== 'idle' || d.stage !== 'idle') throw new CommandRejected(VOICE_FAILURE_TEXT.busy);
    Object.assign(d, {
      stage: 'starting', captureId, transcript: '', startPending: true, stopPending: false,
      terminalSeen: false, terminalError: '', terminalText: '', stopRequested: false, stopPromise: null,
    });
    this.#voiceClearDrain('dictation');
    const id = `desktop-dictation-start-${++this.nextRequest}`;
    try {
      return await this.#withComposerAction(async verify => {
        await verify();
        const request = this.#command('dictation_start', { captureId }, 'OMP could not start Dictation.', id, 600_000);
        this.checking = false;
        this.#checkWhenIdle();
        let data;
        try { data = await request; }
        catch (error) {
          const stopped = d.stopRequested;
          const terminalError = d.terminalError;
          const hadTerminal = d.terminalSeen;
          const mapped = error instanceof CommandRejected ? error.message : mapVoiceFailure('dictation_start', error?.message || '', error?.code);
          d.startPending = false;
          if (hadTerminal) {
            this.#voiceTryIdle('dictation');
            if (stopped) throw new CommandRejected(VOICE_FAILURE_TEXT.dictationStopped);
            if (terminalError) throw new CommandRejected(terminalError);
            if (error instanceof CommandRejected) throw error;
            throw new CommandRejected(mapped);
          }
          if (stopped) throw new CommandRejected(VOICE_FAILURE_TEXT.dictationStopped);
          if (mapped === VOICE_FAILURE_TEXT.unsupportedDictation || mapped === VOICE_FAILURE_TEXT.sttDisabled ||
              mapped === VOICE_FAILURE_TEXT.busy) {
            d.stage = 'idle';
            d.captureId = null;
            d.terminalSeen = false;
            d.stopRequested = false;
            d.stopPending = false;
          } else {
            d.stage = 'draining';
            this.#voiceArmDrain('dictation', VOICE_FAILURE_TEXT.dictationStopUnconfirmed);
          }
          if (error instanceof CommandRejected) throw error;
          throw new CommandRejected(mapped);
        }
        d.startPending = false;
        if (d.terminalSeen || d.stopRequested || d.stage !== 'starting' || d.captureId !== captureId) {
          const terminalError = d.terminalError;
          d.stopPending = false;
          this.#voiceTryIdle('dictation');
          throw new CommandRejected(terminalError || VOICE_FAILURE_TEXT.dictationStopped);
        }
        d.stage = 'active';
        d.recordTimer = setTimeout(() => {
          d.recordTimer = null;
          void this.stopDictation().catch(() => {});
        }, 120_000);
        d.recordTimer.unref?.();
        return { status: 'ready', captureId, ...(typeof data?.captureId === 'string' && data.captureId !== captureId ? {} : {}) };
      });
    } catch (error) {
      if (d.captureId === captureId && d.stage === 'starting' && d.startPending && !d.terminalSeen) {
        d.startPending = false;
        d.stage = 'idle';
        d.captureId = null;
      }
      throw error instanceof CommandRejected ? error : new CommandRejected(mapVoiceFailure('dictation_start', error?.message || '', error?.code));
    }
  }

  async stopDictation() {
    const d = this._voiceState.dictation;
    if (d.stage === 'idle') return { status: 'idle', text: '' };
    if (d.stopPromise) return d.stopPromise;
    d.stopRequested = true;
    d.stopPending = true;
    clearTimeout(d.recordTimer);
    d.recordTimer = null;
    const id = `desktop-dictation-stop-${++this.nextRequest}`;
    d.stopPromise = (async () => {
      try {
        const data = await this.#command('dictation_stop', {}, 'OMP could not stop Dictation.', id, 600_000);
        d.stopPending = false;
        d.stopPromise = null;
        if (d.terminalSeen) this.#voiceTryIdle('dictation');
        else {
          d.stage = 'draining';
          this.#voiceArmDrain('dictation', VOICE_FAILURE_TEXT.dictationStopUnconfirmed);
        }
        return { status: 'ready', text: typeof data?.text === 'string' ? data.text.slice(0, 8192) : '' };
      } catch (error) {
        d.stopPending = false;
        d.stopPromise = null;
        const hadTerminal = d.terminalSeen;
        const terminalError = d.terminalError;
        if (hadTerminal) this.#voiceTryIdle('dictation');
        else {
          d.stage = 'draining';
          this.#voiceArmDrain('dictation', VOICE_FAILURE_TEXT.dictationStopUnconfirmed);
          this.fail(VOICE_FAILURE_TEXT.dictationStopUnconfirmed);
          void this.stop();
        }
        if (hadTerminal && terminalError) throw new CommandRejected(terminalError);
        if (error instanceof CommandRejected) throw error;
        throw new CommandRejected(mapVoiceFailure('dictation_stop', error?.message || '', error?.code));
      }
    })();
    return d.stopPromise;
  }

  async #abortOwnedTurn(turn) {
    if (this.closed || this.stopping) return { status: 'idle' };
    turn.aborting = true;
    this.#interruptTools();
    this.dialogs.cancelAll();
    if (!this.dailyWire) {
      await this.#command('abort', {}, 'OMP could not abort this reply.');
      return { status: 'aborting' };
    }
    const data = await this.#command('abort_and_restore_queue', {}, 'OMP could not abort and restore queued input.');
    const restored = [];
    const steering = Array.isArray(data?.steering) ? data.steering : [];
    const followUp = Array.isArray(data?.followUp) ? data.followUp : [];
    const source = [...steering.slice(0, 8), ...followUp.slice(0, Math.max(0, 8 - steering.length))];
    let truncated = data?.truncated === true || !Array.isArray(data?.steering) || !Array.isArray(data?.followUp) ||
      steering.length + followUp.length > 8;
    const imagesDropped = data?.imagesDropped === true;
    let totalImageBytes = 0;
    for (const item of source) {
      if (!item || typeof item.text !== 'string' || item.text.length > 10000) { truncated = true; continue; }
      const images = [];
      let missingImages = item.missingImages === true || (Array.isArray(item.images) && item.images.length > 4);
      for (const image of Array.isArray(item.images) ? item.images.slice(0, 4) : []) {
        const saved = savedPng(image);
        const bytes = saved ? Buffer.byteLength(saved.data, 'base64') : 0;
        if (saved && totalImageBytes + bytes <= 64 * 1024 * 1024) {
          images.push(saved);
          totalImageBytes += bytes;
        } else missingImages = true;
      }
      restored.push({ text: item.text, images, missingImages });
    }
    return { status: 'aborting', restored, truncated, imagesDropped };
  }

  async abortTurn() {
    if (this.closed || this.stopping) return { status: 'idle' };
    const turn = this.activeTurn;
    if (!turn) return { status: 'idle' };
    if (turn.pendingAdmissions) {
      if (turn.callId || turn.liveEpoch) {
        turn.callAbortPending = true;
        return { status: 'aborting' };
      }
      throw new Error('Wait for OMP to acknowledge the prompt before stopping.');
    }
    return this.#abortOwnedTurn(turn);
  }

 async stop() {
  if (this.stopping) return this.closePromise;
  this.stopping = true;
    this.screenObserver?.close();
    this.echoIds.clear();
    this.dialogs.close();
    this.#interruptTools();
    if (!this.child || this.closed) return;
    if (this.settingsEnabled && !this.child.stdio[3].writableEnded) this.child.stdio[3].end();
    this.closePromise = stopRpcProcess(this.child, { group: process.platform !== 'win32' && this.launch === spawn });
    return this.closePromise;
  }
}

module.exports = { RpcConnection };
