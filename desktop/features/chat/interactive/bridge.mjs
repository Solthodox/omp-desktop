import { createReadStream, writeSync } from 'node:fs';
import { projectBridgeEvent } from './event-projection.cjs';

const MAX_LINE = 256 * 1024;
const host = createReadStream(null, { fd: 3, autoClose: false });
let input = '', ready = false, piRef, rootContext;
const queuedEvents = [];
const safeString = (value, limit = 200000) => typeof value === 'string' ? value.slice(0, limit) : '';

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
async function rootContextOf() {
  if (!rootContext || rootContext.agent?.kind !== 'main') throw new Error('Root session unavailable.');
  return rootContext;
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
function sendSession(ctx) {
  if (ctx?.agent?.kind !== 'main') return;
  const manager = ctx.sessionManager;
  const sessionId = manager?.getSessionId?.();
  const sessionFile = manager?.getSessionFile?.();
  if (sessionId && sessionFile) send({ type: 'session', sessionId, sessionFile });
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
    if (method === 'send') {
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
        const answer = args.choice === 'refine' ? { feedback: args.feedback } : args.role ? { role: args.role } : undefined;
        const outcome = await ctx.resolvePlanReview(review.reviewId, args.choice, answer);
        const current = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
        if (outcome === false) result = { status: 'refused' };
        else if (args.choice === 'save' && current?.reviewId !== review.reviewId) {
          result = { status: 'uncertain', message: 'OMP accepted Save but the review changed before the outcome was confirmed.' };
        } else result = { status: 'resolved', reviewPending: current?.reviewId === review.reviewId };
      }
    } else result = { status: 'refused', message: 'OMP bridge operation unavailable.' };
    send({ type: 'response', id, result: result ?? null });
  } catch {
    send({ type: 'response', id, result: { status: 'refused', message: 'OMP refused the bridge operation.' } });
  }
}

host.on('data', chunk => {
  input += chunk.toString('utf8');
  if (Buffer.byteLength(input) > MAX_LINE * 2 && !input.includes('\n')) { input = ''; return; }
  let newline;
  while ((newline = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, newline); input = input.slice(newline + 1);
    if (Buffer.byteLength(line) <= MAX_LINE) {
      try { void handle(JSON.parse(line)); } catch { /* malformed host frame is discarded */ }
    }
  }
});

export default function registerInteractiveBridge(pi) {
  piRef = pi;
  pi.on('session_start', async (_event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    sendSession(ctx);
    const review = typeof ctx.getPendingPlanReview === 'function' ? safeReview(ctx.getPendingPlanReview()) : null;
    if (review) send({ type: 'plan_review_requested', review, sessionId: ctx.sessionManager?.getSessionId?.() });
  });
  pi.on('session_switch', async (_event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    sendSession(ctx);
  });
  pi.on('plan_review_requested', async (event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    const review = safeReview(event?.review || event);
    if (review) send({ type: 'plan_review_requested', review, sessionId: ctx.sessionManager?.getSessionId?.() });
  });
  pi.on('plan_review_resolved', async (event, ctx) => {
    if (ctx?.agent?.kind === 'main') send({ type: 'plan_review_resolved', reviewId: event?.reviewId, choice: event?.choice });
  });
  pi.on('mode_changed', async (event, ctx) => {
    if (ctx?.agent?.kind === 'main') send({ type: 'mode', mode: event?.mode });
  });
  for (const name of ['message_start', 'message_update', 'message_end', 'tool_execution_start', 'tool_execution_end', 'agent_end']) {
    pi.on(name, async (event, ctx) => {
      if (ctx?.agent?.kind !== 'main') return;
      rootContext = ctx;
      if (name === 'message_end') sendSession(ctx);
      const update = projectBridgeEvent({ ...event, type: name, agent: ctx.agent });
      if (update) send({ type: 'turn', update });
    });
  }
}
