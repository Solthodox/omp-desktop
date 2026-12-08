import { createReadStream, writeSync } from 'node:fs';
import { projectBridgeEvent } from './event-projection.cjs';
import chatOptions from '../../models/chat-options.cjs';
import { installAskFormBridge } from './ask-form-bridge.mjs';
import { handleLiveSettingsRequest } from '../../settings/live-settings-bridge.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { asyncJobRows } = require('./async-jobs.cjs');

const MAX_LINE = 256 * 1024;
const host = createReadStream(null, { fd: 3, autoClose: false });
let input = '', ready = false, piRef, rootContext, answerAskForm = () => false;
const queuedEvents = [];
const safeString = (value, limit = 200000) => typeof value === 'string' ? value.slice(0, limit) : '';
function safeModel(model) {
  return chatOptions.modelOf(model) ? { provider: model.provider, id: model.id } : null;
}
async function currentChatOptions(ctx, query = '') {
  if (typeof ctx.modelRegistry?.getAvailable !== 'function') throw new Error('OMP model catalog unavailable.');
  const models = await ctx.modelRegistry.getAvailable('chat');
  if (!Array.isArray(models)) throw new Error('OMP model catalog unavailable.');
  const current = safeModel(typeof piRef.getModel === 'function' ? piRef.getModel() : ctx.model);
  if (!current) throw new Error('OMP did not report the current session model.');
  const search = chatOptions.pickerQuery(query).toLocaleLowerCase();
  const matches = models.filter(model => chatOptions.modelOf(model) &&
    (!search || `${model.provider}/${model.id} ${model.name || ''}`.toLocaleLowerCase().includes(search)));
  const rows = matches.slice(0, chatOptions.PICKER_LIMIT)
    .map(model => ({ provider: model.provider, id: model.id, name: typeof model.name === 'string' ? model.name : model.id }));
  const selected = models.find(model => chatOptions.sameModel(model, current));
  const availableLevels = typeof ctx.getAvailableThinkingLevels === 'function' ?
    ctx.getAvailableThinkingLevels() : selected?.thinking?.efforts || selected?.reasoningLevels || ['off'];
  const levels = chatOptions.pickerLevels({ levels: availableLevels });
  const configuredEffort = typeof ctx.configuredThinkingLevel === 'function' ?
    ctx.configuredThinkingLevel() : ctx.configuredThinkingLevel;
  const effort = chatOptions.effortOf(typeof piRef.getThinkingLevel === 'function' ?
    piRef.getThinkingLevel() ?? configuredEffort ?? ctx.thinkingLevel : configuredEffort ?? ctx.thinkingLevel);
  if (effort === undefined) throw new Error('OMP did not report the current thinking level.');
  return { status: 'ready', current, effort, levels, models: rows, total: matches.length };
}

function send(message) {
  if (!ready && message.type !== 'ready' && message.type !== 'response') {
    if (queuedEvents.length < 128) queuedEvents.push(message);
    return true;
  }
  const line = JSON.stringify(message) + '\n';
  if (Buffer.byteLength(line) > MAX_LINE) return false;
  try { writeSync(4, line); return true; } catch { return false; }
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
async function persistPlanReceipt(ctx, recordId, content, reviewId, kind, liveContent = content) {
  if (receiptWrites.has(recordId) || hasReceipt(ctx, recordId) || typeof piRef?.appendEntry !== 'function') return false;
  receiptWrites.add(recordId);
  try {
    const receipt = { recordId, reviewId, kind, content };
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
  const fullReceipt = { type: 'plan_review_receipt', receipt: { recordId, reviewId: review.reviewId, kind: 'preview', content }, sessionId };
  const liveContent = Buffer.byteLength(JSON.stringify(fullReceipt) + '\n') <= MAX_LINE ? content : preview;
  await persistPlanReceipt(ctx, recordId, content, review.reviewId, 'preview', liveContent);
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
    if (result && rootContext === ctx && ctx.sessionManager?.getSessionId?.() === result.sessionId)
      send({ type: 'subagents', ...result });
  } catch {}
}
function acceptPrompt(id, text) {
  const pending = piRef.sendUserMessage(text);
  if (pending === false) {
    send({ type: 'response', id, result: { status: 'refused' } });
    return;
  }
  send({ type: 'response', id, result: { status: 'admitted' } });
  if (pending && typeof pending.then === 'function') {
    void pending.catch(() => send({ type: 'turn', update: { type: 'agent_end', agent: { kind: 'main' }, error: true } }));
  }
}
function sendSession(ctx, settled = false) {
  if (ctx?.agent?.kind !== 'main') return;
  const manager = ctx.sessionManager;
  const sessionId = manager?.getSessionId?.();
  const sessionFile = manager?.getSessionFile?.();
  if (sessionId && sessionFile) send({ type: 'session', sessionId, sessionFile, ...(settled && { settled }) });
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
      await rootContextOf();
      result = { status: answerAskForm(args.id, args.data) ? 'answered' : 'refused' };
    } else if (method === 'abortTurn') {
      const ctx = await rootContextOf();
      if (ctx.isIdle()) result = { status: 'idle' };
      else {
        await ctx.abort();
        result = { status: 'aborting' };
      }
    } else if (method === 'settings') {
      const ctx = await rootContextOf();
      result = await handleLiveSettingsRequest(ctx, ctx.settings || piRef.pi?.settings, args);
    } else if (method === 'getSessionInfo') {
      const ctx = await rootContextOf();
      const journal = ctx.sessionManager;
      const model = piRef.getModel?.() ?? ctx.model;
      const context = ctx.getContextUsage?.();
      const usage = journal.getUsageStatistics?.();
      result = {
        sessionId: journal.getSessionId(), sessionFile: journal.getSessionFile(),
        sessionName: safeString(journal.getSessionName?.(), 256),
        model: model && { ...safeModel(model), contextWindow: model.contextWindow },
        effort: chatOptions.effortOf(piRef.getThinkingLevel?.()),
        contextUsage: context && { tokens: context.tokens, contextWindow: context.contextWindow, percent: context.percent },
        ...(usage && { stats: { cost: usage.cost, premiumRequests: usage.premiumRequests,
          tokens: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite, total: usage.totalTokens } } }),
      };
    } else if (method === 'getChatOptions') {
      const ctx = await rootContextOf();
      result = await currentChatOptions(ctx, args.query || '');
    } else if (method === 'setChatOption') {
      let ctx = await rootContextOf();
      const choice = chatOptions.optionChoice(args.choice);
      if (!ctx.isIdle?.() || ctx.getPendingPlanReview?.()) throw new Error('Wait for the current OMP work to settle.');
      const before = await currentChatOptions(ctx);
      if (Object.hasOwn(choice, 'id')) {
        const offered = await currentChatOptions(ctx, `${choice.provider}/${choice.id}`);
        if (!offered.models.some(model => chatOptions.sameModel(model, choice))) throw new Error('Model is not offered.');
        const selected = (await ctx.modelRegistry.getAvailable()).find(model => chatOptions.sameModel(model, choice));
        if (!selected || typeof piRef.setModel !== 'function') throw new Error('OMP model selection unavailable.');
        await piRef.setModel(selected);
      } else {
        if (!before.levels.includes(choice.effort) || typeof piRef.setThinkingLevel !== 'function')
          throw new Error('Effort is not offered.');
        await piRef.setThinkingLevel(choice.effort);
      }
      ctx = await rootContextOf();
      const after = await currentChatOptions(ctx);
      if (Object.hasOwn(choice, 'id') ? !chatOptions.sameModel(after.current, choice) :
          after.effort !== choice.effort) throw new Error('OMP did not confirm the model or effort change.');
      result = after;
    } else if (method === 'getSubagents') {
      let rows;
      try { rows = await readAsyncJobRows(); } catch {}
      result = rows ?? { status: 'unavailable', message: 'OMP does not expose a verified subagent snapshot for this chat.' };
    } else if (method === 'send') {
      const ctx = await rootContextOf();
      if (typeof args.text !== 'string' || !args.text.trim() || typeof piRef.sendUserMessage !== 'function' ||
          !ctx.isIdle?.() || ctx.getPendingPlanReview?.()) throw new Error();
      acceptPrompt(id, args.text);
      return;
    } else if (method === 'enterPlan') {
      const ctx = await rootContextOf();
      if (typeof args.text !== 'string' || !args.text.trim() || typeof ctx.sessionModes?.set !== 'function' ||
          typeof ctx.sessionModes.getState !== 'function' || typeof piRef.sendUserMessage !== 'function') throw new Error();
      const transition = await ctx.sessionModes.set({ mode: 'plan', action: 'enter' });
      if (!transition?.ok) result = { status: 'refused' };
      else {
        const state = await ctx.sessionModes.getState();
        if (state?.plan?.status !== 'active') result = { status: 'refused' };
        else {
          acceptPrompt(id, args.text);
          return;
        }
      }
    } else if (method === 'setMode') {
      const ctx = await rootContextOf();
      const mode = args.mode;
      const action = args.action;
      if (!['plan', 'goal'].includes(mode) ||
          (mode === 'plan' ? !['enter', 'exit'].includes(action) : !['enter', 'drop'].includes(action)) ||
          (mode === 'goal' && action === 'enter' && (typeof args.objective !== 'string' || !args.objective.trim())) ||
          typeof ctx.sessionModes?.set !== 'function' || typeof ctx.sessionModes.getState !== 'function' ||
          (action === 'enter' && ctx.getPendingPlanReview?.())) throw new Error();
      const transition = await ctx.sessionModes.set({ mode, action,
        ...(mode === 'goal' && action === 'enter' ? { objective: args.objective.trim() } : {}) });
      if (!transition?.ok) result = { status: 'refused' };
      else {
        const state = await ctx.sessionModes.getState();
        const active = state?.[mode]?.status === 'active';
        if (action === 'enter' && ctx.getPendingPlanReview?.()) {
          await ctx.sessionModes.set({ mode, action: mode === 'goal' ? 'drop' : 'exit' });
          const afterRollback = await ctx.sessionModes.getState();
          const resultingMode = ['plan', 'goal'].find(name => afterRollback?.[name]?.status === 'active') || 'tools';
          result = { status: 'refused', message: 'A plan review became active before the mode change completed.' };
          send({ type: 'mode', mode: resultingMode, objective: afterRollback?.goal?.objective });
        } else {
          const confirmed = active === (action === 'enter');
          const currentMode = ['plan', 'goal'].find(name => state?.[name]?.status === 'active') || 'tools';
          const objective = state?.goal?.objective;
          result = confirmed ? { status: 'changed', mode: currentMode, objective } : { status: 'refused' };
          send({ type: 'mode', mode: currentMode, objective });
        }
      }
    } else if (method === 'getMode') {
      const ctx = await rootContextOf();
      const state = await ctx.sessionModes?.getState?.();
      result = { mode: ['plan', 'goal'].find(mode => state?.[mode]?.status === 'active') || 'tools',
        objective: state?.goal?.objective };
    } else if (method === 'pendingPlan') {
      const ctx = await rootContextOf();
      result = { review: typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null };
    } else if (method === 'openPlanReview') {
      const ctx = await rootContextOf();
      result = typeof ctx.openPlanReview === 'function' ? await ctx.openPlanReview() : { status: 'refused' };
    } else if (method === 'answerPlan') {
      const ctx = await rootContextOf();
      const review = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
      if (!review || review.reviewId !== args.reviewId || !review.options.some(option => option.id === args.choice && option.enabled)) {
        result = { status: 'refused', message: 'Plan review is no longer current.' };
      } else if (args.choice === 'refine' && (typeof args.feedback !== 'string' || !args.feedback.trim())) {
        result = { status: 'refused', message: 'Request changes needs non-empty feedback.' };
      } else {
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
    } else result = { status: 'refused', message: 'OMP bridge operation unavailable.' };
    send({ type: 'response', id, result: result ?? null });
  } catch {
    send({ type: 'response', id, result: { status: 'refused', message: 'OMP refused the bridge operation.' } });
  }
}

host.on('data', chunk => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\n')) !== -1) {
    const line = input.slice(0, newline); input = input.slice(newline + 1);
    if (Buffer.byteLength(line) <= MAX_LINE) {
      try { void handle(JSON.parse(line)); } catch { /* malformed host frame is discarded */ }
    }
  }
});

function publishMode(state) {
  if (!state?.plan || !state?.goal) return;
  const mode = state.plan.status === 'active' ? 'plan' : state.goal.status === 'active' ? 'goal' : 'tools';
  send({ type: 'mode', mode, ...(mode === 'goal' && { objective: state.goal.objective }) });
}

export default function registerInteractiveBridge(pi) {
  piRef = pi;
  answerAskForm = installAskFormBridge(pi, send);
  pi.on('session_start', async (_event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    sendSession(ctx);
    void publishAsyncJobs(ctx);
    if (review) {
      void recordReview(ctx, review).catch(() => {});
      send({ type: 'plan_review_requested', review, sessionId: ctx.sessionManager?.getSessionId?.() });
    }
  });
  pi.on('session_switch', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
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
  for (const name of ['agent_start', 'message_start', 'message_update', 'message_end',
    'tool_execution_start', 'tool_stream_update', 'tool_execution_update', 'tool_execution_end', 'agent_end']) {
    pi.on(name, async (event, ctx) => {
      if (ctx?.agent?.kind !== 'main') return;
      rootContext = ctx;
      if (name === 'message_end' || name === 'agent_end') sendSession(ctx, name === 'agent_end');
      const projected = projectBridgeEvent({ ...event, type: name, agent: ctx.agent });
      for (const update of Array.isArray(projected) ? projected : projected ? [projected] : [])
        send({ type: 'turn', update });
      if (['agent_start', 'tool_execution_start', 'tool_execution_end', 'agent_end'].includes(name))
        void publishAsyncJobs(ctx);
    });
  }
}
