'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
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
const { createCodexRemoteHost } = require('./remote-host.cjs');
const { createCodexDotHost, toSurfaceBounds } = require('./dot-host.cjs');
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

async function writeFakeCodex(dir, stateFile) {
  const bin = path.join(dir, 'codex');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const readState = () => { try { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { return { running: false }; } };
const writeState = s => fs.writeFileSync(stateFile, JSON.stringify(s));
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex-cli 0.179.0-fixture');
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'daemon' && args[2] === 'version') {
  const s = readState();
  if (s.running) {
    console.log(JSON.stringify({
      status: 'running',
      backend: 'pid',
      ...(typeof s.remoteControlEnabled === 'boolean' ? { remoteControlEnabled: s.remoteControlEnabled } : {}),
      socketPath: process.env.HOME + '/.codex/app-server-control/app-server-control.sock',
      cliVersion: '0.179.0-fixture',
      appServerVersion: s.appServerVersion || '0.179.0-fixture',
    }));
  } else {
    console.log(JSON.stringify({ status: 'stopped', cliVersion: '0.179.0-fixture' }));
  }
  process.exit(0);
}
if (args[0] === 'app-server' && args[1] === 'daemon' && args[2] === 'enable-remote-control') {
  const s = readState();
  if (s.unsupported) {
    console.log(JSON.stringify({ status: 'unsupported' }));
    process.exit(0);
  }
  s.running = true;
  s.remoteControlEnabled = true;
  s.enables = (s.enables || 0) + 1;
  writeState(s);
  console.log(JSON.stringify({ status: 'enabled' }));
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'start') {
  const s = readState();
  s.running = true;
  s.remoteControlEnabled = true;
  s.starts = (s.starts || 0) + 1;
  writeState(s);
  console.log(JSON.stringify({ status: 'running' }));
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'stop') {
  const s = readState();
  s.running = false;
  s.remoteControlEnabled = false;
  s.stops = (s.stops || 0) + 1;
  writeState(s);
  console.log(JSON.stringify({ status: 'stopped' }));
  process.exit(0);
}
if (args[0] === 'remote-control' && args[1] === 'pair') {
  const s = readState();
  if (!s.running) {
    console.error('daemon not running');
    process.exit(1);
  }
  console.log(JSON.stringify({ code: 'ABCD-1234', expires_at: '2026-12-22T00:00:00Z' }));
  process.exit(0);
}
process.exit(2);
`;
  await fsp.writeFile(bin, script, { mode: 0o755 });
  return bin;
}

test('preferences default to disabled and persist atomically', async t => {
  const dir = await makeTempDir(t);
  assert.deepEqual(await getCodexDotPrefs(dir), DEFAULTS);
  assert.equal(DEFAULTS.enabled, false);
  assert.equal(DEFAULTS.persistSession, true);

  const enabled = await updateCodexDotPrefs(dir, { enabled: true });
  assert.deepEqual(enabled, { enabled: true, persistSession: true });
  assert.deepEqual(await getCodexDotPrefs(dir), { enabled: true, persistSession: true });

  const ephemeral = await updateCodexDotPrefs(dir, { persistSession: false });
  assert.deepEqual(ephemeral, { enabled: true, persistSession: false });
  assert.deepEqual(await getCodexDotPrefs(dir), { enabled: true, persistSession: false });

  await fsp.writeFile(path.join(dir, 'codex-dot-preferences.json'), '{not-valid-json');
  assert.deepEqual(await getCodexDotPrefs(dir), DEFAULTS);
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

test('remote-host inspects read-only auth without token leakage and honors single-owner daemon safety', async t => {
  const dir = await makeTempDir(t);
  const home = path.join(dir, 'home');
  const binDir = path.join(dir, 'bin');
  await fsp.mkdir(path.join(home, '.codex'), { recursive: true });
  await fsp.mkdir(binDir, { recursive: true });
  const stateFile = path.join(dir, 'daemon-state.json');
  const fakeCodex = await writeFakeCodex(binDir, stateFile);
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    OMP_DESKTOP_CODEX_CLI: fakeCodex,
    OMP_DESKTOP_CODEX_SKIP_SYSTEMD: '1',
  };

  const remote = createCodexRemoteHost({ env, platform: 'linux' });

  // Missing auth.json
  const missing = await remote.inspect();
  assert.equal(missing.auth.available, false);
  assert.equal(missing.auth.status, 'missing');
  assert.equal(missing.cli.available, true);
  assert.equal(missing.daemon.running, false);
  const blockedStart = await remote.start();
  assert.equal(blockedStart.status, 'auth-required');

  // Expired auth.json
  const expiredToken = syntheticJwt({ expOffsetSec: -600, accountId: 'acct-secret-1' });
  await fsp.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: expiredToken, account_id: 'acct-secret-1' },
  }));
  const expired = await remote.inspect();
  assert.equal(expired.auth.available, false);
  assert.equal(expired.auth.status, 'expired');
  assert.equal(JSON.stringify(expired).includes(expiredToken), false);
  assert.equal(JSON.stringify(expired).includes('acct-secret-1'), false);

  // Valid auth.json: start -> pair -> stop
  const validToken = syntheticJwt({ expOffsetSec: 3600, accountId: 'acct-secret-2', planType: 'pro' });
  await fsp.writeFile(path.join(home, '.codex', 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { access_token: validToken, account_id: 'acct-secret-2' },
  }));

  const ready = await remote.inspect();
  assert.equal(ready.auth.available, true);
  assert.equal(ready.auth.planType, 'pro');
  assert.equal(JSON.stringify(ready).includes(validToken), false);
  assert.equal(JSON.stringify(ready).includes('acct-secret-2'), false);

  const started = await remote.start();
  assert.equal(started.status, 'started');
  assert.equal(started.snapshot.daemon.running, true);
  assert.equal(started.snapshot.daemon.owner, 'omp-desktop');
  assert.equal(started.snapshot.daemon.socketLabel, '~/.codex/app-server-control/app-server-control.sock');

  const paired = await remote.pair();
  assert.equal(paired.status, 'paired');
  assert.equal(paired.pairing.code, 'ABCD-1234');

  const stopped = await remote.stop();
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.snapshot.daemon.running, false);

  // External daemon already running WITH remoteControlEnabled: single-owner check must NOT invoke start again.
  await fsp.writeFile(stateFile, JSON.stringify({ running: true, remoteControlEnabled: true, starts: 1 }));
  const freshRemote = createCodexRemoteHost({ env, platform: 'linux' });
  const extStart = await freshRemote.start();
  assert.equal(extStart.status, 'already-running');
  assert.equal(extStart.owner, 'external');
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).starts, 1);

  // Running daemon WITHOUT remoteControlEnabled (e.g. older 0.157.1 daemon): reports running-no-remote and enables it.
  await fsp.writeFile(stateFile, JSON.stringify({ running: true, appServerVersion: '0.157.1', starts: 1 }));
  const noRcRemote = createCodexRemoteHost({ env, platform: 'linux' });
  const noRcStatus = await noRcRemote.inspect();
  assert.equal(noRcStatus.daemon.state, 'running-no-remote');
  assert.equal(noRcStatus.daemon.remoteControlEnabled, false);
  const enabledRc = await noRcRemote.start();
  assert.equal(enabledRc.status, 'started');
  assert.equal(enabledRc.snapshot.daemon.remoteControlEnabled, true);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).enables, 1);

  // Older daemon reporting unsupported on enable-remote-control surfaces a clear error.
  await fsp.writeFile(stateFile, JSON.stringify({ running: true, appServerVersion: '0.157.1', unsupported: true }));
  const unsupportedRemote = createCodexRemoteHost({ env, platform: 'linux' });
  const unsupportedRes = await unsupportedRemote.start();
  assert.equal(unsupportedRes.status, 'error');
  assert.match(unsupportedRes.message, /does not support remote control/i);

  // Systemd-owned daemon: refuses both start and stop.
  const systemdRemote = createCodexRemoteHost({
    env: { ...env, OMP_DESKTOP_CODEX_SKIP_SYSTEMD: '0' },
    platform: 'linux',
    runner: async (cmd, args) => {
      if (cmd === 'systemctl') return { ok: true, code: 0, timedOut: false, stdout: 'active\n', stderr: '' };
      if (args[0] === '--version') return { ok: true, code: 0, timedOut: false, stdout: 'codex-cli 0.179.0\n', stderr: '' };
      return { ok: true, code: 0, timedOut: false, stdout: JSON.stringify({ status: 'running' }), stderr: '' };
    },
  });
  const sysStop = await systemdRemote.stop();
  assert.equal(sysStop.status, 'refused-systemd');
});

test('dot-host enforces opt-in gating, zoom-scaled bounds, and native confirmation decline/approve paths', async t => {
  const dir = await makeTempDir(t);
  const confirms = [];
  let approveNext = false;
  let clearedCount = 0;
  let surfaceInstances = 0;
  let lastSurface;

  const fakeWindow = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1200, height: 800 }),
  };
  const fakeDoc = { getZoomFactor: () => 1.25 };

  let daemonRunning = false;
  const fakeRemote = {
    inspect: async () => ({
      auth: { available: true, status: 'ready', planType: 'plus', message: 'Signed in.' },
      cli: { available: true, source: 'path', version: 'codex-cli 0.179.0' },
      daemon: {
        state: daemonRunning ? 'running' : 'stopped',
        running: daemonRunning,
        remoteControlEnabled: daemonRunning,
        owner: daemonRunning ? 'omp-desktop' : 'none',
        socketLabel: '',
        appServerVersion: '0.179.0',
        message: daemonRunning ? 'Running.' : 'Stopped.',
      },
    }),
    start: async () => { daemonRunning = true; return { status: 'started', snapshot: await fakeRemote.inspect() }; },
    stop: async () => { daemonRunning = false; return { status: 'stopped', snapshot: await fakeRemote.inspect() }; },
    pair: async () => ({ status: 'paired', pairing: { code: 'TEST-9999' }, snapshot: await fakeRemote.inspect() }),
  };

  const host = createCodexDotHost({
    window: fakeWindow,
    userDataDir: dir,
    confirm: async opts => { confirms.push(opts); return approveNext; },
    clearSessionData: async () => { clearedCount += 1; },
    remoteHost: fakeRemote,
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

  // Enable and open: creates surface and applies zoom-scaled DIP bounds.
  await host.setEnabled(true);
  assert.equal((await host.open()).status, 'ready');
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

  // Remote start: decline leaves daemon stopped; approve starts it
  approveNext = false;
  assert.equal((await host.remoteAction('start')).status, 'canceled');
  assert.equal(daemonRunning, false);
  approveNext = true;
  assert.equal((await host.remoteAction('start')).status, 'started');
  assert.equal(daemonRunning, true);

  // Clear session: decline preserves surface; approve clears storage
  approveNext = false;
  assert.equal((await host.clearSession()).status, 'canceled');
  assert.equal(clearedCount, 0);
  approveNext = true;
  assert.equal((await host.clearSession()).status, 'cleared');
  assert.equal(clearedCount, 1);

  // Disable disposes the surface
  await host.setEnabled(false);
  assert.equal(lastSurface.isDisposed(), true);
  assert.equal(toSurfaceBounds(fakeDoc, { x: -1, y: 0, width: 100, height: 100 }, { width: 800, height: 600 }), null);
  assert.ok(confirms.length >= 4);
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
