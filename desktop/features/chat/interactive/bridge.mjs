import { resolveNativeReview, validReviewKind, validReviewTarget } from '../../review/native-review.mjs';
import { controlAutoresearch } from '../../autoresearch/control.mjs';
import { createReadStream, writeSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { projectBridgeEvent } from './event-projection.cjs';
import chatOptions from '../../models/chat-options.cjs';
import { installAskFormBridge } from './ask-form-bridge.mjs';
import { handleLiveSettingsRequest } from '../../settings/live-settings-bridge.mjs';
import { nativeChatTitle, assistantCommandPage, projectSkillCommands, SKILL_PREFIX, skillInvocation, advisorOutput, extendedContextOutput, compactError } from '../composer-commands.cjs';
import { composerMcpStatus } from '../composer-mcp.mjs';
import { runNativeControl } from '../assistant-native-control.cjs';
import { lookup as lookupNativeControl } from '@oh-my-pi/pi-coding-agent/config/registry';
import { MAX_LINE, MAX_IMAGE_LINE, sidebandReader, isImageRequest, validatePromptInput } from './sideband-frames.cjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { asyncJobRows } = require('./async-jobs.cjs');
const { normalizeVibeWorkers, projectWorkerTranscript, sanitizeWorkerMessage } = require('./vibe-state.cjs');
const { normalizeTodoPhases, extractTodoPhasesFromToolEnd } = require('../todo-state.cjs');
const { isInspection, offeredInspection, projectTools, projectTodo, projectJobs, projectSkills, projectDirs } = require('../assistant-native-inspection.cjs');
const { MODE_NAMES, modeChoice, projectVibeWorkers, projectModeState, modeFingerprint, allowedTransition, matchesTransition, allowsAssistantPrompt } = require('../assistant-native-modes.cjs');
const { sanitizeTurnError } = require('../error-text.cjs');

function getMainSession() {
  try {
    return piRef?.pi?.AgentRegistry?.global?.()?.get?.(piRef.pi.MAIN_AGENT_ID)?.session || null;
  } catch {
    return null;
  }
}

async function execVibeTool(toolName, params = {}) {
  const mainSession = getMainSession();
  const tool = mainSession?.getToolByName?.(toolName);
  if (!tool || typeof tool.execute !== 'function') return null;
  return tool.execute(`desktop-${toolName}-${Date.now()}`, params);
}

let vibePushTimer = null;
let backgroundPollTimer = null;
let activeBackgroundJobs = false;
let activeBackgroundVibe = false;

function scheduleBackgroundSync(ctx) {
  if (!activeBackgroundJobs && !activeBackgroundVibe) {
    if (backgroundPollTimer) { clearTimeout(backgroundPollTimer); backgroundPollTimer = null; }
    return;
  }
  if (backgroundPollTimer) return;
  backgroundPollTimer = setTimeout(() => {
    backgroundPollTimer = null;
    const target = rootContext || ctx;
    if (!target) return;
    if (activeBackgroundJobs) void publishAsyncJobs(target);
    if (activeBackgroundVibe) void publishVibeWorkers(target);
  }, 2000);
  backgroundPollTimer.unref?.();
}

async function publishVibeWorkers(ctx) {
  try {
    if (!ctx || ctx.agent?.kind !== 'main') return;
    const res = await execVibeTool('vibe_list', {});
    const screens = res?.details?.screens;
    if (!Array.isArray(screens)) {
      activeBackgroundVibe = false;
      return;
    }
    const workers = normalizeVibeWorkers(screens);
    send({ type: 'vibe_workers', workers, sessionId: ctx.sessionManager?.getSessionId?.() });
    activeBackgroundVibe = workers.some(w => w.state === 'running');
    scheduleBackgroundSync(ctx);
  } catch {
    activeBackgroundVibe = false;
  }
}

let runningBtw = null;
const memoryBtwRecords = new Map();
let btwSessionId;
function bindBtwSession(ctx) {
  const id = ctx.sessionManager?.getSessionId?.();
  if (btwSessionId === id) return;
  btwSessionId = id;
  runningBtw?.abort.abort();
  runningBtw = null;
  memoryBtwRecords.clear();
}

function renderBtwPrompt(question, inject) {
  const injectBlock = inject ? [
    'Steering: only when the question asks for a steering, correction, or instruction prompt for the main session, draft the exact message for the main agent inside ONE `<inject>…</inject>` block, written as the user speaking to it. The user can send that block to the main session verbatim, so it MUST stand alone. Write it exactly in this form, plain text between the tags:',
    '<inject>Pause the refactor and fix the failing build first, then rerun the tests before continuing.</inject>',
    'NEVER put quote markers, bullets, or code fences around or inside the block, and NEVER write the tag anywhere else.',
  ].join('\n') + '\n' : '';
  return `<btw>\nEphemeral side question for current interactive session.\nAnswer briefly, directly; use conversation context already provided.\nNEVER use tools.\nNEVER ask follow-up questions.\n${injectBlock}Question:\n${question}\n</btw>`;
}

function extractBtwInject(answer) {
  if (typeof answer !== 'string') return undefined;
  const match = /<inject>([\s\S]*?)<\/inject>/i.exec(answer);
  const text = match?.[1]?.trim();
  return text || undefined;
}

function patchBtwLatest(record, patch) {
  if (Array.isArray(record.followUps) && record.followUps.length > 0) {
    const next = record.followUps.slice();
    next[next.length - 1] = { ...next[next.length - 1], ...patch };
    return { ...record, followUps: next };
  }
  return { ...record, ...patch };
}

function btwHistoryDir(mainSession) {
  try {
    const artifactsDir = mainSession?.sessionManager?.getArtifactsDir?.();
    return typeof artifactsDir === 'string' && artifactsDir ? path.join(artifactsDir, 'btw-history') : null;
  } catch {
    return null;
  }
}

async function readBtwHistoryDisk(dir) {
  if (!dir) return [];
  try {
    const names = await fsp.readdir(dir);
    const out = [];
    for (const name of names) {
      if (!name.startsWith('entry-') || !name.endsWith('.json')) continue;
      try {
        const raw = await fsp.readFile(path.join(dir, name), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed.id === 'string' && typeof parsed.question === 'string') {
          out.push(parsed);
        }
      } catch { /* ignore unreadable sidecar */ }
    }
    return out;
  } catch {
    return [];
  }
}

async function writeBtwRecordDisk(dir, record) {
  if (!dir || !record?.id) return;
  try {
    await fsp.mkdir(dir, { recursive: true });
    const target = path.join(dir, `entry-${record.id}.json`);
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmp, JSON.stringify(record, null, 2), 'utf8');
    await fsp.rename(tmp, target);
  } catch { /* best-effort sidecar persistence */ }
}

async function listInteractiveBtwRecords(mainSession) {
  const dir = btwHistoryDir(mainSession);
  const sessionId = btwSessionId;
  const disk = await readBtwHistoryDisk(dir);
  if (sessionId !== btwSessionId) throw new Error('Side chat session changed.');
  const byId = new Map();
  for (const r of disk) byId.set(r.id, r);
  for (const [id, r] of memoryBtwRecords.entries()) byId.set(id, r);
  if (runningBtw?.record) byId.set(runningBtw.record.id, runningBtw.record);
  return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function emitBtwRecord(record) {
  const latest = Array.isArray(record.followUps) && record.followUps.length > 0
    ? record.followUps[record.followUps.length - 1]
    : record;
  const inject = extractBtwInject(latest?.answer);
  send({ type: 'turn', update: { kind: 'btw-record', record, ...(inject ? { inject } : {}) } });
}

async function handleBtwAsk(args) {
  const mainSession = getMainSession();
  if (!mainSession || typeof mainSession.runEphemeralTurn !== 'function') {
    return { status: 'unavailable', message: 'Side chat (/btw) is unavailable in this OMP session.' };
  }
  if (!mainSession.model) {
    return { status: 'error', message: 'No active model available for /btw.' };
  }
  if (runningBtw) {
    return { status: 'error', message: 'A /btw question is still running; cancel it first.' };
  }
  const question = typeof args.question === 'string' ? args.question.trim() : '';
  if (!question) return { status: 'error', message: 'Enter a side question first.' };
  const inject = Boolean(args.inject);
  const sessionId = btwSessionId;
  const records = await listInteractiveBtwRecords(mainSession);
  const requestedId = typeof args.recordId === 'string' && args.recordId.trim() ? args.recordId.trim() : undefined;
  const previous = requestedId ? records.find(r => r.id === requestedId) : undefined;
  if (requestedId && !previous) {
    return { status: 'error', message: `Unknown /btw topic: ${requestedId}` };
  }
  try { await mainSession.sessionManager?.ensureOnDisk?.(); } catch { /* ok if unmaterialized */ }
  if (sessionId !== btwSessionId || runningBtw) return { status: 'error', message: 'Side chat changed. Try again.' };
  const now = Date.now();
  const turn = { question, answer: '', status: 'running', createdAt: now, updatedAt: now };
  const record = previous
    ? { ...previous, followUps: [...(Array.isArray(previous.followUps) ? previous.followUps : []), turn] }
    : {
        ...turn,
        id: `btw-${now}-${crypto.randomBytes(4).toString('hex')}`,
        leafId: mainSession.sessionManager?.getLeafId?.() ?? null,
      };
  const priorTurns = previous
    ? [previous, ...(Array.isArray(previous.followUps) ? previous.followUps : [])]
    : [];
  const history = [];
  const model = mainSession.model;
  for (const prev of priorTurns) {
    history.push({
      role: 'user',
      content: [{ type: 'text', text: renderBtwPrompt(prev.question, inject) }],
      attribution: 'agent',
      timestamp: prev.createdAt || now,
    });
    if (!prev.answer) continue;
    history.push({
      role: 'assistant',
      content: [{ type: 'text', text: prev.answer }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: prev.updatedAt || now,
    });
  }
  const dir = btwHistoryDir(mainSession);
  const abort = new AbortController();
  const state = { record, dir, abort };
  runningBtw = state;
  memoryBtwRecords.set(record.id, record);
  await writeBtwRecordDisk(dir, record);
  if (runningBtw !== state) return { status: 'error', message: 'Side question interrupted.' };
  emitBtwRecord(record);

  const conversationKey = `btw:${record.id}:${priorTurns.length}`;
  setTimeout(async () => {
    if (runningBtw !== state) return;
    try {
      const { replyText } = await mainSession.runEphemeralTurn({
        promptText: renderBtwPrompt(question, inject),
        history,
        conversationKey,
        replyMaxBytes: Number.POSITIVE_INFINITY,
        purpose: 'btw',
        signal: abort.signal,
        onTextDelta: delta => {
          if (runningBtw !== state || typeof delta !== 'string' || !delta) return;
          const latest = Array.isArray(state.record.followUps) && state.record.followUps.length > 0
            ? state.record.followUps[state.record.followUps.length - 1]
            : state.record;
          state.record = patchBtwLatest(state.record, { answer: (latest.answer || '') + delta, updatedAt: Date.now() });
          memoryBtwRecords.set(state.record.id, state.record);
          send({ type: 'turn', update: { kind: 'btw-delta', recordId: state.record.id, delta } });
        },
      });
      if (runningBtw !== state) return;
      runningBtw = null;
      state.record = patchBtwLatest(state.record, { answer: replyText || '', status: 'complete', updatedAt: Date.now() });
      memoryBtwRecords.set(state.record.id, state.record);
      emitBtwRecord(state.record);
      await writeBtwRecordDisk(dir, state.record);
    } catch (err) {
      if (runningBtw !== state) return;
      runningBtw = null;
      const isAbort = abort.signal.aborted;
      state.record = patchBtwLatest(state.record, {
        status: isAbort ? 'cancelled' : 'error',
        ...(isAbort ? {} : { error: safeString(err?.message || 'Side question failed.', 400) }),
        updatedAt: Date.now(),
      });
      memoryBtwRecords.set(state.record.id, state.record);
      emitBtwRecord(state.record);
      await writeBtwRecordDisk(dir, state.record);
    }
  }, 0);

  return { status: 'started', record };
}

async function handleBtwCancel(args) {
  if (!runningBtw) return { status: 'idle' };
  const requestedId = typeof args?.recordId === 'string' && args.recordId.trim() ? args.recordId.trim() : undefined;
  if (requestedId && runningBtw.record.id !== requestedId) return { status: 'idle' };
  const state = runningBtw;
  runningBtw = null;
  state.record = patchBtwLatest(state.record, { status: 'cancelled', updatedAt: Date.now() });
  memoryBtwRecords.set(state.record.id, state.record);
  state.abort.abort();
  emitBtwRecord(state.record);
  await writeBtwRecordDisk(state.dir, state.record);
  return { status: 'cancelled' };
}

function schedulePublishVibeWorkers(ctx) {
  if (vibePushTimer) return;
  vibePushTimer = setTimeout(() => {
    vibePushTimer = null;
    if (rootContext) void publishVibeWorkers(rootContext);
  }, 300);
  vibePushTimer.unref?.();
}

const SKILL_REFUSED = { status: 'refused', message: 'OMP could not load or start this skill. The draft was kept.' };
const host = createReadStream(null, { fd: 3, autoClose: false });
let ready = false, piRef, rootContext, answerAskForm = () => false, composerBusy = false, agentEnds = 0;
const queuedEvents = [];
const safeString = (value, limit = 200000) => typeof value === 'string' ? value.slice(0, limit) : '';
function safeModel(model) {
  return chatOptions.modelOf(model) ? { provider: model.provider, id: model.id } : null;
}
function currentModel(ctx) {
  try { return piRef.getModel?.() ?? ctx.model; } catch { return ctx.model; }
}

function currentEffort(ctx) {
  try {
    const configured = typeof ctx.configuredThinkingLevel === 'function' ?
      ctx.configuredThinkingLevel() : ctx.configuredThinkingLevel;
    return chatOptions.effortOf(piRef.getThinkingLevel?.() ?? configured ?? ctx.thinkingLevel) ?? null;
  } catch { return null; }
}

async function currentChatOptions(ctx, query = '') {
  const model = currentModel(ctx);
  const current = safeModel(model);
  const read = chatOptions.pickerRead(query);
  const effort = currentEffort(ctx);
  const catalog = read.view === 'effort' ? { models: [], total: 0, catalogOmitted: true } :
    await Promise.resolve().then(() => ctx.modelRegistry.getAvailable('chat')).then(
      models => chatOptions.interactiveCatalog(models, read.query)
    ).catch(() => ({ models: [], total: 0, catalogUnavailable: true }));
  let levelInfo = { levels: [] };
  if (['all', 'effort'].includes(read.view)) {
    levelInfo = await chatOptions.resolveEfforts(model, async () => {
      // The CLI selector calls AgentSession.getAvailableThinkingLevels(). An
      // ExtensionContext is not an AgentSession and often lacks that method.
      const session = getMainSession();
      if (session && ctx === rootContext && session.sessionId === ctx.sessionManager.getSessionId() &&
          session.sessionFile === ctx.sessionManager.getSessionFile() && session.sessionManager.getCwd() === ctx.cwd &&
          chatOptions.sameModel(session.model, model) && typeof session.getAvailableThinkingLevels === 'function') {
        return session.getAvailableThinkingLevels();
      }
      return ctx.getAvailableThinkingLevels?.();
    });
  }
  return { status: 'ready', current, effort, ...levelInfo, ...catalog };
}

async function changeChatOption(ctx, args) {
  const choice = chatOptions.optionChoice(args.choice);
  const modelPick = Object.hasOwn(choice, 'id');
  const refused = message => ({ status: 'refused', message });
  let selected, validatedModel;
  if (modelPick) {
    const models = await ctx.modelRegistry.getAvailable('chat');
    selected = models.find(model => chatOptions.sameModel(model, choice));
    if (!selected) return refused('This model is no longer offered. Refresh the model list.');
    if (typeof piRef.setModel !== 'function') return refused('This OMP version cannot switch models here.');
  } else {
    const before = await currentChatOptions(ctx, { query: '', view: 'effort' });
    validatedModel = before.current;
    if (!validatedModel || !before.levels?.includes(choice.effort) || typeof piRef.setThinkingLevel !== 'function')
      return refused('This effort is unavailable for the active model.');
  }
  const { ctx: active } = await verifiedRootSession(args);
  if (active.getPendingPlanReview?.()) return refused('Resolve the current plan review before changing model options.');
  if (modelPick) {
    if (await piRef.setModel(selected) === false) return refused('OMP declined this model. Check provider availability.');
  } else {
    if (!chatOptions.sameModel(currentModel(active), validatedModel))
      return refused('The active model changed. Reopen its effort picker.');
    await piRef.setThinkingLevel(choice.effort);
  }
  const after = await currentChatOptions((await verifiedRootSession(args)).ctx);
  if (after.status !== 'ready' || (modelPick ? !chatOptions.sameModel(after.current, choice) : after.effort !== choice.effort))
    return { status: 'uncertain', message: 'OMP did not confirm this selection. Refresh before sending.' };
  return after;
}

const skillUpdate = frame => frame.type === 'turn' && frame.update?.kind === 'user' && frame.update.skill === true;
function send(message) {
  if (!ready && message.type !== 'ready' && message.type !== 'response') {
    if (queuedEvents.length < 128) queuedEvents.push(message);
    return true;
  }
  const line = JSON.stringify(message) + '\n';
  const bytes = Buffer.byteLength(line);
  if (bytes > MAX_LINE && (!skillUpdate(message) || bytes > MAX_IMAGE_LINE)) return false;
  try {
    const buffer = Buffer.from(line);
    for (let offset = 0; offset < buffer.length;) {
      const written = writeSync(4, buffer, offset, buffer.length - offset);
      if (written <= 0) return false;
      offset += written;
    }
    return true;
  } catch { return false; }
}
function safeReview(review) {
  if (!review || typeof review !== 'object' || typeof review.reviewId !== 'string' ||
      typeof review.title !== 'string' || typeof review.planContent !== 'string' || !Array.isArray(review.options)) return null;
  return {
    reviewId: review.reviewId,
    title: safeString(review.title, 300),
    content: safeString(review.planContent),
    options: review.options.slice(0, 16).map(option => ({
      id: safeString(option.id, 80), label: safeString(option.label, 160), enabled: option.disabled !== true,
      ...(typeof option.reason === 'string' ? { reason: option.reason.slice(0, 500) } : {}),
      ...(['execute', 'compact', 'keep'].includes(option.id) && Array.isArray(review.tiers)
        ? { roleTiers: review.tiers.filter(tier => typeof tier?.role === 'string').map(tier => tier.role).slice(0, 16) }
        : {}),
    })),
  };
}
const PLAN_RECEIPT_TYPE = 'omp-desktop.plan-review';
const PLAN_ORIGIN_TYPE = 'omp-desktop.plan-origin';
let nextPlanOrigin;
const PLAN_PREVIEW_LIMIT = 24000;
const planReviews = new Map();
const receiptWrites = new Set();
function sessionEntries(ctx) {
  try { return ctx.sessionManager?.getEntries?.() || []; } catch { return []; }
}
function hasReceipt(ctx, recordId) {
  return sessionEntries(ctx).some(entry => entry?.type === 'custom' &&
    entry.customType === PLAN_RECEIPT_TYPE && entry.data?.recordId === recordId);
}
async function persistPlanReceipt(ctx, recordId, content, reviewId, kind, liveContent = content, extra = undefined) {
  if (receiptWrites.has(recordId) || hasReceipt(ctx, recordId) || typeof piRef?.appendEntry !== 'function') return false;
  receiptWrites.add(recordId);
  try {
    const receipt = { recordId, reviewId, kind, content, ...(extra || {}) };
    piRef.appendEntry(PLAN_RECEIPT_TYPE, receipt);
    send({ type: 'plan_review_receipt', receipt: { ...receipt, content: liveContent },
      sessionId: ctx.sessionManager?.getSessionId?.() });
    return true;
  } finally {
    receiptWrites.delete(recordId);
  }
}
async function recordReview(ctx, review) {
  const sessionId = ctx.sessionManager?.getSessionId?.();
  planReviews.set(review.reviewId, { review, sessionId });
  const recordId = `omp-desktop-plan-review:${review.reviewId}:preview`;
  if (hasReceipt(ctx, recordId)) return;
  const content = `# Plan review: ${review.title}\n\n${review.content}`;
  const preview = content.length > PLAN_PREVIEW_LIMIT ?
    `${content.slice(0, PLAN_PREVIEW_LIMIT)}\n\n[Preview collapsed; expand the saved review to read the complete plan.]` : content;
  const extra = { title: review.title, options: review.options };
  const fullReceipt = { type: 'plan_review_receipt', receipt: { recordId, reviewId: review.reviewId, kind: 'preview', content, ...extra }, sessionId };
  const liveContent = Buffer.byteLength(JSON.stringify(fullReceipt) + '\n') <= MAX_LINE ? content : preview;
  await persistPlanReceipt(ctx, recordId, content, review.reviewId, 'preview', liveContent, extra);
}
async function recordDecision(ctx, event) {
  const reviewId = event?.reviewId, choice = event?.choice;
  if (typeof reviewId !== 'string' || !['execute', 'compact', 'keep', 'save', 'refine'].includes(choice)) return;
  const prior = planReviews.get(reviewId);
  if (!prior) return;
  const recordId = `omp-desktop-plan-review:${reviewId}:decision:${choice}`;
  if (hasReceipt(ctx, recordId)) return;
  const labels = { execute: 'Yes, implement it', compact: 'Yes, implement and compact context',
    keep: 'Yes, implement and keep context', save: 'Save this plan', refine: 'Request changes' };
  const role = prior.role && ['execute', 'compact', 'keep'].includes(choice) ?
    `\n\nExecution role: ${prior.role}` : '';
  const feedback = prior.feedback && choice === 'refine' ? `\n\nRequested changes:\n\n${prior.feedback}` : '';
  // Record the exact reviewed checkpoint before OMP starts a clean context.
  const writing = persistPlanReceipt(ctx, recordId, labels[choice] + role + feedback, reviewId, 'decision');
  if (choice === 'execute' && prior.sessionId === ctx.sessionManager?.getSessionId?.()) {
    const decision = sessionEntries(ctx).findLast(entry => entry?.type === 'custom' &&
      entry.customType === PLAN_RECEIPT_TYPE && entry.data?.recordId === recordId);
    const sourceFile = ctx.sessionManager.getSessionFile?.();
    if (decision?.id && sourceFile) nextPlanOrigin = {
      sourceFile, cwd: ctx.cwd, sourceId: prior.sessionId, decisionId: decision.id, reviewId,
    };
  }
  await writing;
}
async function rootContextOf() {
  if (!rootContext || rootContext.agent?.kind !== 'main') throw new Error('Root session unavailable.');
  return rootContext;
}
async function verifiedRootSession({ sessionId, sessionFile, cwd }) {
  const ctx = await rootContextOf();
  const { AgentRegistry, MAIN_AGENT_ID, AgentSession } = piRef.pi;
  const session = AgentRegistry.global().get(MAIN_AGENT_ID)?.session;
  if (!(session instanceof AgentSession) || ctx !== rootContext || ctx.cwd !== cwd ||
      session.sessionManager.getCwd() !== cwd || session.sessionId !== sessionId ||
      session.sessionFile !== sessionFile || ctx.sessionManager.getSessionId() !== sessionId ||
      ctx.sessionManager.getSessionFile() !== sessionFile) throw new Error('Root session changed.');
  return { ctx, session };
}
async function assistantCommandOffers(session) {
  // Native slash catalog, including TUI-only builtins. Do not execute handlers.
  const { buildAvailableSlashCommands } = await import('@oh-my-pi/pi-coding-agent/slash-commands/available-commands');
  const { BUILTIN_SLASH_COMMANDS_INTERNAL } = await import('@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry');
  const offers = await buildAvailableSlashCommands(session);
  const tui = BUILTIN_SLASH_COMMANDS_INTERNAL.filter(c => !c.handle && c.handleTui).map(c => ({
    name: c.name, aliases: c.aliases, source: 'tui', subcommands: c.subcommands,
  }));
  return [...offers,...tui];
}
async function inspectAssistantCommand(args) {
  const unavailable = { status:'unavailable' };
  const root = await verifiedRootSession(args);
  if (!isInspection(args.name)) return unavailable;
  const { session, ctx } = root;
  const commands = await assistantCommandOffers(session);
  if ((await verifiedRootSession(args)).session !== session || !offeredInspection(commands,args.name))
    return unavailable;
  let result;
  switch (args.name) {
    case 'tools':
      result = projectTools(session.getActiveToolNames?.(),session.getAllToolNames?.());
      break;
    case 'todo':
      result = projectTodo(session.getTodoPhases?.());
      break;
    case 'jobs': {
      const snapshot = await ctx.getAsyncJobSnapshot?.();
      result = Array.isArray(snapshot?.running) && Array.isArray(snapshot?.recent) ?
        projectJobs([...snapshot.running,...snapshot.recent],'reported_root_jobs',{ownerId:ctx.agent?.id}) : unavailable;
      break;
    }
    case 'skills':
      result = projectSkills(commands);
      break;
    case 'dirs': {
      const directories = session.sessionManager.getAdditionalDirectories?.();
      result = Array.isArray(directories) ? projectDirs(path.basename(args.cwd) || '/',directories.length) : unavailable;
      break;
    }
    default: result = unavailable;
  }
  return (await verifiedRootSession(args)).session === session ? result : unavailable;
}
async function assistantModeSnapshot(root,args) {
  const {ctx,session}=root;
  const state=await ctx.sessionModes?.getState?.();
  let workers,readWorkers;
  if(state?.vibe?.status==='active') {
    // The native Vibe exit ends persistent worker sessions. Read exact
    // parent-scoped states from the installed registry, not a cached UI row
    // or an extension tool that might shadow vibe_list.
    try {
      const { VibeSessionRegistry } = await import('@oh-my-pi/pi-coding-agent/vibe/runtime');
      if ((await verifiedRootSession(args)).session !== session) return {state,result:{status:'stale'}};
      const registry = VibeSessionRegistry.global();
      const scope = {
        getAgentId:()=>session.getAgentId?.() || ctx.agent?.id,
        getSessionId:()=>session.sessionManager.getSessionId(),
        getSessionFile:()=>session.sessionManager.getSessionFile(),
      };
      readWorkers = () => { try { return projectVibeWorkers(registry.screens(scope)); } catch { return null; } };
      workers = readWorkers();
    } catch { /* The installed standalone build may omit this private module. */ }
    if (!workers) {
      // The standalone runtime exposes the built-in Vibe list through its
      // active registry. Check native provenance and exact tool name before
      // using its read-only roster API. Never execute a shadowing extension.
      readWorkers=async()=>{
        try {
          if(session.hasBuiltInTool?.('vibe_list')!==true ||
              !session.getActiveToolNames?.().includes('vibe_list')) return null;
          const list=session.getToolByName?.('vibe_list');
          if(list?.name!=='vibe_list'||typeof list.execute!=='function') return null;
          const result=await list.execute('desktop-vibe-mode-inspect',{});
          return result?.details?.op==='list'?projectVibeWorkers(result.details.screens):null;
        } catch { return null; }
      };
      workers=await readWorkers();
    }
  }
  if ((await verifiedRootSession(args)).session !== session) return {state,result:{status:'stale'}};
  const reread=await ctx.sessionModes?.getState?.();
  const result=projectModeState(reread,session.getGoalModeState?.()?.goal,workers);
  // A mode change while reading the roster invalidates the snapshot.
  if ((await verifiedRootSession(args)).session !== session ||
      modeFingerprint(projectModeState(state,undefined,workers)) !== modeFingerprint(result))
    return {state:reread,result:{status:'stale'}};
  return {state:reread,result,readWorkers};
}
async function inspectAssistantMode(args, change=false) {
  if (!MODE_NAMES.includes(args.name)) return {status:'unavailable'};
  const root=await verifiedRootSession(args), {ctx,session}=root;
  const offers=await assistantCommandOffers(session);
  const rows=offers.filter(row=>row?.name===args.name);
  if ((await verifiedRootSession(args)).session!==session || rows.length!==1 ||
      !['builtin','tui'].includes(rows[0].source) || typeof ctx.sessionModes?.getState!=='function')
    return {status:'unavailable'};
  const before=await assistantModeSnapshot(root,args);
  if(!change || before.result.status!=='ready') return before.result;
  const choice=modeChoice(args.name,args.choice);
  if(!choice) return {status:'refused'};
  if(typeof args.expected!=='string' || args.expected!==modeFingerprint(before.result)) return {status:'stale'};
  const denied=allowedTransition(before.result,args.name,choice);
  if(denied) return denied;
  if(typeof ctx.sessionModes.set!=='function' || typeof ctx.getPendingPlanReview!=='function' ||
      !idleRoot(root) || session.wakeSources) return {status:'busy'};
  const now=await verifiedRootSession(args);
  if(now.session!==session || !idleRoot(now) || session.wakeSources) return {status:'stale'};
  // Check again synchronously just before native admission: no new mode,
  // goal, queued work or veto can be silently consumed by this transition.
  const finalWorkers=await before.readWorkers?.();
  // No await between the final state/identity checks and native admission.
  if(rootContext!==ctx || session.sessionId!==args.sessionId || session.sessionFile!==args.sessionFile ||
      ctx.cwd!==args.cwd || ctx.sessionManager.getSessionId()!==args.sessionId ||
      ctx.sessionManager.getSessionFile()!==args.sessionFile) return {status:'stale'};
  const final=projectModeState(ctx.sessionModes.getState(),session.getGoalModeState?.()?.goal,finalWorkers);
  if(modeFingerprint(final)!==args.expected || !idleRoot(now) || session.wakeSources) return {status:'stale'};
  const finalDenied=allowedTransition(final,args.name,choice);
  if(finalDenied) return finalDenied;
  const transition=await ctx.sessionModes.set({mode:args.name,action:choice.operation,
    ...(args.name==='goal'&&choice.operation==='enter'?{objective:choice.objective,tokenBudget:choice.tokenBudget}:{})});
  if(!transition?.ok) return {status:['busy','conflict','disabled'].includes(transition?.code)?transition.code:'refused'};
  const after=await assistantModeSnapshot(root,args);
  if (after.result.status!=='ready' || !matchesTransition(after.result,args.name,choice) ||
      ctx.getPendingPlanReview?.() ||
      Object.keys(before.result.modes).some(name=>name!==args.name&&before.result.modes[name]!==after.result.modes[name]) ||
      (args.name==='goal'&&['pause','resume'].includes(choice.operation)&&
        (before.result.goal?.objective!==after.result.goal?.objective || before.result.goal?.tokenBudget!==after.result.goal?.tokenBudget)))
    return {status:'unconfirmed'};
  publishMode(after.state);
  if(args.name==='vibe') void publishVibeWorkers(ctx);
  return {...after.result,status:'changed'};
}
function idleRoot({ ctx, session }) {
  return ctx.isIdle?.() === true && !ctx.getPendingPlanReview?.() && !session.isStreaming &&
    !session.isCompacting && !session.isBackgroundCompacting && !session.isSessionTransitioning &&
    session.queuedMessageCount === 0;
}
function offeredSkill(session, name) {
  return session.skillsSettings?.enableSkillCommands &&
    piRef.getCommands().some(command => command.source === 'skill' && command.name === SKILL_PREFIX + name) &&
    session.skills.find(skill => skill.name === name);
}
async function invokeComposerSkill(id, args) {
  const text = skillInvocation(args.name, args.args);
  const [{ parseSkillInvocation }, { createSkillPromptMessage }] = await Promise.all([
    import('@oh-my-pi/pi-coding-agent/extensibility/skills'),
    import('@oh-my-pi/pi-coding-agent/modes/skill-command'),
  ]);
  let root = await verifiedRootSession(args);
  const skill = offeredSkill(root.session, args.name);
  if (!skill) return { status: 'refused', message: 'This skill is no longer offered in this chat. Reopen the command picker and choose again.' };
  if (!idleRoot(root)) return { status: 'refused', message: 'Wait for this chat’s reply or question to settle.' };
  const parsed = parseSkillInvocation(text, [text]);
  if (parsed?.name !== args.name) return SKILL_REFUSED;
  const session = root.session;
  const built = await session.buildUserSkillPrompt(skill, parsed);
  root = await verifiedRootSession(args);
  if (!idleRoot(root) || root.session !== session || offeredSkill(session, args.name) !== skill) return SKILL_REFUSED;
  let admitted = false;
  const ends = agentEnds;
  const failure = async status => {
    if (ends !== agentEnds) return;
    try {
      if ((await verifiedRootSession(args)).session !== session || ends !== agentEnds) return;
      send({ type: 'turn', update: { kind: 'result', status, settled: true } });
    } catch { /* The old writer no longer owns the feed. */ }
  };
  try {
    const delivered = await session.promptCustomMessage(createSkillPromptMessage(built, args.images), {
      queueChipText: built.details.prompt,
      onPromptAdmitted() {
        admitted = true;
        send({ type: 'response', id, result: { status: 'admitted' } });
      },
    });
    if (admitted && !delivered) await failure('interrupted');
  } catch (error) {
    if (!admitted) throw error;
    await failure('error');
  }
  return admitted ? undefined : SKILL_REFUSED;
}
async function nativeCodeReview(id, args, listing) {
  const refused = { status: 'refused', message: 'This chat or review target changed. Nothing was sent.' };
  if (!validReviewKind(args.kind) || (!listing && !validReviewTarget(args.kind, args.target)) ||
      !Number.isSafeInteger(args.deadline) || args.deadline <= Date.now() || args.deadline - Date.now() > 30000) return refused;
  const root = await verifiedRootSession(args);
  const { session, ctx } = root;
  const current = async () => {
    try {
      const next = await verifiedRootSession(args);
      if (Date.now() >= args.deadline || next.session !== session || !idleRoot(next)) return false;
      const state = await ctx.sessionModes?.getState?.();
      return Date.now() < args.deadline && !['plan', 'goal', 'vibe'].some(mode => state?.[mode]?.status === 'active');
    } catch { return false; }
  };
  const resolved = await resolveNativeReview({ session, ctx, kind: args.kind, target: args.target, listing, current });
  if (listing || resolved.status !== 'ready') return resolved;
  if (!await current() || typeof session.prompt !== 'function') return refused;
  let admitted = false;
  const uncertain = { status: 'uncertain', message: 'OMP did not confirm review admission. Check the chat before retrying.' };
  const ends = agentEnds;
  const failure = async status => {
    if (ends !== agentEnds) return;
    try {
      if ((await verifiedRootSession(args)).session === session && ends === agentEnds)
        send({ type: 'turn', update: { kind: 'result', status, settled: true } });
    } catch { /* old writer no longer owns the displayed turn */ }
  };
  try {
    // The installed bundled command produced this exact request. Submit it once
    // in its own writer, with normal native tools and permission decisions.
    const delivered = await session.prompt(resolved.prompt, {
      runCommands: false, expandPromptTemplates: false, throwOnDrop: true,
      onPromptAdmitted() {
        if (admitted) return;
        admitted = true;
        send({ type: 'response', id, result: { status: 'admitted' } });
      },
    });
    if (admitted && delivered === false) await failure('interrupted');
  } catch {
    if (!admitted) return uncertain;
    await failure('error');
  }
  return admitted ? undefined : uncertain;
}
async function composerExtendedContext(args) {
  const { action } = args;
  if (!['on', 'off', 'status', 'read'].includes(action)) return { status: 'refused' };
  const { BUILTIN_MODE_SLASH_COMMANDS } = await import('@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes');
  const handler = BUILTIN_MODE_SLASH_COMMANDS?.find(cmd => cmd.name === 'extended-context')?.handle;
  if (!handler) return { status: 'unsupported', message: 'This OMP writer does not offer /extended-context.' };
  const root = await verifiedRootSession(args);
  if (!root.session.settings) return { status: 'unavailable' };
  const native = async value => {
    const output = extendedContextOutput(value);
    await handler({ name: 'extended-context', args: value },
      { session: root.session, settings: root.session.settings, output: output.accept });
    if ((await verifiedRootSession(args)).session !== root.session) throw new Error('Root session changed.');
    return output.confirm();
  };
  if (action === 'on' || action === 'off') {
    if (!idleRoot(root)) return { status: 'refused', message: 'Wait for this chat to settle.' };
    await native(action);
  }
  return { status: 'ready', enabled: await native('status') };
}
async function setComposerAdvisor(args) {
  const output = advisorOutput(args.enabled);
  const { BUILTIN_COLLABORATION_SLASH_COMMANDS } =
    await import('@oh-my-pi/pi-coding-agent/slash-commands/builtin-collaboration');
  const advisor = BUILTIN_COLLABORATION_SLASH_COMMANDS.find(command => command.name === 'advisor');
  const root = await verifiedRootSession(args);
  if (!idleRoot(root)) return { status: 'refused', message: 'Wait for this chat’s reply or question to settle.' };
  if (!advisor?.handle) return { status: 'refused', message: 'OMP does not offer Advisor in this chat.' };
  await advisor.handle({ name: 'advisor', args: args.enabled ? 'on' : 'off' },
    { session: root.session, output: output.accept });
  if ((await verifiedRootSession(args)).session !== root.session) throw new Error('Root session changed.');
  return output.confirm();
}
async function readAsyncJobRows(ctx) {
  ctx ??= await rootContextOf();
  if (ctx.agent?.kind !== 'main' || typeof ctx.getAsyncJobSnapshot !== 'function') return null;
  const snapshot = await ctx.getAsyncJobSnapshot();
  return asyncJobRows(ctx, snapshot);
}
async function publishAsyncJobs(ctx = rootContext) {
  if (!ctx || ctx.agent?.kind !== 'main' || typeof ctx.getAsyncJobSnapshot !== 'function') return;
  try {
    const result = await readAsyncJobRows(ctx);
    if (result && rootContext === ctx && ctx.sessionManager?.getSessionId?.() === result.sessionId) {
      send({ type: 'subagents', ...result });
      activeBackgroundJobs = Array.isArray(result.children) && result.children.some(c =>
        c.status === 'running' || c.status === 'queued' || c.status === 'pending');
      scheduleBackgroundSync(ctx);
    }
  } catch {}
}
function promptContent({ text, images }) {
  return images.length ? [...(text.trim() ? [{ type: 'text', text }] : []), ...images] : text;
}
function acceptPrompt(id, content) {
  const pending = piRef.sendUserMessage(content);
  if (pending === false) {
    send({ type: 'response', id, result: { status: 'refused', message: 'OMP did not accept this message.' } });
    return;
  }
  send({ type: 'response', id, result: { status: 'admitted' } });
  if (pending && typeof pending.then === 'function') {
    void pending.catch(err => send({
      type: 'turn',
      update: { kind: 'result', status: 'error', settled: true, errorHint: sanitizeTurnError(err?.message || '') || 'OMP reply failed.' },
    }));
  }
}
function sendSession(ctx, settled = false) {
  if (ctx?.agent?.kind !== 'main') return;
  const manager = ctx.sessionManager;
  const sessionId = manager?.getSessionId?.();
  const sessionFile = manager?.getSessionFile?.();
  if (sessionId && sessionFile) send({ type: 'session', sessionId, sessionFile, ...(settled && { settled }) });
}

async function publishQueueReady(ctx, end) {
  const expected = { cwd: ctx.cwd, sessionId: ctx.sessionManager?.getSessionId(),
    sessionFile: ctx.sessionManager?.getSessionFile() };
  const { session } = await verifiedRootSession(expected);
  // Start this wait outside the extension event handler. OMP can still be
  // unwinding its prompt and persisting the journal when agent_end is emitted.
  await session.waitForIdle();
  if (end === agentEnds && (await verifiedRootSession(expected)).session === session && ctx.isIdle())
    send({ type: 'turn', update: { kind: 'queue-ready' } });
}
async function handle(message) {
  if (!message || typeof message !== 'object') return;
  if (message.type === 'host-ready') {
    ready = true;
    send({ type: 'ready' });
    for (const event of queuedEvents.splice(0)) send(event);
    return;
  }
  if (message.type !== 'request' || !Number.isSafeInteger(message.id) || typeof message.method !== 'string') return;
  const { id, method, args = {} } = message;
  try {
    let result;
    if (method === 'answerAskForm') {
      const ctx = await rootContextOf();
      result = { status: args.sessionId === ctx.sessionManager?.getSessionId() &&
        answerAskForm(args.id, args.data) ? 'answered' : 'refused' };
    } else if (method === 'abortTurn') {
      const ctx = await rootContextOf();
      if (ctx.isIdle()) result = { status: 'idle' };
      else {
        await ctx.abort();
        result = { status: 'aborting' };
      }
    } else if (method === 'autoresearch') {
      result = await controlAutoresearch(await verifiedRootSession(args), args.action, args.objective);
    } else if (method === 'settings') {
      const ctx = await rootContextOf();
      result = await handleLiveSettingsRequest(ctx, ctx.settings || piRef.pi?.settings, args);
    } else if (method === 'getSessionInfo') {
      const ctx = await rootContextOf();
      const journal = ctx.sessionManager;
      const model = currentModel(ctx);
      const context = ctx.getContextUsage?.();
      const usage = journal.getUsageStatistics?.();
      result = {
        sessionId: journal.getSessionId(), sessionFile: journal.getSessionFile(),
        sessionName: safeString(journal.getSessionName?.(), 256),
        model: model && { ...safeModel(model), contextWindow: model.contextWindow },
        effort: currentEffort(ctx),
        contextUsage: context && { tokens: context.tokens, contextWindow: context.contextWindow, percent: context.percent },
        ...(usage && { stats: { cost: usage.cost, premiumRequests: usage.premiumRequests,
          tokens: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite, total: usage.totalTokens } } }),
      };
    } else if (method === 'getChatOptions') {
      const ctx = await rootContextOf();
      result = await currentChatOptions(ctx, args.query || '');
    } else if (method === 'setChatOption') {
      result = await changeChatOption(await rootContextOf(), args);
    } else if (method === 'listAssistantCommands') {
      const { session } = await verifiedRootSession(args);
      const offers = await assistantCommandOffers(session);
      if ((await verifiedRootSession(args)).session !== session) throw new Error('Root session changed.');
      result = assistantCommandPage(offers,args.page);
    } else if (method === 'inspectAssistantCommand') {
      result = await inspectAssistantCommand(args);
    } else if (method === 'inspectAssistantMode') {
      result=await inspectAssistantMode(args);
    } else if (method === 'changeAssistantMode') {
      if(composerBusy) result={status:'busy'};
      else {
        composerBusy=true;
        try { result=await inspectAssistantMode(args,true); }
        finally { composerBusy=false; }
      }
    } else if (method === 'listComposerSkills') {
      await verifiedRootSession(args);
      result = { status: 'ready', skills: projectSkillCommands(piRef.getCommands()) };
    } else if (method === 'invokeComposerSkill') {
      if (composerBusy) result = SKILL_REFUSED;
      else {
        composerBusy = true;
        try { result = await invokeComposerSkill(id, args); }
        catch { result = SKILL_REFUSED; }
        finally { composerBusy = false; }
        if (!result) return; // Native admission already acknowledged this request.
      }
    } else if (method === 'listCodeReviewTargets' || method === 'startCodeReview') {
      if (composerBusy) result = { status: 'refused', message: 'Wait for this chat’s current command to finish.' };
      else {
        composerBusy = true;
        try { result = await nativeCodeReview(id, args, method === 'listCodeReviewTargets'); }
        finally { composerBusy = false; }
        if (!result) return;
      }
    } else if (method === 'composerExtendedContext') {
      if (args.action === 'read') result = await composerExtendedContext(args);
      else if (composerBusy) result = { status: 'refused' };
      else {
        composerBusy = true;
        try { result = await composerExtendedContext(args); }
        finally { composerBusy = false; }
      }
    } else if (method === 'assistantNativeControl') {
      const root=await verifiedRootSession(args);
      if (composerBusy) result={status:'refused'};
      else {
        composerBusy=true;
        try { result=await runNativeControl({...root,scope:args,request:args.command,
          getCurrent:()=>({ctx:rootContext,session:getMainSession()}),readSkillful:settings=>lookupNativeControl('skillful')?.get(settings)}); }
        finally { composerBusy=false; }
      }
    } else if (method === 'renameChat') {
      const root = await verifiedRootSession(args);
      const title = nativeChatTitle(args.title);
      if (!title || !idleRoot(root) || composerBusy || typeof root.session.setSessionName !== 'function') {
        result = { status: 'refused' };
      } else {
        composerBusy = true;
        try {
          const applied = await root.session.setSessionName(title, 'user');
          const after = await verifiedRootSession(args);
          result = applied === true && after.session === root.session && after.session.sessionManager.getSessionName() === title ?
            { status: 'changed', title } : { status: 'unconfirmed' };
        } finally { composerBusy = false; }
      }
    } else if (method === 'setComposerAdvisor') {
      const refused = { status: 'refused', message: 'OMP did not confirm the Advisor change. Check this chat before retrying.' };
      if (composerBusy) result = refused;
      else {
        composerBusy = true;
        try { result = await setComposerAdvisor(args); }
        catch { result = refused; }
        finally { composerBusy = false; }
      }
    } else if (method === 'compactComposerContext') {
      const root = await verifiedRootSession(args);
      if (composerBusy || !idleRoot(root)) {
        result = { status: 'refused', message: 'Wait for this chat’s reply or question to settle.' };
      } else {
        composerBusy = true;
        try {
          await root.session.compact(undefined, { suppressContinuation: true });
          result = (await verifiedRootSession(args)).session === root.session ? { status: 'completed' } : { status: 'unavailable' };
        } catch (error) { result = { status: 'refused', message: compactError(error?.message) }; }
        finally { composerBusy = false; }
      }
    } else if (method === 'listComposerMcp') {
      const { ctx } = await verifiedRootSession(args);
      result = composerMcpStatus(ctx, args);
    } else if (method === 'getSubagents') {
      let rows;
      try { rows = await readAsyncJobRows(); } catch {}
      result = rows ?? { status: 'unavailable', message: 'OMP does not expose a verified subagent snapshot for this chat.' };
    } else if (method === 'sendAssistantPrompt') {
      // This method is separate from the human composer. Serialize it with
      // native mode changes and inspect the actual root mode synchronously
      // immediately before sending, not the last mode event seen by Desktop.
      if(composerBusy) throw new Error('Another native command is in progress.');
      composerBusy=true;
      try {
        const {ctx,session}=await verifiedRootSession(args);
        const validated=validatePromptInput(args.text,[]);
        if (/^[\/!$^]/u.test(validated.text.trimStart()) ||
            typeof ctx.getPendingPlanReview !== 'function' || !idleRoot({ctx,session}) || session.wakeSources ||
            typeof piRef.sendUserMessage!=='function' || typeof ctx.sessionModes?.getState!=='function')
          result={status:'refused',message:'Wait for the exact native chat to be idle.'};
        else {
          const state=ctx.sessionModes.getState();
          if (!allowsAssistantPrompt(state,args.expectedMode) || rootContext!==ctx || getMainSession()!==session ||
              session.sessionId!==args.sessionId || session.sessionFile!==args.sessionFile ||
              ctx.cwd!==args.cwd || ctx.sessionManager.getSessionId()!==args.sessionId ||
              ctx.sessionManager.getSessionFile()!==args.sessionFile || !idleRoot({ctx,session}) || session.wakeSources)
            result={status:'refused',message:'The native chat mode changed or starts persistent work. Inspect it before retrying.'};
          else {
            acceptPrompt(id,promptContent(validated));
            return;
          }
        }
      } finally {composerBusy=false;}
    } else if (method === 'send') {
      let validated;
      try { validated = validatePromptInput(args.text, args.images); }
      catch (error) { send({ type: 'response', id, result: { status: 'refused', message: error.message } }); return; }
      const ctx = await rootContextOf();
      if (composerBusy || typeof piRef.sendUserMessage !== 'function' ||
          !ctx.isIdle?.() || ctx.getPendingPlanReview?.()) throw new Error();
      acceptPrompt(id, promptContent(validated));
      return;
    } else if (method === 'steer') {
      let validated;
      try { validated = validatePromptInput(args.text, args.images); }
      catch (error) { send({ type: 'response', id, result: { status: 'refused', message: error.message } }); return; }
      const ctx = await rootContextOf();
      if (composerBusy || typeof piRef.sendUserMessage !== 'function' ||
          ctx.getPendingPlanReview?.()) throw new Error();
      const pending = piRef.sendUserMessage(promptContent(validated), { deliverAs: 'steer' });
      if (pending === false) {
        send({ type: 'response', id, result: { status: 'refused', message: 'OMP did not accept this message.' } });
        return;
      }
      send({ type: 'response', id, result: { status: 'admitted' } });
      Promise.resolve(pending).catch(() => {});
      return;
    } else if (method === 'enterPlan') {
      if(composerBusy) throw new Error('Another native command is in progress.');
      composerBusy=true;
      try {
        let validated;
        try { validated = validatePromptInput(args.text, args.images); }
        catch (error) { send({ type: 'response', id, result: { status: 'refused', message: error.message } }); return; }
        const ctx = await rootContextOf();
        if (typeof ctx.sessionModes?.set !== 'function' ||
            typeof ctx.sessionModes.getState !== 'function' || typeof piRef.sendUserMessage !== 'function' ||
            ctx.getPendingPlanReview?.()) throw new Error();
        const transition = await ctx.sessionModes.set({ mode: 'plan', action: 'enter' });
        if (!transition?.ok) result = { status: 'refused' };
        else {
          const state = await ctx.sessionModes.getState();
          if (state?.plan?.status !== 'active') result = { status: 'refused' };
          else {
            acceptPrompt(id, promptContent(validated));
            return;
          }
        }
      } finally {composerBusy=false;}
    } else if (method === 'setMode') {
      if(composerBusy) throw new Error('Another native command is in progress.');
      composerBusy=true;
      try {
        const ctx = await rootContextOf();
        const mode = args.mode;
        const action = args.action;
        const goalActions = ['enter', 'pause', 'resume', 'drop', 'edit'];
        const needsObjective = mode === 'goal' && (action === 'enter' || action === 'edit');
        const tokenBudget = Number.isSafeInteger(args.tokenBudget) && args.tokenBudget > 0 ? args.tokenBudget : undefined;
        if (!['plan', 'goal', 'vibe'].includes(mode) ||
            (mode === 'plan' || mode === 'vibe' ? !['enter', 'exit'].includes(action) : !goalActions.includes(action)) ||
            (needsObjective && (typeof args.objective !== 'string' || !args.objective.trim())) ||
            typeof ctx.sessionModes?.set !== 'function' || typeof ctx.sessionModes.getState !== 'function' ||
            ((action === 'enter' || action === 'edit') && ctx.getPendingPlanReview?.())) throw new Error();
        let transition;
        if (mode === 'goal' && action === 'edit') {
          const before = await ctx.sessionModes.getState();
          const wasPaused = before?.goal?.status === 'paused';
          const dropped = before?.goal?.status && before.goal.status !== 'inactive'
            ? await ctx.sessionModes.set({ mode: 'goal', action: 'drop' })
            : { ok: true };
          if (!dropped?.ok) transition = dropped;
          else {
            transition = await ctx.sessionModes.set({
              mode: 'goal', action: 'enter', objective: args.objective.trim(),
              ...(tokenBudget !== undefined ? { tokenBudget } : {}),
            });
            if (transition?.ok && wasPaused) {
              await ctx.sessionModes.set({ mode: 'goal', action: 'pause' });
            }
          }
        } else {
          transition = await ctx.sessionModes.set({ mode, action,
            ...(mode === 'goal' && action === 'enter' ? {
              objective: args.objective.trim(),
              ...(tokenBudget !== undefined ? { tokenBudget } : {}),
            } : {}) });
        }
        if (!transition?.ok) result = { status: 'refused', ...(transition?.message ? { message: safeString(transition.message, 300) } : {}) };
        else {
          const state = await ctx.sessionModes.getState();
          if ((action === 'enter' || action === 'edit') && ctx.getPendingPlanReview?.()) {
            await ctx.sessionModes.set({ mode, action: mode === 'goal' ? 'drop' : 'exit' });
            const afterRollback = await ctx.sessionModes.getState();
            const resultingMode = ['plan', 'goal'].find(name => afterRollback?.[name]?.status === 'active') || 'tools';
            result = { status: 'refused', message: 'A plan review became active before the mode change completed.' };
            publishMode(afterRollback);
          } else {
            const currentMode = state?.plan?.status === 'active' ? 'plan' :
              state?.vibe?.status === 'active' ? 'vibe' :
              (state?.goal?.status === 'active' || state?.goal?.status === 'paused') ? 'goal' : 'tools';
            const goalPayload = goalFromModeState(state);
            result = { status: 'changed', mode: currentMode, vibe: state?.vibe?.status === 'active', objective: goalPayload?.objective, goal: goalPayload };
            publishMode(state);
            if (mode === 'vibe') void publishVibeWorkers(ctx);
          }
        }
      } finally {composerBusy=false;}
    } else if (method === 'getMode') {
      const ctx = await rootContextOf();
      const state = await ctx.sessionModes?.getState?.();
      const currentMode = state?.plan?.status === 'active' ? 'plan' :
        state?.vibe?.status === 'active' ? 'vibe' :
        (state?.goal?.status === 'active' || state?.goal?.status === 'paused') ? 'goal' : 'tools';
      const goalPayload = goalFromModeState(state);
      result = { mode: currentMode, vibe: state?.vibe?.status === 'active', objective: goalPayload?.objective, goal: goalPayload };
    } else if (method === 'listVibeWorkers') {
      await rootContextOf();
      const res = await execVibeTool('vibe_list', {});
      const screens = res?.details?.screens;
      if (!Array.isArray(screens)) result = { status: 'unavailable', workers: [] };
      else result = { status: 'ready', workers: normalizeVibeWorkers(screens) };
    } else if (method === 'readVibeWorker') {
      await rootContextOf();
      const workerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';
      if (!workerId || workerId.length > 128) result = { status: 'unavailable' };
      else {
        const res = await execVibeTool('vibe_list', {});
        const workers = normalizeVibeWorkers(res?.details?.screens || []);
        const worker = workers.find(w => w.id === workerId) || null;
        if (!worker) result = { status: 'unavailable' };
        else {
          const agentRef = piRef?.pi?.AgentRegistry?.global?.()?.get?.(workerId);
          const rawMessages = agentRef?.session?.messages || agentRef?.session?.state?.messages || [];
          const entries = projectWorkerTranscript(rawMessages, 80);
          result = { status: 'ready', worker, entries };
        }
      }
    } else if (method === 'sendVibeWorker') {
      if(composerBusy) throw new Error('Another native command is in progress.');
      const ctx = await rootContextOf();
      if(composerBusy) throw new Error('Another native command is in progress.');
      const workerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';
      const message = sanitizeWorkerMessage(args.message);
      if (!workerId || workerId.length > 128 || !message) {
        result = { status: 'refused', message: 'Enter a message for this worker.' };
      } else {
        try {
          const res = await execVibeTool('vibe_send', { session: workerId, message });
          const outcome = res?.details?.send;
          if (!outcome) {
            result = { status: 'refused', message: 'Could not send message to this worker.' };
          } else {
            result = { status: 'sent', id: outcome.id || workerId, mode: outcome.mode || 'turn', ...(outcome.jobId ? { jobId: outcome.jobId } : {}) };
            schedulePublishVibeWorkers(ctx);
          }
        } catch (err) {
          result = { status: 'refused', message: safeString(err?.message || 'Could not message this worker.', 240) };
        }
      }
    } else if (method === 'killVibeWorker') {
      if(composerBusy) throw new Error('Another native command is in progress.');
      const ctx = await rootContextOf();
      if(composerBusy) throw new Error('Another native command is in progress.');
      const workerId = typeof args.workerId === 'string' ? args.workerId.trim() : '';
      if (!workerId || workerId.length > 128) result = { status: 'refused', message: 'Worker unavailable.' };
      else {
        try {
          const res = await execVibeTool('vibe_kill', { session: workerId });
          const outcome = res?.details?.killed;
          if (!outcome) {
            result = { status: 'refused', message: 'Could not terminate worker.' };
          } else {
            result = { status: 'killed', id: workerId, cancelledTurn: Boolean(outcome.cancelledTurn) };
            void publishVibeWorkers(ctx);
          }
        } catch (err) {
          result = { status: 'refused', message: safeString(err?.message || 'Could not terminate worker.', 240) };
        }
      }
    } else if (method === 'btwAsk') {
      await rootContextOf();
      result = await handleBtwAsk(args);
    } else if (method === 'btwCancel') {
      await rootContextOf();
      result = await handleBtwCancel(args);
    } else if (method === 'btwHistory') {
      await rootContextOf();
      const records = await listInteractiveBtwRecords(getMainSession());
      result = { status: 'ready', records, runningRecordId: runningBtw?.record.id };
    } else if (method === 'pendingPlan') {
      const ctx = await rootContextOf();
      result = { review: typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null };
    } else if (method === 'openPlanReview') {
      const ctx = await rootContextOf();
      result = typeof ctx.openPlanReview === 'function' ? await ctx.openPlanReview() : { status: 'refused' };
    } else if (method === 'answerPlan') {
      const ctx = await rootContextOf();
      let review = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
      if (!review && args.reopened === true && typeof ctx.openPlanReview === 'function') {
        try { await ctx.openPlanReview(); } catch {}
        review = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
      }
      if (review && (review.reviewId === args.reviewId || args.reopened === true)) {
        if (!review.options.some(option => option.id === args.choice && option.enabled)) {
          result = { status: 'refused', message: 'Plan review is no longer current.' };
        } else if (args.choice === 'refine' && (typeof args.feedback !== 'string' || !args.feedback.trim())) {
          result = { status: 'refused', message: 'Request changes needs non-empty feedback.' };
        } else {
          if (!planReviews.has(review.reviewId)) {
            planReviews.set(review.reviewId, { review, sessionId: ctx.sessionManager?.getSessionId?.() });
          }
          const prior = planReviews.get(review.reviewId);
          if (prior && args.choice === 'refine') prior.feedback = safeString(args.feedback, 20000);
          if (prior && ['execute', 'compact', 'keep'].includes(args.choice))
            prior.role = typeof args.role === 'string' ? safeString(args.role, 80) : '';
          const answer = args.choice === 'refine' ? { feedback: args.feedback } : args.role ? { role: args.role } : undefined;
          const outcome = await ctx.resolvePlanReview(review.reviewId, args.choice, answer);
          const current = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
          if (outcome === false) {
            if (prior) { delete prior.feedback; delete prior.role; }
            result = { status: 'refused' };
          } else if (args.choice === 'save' && current?.reviewId !== review.reviewId) {
            result = { status: 'uncertain', message: 'OMP accepted Save but the review changed before the outcome was confirmed.' };
          } else {
            result = { status: 'resolved', reviewPending: current?.reviewId === review.reviewId };
            await recordDecision(ctx, { reviewId: review.reviewId, choice: args.choice });
          }
        }
      } else if (!review && args.reopened === true && typeof args.reviewId === 'string' && args.reviewId &&
          ['execute', 'compact', 'keep', 'save', 'refine'].includes(args.choice)) {
        const previewId = `omp-desktop-plan-review:${args.reviewId}:preview`;
        const alreadyResolved = ['execute', 'compact', 'keep', 'refine'].some(choice =>
          hasReceipt(ctx, `omp-desktop-plan-review:${args.reviewId}:decision:${choice}`));
        if (!hasReceipt(ctx, previewId) || alreadyResolved) {
          result = { status: 'refused', message: 'Plan review is no longer current.' };
        } else if (args.choice === 'save') {
          result = { status: 'refused', message: 'OMP’s native Save action is unavailable after restart; approve or request changes to continue.' };
        } else if (args.choice === 'refine') {
          if (typeof args.feedback !== 'string' || !args.feedback.trim()) {
            result = { status: 'refused', message: 'Request changes needs non-empty feedback.' };
          } else if (typeof piRef?.sendUserMessage !== 'function') {
            result = { status: 'refused', message: 'OMP cannot send messages in this session.' };
          } else {
            const feedback = safeString(args.feedback, 20000);
            try {
              const modeState = await ctx.sessionModes?.getState?.();
              if (modeState?.plan?.status !== 'active') {
                await ctx.sessionModes?.set?.({ mode: 'plan', action: 'enter' });
              }
            } catch {}
            const decisionId = `omp-desktop-plan-review:${args.reviewId}:decision:refine`;
            await persistPlanReceipt(ctx, decisionId, `Request changes\n\nRequested changes:\n\n${feedback}`, args.reviewId, 'decision');
            const pending = piRef.sendUserMessage(
              `Please revise the plan based on this feedback and present the updated plan for review:\n\n${feedback}`);
            if (pending === false) {
              result = { status: 'refused', message: 'OMP could not start the plan revision turn.' };
            } else {
              Promise.resolve(pending).catch(() => {});
              result = { status: 'resolved', reviewPending: false };
            }
          }
        } else if (typeof piRef?.sendUserMessage !== 'function') {
          result = { status: 'refused', message: 'OMP cannot send messages in this session.' };
        } else {
          const role = typeof args.role === 'string' ? safeString(args.role, 80) : '';
          try {
            const modeState = await ctx.sessionModes?.getState?.();
            if (modeState?.plan?.status === 'active') {
              await ctx.sessionModes?.set?.({ mode: 'plan', action: 'exit' });
            }
          } catch {}
          const labels = {
            execute: 'Yes, implement it',
            compact: 'Yes, implement and compact context',
            keep: 'Yes, implement and keep context',
          };
          const decisionId = `omp-desktop-plan-review:${args.reviewId}:decision:${args.choice}`;
          await persistPlanReceipt(ctx, decisionId,
            labels[args.choice] + (role ? `\n\nExecution role: ${role}` : ''), args.reviewId, 'decision');
          if (args.choice === 'compact' && typeof ctx.compact === 'function') {
            try { await ctx.compact(); } catch {}
          }
          const pending = piRef.sendUserMessage(
            `Plan approved. Implement the plan above.${role ? `\nExecution role: ${role}` : ''}`);
          if (pending === false) {
            result = { status: 'refused', message: 'OMP could not start plan execution.' };
          } else {
            Promise.resolve(pending).catch(() => {});
            result = { status: 'resolved', reviewPending: false };
          }
        }
      } else {
        result = { status: 'refused', message: 'Plan review is no longer current.' };
      }
    } else result = { status: 'refused', message: 'OMP bridge operation unavailable.' };
    if (!send({ type: 'response', id, result: result ?? null })) {
      send({ type: 'response', id, result: { status: 'too-large',
        message: 'OMP returned more data than this view can display. Narrow the request.' } });
    }
  } catch {
    const messages = {
      getChatOptions: 'Could not read the current OMP model. Reopen the picker to refresh.',
      setChatOption: 'Could not verify this model change. Check the current selection before sending.',
      settings: 'OMP could not read this settings scope. Refresh the selected profile.',
      send: 'OMP could not confirm the prompt. Check the chat before retrying.',
      steer: 'OMP could not confirm this steering message. Check the chat before retrying.',
      setMode: 'OMP could not change modes. Check for a pending question or plan review.',
    };
    const uncertain = ['setChatOption', 'send', 'steer', 'answerPlan'].includes(method);
    send({ type: 'response', id, result: { status: uncertain ? 'uncertain' : 'refused',
      message: messages[method] || 'OMP could not confirm this action. Refresh the chat and check its state.' } });
  }
}

host.on('data', sidebandReader(isImageRequest, frame => { void handle(frame); }));

let latestGoalTelemetry = null;

function sanitizeGoalObject(goal) {
  if (!goal || typeof goal !== 'object') return null;
  const status = typeof goal.status === 'string' ? goal.status : 'inactive';
  if (status === 'inactive' || status === 'dropped') return null;
  return {
    ...(typeof goal.id === 'string' ? { id: safeString(goal.id, 128) } : {}),
    objective: typeof goal.objective === 'string' ? safeString(goal.objective, 10000) : '',
    status,
    tokensUsed: Number.isSafeInteger(goal.tokensUsed) && goal.tokensUsed >= 0 ? goal.tokensUsed : 0,
    ...(Number.isSafeInteger(goal.tokenBudget) && goal.tokenBudget > 0 ? { tokenBudget: goal.tokenBudget } : {}),
    timeUsedSeconds: Number.isFinite(goal.timeUsedSeconds) && goal.timeUsedSeconds >= 0 ? Math.round(goal.timeUsedSeconds) : 0,
  };
}

function goalFromModeState(state) {
  const g = state?.goal;
  if (!g || g.status === 'inactive') {
    if (latestGoalTelemetry && (latestGoalTelemetry.status === 'completed' || latestGoalTelemetry.status === 'budget-limited')) {
      return latestGoalTelemetry;
    }
    return null;
  }
  const tokensUsed = latestGoalTelemetry?.objective === g.objective ? latestGoalTelemetry.tokensUsed : 0;
  const timeUsedSeconds = latestGoalTelemetry?.objective === g.objective ? latestGoalTelemetry.timeUsedSeconds : 0;
  return sanitizeGoalObject({
    id: latestGoalTelemetry?.id,
    objective: g.objective,
    status: g.status,
    tokenBudget: g.tokenBudget,
    tokensUsed,
    timeUsedSeconds,
  });
}

function publishMode(state) {
  if (!state?.plan || !state?.goal) return;
  const mode = state.plan.status === 'active' ? 'plan' :
    state.vibe?.status === 'active' ? 'vibe' :
    (state.goal.status === 'active' || state.goal.status === 'paused') ? 'goal' : 'tools';
  const goal = goalFromModeState(state);
  send({ type: 'mode', mode, vibe: state.vibe?.status === 'active', ...(goal?.objective ? { objective: goal.objective } : {}), goal });
  send({ type: 'goal', goal });
}

export default function registerInteractiveBridge(pi) {
  const answer = installAskFormBridge(pi, send);
  function bindRoot(ctx) {
    piRef = pi;
    answerAskForm = answer;
    rootContext = ctx;
  }
  try {
    pi?.pi?.AgentRegistry?.global?.()?.onChange?.(() => {
      if (rootContext) schedulePublishVibeWorkers(rootContext);
    });
  } catch { /* ignore */ }
  pi.on('session_start', async (_event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    bindRoot(ctx);
    bindBtwSession(ctx);
    sendSession(ctx);
    publishMode(ctx.sessionModes?.getState?.());
    void publishAsyncJobs(ctx);
    void publishVibeWorkers(ctx);
    const review = safeReview(ctx.getPendingPlanReview?.());
    if (review) {
      void recordReview(ctx, review).catch(() => {});
      send({ type: 'plan_review_requested', review, sessionId: ctx.sessionManager?.getSessionId?.() });
    }
  });
  pi.on('session_switch', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    bindRoot(ctx);
    bindBtwSession(ctx);
    const origin = nextPlanOrigin;
    nextPlanOrigin = undefined;
    if (origin && event?.reason === 'new' && event.previousSessionFile === origin.sourceFile &&
        ctx.cwd === origin.cwd && ctx.sessionManager?.getSessionId?.() !== origin.sourceId) {
      pi.appendEntry(PLAN_ORIGIN_TYPE, {
        sourceId: origin.sourceId, decisionId: origin.decisionId, reviewId: origin.reviewId,
      });
    }
    sendSession(ctx);
    publishMode(ctx.sessionModes?.getState());
    void publishAsyncJobs(ctx);
  });
  pi.on('plan_review_requested', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    const review = safeReview(event?.review || event);
    if (review) {
      void recordReview(ctx, review).catch(() => {});
      send({ type: 'plan_review_requested', review, sessionId: ctx.sessionManager?.getSessionId?.() });
    }
    void publishAsyncJobs(ctx);
  });
  pi.on('plan_review_resolved', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    await recordDecision(ctx, event).catch(() => {});
    send({ type: 'plan_review_resolved', reviewId: event?.reviewId, choice: event?.choice });
    void publishAsyncJobs(ctx);
  });
  pi.on('mode_changed', async (event, ctx) => {
    if (ctx?.agent?.kind === 'main') publishMode(event.state);
  });
  pi.on('goal_updated', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    const goal = sanitizeGoalObject(event?.goal);
    latestGoalTelemetry = goal;
    send({ type: 'goal', goal });
  });
  for (const name of ['agent_start', 'message_start', 'message_update', 'message_end',
    'tool_execution_start', 'tool_stream_update', 'tool_execution_update', 'tool_execution_end', 'agent_end']) {
    pi.on(name, async (event, ctx) => {
      if (ctx?.agent?.kind !== 'main') return;
      rootContext = ctx;
      if (name === 'agent_end') agentEnds++;
      if (name === 'message_end' || name === 'agent_end') sendSession(ctx, name === 'agent_end');
      const projected = projectBridgeEvent({ ...event, type: name, agent: ctx.agent });
      for (const update of Array.isArray(projected) ? projected : projected ? [projected] : [])
        send({ type: 'turn', update });
      if (name === 'agent_end') {
        const end = agentEnds;
        setImmediate(() => { void publishQueueReady(ctx, end).catch(() => {}); });
      }
      if (name === 'tool_execution_end' && event?.toolName === 'todo') {
        const phases = extractTodoPhasesFromToolEnd({ ...event, type: name });
        if (phases) send({ type: 'todo', phases, sessionId: ctx.sessionManager?.getSessionId?.() });
      }
      if (name === 'tool_execution_end' && typeof event?.toolName === 'string' && event.toolName.startsWith('vibe_') &&
          Array.isArray(event?.result?.details?.screens)) {
        const workers = normalizeVibeWorkers(event.result.details.screens);
        send({ type: 'vibe_workers', workers, sessionId: ctx.sessionManager?.getSessionId?.() });
      }
      if (['agent_start', 'tool_execution_start', 'tool_execution_end', 'agent_end'].includes(name)) {
        void publishAsyncJobs(ctx);
        if (name === 'agent_end') void publishVibeWorkers(ctx);
        else schedulePublishVibeWorkers(ctx);
      }
    });
  }
}
