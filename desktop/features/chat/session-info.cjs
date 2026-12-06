const tokenFields = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'total'];
const countFields = ['userMessages', 'assistantMessages', 'toolCalls', 'toolResults', 'totalMessages'];
const sessionFlags = ['isStreaming', 'isCompacting', 'isSettled', 'autoCompactionEnabled', 'fastModeEnabled',
  'fastModeActive', 'slowModeSupported', 'slowModeEnabled', 'hasPendingAsyncWork'];

const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const capacity = value => count(value) > 0 ? value : null;
const choose = (value, allowed) => allowed.includes(value) ? value : undefined;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function safeName(value) {
  return typeof value === 'string' ? value.slice(0, 256).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim() || undefined : undefined;
}

function safeCounterName(value) {
  return typeof value === 'string' && value.length <= 160 && !value.includes('://') &&
    /^[\p{L}\p{N}_./:@+-]+$/u.test(value) ? value : undefined;
}

function projectUsageState(state) {
  const context = state.contextUsage;
  const activity = {};
  for (const key of sessionFlags) if (typeof state[key] === 'boolean') activity[key] = state[key];
  for (const key of ['steeringMode', 'followUpMode']) activity[key] = choose(state[key], ['all', 'one-at-a-time']);
  activity.interruptMode = choose(state.interruptMode, ['immediate', 'wait']);
  activity.slowModeScope = choose(state.slowModeScope, ['session', 'global']);
  activity.tokensPerSecond = nonnegative(state.tokensPerSecond);
  activity.queuedMessageCount = count(state.queuedMessageCount);
  return { name: safeName(state.sessionName), activity,
    context: { tokens: count(context?.tokens), capacity: capacity(context?.contextWindow) ?? capacity(state.model?.contextWindow),
      percent: nonnegative(context?.percent) } };
}

function numbers(source, fields, parse) {
  return Object.fromEntries(fields.map(key => [key, parse(source?.[key])]));
}

function counters(source) {
  if (!record(source)) return undefined;
  const validKeys = Object.keys(source).filter(key => safeCounterName(key) && count(source[key]) !== null).sort();
  return validKeys.slice(0, 20).map(key => ({ name: key, count: source[key] }));
}

function projectSessionStats(stats) {
  if (!record(stats)) return undefined;
  return { messages: numbers(stats, countFields, count), tokens: numbers(stats.tokens, tokenFields, count),
    cost: nonnegative(stats.cost), premiumRequests: nonnegative(stats.premiumRequests),
    ...(record(stats.credits) && { credits: numbers(stats.credits, ['cost', 'committedCost', 'acuCost'], nonnegative) }),
    ...(record(stats.aiu) && { aiu: { nano: nonnegative(stats.aiu.nano), unknownCalls: count(stats.aiu.unknownCalls) } }),
    routedModels: counters(stats.routedModels), editRejections: counters(stats.editRejections) };
}

module.exports = { projectUsageState, projectSessionStats, safeName, safeCounterName };
