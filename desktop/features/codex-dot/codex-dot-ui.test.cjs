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
  let registered = false, attached = false;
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
    if (req.method === 'POST' && url.pathname === '/backend-api/flora/cca/executor') {
      registered = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ executor_id: 'env-fixture', custom_display_name: 'Test PC' }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/backend-api/tbo/tbo-ui-1/computers/env-fixture/connect') {
      attached = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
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
          is_attached: !attached,
          status: 'offline',
        }, ...(registered ? [{
          kind: 'user', environment_id: 'env-fixture', display_name: 'Test PC',
          computer_type: 'app_connection', is_attached: attached, status: 'online',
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
if (args.includes('exec-server')) {
  console.error(JSON.stringify({ target: 'codex_exec_server::remote',
    fields: { noise_event: 'rendezvous_connection', noise_outcome: 'ok' } }));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else { process.exit(2); }
`, { mode: 0o755 });
  return bin;
}

test('Codex Dot stays hidden by default, opens a native PC workspace, and creates and releases the isolated chat browser only on demand',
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
    const cwd = fixture.project('codex-dot-ui');
    fs.writeFileSync(path.join(fixture.agent, 'config.yml'), `${baseConfig}setupVersion: 3\n`);
    const saved = await fixture.seedChat(cwd, { text: 'Saved Dot interop fixture' });

    display = await privateDisplay(fixture.root, fixture.env);
    window = await fixtureWindow({
      ...pinnedCliEnvironment(fixture.root, omp, fixture.env),
      DBUS_SESSION_BUS_ADDRESS: display.DBUS_SESSION_BUS_ADDRESS,
      OMP_PROFILE: 'qa',
      OMP_DESKTOP_CODEX_DOT_URL: dotServer.url,
      OMP_DESKTOP_CODEX_DOT_API_BASE_URL: dotServer.apiBase,
      OMP_DESKTOP_CODEX_DOT_REGISTRY_URL: dotServer.registryBase,
      OMP_DESKTOP_CODEX_CLI: fakeCodex,
      OMP_DESKTOP_CODEX_SKIP_HOSTNAMECTL: '1',
    }, {
      ...display,
      cwd,
      binary: process.env.OMP_DESKTOP_TEST_BINARY,
    });
    const read = source => window.evaluate(source);

    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);

    // 1. Default off: sidebar entry is hidden and no network request hits the Dot or API server.
    assert.equal(await read('document.getElementById("assistant-nav").hidden'), true);
    assert.equal(dotServer.dotHits(), 0);
    assert.equal(dotServer.apiHits(), 0);

    // 2. Enable via Settings -> Integrations -> AI Assistant (no hosted page load or cloud query on read-only load).
    await read('openSettings("ai-assistant")');
    await until(() => read('!!document.getElementById("settings-codex-dot-enable")'), 10000);
    await until(() => read('document.querySelector("[data-testid=ai-assistant-settings-card]").textContent.includes("Signed in (plus)")'), 15000);
    assert.equal(dotServer.dotHits(), 0);
    assert.equal(dotServer.apiHits(), 0);
    const settingsText = await read('document.querySelector("[data-testid=ai-assistant-settings-card]").textContent');
    assert.match(settingsText, /Overview/);
    assert.match(settingsText, /PC connection/);
    assert.match(settingsText, /OMP access/);
    assert.match(settingsText, /Chat session & privacy/);
    assert.match(settingsText, /Advanced · Computer Use/);
    assert.match(settingsText, /0\.179\.0-ui-fixture · exec-server ready/);
    assert.doesNotMatch(settingsText, /acct-dot-ui-fixture/);
    assert.doesNotMatch(settingsText, /env-old-desktop/);
    assert.equal(await read('document.getElementById("codex-dot-computer-target").value'), 'current');
    assert.equal(await read('document.getElementById("codex-dot-computer-mode").value'), 'session');
    assert.match(await read('document.getElementById("codex-dot-computer-status").textContent'), /Off/);
    assert.equal(await read('document.getElementById("codex-dot-computer-apply").disabled'), true);
    assert.equal(await read('document.getElementById("codex-dot-computer-revoke").disabled'), true);

    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    await read('closeFullSettings()');

    // Still zero requests until the user actually clicks AI Assistant in the sidebar.
    assert.equal(await read('document.getElementById("assistant-nav").hidden'), false);
    assert.equal(await read("getComputedStyle(document.querySelector('#assistant-nav')).backgroundColor"),'rgba(0, 0, 0, 0)');
    assert.equal(dotServer.dotHits(), 0);
    assert.equal(dotServer.apiHits(), 0);

    // Opening AI Assistant shows the landing view (no guest loaded) and keeps PC status button visible.
    await read('document.getElementById("assistant-nav").click()');
    await until(() => read('document.body.classList.contains("assistant-active") && !document.getElementById("assistant-view").hidden && !document.getElementById("codex-dot-view").hidden'), 10000);
    await until(() => read('document.getElementById("codex-dot-title").textContent === "DotFixture" && document.getElementById("assistant-nav-label").textContent === "AI Assistant"'), 15000);
    assert.equal(await read("document.querySelector('#assistant-nav').getAttribute('aria-current')"),'page');
    assert.notEqual(await read("getComputedStyle(document.querySelector('#assistant-nav')).backgroundColor"),'rgba(0, 0, 0, 0)');
    assert.equal(await read('getComputedStyle(document.getElementById("toggle-workspace")).display'), 'none');
    assert.equal(await read('document.getElementById("codex-dot-landing").hidden'), false);
    assert.equal(await read('document.getElementById("codex-dot-pc-toggle").hidden'), false);
    assert.equal(await read('document.querySelector("#assistant-rail #assistant-grant-btn")'), null);

    const chatState = () => read('window.ompDesktop.codexDotStatus().then(({chatOpen,visible}) => ({chatOpen,visible}))');
    const targets = async () => (await window.cdp.send('Target.getTargets')).targetInfos.filter(t => t.url === dotServer.url);
    assert.deepEqual(await chatState(), { chatOpen: false, visible: false });
    assert.equal(dotServer.dotHits(), 0);
    assert.equal((await targets()).length, 0);
    assert.equal(await read('document.querySelector("#codex-dot-chat-toggle").textContent'), 'Open chat');

    // Connection settings link on landing view opens Settings -> Integrations -> AI Assistant.
    await read('document.getElementById("codex-dot-connection-settings").click()');
    await until(() => read('!document.getElementById("settings-view").hidden && !document.querySelector("[data-testid=ai-assistant-settings-card]").hidden'), 10000);
    await until(() => read('!document.getElementById("codex-dot-pc-start").disabled && document.getElementById("codex-dot-pc-daemon").textContent.includes("Old-Laptop")'), 15000);
    if (process.env.OMP_DOT_UI_SCREENSHOT) {
      await window.cdp.send('Page.enable');
      const { data } = await window.cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(process.env.OMP_DOT_UI_SCREENSHOT, Buffer.from(data, 'base64'));
    }

    // Native PC consent from Settings with no chat. Cancel must not enable a connection or allocate a browser.
    await read('document.querySelector("#codex-dot-pc-start").click()');
    await display.button(window.pid, 'Connect this PC to Dot\\?', 'Cancel');
    await until(() => read('document.querySelector("#codex-dot-pc-message").textContent.includes("canceled")'), 10000);
    assert.equal((await chatState()).chatOpen, false);
    assert.equal(dotServer.dotHits(), 0);

    // Approve the synthetic executor and registry from Settings: it must stay attached while chat comes and goes.
    await read('document.querySelector("#codex-dot-pc-start").click()');
    await display.button(window.pid, 'Connect this PC to Dot\\?', 'Connect this PC');
    const connected = () => read('window.ompDesktop.codexDotStatus().then(s => s.remote?.executor?.running === true && s.remote.executor.attachmentVerified === true)');
    await until(connected, 15000);
    const startupSwitch = 'document.querySelector("#codex-dot-pc-startup")';
    await until(() => read('!' + startupSwitch + '.disabled'), 10000);
    assert.equal(await read(startupSwitch + '.getAttribute("aria-checked")'), 'false');
    await read(startupSwitch + '.click()');
    await display.button(window.pid, 'Reconnect this PC when OMP Desktop starts\\?', 'Cancel');
    await until(() => read('!' + startupSwitch + '.disabled'), 10000);
    assert.equal(await read(startupSwitch + '.getAttribute("aria-checked")'), 'false');
    await read(startupSwitch + '.click()');
    await display.button(window.pid, 'Reconnect this PC when OMP Desktop starts\\?', 'Reconnect on startup');
    await until(() => read(startupSwitch + '.getAttribute("aria-checked") === "true"'), 10000);
    assert.equal(dotServer.dotHits(), 0);
    assert.deepEqual(await chatState(), { chatOpen: false, visible: false });
    await read('closeFullSettings()');
    await until(() => read('document.getElementById("settings-view").hidden && document.body.classList.contains("assistant-active")'), 10000);

    const toggle = () => read('document.querySelector("#codex-dot-chat-toggle").click()');
    await toggle();
    await until(async () => (await chatState()).visible && (await targets()).length === 1, 15000);
    assert.equal(await read('document.querySelector("#codex-dot-chat-toggle").textContent'), 'Close chat');
    const hitsAfterOpen = dotServer.dotHits();
    assert.ok(hitsAfterOpen > 0);
    await toggle();
    await until(async () => !(await chatState()).chatOpen && (await targets()).length === 0, 10000);
    assert.equal(await read('document.querySelector("#codex-dot-landing").hidden'), false);
    await read('window.dispatchEvent(new Event("resize")); document.querySelector("#assistant-nav").click()');
    assert.equal(dotServer.dotHits(), hitsAfterOpen);

    assert.equal(await connected(), true);

    // Open chat again and test real xdotool clicks on the rail toggle/close & search at 1150px and 620px!
    await toggle();
    await until(async () => (await chatState()).visible && (await targets()).length === 1, 15000);
    const persistedTargetId = (await targets())[0].targetId;
    const hitsBeforeSwitch = dotServer.dotHits();

    const { execFile } = require('node:child_process');
    const { promisify } = require('node:util');
    const execFileAsync = promisify(execFile);
    const xenv = { ...process.env, DISPLAY: display.DISPLAY, XAUTHORITY: display.XAUTHORITY };
    const findWinId = async () => {
      const { stdout } = await execFileAsync('xdotool', ['search', '--sync', '--all', '--onlyvisible', '--pid', String(window.pid), '--name', '^OMP desktop$'], { env: xenv, timeout: 5000 });
      const ids = stdout.trim().split(/\s+/).filter(Boolean);
      assert.ok(ids.length >= 1, 'Expected OMP desktop X11 window');
      return ids[0];
    };
    const clickReal = async selector => {
      const winId = await findWinId();
      const pt = await read(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
      await execFileAsync('xdotool', ['mousemove', '--window', winId, String(pt.x), String(pt.y), 'click', '1'], { env: xenv, timeout: 5000 });
    };

    const winId = await findWinId();
    // Wide window (1150x800): collapse via #assistant-rail-close, re-open via #assistant-rail-toggle, click search & type, toggle via Enter
    await execFileAsync('xdotool', ['windowsize', '--sync', winId, '1150', '800'], { env: xenv, timeout: 5000 });
    await until(() => read('innerWidth >= 1100 && !document.getElementById("assistant-view").classList.contains("is-narrow") && !document.getElementById("assistant-rail").hidden'), 10000);
    const widthWithRail = await read('document.getElementById("codex-dot-stage").getBoundingClientRect().width');
    await clickReal('#assistant-rail-close');
    await until(() => read('document.getElementById("assistant-rail").hidden === true && document.getElementById("assistant-rail-toggle").getAttribute("aria-expanded") === "false"'), 10000);
    const widthWithoutRail = await read('document.getElementById("codex-dot-stage").getBoundingClientRect().width');
    assert.ok(widthWithoutRail > widthWithRail + 150, `Expected stage width to expand (${widthWithRail} -> ${widthWithoutRail})`);
    assert.equal((await targets())[0].targetId, persistedTargetId);
    assert.equal(dotServer.dotHits(), hitsBeforeSwitch);

    await clickReal('#assistant-rail-toggle');
    await until(() => read('document.getElementById("assistant-rail").hidden === false && document.getElementById("assistant-rail-toggle").getAttribute("aria-expanded") === "true"'), 10000);
    await clickReal('#assistant-rail-search');
    await execFileAsync('xdotool', ['type', '--delay', '10', 'query'], { env: xenv, timeout: 5000 });
    await until(() => read('document.getElementById("assistant-rail-search").value === "query"'), 5000);
    // Toggle via focused Enter on #assistant-rail-toggle
    await read('document.getElementById("assistant-rail-toggle").focus()');
    await execFileAsync('xdotool', ['key', '--window', winId, 'Return'], { env: xenv, timeout: 5000 });
    await until(() => read('document.getElementById("assistant-rail").hidden === true'), 10000);
    await execFileAsync('xdotool', ['key', '--window', winId, 'Return'], { env: xenv, timeout: 5000 });
    await until(() => read('document.getElementById("assistant-rail").hidden === false'), 10000);
    assert.equal(await read('localStorage.getItem("omp.assistant.rail.wide")'), '1');

    // Compact window (620x800): defaults closed, click #assistant-rail-toggle to open above provider, click #assistant-rail-close to close
    await execFileAsync('xdotool', ['windowsize', '--sync', winId, '620', '800'], { env: xenv, timeout: 5000 });
    await until(() => read('innerWidth <= 650 && document.getElementById("assistant-view").classList.contains("is-narrow") && document.getElementById("assistant-rail").hidden === true'), 10000);
    await clickReal('#assistant-rail-toggle');
    await until(() => read('document.getElementById("assistant-rail").hidden === false && document.getElementById("assistant-rail-toggle").getAttribute("aria-expanded") === "true"'), 10000);
    assert.equal(await read('localStorage.getItem("omp.assistant.rail.narrow")'), '1');
    await clickReal('#assistant-rail-close');
    await until(() => read('document.getElementById("assistant-rail").hidden === true'), 10000);
    assert.equal(await read('localStorage.getItem("omp.assistant.rail.narrow")'), '0');
    assert.equal(await read('localStorage.getItem("omp.assistant.rail.wide")'), '1');
    // Restore wide window
    await execFileAsync('xdotool', ['windowsize', '--sync', winId, '1150', '800'], { env: xenv, timeout: 5000 });
    await until(() => read('innerWidth >= 1100 && !document.getElementById("assistant-rail").hidden'), 10000);
    assert.equal((await targets())[0].targetId, persistedTargetId);
    assert.equal(dotServer.dotHits(), hitsBeforeSwitch);

    const group = `#sessions button[data-session-group=${JSON.stringify(cwd)}]`;
    const row = `#sessions button[data-session-id=${JSON.stringify(saved.id)}]`;
    await until(() => read(`!!document.querySelector(${JSON.stringify(group)})`));
    if (await read(`document.querySelector(${JSON.stringify(group)}).ariaExpanded === 'false'`)) {
      await read(`document.querySelector(${JSON.stringify(group)}).click()`);
    }
    await until(() => read(`!!document.querySelector(${JSON.stringify(row)})`));
    await read(`document.querySelector(${JSON.stringify(row)}).click()`);
    await until(() => read('!document.body.classList.contains("assistant-active") && document.getElementById("assistant-view").hidden && document.getElementById("codex-dot-view").hidden'), 10000);
    await until(async () => (await chatState()).chatOpen === true && (await chatState()).visible === false, 10000);
    assert.equal((await targets()).length, 1);
    assert.equal((await targets())[0].targetId, persistedTargetId);
    await until(() => read('document.querySelector(".conversation").innerText.includes("Saved Dot interop fixture")'), 15000);
    assert.equal(await connected(), true);

    // Returning to AI Assistant reattaches the exact same guest target without reloading.
    await read('document.getElementById("assistant-nav").click()');
    await until(async () => (await chatState()).visible === true && (await targets()).length === 1, 15000);
    assert.equal((await targets())[0].targetId, persistedTargetId);
    assert.equal(dotServer.dotHits(), hitsBeforeSwitch);

    // Clicking PC status button or gear while chat is open pauses surface and opens Settings; Back to app restores the same guest without reload.
    await read('document.getElementById("codex-dot-pc-toggle").click()');
    await until(async () => (await chatState()).visible === false && await read('!document.getElementById("settings-view").hidden && !document.querySelector("[data-testid=ai-assistant-settings-card]").hidden'), 10000);
    await read('closeFullSettings()');
    await until(async () => (await chatState()).visible === true && await read('document.getElementById("settings-view").hidden'), 10000);
    assert.equal((await targets())[0].targetId, persistedTargetId);
    assert.equal(dotServer.dotHits(), hitsBeforeSwitch);

    // Explicit Close chat destroys the target; PC connector stays connected until disconnected in Settings.
    await toggle();
    await until(async () => !(await chatState()).chatOpen && (await targets()).length === 0, 10000);
    await read('document.getElementById("assistant-settings").click()');
    await until(() => read('!document.getElementById("settings-view").hidden && !document.querySelector("#codex-dot-pc-stop").disabled'), 10000);
    await read('document.querySelector("#codex-dot-pc-stop").click()');
    await display.button(window.pid, 'Disconnect this PC from Dot\\?', 'Disconnect');
    await until(async () => !(await connected()), 10000);
    assert.equal(dotServer.dotHits(), hitsBeforeSwitch);

    // 6. Disable in Settings -> removes left-sidebar entry cleanly.
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === false'), 10000);
    await read('closeFullSettings()');
    assert.equal(await read('document.getElementById("assistant-nav").hidden'), true);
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
