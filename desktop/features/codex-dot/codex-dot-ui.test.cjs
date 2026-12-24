'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { test } = require('node:test');

const { createResumeFixture } = require('../../test/helpers/resume-fixture.cjs');
const { privateDisplay } = require('../../test/helpers/private-display.cjs');
const { fixtureWindow, until } = require('../../test/helpers/electron-window.cjs');
const { pinnedCliEnvironment } = require('../../test/helpers/pinned-cli.cjs');
const { readComputerUsePreferences, writeComputerUsePreferences } = require('../computer-use/preferences.cjs');

const omp = process.env.OMP_DESKTOP_TEST_CLI;

function syntheticToken() {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-dot-ui-fixture', chatgpt_plan_type: 'plus' },
  })).toString('base64url');
  return `${header}.${payload}.synthetic`;
}

function startLoopbackDotServer() {
  let dotHits = 0;
  let apiHits = 0;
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
          id: 'tbo-ui-1',
          is_primary: true,
          status: 'active',
          display_name: 'DotFixture',
          active_root_thread_id: 'thread-ui-1',
        }],
      }));
      return;
    }
    if (url.pathname === '/backend-api/tbo/tbo-ui-1/computers') {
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
          is_attached: true,
          status: 'offline',
        }],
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

function makeFakeCodex(rootDir) {
  const binDir = path.join(rootDir, 'fake-codex-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const bin = path.join(binDir, 'codex');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.179.0-ui-fixture'); process.exit(0); }
if (args.includes('exec-server') && args.includes('--help')) {
  console.log('Usage: codex exec-server --concurrent-requests <N> --remote <URL> --environment-id <ID>');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return bin;
}

test('Codex Dot stays hidden by default, appears in the left sidebar on opt-in, loads its isolated view, and inspects local executor status cleanly',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    const dotServer = await startLoopbackDotServer();
    let display, window;
    t.after(async () => {
      try { await window?.close(); }
      finally {
        try { await display?.close(); }
        finally {
          await dotServer.close();
          await fixture.close();
        }
      }
    });

    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
    const baseConfig = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
    fs.writeFileSync(path.join(agent, 'config.yml'), `${baseConfig}setupVersion: 3\n`);
    fs.mkdirSync(path.join(fixture.env.HOME, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(fixture.env.HOME, '.codex', 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: syntheticToken(), account_id: 'acct-dot-ui-fixture' },
    }));
    const fakeCodex = makeFakeCodex(fixture.root);

    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
      OMP_DESKTOP_CODEX_DOT_URL: dotServer.url,
      OMP_DESKTOP_CODEX_DOT_API_BASE_URL: dotServer.apiBase,
      OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: dotServer.registryBase,
      OMP_DESKTOP_CODEX_CLI: fakeCodex,
      OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
    }, {
      ...display,
      cwd: fixture.project('codex-dot-ui'),
      binary: process.env.OMP_DESKTOP_TEST_BINARY,
    });
    const read = source => window.evaluate(source);

    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);

    // 1. Default off: sidebar entry is hidden and no network request hits the Dot or API server.
    assert.equal(await read('document.getElementById("codex-dot-nav").hidden'), true);
    assert.equal(dotServer.dotHits(), 0);
    assert.equal(dotServer.apiHits(), 0);

    // 2. Enable via Settings -> Integrations -> Codex Dot.
    await read('openSettings("codex-dot")');
    await until(() => read('!!document.getElementById("settings-codex-dot-enable")'), 10000);
    await until(() => read('document.querySelector("[data-testid=codex-dot-settings-card]").textContent.includes("Signed in (plus)")'), 15000);
    assert.equal(dotServer.apiHits(), 0);
    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    await read('closeFullSettings()');

    // Still zero requests until the user actually clicks Dot in the sidebar.
    assert.equal(await read('document.getElementById("codex-dot-nav").hidden'), false);
    assert.equal(await read("getComputedStyle(document.querySelector('#codex-dot-nav')).backgroundColor"),'rgba(0, 0, 0, 0)');

    assert.equal(dotServer.dotHits(), 0);
    assert.equal(dotServer.apiHits(), 0);

    // 3. Click Dot in left sidebar -> loads isolated loopback Dot page, hides workspace toggle, and displays real Dot name.
    await read('document.getElementById("codex-dot-nav").click()');
    await until(() => read('document.body.classList.contains("codex-dot-active") && !document.getElementById("codex-dot-view").hidden'), 10000);
    await until(() => dotServer.dotHits() > 0, 15000);
    await until(() => read('document.getElementById("codex-dot-title").textContent === "DotFixture" && document.getElementById("codex-dot-nav-label").textContent === "DotFixture"'), 15000);
    assert.equal(await read("document.querySelector('#codex-dot-nav').getAttribute('aria-current')"),'page');
    assert.notEqual(await read("getComputedStyle(document.querySelector('#codex-dot-nav')).backgroundColor"),'rgba(0, 0, 0, 0)');

    assert.equal(await read('getComputedStyle(document.getElementById("toggle-workspace")).display'), 'none');

    // 4. Open "This PC" drawer -> displays read-only auth, exec-server readiness, and Dot attached computer without leaking token.
    await read('document.getElementById("codex-dot-pc-toggle").click()');
    await until(() => read('!document.getElementById("codex-dot-pc-drawer").hidden && !document.getElementById("codex-dot-pc-start").disabled && document.getElementById("codex-dot-pc-daemon").textContent.includes("Old-Laptop")'), 15000);
    const drawerText = await read('document.getElementById("codex-dot-pc-drawer").textContent');
    assert.match(drawerText, /Connect this PC to DotFixture/);
    assert.match(drawerText, /Signed in \(plus\)/);
    assert.match(drawerText, /0\.179\.0-ui-fixture · exec-server ready/);
    assert.match(drawerText, /Disconnected · DotFixture attached to Old-Laptop \(offline\)/);
    assert.doesNotMatch(drawerText, /acct-dot-ui-fixture/);
    assert.doesNotMatch(drawerText, /env-old-desktop/);
    assert.equal(await read('document.getElementById("codex-dot-pc-start").disabled'), false);
    assert.match(drawerText, /Let Dot control this PC/);
    assert.equal(await read('document.getElementById("codex-dot-computer-target").value'), 'current');
    assert.equal(await read('document.getElementById("codex-dot-computer-mode").value'), 'session');
    assert.match(await read('document.getElementById("codex-dot-computer-status").textContent'), /Off/);
    assert.equal(await read('document.getElementById("codex-dot-computer-apply").disabled'), true);
    assert.equal(await read('document.getElementById("codex-dot-computer-revoke").disabled'), true);
    await read('document.getElementById("codex-dot-pc-close").click()');
    assert.equal(await read('document.getElementById("codex-dot-pc-drawer").hidden'), true);

    // 5. Return to OMP chat -> existing OMP writer remains connected and intact.
    await read('document.getElementById("codex-dot-return").click()');
    await until(() => read('!document.body.classList.contains("codex-dot-active") && document.getElementById("codex-dot-view").hidden'), 10000);
    assert.equal(await read('document.querySelector("#connection-details").hidden'), false);

    // 6. Disable in Settings -> removes left-sidebar entry cleanly.
    await read('openSettings("codex-dot")');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === false'), 10000);
    await read('closeFullSettings()');
    assert.equal(await read('document.getElementById("codex-dot-nav").hidden'), true);
  });

test('Settings -> Computer Use Permission select triggers confirmation dialog, persists always allow, and reverts to session',
  { skip: !omp || process.env.OMP_DESKTOP_UI_TEST !== '1' || process.platform !== 'linux', timeout: 90000 }, async t => {
    const fixture = await createResumeFixture(omp);
    let display, window;
    t.after(async () => {
      try { await window?.close(); }
      finally {
        try { await display?.close(); }
        finally { await fixture.close(); }
      }
    });

    const agent = path.join(fixture.env.HOME, '.omp', 'agent');
    fs.mkdirSync(agent, { recursive: true });
    fs.copyFileSync(path.join(fixture.agent, 'models.yml'), path.join(agent, 'models.yml'));
    const baseConfig = fs.readFileSync(path.join(fixture.agent, 'config.yml'), 'utf8');
    fs.writeFileSync(path.join(agent, 'config.yml'), `${baseConfig}setupVersion: 3\n`);

    const userDataDir = path.join(fixture.env.HOME, 'electron');
    await writeComputerUsePreferences(userDataDir, { enabled: true, permission: 'session' });

    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
    }, {
      ...display,
      cwd: fixture.project('cu-perm-ui'),
      binary: process.env.OMP_DESKTOP_TEST_BINARY,
    });
    const read = source => window.evaluate(source);

    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);
    await read('openSettings("computer-use")');
    await until(() => read('!document.querySelector(".omp-settings-computer-use-card")?.hidden && document.getElementById("settings-computer-use-permission") && !document.getElementById("settings-computer-use-permission").disabled'), 15000);
    assert.equal(await read('document.getElementById("settings-computer-use-permission").value'), 'session');

    // Cancel confirmation -> restores session selection
    await read('(() => { const s = document.getElementById("settings-computer-use-permission"); s.value = "always"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await display.button(window.pid, 'Always allow Computer Use\\?', 'Cancel');
    await until(() => read('document.getElementById("settings-computer-use-permission").value === "session" && !document.getElementById("settings-computer-use-permission").disabled'), 15000);
    assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'session' });

    // Accept confirmation -> switches to always and persists
    await read('(() => { const s = document.getElementById("settings-computer-use-permission"); s.value = "always"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await display.button(window.pid, 'Always allow Computer Use\\?', 'Always allow');
    await until(() => read('document.getElementById("settings-computer-use-permission").value === "always" && !document.getElementById("settings-computer-use-permission").disabled'), 15000);
    assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'always' });

    // Switch back to session -> clears saved always permission without dialog
    await read('(() => { const s = document.getElementById("settings-computer-use-permission"); s.value = "session"; s.dispatchEvent(new Event("change", { bubbles: true })); })()');
    await until(() => read('document.getElementById("settings-computer-use-permission").value === "session" && !document.getElementById("settings-computer-use-permission").disabled'), 15000);
    assert.deepEqual(await readComputerUsePreferences(userDataDir), { enabled: true, permission: 'session' });
  });
