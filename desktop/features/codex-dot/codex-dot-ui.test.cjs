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
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Synthetic Dot Fixture</title></head><body><h1>Dot Ready</h1></body></html>');
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/dots`,
        hits: () => hits,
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
if (args[0] === 'app-server' && args[1] === 'daemon' && args[2] === 'version') {
  console.log(JSON.stringify({ status: 'stopped', cliVersion: '0.179.0-ui-fixture' }));
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });
  return bin;
}

test('Codex Dot stays hidden by default, appears in the left sidebar on opt-in, loads its isolated view, and returns cleanly to OMP chat',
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
      OMP_DESKTOP_CODEX_CLI: fakeCodex,
      OMP_DESKTOP_CODEX_SKIP_SYSTEMD: '1',
    }, {
      ...display,
      cwd: fixture.project('codex-dot-ui'),
      binary: process.env.OMP_DESKTOP_TEST_BINARY,
    });
    const read = source => window.evaluate(source);

    await until(() => read('document.querySelector("#connection-details").hidden === false'), 30000);

    // 1. Default off: sidebar entry is hidden and no network request hits the Dot server.
    assert.equal(await read('document.getElementById("codex-dot-nav").hidden'), true);
    assert.equal(dotServer.hits(), 0);

    // 2. Enable via Settings -> Integrations -> Codex Dot.
    await read('openSettings("codex-dot")');
    await until(() => read('!!document.getElementById("settings-codex-dot-enable")'), 10000);
    await until(() => read('document.querySelector("[data-testid=codex-dot-settings-card]").textContent.includes("Signed in (plus)")'), 15000);
    await read('document.getElementById("settings-codex-dot-enable").click()');
    await until(() => read('document.getElementById("settings-codex-dot-enable").checked === true'), 10000);
    await read('closeFullSettings()');

    // Still zero requests until the user actually clicks Dot in the sidebar.
    assert.equal(await read('document.getElementById("codex-dot-nav").hidden'), false);
    assert.equal(dotServer.hits(), 0);

    // 3. Click Dot in left sidebar -> loads isolated loopback Dot page and shows single Dot view.
    await read('document.getElementById("codex-dot-nav").click()');
    await until(() => read('document.body.classList.contains("codex-dot-active") && !document.getElementById("codex-dot-view").hidden'), 10000);
    await until(() => dotServer.hits() > 0, 15000);

    // 4. Open "This PC" drawer -> displays read-only auth & fake CLI status without leaking token.
    await read('document.getElementById("codex-dot-pc-toggle").click()');
    await until(() => read('!document.getElementById("codex-dot-pc-drawer").hidden && document.getElementById("codex-dot-pc-cli").textContent.includes("0.179.0-ui-fixture")'), 15000);
    const drawerText = await read('document.getElementById("codex-dot-pc-drawer").textContent');
    assert.match(drawerText, /Signed in \(plus\)/);
    assert.match(drawerText, /Stopped/);
    assert.doesNotMatch(drawerText, /acct-dot-ui-fixture/);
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
