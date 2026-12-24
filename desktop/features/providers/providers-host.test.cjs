'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { configureProviderFixture } = require('../../test/helpers/provider-fixture.cjs');
const { createProvidersHost } = require('./providers-host.cjs');

const run = promisify(execFile);
const omp = process.env.OMP_DESKTOP_TEST_CLI;

function eventQueue() {
  const events = [];
  const waiters = new Set();
  return {
    events,
    push(event) {
      events.push(event);
      for (const waiter of [...waiters]) {
        if (!waiter.predicate(event)) continue;
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    },
    wait(predicate, timeout = 30000) {
      const found = events.find(predicate);
      if (found) return Promise.resolve(found);
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error('Timed out waiting for a provider event.'));
        }, timeout);
        waiter.timer.unref?.();
        waiters.add(waiter);
      });
    },
  };
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, response => {
      response.resume();
      response.on('end', resolve);
    });
    request.on('error', reject);
    request.setTimeout(10000, () => request.destroy(new Error('Fixture callback timed out.')));
  });
}

test('providers host: list, API-key and OAuth flows, logout, policy boundaries and worker reset', {
  skip: !omp || !path.isAbsolute(omp), timeout: 180000,
}, async t => {
  const fixture = await createResumeFixture(omp);
  let host;
  t.after(async () => {
    try { host?.dispose(); } finally { await fixture.close(); }
  });
  configureProviderFixture(fixture.agent);
  const profile = { mode: 'named', name: 'qa' };
  const cwd = fixture.project('providers');
  const opened = [];
  const authChanged = [];
  host = createProvidersHost({
    resolveScope: async requested => {
      assert.deepEqual(requested, profile);
      return {
        executable: omp, cwd, args: ['--profile', 'qa'],
        env: { ...fixture.env }, scopeKey: JSON.stringify([fixture.env.HOME, cwd]),
      };
    },
    extensionPath: path.join(__dirname, 'providers-bridge.mjs'),
    openExternal: async url => { opened.push(url); },
    onAuthChanged: async (changedProfile, providerId) => { authChanged.push([changedProfile, providerId]); },
  });

  const start = async providerId => {
    const events = eventQueue();
    const result = await host.startLogin(profile, providerId, event => events.push(event));
    assert.equal(result.status, 'started', JSON.stringify(result));
    return { loginId: result.loginId, events, wait: predicate => events.wait(predicate) };
  };
  const authExport = async () => {
    const { stdout } = await run(omp, ['--profile', 'qa', 'auth', 'export'], {
      env: fixture.env, cwd, timeout: 30000,
    });
    return JSON.parse(stdout);
  };

  // List shape and sanitization.
  const listed = await host.list(profile);
  assert.equal(listed.status, 'ok');
  assert.ok(listed.providers.length <= 300);
  const byId = new Map(listed.providers.map(provider => [provider.id, provider]));
  const deepseek = byId.get('deepseek');
  assert.ok(deepseek, 'deepseek must be listed');
  assert.equal(deepseek.loginKind, 'api-key');
  assert.equal(deepseek.keyPageUrl, 'https://platform.deepseek.com/api_keys');
  assert.equal(deepseek.stored, false);
  assert.equal(byId.get('openai-codex')?.loginGroup?.title, 'OpenAI');
  assert.equal(byId.get('openai-codex-device')?.loginGroup?.title, 'OpenAI');
  assert.ok(byId.has('fixture-oauth'), 'fixture-oauth must be listed');
  assert.ok(byId.has('fixture-key'), 'fixture-key must be listed');
  assert.equal(byId.has('bad id'), false, 'invalid provider ids must be dropped');
  const long = byId.get('fixture-long');
  assert.ok(long, 'valid fixture provider with oversized name must survive');
  assert.equal(long.name.length, 200, 'oversized provider names must be capped');

  // API-key flow through built-in lm-studio.
  let login = await start('lm-studio');
  const lmPrompt = await login.wait(event => event.type === 'prompt');
  assert.match(lmPrompt.message, /LM Studio API key/);
  assert.equal(lmPrompt.secret, false);
  const lmAnswer = await host.answerLogin(profile, {
    loginId: login.loginId, promptId: lmPrompt.promptId, value: 'lm-studio-test-key',
  });
  assert.equal(lmAnswer.status, 'ok');
  const lmDone = await login.wait(event => event.type === 'done');
  assert.equal(lmDone.identity?.type, 'api_key');
  let current = await host.list(profile);
  const storedLmStudio = current.providers.find(provider => provider.id === 'lm-studio');
  assert.equal(storedLmStudio.stored, true);
  assert.equal(storedLmStudio.accounts.length, 1);
  assert.equal(storedLmStudio.accounts[0].type, 'api_key');
  const lmCredentialId = storedLmStudio.accounts[0].credentialId;
  let exported = await authExport();
  assert.equal(exported.version, 1);
  assert.ok(Array.isArray(exported.credentials));
  const lmExported = exported.credentials.find(entry => entry.provider === 'lm-studio' &&
    JSON.stringify(entry.credential).includes('lm-studio-test-key'));
  assert.ok(lmExported, 'OMP must have stored the lm-studio key');
  assert.ok(!JSON.stringify(listed).includes('lm-studio-test-key'), 'list must never contain credential bytes');

  // Fixture API-key provider rejects the wrong key, then succeeds on retry.
  login = await start('fixture-key');
  let prompt = await login.wait(event => event.type === 'prompt');
  assert.match(prompt.message, /Fixture Key API key/);
  assert.equal((await host.answerLogin(profile, {
    loginId: login.loginId, promptId: prompt.promptId, value: 'wrong',
  })).status, 'ok');
  const failedKey = await login.wait(event => event.type === 'error');
  assert.match(failedKey.message, /Invalid fixture API key/);
  login = await start('fixture-key');
  prompt = await login.wait(event => event.type === 'prompt');
  assert.equal((await host.answerLogin(profile, {
    loginId: login.loginId, promptId: prompt.promptId, value: 'sk-fixture-test-key',
  })).status, 'ok');
  const fixtureKeyDone = await login.wait(event => event.type === 'done');
  assert.equal(fixtureKeyDone.identity?.type, 'api_key');
  current = await host.list(profile);
  const storedFixtureKey = current.providers.find(provider => provider.id === 'fixture-key');
  assert.equal(storedFixtureKey.stored, true);
  assert.equal(storedFixtureKey.accounts.length, 1);

  // OAuth loopback flow: auth event, one validated openExternal call, HTTP callback completion.
  opened.length = 0;
  login = await start('fixture-oauth');
  const auth = await login.wait(event => event.type === 'auth');
  assert.match(auth.url, /^http:\/\/127\.0\.0\.1:\d+\/fixture-callback$/);
  assert.match(auth.instructions, /FIXTURE-1234/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(opened.filter(url => url === auth.url).length, 1, 'host must open the validated auth URL once');
  await httpGet(auth.url);
  const oauthDone = await login.wait(event => event.type === 'done');
  assert.equal(oauthDone.identity?.type, 'oauth');
  assert.equal(oauthDone.identity?.email, 'fixture@example.test');
  current = await host.list(profile);
  let storedOAuth = current.providers.find(provider => provider.id === 'fixture-oauth');
  assert.equal(storedOAuth.stored, true);
  assert.equal(storedOAuth.accounts.length, 1);
  assert.equal(storedOAuth.accounts[0].type, 'oauth');
  exported = await authExport();
  assert.ok(exported.credentials.some(entry => entry.provider === 'fixture-oauth' &&
    JSON.stringify(entry.credential).includes('fixture-access')), 'OMP must have stored the fixture OAuth credential');

  // Cancel path leaves the stored account count unchanged, then a fresh login reuses the worker.
  login = await start('fixture-oauth');
  const cancelAuth = await login.wait(event => event.type === 'auth');
  assert.ok(cancelAuth.url.startsWith('http://127.0.0.1:'));
  assert.equal((await host.cancelLogin(profile, login.loginId)).status, 'ok');
  const cancelled = await login.wait(event => event.type === 'cancelled');
  assert.equal(cancelled.type, 'cancelled');
  current = await host.list(profile);
  storedOAuth = current.providers.find(provider => provider.id === 'fixture-oauth');
  assert.equal(storedOAuth.accounts.length, 1, 'cancel must not add a second account');
  login = await start('fixture-oauth');
  const retryAuth = await login.wait(event => event.type === 'auth');
  await httpGet(retryAuth.url);
  const retryDone = await login.wait(event => event.type === 'done');
  assert.equal(retryDone.identity?.email, 'fixture@example.test');

  // Logout removes only the selected credential; the OAuth account remains.
  assert.equal((await host.logout(profile, 'lm-studio', lmCredentialId, 'disconnect')).status, 'ok');
  current = await host.list(profile);
  assert.equal(current.providers.find(provider => provider.id === 'lm-studio').stored, false);
  assert.equal(current.providers.find(provider => provider.id === 'lm-studio').accounts.length, 0);
  assert.equal(current.providers.find(provider => provider.id === 'fixture-oauth').accounts.length, 1);
  const missing = await host.logout(profile, 'lm-studio', 999999, 'disconnect');
  assert.ok(['missing', 'error'].includes(missing.status), JSON.stringify(missing));
  current = await host.list(profile);
  assert.equal(current.providers.find(provider => provider.id === 'fixture-oauth').accounts.length, 1);
  assert.ok(authChanged.some(([, id]) => id === 'fixture-oauth') || authChanged.length > 0);

  // Policy checks: busy, stale prompt, oversized and NUL answers, unknown link, reset mid-login.
  login = await start('fixture-oauth');
  await login.wait(event => event.type === 'auth');
  assert.equal((await host.startLogin(profile, 'lm-studio', () => {})).status, 'busy');
  assert.equal((await host.cancelLogin(profile, login.loginId)).status, 'ok');
  await login.wait(event => event.type === 'cancelled');

  login = await start('fixture-key');
  prompt = await login.wait(event => event.type === 'prompt');
  assert.equal((await host.answerLogin(profile, {
    loginId: login.loginId, promptId: 'wrong-prompt', value: 'x',
  })).status, 'stale');
  assert.equal((await host.answerLogin(profile, {
    loginId: login.loginId, promptId: prompt.promptId, value: 'x'.repeat(17000),
  })).status, 'invalid');
  assert.equal((await host.answerLogin(profile, {
    loginId: login.loginId, promptId: prompt.promptId, value: 'ab\u0000cd',
  })).status, 'invalid');
  assert.equal((await host.cancelLogin(profile, login.loginId)).status, 'ok');
  await login.wait(event => event.type === 'cancelled');

  assert.equal((await host.openLink(profile, 'fixture-missing', 'key')).status, 'unavailable');
  const keyLink = await host.openLink(profile, 'deepseek', 'key');
  assert.equal(keyLink.status, 'ok');
  assert.ok(opened.includes('https://platform.deepseek.com/api_keys'));

  login = await start('fixture-oauth');
  await login.wait(event => event.type === 'auth');
  host.reset('This selection changed.');
  const resetError = await login.wait(event => event.type === 'error');
  assert.equal(resetError.message, 'This selection changed.');
  current = await host.list(profile);
  assert.equal(current.status, 'ok');
  assert.ok(current.providers.some(provider => provider.id === 'deepseek'));
});
