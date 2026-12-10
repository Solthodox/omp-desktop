'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBrowserBridge } = require('./browser-bridge.cjs');

test('browser bridge binds loopback only, enforces bearer tokens, and dispatches bounded actions', async t => {
  const received = [];
  const bridge = createBrowserBridge({
    async dispatch(workspaceKey, payload) {
      received.push({ workspaceKey, payload });
      return { ok: true, workspaceKey, action: payload.action };
    },
  });
  t.after(() => bridge.close());

  const session = await bridge.issueSession(() => 'workspace-A');
  assert.match(session.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(session.token.length, 64);

  // Missing token -> 401
  const noAuth = await fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'snapshot' }),
  });
  assert.equal(noAuth.status, 401);

  // Wrong token -> 401
  const badAuth = await fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ action: 'snapshot' }),
  });
  assert.equal(badAuth.status, 401);

  // Unsupported action -> 400
  const badAction = await fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ action: 'exec_shell' }),
  });
  assert.equal(badAction.status, 400);

  // Valid action -> 200
  const good = await fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ action: 'click', index: 2 }),
  });
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), { ok: true, workspaceKey: 'workspace-A', action: 'click' });
  assert.equal(received.length, 1);

  // Revoked token -> 401
  session.revoke();
  const afterRevoke = await fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ action: 'snapshot' }),
  });
  assert.equal(afterRevoke.status, 401);
});
