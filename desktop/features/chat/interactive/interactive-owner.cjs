const fs = require('node:fs/promises');
const path = require('node:path');
const { createPtyTransport } = require('./pty-transport.cjs');
const { supportsNativeDesktopFeatures } = require('../../installation/version-compat.cjs');
const { profileArgs } = require('../../workspace/workspace.cjs');
const { readChosenJournal, newSessionDirectory } = require('../../sessions/catalog/omp-metadata.cjs');
const { completeProjectFiles, fileMentions, validateMentionFiles, validateSkillMentions } = require('../../files/file-mentions.cjs');
const { projectUsageState, projectSessionStats, safeName, safeCounterName } = require('../session-info.cjs');
const { displayText } = require('../../tools/tool-feed.cjs');
const { sanitizeAdvisorNotes } = require('../advisor-notes.cjs');
const { validatePngImages, savedImage, MAX_IMAGES } = require('../../attachments/image-input.cjs');
const { GOAL_ACTIONS, parseTokenBudget, normalizeGoalState, sanitizeGuidedGoalArg } = require('./goal-state.cjs');
const { normalizeVibeWorkers, sanitizeWorkerMessage } = require('./vibe-state.cjs');
const { normalizeTodoPhases } = require('../todo-state.cjs');
const { normalizeBtwRecord, formatBtwWithFiles } = require('../btw-state.cjs');
const { sanitizeTurnError } = require('../error-text.cjs');
const { skillInvocation, nativeChatTitle } = require('../composer-commands.cjs');
const { NATIVE_CONTROLS } = require('../assistant-native-control.cjs');
const { MAX_LINE, MAX_IMAGE_LINE, sidebandReader, isImageRequest, validatePromptInput } = require('./sideband-frames.cjs');
const { isInspection, checkedInspection } = require('../assistant-native-inspection.cjs');
const { MODE_NAMES, modeChoice, checkedModeResult, modeFingerprint } = require('../assistant-native-modes.cjs');

const MAX_PENDING = 128;
const BRIDGE = path.join(__dirname, 'bridge.mjs');

function safeChildOutcomes(children) {
  return Array.isArray(children) ? children.slice(0, 64).filter(child =>
    typeof child?.key === 'string' && child.key && child.key.length <= 256 && !/\p{C}/u.test(child.key) &&
    ['running', 'completed', 'failed', 'cancelled'].includes(child.status)).map(child => ({
      key: child.key,
      name: displayText(typeof child.name === 'string' ? child.name.slice(0, 120) : child.key),
      status: child.status,
      ...(Number.isFinite(child.durationMs) && child.durationMs >= 0 && { durationMs: child.durationMs }),
    })) : [];
}

function safeTurn(update) {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return null;
  if (update.kind === 'queue-ready') return { kind: 'queue-ready' };
  if (update.kind === 'btw-delta' && typeof update.recordId === 'string' && typeof update.delta === 'string') {
    return { kind: 'btw-delta', recordId: update.recordId.slice(0, 128), delta: update.delta.slice(0, 16384) };
  }
  if (update.kind === 'btw-record' && update.record) {
    const rec = normalizeBtwRecord(update.record, update.inject);
    return rec ? { kind: 'btw-record', record: rec } : null;
  }
  if (update.kind === 'phase' && (update.phase === null || ['waiting', 'working', 'reasoning', 'responding'].includes(update.phase)))
    return { kind: 'phase', phase: update.phase };
  if (update.kind === 'advisor') {
    const notes = sanitizeAdvisorNotes(update.notes);
    return notes ? { kind: 'advisor', notes } : null;
  }
  if (update.kind === 'child-outcomes') {
    const children = safeChildOutcomes(update.children);
    return children.length ? { kind: 'child-outcomes', children } : null;
  }
  if (update.kind === 'user' || update.kind === 'message' || update.kind === 'delta') {
    if (typeof update.messageId !== 'string' || update.messageId.length > 256 ||
        typeof update.text !== 'string') return null;
    if (update.kind === 'user' && update.skill === true) {
      const blocks = Array.isArray(update.images) ? update.images.slice(0, MAX_IMAGES) : [];
      const images = blocks.filter(record).map(savedImage).filter(Boolean);
      const omitted = Number.isSafeInteger(update.unavailableAttachments) ? Math.max(0, Math.min(100, update.unavailableAttachments)) : 0;
      return { kind: 'user', messageId: update.messageId, text: displayText(update.text.slice(0, 10000)), images,
        unavailableAttachments: omitted + blocks.length - images.length };
    }
    return { kind: update.kind, messageId: update.messageId,
      text: update.text.slice(0, update.kind === 'user' ? 10000 : 200000),
      ...(update.phase === 'responding' && { phase: 'responding' }) };
  }
  if (update.kind === 'tool') {
    if (typeof update.toolCallId !== 'string' || update.toolCallId.length > 256 ||
        typeof update.name !== 'string' || !['requested', 'running', 'completed', 'denied', 'failed', 'interrupted'].includes(update.state)) return null;
    const safe = { kind: 'tool', toolCallId: update.toolCallId, name: update.name.slice(0, 120), state: update.state };
    if (typeof update.intent === 'string' && update.intent.length <= 160 &&
        !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(update.intent))
      safe.intent = update.intent;
    for (const key of ['argumentsText', 'resultText']) {
      if (typeof update[key] === 'string') safe[key] = update[key].slice(0, 4096);
    }
    if (typeof update.primaryTarget === 'string') safe.primaryTarget = update.primaryTarget.slice(0, 160);
    if (typeof update.progress === 'string') safe.progress = update.progress.slice(0, 160);
    if (['task', 'wait'].includes(safe.name) && Array.isArray(update.children))
      safe.children = safeChildOutcomes(update.children);
    const changes = update.editChanges;
    if (record(changes) && ['proposed', 'applied'].includes(changes.kind)) {
      safe.editChanges = {
        kind: changes.kind,
        ...(Array.isArray(changes.files) && { files: changes.files.slice(0, 8).filter(file =>
          record(file) && typeof file.path === 'string' && typeof file.diff === 'string')
          .map(file => ({ path: file.path.slice(0, 4096), diff: file.diff.slice(0, 4096) })) }),
        ...(changes.truncated === true && { truncated: true }),
      };
    }
    return safe;
  }
  if (update.kind === 'result' && ['completed', 'error', 'interrupted'].includes(update.status))
    return { kind: 'result', status: update.status, settled: update.settled === true,
      ...(update.status === 'error' && { errorHint: sanitizeTurnError(update.errorHint, 600) || 'OMP reply failed.' }) };
  return null;
}

function record(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function validReview(review) {
  return record(review) && typeof review.reviewId === 'string' && typeof review.title === 'string' &&
    typeof review.content === 'string' && Array.isArray(review.options) &&
    review.options.every(option => record(option) && typeof option.id === 'string' &&
      typeof option.label === 'string' && typeof option.enabled === 'boolean');
}
function safeReview(review) {
  if (!validReview(review)) return null;
  return {
    reviewId: review.reviewId, title: review.title.slice(0, 300), content: review.content.slice(0, 200000),
    options: review.options.slice(0, 16).map(option => ({
      id: option.id.slice(0, 80), label: option.label.slice(0, 160), enabled: option.enabled,
      ...(typeof option.reason === 'string' ? { reason: option.reason.slice(0, 500) } : {}),
      ...(Array.isArray(option.roleTiers) ? { roleTiers: option.roleTiers.filter(x => typeof x === 'string').slice(0, 16) } : {}),
    })),
  };
}

function createInteractiveOwner({
  executable, selection, resume, newSession = false, version, env = process.env, extensionEntry, browserExtension,
  transportFactory = createPtyTransport, isOwner = () => true, validateIdentity = async () => false,
  onEvent = () => {}, onTurn = () => {}, onTerminal = () => {}, onClose = () => {}, showForm,
}) {
  if (!path.isAbsolute(executable)) throw new TypeError('The installed OMP executable must be absolute.');
  if (resume && newSession) throw new Error('Choose either an existing journal or an explicitly new chat.');
  if (!resume && !newSession) throw new Error('Interactive OMP requires an explicitly selected new chat or verified resume.');
  if (typeof isOwner !== 'function' || typeof validateIdentity !== 'function') throw new TypeError('Host ownership validators are required.');
  let transport, startingTransport, started = false, closed = false, identity, sessionId, sessionFile, cwd, effectiveProfile;
  let pendingReview = null, reviewBusy = false, nextId = 0, nextUserMessage = 0, freshApproval;
  let activeTurn = false, composerBusy = false;
  let journalCheck = Promise.resolve(), awaitingJournal = false;
  let resolveSession, rejectSession;
  const sessionReady = new Promise((resolve, reject) => { resolveSession = resolve; rejectSession = reject; });
  sessionReady.catch(() => {});
  const requests = new Map();
  const emit = (type, fields = {}) => { if (!closed && isOwner()) onEvent({ type, ...fields }); };
  const outputStreams = [];
  let question, revisingReviewId;
  function dismissQuestion() {
    if (!question) return;
    const { controller, id } = question;
    question = undefined;
    controller.abort();
    emit('question', { id, active: false });
  }

  async function deliverQuestion(entry) {
    if (entry !== question || entry.sending) return false;
    entry.sending = true;
    emit('question', { id: entry.id, active: true, state: 'sending' });
    try {
      await requireVerified();
      if (entry !== question || entry.sessionId !== sessionId || entry.file !== sessionFile) return false;
      const result = await request('answerAskForm', { id: entry.id, sessionId, data: entry.data });
      if (result?.status !== 'answered') return false;
      if (entry === question) dismissQuestion();
      return true;
    } catch {
      return false;
    } finally {
      entry.sending = false;
      if (entry === question) {
        entry.failed = true;
        emit('question', { id: entry.id, active: true, state: 'failed', cancelling: !entry.data });
      }
    }
  }

  async function recoverQuestion(id, action) {
    const entry = question;
    if (!entry?.failed || entry.id !== id || entry.sending || !['retry', 'cancel'].includes(action)) return false;
    if (action === 'cancel') entry.data = undefined;
    return deliverQuestion(entry);
  }

  async function presentQuestion(id, html) {
    if (question?.id === id) return;
    if (question) throw new Error('Another question is pending.');
    const controller = new AbortController();
    const entry = { id, controller, sessionId, file: sessionFile };
    question = entry;
    try {
      if (html && showForm && sessionId && isOwner()) {
        const result = await showForm({ id, html, signal: controller.signal });
        entry.data = result?.data;
      }
    } finally {
      if (entry === question) await deliverQuestion(entry);
    }
  }
  function projectUserMessage(text, { steered = false, images = [] } = {}) {
    onTurn({
      kind: 'user',
      messageId: `interactive-user-${++nextUserMessage}`,
      text,
      ...(steered && { steered: true }),
      ...(images.length > 0 && { images }),
    });
  }

  function writeMessage(message) {
    if (!transport || closed || !isOwner()) return false;
    const line = JSON.stringify(message) + '\n';
    const limit = isImageRequest(message) ? MAX_IMAGE_LINE : MAX_LINE;
    return Buffer.byteLength(line) <= limit && transport.writeSideband(line, limit);
  }
  function receiveMessage(message) {
    if (!record(message) || typeof message.type !== 'string') return;
    if (message.type === 'response' && Number.isSafeInteger(message.id)) {
      const pending = requests.get(message.id);
      if (pending) {
        if (['invokeComposerSkill', 'startCodeReview'].includes(pending.method) && message.result?.status === 'admitted') activeTurn = true;
        requests.delete(message.id);
        pending.resolve(message.result);
      }
      return;
    }
    if (message.type === 'subagents' && message.sessionId === sessionId && Array.isArray(message.children)) {
      const children = message.children.slice(0, 64).filter(child =>
        record(child) && typeof child.token === 'string' && child.token.length <= 300 &&
        typeof child.task === 'string' && child.task.length <= 1000 &&
        typeof child.status === 'string' && child.status.length <= 64 &&
        typeof child.name === 'string' && child.name.length <= 120)
        .map(child => {
          const value = child.progress;
          const progress = record(value) ? {
            ...(typeof value.text === 'string' && { text: displayText(value.text.slice(0, 1000)) }),
            ...(typeof value.message === 'string' && !value.text &&
              { text: displayText(value.message.slice(0, 1000)) }),
            ...(Number.isFinite(value.completed) && { completed: value.completed }),
            ...(Number.isFinite(value.total) && { total: value.total }),
          } : typeof value === 'string' ? { text: displayText(value.slice(0, 1000)) } : null;
          return {
            token: child.token, ...(typeof child.key === 'string' && child.key.length <= 256 && { key: child.key }),
            task: displayText(child.task), status: child.status, name: displayText(child.name),
            progress: progress && Object.keys(progress).length ? progress : null,
            result: displayText(typeof child.result === 'string' ? child.result.slice(0, 4000) : ''),
            transcriptAvailable: false, canSteer: false, canStop: false,
          };
        });
      emit('subagents', { sessionId, children });
      return;
    }
    if (message.type === 'plan_review_requested') {
      const review = safeReview(message.review);
      if (review && (!message.sessionId || !sessionId || message.sessionId === sessionId)) {
        pendingReview = review;
        revisingReviewId = undefined;
        emit('plan_review_requested', { review });
      }
      return;
    }
    if (message.type === 'plan_review_receipt') {
      const receipt = message.receipt;
      if (record(receipt) && typeof receipt.recordId === 'string' && receipt.recordId.length <= 300 &&
          typeof receipt.reviewId === 'string' && ['preview', 'decision'].includes(receipt.kind) &&
          typeof receipt.content === 'string' && receipt.content.length <= 200000 &&
          (!message.sessionId || !sessionId || message.sessionId === sessionId)) {
        emit('plan_review_receipt', { receipt });
      }
      return;
    }
    if (message.type === 'plan_review_resolved') {
      if (pendingReview && message.reviewId !== pendingReview.reviewId) return;
      const choice = typeof message.choice === 'string' ? message.choice : null;
      if (choice === 'refine') revisingReviewId = message.reviewId;
      if (choice !== 'save') pendingReview = null;
      emit('plan_review_resolved', { reviewId: message.reviewId, choice, status: 'resolved' });
      return;
    }
    if (message.type === 'ask_form' && typeof message.id === 'string' && message.id.length <= 256) {
      const html = typeof message.html === 'string' && Buffer.byteLength(message.html) <= 128 * 1024 ? message.html : null;
      void presentQuestion(message.id, html).catch(() => emit('bridge-error', { message: 'Could not display the OMP question.' }));
      return;
    }
    if (message.type === 'ask_form_closed') {
      if (question?.id === message.id) dismissQuestion();
      return;
    }
    if (message.type === 'session' && typeof message.sessionId === 'string' && typeof message.sessionFile === 'string') {
      if (sessionId && sessionId !== message.sessionId) dismissQuestion();
      journalCheck = journalCheck.then(async () => {
        if (closed || !isOwner() || !identity) return;
        try {
          let header;
          try {
            const stat = await fs.lstat(message.sessionFile);
            if (stat.isFile() && !stat.isSymbolicLink()) header = await readChosenJournal(message.sessionFile, version);
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          const previous = sessionId && sessionFile ? { sessionId, sessionFile } : null;
          const changed = previous && (previous.sessionId !== message.sessionId || previous.sessionFile !== message.sessionFile);
          const approvedFresh = changed && freshApproval?.sessionId === previous.sessionId &&
            freshApproval.sessionFile === previous.sessionFile;
          if (!header && approvedFresh && !message.settled &&
              path.dirname(message.sessionFile) === path.dirname(previous.sessionFile) &&
              path.basename(message.sessionFile).endsWith(`_${message.sessionId}.jsonl`)) {
            awaitingJournal = true;
            return;
          }
          if (!header && !changed && identity.newSession && path.isAbsolute(message.sessionFile) &&
              path.dirname(message.sessionFile) === identity.sessionDir && message.sessionId) {
            const provisional = {
              newSession: true, id: message.sessionId, path: message.sessionFile,
              sessionId: message.sessionId, sessionFile: message.sessionFile, cwd,
              profile: effectiveProfile, sessionDir: identity.sessionDir, version,
            };
            if (!await validateIdentity(provisional)) throw new Error('The new OMP session could not be verified.');
            sessionId = message.sessionId;
            sessionFile = message.sessionFile;
            identity = provisional;
            emit('session', { status: 'provisional', sessionId, sessionFile, cwd, identity });
            resolveSession({ sessionId, sessionFile, cwd, identity });
            return;
          }
          if (!header || header.status !== 'ready' || header.id !== message.sessionId || header.cwd !== cwd) {
            throw new Error('The interactive OMP journal could not be verified.');
          }
          if (!changed && identity.identity && header.identity !== identity.identity)
            throw new Error('The interactive OMP journal was replaced.');
          if (!changed && identity.sessionId === message.sessionId && header.identity === identity.identity) {
            resolveSession({ sessionId, sessionFile, identity });
            return;
          }
          const continuationOf = header.continuationOf;
          const parentSession = header.parentSession;
          if (changed && continuationOf !== previous.sessionId && parentSession !== previous.sessionId && !approvedFresh) {
            identity = null; sessionId = undefined; sessionFile = undefined;
            emit('session', { status: 'identity-changed', previous, sessionId: message.sessionId, sessionFile: message.sessionFile });
            return;
          }
          const wasProvisional = identity?.newSession && sessionId === message.sessionId && sessionFile === message.sessionFile;
          const actual = {
            id: message.sessionId, path: message.sessionFile, sessionId: message.sessionId,
            sessionFile: message.sessionFile, identity: header.identity, cwd, profile: effectiveProfile, version,
            ...(continuationOf ? { continuationOf } : {}),
            ...(parentSession ? { parentSession } : {}),
          };
          if (!await validateIdentity(actual)) throw new Error('The interactive OMP session identity changed.');
          if (closed || !isOwner()) return;
          awaitingJournal = false;
          sessionId = message.sessionId;
          sessionFile = message.sessionFile;
          identity = actual;
          if (changed) {
            if (approvedFresh) freshApproval = undefined;
            emit('session', { status: approvedFresh ? 'plan-fresh' : 'continued',
              previous, sessionId, sessionFile, cwd, identity, continuationOf, parentSession });
          }
          else if (wasProvisional) emit('session', { status: 'materialized', sessionId, sessionFile, cwd, identity });
          else resolveSession({ sessionId, sessionFile, cwd, identity });
        } catch {
          identity = null;
          awaitingJournal = false;
          emit('session', { status: 'identity-changed' });
          rejectSession(new Error('The interactive OMP session identity could not be verified.'));
        }
      });
      return;
    }
    if (message.type === 'mode' && ['tools', 'plan', 'goal', 'vibe'].includes(message.mode)) {
      const goal = normalizeGoalState(message.goal);
      emit('mode', {
        mode: message.mode,
        vibe: message.vibe === true || message.mode === 'vibe',
        ...(message.mode === 'goal' && typeof message.objective === 'string' && { objective: message.objective.slice(0, 10000) }),
        ...(goal && { goal }),
      });
    }
    if (message.type === 'vibe_workers' && Array.isArray(message.workers)) {
      if (!message.sessionId || message.sessionId === sessionId) {
        onTurn({ kind: 'vibe-workers', workers: normalizeVibeWorkers(message.workers) });
      }
    }
    if (message.type === 'todo' && Array.isArray(message.phases)) {
      if (!message.sessionId || message.sessionId === sessionId) {
        onTurn({ kind: 'todo', phases: normalizeTodoPhases(message.phases) });
      }
    }
    if (message.type === 'goal') {
      emit('goal', { goal: normalizeGoalState(message.goal) });
    }
    if (message.type === 'turn' && record(message.update)) {
      const update = safeTurn(message.update);
      if (update) {
        if (!['child-outcomes', 'advisor', 'queue-ready', 'btw-delta', 'btw-record'].includes(update.kind))
          activeTurn = update.kind !== 'result' || !update.settled;
        if (update.kind === 'result' && update.settled) dismissQuestion();
        onTurn(update);
        if (update.kind === 'result' && update.settled && revisingReviewId) {
          const reviewId = revisingReviewId;
          revisingReviewId = undefined;
          emit('plan_review_failed', { reviewId, status: update.status });
        }
      }
    }
  }
  const consumeSideband = sidebandReader(frame => frame.type === 'turn' && frame.update?.kind === 'user' &&
    frame.update.skill === true, receiveMessage);
  function request(method, args = {}, timeout = 12000) {
    if (closed || !started || !isOwner()) return Promise.reject(new Error('The interactive OMP owner is no longer current.'));
    if (requests.size >= MAX_PENDING) return Promise.reject(new Error('Too many pending OMP bridge requests.'));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { requests.delete(id); reject(new Error('OMP did not respond to the bridge request.')); }, timeout);
      timer.unref?.();
      requests.set(id, { method, resolve: value => { clearTimeout(timer); resolve(value); }, reject });
      if (!writeMessage({ type: 'request', id, method, args })) {
        clearTimeout(timer); requests.delete(id); reject(new Error('OMP bridge is unavailable.'));
      }
    });
  }
  async function requireVerified() {
    await journalCheck;
    if (!started || closed || !isOwner() || !identity || awaitingJournal)
      throw new Error('Interactive OMP is not the current verified writer.');
    const expected = identity;
    if (!await validateIdentity(expected) || identity !== expected || !isOwner() || closed)
      throw new Error('The interactive OMP session identity changed; return to preview and retry.');
  }
  async function completeFiles(query) {
    await requireVerified();
    const expected = sessionId;
    const result = await completeProjectFiles({ cwd, query });
    await requireVerified();
    return expected === sessionId ? result : { status: 'unavailable' };
  }
  async function verifyResume(scope) {
    const file = scope.path || scope.sessionFile;
    const id = scope.id || scope.sessionId;
    if (typeof id !== 'string' || !id || typeof file !== 'string' || !path.isAbsolute(file) ||
        typeof scope.identity !== 'string' || !scope.identity) throw new Error('The existing OMP journal identity is incomplete.');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('The selected OMP journal could not be verified.');
    const header = await readChosenJournal(file, version);
    if (header.status !== 'ready' || header.id !== id || header.cwd !== scope.cwd || header.identity !== scope.identity ||
        !await validateIdentity(scope)) throw new Error('The selected OMP journal could not be verified.');
    return { id, path: file, identity: scope.identity, cwd: scope.cwd, profile: scope.profile, version };
  }
  async function start({ rows = 24, cols = 80 } = {}) {
    if (started || closed) throw new Error('Interactive OMP owner can only be started once.');
    const scope = resume || selection;
    if (!path.isAbsolute(scope?.cwd || '')) throw new Error('A host-selected project directory is required.');
    cwd = await fs.realpath(scope.cwd);
    if (!(await fs.stat(cwd)).isDirectory()) throw new Error('A host-selected project directory is required.');
    const args = [...profileArgs(scope.profile)];
    effectiveProfile = scope.profile;
    if (resume) {
      const verified = await verifyResume({ ...resume, cwd });
      sessionId = verified.id; sessionFile = verified.path; identity = verified;
      args.push('--resume', verified.path);
    } else {
      const fresh = await newSessionDirectory({ cwd, profile: scope.profile, version, env });
      effectiveProfile = fresh.profile;
      args.push('--session-dir', fresh.directory);
      identity = { newSession: true, cwd, profile: effectiveProfile, version, sessionDir: fresh.directory };
    }
    if (selection?.mode === 'text') args.push('--no-tools');
    else {
      args.push('--extension', extensionEntry || BRIDGE);
      if (browserExtension) args.push('--extension', browserExtension);
    }
    if (closed || !isOwner()) throw new Error('Interactive OMP opening was cancelled.');
    startingTransport = Promise.resolve(transportFactory({ executable, cwd, args, env, rows, cols }));
    transport = await startingTransport;
    if (closed || !isOwner()) {
      await transport.close();
      throw new Error('Interactive OMP opening was cancelled.');
    }
    const failTransport = () => {
      if (closed) return;
      dismissQuestion();
      emit('bridge-error', { message: 'Interactive OMP connection failed.' });
      rejectSession(new Error('Interactive OMP connection failed before session verification.'));
      for (const pending of requests.values()) pending.reject(new Error('Interactive OMP connection failed.'));
      requests.clear();
      void transport.close();
    };
    transport.writeFailure?.then(failure => {
      if (failure) failTransport();
    });
    transport.sideband.on('error', failTransport);
    outputStreams.push(transport.stdout, transport.stderr);
    for (const stream of outputStreams) {
      stream.on('error', failTransport);
      stream.on('data', data => {
        if (!closed && isOwner() && onTerminal(Buffer.from(data)) === false) stream.pause();
      });
    }
    transport.sideband.on('data', consumeSideband);
    started = true;
    transport.exited.then(result => {
      if (closed) return;
      dismissQuestion();
      emit('closed', { code: result.code, signal: result.signal });
      closed = true;
      rejectSession(new Error('Interactive OMP closed before session verification.'));
      for (const pending of requests.values()) pending.reject(new Error('Interactive OMP closed.'));
      requests.clear();
      onClose({ code: result.code, signal: result.signal });
    }, () => {
      if (closed) return;
      dismissQuestion();
      emit('closed', { code: null });
      closed = true;
      rejectSession(new Error('Interactive OMP closed before session verification.'));
      onClose({ code: null });
    });
    writeMessage({ type: 'host-ready', sessionId, sessionFile });
    if (selection?.mode !== 'text') {
      await Promise.race([
        sessionReady,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('OMP did not establish a verifiable session identity.')), 20000);
          timer.unref?.();
        }),
      ]);
    }
    const modeResult = selection?.mode === 'text' ? null : await request('getMode').catch(() => null);
    const options = selection?.mode === 'text' ? null : await getChatOptions({ query: '', view: 'summary' }).catch(() => null);
    return { status: 'ready', sessionId, sessionFile, cwd, mode: 'interactive',
      activeMode: modeResult?.mode || 'tools', activeObjective: modeResult?.objective,
      model: options?.current ? `${options.current.provider}/${options.current.id}` : undefined,
      effort: options?.effort, interactive: true, bridgeAvailable: selection?.mode !== 'text', identity };
  }
  async function send(text, images = []) {
    await requireVerified();
    if (composerBusy) return { status: 'refused', message: 'Enter a plain message or choose an available composer command.' };
    let validated;
    try { validated = validatePromptInput(text, images); }
    catch (error) { return { status: 'refused', message: error.message }; }
    if (validated.text.trim() && /^[\/!$^]/u.test(validated.text.trimStart()))
      return { status: 'refused', message: 'Enter a plain message or choose an available composer command.' };
    const mentions = fileMentions(validated.text);
    if (mentions.length) {
      const expected = sessionId;
      await validateMentionFiles(cwd, mentions);
      await requireVerified();
      if (expected !== sessionId) return { status: 'refused', message: 'The selected chat changed.' };
      if (composerBusy) return { status: 'refused', message: 'Enter a plain message or choose an available composer command.' };
    }
    const timeout = validated.images.length > 0 ? 30000 : 12000;
    let result;
    try { result = await request('send', validated, timeout); }
    catch { return { status: 'uncertain', message: 'OMP did not confirm the message.' }; }
    if (record(result) && result.status === 'admitted') projectUserMessage(validated.text, { images: validated.images });
    return record(result) ? result : { status: 'uncertain', message: 'OMP did not confirm the message.' };
  }
  async function sendAssistantPrompt(text, expectedMode, admission) {
    if (!['tools','plan'].includes(expectedMode) || typeof admission !== 'function')
      return { status:'refused', message:'This native mode is not remotely tracked.' };
    let validated;
    try { validated=validatePromptInput(text,[]); }
    catch (error) { return {status:'refused',message:error.message}; }
    if (/^[\/!$^]/u.test(validated.text.trimStart())) return {status:'refused',message:'Enter a plain message.'};
    return withComposerAction(async (expected,verify)=>{
      if (!admission()) return {status:'stale'};
      const mentions=fileMentions(validated.text);
      if (mentions.length) await validateMentionFiles(cwd,mentions);
      await verify();
      if (!admission() || expected.sessionId!==sessionId || expected.sessionFile!==sessionFile)
        return {status:'stale'};
      let result;
      try {
        result=await request('sendAssistantPrompt',{...expected,expectedMode,text:validated.text});
      } catch {
        return {status:'uncertain',message:'OMP did not confirm the message. Check the chat before retrying.'};
      }
      if(record(result) && result.status==='admitted') projectUserMessage(validated.text,{images:[]});
      return record(result)?result:{status:'uncertain',message:'OMP did not confirm the message.'};
    });
  }
  async function steer(text, images = []) {
    await requireVerified();
    if (composerBusy) return { status: 'refused', message: 'Enter a message to steer this turn.' };
    let validated;
    try { validated = validatePromptInput(text, images); }
    catch (error) { return { status: 'refused', message: error.message }; }
    const mentions = fileMentions(validated.text);
    if (mentions.length) {
      const expected = sessionId;
      await validateMentionFiles(cwd, mentions);
      await requireVerified();
      if (expected !== sessionId) return { status: 'refused', message: 'The selected chat changed.' };
      if (composerBusy) return { status: 'refused', message: 'Enter a message to steer this turn.' };
    }
    const timeout = validated.images.length > 0 ? 30000 : 12000;
    let result;
    try { result = await request('steer', validated, timeout); }
    catch { return { status: 'uncertain', message: 'OMP did not confirm the steer message.' }; }
    if (record(result) && result.status === 'admitted') projectUserMessage(validated.text, { steered: true, images: validated.images });
    return record(result) ? result : { status: 'uncertain', message: 'OMP did not confirm the steer message.' };
  }
  async function enterPlan(text, images = []) {
    await requireVerified();
    if (pendingReview || reviewBusy) return { status: 'refused', message: 'Resolve the current plan review before starting another plan.' };
    if (composerBusy) return { status: 'refused', message: 'Wait for this chat’s current command to finish.' };
    let validated;
    try { validated = validatePromptInput(text, images); }
    catch (error) { return { status: 'refused', message: error.message }; }
    const mentions = fileMentions(validated.text);
    if (mentions.length) {
      const expected = sessionId;
      await validateMentionFiles(cwd, mentions);
      await requireVerified();
      if (expected !== sessionId) return { status: 'refused', message: 'The selected chat changed.' };
      if (pendingReview || reviewBusy) return { status: 'refused', message: 'Resolve the current plan review before starting another plan.' };
      if (composerBusy) return { status: 'refused', message: 'Wait for this chat’s current command to finish.' };
    }
    const timeout = validated.images.length > 0 ? 30000 : 12000;
    let result;
    try { result = await request('enterPlan', validated, timeout); }
    catch { return { status: 'uncertain', message: 'OMP did not confirm Plan mode.' }; }
    if (record(result) && result.status === 'admitted') projectUserMessage(validated.text, { images: validated.images });
    return record(result) ? result : { status: 'uncertain', message: 'OMP did not confirm Plan mode.' };
  }
  async function setMode(mode, action, objective, tokenBudget, admission = null) {
    await requireVerified();
    const needsObjective = mode === 'goal' && (action === 'enter' || action === 'edit');
    const parsedBudget = mode === 'goal' ? parseTokenBudget(tokenBudget) : undefined;
    if (!['plan', 'goal', 'vibe'].includes(mode) ||
        (mode === 'plan' || mode === 'vibe' ? !['enter', 'exit'].includes(action) : !GOAL_ACTIONS.has(action)) ||
        (needsObjective && (typeof objective !== 'string' || !objective.trim())) ||
        parsedBudget === null)
      return { status: 'refused', message: 'That OMP mode change is unavailable.' };
    if ((action === 'enter' || action === 'edit') && (pendingReview || reviewBusy))
      return { status: 'refused', message: 'Resolve the current plan review before changing modes.' };
    if (admission && !admission()) return {status:'stale'};
    const result = await request('setMode', {
      mode, action,
      ...(needsObjective ? { objective: objective.trim() } : {}),
      ...(parsedBudget !== undefined ? { tokenBudget: parsedBudget } : {}),
    });
    if (record(result) && result.goal) result.goal = normalizeGoalState(result.goal);
    return record(result) ? result : { status: 'uncertain', message: 'OMP did not confirm the mode change.' };
  }
  async function autoresearch(action, objective = '') {
    await requireVerified();
    return request('autoresearch', { sessionId, sessionFile, cwd, action, objective }, 30000);
  }
  async function startGuidedGoal(roughObjective = '') {
    await requireVerified();
    if (activeTurn || pendingReview || reviewBusy)
      return { status: 'refused', message: 'Wait for the current turn or plan review to settle before starting Guided Goal.' };
    const currentMode = await request('getMode').catch(() => null);
    if (currentMode?.mode === 'goal' || currentMode?.goal?.status === 'active' || currentMode?.goal?.status === 'paused')
      return { status: 'refused', message: 'Drop the existing goal before starting Guided Goal.' };
    if (currentMode?.mode === 'plan')
      return { status: 'refused', message: 'Exit Plan mode before starting Guided Goal.' };
    const cleaned = sanitizeGuidedGoalArg(roughObjective);
    const command = cleaned ? `/guided-goal ${cleaned}\r` : '/guided-goal\r';
    if (!transport || !started || closed || !isOwner())
      return { status: 'refused', message: 'The interactive OMP owner is unavailable.' };
    const ok = transport.write(command);
    return ok ? { status: 'started' } : { status: 'refused', message: 'Could not send /guided-goal to OMP.' };
  }
  async function getChatOptions(query = '') {
    await requireVerified();
    const expected = sessionId;
    const result = await request('getChatOptions', { query });
    await requireVerified();
    return sessionId === expected ? result : { status: 'unavailable', message: 'The chat changed. Reopen the picker.' };
  }
  async function inspectAssistantMode(name) {
    if(!MODE_NAMES.includes(name)) return {status:'unavailable'};
    await requireVerified();
    const expected={sessionId,sessionFile,cwd};
    const result=await request('inspectAssistantMode',{...expected,name});
    await requireVerified();
    return sessionId===expected.sessionId&&sessionFile===expected.sessionFile?checkedModeResult(result):{status:'stale'};
  }
  function changeAssistantMode(name,choice,admission=null,prior=null) {
    const selected=modeChoice(name,choice);
    if(!selected) return {status:'refused'};
    return withComposerAction(async(expected,verify)=>{
      if(!identity?.identity) return {status:'unfiled'};
      if(admission&&!admission()) return {status:'stale'};
      const original=identity.identity;
      const before=checkedModeResult(await request('inspectAssistantMode',{...expected,name}));
      if(before.status!=='ready') return before;
      const fingerprint=modeFingerprint(before);
      if(prior && modeFingerprint(prior)!==fingerprint) return {status:'stale'};
      await verify();
      if(admission&&!admission()) return {status:'stale'};
      const result=checkedModeResult(await request('changeAssistantMode',{...expected,name,choice:selected,expected:fingerprint}));
      await verify();
      return sessionId===expected.sessionId&&sessionFile===expected.sessionFile&&identity?.identity===original?
        result:{status:'unconfirmed'};
    });
  }
  async function inspectAssistantCommand(name) {
    if (!isInspection(name)) return { status:'unavailable' };
    await requireVerified();
    const expected = {sessionId,sessionFile,cwd};
    const result = await request('inspectAssistantCommand',{...expected,name});
    await requireVerified();
    return sessionId === expected.sessionId && sessionFile === expected.sessionFile ?
      checkedInspection(name,result) : {status:'unavailable'};
  }
  async function listAssistantCommands(page) {
    await requireVerified();
    const expected = { sessionId, sessionFile, cwd };
    const result = await request('listAssistantCommands', { ...expected, page });
    await requireVerified();
    return sessionId === expected.sessionId && sessionFile === expected.sessionFile ? result : { status: 'unavailable' };
  }
  async function listComposerSkills() {
    if (!supportsNativeDesktopFeatures(version)) return { status: 'unavailable' };
    await requireVerified();
    const expected = { sessionId, sessionFile, cwd };
    const result = await request('listComposerSkills', expected);
    await requireVerified();
    return sessionId === expected.sessionId && sessionFile === expected.sessionFile ? result : { status: 'unavailable' };
  }
  async function withComposerAction(action) {
    if (!supportsNativeDesktopFeatures(version)) throw new Error('This chat cannot verify composer commands.');
    const check = () => {
      if (activeTurn || question || pendingReview || reviewBusy)
        throw new Error('Wait for this chat’s reply or question to settle.');
    };
    check();
    if (composerBusy) throw new Error('Wait for this chat’s current command to finish.');
    composerBusy = true;
    const verify = async () => {
      await requireVerified();
      check();
    };
    try {
      await verify();
      return await action({ sessionId, sessionFile, cwd }, verify);
    } finally { composerBusy = false; }
  }
  async function invokeComposerSkill(name, args, images) {
    skillInvocation(name, args);
    const validated = validatePngImages(images);
    return withComposerAction(async (expected, verify) => {
      await validateSkillMentions(cwd, args);
      await verify();
      if (expected.sessionId !== sessionId || expected.sessionFile !== sessionFile)
        throw new Error('This chat changed. Reopen it before retrying.');
      try {
        return await request('invokeComposerSkill', { ...expected, name, args, images: validated }, 30000);
      } catch {
        return { status: 'uncertain', message: 'OMP did not confirm the skill. Check the chat before retrying.' };
      }
    });
  }
  function listCodeReviewTargets(kind) {
    if (!['uncommitted', 'base', 'commit'].includes(kind)) return { status: 'refused' };
    return withComposerAction(expected => request('listCodeReviewTargets', { ...expected, kind, deadline: Date.now() + 18000 }, 20000));
  }
  function startCodeReview(kind, target) {
    if (!['uncommitted', 'base', 'commit'].includes(kind) ||
        (kind === 'uncommitted' ? target !== undefined :
          typeof target !== 'string' || !target || target.length > 512 || /[\u0000-\u001f\u007f-\u009f]/u.test(target)))
      return { status: 'refused', message: 'Choose an offered review target.' };
    return withComposerAction(async expected => {
      let result;
      try { result = await request('startCodeReview', { ...expected, kind, target, deadline: Date.now() + 25000 }, 30000); }
      catch { return { status: 'uncertain', message: 'OMP did not confirm the review. Check this chat before retrying.' }; }
      if (!record(result)) return { status: 'uncertain', message: 'OMP did not confirm the review.' };
      if (result.status === 'admitted') projectUserMessage(kind === 'uncommitted' ? 'Code review · Uncommitted changes' :
        'Code review · ' + (kind === 'base' ? 'Base branch: ' : 'Commit: ') + target);
      return result;
    });
  }
  async function composerExtendedContext(action, admission = null) {
    if (!supportsNativeDesktopFeatures(version) || !['read', 'status', 'on', 'off'].includes(action))
      return { status: 'unavailable' };
    const perform = async expected => {
      if (admission && !admission()) return {status:'stale'};
      const result = await request('composerExtendedContext', { ...expected, action });
      await requireVerified();
      if (sessionId !== expected.sessionId || sessionFile !== expected.sessionFile) return { status: 'unavailable' };
      return result;
    };
    if (action !== 'read') return withComposerAction(perform);
    await requireVerified();
    return perform({ sessionId, sessionFile, cwd });
  }
  function controlAssistantCommand(name, payload, admission = null) {
    if (!NATIVE_CONTROLS.includes(name) || !['inspect','run'].includes(payload?.action)) return {status:'unavailable'};
    return withComposerAction(async (expected, verify) => {
      if (!identity?.identity) return {status:'unfiled'};
      if (admission && !admission()) return {status:'stale'};
      const original=identity.identity;
      const result=await request('assistantNativeControl',{...expected,command:{...payload,name,deadline:Date.now()+10000}});
      await verify();
      return sessionId===expected.sessionId && sessionFile===expected.sessionFile && identity?.identity===original ? result : {status:'unconfirmed'};
    });
  }
  function renameChat(value, admission = null) {
    const title = nativeChatTitle(value);
    if (!title) return { status: 'refused' };
    return withComposerAction(async (expected, verify) => {
      const original = identity?.identity;
      if (!original) return { status: 'unfiled' };
      const before = await readChosenJournal(expected.sessionFile, version);
      await verify();
      if (before.status !== 'ready' || before.id !== expected.sessionId || before.cwd !== expected.cwd ||
          before.identity !== original || identity?.identity !== original) return { status: 'stale' };
      if (!before.hasTitleSlot) return { status: 'legacy' };
      if (admission && !admission()) return { status: 'stale' };
      const result = await request('renameChat', { ...expected, title });
      await verify();
      const after = await readChosenJournal(expected.sessionFile, version);
      await verify();
      if (result?.status !== 'changed') return result?.status === 'refused' ? result : { status: 'unconfirmed' };
      return result.title === title && sessionId === expected.sessionId && sessionFile === expected.sessionFile &&
        identity?.identity === original && after.status === 'ready' && after.id === expected.sessionId &&
        after.cwd === expected.cwd && after.identity === original && after.savedTitle === title ?
        { status: 'changed', title } : { status: 'unconfirmed' };
    });
  }
  async function setComposerAdvisor(enabled, admission = null) {
    if (typeof enabled !== 'boolean') throw new Error('Choose Advisor on or Advisor off.');
    return withComposerAction(async expected => {
      if (admission && !admission()) return { status: 'stale' };
      try { return await request('setComposerAdvisor', { ...expected, enabled }); }
      catch { return { status: 'uncertain', message: 'OMP did not confirm the Advisor change. Check this chat before retrying.' }; }
    });
  }
  function compactComposerContext(admission = null) {
    return withComposerAction(async expected => {
      if (admission && !admission()) return {status:'stale'};
      let result;
      try { result = await request('compactComposerContext', expected, 120000); }
      catch { return { status: 'uncertain', message: 'OMP did not confirm compaction. Check the chat before retrying.' }; }
      await requireVerified();
      return expected.sessionId === sessionId && expected.sessionFile === sessionFile ? result : { status: 'unavailable' };
    });
  }
  function listComposerMcp() {
    return withComposerAction(async expected => {
      const result = await request('listComposerMcp', expected);
      await requireVerified();
      return expected.sessionId === sessionId && expected.sessionFile === sessionFile ? result : { status: 'unavailable' };
    });
  }
  async function listVibeWorkers() {
    await requireVerified();
    const result = await request('listVibeWorkers');
    await requireVerified();
    return record(result) && Array.isArray(result.workers)
      ? { status: result.status || 'ready', workers: normalizeVibeWorkers(result.workers) }
      : { status: 'unavailable', workers: [] };
  }
  async function readVibeWorker(workerId) {
    await requireVerified();
    if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 128) return { status: 'unavailable' };
    const result = await request('readVibeWorker', { workerId: workerId.trim() });
    await requireVerified();
    return record(result) ? result : { status: 'unavailable' };
  }
  async function sendVibeWorker(workerId, message) {
    await requireVerified();
    const cleaned = sanitizeWorkerMessage(message);
    if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 128 || !cleaned) {
      return { status: 'refused', message: 'Enter a message for this worker.' };
    }
    const result = await request('sendVibeWorker', { workerId: workerId.trim(), message: cleaned });
    await requireVerified();
    return record(result) ? result : { status: 'refused', message: 'OMP did not confirm the worker message.' };
  }
  async function killVibeWorker(workerId) {
    await requireVerified();
    if (typeof workerId !== 'string' || !workerId.trim() || workerId.length > 128) return { status: 'refused', message: 'Worker unavailable.' };
    const result = await request('killVibeWorker', { workerId: workerId.trim() });
    await requireVerified();
    return record(result) ? result : { status: 'refused', message: 'Could not terminate worker.' };
  }
  async function listChildren() {
    await requireVerified();
    const expected = sessionId;
    const result = await request('getSubagents');
    await requireVerified();
    if (expected !== sessionId) return [];
    if (result?.sessionId === expected && Array.isArray(result.children)) return result.children;
    return result?.status === 'unavailable' ? result : [];
  }
  async function getSessionInfo() {
    await requireVerified();
    const id = sessionId, file = sessionFile;
    const state = await request('getSessionInfo');
    await requireVerified();
    if (!id || !file || sessionId !== id || sessionFile !== file ||
        state?.sessionId !== id || state.sessionFile !== file) return { status: 'unavailable' };
    return { status: 'ready', info: {
      ...projectUsageState(state), id, cwd, profile: effectiveProfile,
      ...(identity.identity && { journal: safeName(path.basename(file)) }),
      model: state.model && safeCounterName(`${state.model.provider}/${state.model.id}`),
      effort: safeName(state.effort), stats: projectSessionStats(state.stats), mode: 'interactive', version,
    } };
  }
  async function verifiedJournalForClipboard() {
    await requireVerified();
    return identity.identity ? sessionFile : undefined;
  }
  async function setChatOption(choice, admission = null) {
    await requireVerified();
    if (pendingReview || reviewBusy) throw new Error('Resolve the current plan review before changing model options.');
    if (question || composerBusy) throw new Error('Wait for the current question or command to settle.');
    composerBusy = true;
    try {
      const expected = { sessionId, sessionFile, cwd };
      if (admission && !admission()) return { status: 'stale' };
      const result = await request('setChatOption', { choice, ...expected });
      await requireVerified();
      if (sessionId !== expected.sessionId || sessionFile !== expected.sessionFile)
        return { status: 'uncertain', message: 'The chat changed. Check the new session’s model before sending.' };
      return result;
    } finally { composerBusy = false; }
  }
  async function pendingPlan() {
    await requireVerified();
    const result = await request('pendingPlan');
    const review = safeReview(result?.review);
    if (record(result) && Object.hasOwn(result, 'review')) pendingReview = review;
    return review;
  }
  async function answerPlan(reviewId, choice, input = {}) {
    await requireVerified();
    const reopened = input?.reopened === true;
    if (reviewBusy) return { status: 'refused', message: 'That plan review is no longer current.' };
    if (!reopened) {
      if (!pendingReview || reviewId !== pendingReview.reviewId) return { status: 'refused', message: 'That plan review is no longer current.' };
      if (!pendingReview.options.some(option => option.id === choice && option.enabled)) return { status: 'refused', message: 'That option is not currently available.' };
    } else if (typeof reviewId !== 'string' || !reviewId || reviewId.length > 200 ||
        !['execute', 'compact', 'keep', 'save', 'refine'].includes(choice)) {
      return { status: 'refused', message: 'That plan review is no longer current.' };
    }
    if (choice === 'refine' && (typeof input.feedback !== 'string' || !input.feedback.trim())) return { status: 'refused', message: 'Request changes needs non-empty feedback.' };
    reviewBusy = true;
    if (choice === 'execute') freshApproval = { sessionId, sessionFile, reviewId };
    try {
      const result = await request('answerPlan', {
        reviewId, choice,
        ...(reopened ? { reopened: true } : {}),
        ...(typeof input.planContent === 'string' ? { planContent: input.planContent } : {}),
        ...(typeof input.role === 'string' ? { role: input.role } : {}),
        ...(choice === 'refine' ? { feedback: input.feedback } : {}),
      });
      if (record(result) && result.status === 'resolved') {
        if (pendingReview?.reviewId === reviewId && !result.reviewPending) pendingReview = null;
      }
      if (choice === 'execute' && result?.status === 'refused') freshApproval = undefined;
      return record(result) ? result : { status: 'uncertain', message: 'OMP did not confirm the plan review response.' };
    } finally { reviewBusy = false; }
  }
  async function openPlanReview() { await requireVerified(); return request('openPlanReview'); }
  async function settingsRequest(operation, payload) {
    await requireVerified();
    if (!['listSettings', 'applySetting', 'roleChoices', 'setRole', 'eligibility', 'refreshModels'].includes(operation) ||
        !record(payload) || payload.operation !== operation || !record(payload.scope) || !record(payload.payload))
      return { status: 'unavailable' };
    if ((activeTurn || question || reviewBusy) && ['applySetting', 'setRole'].includes(operation))
      return { status: 'busy' };
    const result = await request('settings', payload, operation === 'refreshModels' ? 45000 : 12000);
    await requireVerified();
    return record(result) ? result : { status: 'unavailable' };
  }
  async function btwAsk({ question, recordId, files, inject = false } = {}) {
    if (closed || !started || !isOwner()) {
      return { status: 'unavailable', message: 'This chat is not connected.' };
    }
    const rawQuestion = typeof question === 'string' ? question.trim() : '';
    const fileList = Array.isArray(files) ? files.filter(f => typeof f === 'string' && f.trim()) : [];
    const formatted = formatBtwWithFiles(rawQuestion, fileList);
    if (!formatted) return { status: 'error', message: 'Enter a side question first.' };
    if (fileList.length && cwd) {
      const mentions = fileMentions(formatted);
      if (mentions.length) {
        try {
          await validateMentionFiles(cwd, mentions);
        } catch (err) {
          return { status: 'error', message: err?.message || 'Selected file could not be verified.' };
        }
      }
    }
    try {
      const payload = {
        question: formatted,
        ...(typeof recordId === 'string' && recordId.trim() ? { recordId: recordId.trim() } : {}),
        ...(inject ? { inject: true } : {}),
      };
      const result = await request('btwAsk', payload, 30000);
      if (!record(result)) return { status: 'error', message: 'OMP could not start the side question.' };
      if (result.status !== 'started') return result;
      const normalized = normalizeBtwRecord(result.record);
      return normalized ? { status: 'started', record: normalized } : { status: 'started' };
    } catch (err) {
      return { status: 'error', message: err?.message || 'OMP could not start the side question.' };
    }
  }
  async function btwCancel(recordId) {
    if (closed || !started || !isOwner()) return { status: 'idle' };
    try {
      const payload = typeof recordId === 'string' && recordId.trim() ? { recordId: recordId.trim() } : {};
      const result = await request('btwCancel', payload, 10000);
      return record(result) ? result : { status: 'idle' };
    } catch (err) {
      return { status: 'error', message: err?.message || 'Could not cancel the side question.' };
    }
  }
  async function btwHistory() {
    if (closed || !started || !isOwner()) return { status: 'ready', records: [] };
    try {
      const result = await request('btwHistory', {}, 15000);
      if (result?.status !== 'ready' || !Array.isArray(result.records)) return { status: 'error' };
      const rawList = result.records;
      const records = rawList.map(item => normalizeBtwRecord(item)).filter(Boolean);
      return { status: 'ready', records, runningRecordId: typeof result.runningRecordId === 'string' ? result.runningRecordId.slice(0, 128) : undefined };
    } catch {
      return { status: 'error', message: 'Could not load side chat history.' };
    }
  }
  async function close() {
    closed = true;
    rejectSession(new Error('Interactive OMP opening was cancelled.'));
    dismissQuestion();
    freshApproval = undefined;
    pendingReview = null;
    for (const pending of requests.values()) pending.reject(new Error('Interactive OMP closed.'));
    requests.clear();
    const owned = transport || (startingTransport && await startingTransport.catch(() => null));
    if (owned) await owned.close();
  }
  return {
    async abortTurn() {
      await requireVerified();
      return activeTurn || question ? request('abortTurn') : { status: 'idle' };
    },
    start, send, sendAssistantPrompt, steer, autoresearch, recoverQuestion, enterPlan, setMode, startGuidedGoal, getChatOptions, setChatOption, pendingPlan, answerPlan, openPlanReview,
    settingsRequest, listChildren, listVibeWorkers, readVibeWorker, sendVibeWorker, killVibeWorker, listAssistantCommands, inspectAssistantCommand, inspectAssistantMode, changeAssistantMode, listComposerSkills, invokeComposerSkill, controlAssistantCommand, renameChat, setComposerAdvisor, composerExtendedContext,
    compactComposerContext, listComposerMcp, listCodeReviewTargets, startCodeReview, btwAsk, btwCancel, btwHistory,
    get settingsEnabled() {
      return started && !closed && isOwner() && Boolean(identity) &&
        identity.sessionId === sessionId && identity.sessionFile === sessionFile && identity.cwd === cwd;
    },
    completeFiles, getSessionInfo, verifiedJournalForClipboard, close,
    write: data => started && !closed && isOwner() ? transport.write(data) : false,
    stop: close,
    resize: (cols, rows) => started && !closed && isOwner() ? transport.resize(cols, rows) : false,
    get currentSession() { return sessionId && sessionFile ? { sessionId, sessionFile, cwd, identity } : null; },
    get activeTurn() { return activeTurn; },
    get pendingReview() { return pendingReview; },
    get mode() { return 'interactive'; },
    resumeTerminal: () => { if (!closed && isOwner()) for (const stream of outputStreams) stream.resume(); },
  };
}

module.exports = { createInteractiveOwner, safeReview, validReview, safeTurn };
