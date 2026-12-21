'use strict';

// Per-webContents permission dispatcher for a shared Electron session partition.
// Any webContents without an explicit handler defaults to deny-all.
const sessionRegistries = new WeakMap();

function registryFor(targetSession) {
  let handlers = sessionRegistries.get(targetSession);
  if (handlers) return handlers;
  handlers = new Map();
  sessionRegistries.set(targetSession, handlers);

  targetSession.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    const entry = webContents ? handlers.get(webContents) : null;
    if (entry && typeof entry.check === 'function') {
      try { return Boolean(entry.check(permission, requestingOrigin, details)); }
      catch { return false; }
    }
    return false;
  });

  targetSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const entry = webContents ? handlers.get(webContents) : null;
    if (entry && typeof entry.request === 'function') {
      try {
        entry.request(permission, callback, details);
        return;
      } catch {
        callback(false);
        return;
      }
    }
    callback(false);
  });

  return handlers;
}

function registerSessionPermissions(targetSession, webContents, handler = null) {
  const handlers = registryFor(targetSession);
  if (webContents && handler) {
    handlers.set(webContents, handler);
  }
  return () => {
    if (webContents) handlers.delete(webContents);
  };
}

module.exports = { registerSessionPermissions };
