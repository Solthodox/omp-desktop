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

test('Plan browser tokens allow observation only, including after workspace changes', async t => {
  const calls = [];
  const bridge = createBrowserBridge({ dispatch(key, { action }, readOnly) { calls.push([key, action, readOnly]); } });
  t.after(() => bridge.close());
  let workspace = 'first';
  const session = await bridge.issueSession(() => workspace, { readOnly: true });
  const send = action => fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ action, readOnly: false }),
  });
  assert.equal((await send('snapshot')).status, 200);
  workspace = 'second';
  assert.equal((await send('screenshot')).status, 200);
  for (const action of ['navigate', 'click', 'press', 'type', 'scroll', 'back', 'forward', 'reload'])
    assert.equal((await send(action)).status, 403, action);
  assert.deepEqual(calls, [['first', 'snapshot', true], ['second', 'screenshot', true]]);
  session.revoke();
  assert.equal((await send('snapshot')).status, 401);
});

test('plan-guarded browser tokens become writable when the writer leaves Plan mode', async t => {
  const calls = [];
  const bridge = createBrowserBridge({ dispatch(key, { action }, readOnly) { calls.push([key, action, readOnly]); } });
  t.after(() => bridge.close());
  let workspace = 'plan-workspace';
  let plan = true;
  const session = await bridge.issueSession(() => workspace, { readOnly: () => plan });
  const send = action => fetch(`${session.url}/action`, {
    method: 'POST',
    headers: { authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ action }),
  });
  assert.equal((await send('snapshot')).status, 200);
  assert.equal((await send('navigate')).status, 403);
  plan = false;
  workspace = 'execution-workspace';
  assert.equal((await send('reload')).status, 200);
  assert.deepEqual(calls, [
    ['plan-workspace', 'snapshot', true],
    ['execution-workspace', 'reload', false],
  ]);
  session.revoke();
  assert.equal((await send('snapshot')).status, 401);
});
