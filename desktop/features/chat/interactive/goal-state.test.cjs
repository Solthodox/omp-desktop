'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  GOAL_ACTIONS,
  parseTokenBudget,
  normalizeGoalState,
  sanitizeGuidedGoalArg,
} = require('./goal-state.cjs');

test('parseTokenBudget accepts positive integers and rejects invalid values', () => {
  assert.equal(parseTokenBudget(undefined), undefined);
  assert.equal(parseTokenBudget(''), undefined);
  assert.equal(parseTokenBudget(200000), 200000);
  assert.equal(parseTokenBudget('50000'), 50000);
  assert.equal(parseTokenBudget(0), null);
  assert.equal(parseTokenBudget(-10), null);
  assert.equal(parseTokenBudget('abc'), null);
  assert.equal(parseTokenBudget(1.5), null);
});

test('normalizeGoalState preserves active, paused, completed, and budget-limited distinctly', () => {
  assert.equal(normalizeGoalState(null), null);
  assert.equal(normalizeGoalState({ status: 'inactive', objective: 'x' }), null);
  assert.equal(normalizeGoalState({ status: 'dropped', objective: 'x' }), null);

  const active = normalizeGoalState({
    id: 'goal-1',
    objective: 'Ship goal parity',
    status: 'active',
    tokensUsed: 1200,
    tokenBudget: 50000,
    timeUsedSeconds: 42.6,
  });
  assert.deepEqual(active, {
    id: 'goal-1',
    objective: 'Ship goal parity',
    status: 'active',
    tokensUsed: 1200,
    tokenBudget: 50000,
    timeUsedSeconds: 43,
  });

  const paused = normalizeGoalState({ objective: 'Hold steady', status: 'paused', tokensUsed: 500 });
  assert.equal(paused.status, 'paused');
  assert.equal(paused.tokenBudget, undefined);

  const limited = normalizeGoalState({ objective: 'Budgeted run', status: 'budget-limited', tokensUsed: 5000, tokenBudget: 5000 });
  assert.equal(limited.status, 'budget-limited');
  assert.notEqual(limited.status, 'completed');

  const completed = normalizeGoalState({ objective: 'Done', status: 'completed', tokensUsed: 3200, tokenBudget: 5000 });
  assert.equal(completed.status, 'completed');
});

test('GOAL_ACTIONS includes full OMP goal lifecycle and sanitizeGuidedGoalArg strips control characters', () => {
  for (const action of ['enter', 'pause', 'resume', 'drop', 'edit']) {
    assert.equal(GOAL_ACTIONS.has(action), true, action);
  }
  assert.equal(sanitizeGuidedGoalArg('  build\nauth\r\nflow  '), 'build auth flow');
  assert.equal(sanitizeGuidedGoalArg(''), '');
});
