'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CODEX_DICTATION_PROVIDER: provider, CODEX_DICTATION_MODEL } = require('./codex-provider.cjs');

test('Codex Desktop dictation is an explicit experimental opt-in descriptor', () => {
  assert.equal(provider.id, 'omp-codex-dictation');
  assert.equal(provider.status, 'opt-in');
  assert.equal(provider.selectable, true);
  assert.equal(provider.model, CODEX_DICTATION_MODEL);
  assert.equal(provider.model, 'omp-codex-dictation/codex-dictation');
  assert.match(provider.message, /experimental/i);
  assert.match(provider.message, /private dictation service/i);
});

test('Codex metadata cannot be mutated into a working provider', () => {
  assert.ok(Object.isFrozen(provider));
  assert.throws(() => { provider.selectable = false; }, TypeError);
  assert.doesNotThrow(() => structuredClone(provider));
});
