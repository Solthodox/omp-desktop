'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { buildTrayMenuTemplate, createTrayHost } = require('./tray-host.cjs');

const ICON_PATH = path.join(__dirname, '..', 'workspace', 'brand', '512x512.png');

test('buildTrayMenuTemplate renders Open OMP, Mascot toggle, Exit OMP, and status', () => {
  const calls = [];
  const items = buildTrayMenuTemplate({
    busyCount: 0,
    mascotVisible: false,
    onOpen: () => calls.push('open'),
    onToggleMascot: () => calls.push('mascot'),
    onExit: () => calls.push('exit'),
  });

  assert.equal(items[0].label, 'OMP Desktop · Idle');
  assert.equal(items[0].enabled, false);
  const openItem = items.find(i => i.label === 'Open OMP');
  const mascotItem = items.find(i => i.label === 'Show Mascot');
  const exitItem = items.find(i => i.label === 'Exit OMP');
  assert.ok(openItem);
  assert.ok(mascotItem);
  assert.ok(exitItem);

  openItem.click();
  mascotItem.click();
  exitItem.click();
  assert.deepEqual(calls, ['open', 'mascot', 'exit']);

  const busyItems = buildTrayMenuTemplate({ busyCount: 2, mascotVisible: true });
  assert.equal(busyItems[0].label, 'OMP Desktop · 2 chats working');
  assert.ok(busyItems.find(i => i.label === 'Hide Mascot'));
});

test('createTrayHost respects OMP_DESKTOP_NO_TRAY and updates menu/tooltip dynamically', () => {
  const disabled = createTrayHost({ iconPath: ICON_PATH, env: { OMP_DESKTOP_NO_TRAY: '1' } });
  assert.equal(disabled.isActive(), false);

  const menus = [];
  const tooltips = [];
  const events = new Map();
  let destroyed = false;

  class FakeTray {
    constructor(image) { this.image = image; }
    setToolTip(t) { tooltips.push(t); }
    setContextMenu(m) { menus.push(m); }
    on(name, fn) { events.set(name, fn); }
    isDestroyed() { return destroyed; }
    destroy() { destroyed = true; }
  }

  const fakeElectron = {
    Tray: FakeTray,
    Menu: { buildFromTemplate: tpl => tpl },
    nativeImage: {
      createFromBuffer: buf => ({
        size: buf.length,
        resize: opts => ({ resized: opts }),
      }),
    },
  };

  let opened = 0;
  const host = createTrayHost({
    iconPath: ICON_PATH,
    env: {},
    electron: fakeElectron,
    onOpen: () => { opened += 1; },
  });

  assert.equal(host.isActive(), true);
  assert.equal(tooltips.at(-1), 'OMP Desktop');
  assert.equal(menus.length, 1);

  host.update({ busyCount: 1, mascotVisible: true });
  assert.equal(tooltips.at(-1), 'OMP Desktop (1 chat working)');
  assert.ok(menus.at(-1).find(i => i.label === 'Hide Mascot'));

  events.get('click')();
  assert.equal(opened, 1);

  host.destroy();
  assert.equal(host.isActive(), false);
});
