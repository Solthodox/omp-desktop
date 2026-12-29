'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { scopeKey, createAssistantScopeBootstrap, assistantBootstrapScope } = require('./profile-reveal.cjs');

test('only same verified installation/profile/config/session roots permit a bounded bootstrap; revoke and mismatch fail closed', () => {
  const executable = '/fixture/bin/omp';
  const destination = { profile: { mode: 'named', name: 'qa' },
    agentConfig: { root: '/fixture/.omp/profiles/qa/agent' }, root: '/fixture/.omp/profiles/qa/agent/sessions' };
  const current = { scopeKey: scopeKey(executable, destination), executable, version: '19.6.1' };
  const seed = createAssistantScopeBootstrap(current, executable, destination, '/fixture/project', 7, 100);
  assert.ok(seed);
  const live = { epoch: 7, granted: true, allowed: true, executable, version: '19.6.1', now: 200 };
  assert.equal(assistantBootstrapScope(seed, live).scopeKey, current.scopeKey);
  assert.equal(assistantBootstrapScope(seed, { ...live, epoch: 8 }), null); // revoke/re-grant never resurrects seed
  assert.equal(assistantBootstrapScope(seed, { ...live, granted: false }), null); // disconnect/revoke
  assert.equal(assistantBootstrapScope(seed, { ...live, allowed: false }), null); // actual profile release
  assert.equal(assistantBootstrapScope(seed, { ...live, executable: '/other/omp' }), null);
  assert.equal(assistantBootstrapScope(seed, { ...live, version: '19.6.2' }), null);
  assert.equal(assistantBootstrapScope(seed, { ...live, now: 15100 }), null);
  assert.equal(createAssistantScopeBootstrap(current, executable, { ...destination,
    profile: { mode: 'named', name: 'unapproved' } }, '/fixture/project', 7, 100), null);
  assert.equal(createAssistantScopeBootstrap(current, executable, { ...destination,
    root: '/different/sessions' }, '/fixture/project', 7, 100), null);
  assert.equal(createAssistantScopeBootstrap(current, executable, { ...destination,
    agentConfig: { root: '/different/agent' } }, '/fixture/project', 7, 100), null);
  assert.equal(createAssistantScopeBootstrap(current, executable, null, '/fixture/project', 7, 100), null);
});
