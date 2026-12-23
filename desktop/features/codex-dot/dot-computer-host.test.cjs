'use strict';

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createCodexDotComputerHost } = require('./dot-computer-host.cjs');
const { getCodexDotPrefs } = require('./preferences.cjs');

const BINDING_A = 'a'.repeat(64);
const BINDING_B = 'b'.repeat(64);

function attachedSnapshot(dotName = 'My Dot') {
  return {
    auth: { available: true },
    executor: { state: 'connected', dotAttached: true, adminBlocked: false, dotName },
  };
}

function detachedSnapshot() {
  return {
    auth: { available: true },
    executor: { state: 'disconnected', dotAttached: false, adminBlocked: false, dotName: '' },
  };
}

function makeFakePrivateDesktop() {
  let running = false;
  let stops = 0;
  let starts = 0;
  return {
    get starts() { return starts; },
    get stops() { return stops; },
    availability: () => ({ supported: true, missing: [], browser: 'chromium', sharedFolder: '/tmp/shared' }),
    status: () => ({ running, display: running ? ':99' : '', browser: 'chromium', sharedFolder: '/tmp/shared', error: '' }),
    start: async () => {
      starts += 1;
      running = true;
      return { ok: true, env: { DISPLAY: ':99', XDG_SESSION_TYPE: 'x11' }, display: ':99', sharedFolder: '/tmp/shared', browser: 'chromium' };
    },
    stop: async () => {
      stops += 1;
      running = false;
    },
    dispose: () => { running = false; },
  };
}

function makeFakePlugin({ onExecute } = {}) {
  let executions = 0;
  let endTurns = 0;
  return {
    get executions() { return executions; },
    get endTurns() { return endTurns; },
    TOOL_PARAMETERS_SCHEMA: { type: 'object', properties: { action: { type: 'string' } }, required: ['action'] },
    TOOL_DESCRIPTION: 'Linux Computer Use tool',
    validateToolParams: args => {
      if (!args || typeof args !== 'object' || typeof args.action !== 'string') {
        return { ok: false, error: 'Missing action' };
      }
      return { ok: true, params: args };
    },
    probeBackend: async () => ({ status: 'ready' }),
    createBackend: () => ({ close: async () => {} }),
    createTurnController: () => ({
      beginTurn: () => {},
      execute: async req => {
        executions += 1;
        if (onExecute) return onExecute(req);
        if (req.action === 'screenshot') {
          return { content: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] };
        }
        return { content: [{ type: 'text', text: `ran:${req.action}` }] };
      },
      endTurn: async () => { endTurns += 1; },
      stop: async () => {},
      close: async () => {},
    }),
  };
}

function findCodexBinary() {
  const result = spawnSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : '';
}

function readEnvironmentConfig(codex, env, cwdUri) {
  return new Promise(resolve => {
    const child = spawn(codex, [
      '-c', 'forced_login_method="chatgpt"',
      'exec-server', '--listen', 'stdio', '--concurrent-requests', '4',
    ], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let buffer = '';
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 15000);
    timer.unref?.();
    child.once('error', () => finish(null));
    child.once('exit', () => finish(null));
    child.stderr?.on('data', () => {});
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1 && message.result) {
          try {
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }) + '\n');
            child.stdin.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 2,
              method: 'environmentConfig/read',
              params: {
                cwd: cwdUri,
                configPaths: [['mcp_servers']],
                requirementsPaths: [['mcp_servers']],
              },
            }) + '\n');
          } catch { finish(null); }
        } else if (message.id === 2) {
          finish(message.result || null);
        }
      }
    });
    try {
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientName: 'omp-test', clientVersion: '1.0' },
      }) + '\n');
    } catch { finish(null); }
  });
}

async function mcpPost(url, token, body, sessionId = '') {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

test('HTTP MCP endpoint enforces auth, paths, methods, session, and refusal while off', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-dot-cu-mcp-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const plugin = makeFakePlugin();
  const host = createCodexDotComputerHost({
    userDataDir: root,
    platform: 'linux',
    confirm: async () => true,
    privateDesktop: makeFakePrivateDesktop(),
    loadPlugin: async () => plugin,
  });
  t.after(() => host.shutdown());

  const conn = await host.codexConnection();
  const urlArg = conn.args.find(a => a.includes('mcp_servers.omp_desktop_dot_computer.url='));
  const url = urlArg.match(/"(http:\/\/127\.0\.0\.1:\d+\/mcp)"/)[1];
  const token = conn.env.OMP_DESKTOP_DOT_COMPUTER_TOKEN;
  assert.ok(token.length >= 32);

  // 404 off /mcp
  const res404 = await fetch(url.replace('/mcp', '/other'), { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res404.status, 404);

  // 401 without token or wrong token
  const res401 = await mcpPost(url, 'wrong-token', { jsonrpc: '2.0', id: 1, method: 'ping' });
  assert.equal(res401.status, 401);

  // 405 on GET
  const res405 = await fetch(url, { method: 'GET', headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res405.status, 405);

  // initialize + tools/list
  const init = await mcpPost(url, token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.status, 200);
  const sessionId = init.headers.get('mcp-session-id');
  assert.ok(sessionId);

  const list = await mcpPost(url, token, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
  assert.equal(list.status, 200);
  assert.equal(list.json.result.tools.length, 1);
  assert.equal(list.json.result.tools[0].name, 'computer_use');

  // tools/call while off -> isError: true
  const callOff = await mcpPost(url, token, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'computer_use', arguments: { action: 'list_windows' } },
  }, sessionId);
  assert.equal(callOff.status, 200);
  assert.equal(callOff.json.result.isError, true);
  assert.equal(plugin.executions, 0);

  // Grant access and call again
  await host.setRemoteState(attachedSnapshot(), BINDING_A);
  const granted = await host.grant({ mode: 'session', target: 'current' });
  assert.equal(granted.status, 'ready');

  const callOn = await mcpPost(url, token, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'computer_use', arguments: { action: 'list_windows' } },
  }, sessionId);
  assert.equal(callOn.status, 200);
  assert.equal(callOn.json.result.isError, undefined);
  assert.equal(callOn.json.result.content[0].text, 'ran:list_windows');
  assert.equal(plugin.executions, 1);
});

test('grant lifecycle: decline, always persistence, disconnect/reconnect, binding mismatch, lock/suspend, preview', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-dot-cu-life-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let approve = false;
  const pd = makeFakePrivateDesktop();
  const plugin = makeFakePlugin();
  const host = createCodexDotComputerHost({
    userDataDir: root,
    platform: 'linux',
    confirm: async () => approve,
    privateDesktop: pd,
    loadPlugin: async () => plugin,
  });
  t.after(() => host.shutdown());

  await host.setRemoteState(attachedSnapshot(), BINDING_A);
  const declined = await host.grant({ mode: 'always', target: 'current' });
  assert.equal(declined.status, 'canceled');
  assert.equal(host.status().state, 'off');

  // Approve Always on current
  approve = true;
  const approved = await host.grant({ mode: 'always', target: 'current' });
  assert.equal(approved.status, 'ready');
  assert.equal(host.status().active, true);
  assert.equal((await getCodexDotPrefs(root)).computerAccess.always, true);

  // Lock pauses current, unlock resumes
  await host.computerPowerEvent('lock');
  assert.equal(host.status().state, 'paused-locked');
  assert.equal(host.status().active, false);
  await host.computerPowerEvent('unlock');
  assert.equal(host.status().state, 'active');

  // Suspend pauses, resume resumes
  await host.computerPowerEvent('suspend');
  assert.equal(host.status().state, 'paused-suspended');
  await host.computerPowerEvent('resume');
  assert.equal(host.status().state, 'active');

  // Disconnect moves Always to waiting; reconnect with same binding re-arms
  await host.setRemoteState(detachedSnapshot(), '');
  assert.equal(host.status().state, 'waiting');
  await host.setRemoteState(attachedSnapshot(), BINDING_A);
  assert.equal(host.status().state, 'active');

  // Different binding revokes and clears Always
  await host.setRemoteState(attachedSnapshot(), BINDING_B);
  assert.equal(host.status().state, 'off');
  assert.equal((await getCodexDotPrefs(root)).computerAccess.always, false);

  // Grant Private Always: lock does NOT pause private
  const priv = await host.grant({ mode: 'always', target: 'private' });
  assert.equal(priv.status, 'ready');
  await host.computerPowerEvent('lock');
  assert.equal(host.status().state, 'active');

  // Preview returns PNG
  const prev = await host.preview();
  assert.equal(prev.status, 'ready');
  assert.equal(prev.image.mimeType, 'image/png');
  assert.equal(prev.image.data, 'iVBORw0KGgo=');

  // Revoke stops private desktop
  const rev = await host.revoke();
  assert.equal(rev.status, 'revoked');
  assert.equal(host.status().state, 'off');
  assert.equal(pd.status().running, false);
});

test('codexConnection writes executor-local MCP config to a private CODEX_HOME so exec-server discovery exposes it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-dot-cu-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeHome = path.join(root, 'home');
  const realCodexHome = path.join(fakeHome, '.codex');
  fs.mkdirSync(realCodexHome, { recursive: true });
  const realAuth = path.join(realCodexHome, 'auth.json');
  fs.writeFileSync(realAuth, '{"tokens":{"access_token":"test"}}', { mode: 0o600 });

  const host = createCodexDotComputerHost({
    userDataDir: root,
    env: { HOME: fakeHome, PATH: process.env.PATH },
    platform: 'linux',
    confirm: async () => true,
    privateDesktop: makeFakePrivateDesktop(),
    loadPlugin: async () => makeFakePlugin(),
  });
  t.after(() => host.shutdown());

  const conn = await host.codexConnection();
  const urlArg = conn.args.find(arg => arg.includes('mcp_servers.omp_desktop_dot_computer.url='));
  const url = urlArg.match(/"(http:\/\/127\.0\.0\.1:\d+\/mcp)"/)[1];
  const executorHome = path.join(root, 'codex-dot-executor-home');
  assert.equal(conn.env.CODEX_HOME, executorHome);
  assert.ok(conn.env.OMP_DESKTOP_DOT_COMPUTER_TOKEN);
  assert.equal(fs.statSync(executorHome).mode & 0o777, 0o700);

  const configFile = path.join(executorHome, 'config.toml');
  assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
  const configText = fs.readFileSync(configFile, 'utf8');
  assert.match(configText, /\[mcp_servers\.omp_desktop_dot_computer\]/);
  assert.ok(configText.includes(`url = "${url}"`));
  assert.ok(configText.includes('bearer_token_env_var = "OMP_DESKTOP_DOT_COMPUTER_TOKEN"'));

  const linkPath = path.join(executorHome, 'auth.json');
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(linkPath), realAuth);
  // A previously refreshed auth copy must be replaced with a fresh symlink on reconnect.
  fs.unlinkSync(linkPath);
  fs.writeFileSync(linkPath, '{}');
  await host.codexConnection();
  assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(linkPath), realAuth);

  // Ensure the user's own config.toml is not modified or required.
  assert.equal(fs.existsSync(path.join(realCodexHome, 'config.toml')), false);

  const codex = findCodexBinary();
  if (!codex) return;
  const result = await readEnvironmentConfig(codex, conn.env, 'file:///tmp');
  assert.ok(result, 'codex exec-server did not answer environmentConfig/read');
  const layers = result.config?.layers || [];
  assert.ok(layers.some(layer =>
    typeof layer.toml === 'string' &&
    layer.toml.includes('[mcp_servers.omp_desktop_dot_computer]') &&
    layer.toml.includes(url) &&
    layer.toml.includes('OMP_DESKTOP_DOT_COMPUTER_TOKEN')), 'executor-local MCP config must be visible to environmentConfig/read');
});
