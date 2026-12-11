const assert = require('node:assert/strict');
const { test } = require('node:test');
const { sanitizeTurnError } = require('./error-text.cjs');
const { safeTurn } = require('./interactive/interactive-owner.cjs');

test('sanitizeTurnError strips ANSI/control chars, redacts credentials, and bounds length', () => {
  const raw = '\x1b[31mError:\x1b[0m Codex failed (code=cyber_policy) Authorization: Bearer TOP_SECRET_999 api_key="KEY_42" https://admin:pw@host.test/v1';
  const cleaned = sanitizeTurnError(raw);
  assert.match(cleaned, /Codex failed \(code=cyber_policy\)/);
  assert.doesNotMatch(cleaned, /\x1b|TOP_SECRET_999|KEY_42|admin:pw/);
  assert.equal(sanitizeTurnError('x'.repeat(1000), 100).length, 100);
});

test('safeTurn preserves sanitized errorHint on interactive result updates', () => {
  const safe = safeTurn({
    kind: 'result',
    status: 'error',
    settled: true,
    errorHint: 'Codex error event: flagged (code=cyber_policy) token=SECRET_VALUE',
  });
  assert.equal(safe.kind, 'result');
  assert.equal(safe.status, 'error');
  assert.match(safe.errorHint, /cyber_policy/);
  assert.doesNotMatch(safe.errorHint, /SECRET_VALUE/);
});
