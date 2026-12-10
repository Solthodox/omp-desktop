'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { normalizeNotificationPayload, clampMascotPosition } = require('./mascot-state.cjs');

const LAYOUT_SIZES = Object.freeze({
  compact: { width: 116, height: 116 },
  hover: { width: 340, height: 116 },
  bubble: { width: 340, height: 300 },
});
const EDGE_MARGIN = 18;

function loadManifest() {
  const manifestPath = path.join(__dirname, 'assets', 'animation.json');
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function readSavedAnchor(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (raw && Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      return { x: raw.x, y: raw.y };
    }
  } catch { /* ignore missing/corrupt bounds */ }
  return null;
}

function writeSavedAnchor(filePath, anchor) {
  try {
    fs.writeFileSync(filePath, JSON.stringify({
      x: Math.round(anchor.x),
      y: Math.round(anchor.y),
    }));
  } catch { /* best-effort */ }
}

function createMascotHost({
  userDataDir,
  onOpenMain,
  onSendFollowUp,
  onVisibilityChanged,
  electron,
} = {}) {
  const { BrowserWindow, Menu, ipcMain, screen } = electron || require('electron');
  const manifest = loadManifest();
  const boundsPath = userDataDir ? path.join(userDataDir, 'mascot-anchor.json') : null;

  let win = null;
  let layoutMode = 'compact';
  let anchor = null; // { right, bottom } in screen DIP coordinates so Pip stays pinned during expand/collapse
  let dragOffset = null; // { dx, dy } from cursor to window top-left
  let saveTimer = null;
  let handlersRegistered = false;

  const state = {
    busyCount: 0,
    activeChat: { sessionId: '', chatTitle: 'OMP chat', workspaceName: '' },
    latestNotification: null,
    notificationVisible: false,
    unreadNotification: false,
    jumpSeq: 0,
  };

  function sizeForMode(mode) {
    return LAYOUT_SIZES[mode] || LAYOUT_SIZES.compact;
  }

  function keepOnTop() {
    if (!win || win.isDestroyed()) return;
    try {
      win.setAlwaysOnTop(true, 'screen-saver');
      win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true });
    } catch { /* ignore */ }
  }

  function snapshot() {
    return {
      status: state.busyCount > 0
        ? 'working'
        : state.notificationVisible && state.latestNotification
          ? (state.latestNotification.kind === 'error' ? 'error' : 'notifying')
          : 'idle',
      busyCount: state.busyCount,
      activeChat: { ...state.activeChat },
      latestNotification: state.latestNotification ? { ...state.latestNotification } : null,
      notificationVisible: state.notificationVisible,
      unreadNotification: state.unreadNotification,
      jumpSeq: state.jumpSeq,
      manifest,
    };
  }

  function pushState() {
    if (!win || win.isDestroyed()) return;
    try {
      win.webContents.send('omp-mascot:state', snapshot());
    } catch { /* window closing */ }
  }

  function isFromMascot(event) {
    return Boolean(win && !win.isDestroyed() && event?.sender === win.webContents);
  }

  function scheduleSaveAnchor() {
    if (!boundsPath || !anchor) return;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      if (anchor) writeSavedAnchor(boundsPath, anchor);
    }, 250);
  }

  function syncAnchorFromWindow() {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    anchor = { x: b.x, y: b.y };
  }

  function showPopupMenu() {
    if (!win || win.isDestroyed()) return;
    const menu = Menu.buildFromTemplate([
      {
        label: 'Open OMP',
        click: () => {
          state.unreadNotification = false;
          pushState();
          onOpenMain?.(state.latestNotification?.sessionId || state.activeChat?.sessionId || '');
        },
      },
      { type: 'separator' },
      {
        label: 'Close',
        click: () => close(),
      },
    ]);
    menu.popup({ window: win });
  }

  function applyLayoutMode(nextMode) {
    const mode = Object.prototype.hasOwnProperty.call(LAYOUT_SIZES, nextMode) ? nextMode : 'compact';
    if (mode === layoutMode) return;
    layoutMode = mode;
    if (!win || win.isDestroyed()) return;
    try {
      const { width, height } = sizeForMode(mode);
      win.setResizable(true);
      win.setSize(width, height, false);
      win.setResizable(false);
      keepOnTop();
    } catch { /* ignore */ }
  }

  function ensureHandlers() {
    if (handlersRegistered) return;
    handlersRegistered = true;

    ipcMain.handle('omp-mascot:get-state', event => {
      if (!isFromMascot(event)) return null;
      return snapshot();
    });

    ipcMain.handle('omp-mascot:follow-up', async (event, text) => {
      if (!isFromMascot(event)) return { status: 'unavailable' };
      const message = typeof text === 'string' ? text.trim() : '';
      if (!message) return { status: 'empty' };
      const targetSessionId = state.latestNotification?.sessionId || state.activeChat?.sessionId || '';
      if (typeof onSendFollowUp !== 'function') {
        return { status: 'unavailable', message: 'No active chat available.' };
      }
      try {
        const result = await onSendFollowUp(message, targetSessionId);
        if (result?.status === 'sent' || result?.status === 'ok') {
          state.notificationVisible = false;
          state.unreadNotification = false;
          pushState();
        }
        return result || { status: 'sent' };
      } catch (error) {
        return { status: 'error', message: error?.message || 'Could not send follow-up.' };
      }
    });

    ipcMain.handle('omp-mascot:open-main', (event, sessionId) => {
      if (!isFromMascot(event)) return { status: 'unavailable' };
      state.unreadNotification = false;
      pushState();
      onOpenMain?.(typeof sessionId === 'string' && sessionId ? sessionId : (state.latestNotification?.sessionId || ''));
      return { status: 'ok' };
    });

    ipcMain.handle('omp-mascot:dismiss', event => {
      if (!isFromMascot(event)) return { status: 'unavailable' };
      state.notificationVisible = false;
      state.unreadNotification = false;
      pushState();
      return { status: 'ok' };
    });

    ipcMain.handle('omp-mascot:context-menu', event => {
      if (!isFromMascot(event)) return { status: 'unavailable' };
      showPopupMenu();
      return { status: 'ok' };
    });

    ipcMain.handle('omp-mascot:close', event => {
      if (!isFromMascot(event)) return { status: 'unavailable' };
      close();
      return { status: 'closed' };
    });

    ipcMain.on('omp-mascot:layout-mode', (event, mode) => {
      if (!isFromMascot(event) || dragOffset) return;
      applyLayoutMode(mode);
    });

    ipcMain.on('omp-mascot:drag-start', event => {
      if (!isFromMascot(event)) return;
      try {
        const cursor = screen.getCursorScreenPoint();
        const [winX, winY] = win.getPosition();
        dragOffset = { dx: cursor.x - winX, dy: cursor.y - winY };
        keepOnTop();
      } catch {
        dragOffset = null;
      }
    });

    ipcMain.on('omp-mascot:drag-move', event => {
      if (!isFromMascot(event) || !dragOffset) return;
      try {
        const cursor = screen.getCursorScreenPoint();
        const { width, height } = sizeForMode(layoutMode);
        const display = screen.getDisplayNearestPoint(cursor);
        const pos = clampMascotPosition(
          cursor.x - dragOffset.dx,
          cursor.y - dragOffset.dy,
          width,
          height,
          display.workArea,
        );
        win.setPosition(pos.x, pos.y, false);
        anchor = { right: pos.x + width, bottom: pos.y + height };
      } catch { /* ignore */ }
    });

    ipcMain.on('omp-mascot:drag-end', event => {
      if (!isFromMascot(event)) return;
      if (dragOffset) {
        dragOffset = null;
        syncAnchorFromWindow();
        scheduleSaveAnchor();
        keepOnTop();
      }
    });
  }

  function computeInitialBounds(mode) {
    const { width, height } = sizeForMode(mode);
    const workArea = screen.getPrimaryDisplay().workArea;
    const saved = boundsPath ? readSavedAnchor(boundsPath) : null;
    const defaultX = workArea.x + workArea.width - LAYOUT_SIZES.bubble.width - EDGE_MARGIN;
    const defaultY = workArea.y + workArea.height - LAYOUT_SIZES.bubble.height - EDGE_MARGIN;
    const pos = clampMascotPosition(
      saved ? saved.x : defaultX,
      saved ? saved.y : defaultY,
      width,
      height,
      workArea,
    );
    anchor = { x: pos.x, y: pos.y };
    return { x: pos.x, y: pos.y, width, height };
  }

  function open() {
    ensureHandlers();
    if (win && !win.isDestroyed()) {
      win.showInactive?.();
      keepOnTop();
      pushState();
      return true;
    }
    layoutMode = state.notificationVisible && state.latestNotification ? 'bubble' : 'compact';
    const bounds = computeInitialBounds(layoutMode);
    dragOffset = null;
    win = new BrowserWindow({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      hasShadow: false,
      focusable: true,
      show: false,
      title: 'Pip — OMP Mascot',
      icon: path.join(__dirname, 'assets', 'pip.png'),
      webPreferences: {
        preload: path.join(__dirname, 'mascot-preload.cjs'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
      },
    });
    keepOnTop();
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    win.webContents.on('context-menu', event => {
      event.preventDefault();
      showPopupMenu();
    });
    win.webContents.session.setPermissionRequestHandler((_wc, _perm, answer) => answer(false));

    win.once('ready-to-show', () => {
      if (!win || win.isDestroyed()) return;
      win.showInactive?.();
      keepOnTop();
      pushState();
    });
    win.on('show', keepOnTop);
    win.on('focus', keepOnTop);
    win.on('blur', keepOnTop);
    win.on('moved', () => {
      syncAnchorFromWindow();
      scheduleSaveAnchor();
      keepOnTop();
    });

    win.on('closed', () => {
      win = null;
      dragOffset = null;
      onVisibilityChanged?.(false);
    });

    void win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
    onVisibilityChanged?.(true);
    return true;
  }

  function close() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    dragOffset = null;
    if (win && !win.isDestroyed()) {
      const target = win;
      win = null;
      target.close();
      onVisibilityChanged?.(false);
    }
  }

  function toggle() {
    if (win && !win.isDestroyed()) {
      close();
      return false;
    }
    open();
    return true;
  }

  function isOpen() {
    return Boolean(win && !win.isDestroyed());
  }

  function setActiveChat(activeInfo) {
    if (!activeInfo || typeof activeInfo !== 'object') return;
    const nextSessionId = typeof activeInfo.sessionId === 'string' ? activeInfo.sessionId : '';
    const nextTitle = typeof activeInfo.chatTitle === 'string' && activeInfo.chatTitle.trim()
      ? activeInfo.chatTitle.trim().slice(0, 80)
      : 'OMP chat';
    const nextWorkspace = typeof activeInfo.workspaceName === 'string'
      ? activeInfo.workspaceName.trim().slice(0, 60)
      : '';
    if (
      state.activeChat.sessionId === nextSessionId &&
      state.activeChat.chatTitle === nextTitle &&
      state.activeChat.workspaceName === nextWorkspace
    ) return;
    state.activeChat = {
      sessionId: nextSessionId,
      chatTitle: nextTitle,
      workspaceName: nextWorkspace,
    };
    pushState();
  }

  function setBusyCount(count, activeInfo) {
    state.busyCount = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (activeInfo && typeof activeInfo === 'object') {
      setActiveChat(activeInfo);
      return;
    }
    pushState();
  }

  function notifyReply(rawPayload) {
    const normalized = normalizeNotificationPayload(rawPayload);
    if (!normalized) return;
    state.latestNotification = normalized;
    state.activeChat = {
      sessionId: normalized.sessionId || state.activeChat.sessionId,
      chatTitle: normalized.chatTitle || state.activeChat.chatTitle,
      workspaceName: normalized.workspaceName || state.activeChat.workspaceName,
    };
    state.notificationVisible = true;
    state.unreadNotification = true;
    state.jumpSeq += 1;
    applyLayoutMode('bubble');
    keepOnTop();
    pushState();
  }

  function destroy() {
    close();
  }

  return {
    open,
    close,
    toggle,
    isOpen,
    setActiveChat,
    setBusyCount,
    notifyReply,
    destroy,
  };
}

module.exports = { createMascotHost, LAYOUT_SIZES };
