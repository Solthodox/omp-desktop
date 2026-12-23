'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPrivateDesktop, DEFAULT_BINARIES } = require('./private-desktop.cjs');

function makeFakeBin(dir, name, body = '#!/bin/sh\nsleep 60\n') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  return file;
}

test('private-desktop reports missing prerequisites clearly without spawning', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-pd-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pd = createPrivateDesktop({
    userDataDir: root,
    env: { HOME: root, PATH: process.env.PATH },
    platform: 'linux',
    binaries: {
      xvfb: path.join(root, 'missing-xvfb'),
      dbusDaemon: path.join(root, 'missing-dbus'),
      openbox: path.join(root, 'missing-openbox'),
      xterm: path.join(root, 'missing-xterm'),
    },
    browserCandidates: [],
  });
  const avail = pd.availability();
  assert.equal(avail.supported, false);
  assert.deepEqual(avail.missing, ['xvfb', 'dbus-daemon', 'openbox', 'xterm']);
  const started = await pd.start();
  assert.equal(started.ok, false);
  assert.match(started.message, /missing dependencies/i);
});

test('private-desktop starts with fake binaries, redacts host env, and cleans up on stop', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-pd-fake-'));
  const binsDir = path.join(root, 'bins');
  fs.mkdirSync(binsDir, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const pd = createPrivateDesktop({
    userDataDir: root,
    env: {
      HOME: root,
      PATH: process.env.PATH,
      WAYLAND_DISPLAY: 'wayland-0',
      WAYLAND_SOCKET: '99',
      AT_SPI_BUS_ADDRESS: 'unix:path=/tmp/host-atspi',
      SWAYSOCK: '/tmp/sway.sock',
      HYPRLAND_INSTANCE_SIGNATURE: 'hypr-1',
      NIRI_SOCKET: '/tmp/niri.sock',
    },
    platform: 'linux',
    binaries: {
      xvfb: makeFakeBin(binsDir, 'Xvfb'),
      dbusDaemon: makeFakeBin(binsDir, 'dbus-daemon'),
      openbox: makeFakeBin(binsDir, 'openbox'),
      xterm: makeFakeBin(binsDir, 'xterm'),
    },
    browserCandidates: [makeFakeBin(binsDir, 'chromium')],
  });
  t.after(() => pd.stop());

  assert.equal(pd.availability().supported, true);
  assert.equal(pd.availability().browser, 'chromium');

  const res = await pd.start();
  assert.equal(res.ok, true);
  assert.match(res.display, /^:\d+$/);
  assert.equal(res.browser, 'chromium');
  assert.equal(res.env.WAYLAND_DISPLAY, undefined);
  assert.equal(res.env.WAYLAND_SOCKET, undefined);
  assert.equal(res.env.AT_SPI_BUS_ADDRESS, undefined);
  assert.equal(res.env.SWAYSOCK, undefined);
  assert.equal(res.env.HYPRLAND_INSTANCE_SIGNATURE, undefined);
  assert.equal(res.env.NIRI_SOCKET, undefined);
  assert.equal(res.env.XDG_SESSION_TYPE, 'x11');
  assert.equal(res.env.DISPLAY, res.display);
  assert.equal(fs.existsSync(res.sharedFolder), true);
  assert.equal(pd.status().running, true);

  await pd.stop();
  assert.equal(pd.status().running, false);
  // Shared folder and browser profile are preserved on stop
  assert.equal(fs.existsSync(res.sharedFolder), true);
  assert.equal(fs.existsSync(path.join(root, 'private-desktop', 'browser-profile')), true);
  assert.equal(fs.existsSync(path.join(root, 'private-desktop', 'runtime')), false);
});

test('private-desktop real binaries smoke test when installed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-pd-real-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pd = createPrivateDesktop({
    userDataDir: root,
    env: { HOME: root, PATH: process.env.PATH },
    platform: 'linux',
    binaries: DEFAULT_BINARIES,
    browserCandidates: [],
  });
  const avail = pd.availability();
  if (!avail.supported) {
    t.skip(`Missing real private-desktop binaries: ${avail.missing.join(', ')}`);
    return;
  }
  t.after(() => pd.stop());
  const res = await pd.start();
  assert.equal(res.ok, true, res.message);
  assert.match(res.display, /^:\d+$/);
  assert.ok(res.env.DBUS_SESSION_BUS_ADDRESS.startsWith('unix:path='));
  await pd.stop();
  assert.equal(pd.status().running, false);
});
