'use strict';

const fs = require('node:fs');

function buildTrayMenuTemplate({
  busyCount = 0, mascotVisible = false, callActive = false, callBusy = false,
  onOpen, onToggleMascot, onOpenLiveAssistant, onStopLiveAssistant, onEndLiveAssistant, onExit,
}) {
  const count = Number.isFinite(busyCount) && busyCount > 0 ? Math.floor(busyCount) : 0;
  const statusLabel = count === 1
    ? 'OMP Desktop · 1 chat working'
    : count > 1
      ? `OMP Desktop · ${count} chats working`
      : 'OMP Desktop · Idle';

  return [
    { label: statusLabel, enabled: false },
    { type: 'separator' },
    { label: 'Open OMP', click: () => onOpen?.() },
    { label: mascotVisible ? 'Hide Mascot' : 'Show Mascot', click: () => onToggleMascot?.() },
    ...(callActive ? [
      { type: 'separator' },
      { label: 'Open Live assistant', click: () => onOpenLiveAssistant?.() },
      { label: 'Stop work', click: () => onStopLiveAssistant?.() },
      { label: 'End call', click: () => onEndLiveAssistant?.() },
    ] : []),
    { type: 'separator' },
    { label: 'Exit OMP', click: () => onExit?.() },
  ];
}

function createTrayHost({
  iconPath,
  onOpen,
  onToggleMascot,
  onOpenLiveAssistant,
  onStopLiveAssistant,
  onEndLiveAssistant,
  onExit,
  env = process.env,
  electron,
} = {}) {
  const noop = {
    isActive: () => false,
    update: () => {},
    destroy: () => {},
  };

  if (env?.OMP_DESKTOP_NO_TRAY === '1' || env?.OMP_DESKTOP_UI_TEST === '1') {
    return noop;
  }

  const mod = electron || require('electron');
  const { Tray, Menu, nativeImage } = mod || {};
  if (!Tray || !Menu || !nativeImage) return noop;

  let tray;
  let state = { busyCount: 0, mascotVisible: false, callActive: false, callBusy: false };

  try {
    const raw = fs.readFileSync(iconPath);
    const image = nativeImage.createFromBuffer(raw).resize({ width: 22, height: 22 });
    tray = new Tray(image);
  } catch {
    return noop;
  }

  function refresh() {
    if (!tray || tray.isDestroyed?.()) return;
    const count = Number.isFinite(state.busyCount) && state.busyCount > 0 ? Math.floor(state.busyCount) : 0;
    const tooltip = count > 0
      ? `OMP Desktop (${count} ${count === 1 ? 'chat' : 'chats'} working)`
      : 'OMP Desktop';
    tray.setToolTip?.(tooltip);
    const menu = Menu.buildFromTemplate(buildTrayMenuTemplate({
      busyCount: count,
      mascotVisible: Boolean(state.mascotVisible),
      callActive: Boolean(state.callActive),
      callBusy: Boolean(state.callBusy),
      onOpen,
      onToggleMascot,
      onOpenLiveAssistant,
      onStopLiveAssistant,
      onEndLiveAssistant,
      onExit,
    }));
    tray.setContextMenu?.(menu);
  }

  tray.on?.('click', () => onOpen?.());
  tray.on?.('double-click', () => onOpen?.());
  refresh();

  return {
    isActive() {
      return Boolean(tray && !tray.isDestroyed?.());
    },
    update(patch = {}) {
      const nextBusy = patch.busyCount !== undefined ? patch.busyCount : state.busyCount;
      const nextMascot = patch.mascotVisible !== undefined ? Boolean(patch.mascotVisible) : state.mascotVisible;
      const nextCallActive = patch.callActive !== undefined ? Boolean(patch.callActive) : state.callActive;
      const nextCallBusy = patch.callBusy !== undefined ? Boolean(patch.callBusy) : state.callBusy;
      if (nextBusy === state.busyCount && nextMascot === state.mascotVisible &&
          nextCallActive === state.callActive && nextCallBusy === state.callBusy) return;
      state = {
        busyCount: nextBusy, mascotVisible: nextMascot,
        callActive: nextCallActive, callBusy: nextCallBusy,
      };
      refresh();
    },
    destroy() {
      if (tray && !tray.isDestroyed?.()) {
        tray.destroy?.();
      }
      tray = undefined;
    },
  };
}

module.exports = { buildTrayMenuTemplate, createTrayHost };
