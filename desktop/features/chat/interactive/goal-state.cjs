'use strict';

const GOAL_STATUSES = new Set(['active', 'paused', 'completed', 'dropped', 'budget-limited', 'inactive']);
const GOAL_ACTIONS = new Set(['enter', 'pause', 'resume', 'drop', 'edit']);
const MAX_OBJECTIVE = 10000;
const MAX_TOKEN_BUDGET = 1_000_000_000;

function parseTokenBudget(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const num = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isSafeInteger(num) || num <= 0 || num > MAX_TOKEN_BUDGET) return null;
  return num;
}

function normalizeGoalState(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = typeof raw.status === 'string' && GOAL_STATUSES.has(raw.status) ? raw.status : 'inactive';
  if (status === 'inactive' || status === 'dropped') return null;
  const objective = typeof raw.objective === 'string' ? raw.objective.trim().slice(0, MAX_OBJECTIVE) : '';
  if (!objective && status !== 'completed' && status !== 'budget-limited') return null;
  const tokensUsed = Number.isSafeInteger(raw.tokensUsed) && raw.tokensUsed >= 0 ? raw.tokensUsed : 0;
  const tokenBudget = Number.isSafeInteger(raw.tokenBudget) && raw.tokenBudget > 0 ? raw.tokenBudget : undefined;
  const timeUsedSeconds = Number.isFinite(raw.timeUsedSeconds) && raw.timeUsedSeconds >= 0 ? Math.round(raw.timeUsedSeconds) : 0;
  return {
    ...(typeof raw.id === 'string' && raw.id ? { id: raw.id.slice(0, 128) } : {}),
    objective,
    status,
    tokensUsed,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    timeUsedSeconds,
  };
}

function sanitizeGuidedGoalArg(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 1000);
}

module.exports = {
  GOAL_STATUSES,
  GOAL_ACTIONS,
  MAX_OBJECTIVE,
  MAX_TOKEN_BUDGET,
  parseTokenBudget,
  normalizeGoalState,
  sanitizeGuidedGoalArg,
};
