'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function syntheticCodexToken({ accountId = 'acct-dot-ui-fixture', planType = 'plus' } = {}) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: planType },
  })).toString('base64url');
  return `${header}.${payload}.synthetic`;
}

function startLoopbackDotServer({ dotName = 'DotFixture', dotId = 'tbo-ui-1' } = {}) {
  let dotHits = 0;
  let apiHits = 0;
  let registered = false;
  let attached = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/dots') {
      dotHits += 1;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><title>Synthetic Dot Fixture</title></head><body><h1>Dot Ready</h1></body></html>');
      return;
    }
    if (url.pathname === '/backend-api/tbo') {
      apiHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        items: [{
          id: dotId,
          is_primary: true,
          status: 'active',
          display_name: dotName,
          active_root_thread_id: 'thread-ui-1',
        }],
      }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/backend-api/flora/cca/executor') {
      registered = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ executor_id: 'env-fixture', custom_display_name: 'Test PC' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === `/backend-api/tbo/${dotId}/computers/env-fixture/connect`) {
      attached = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (req.method === 'POST' && url.pathname === `/backend-api/tbo/${dotId}/computers/env-fixture/disconnect`) {
      attached = false;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (url.pathname === `/backend-api/tbo/${dotId}/computers`) {
      apiHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        thread_id: 'thread-ui-1',
        local_computer_access_disabled_by_admin: false,
        computers: [{
          kind: 'user',
          environment_id: 'env-old-desktop',
          display_name: 'Old-Laptop',
          computer_type: 'app_connection',
          installation_id: '00000000-0000-4000-8000-000000000002',
          is_attached: !attached,
          status: 'offline',
        }, ...(registered ? [{
          kind: 'user',
          environment_id: 'env-fixture',
          display_name: 'Test PC',
          computer_type: 'app_connection',
          is_attached: attached,
          status: 'online',
        }] : [])],
      }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'not found' }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/dots`,
        apiBase: `http://127.0.0.1:${addr.port}/backend-api`,
        registryBase: `http://127.0.0.1:${addr.port}/registry/api`,
        dotHits: () => dotHits,
        apiHits: () => apiHits,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

function makeFakeCodex(rootDir, { mcpInfoFile = '' } = {}) {
  const binDir = path.join(rootDir, 'fake-codex-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'codex');
  const captureBlock = mcpInfoFile
    ? `try {
    const fs = require('node:fs');
    const path = require('node:path');
    const cfg = process.env.CODEX_HOME ? fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8') : '';
    const m = cfg.match(/url\\s*=\\s*"([^"]+)"/);
    fs.writeFileSync(${JSON.stringify(mcpInfoFile)}, JSON.stringify({
      url: m ? m[1] : '',
      token: process.env.OMP_DESKTOP_DOT_COMPUTER_TOKEN || '',
      codexHome: process.env.CODEX_HOME || '',
    }));
  } catch {}`
    : '';
  fs.writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.179.0-ui-fixture'); process.exit(0); }
if (args.includes('exec-server') && args.includes('--help')) {
  console.log('Usage: codex exec-server --concurrent-requests <N> --remote <URL> --environment-id <ID>');
  process.exit(0);
}
if (args.includes('exec-server')) {
  ${captureBlock}
  console.error(JSON.stringify({ target: 'codex_exec_server::remote',
    fields: { noise_event: 'rendezvous_connection', noise_outcome: 'ok' } }));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else { process.exit(2); }
`, { mode: 0o755 });
  return bin;
}

async function mcpPost(url, token, body, sessionId = '', extraHeaders = {}) {
  const headers = { 'Content-Type': 'application/json', ...extraHeaders };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
}

module.exports = {
  syntheticCodexToken,
  startLoopbackDotServer,
  makeFakeCodex,
  mcpPost,
};
