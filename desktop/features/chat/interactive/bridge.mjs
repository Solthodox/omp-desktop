import { createReadStream, writeSync } from 'node:fs';
import { projectBridgeEvent } from './event-projection.cjs';
import chatOptions from '../../models/chat-options.cjs';
import { installAskFormBridge } from './ask-form-bridge.mjs';
import { handleLiveSettingsRequest } from '../../settings/live-settings-bridge.mjs';
import { projectSkillCommands, SKILL_PREFIX, skillInvocation, advisorOutput, compactError } from '../composer-commands.cjs';
import { composerMcpStatus } from '../composer-mcp.mjs';
import { MAX_LINE, MAX_SKILL_LINE, sidebandReader } from './sideband-frames.cjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { asyncJobRows } = require('./async-jobs.cjs');

const SKILL_REFUSED = { status: 'refused', message: 'OMP could not load or start this skill. The draft was kept.' };
const host = createReadStream(null, { fd: 3, autoClose: false });
let ready = false, piRef, rootContext, answerAskForm = () => false, composerBusy = false, agentEnds = 0;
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

const skillUpdate = frame => frame.type === 'turn' && frame.update?.kind === 'user' && frame.update.skill === true;
function send(message) {
  if (!ready && message.type !== 'ready' && message.type !== 'response') {
    if (queuedEvents.length < 128) queuedEvents.push(message);
    return true;
  }
  const line = JSON.stringify(message) + '\n';
  const bytes = Buffer.byteLength(line);
  if (bytes > MAX_LINE && (!skillUpdate(message) || bytes > MAX_SKILL_LINE)) return false;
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
    } else if (method === 'send') {
      const ctx = await rootContextOf();
      if (composerBusy || typeof args.text !== 'string' || !args.text.trim() || typeof piRef.sendUserMessage !== 'function' ||
          !ctx.isIdle?.() || ctx.getPendingPlanReview?.()) throw new Error();
      acceptPrompt(id, args.text);
      return;
    } else if (method === 'steer') {
      const ctx = await rootContextOf();
      if (composerBusy || typeof args.text !== 'string' || !args.text.trim() || typeof piRef.sendUserMessage !== 'function' ||
          ctx.getPendingPlanReview?.()) throw new Error();
      const pending = piRef.sendUserMessage(args.text, { deliverAs: 'steer' });
      if (pending === false) {
        send({ type: 'response', id, result: { status: 'refused' } });
        return;
      }
      send({ type: 'response', id, result: { status: 'admitted' } });
      Promise.resolve(pending).catch(() => {});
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
      const goalActions = ['enter', 'pause', 'resume', 'drop', 'edit'];
      const needsObjective = mode === 'goal' && (action === 'enter' || action === 'edit');
      const tokenBudget = Number.isSafeInteger(args.tokenBudget) && args.tokenBudget > 0 ? args.tokenBudget : undefined;
      if (!['plan', 'goal'].includes(mode) ||
          (mode === 'plan' ? !['enter', 'exit'].includes(action) : !goalActions.includes(action)) ||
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
            (state?.goal?.status === 'active' || state?.goal?.status === 'paused') ? 'goal' : 'tools';
          const goalPayload = goalFromModeState(state);
          result = { status: 'changed', mode: currentMode, objective: goalPayload?.objective, goal: goalPayload };
          publishMode(state);
        }
      }
    } else if (method === 'getMode') {
      const ctx = await rootContextOf();
      const state = await ctx.sessionModes?.getState?.();
      const currentMode = state?.plan?.status === 'active' ? 'plan' :
        (state?.goal?.status === 'active' || state?.goal?.status === 'paused') ? 'goal' : 'tools';
      const goalPayload = goalFromModeState(state);
      result = { mode: currentMode, objective: goalPayload?.objective, goal: goalPayload };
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

host.on('data', sidebandReader(frame => frame.type === 'request' && frame.method === 'invokeComposerSkill',
  frame => { void handle(frame); }));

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
    (state.goal.status === 'active' || state.goal.status === 'paused') ? 'goal' : 'tools';
  const goal = goalFromModeState(state);
  send({ type: 'mode', mode, ...(goal?.objective ? { objective: goal.objective } : {}), goal });
  send({ type: 'goal', goal });
}

export default function registerInteractiveBridge(pi) {
  piRef = pi;
  answerAskForm = installAskFormBridge(pi, send);
  pi.on('session_start', async (_event, ctx) => {
    if (ctx?.agent?.kind !== 'main') return;
    rootContext = ctx;
    sendSession(ctx);
    publishMode(ctx.sessionModes?.getState?.());
    void publishAsyncJobs(ctx);
    const review = safeReview(ctx.getPendingPlanReview?.());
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
      if (['agent_start', 'tool_execution_start', 'tool_execution_end', 'agent_end'].includes(name))
        void publishAsyncJobs(ctx);
    });
  }
}
