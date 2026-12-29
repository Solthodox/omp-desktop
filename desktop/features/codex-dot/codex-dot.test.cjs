'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { getCodexDotPrefs, updateCodexDotPrefs, DEFAULTS } = require('./preferences.cjs');
const {
  PRODUCTION_DOT_URL,
  resolveDotHomeUrl,
  isTrustedDotOrigin,
  isAllowedNavigationUrl,
  isAllowedPopupUrl,
  isSafeExternalUrl,
  chromeCompatibleUserAgent,
  sanitizeDotRequestHeaders,
} = require('./dot-url.cjs');
const {
  PRODUCTION_API_BASE,
  PRODUCTION_REGISTRY_BASE,
  resolveApiBase,
  resolveRegistryBase,
  ensureInstallationId,
  parseRendezvousLine,
  createCodexRemoteHost,
} = require('./remote-host.cjs');
const { createCodexDotHost, toSurfaceBounds, extractDotNameFromTitle } = require('./dot-host.cjs');
const { registerSessionPermissions } = require('../browser/session-permissions.cjs');

function syntheticJwt({ expOffsetSec = 3600, accountId = 'acct-test-123', planType = 'plus' } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + expOffsetSec,
    'https://api.openai.com/auth': {
      chatgpt_account_id: accountId,
      chatgpt_plan_type: planType,
    },
  })).toString('base64url');
  return `${header}.${payload}.synthetic`;
}

async function makeTempDir(t, prefix = 'omp-codex-dot-test-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => { await fsp.rm(dir, { recursive: true, force: true }); });
  return dir;
}

async function writeFakeCodex(dir, recordFile, { supportExecServer = true, dropThenRecover = false } = {}) {
  const bin = path.join(dir, 'codex');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const recordFile = ${JSON.stringify(recordFile)};
const supportExecServer = ${JSON.stringify(supportExecServer)};
const dropThenRecover = ${JSON.stringify(dropThenRecover)};
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.179.0-fixture');
  process.exit(0);
}
if (args.includes('exec-server') && args.includes('--help')) {
  if (supportExecServer) {
    console.log('Usage: codex exec-server --concurrent-requests <N> --remote <URL> --environment-id <ID> --exit-on-stdin-close');
    process.exit(0);
  }
  console.log('Usage: codex exec-server --listen <URL>');
  process.exit(0);
}
if (args.includes('exec-server')) {
  fs.writeFileSync(recordFile, JSON.stringify({
    pid: process.pid,
    args,
    exitOnStdinClose: process.env.CODEX_EXEC_SERVER_EXIT_ON_STDIN_CLOSE || '',
    logFormat: process.env.LOG_FORMAT || '',
    rustLog: process.env.RUST_LOG || '',
  }));
  const emit = (outcome, reason) => {
    process.stderr.write(JSON.stringify({
      target: 'codex_exec_server::remote',
      fields: {
        noise_event: 'rendezvous_connection',
        noise_outcome: outcome,
        ...(reason ? { noise_reason: reason } : {}),
      },
    }) + '\\n');
  };
  setTimeout(() => emit('ok'), 40);
  if (dropThenRecover) {
    setTimeout(() => emit('disconnected', 'transport_closed'), 220);
    setTimeout(() => emit('ok'), 360);
  }
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  return;
}
process.exit(2);
`;
  await fsp.writeFile(bin, script, { mode: 0o755 });
  return bin;
}

async function startMockDotBackend(t, {
  expectedToken,
  expectedAccountId,
  adminBlocked = false,
  requireReplace = true,
  initialOtherAttached = {
    kind: 'user',
    environment_id: 'env-other-codex-desktop',
    display_name: 'Old-Laptop',
    computer_type: 'app_connection',
    installation_id: '00000000-0000-4000-8000-000000000001',
    is_attached: true,
    status: 'offline',
  },
} = {}) {
  const requests = [];
  let registered = null;
  let attachedEnvId = initialOtherAttached ? initialOtherAttached.environment_id : null;
  let registryStatus = 'connected';

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = rawBody ? JSON.parse(rawBody) : null; } catch { /* ignore */ }
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({
      method: req.method,
      pathname: url.pathname,
      search: url.search,
      authorization: req.headers.authorization || '',
      accountId: req.headers['chatgpt-account-id'] || '',
      body,
    });

    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'unauthorized' }));
      return;
    }
    if (expectedAccountId && req.headers['chatgpt-account-id'] !== expectedAccountId) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ detail: 'wrong account' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/backend-api/flora/cca/executor') {
      registered = {
        executor_id: 'env-omp-desktop-123',
        installation_id: body?.installation_id || '',
        display_name: body?.displayName || 'Linux (OMP Desktop)',
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        executor_id: registered.executor_id,
        custom_display_name: null,
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/backend-api/tbo') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{
          id: 'tbo-dot-1',
          is_primary: true,
          status: 'active',
          display_name: 'Xabiero',
          active_root_thread_id: 'thread-dot-1',
        }],
      }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/backend-api/tbo/tbo-dot-1/computers') {
      const computers = [];
      if (initialOtherAttached) {
        computers.push({
          ...initialOtherAttached,
          is_attached: attachedEnvId === initialOtherAttached.environment_id,
        });
      }
      if (registered) {
        computers.push({
          kind: 'user',
          environment_id: registered.executor_id,
          display_name: registered.display_name,
          computer_type: 'app_connection',
          installation_id: registered.installation_id,
          is_attached: attachedEnvId === registered.executor_id,
          status: registryStatus === 'connected' ? 'online' : 'offline',
        });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        thread_id: 'thread-dot-1',
        local_computer_access_disabled_by_admin: adminBlocked,
        computers,
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/backend-api/tbo/tbo-dot-1/computers/env-omp-desktop-123/connect') {
      if (requireReplace) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ detail: 'single computer already attached' }));
        return;
      }
      attachedEnvId = 'env-omp-desktop-123';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/backend-api/tbo/tbo-dot-1/computers/env-omp-desktop-123/connect-and-replace') {
      attachedEnvId = 'env-omp-desktop-123';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/backend-api/tbo/tbo-dot-1/computers/env-omp-desktop-123/disconnect') {
      if (attachedEnvId === 'env-omp-desktop-123') attachedEnvId = null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === 'GET' && url.pathname === '/registry/api/cloud/environment/env-omp-desktop-123/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ environment_id: 'env-omp-desktop-123', status: registryStatus }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'not found' }));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const addr = server.address();
  t.after(async () => { await new Promise(done => server.close(() => done())); });
  return {
    apiBase: `http://127.0.0.1:${addr.port}/backend-api`,
    registryBase: `http://127.0.0.1:${addr.port}/registry/api`,
    requests,
    getAttachedEnvId: () => attachedEnvId,
    setAttachedEnvId: id => { attachedEnvId = id; },
    setRegistryStatus: s => { registryStatus = s; },
  };
}

test('preferences default to disabled and persist atomically', async t => {
  const dir = await makeTempDir(t);
  assert.deepEqual(await getCodexDotPrefs(dir), DEFAULTS);
  assert.equal(DEFAULTS.enabled, false);
  assert.equal(DEFAULTS.persistSession, true);
  assert.equal(DEFAULTS.dotName, '');

  const defaultComputer = { always: false, target: 'current', binding: '' };
  const enabled = await updateCodexDotPrefs(dir, { enabled: true });
  assert.deepEqual(enabled, { enabled: true, persistSession: true, dotName: '', startupConnection: null, computerAccess: defaultComputer });
  assert.deepEqual(await getCodexDotPrefs(dir), { enabled: true, persistSession: true, dotName: '', startupConnection: null, computerAccess: defaultComputer });

  const named = await updateCodexDotPrefs(dir, { dotName: '  Xabiero\u0007\n  ' });
  assert.deepEqual(named, { enabled: true, persistSession: true, dotName: 'Xabiero', startupConnection: null, computerAccess: defaultComputer });

  const ephemeral = await updateCodexDotPrefs(dir, { persistSession: false });
  assert.deepEqual(ephemeral, { enabled: true, persistSession: false, dotName: 'Xabiero', startupConnection: null, computerAccess: defaultComputer });
  assert.deepEqual(await getCodexDotPrefs(dir), { enabled: true, persistSession: false, dotName: 'Xabiero', startupConnection: null, computerAccess: defaultComputer });

  await fsp.writeFile(path.join(dir, 'codex-dot-preferences.json'), '{not-valid-json');
  assert.deepEqual(await getCodexDotPrefs(dir), DEFAULTS);

  assert.equal(extractDotNameFromTitle('Xabiero - ChatGPT'), 'Xabiero');
  assert.equal(extractDotNameFromTitle('ChatGPT'), '');
  assert.equal(extractDotNameFromTitle('Dot'), '');
});

test('startup choice: native cancel/default off, retained only for opted-in scope, restores once without POST, disconnect clears', async t => {
  const dir = await makeTempDir(t), userDataDir = path.join(dir, 'electron'), home = path.join(dir, 'home');
  await fsp.mkdir(path.join(home, '.codex'), { recursive: true });
  await fsp.mkdir(userDataDir);
  const authFile = path.join(home, '.codex', 'auth.json');
  const token = syntheticJwt({ accountId: 'test-user' });
  await fsp.writeFile(authFile, JSON.stringify({ auth_mode: 'chatgpt', tokens: { account_id: 'test-user', access_token: token } }));
  const backend = await startMockDotBackend(t, { expectedToken: token, expectedAccountId: 'test-user' });
  const bin = await writeFakeCodex(dir, path.join(dir, 'args.json'));
  const env = { HOME: home, PATH: process.env.PATH, OMP_DESKTOP_CODEX_CLI: bin, OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
    OMP_DESKTOP_CODEX_DOT_API_BASE_URL: backend.apiBase, OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: backend.registryBase };
  let decisions = [], allow = true;
  function launch() {
    const h = createCodexDotHost({ userDataDir, env,
      computerHost: { status: () => ({ mode: 'off' }), setRemoteState: async () => {}, codexConnection: async () => ({}) },
      confirm: async q => { decisions.push(q.title); return allow; }, surfaceFactory() { assert.fail('Must not open embedded chat.'); } });
    t.after(() => h.shutdown());
    return h;
  }
  const first = launch();
  await first.setStartupScope('profile-a');
  await first.setEnabled(true);
  assert.equal(backend.requests.length, 0);
  assert.equal((await first.remoteAction('start')).status, 'started');
  allow = false;
  assert.equal((await first.remoteAction('startup-on')).status, 'canceled');
  assert.equal((await getCodexDotPrefs(userDataDir)).startupConnection, null);
  allow = true;
  assert.equal((await first.remoteAction('startup-on')).status, 'ready');
  const stored = await getCodexDotPrefs(userDataDir);
  assert.ok(stored.startupConnection);
  assert.equal(stored.computerAccess.always, false);
  assert.doesNotMatch(JSON.stringify(stored), /test-user|profile-a|\.synthetic/);
  assert.deepEqual(decisions, ['Connect this PC to Dot?', 'Reconnect this PC when OMP Desktop starts?', 'Reconnect this PC when OMP Desktop starts?']);
  await first.shutdown();
  decisions = []; const initialCount = backend.requests.length;
  const other = launch(); await other.setStartupScope('profile-b');
  assert.equal(backend.requests.length, initialCount); await other.shutdown();
  const restored = launch();
  await Promise.all([restored.setStartupScope('profile-a'), restored.setStartupScope('profile-a')]);
  const s = await restored.status();
  assert.equal(s.remote.executor.attachmentVerified, true); assert.equal(s.chatOpen, false);
  assert.equal(s.startupConnection.enabled, true); assert.deepEqual(decisions, []);
  assert.ok(backend.requests.length > initialCount);
  assert.ok(backend.requests.slice(initialCount).every(r => r.method === 'GET'));
  assert.equal((await restored.remoteAction('stop')).status, 'stopped');
  assert.equal((await getCodexDotPrefs(userDataDir)).startupConnection, null);
  await restored.shutdown();
  const count = backend.requests.length, revoked = launch();
  await revoked.setStartupScope('profile-a'); assert.equal(backend.requests.length, count);
  // Explicit Disconnect already cleared the setting; synthetic persistence below represents prior boots.
  // Simulate a remembered preference from a different identity and a signed-out restart.
  await updateCodexDotPrefs(userDataDir, { startupConnection: { ...stored.startupConnection, binding: 'f'.repeat(64) } });
  const mismatch = launch(); await mismatch.setStartupScope('profile-a');
  assert.equal((await mismatch.status()).remote?.executor?.running || false, false);
  assert.equal((await getCodexDotPrefs(userDataDir)).startupConnection, null);
  assert.ok(backend.requests.slice(count).every(r => r.method === 'GET'));
  await updateCodexDotPrefs(userDataDir, { startupConnection: stored.startupConnection });
  backend.setAttachedEnvId('env-other-codex-desktop');
  const replaced = launch(); const replacedAt = backend.requests.length;
  await replaced.setStartupScope('profile-a');
  assert.ok(backend.requests.slice(replacedAt).every(r => r.method === 'GET'));
  assert.equal(backend.getAttachedEnvId(), 'env-other-codex-desktop');
  assert.equal((await getCodexDotPrefs(userDataDir)).startupConnection, null);
  await updateCodexDotPrefs(userDataDir, { startupConnection: stored.startupConnection });
  await fsp.unlink(authFile); const signedOut = launch(); await signedOut.setStartupScope('profile-a');
  assert.equal((await getCodexDotPrefs(userDataDir)).startupConnection, null);
});

test('profile change and revocation cancel a pending native startup confirmation', async t => {
  const dir = await makeTempDir(t);
  const entered = Promise.withResolvers(), decision = Promise.withResolvers();
  const snapshot = { auth: { available: true }, executor: { running: true, ready: true, state: 'connected', attachmentVerified: true } };
  const host = createCodexDotHost({ userDataDir: dir,
    confirm: async () => { entered.resolve(); return decision.promise; },
    computerHost: { status: () => ({}) },
    remoteHost: { inspect: async () => snapshot, getBindingKey: async () => 'e'.repeat(64), dispose() {} } });
  t.after(() => host.dispose());
  await host.setStartupScope('one'); await host.setEnabled(true);
  const pending = host.remoteAction('startup-on');
  await entered.promise; await host.setStartupScope('two'); decision.resolve(true);
  assert.equal((await pending).status, 'stale');
  assert.equal((await getCodexDotPrefs(dir)).startupConnection, null);
});

test('dot-url enforces production URL, loopback-only test override, strict schemes, and clean UA', () => {
  assert.equal(resolveDotHomeUrl({}), PRODUCTION_DOT_URL);
  assert.equal(resolveDotHomeUrl({ OMP_DESKTOP_CODEX_DOT_URL: 'https://evil.example/dots' }), PRODUCTION_DOT_URL);
  assert.equal(resolveDotHomeUrl({ OMP_DESKTOP_CODEX_DOT_URL: 'file:///etc/passwd' }), PRODUCTION_DOT_URL);
  assert.equal(
    resolveDotHomeUrl({ OMP_DESKTOP_CODEX_DOT_URL: 'http://127.0.0.1:43210/dots' }),
    'http://127.0.0.1:43210/dots',
  );

  assert.equal(isTrustedDotOrigin('https://chatgpt.com/dots', {}), true);
  assert.equal(isTrustedDotOrigin('https://auth.openai.com/authorize', {}), true);
  assert.equal(isTrustedDotOrigin('https://evil.example/dots', {}), false);
  assert.equal(isTrustedDotOrigin('http://chatgpt.com/dots', {}), false);
  assert.equal(
    isTrustedDotOrigin('http://127.0.0.1:43210/dots', { OMP_DESKTOP_CODEX_DOT_URL: 'http://127.0.0.1:43210/dots' }),
    true,
  );

  assert.equal(isAllowedNavigationUrl('https://accounts.google.com/o/oauth2/v2/auth', {}), true);
  assert.equal(isAllowedNavigationUrl('http://example.com', {}), false);
  assert.equal(isAllowedNavigationUrl('javascript:alert(1)', {}), false);
  assert.equal(isAllowedNavigationUrl('file:///etc/passwd', {}), false);
  assert.equal(isAllowedPopupUrl('about:blank', {}), true);
  assert.equal(isAllowedPopupUrl('data:text/html,hi', {}), false);
  assert.equal(isSafeExternalUrl('https://chatgpt.com/dots'), true);
  assert.equal(isSafeExternalUrl('file:///tmp/x'), false);

  const ua = chromeCompatibleUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) OMPDesktop/1.0.0 Chrome/145.0.7632.0 Electron/45.6.1 Safari/537.36');
  assert.equal(ua, 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.7632.0 Safari/537.36');
  assert.doesNotMatch(ua, /Electron|omp-desktop|OMPDesktop|OMP Desktop/i);

  const googleHeaders = sanitizeDotRequestHeaders('https://accounts.google.com/v3/signin/identifier', {
    'User-Agent': 'OMPDesktop/1.0.0',
    'sec-ch-ua': '"Not:A-Brand";v="99", "Chromium";v="145"',
    'sec-ch-ua-full-version-list': '"Chromium";v="145.0.0.0"',
  }, { userAgent: ua, chromeMajor: '145', platform: 'linux' });
  assert.equal(googleHeaders['User-Agent'], ua);
  assert.equal(googleHeaders['Sec-CH-UA'], '"Google Chrome";v="145", "Chromium";v="145", "Not_A Brand";v="24"');
  assert.equal(googleHeaders['Sec-CH-UA-Platform'], '"Linux"');
  assert.equal('sec-ch-ua-full-version-list' in googleHeaders, false);

  const chatgptHeaders = sanitizeDotRequestHeaders('https://chatgpt.com/dots', {
    'User-Agent': 'OMPDesktop/1.0.0',
    'sec-ch-ua': '"Chromium";v="145"',
  }, { userAgent: ua, chromeMajor: '145', platform: 'linux' });
  assert.equal(chatgptHeaders['User-Agent'], ua);
  assert.equal(chatgptHeaders['sec-ch-ua'], '"Chromium";v="145"');
});

test('remote-host enforces loopback-only endpoint overrides, stable installation IDs, and rendezvous log parsing', async t => {
  assert.equal(resolveApiBase({}), PRODUCTION_API_BASE);
  assert.equal(resolveApiBase({ OMP_DESKTOP_CODEX_DOT_API_BASE_URL: 'http://127.0.0.1:41234/backend-api/' }), 'http://127.0.0.1:41234/backend-api');
  assert.throws(() => resolveApiBase({ OMP_DESKTOP_CODEX_DOT_API_BASE_URL: 'https://evil.example/backend-api' }));

  assert.equal(resolveRegistryBase({}), PRODUCTION_REGISTRY_BASE);
  assert.equal(resolveRegistryBase({ OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: 'http://127.0.0.1:41234/api/' }), 'http://127.0.0.1:41234/api');
  assert.throws(() => resolveRegistryBase({ OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: 'https://evil.example/api' }));

  const dir = await makeTempDir(t);
  const id1 = await ensureInstallationId(dir);
  const id2 = await ensureInstallationId(dir);
  assert.equal(id1, id2);
  const stat = await fsp.stat(path.join(dir, 'codex-dot-executor-installation-id'));
  assert.equal(stat.mode & 0o777, 0o600);

  assert.deepEqual(
    parseRendezvousLine(JSON.stringify({
      target: 'codex_exec_server::remote',
      fields: { noise_event: 'rendezvous_connection', noise_outcome: 'ok' },
    })),
    { outcome: 'ok', reason: null },
  );
  assert.deepEqual(
    parseRendezvousLine('INFO codex_exec_server::remote: noise_event="rendezvous_connection" noise_outcome="disconnected" noise_reason="transport_closed"'),
    { outcome: 'disconnected', reason: 'transport_closed' },
  );
  assert.equal(parseRendezvousLine('INFO unrelated: hello world'), null);
});

test('remote-host registers local executor, spawns codex exec-server without leaking tokens, attaches to Dot, tracks reconnects, and cleans up', async t => {
  const dir = await makeTempDir(t);
  const home = path.join(dir, 'home');
  const userDataDir = path.join(dir, 'user-data');
  const binDir = path.join(dir, 'bin');
  await fsp.mkdir(path.join(home, '.codex'), { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(binDir, { recursive: true });

  const validToken = syntheticJwt({ expOffsetSec: 3600, accountId: 'acct-secret-2', planType: 'pro' });
  const backend = await startMockDotBackend(t, {
    expectedToken: validToken,
    expectedAccountId: 'acct-secret-2',
    requireReplace: true,
  });

  const recordFile = path.join(dir, 'spawn-record.json');
  const fakeCodex = await writeFakeCodex(binDir, recordFile, { supportExecServer: true, dropThenRecover: true });
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    OMP_DESKTOP_CODEX_CLI: fakeCodex,
    OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
    OMP_DESKTOP_CODEX_DOT_API_BASE_URL: backend.apiBase,
    OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: backend.registryBase,
  };

  const events = [];
  const remote = createCodexRemoteHost({
    userDataDir,
    env,
    platform: 'linux',
    rendezvousTimeoutMs: 4000,
    onChange: snap => events.push(snap.executor.state),
  });
  t.after(() => remote.dispose());

  // 1. Missing auth.json blocks start without calling backend
  const missing = await remote.inspect({ includeDot: true });
  assert.equal(missing.auth.available, false);
  assert.equal(missing.auth.status, 'missing');
  assert.equal(missing.cli.available, true);
  assert.equal(missing.cli.execServerSupported, true);
  assert.equal((await remote.start()).status, 'auth-required');
  assert.equal(backend.requests.length, 0);

  // 2. Expired auth.json blocks start and never leaks token or account ID
  const expiredToken = syntheticJwt({ expOffsetSec: -600, accountId: 'acct-secret-1' });
  await fsp.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: expiredToken, account_id: 'acct-secret-1' },
  }));
  const expired = await remote.inspect({ includeDot: false });
  assert.equal(expired.auth.available, false);
  assert.equal(expired.auth.status, 'expired');
  assert.equal(JSON.stringify(expired).includes(expiredToken), false);
  assert.equal(JSON.stringify(expired).includes('acct-secret-1'), false);

  // 3. Valid auth.json: inspect with includeDot sees previously attached offline computer
  await fsp.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: validToken, account_id: 'acct-secret-2' },
  }));
  const beforeConnect = await remote.inspect({ includeDot: true });
  assert.equal(beforeConnect.auth.available, true);
  assert.equal(beforeConnect.auth.planType, 'pro');
  assert.equal(beforeConnect.executor.dotName, 'Xabiero');
  assert.equal(beforeConnect.executor.otherAttachedName, 'Old-Laptop');
  assert.equal(beforeConnect.executor.otherAttachedStatus, 'offline');
  assert.equal(JSON.stringify(beforeConnect).includes(validToken), false);
  assert.equal(JSON.stringify(beforeConnect).includes('acct-secret-2'), false);

  // 4. Start -> registers via /flora/cca/executor, spawns codex exec-server, falls back to /connect-and-replace
  const started = await remote.start();
  assert.equal(started.status, 'started');
  assert.equal(started.snapshot.executor.state, 'connected');
  assert.equal(started.snapshot.executor.ready, true);
  assert.equal(started.snapshot.executor.dotAttached, true);
  assert.equal(started.snapshot.executor.dotName, 'Xabiero');
  assert.equal(backend.getAttachedEnvId(), 'env-omp-desktop-123');

  // Verify no sensitive identifiers or tokens leaked into renderer snapshot or child argv
  const serialized = JSON.stringify(started);
  assert.equal(serialized.includes(validToken), false);
  assert.equal(serialized.includes('acct-secret-2'), false);
  assert.equal(serialized.includes('env-omp-desktop-123'), false);

  const spawned = JSON.parse(fs.readFileSync(recordFile, 'utf8'));
  assert.equal(spawned.args.includes('exec-server'), true);
  assert.equal(spawned.args.includes('--remote'), true);
  assert.equal(spawned.args.includes(backend.registryBase), true);
  assert.equal(spawned.args.includes('--environment-id'), true);
  assert.equal(spawned.args.includes('env-omp-desktop-123'), true);
  assert.equal(spawned.args.join(' ').includes(validToken), false);
  assert.equal(spawned.exitOnStdinClose, 'true');
  assert.equal(spawned.logFormat, 'json');
  assert.match(spawned.rustLog, /codex_exec_server::remote=info/);

  // 5. Wait for simulated disconnect -> reconnect events from child logs
  await new Promise(resolve => setTimeout(resolve, 480));
  assert.equal(events.includes('reconnecting'), true);
  assert.equal(remote.getSnapshot().executor.state, 'connected');

  // 6. Stop cleanly kills child process (no orphan) without detaching from Dot
  const stopped = await remote.stop();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.snapshot.executor.running, false);
  assert.equal(stopped.snapshot.executor.state, 'disconnected');
  assert.equal(backend.getAttachedEnvId(), 'env-omp-desktop-123');
  assert.throws(() => process.kill(spawned.pid, 0));

  // 7. Detach calls /tbo/:id/computers/:envId/disconnect
  const detached = await remote.detach();
  assert.equal(detached.status, 'detached');
  assert.equal(detached.snapshot.executor.dotAttached, false);
  assert.equal(backend.getAttachedEnvId(), null);

  // 8. Unsupported CLI (missing --remote in `exec-server --help`) is truthfully reported
  const oldBinDir = path.join(dir, 'old-bin');
  await fsp.mkdir(oldBinDir, { recursive: true });
  const oldCodex = await writeFakeCodex(oldBinDir, recordFile, { supportExecServer: false });
  const oldRemote = createCodexRemoteHost({
    userDataDir,
    env: { ...env, OMP_DESKTOP_CODEX_CLI: oldCodex },
    platform: 'linux',
  });
  const oldSnap = await oldRemote.inspect({ includeDot: false });
  assert.equal(oldSnap.cli.available, true);
  assert.equal(oldSnap.cli.execServerSupported, false);
  assert.equal(oldSnap.executor.state, 'unavailable');
  assert.equal((await oldRemote.start()).status, 'unavailable');
});

test('remote-host stops cleanly when Dot local computer access is disabled by workspace admin', async t => {
  const dir = await makeTempDir(t);
  const home = path.join(dir, 'home');
  const userDataDir = path.join(dir, 'user-data');
  const binDir = path.join(dir, 'bin');
  await fsp.mkdir(path.join(home, '.codex'), { recursive: true });
  await fsp.mkdir(userDataDir, { recursive: true });
  await fsp.mkdir(binDir, { recursive: true });

  const validToken = syntheticJwt({ expOffsetSec: 3600, accountId: 'acct-admin-blocked', planType: 'enterprise' });
  await fsp.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: validToken, account_id: 'acct-admin-blocked' },
  }));
  const backend = await startMockDotBackend(t, {
    expectedToken: validToken,
    expectedAccountId: 'acct-admin-blocked',
    adminBlocked: true,
  });
  const fakeCodex = await writeFakeCodex(binDir, path.join(dir, 'rec.json'));
  const remote = createCodexRemoteHost({
    userDataDir,
    env: {
      HOME: home,
      PATH: process.env.PATH,
      OMP_DESKTOP_CODEX_CLI: fakeCodex,
      OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
      OMP_DESKTOP_CODEX_DOT_API_BASE_URL: backend.apiBase,
      OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: backend.registryBase,
    },
    rendezvousTimeoutMs: 4000,
  });
  t.after(() => remote.dispose());

  const res = await remote.start();
  assert.equal(res.status, 'error');
  assert.match(res.message, /administrator/i);
  assert.equal(remote.isRunning(), false);
});

test('dot-host enforces opt-in gating, zoom-scaled bounds, native confirmation decline/approve, and clean dispose', async t => {
  const dir = await makeTempDir(t);
  const confirms = [];
  let approveNext = false;
  let clearedCount = 0;
  let surfaceInstances = 0;
  let lastSurface;
  let disposedRemote = false;

  const fakeWindow = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1200, height: 800 }),
  };
  const fakeDoc = { getZoomFactor: () => 1.25 };

  let running = false;
  let attached = false;
  const fakeRemote = {
    inspect: async () => ({
      auth: { available: true, status: 'ready', planType: 'plus', message: 'Signed in.' },
      cli: { available: true, source: 'path', version: 'codex-cli 0.179.0', execServerSupported: true },
      executor: {
        state: running ? 'connected' : 'disconnected',
        running,
        ready: running,
        retrying: false,
        displayName: 'Test-PC (OMP Desktop)',
        dotName: 'Xabiero',
        dotAttached: attached,
        otherAttachedName: attached ? '' : 'Old-Laptop',
        otherAttachedStatus: attached ? '' : 'offline',
        adminBlocked: false,
        message: running ? 'Connected.' : 'Disconnected.',
      },
    }),
    start: async () => { running = true; attached = true; return { status: 'started', snapshot: await fakeRemote.inspect() }; },
    attach: async () => { attached = true; return { status: 'attached', snapshot: await fakeRemote.inspect() }; },
    stop: async () => { running = false; return { status: 'stopped', snapshot: await fakeRemote.inspect() }; },
    detach: async () => { running = false; attached = false; return { status: 'detached', snapshot: await fakeRemote.inspect() }; },
    isRunning: () => running,
    dispose: () => { disposedRemote = true; running = false; },
  };

  const host = createCodexDotHost({
    window: fakeWindow,
    userDataDir: dir,
    confirm: async opts => { confirms.push(opts); return approveNext; },
    clearSessionData: async () => { clearedCount += 1; },
    remoteHost: fakeRemote,
    computerHost: {
      status: () => ({ canControl: false, binding: running && attached ? 'synthetic' : '' }),
      setRemoteState: async () => {},
    },
    surfaceFactory: opts => {
      surfaceInstances += 1;
      let shownBounds = null;
      let disposed = false;
      const api = {
        opts,
        show: b => { shownBounds = b; return true; },
        hide: () => { shownBounds = null; },
        control: () => true,
        dispose: () => { disposed = true; shownBounds = null; },
        getCurrentUrl: () => 'https://chatgpt.com/dots',
        getShownBounds: () => shownBounds,
        isDisposed: () => disposed,
      };
      lastSurface = api;
      return api;
    },
  });

  // Disabled by default: refuses open, layout, control, and remote actions without creating a surface.
  assert.equal((await host.open()).status, 'disabled');
  assert.equal((await host.layout(fakeDoc, { x: 200, y: 50, width: 600, height: 500 })).status, 'disabled');
  assert.equal((await host.control('reload')).status, 'disabled');
  assert.equal((await host.remoteAction('start')).status, 'disabled');
  assert.equal(surfaceInstances, 0);

  // Merely opening the Dot tab, measuring it, or navigating cannot allocate any guest.
  await host.setEnabled(true);
  assert.equal((await host.control('open-chat')).status, 'unavailable');
  assert.equal((await host.open()).chatOpen, false);
  const bounds = { x: 200, y: 40, width: 600, height: 400, focus: true };
  assert.equal((await host.layout(fakeDoc, bounds)).status, 'hidden');
  for (const action of ['back', 'home', 'reload']) assert.equal((await host.control(action)).status, 'unavailable');
  assert.equal((await host.remoteStatus()).status, 'ready');
  assert.equal(surfaceInstances, 0);

  // Remote start: decline leaves executor stopped; confirmation discloses currently attached computer
  approveNext = false;
  assert.equal((await host.remoteAction('start')).status, 'canceled');
  assert.equal(running, false);
  assert.match(confirms.at(-1).detail, /Old-Laptop \(offline\)/);
  approveNext = true;
  assert.equal((await host.remoteAction('start')).status, 'started');
  assert.equal(running, true);
  assert.equal(attached, true);
  assert.equal((await host.status()).dotName, 'Xabiero');

  assert.equal(surfaceInstances, 0, 'Connecting and attaching the PC must not allocate a chat');
  const computerBeforeChat = (await host.status()).computer;
  const [firstOpen, secondOpen] = await Promise.all([host.control('open-chat'), host.control('open-chat')]);
  assert.equal(firstOpen.chatOpen, true);
  assert.equal(secondOpen.chatOpen, true);
  assert.equal(surfaceInstances, 1);
  assert.equal((await host.layout(fakeDoc, { x: 200, y: 40, width: 600, height: 400, focus: true })).status, 'shown');
  assert.deepEqual(lastSurface.getShownBounds(), { x: 250, y: 50, width: 750, height: 500, focus: true });

  // Suspend & relayout round-trip
  host.suspend();
  assert.equal(lastSurface.getShownBounds(), null);
  host.relayout();
  assert.deepEqual(lastSurface.getShownBounds(), { x: 250, y: 50, width: 750, height: 500, focus: false });

  // Microphone confirmation: decline then approve
  approveNext = false;
  assert.equal(await lastSurface.opts.confirmMediaAccess('https://chatgpt.com'), false);
  approveNext = true;
  assert.equal(await lastSurface.opts.confirmMediaAccess('https://chatgpt.com'), true);

  // Temporary overlay preserves the view. Closing it destroys it, not the connection or PC grant.
  host.hide({ deactivate: false });
  assert.equal((await host.status()).chatOpen, true);
  assert.equal(lastSurface.isDisposed(), false);
  assert.equal((await host.control('close-chat')).chatOpen, false);
  assert.equal(lastSurface.isDisposed(), true);
  host.relayout();
  assert.equal((await host.layout(fakeDoc, bounds)).status, 'hidden');
  assert.equal((await host.control('reload')).status, 'unavailable');
  assert.equal(surfaceInstances, 1);
  assert.equal(running && attached, true);
  assert.deepEqual((await host.status()).computer, computerBeforeChat);
  assert.equal((await host.control('open-chat')).chatOpen, true);
  host.hide({ deactivate: true });
  assert.equal(lastSurface.isDisposed(), false, 'leaving Assistant detaches without disposing the chat');
  assert.equal((await host.status()).chatOpen, true);
  assert.equal((await host.control('open-chat')).status, 'unavailable');
  assert.equal((await host.open()).chatOpen, true);
  assert.equal(surfaceInstances, 2, 'returning reuses the existing chat surface');
  assert.equal(running && attached, true);
  assert.equal((await host.layout(fakeDoc, bounds)).status, 'shown');
  // Profile teardown disposes even when detached.
  host.hide({ deactivate: true });
  host.resetProfile();
  assert.equal(lastSurface.isDisposed(), true);
  assert.equal((await host.status()).chatOpen, false);
  assert.equal((await host.open()).chatOpen, false);
  assert.equal((await host.control('open-chat')).chatOpen, true);
  assert.equal((await host.layout(fakeDoc, bounds)).status, 'shown');

  // Clear session: decline preserves surface and dotName; approve clears storage and resets dotName
  approveNext = false;
  assert.equal((await host.clearSession()).status, 'canceled');
  assert.equal(clearedCount, 0);
  assert.equal((await host.status()).dotName, 'Xabiero');
  approveNext = true;
  assert.equal((await host.clearSession()).status, 'cleared');
  assert.equal(clearedCount, 1);
  assert.equal((await host.status()).dotName, '');

  // Disable disposes the surface AND stops running local executor
  await host.setEnabled(false);
  assert.equal(lastSurface.isDisposed(), true);
  assert.equal(running, false);
  assert.equal(toSurfaceBounds(fakeDoc, { x: -1, y: 0, width: 100, height: 100 }, { width: 800, height: 600 }), null);

  host.dispose();
  assert.equal(disposedRemote, true);
  assert.ok(confirms.length >= 4);
});

test('dot-host never resurrects a closed chat or accepts its late media decision', async t => {
  const dir = await makeTempDir(t);
  const enteredClear = Promise.withResolvers();
  const continueClear = Promise.withResolvers();
  const media = Promise.withResolvers();
  const guests = [];
  const host = createCodexDotHost({
    window: { getContentBounds: () => ({ width: 500, height: 400 }) },
    userDataDir: dir,
    remoteHost: {},
    computerHost: { status: () => ({}) },
    confirm: async ({ title }) => title.includes('microphone') ? media.promise : true,
    clearSessionData: async () => { enteredClear.resolve(); await continueClear.promise; },
    surfaceFactory: opts => {
      guests.push(opts);
      return { show: () => true, hide() {}, dispose() {}, control: () => true };
    },
  });
  t.after(() => host.dispose());
  await host.setEnabled(true);
  await host.open();
  await host.control('open-chat');
  const [first] = guests;
  const decision = first.confirmMediaAccess('https://chatgpt.com');
  const bounds = { x: 10, y: 10, width: 300, height: 200 };
  await host.layout({}, bounds);
  const clearing = host.clearSession();
  await enteredClear.promise;
  assert.equal((await host.control('close-chat')).chatOpen, false);
  continueClear.resolve();
  assert.equal((await clearing).chatOpen, false);
  first.onState({ title: 'stale title' });
  assert.equal((await host.status()).dotName, '');
  assert.equal((await host.layout({}, bounds)).status, 'hidden');
  assert.equal(guests.length, 1);
  await host.control('open-chat');
  media.resolve(true);
  assert.equal(await decision, false, 'permission approved for a destroyed view must not reach its replacement');
  assert.equal((await host.status()).chatOpen, true);

  const firstWorkspace = {}, secondWorkspace = {};
  await host.open(firstWorkspace);
  await host.control('open-chat');
  const countBeforeSwitch = guests.length;
  const switched = await host.open(secondWorkspace);
  assert.equal(switched.chatOpen, true, 'switching workspaces reuses the existing chat surface');
  assert.equal(guests.length, countBeforeSwitch, 'switching workspaces does not create a second guest');
  host.releaseWorkspace(firstWorkspace);
  assert.equal((await host.status()).active, true, 'a late teardown from a different document has no effect');
  assert.equal((await host.status()).chatOpen, true);
  host.releaseWorkspace(secondWorkspace);
  assert.equal((await host.status()).active, false, 'renderer loss detaches presentation');
  assert.equal((await host.status()).chatOpen, true, 'renderer loss preserves the detached chat');
  host.resetProfile();
  assert.equal((await host.status()).chatOpen, false, 'profile teardown disposes the detached chat');
});

test('shared session-permissions keeps workspace browser tabs deny-all while routing Dot permissions', () => {
  let checkHandler;
  let requestHandler;
  const fakeSession = {
    setPermissionCheckHandler: fn => { checkHandler = fn; },
    setPermissionRequestHandler: fn => { requestHandler = fn; },
  };
  const dotWc = { id: 'dot' };
  const browserWc = { id: 'browser-tab' };

  const unregister = registerSessionPermissions(fakeSession, dotWc, {
    check: perm => perm === 'media',
    request: (perm, cb) => cb(perm === 'media'),
  });
  // Calling registerSessionPermissions with null (as browser-surface does) must NOT overwrite Dot's handler.
  registerSessionPermissions(fakeSession, null, null);

  assert.equal(checkHandler(dotWc, 'media', 'https://chatgpt.com'), true);
  assert.equal(checkHandler(dotWc, 'geolocation', 'https://chatgpt.com'), false);
  assert.equal(checkHandler(browserWc, 'media', 'https://chatgpt.com'), false);

  let dotReq = null;
  let browserReq = null;
  requestHandler(dotWc, 'media', res => { dotReq = res; }, {});
  requestHandler(browserWc, 'media', res => { browserReq = res; }, {});
  assert.equal(dotReq, true);
  assert.equal(browserReq, false);

  unregister();
  assert.equal(checkHandler(dotWc, 'media', 'https://chatgpt.com'), false);
});

test('remote-host retains attachmentVerified across inconclusive roster and transient CLI probe failures, and clears on hard loss', async t => {
  const dir = await makeTempDir(t);
  const home = path.join(dir, 'home');
  await fs.promises.mkdir(path.join(home, '.codex'), { recursive: true });
  await fs.promises.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      access_token: syntheticJwt({ accountId: 'acct-1', planType: 'plus' }),
      account_id: 'acct-1',
    },
  }));
  const fakeCodex = path.join(dir, 'codex');
  await fs.promises.writeFile(fakeCodex, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  let cliProbeOk = true;
  let rosterMode = 'attached';
  let childProc = null;
  const events = [];

  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const spawner = () => {
    const proc = new EventEmitter();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.stdin = { end() {} };
    proc.kill = () => {
      setImmediate(() => proc.emit('exit', 0, null));
    };
    childProc = proc;
    setImmediate(() => {
      proc.stderr.write(JSON.stringify({
        target: 'codex_exec_server::remote',
        fields: { noise_event: 'rendezvous_connection', noise_outcome: 'ok' },
      }) + '\n');
    });
    return proc;
  };

  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/flora/cca/executor') && init.method === 'POST') {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ executor_id: 'env-1', custom_display_name: 'Workstation' }) };
    }
    if (u.includes('/tbo?')) {
      if (rosterMode === '503') {
        return { ok: false, status: 503, headers: new Headers(), text: async () => 'unavailable' };
      }
      if (rosterMode === '401') {
        return { ok: false, status: 401, headers: new Headers(), text: async () => 'unauthorized' };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => JSON.stringify({ items: [{ id: 'dot-1', is_primary: true, display_name: 'Dot', active_root_thread_id: 'th-1' }] }),
      };
    }
    if (u.includes('/tbo/dot-1/computers?')) {
      if (rosterMode === 'network') throw new Error('ECONNRESET');
      if (rosterMode === 'detached') {
        return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ computers: [{ kind: 'user', environment_id: 'env-1', is_attached: false }] }) };
      }
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ computers: [{ kind: 'user', environment_id: 'env-1', is_attached: true, display_name: 'Workstation' }] }) };
    }
    if (u.includes('/connect')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => '{}' };
    }
    return { ok: false, status: 404, headers: new Headers(), text: async () => '{}' };
  };

  const remote = createCodexRemoteHost({
    userDataDir: dir,
    env: { HOME: home, PATH: dir, OMP_DESKTOP_CODEX_API_BASE: 'http://127.0.0.1:1/backend-api', OMP_DESKTOP_CODEX_REGISTRY_BASE: 'http://127.0.0.1:1/api' },
    fallbackPath: fakeCodex,
    runner: async (_cmd, args) => {
      if (!cliProbeOk) return { ok: false, stdout: '', stderr: 'timeout' };
      if (args[0] === '--version') return { ok: true, stdout: 'codex-cli 0.99.0', stderr: '' };
      return { ok: true, stdout: '--remote --environment-id', stderr: '' };
    },
    spawner,
    fetchImpl,
    onChange: snap => events.push(snap),
  });
  t.after(() => remote.dispose());

  const started = await remote.start();
  assert.equal(started.status, 'started');
  assert.equal(started.snapshot.executor.state, 'connected');
  assert.equal(started.snapshot.executor.attachmentVerified, true);

  // Transient CLI probe failure + 503 roster failure while same child stays ready -> still connected & verified
  cliProbeOk = false;
  rosterMode = '503';
  const afterTransient = await remote.inspect({ includeDot: true });
  assert.equal(afterTransient.executor.state, 'connected');
  assert.equal(afterTransient.executor.attachmentVerified, true);
  assert.match(afterTransient.executor.message, /Status check could not reach Dot/i);

  // Network error on /computers -> still connected & verified
  rosterMode = 'network';
  const afterNetwork = await remote.inspect({ includeDot: true });
  assert.equal(afterNetwork.executor.state, 'connected');
  assert.equal(afterNetwork.executor.attachmentVerified, true);

  // 401 authenticated roster rejection -> clears attachmentVerified
  rosterMode = '401';
  const after401 = await remote.inspect({ includeDot: true });
  assert.equal(after401.executor.attachmentVerified, false);

  // Re-verify, then confirm real detach clears proof
  cliProbeOk = true;
  rosterMode = 'attached';
  const reVerified = await remote.inspect({ includeDot: true });
  assert.equal(reVerified.executor.attachmentVerified, true);

  rosterMode = 'detached';
  const detached = await remote.inspect({ includeDot: true });
  assert.equal(detached.executor.attachmentVerified, false);
  assert.equal(detached.executor.dotAttached, false);

  // Re-verify, then emit non-ready rendezvous event -> clears proof immediately
  rosterMode = 'attached';
  assert.equal((await remote.inspect({ includeDot: true })).executor.attachmentVerified, true);
  childProc.stderr.write(JSON.stringify({ target: 'codex_exec_server::remote', fields: { noise_event: 'rendezvous_connection', noise_outcome: 'disconnected' } }) + '\n');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(remote.getSnapshot().executor.attachmentVerified, false);
  assert.equal(remote.getSnapshot().executor.state, 'reconnecting');
});

test('dot-host fences stale observational inspect against newer disconnect/disable and coalesces remoteStatus', async t => {
  const dir = await makeTempDir(t);
  let inspectCalls = [];
  let pendingInspect = null;
  let onRemoteChange = null;
  const providerEvents = [];
  const computerEvents = [];

  const connectedSnap = {
    auth: { available: true, status: 'ready', planType: 'plus', message: 'Ready' },
    cli: { available: true, source: 'path', version: '0.99.0', execServerSupported: true },
    executor: {
      state: 'connected',
      running: true,
      ready: true,
      retrying: false,
      attachmentVerified: true,
      displayName: 'PC',
      dotName: 'Dot',
      dotAttached: true,
      otherAttachedName: '',
      otherAttachedStatus: '',
      adminBlocked: false,
      message: 'Connected',
    },
  };
  const disconnectedSnap = {
    ...connectedSnap,
    executor: { ...connectedSnap.executor, state: 'disconnected', running: false, ready: false, attachmentVerified: false, message: 'Disconnected' },
  };

  const host = createCodexDotHost({
    window: { getContentBounds: () => ({ width: 900, height: 600 }) },
    userDataDir: dir,
    remoteHost: {
      inspect: async ({ includeDot }) => {
        inspectCalls.push(includeDot);
        if (pendingInspect) return pendingInspect.promise;
        return connectedSnap;
      },
      getBindingKey: async () => 'binding-abc',
      isRunning: () => false,
      stop: async () => ({ status: 'stopped', snapshot: disconnectedSnap }),
      dispose() {},
    },
    computerHost: {
      status: () => ({ state: 'off', mode: 'off' }),
      setRemoteState: async (snap, binding) => { computerEvents.push({ verified: snap?.executor?.attachmentVerified, binding }); },
      disable: async () => {},
      dispose() {},
    },
    assistantHost: {
      setProviderState: (_id, st) => { providerEvents.push(st); },
    },
  });
  t.after(() => host.dispose());
  await host.setEnabled(true);

  // Coalescing: local-only in flight, concurrent local-only shares it, concurrent full runs once afterward
  pendingInspect = Promise.withResolvers();
  const pLocal1 = host.remoteStatus({ includeDot: false });
  const pLocal2 = host.remoteStatus({ includeDot: false });
  const pFull1 = host.remoteStatus({ includeDot: true });
  const pFull2 = host.remoteStatus({ includeDot: true });
  await new Promise(r => setImmediate(r));
  assert.deepEqual(inspectCalls, [false]);
  pendingInspect.resolve(connectedSnap);
  pendingInspect = null;
  await Promise.all([pLocal1, pLocal2, pFull1, pFull2]);
  assert.deepEqual(inspectCalls, [false, true]);

  // Fence: start an observational inspect that will resolve with attached=true, then disable before it settles
  pendingInspect = Promise.withResolvers();
  const staleRead = host.remoteStatus({ includeDot: true });
  await host.setEnabled(false);
  const lastBeforeStale = providerEvents[providerEvents.length - 1];
  assert.equal(lastBeforeStale.connected, false);
  pendingInspect.resolve(connectedSnap);
  pendingInspect = null;
  await staleRead;
  // Stale attached read must NOT flip provider back to connected
  assert.equal(providerEvents[providerEvents.length - 1].connected, false);
});
