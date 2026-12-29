const geminiConnection = (() => {
  const apiKey = process.env.OMP_DESKTOP_GEMINI_API_KEY;
  delete process.env.OMP_DESKTOP_GEMINI_API_KEY;
  if (!apiKey?.trim()) return null;
  return onEvent => {
    const { createGeminiLive } = require('./features/live-assistant/gemini-live.cjs');
    return createGeminiLive({ apiKey: apiKey.trim(), WebSocketImpl: WebSocket, onEvent });
  };
})();

const { inspectAutoresearch } = require('./features/autoresearch/host.cjs');
const { createLlamaManager } = require('./features/llama/llama-manager.cjs');
const os = require('node:os');
const path = require('node:path');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const net = require('node:net');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, WebContentsView, Menu, clipboard, ClipboardItem, dialog, nativeImage, net: electronNet, protocol, shell,
  screen, ipcMain, globalShortcut, powerMonitor, desktopCapturer, MessageChannelMain } = require('electron');
const { openGeneratedHtmlInBrowser, closeGeneratedHtmlBrowsers } =
  require('./features/files/open-generated-html-browser.cjs');
const { createInteractiveOwner } = require('./features/chat/interactive/interactive-owner.cjs');
const { createTerminalSurface } = require('./features/chat/interactive/terminal-surface.cjs');
const { createPtyTransport } = require('./features/chat/interactive/pty-transport.cjs');
const { createPluginsHost } = require('./features/plugins/plugins-host.cjs');
const { createSettingsHostAdapter, scopedSettingsRead } = require('./features/settings/settings-host.cjs');
const { createProvidersHost } = require('./features/providers/providers-host.cjs');
const { createSubscriptionUsageHost, readUsage, unavailable: usageUnavailable, changed: usageSelectionChanged } = require('./features/providers/subscription-usage.cjs');
const { profileArgs } = require('./features/workspace/workspace.cjs');
const { openSecretEditor } = require('./features/settings/secret-editor.cjs');
const { detect, probe } = require('./features/installation/discovery.cjs');
const { supportsDailyChat, supportsNativeDesktopFeatures } = require('./features/installation/version-compat.cjs');
const { inspectWorkspace } = require('./features/workspace/workspace.cjs');
const { inspectGit } = require('./features/git/git-panel.cjs');
const { RpcConnection } = require('./features/chat/rpc-connection.cjs');
const { MAX_LOGICAL } = require('./features/chat/rpc-frame.cjs');
const { externalUrl, siteFavicon, faviconBytes } = require('./features/chat/external-links.cjs');
const { inspectProjectFiles, resolveProjectEntryPath } = require('./features/files/project-files.cjs');
const { openGeneratedHtmlFromSelection } = require('./features/files/open-generated-html.cjs');
const { completeProjectFiles, FILE_ERROR } = require('./features/files/file-mentions.cjs');
const { VALID_SCOPES, parseMentionQuery, listGitMentions, buildMentionPalette } = require('./features/chat/composer-mentions.cjs');
const { SKILLS_UNAVAILABLE } = require('./features/chat/composer-commands.cjs');
const { createChatImagePreview } = require('./features/files/chat-image-preview.cjs');
const { validatePngImages } = require('./features/attachments/image-input.cjs');
const { SessionCatalog } = require('./features/sessions/session-catalog.cjs');
const { prepareResume } = require('./features/sessions/session-resume.cjs');
const { readChosenJournal, resolveScope: resolveMetadataScope, newSessionDirectory } =
  require('./features/sessions/catalog/omp-metadata.cjs');
const { PanelScope } = require('./features/workspace/panel-scope.cjs');
const { toSurfaceBounds } = require('./features/workspace/surface-bounds.cjs');
const { validateAskAnswers } = require('./features/tools/rpc-dialogs.cjs');
const { createWorkspaceShellHost, savedWorkspaceKey } = require('./features/workspace/shell-host.cjs');
const { createWriterWorkspaceIdentities, resolveWorkspaceIdentity } = require('./features/workspace/shell-identity.cjs');
const { createWorkspaceBrowserHost } = require('./features/browser/browser-host.cjs');
const { clearPersistentBrowserData } = require('./features/browser/browser-surface.cjs');
const { getBrowserPrefs, updateBrowserPrefs, setBrowserPersist, createBrowserTabStore, DEFAULTS: BROWSER_PREF_DEFAULTS } = require('./features/browser/browser-prefs.cjs');
const { createBrowserBridge } = require('./features/browser/browser-bridge.cjs');
const { getBrowserSkillStatus, setBrowserSkillEnabled } = require('./features/browser/browser-skill.cjs');
const { createComputerUseHost } = require('./features/computer-use/host.cjs');
const { readComputerUsePreferences, writeComputerUsePreferences } = require('./features/computer-use/preferences.cjs');
const { readScope: readAuditScope, readFindings: readAuditFindings, postLead: postAuditLead, normalizeRelPath: normalizeAuditRelPath } = require('./features/audit/audit-schema.cjs');
const { saveReconSnapshot, getReconStatus, getReconSection } = require('./features/audit/audit-recon.cjs');
const { startHunt, getHuntStatus, cancelHunt } = require('./features/audit/audit-hunt.cjs');
const { citeCheckFinding } = require('./features/audit/solidity-verify.cjs');
const auditUi = require('./features/audit/audit-ui-state.cjs');
const { detectWeb3Tools, runForgePoc } = require('./features/audit/web3-tools.cjs');
const { exportBountyReport } = require('./features/audit/bounty-report.cjs');
const { listOmpProfiles, getSecurityProfileStatus, setupSecurityProfile, removeSecurityPlugin, detectSolidityWorkspace } = require('./features/audit/audit-profile.cjs');
const { createAuditWarroomServer } = require('./features/audit/audit-server.cjs');
const { manageSessions } = require('./features/sessions/session-management.cjs');
const { restoreSessionArchive, listSessionArchives } = require('./features/sessions/session-restore.cjs');
const { setSessionPinned } = require('./features/sessions/session-pin.cjs');
const { stopRpcProcess } = require('./features/chat/rpc-process-stop.cjs');
const { createTrayHost } = require('./features/tray/tray-host.cjs');
const { createMascotHost } = require('./features/mascot/mascot-host.cjs');
const { createCallHost } = require('./features/live-assistant/call-host.cjs');
const { createInkHost } = require('./features/live-assistant/ink-host.cjs');
const { createCodexDictationBridge } = require('./features/settings/codex-dictation-bridge.cjs');
const { createCodexDotHost } = require('./features/codex-dot/dot-host.cjs');
const { createAssistantHost } = require('./features/ai-assistant/host.cjs');
const { createAssistantWorkspaces } = require('./features/ai-assistant/workspaces.cjs');
const { readLiveAssistantPreferencesSync } = require('./features/live-assistant/preferences.cjs');
const settingsManifest = require('./features/settings/settings-coverage.cjs').manifest
  .filter(row => row.surface !== 'terminal-only')
  .map(({ id, control, sensitive, surface }) => ({ id, control, sensitive, surface }));

const page = path.join(__dirname, 'features', 'workspace', 'renderer', 'index.html');
const pageUrl = pathToFileURL(page).href;
const appIconPath = path.join(__dirname, 'features', 'workspace', 'brand', '512x512.png');
const chatWindows = require('./features/workspace/chat-windows.cjs').createChatWindows();
let computerUseHost;
let inkHost;
let callHost;
let codexDictationBridge;
const { createInlineHost, registerInlineHandlers } = require('./features/live-assistant/inline-host.cjs');
let openingLiveCount = 0;
const inlineHost = createInlineHost({liveBusy: () => {
  const state = callHost?.summary();
  return openingLiveCount > 0 || Boolean(state?.open || state?.voiceActive || state?.dictationActive);
}});
const callBindings = new Map();
let foregroundWindow;
let workspaceShells;
let workspaceBrowsers;
let codexDotHost;
let assistantHost;
let assistantWorkspaces;
let browserBridge;
let browserTabStore;
let browserPrefs = { ...BROWSER_PREF_DEFAULTS };
let llamaManager;

function explicitOzonePlatform() {
  for (let index = 2; index < process.argv.length; index += 1) {
    const arg = process.argv[index];
    if (arg === '--ozone-platform') return typeof process.argv[index + 1] === 'string' ? process.argv[index + 1] : '';
    if (arg.startsWith('--ozone-platform=')) return arg.slice('--ozone-platform='.length);
  }
  return null;
}
function hasExplicitOzonePlatform() {
  return explicitOzonePlatform() !== null;
}
function launchUserDataPath() {
  const index = process.argv.indexOf('--user-data-dir');
  if (index >= 0 && typeof process.argv[index + 1] === 'string' && path.isAbsolute(process.argv[index + 1])) {
    return process.argv[index + 1];
  }
  const inline = process.argv.find(arg => arg.startsWith('--user-data-dir='));
  if (inline && path.isAbsolute(inline.slice('--user-data-dir='.length))) return inline.slice('--user-data-dir='.length);
  try { return app.getPath('userData'); } catch { /* before ready fallback */ }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'omp-desktop');
}
function launchClassArg() {
  const index = process.argv.indexOf('--class');
  if (index >= 0 && typeof process.argv[index + 1] === 'string' && !process.argv[index + 1].startsWith('-')) {
    return process.argv[index + 1].trim();
  }
  const inline = process.argv.find(arg => arg.startsWith('--class='));
  return inline ? inline.slice('--class='.length).trim() : '';
}
function configureLaunchSwitches() {
  if (process.platform !== 'linux') return;
  const cls = launchClassArg();
  app.setDesktopName?.(cls ? (cls.endsWith('.desktop') ? cls : `${cls}.desktop`) : 'omp-desktop.desktop');
  if ((process.env.ACCESSIBILITY_ENABLED === '1' || process.env.OMP_DESKTOP_FORCE_A11Y === '1') &&
      !process.argv.includes('--force-renderer-accessibility') &&
      !app.commandLine.hasSwitch?.('force-renderer-accessibility')) {
    app.commandLine.appendSwitch('force-renderer-accessibility');
  }
  const wayland = Boolean(process.env.WAYLAND_DISPLAY) || String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland';
  if (wayland) {
    const existing = String(app.commandLine.getSwitchValue?.('enable-features') || '').split(',').filter(Boolean);
    if (!existing.includes('GlobalShortcutsPortal')) {
      app.commandLine.appendSwitch('enable-features', [...existing, 'GlobalShortcutsPortal'].join(','));
    }
  }
  try {
    const prefs = readLiveAssistantPreferencesSync(launchUserDataPath());
    if (prefs.useXwayland === true && process.env.DISPLAY && !hasExplicitOzonePlatform()) {
      app.commandLine.appendSwitch('ozone-platform', 'x11');
    }
  } catch { /* missing or invalid preferences keep default launch */ }
}
configureLaunchSwitches();

function getLlamaManager() {
  if (!llamaManager) llamaManager = createLlamaManager({ env: process.env, home: os.homedir() });
  return llamaManager;
}
let management;
let trayHost;
let mascotHost;
let explicitQuit = false;
const busyChatViews = new Set();
const allWorkspaceViews = new Set();
const { scopeKey: profileScopeKeyOf, createAssistantScopeBootstrap, assistantBootstrapScope } = require('./features/workspace/profile-reveal.cjs');
const { projectActiveTargets } = require('./features/sessions/active-sessions.cjs');
const viewChatMeta = new WeakMap();
const activeStatsChildren = new Set();
let lastReplyView = null;

function stopAllStatsServers() {
  for (const child of activeStatsChildren) {
    try {
      if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
    } catch { /* ignore */ }
  }
  activeStatsChildren.clear();
}

if (process.env.OMP_DESKTOP_UI_TEST !== '1' && process.env.OMP_DESKTOP_NO_TRAY !== '1') {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', () => showMainWindow());
  }
}

function broadcastMascotVisibility() {
  const payload = { open: Boolean(mascotHost?.isOpen()) };
  trayHost?.update({ busyCount: busyChatViews.size, mascotVisible: payload.open });
  for (const v of allWorkspaceViews) {
    if (!v.webContents.isDestroyed()) {
      try { v.webContents.send('omp:mascot-state', payload); } catch { /* ignore */ }
    }
  }
}

function broadcastLiveAssistantState(state) {
  trayHost?.update({
    callActive: Boolean(state?.open),
    callBusy: Boolean(state?.busy || state?.voiceActive || state?.dictationActive),
  });
  for (const v of allWorkspaceViews) {
    if (!v.webContents.isDestroyed()) {
      try { v.webContents.send('omp:live-assistant-state', state); } catch { /* ignore */ }
    }
  }
}

function showMainWindow() {
  if (foregroundWindow && !foregroundWindow.isDestroyed()) {
    if (foregroundWindow.isMinimized()) foregroundWindow.restore();
    foregroundWindow.show();
    foregroundWindow.focus();
    const { width, height } = foregroundWindow.contentView.getBounds();
    chatWindows.resize({ x: 0, y: 0, width, height });
    if (chatWindows.active && !chatWindows.active.webContents.isDestroyed()) {
      chatWindows.active.setVisible(true);
      chatWindows.active.webContents.focus();
    }
    return;
  }
  createWorkspace();
}

function exitApp() {
  explicitQuit = true;
  mascotHost?.destroy();
  trayHost?.destroy();
  app.quit();
}

function ensureBackgroundHosts() {
  if (!mascotHost) {
    mascotHost = createMascotHost({
      userDataDir: app.getPath('userData'),
      onOpenMain: () => showMainWindow(),
      onSendFollowUp: async message => {
        const target = (chatWindows.active && !chatWindows.active.webContents.isDestroyed())
          ? chatWindows.active
          : (lastReplyView && !lastReplyView.webContents.isDestroyed() && allWorkspaceViews.has(lastReplyView))
            ? lastReplyView
            : null;
        if (!target || target.webContents.isDestroyed()) {
          return { status: 'unavailable', message: 'Open OMP to start a chat first.' };
        }
        target.webContents.send('omp:mascot-follow-up', message);
        return { status: 'sent' };
      },
      onVisibilityChanged: () => broadcastMascotVisibility(),
    });
  }
  if (!trayHost) {
    trayHost = createTrayHost({
      iconPath: appIconPath,
      onOpen: () => showMainWindow(),
      onToggleMascot: () => {
        mascotHost?.toggle();
        broadcastMascotVisibility();
      },
      onOpenLiveAssistant: () => {
        if (callHost?.summary?.().open) {
          callHost.show?.();
          return;
        }
        const target = (chatWindows.active && !chatWindows.active.webContents.isDestroyed())
          ? chatWindows.active
          : [...allWorkspaceViews].find(v => !v.webContents.isDestroyed());
        if (target) {
          try { target.webContents.send('omp:live-assistant-toggle'); } catch { /* ignore */ }
        }
      },
      onStopLiveAssistant: () => { void callHost?.stop?.(); },
      onEndLiveAssistant: () => { void callHost?.end?.(); },
      onExit: () => exitApp(),
    });
  }
}

// Each retained workspace keeps its own catalog, generation, OMP child and
// IPC handlers. Changing the foreground view does not transfer a lease.
let providerInventoryRevision = 0; // Cross-window invalidation, never credential data.
function createWorkspace(initialTarget) {
  let navigation = initialTarget;
  let requestedJournal = initialTarget?.id ? initialTarget : null;
  let mainWindow;
  let view, contents;
  let selectedExecutable;
  let selectedVersion;
  let catalog;
  let panels;
  let previewChatImage;
  let connection;
  let activeComputerUseWriter = null;
  const modelRetries = require('./features/models/model-retry.cjs').modelRetries();
  let generation = 0;
  let highlightedHandle;
  let project, proposedFolder, bootPending;
  let initialDetection = null;
  let faviconCache = new Map();
  let faviconInFlight = new Map();
  const capacityCache = new Map();
  const boundWorkspaceKeys = new Set();
  let releasingProfile, lastProfile = initialTarget?.profile;
  let assistantScopeBootstrap = initialTarget?.assistantScopeBootstrap;
  let assistantBootstrapTimer, assistantBootstrapUsed = false;
  function clearAssistantScopeBootstrap() {
    assistantScopeBootstrap = undefined;
    clearTimeout(assistantBootstrapTimer);
    assistantBootstrapTimer = undefined;
  }
  function profileKey() {
    const p = connection?.effectiveProfile ?? catalog.currentScope()?.scope?.profile ?? lastProfile;
    return p?.mode === 'named' ? p.name : p?.mode === 'default' ? 'default' :
      (process.env.OMP_PROFILE ?? process.env.PI_PROFILE ?? 'default').trim() || 'default';
  }
  let statsServer = null;
  let auditWarroomServer = null;
  let assistantAudit = null;
  let auditLaunch = 0;
  let assistantNativeTurn = null;
  let assistantBrowserGrantEpoch;
  let assistantDocReady = false;
  let assistantOnly = Boolean(initialTarget?.assistantBootstrap);
  const assistantPrepareQueue = [];
  const pendingPrepareTickets = new Map();
  function consumeAssistantTicket(ticket, action) {
    const entry = pendingPrepareTickets.get(ticket);
    if (ticket === undefined) return !assistantOnly;
    if (!entry || entry.used || entry.action !== action || !entry.current()) return false;
    entry.used = true;
    return true;
  }
  const deferredModalWaiters = new Set();
  const staticRuns = auditUi.createStaticRunGroup();

  function broadcastAuditServerState() {
    const st = auditWarroomServer?.getState() || { running: false };
    const payload = st.running ? { running: true, url: st.url, port: st.port, cwd: st.cwd } : { running: false };
    if (!contents.isDestroyed()) contents.send('omp:audit-server-state', payload);
  }
  async function stopAuditWarroomServer() {
    if (!auditWarroomServer) return;
    const srv = auditWarroomServer;
    auditWarroomServer = null;
    try { await srv.stop(); } catch {}
    broadcastAuditServerState();
  }
  function hideAssistantAudit() {
    const guest = assistantAudit?.guestView;
    if (guest && !guest.webContents.isDestroyed()) guest.setVisible(false);
  }
  async function stopAssistantAudit() {
    ++auditLaunch;
    if (!assistantAudit) return;
    const current = assistantAudit;
    assistantAudit = null;
    try {
      if (current.guestView && !current.guestView.webContents.isDestroyed()) {
        if (!mainWindow.isDestroyed()) mainWindow.contentView.removeChildView(current.guestView);
        current.guestView.webContents.close();
      }
    } catch { /* ignore */ }
    try { await current.server?.stop?.(); } catch { /* ignore */ }
    broadcastAuditServerState();
  }
  function releaseDeferredModals() {
    for (const wake of deferredModalWaiters) {
      try { wake(); } catch { /* ignore */ }
    }
  }
  function waitForHumanReveal(signal) {
    const isVisibleAndActive = () => Boolean(
      chatWindows.active === view &&
      !codexDotHost?.isActive?.() &&
      mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized(),
    );
    // Even an active workspace can be behind the Assistant or hold a human draft.
    // Only an explicit chat activation/reveal may present its pending request.
    if (signal?.aborted) return Promise.reject(new Error('The request is no longer available.'));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        deferredModalWaiters.delete(wake);
        signal?.removeEventListener('abort', onAbort);
      };
      const wake = () => {
        if (!isVisibleAndActive()) return;
        cleanup();
        resolve();
      };
      const onAbort = () => {
        cleanup();
        reject(new Error('The request is no longer available.'));
      };
      deferredModalWaiters.add(wake);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
  function isAssistantBrowserTurn(writer, owner) {
    return Boolean(writer && (assistantWorkspaces?.isAssistantTurnActive?.(view, writer, owner) ||
      (writer.surface!=='interactive' && assistantNativeTurn?.writer === writer && writer.activeTurn === assistantNativeTurn.native)));
  }
  function assistantBrowserBinding(getWriter, owner, readOnly) {
    const assistant = () => isAssistantBrowserTurn(getWriter(), owner);
    return {
      readOnly,
      assistant,
      assistantCurrent: () => generation === owner && getWriter() === connection &&
        assistantHost?.isGranted?.() && assistantBrowserGrantEpoch === assistantHost.getEpoch?.() && assistant(),
    };
  }
  function currentScopeInfo() {
    const key = profileScopeKey();
    if (!key) return null;
    const native = connection ? writerScopes.get(connection) : catalog?.currentScope()?.scope;
    const p = native?.profile;
    const profileLabel = p?.mode === 'named' ? p.name : 'Default';
    return {
      scopeKey: key,
      executable: selectedExecutable,
      version: selectedVersion,
      profile: p || { mode: 'inherited' },
      profileLabel,
      project,
    };
  }
  function syncAssistantScope() {
    if (!assistantHost || chatWindows.active !== view) return;
    let scope = currentScopeInfo();
    if (assistantScopeBootstrap) {
      const seed = assistantBootstrapScope(assistantScopeBootstrap, {
        epoch: assistantHost.getEpoch(), granted: assistantHost.isGranted(),
        allowed: !releasingProfile && !switching, executable: selectedExecutable, version: selectedVersion,
      });
      if (!seed || (scope && (scope.scopeKey !== seed.scopeKey || connection))) clearAssistantScopeBootstrap();
      else {
        // This only bridges a profile-wide session grant while the trusted
        // destination starts. Its own profileScopeKey() still fails closed
        // until its actual catalog/writer scope has been independently verified.
        if (!scope) {
          scope = seed;
          assistantBootstrapUsed = true;
        }
        if (!assistantBootstrapTimer) {
          assistantBootstrapTimer = setTimeout(() => {
            clearAssistantScopeBootstrap();
            syncAssistantScope(); // unresolved/unknown scope now revokes as normal
          }, Math.max(0, assistantScopeBootstrap.expiresAt - performance.now()));
          assistantBootstrapTimer.unref?.();
        }
      }
    }
    assistantHost.setScope(scope);
    void codexDotHost?.setStartupScope(scope?.scopeKey || '');
  }

  function broadcastStatsState() {
    const running = Boolean(statsServer && statsServer.child && !statsServer.child.killed && statsServer.child.exitCode === null);
    const payload = running ? { running: true, url: statsServer.url, port: statsServer.port } : { running: false };
    if (!contents.isDestroyed()) contents.send('omp:stats-server-state', payload);
  }
  function stopStatsServer() {
    if (!statsServer) return;
    const child = statsServer.child;
    statsServer = null;
    broadcastStatsState();
    if (!child) return;
    // Stats has no stdin/EOF protocol. Terminate its owned group and await
    // the same bounded cleanup used by RPC. No process-name matching.
    if (process.platform === 'win32' || !child.pid) { try { child.kill(); } catch {} }
    else { try { process.kill(-child.pid,'SIGTERM'); } catch {} }
    const closing = stopRpcProcess(child,{group:process.platform !== 'win32'})
      .finally(() => activeStatsChildren.delete(child));
    chatWindows.drain(closing);
    return closing;
  }
  function findFreeLoopbackPort() {
    return new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const { port } = srv.address();
        srv.close(() => resolve(port));
      });
    });
  }
  function waitForHttpReady(url, timeoutMs = 6000) {
    const start = Date.now();
    return new Promise(resolve => {
      const attempt = () => {
        const req = http.get(url, res => {
          res.resume();
          resolve(true);
        });
        req.on('error', () => {
          if (Date.now() - start >= timeoutMs) resolve(false);
          else setTimeout(attempt, 150);
        });
        req.setTimeout(800, () => { req.destroy(); });
      };
      attempt();
    });
  }
  let settingsAdapters = new Map();
  let providersHost, subscriptionUsage;
  let terminalSurface, switching = false, setupProcess;
  let workspaceRequest = 0, previousWorkspace, nativeOverlays = 0, compatibilityShown = false;
  let revealDotBrowserOnBind = false;
  const provisionalWorkspaces = new Set();
  const interactiveBrowserSessions = new WeakMap();
  const writerWorkspaces = createWriterWorkspaceIdentities(() => ({
    migrate(before, after) {
      if (boundWorkspaceKeys.delete(before)) boundWorkspaceKeys.add(after);
      workspaceShells?.migrate(before, after);
      const movedBrowser = workspaceBrowsers?.migrate(before, after);
      if (movedBrowser?.instance) assistantWorkspaces?.onBrowserMigrated?.(view, before, after, movedBrowser.instance);
      void browserTabStore?.migrate(before, after);
    },
  }));
  const pendingAsks = new Map();
  const writerScopes = new WeakMap();
  function profileScopeKey() {
    if (!selectedExecutable || releasingProfile || switching) return '';
    const native = connection ? writerScopes.get(connection) : catalog?.currentScope()?.scope;
    return profileScopeKeyOf(selectedExecutable, native);
  }
  async function resolveWriterScope(writer, sessionDir) {
    const target = writer.target, profile = writer.effectiveProfile;
    if (!target?.cwd || !profile || connection !== writer) return;
    try {
      const native = await resolveMetadataScope({ cwd: target.cwd, profile, version: selectedVersion, env: process.env, sessionDir });
      if (connection === writer && target.id === writer.target?.id && native.profile.mode === profile.mode &&
          native.profile.name === profile.name) {
        writerScopes.set(writer, native);
        syncAssistantScope();
      }
    } catch { /* Unavailable native scope stays unset. */ }
  }

  function launchFolder() {
    const cwd = process.cwd();
    const install = path.dirname(process.execPath);
    const resolved = cwd === path.parse(cwd).root || (app.isPackaged && (cwd === install || cwd.startsWith(install + path.sep))) ?
      app.getPath('home') : cwd;
    try { return fsSync.realpathSync(resolved); } catch { return resolved; }
  }

  function detectionResult(result) {
    const autoConnect = bootPending && result.status === 'ready';
    if (autoConnect) bootPending = false;
    return { ...result, project, autoConnect };
  }

  function panelRequest(request = {}) {
    if (!request || typeof request !== 'object' || 'cwd' in request) return null;
    return 'handle' in request ? request : { cwd: project };
  }

  function revokeWorkspace() {
    ++workspaceRequest;
    if (contents) {
      workspaceShells?.invalidate(contents);
      workspaceBrowsers?.invalidate(contents);
    }
  }

  function writerPanels(writer, result) {
    const handle = panels.writer(writer, result, selectedVersion);
    const previous = writerWorkspaces.get(writer);
    writerWorkspaces.acknowledge(writer, selectedExecutable, result);
    syncAssistantScope();
    if (handle && previous && !previous.row.identity && writerWorkspaces.get(writer)?.row.identity)
      provisionalWorkspaces.delete(previous.key);
    return handle;
  }

  function workspaceEvent(type) {
    if (contents && !contents.isDestroyed() && contents.mainFrame.url === pageUrl)
      contents.send('omp:workspace-terminal', { type });
  }

  async function workspaceOverlay(action) {
    ++nativeOverlays;
    workspaceShells?.suspend(contents);
    workspaceBrowsers?.suspend(contents);
    codexDotHost?.suspend();
    try { return await action(); }
    finally {
      if (!--nativeOverlays && contents && !contents.isDestroyed()) {
        workspaceShells?.relayout(contents);
        workspaceBrowsers?.relayout(contents);
        codexDotHost?.relayout();
      }
    }
  }
  const workspaceMessageBox = options => workspaceOverlay(() => dialog.showMessageBox(mainWindow, options));
  const workspaceOpenDialog = options => workspaceOverlay(() => dialog.showOpenDialog(mainWindow, options));

  async function bindWorkspace(event, scope) {
    trusted(event);
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
        Object.keys(scope).some(key => key !== 'handle') ||
        (scope.handle != null && !isHandle(scope.handle)) || chatWindows.active !== view) return { status: 'unavailable' };
    revokeWorkspace();
    const serial = workspaceRequest, revision = panels.revision, owner = generation, writer = connection;
    const executable = selectedExecutable, version = selectedVersion, catalogScope = catalog.currentScope();
    const target = writer?.target;
    const current = () => serial === workspaceRequest && panels.revision === revision && generation === owner &&
      selectedExecutable === executable && writer === connection && target === writer?.target &&
      chatWindows.active === view && !contents.isDestroyed() && event.senderFrame === contents.mainFrame &&
      contents.mainFrame.url === pageUrl;
    const resolve = () => resolveWorkspaceIdentity({ panels, request: panelRequest(scope), writer, project,
      acknowledged: writerWorkspaces.get(writer), catalogScope, executable, version, current });
    let resolved = switching || setupProcess ? undefined : await resolve();
    if (!current()) return { status: 'unavailable' };
    if (resolved) {
      boundWorkspaceKeys.add(resolved.key);
      previousWorkspace = { key: resolved.key, handle: scope.handle, writer, owner };
      if (resolved.provisional) provisionalWorkspaces.add(resolved.key);
    } else if (previousWorkspace && !switching && !setupProcess &&
        (previousWorkspace.handle && panels.kind === 'catalog' && panels.handle === previousWorkspace.handle &&
          (scope.handle === previousWorkspace.handle || scope.handle === undefined) ||
          writer && writer === previousWorkspace.writer && writerWorkspaces.get(writer)?.key === previousWorkspace.key &&
          !writer.proposed && !scope.handle ||
          !writer && previousWorkspace.writer && previousWorkspace.owner === owner && panels.kind === 'unavailable' &&
          scope.handle === undefined)) {
      // The old instance is still closable, but no output, spawn or input can
      // cross a failed identity check. Never take this branch for a new chat.
      resolved = { key: previousWorkspace.key, closeOnly: true };
    }
    const canShow = () => !nativeOverlays && !compatibilityShown && !setupProcess && !switching;
    const savedTab = resolved?.key && !resolved.closeOnly && browserTabStore ? await browserTabStore.get(resolved.key) : undefined;
    if (!current()) return { status: 'unavailable' };
    const initialTabs = savedTab?.open
      ? (savedTab.active
          ? { tabs: [{ kind: 'browser' }], active: 'browser' }
          : { tabs: [{ kind: 'new' }, { kind: 'browser' }], active: 'new' })
      : undefined;
    const bound = workspaceShells.bind(contents, resolved, current, async () => (await resolve())?.key, canShow, initialTabs);
    if (bound.status === 'ready' && resolved?.key && !resolved.closeOnly && workspaceBrowsers) {
      const browserBound = workspaceBrowsers.bind(contents, resolved.key, bound.lease, current, canShow, savedTab?.open ? savedTab.url : '');
      if (browserBound.status === 'ready' && browserBound.browserState) bound.browserState = browserBound.browserState;
      // Reconcile a live page on its verified chat even after Dot hands off to
      // the native agent. Never override an intentional tab selection. Commit
      // the initial Browser tab to the same host lease so later binds agree.
      const activated = revealDotBrowserOnBind;
      revealDotBrowserOnBind = false;
      const live = bound.browserState;
      const hasPage = live?.instance && (live.url || live.loading);
      if (hasPage && !bound.tabs.some(tab => tab.kind === 'browser') && bound.tabs.length < 32) {
        const placeholder = bound.tabs.length === 1 && bound.tabs[0].kind === 'new';
        const tabs = placeholder ? [{ kind: 'browser' }] : [...bound.tabs, { kind: 'browser' }];
        const active = placeholder ? 'browser' : bound.active;
        if (workspaceShells.save(contents, bound.lease, tabs, active)) {
          bound.tabs = tabs;
          bound.active = active;
          void browserTabStore?.set(resolved.key, {
            open: true, active: active === 'browser', url: live.url || savedTab?.url || '',
          });
          if (placeholder) bound.restoredBrowser = true;
        }
      }
      if ((savedTab?.open || (activated && hasPage)) && bound.active === 'browser') bound.restoredBrowser = true;
    }
    return bound;
  }

  function nextGeneration() {
    if (connection) inlineHost.invalidate(connection);
    revokeWorkspace();
    providersHost?.reset('This selection changed.', { preserveRoster: true });
    subscriptionUsage?.reset();
    settingsAdapters.clear();
    if (management?.sender === contents) management.abort();
    proposedFolder = undefined;
    return ++generation;
  }

  function invalidateScope() {
    initialDetection = null;
    modelRetries.clear();
    nextGeneration();
    highlightedHandle = undefined;
    catalog.clear();
    panels.project();
  }

  const stale = () => ({ status: 'unavailable', message: 'This selection changed. Refresh sessions and retry.' });
  const isHandle = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

  async function withOwner(event, owner, action) {
    trusted(event);
    const writer = connection;
    if (!writer || switching || owner !== generation) return stale();
    try {
      const result = await action(writer);
      if (connection === writer && owner === generation) return result;
      return ['admitted', 'accepted', 'completed', 'saved', 'resolved'].includes(result?.status) ?
        { status: 'uncertain', message: 'OMP may have accepted the action. Check its current state before retrying.' } : stale();
    } catch {
      return { status: 'unavailable', message: 'OMP could not verify this action. Refresh and retry.' };
    }
  }
  async function withChatWriter(event, owner, operation) {
    trusted(event);
    const writer = connection;
    if (!writer || switching || owner !== generation || typeof writer.getChatOptions !== 'function') return stale();
    try {
      const result = await operation(writer);
      if (result?.status === 'uncertain') return result;
      if (result?.status === 'branched' && (owner !== generation || connection !== writer))
        return { status: 'uncertain', message: 'OMP may have created a new chat, but the writer changed. Refresh sessions before sending.' };
      if (owner !== generation) return stale();
      if (connection === writer) return result;
      return result?.status === 'admitted' ?
        { status: 'uncertain', message: 'The OMP connection closed after acknowledging the input. Check the chat before retrying.' } : stale();
    } catch (error) {
      if (owner !== generation) return stale();
      if (error.uncertain) return { status: 'uncertain', message: error.message };
      return connection === writer ? { status: 'error', message: error.message } : stale();
    }
  }
  function writerDraftKey(writer, result) {
    if (result.continuation || writer.target?.id !== result.sessionId) return undefined;
    return catalog.draftKeyFor(writer.effectiveProfile, writer.target);
  }

  async function showOwnedForm(writer, owner, current, request) {
    if (!current() || writer !== connection || request.signal?.aborted) return { cancelled: true };
    const id = request.id || randomUUID();
    const forms = require('./features/tools/form-window.cjs');
    const isAssistantOwned = Boolean(assistantWorkspaces?.isAssistantTurnActive?.(view, writer, owner));
    if (isAssistantOwned) {
      assistantWorkspaces.onWriterHumanDecision(view, writer, owner, { kind: 'form', signal: request.signal });
    }
    try {
      if (isAssistantOwned) {
        await waitForHumanReveal(request.signal);
        if (!current() || writer !== connection || request.signal?.aborted) return { cancelled: true };
      }
      return await workspaceOverlay(() => forms.showForm(mainWindow, contents, request, current, id, active => {
        if (current() && (active || !request.id)) contents.send('omp:form-state', { generation: owner, id, active });
      }, () => chatWindows.active === view));
    } finally {
      if (isAssistantOwned) assistantWorkspaces?.onWriterHumanDecisionResolved?.(view, writer, owner);
    }
  }

  async function browserSkillEnabled(selection) {
    if (selection.mode !== 'tools' || !browserBridge) return false;
    try {
      const meta = await resolveMetadataScope({
        cwd: selection.cwd || project,
        profile: selection.profile || catalog.currentScope()?.request.profile,
        env: process.env,
        version: selectedVersion,
      });
      return (await getBrowserSkillStatus(meta?.agentConfig?.root)).enabled;
    } catch { return false; }
  }

  async function startWriter(event, owner, selection, options) {
    if (owner !== generation || connection || switching || setupProcess) return stale();
    if (management) return { status: 'unavailable', message: 'Wait for the saved chat operation to finish.' };
    trusted(event);
    let browserSession;
    let activeCandidate;
    let computerUseWriter = null;
    let modelRecovery;
    if (options.recovery) {
      try { modelRecovery = modelRetries.consume(selection, options.resume, options.recovery); }
      catch (error) { return { status: 'error', message: error.message }; }
    } else modelRetries.clear();
    if (await browserSkillEnabled(selection)) {
      try {
        browserSession = await browserBridge?.issueSession(
          () => {
            if (isAssistantBrowserTurn(activeCandidate, owner)) return writerWorkspaces.get(activeCandidate)?.key;
            return writerWorkspaces.get(activeCandidate)?.key || previousWorkspace?.key;
          },
          assistantBrowserBinding(() => activeCandidate, owner),
        );
      } catch { /* Browser availability must not block chat. */ }
    }
    if (owner !== generation || connection || switching || setupProcess ||
        options.assistantSignal?.aborted ||
        (options.assistantCurrent && !options.assistantCurrent())) {
      browserSession?.revoke();
      return stale();
    }
    const isAssistantBootstrap = assistantOnly;
    const computerUseEligible = !isAssistantBootstrap && process.platform === 'linux' && computerUseHost.enabled &&
      selection.mode === 'tools' && supportsNativeDesktopFeatures(selectedVersion);
    const isComputerUseLive = sessionId => {
      if (owner !== generation || !activeCandidate || connection !== activeCandidate) return false;
      if (assistantWorkspaces?.isAssistantTurnActive?.(view, activeCandidate, owner)) return false;
      if (activeCandidate.stopping || activeCandidate.closed) return false;
      if (!contents || contents.isDestroyed() || contents.mainFrame.url !== pageUrl) return false;
      if (chatWindows.active !== view) return false;
      if (!activeCandidate.activeTurn || activeCandidate.activeTurn.aborting) return false;
      if (sessionId && activeCandidate.target?.id && activeCandidate.target.id !== sessionId) return false;
      const mainVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
      if (mainVisible) return true;
      const minimized = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMinimized());
      if (!minimized || !callHost?.visibleFor(activeCandidate)) return false;
      const binding = callBindings.get(activeCandidate);
      const turn = activeCandidate.activeTurn;
      if (!binding || binding.writer !== activeCandidate || binding.generation !== owner || binding.view !== view ||
          binding.sessionId !== activeCandidate.target?.id) return false;
      return Boolean(turn && !turn.aborting && (turn.callId || turn.liveEpoch));
    };
    if (computerUseEligible) {
      computerUseWriter = computerUseHost.openWriter({
        isCurrent: isComputerUseLive,
        isLiveAuthorized: sessionId => {
          const binding = activeCandidate ? callBindings.get(activeCandidate) : null;
          return Boolean(binding && activeCandidate && callHost?.visibleFor(activeCandidate) &&
            binding.writer === activeCandidate && binding.generation === owner && binding.view === view &&
            binding.sessionId === sessionId && !activeCandidate.stopping && !activeCandidate.closed);
        },
        isCallTurnActive: sessionId => {
          const binding = activeCandidate ? callBindings.get(activeCandidate) : null;
          const turn = activeCandidate?.activeTurn;
          return Boolean(binding && activeCandidate && callHost?.visibleFor(activeCandidate) &&
            binding.writer === activeCandidate && binding.sessionId === sessionId &&
            turn && !turn.aborting && !turn.quiescent && (turn.callId || turn.liveEpoch));
        },
        ensureLiveReady: async () => {
          if (!activeCandidate || !callHost?.visibleFor(activeCandidate)) return false;
          const summary = callHost.summary?.();
          return Boolean(summary && summary.open && !summary.ending && !summary.uncertain);
        },
        publishActivity: event => {
          if (activeCandidate) callHost?.computer(activeCandidate, event);
        },
        onTiming: stage => callHost?.markTiming(activeCandidate, stage),
        confirm: async (request, { sessionId } = {}) => {
          if (!isComputerUseLive(sessionId)) return false;
          try { inkHost?.clear?.(); } catch { /* clear ink before native approval */ }
          const options = {
            type: 'question',
            title: typeof request?.title === 'string' ? request.title : 'Allow Linux computer use?',
            message: typeof request?.message === 'string' ? request.message : '',
            buttons: Array.isArray(request?.buttons) && request.buttons.length === 2 ? request.buttons : ['Cancel', 'Allow'],
            defaultId: 0, cancelId: 0, noLink: true,
          };
          const callParent = (mainWindow && (!mainWindow.isVisible() || mainWindow.isMinimized())) ?
            callHost?.dialogParent?.() : null;
          let response = 0;
          if (callParent) {
            try { response = (await dialog.showMessageBox(callParent, options))?.response ?? 0; } catch { response = 0; }
          } else {
            try { response = (await workspaceMessageBox(options))?.response ?? 0; } catch { response = 0; }
          }
          if (!isComputerUseLive(sessionId)) return false;
          return response === 1;
        },
        publish: state => {
          if (!contents || contents.isDestroyed() || contents.mainFrame.url !== pageUrl) return;
          contents.send('omp:computer-use-state', state);
          if (activeCandidate) {
            callHost?.computer(activeCandidate, {
              ...state,
              enabled: computerUseHost?.enabled,
              instrumented: computerUseWriter?.instrumented === true,
            });
          }
        },
      });
    }
    if (activeComputerUseWriter && activeComputerUseWriter !== computerUseWriter) {
      const previous = activeComputerUseWriter;
      activeComputerUseWriter = null;
      if (activeCandidate) {
        callBindings.delete(activeCandidate);
        void callHost?.invalidate(activeCandidate);
      }
      void previous.close();
    }
    const writerEnv = {
      ...(options.env || process.env),
      OMP_DESKTOP_COMPUTER_USE: 'managed',
      ...(browserSession && { OMP_DESKTOP_BROWSER_URL: browserSession.url, OMP_DESKTOP_BROWSER_TOKEN: browserSession.token }),
      ...(codexDictationBridge?.supported && {
        OMP_DESKTOP_CODEX_DICTATION_URL: codexDictationBridge.baseUrl,
        OMP_DESKTOP_CODEX_DICTATION_TOKEN: codexDictationBridge.token,
      }),
    };
    const candidate = activeCandidate = new RpcConnection(selectedExecutable, selection, {
      ...options, modelRecovery,
      env: writerEnv,
      observerExtension: unpacked('live-assistant', 'screen-observer.mjs'),
      codexDictationExtension: unpacked('settings', 'codex-dictation-extension.mjs'),
      ...(browserSession && {
        browserExtension: unpacked('browser', 'browser-extension.mjs'),
      }),
      ...(computerUseWriter && {
        computerUse: { extension: unpacked('computer-use/plugin', 'desktop.mjs'), writer: computerUseWriter },
      }),
      isOwner: () => current() && !candidate.stopping,
      onVoice: frame => { inlineHost.frame(candidate, frame); callHost?.voice(candidate, frame); },
      settingsExtension: selection.mode === 'tools' && supportsNativeDesktopFeatures(selectedVersion) ?
        unpacked('settings', 'live-settings-bridge.mjs') : undefined,
      showForm: request => showOwnedForm(candidate, owner, current, request),
      showDialog: options => {
        const decisionKind = options.title === 'OMP tool approval' ? 'approval'
          : options.title === 'OMP selection' ? 'select' : 'confirm';
        const isAssistantOwned = Boolean(assistantWorkspaces?.isAssistantTurnActive?.(view, candidate, owner));
        // Startup decisions before verifiable ownership cancel safely rather than hang.
        if (isAssistantBootstrap && !candidate.validated) {
          return Promise.resolve({ response: 0 });
        }
        if (isAssistantOwned) {
          assistantWorkspaces.onWriterHumanDecision(view, candidate, owner, { kind: decisionKind, signal: options.signal });
        }
        return (async () => {
          try {
            if (isAssistantOwned) {
              await waitForHumanReveal(options.signal);
            } else {
              await chatWindows.waitForActive(view, options.signal);
            }
            if (options.signal?.aborted || !current() || candidate.stopping) throw new Error('The requesting OMP session has closed.');
            const mainVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized());
            const callParent = mainVisible ? null : callHost?.dialogParent?.();
            try { inkHost?.clear?.(); } catch { /* clear ink before native confirmation */ }
            const box = callParent
              ? await dialog.showMessageBox(callParent, { ...options, defaultId: 0, cancelId: 0, noLink: true })
              : await workspaceMessageBox(options);
            if (options.signal?.aborted || !current() || candidate.stopping) throw new Error('The requesting OMP session has closed.');
            return box;
          } finally {
            if (isAssistantOwned) assistantWorkspaces?.onWriterHumanDecisionResolved?.(view, candidate, owner);
          }
        })();
      },
      showAsk: ({ questions, signal }) => new Promise((resolve, reject) => {
        if (!current() || candidate.stopping || signal.aborted) return reject(new Error('The requesting OMP session has closed.'));
        if (isAssistantBootstrap && !candidate.validated) {
          return resolve({ cancelled: true });
        }
        const requestId = randomUUID();
        let settled = false;
        let delegated = null;
        const finish = result => {
          if (settled) return;
          settled = true;
          delegated?.onHumanResolved?.();
          if (mainWindow && !mainWindow.isDestroyed() && contents.mainFrame.url === pageUrl)
            contents.send('omp:ask-cancelled', { requestId, generation: owner });
          signal.removeEventListener('abort', aborted);
          pendingAsks.delete(requestId);
          resolve(result);
        };
        const aborted = () => finish({ cancelled: true });
        pendingAsks.set(requestId, { candidate, owner, finish, questions });
        signal.addEventListener('abort', aborted, { once: true });
        const assistantOwned = assistantWorkspaces?.isAssistantTurnActive?.(view, candidate, owner);
        delegated = assistantWorkspaces?.onWriterAsk?.(view, candidate, owner, { requestId, questions, finish, signal }) || null;
        const present = () => {
          if (!settled && current()) contents.send('omp:ask', { requestId, generation: owner, questions });
        };
        if (assistantOwned) void waitForHumanReveal(signal).then(present, aborted);
        else present();
      }),
    });
    connection = candidate;
    if (computerUseWriter) activeComputerUseWriter = computerUseWriter;
    const current = () => connection === candidate && owner === generation &&
      mainWindow && !mainWindow.isDestroyed() && contents.mainFrame.url === pageUrl;
    candidate.onClose = message => {
      assistantWorkspaces?.onWriterClosed?.(view, candidate, owner, message);
      inlineHost.invalidate(candidate);
      browserSession?.revoke();
      callBindings.delete(candidate);
      void callHost?.invalidate(candidate);
      if (computerUseWriter && activeComputerUseWriter === computerUseWriter) {
        activeComputerUseWriter = null;
        void computerUseWriter.close();
      }
      for (const ask of pendingAsks.values()) if (ask.candidate === candidate) ask.finish({ cancelled: true });
      if (current()) {
        if (candidate.mode !== 'startup') panels.block();
        contents.send('omp:connection-closed', { generation: owner, message });
      }
      if (connection === candidate) connection = undefined;
    };
    candidate.onTurn = update => {
      callHost?.turn(candidate, update);
      assistantWorkspaces?.onWriterTurn?.(view, candidate, owner, update);
      if (update.kind === 'identity-error') {
        inlineHost.invalidate(candidate);
        callBindings.delete(candidate);
        void callHost?.invalidate(candidate);
      }
      if (update.kind === 'identity-error' || update.kind === 'error' ||
          update.kind === 'settled' || (update.kind === 'result' && update.settled === true)) {
        void activeComputerUseWriter?.release();
      }
      if (!current()) return;
      if (update.kind === 'subagents') {
        contents.send('omp:subagents', { generation: owner, sessionId: candidate.target?.id, children: update.children });
        return;
      }
      if (update.kind === 'identity-check' || update.kind === 'identity-error') panels.block();
      if (update.kind === 'identity') {
        update = { ...update, panelHandle: writerPanels(candidate, update), draftKey: writerDraftKey(candidate, update) };
      }
      contents.send('omp:turn-event', { ...update, generation: owner });
    };
    const isAssistantAlive = () => !options.assistantSignal?.aborted &&
      (!options.assistantCurrent || options.assistantCurrent());
    let startupSettled = false;
    const onAssistantAbort = () => {
      if (startupSettled) return;
      if (connection === candidate) connection = undefined;
      if (computerUseWriter && activeComputerUseWriter === computerUseWriter) {
        activeComputerUseWriter = null;
        void computerUseWriter.close();
      }
      browserSession?.revoke();
      void candidate.stop().catch(() => {});
    };
    options.assistantSignal?.addEventListener('abort', onAssistantAbort, { once: true });
    try {
      if (!isAssistantAlive()) {
        onAssistantAbort();
        return stale();
      }
      const result = await candidate.start();
      if (current() && isAssistantAlive() && result.mode !== 'startup') await resolveWriterScope(candidate, candidate.resume?.sessionDir);
      if (current() && isAssistantAlive()) {
        const panelHandle = result.mode === 'startup' ? null : writerPanels(candidate, result);
        return { ...result, generation: owner, panelHandle, draftKey: writerDraftKey(candidate, result) };
      }
      if (connection === candidate) connection = undefined;
      if (computerUseWriter && activeComputerUseWriter === computerUseWriter) {
        activeComputerUseWriter = null;
        void computerUseWriter.close();
      }
      browserSession?.revoke();
      await candidate.stop();
      return stale();
    } catch (error) {
      if (computerUseWriter && activeComputerUseWriter === computerUseWriter) {
        activeComputerUseWriter = null;
        void computerUseWriter.close();
      }
      if (connection === candidate) connection = undefined;
      if (!isAssistantAlive()) {
        browserSession?.revoke();
        return stale();
      }
      const retryable = owner === generation && (options.resume && candidate.unavailableSavedModel ||
        options.newSession && candidate.missingModel || modelRecovery);
      return { status: 'error', message: error.message, ...(retryable && {
        modelRetry: modelRetries.issue(selection, options.resume, modelRecovery?.from ?? candidate.unavailableSavedModel ?? null),
      }) };
    } finally {
      startupSettled = true;
      options.assistantSignal?.removeEventListener('abort', onAssistantAbort);
    }
  }

  function trusted(event) {
    if (releasingProfile || !mainWindow || mainWindow.isDestroyed() ||
        event.sender !== contents ||
        event.senderFrame !== contents.mainFrame ||
        event.senderFrame.url !== pageUrl) {
      throw new Error('Untrusted desktop document');
    }
  }

  function maintenanceHelper(file) {
    const desktop = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop') : __dirname;
    return path.join(desktop, 'features', 'sessions', file);
  }

  async function inMaintenance(event, perform) {
    trusted(event);
    if (management) return { status: 'unavailable', changed: 0, message: 'Another saved chat operation is in progress.' };
    const controller = new AbortController();
    const { promise: finished, resolve } = Promise.withResolvers();
    management = { window: mainWindow, sender: contents, abort: () => controller.abort(), finished };
    try { return await perform(controller.signal); }
    finally { management = undefined; resolve(); }
  }
  function unpacked(feature, file) {
    const desktop = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', 'desktop') : __dirname;
    return path.join(desktop, 'features', feature, file);
  }

  async function stopOwner(writer = connection) {
    if (!writer) return;
    inlineHost.invalidate(writer);
    revokeWorkspace();
    compatibilityShown = false;
    const surface = terminalSurface;
    if (callHost) {
      callBindings.delete(writer);
      try { await callHost.invalidate(writer); } catch { /* call teardown is best-effort */ }
    }
    const computerUseWriter = activeComputerUseWriter;
    if (computerUseWriter) {
      activeComputerUseWriter = null;
      void computerUseWriter.close();
    }
    try {
      if (writer.surface === 'interactive') {
        interactiveBrowserSessions.get(writer)?.revoke();
        interactiveBrowserSessions.delete(writer);
        await writer.close();
      } else await writer.stop();
    } finally {
      if (connection === writer) connection = undefined;
      if (terminalSurface === surface) {
        surface?.dispose();
        terminalSurface = undefined;
      }
    }
  }

  async function verifiedInteractive(scope) {
    const id = scope?.sessionId || scope?.id;
    const file = scope?.sessionFile || scope?.path;
    if (!id || !file || !scope.cwd) return false;
    const journal = await readChosenJournal(file, selectedVersion);
    if (journal.status !== 'ready' || journal.id !== id || journal.cwd !== scope.cwd) return false;
    return !scope.identity || scope.identity === journal.identity;
  }

  async function writerHandle(writer) {
    const target = writer.target;
    if (!target?.identity || !writer.hasVerifiedProject() || writer.activeTurn || writer.checking ||
        writer.dialogWaiting || writer.proposed || !await writer.handoffReady()) return null;
    const scope = catalog.currentScope()?.request;
    let cursor;
    do {
      const page = await catalog.list({ cwd: project, profile: scope?.profile ?? writer.effectiveProfile,
        cursor, version: selectedVersion, env: process.env });
      if (page.status !== 'ready') return null;
      for (const row of page.sessions) {
        if (row.id !== target.id || row.cwd !== target.cwd) continue;
        const resolved = await catalog.resolve(row.handle);
        if (resolved.status === 'ready' && resolved.path === target.path && resolved.identity === target.identity)
          return row.handle;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return null;
  }
  async function resolveSettingsScope(requested, selectedProfile) {
    if (!selectedExecutable || !supportsNativeDesktopFeatures(selectedVersion) || !project) throw new Error('Settings are unavailable.');
    const writer = connection;
    const expected = writer?.effectiveProfile ?? catalog.currentScope()?.request.profile ?? { mode: 'inherited' };
    if (expected.mode === 'inherited' && selectedProfile?.mode !== 'inherited')
      throw Object.assign(new Error('Profile selection changed.'), { selectionChanged: true });
    const cwd = await fs.realpath(writer?.cwd ?? project);
    const args = profileArgs(selectedProfile);
    const resolved = await resolveMetadataScope({
      cwd, profile: selectedProfile, version: selectedVersion, env: process.env,
    });
    if (connection !== writer || (expected.mode !== 'inherited' &&
        (resolved.profile.mode !== expected.mode || resolved.profile.name !== expected.name)))
      throw Object.assign(new Error('Profile selection changed.'), { selectionChanged: true });
    const sessionId = writer?.target?.id;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      key === 'HOME' || /^(?:OMP_|PI_|XDG_)/.test(key)));
    // OMP reads PI_CONFIG_FILES from the scoped environment itself. Passing the
    // same entries as configFiles would apply every overlay twice.
    const configFiles = [];
    const expectedConfigFiles = (env.PI_CONFIG_FILES || '').split(path.delimiter).filter(Boolean)
      .map(file => path.resolve(cwd, file.startsWith('~/') ?
        path.join(env.HOME || app.getPath('home'), file.slice(2)) : file));
    const token = createHash('sha256').update(JSON.stringify([
      generation, sessionId, selectedExecutable, selectedVersion, cwd, resolved.agentConfig.root, args, expectedConfigFiles,
    ])).digest('hex');
    return { token, executable: selectedExecutable, version: selectedVersion, cwd,
      agentDir: resolved.agentConfig.root, profile: selectedProfile, effectiveProfile: resolved.profile, profileArgs: args,
      env, readEnv: env, configFiles, expectedConfigFiles, sessionId };
  }
  async function resolveSelectedUsageScope(profile) {
    const owner = generation, writer = connection;
    const scope = await resolveSettingsScope('global', profile);
    if (owner !== generation || connection !== writer || switching || setupProcess)
      throw Object.assign(new Error('Selection changed.'), { selectionChanged: true });
    return { executable: scope.executable, cwd: scope.cwd, args: scope.profileArgs, scopeKey: scope.token,
      env: { ...process.env, PI_CODING_AGENT_DIR: scope.agentDir,
        PI_CONFIG_FILES: scope.expectedConfigFiles.join(path.delimiter) } };
  }
  async function readSelectedSubscriptionUsage(profile, refresh = false) {
    if (!subscriptionUsage) subscriptionUsage = createSubscriptionUsageHost({resolveScope:resolveSelectedUsageScope});
    const owner = generation;
    const snapshot = await subscriptionUsage.get(profile, refresh);
    return owner === generation && !switching && !setupProcess ? snapshot : usageSelectionChanged();
  }
  let settingsWriter;
  function settingsFor(profile) {
    if (settingsWriter !== connection) {
      settingsAdapters.clear();
      settingsWriter = connection;
    }
    const writer = connection;
    const live = writer?.settingsEnabled === true && (writer.surface === 'interactive' || writer.validated && writer.mode === 'tools');
    const key = JSON.stringify([generation, profile, writer?.surface, live]);
    let adapter = settingsAdapters.get(key);
    if (adapter) return adapter;
    const adapterGeneration = generation;
    adapter = createSettingsHostAdapter({
      resolveScope: requested => resolveSettingsScope(requested, profile),
      // A read-only/unsupported live writer must not be bypassed with a second writer.
      allowDetachedGlobalWrites: () => !writer && !connection && generation === adapterGeneration && !switching && !setupProcess,
      bridge: live ? {
        request: (_namespace, payload) => writer === connection ?
          writer.settingsRequest(payload.operation, payload) : { status: 'stale' },
      } : null,
      helper: unpacked('settings', 'settings-bridge.mjs'),
    });
    if (settingsAdapters.size > 8) settingsAdapters.clear();
    settingsAdapters.set(key, adapter);
    return adapter;
  }
  async function refreshLiveModels(profile, providerId) {
    const writer = connection;
    if (!writer?.settingsEnabled) return;
    const owner = generation;
    try {
      const result = await settingsFor(profile).refreshModels({ providerId });
      if (result?.status !== 'ok' || owner !== generation || writer !== connection) return;
      if (contents && !contents.isDestroyed() && contents.mainFrame.url === pageUrl)
        contents.send('omp:providers-models-refreshed', { providerId });
    } catch { /* sign-in already succeeded; model refresh is best-effort */ }
  }
  function getProvidersHost() {
    if (providersHost) return providersHost;
    providersHost = createProvidersHost({
      resolveScope: async profile => {
        const owner = generation, writer = connection;
        profileArgs(profile);
        const scope = await resolveSettingsScope('global', profile);
        if (generation !== owner || writer !== connection || switching || setupProcess) return null;
        // A chat gets a fresh auth owner. A finished read-only roster can survive
        // a chat change only if the actual native provider discovery scope agrees.
        const rosterKey = JSON.stringify([scope.executable, scope.version, scope.cwd, scope.agentDir,
          scope.profileArgs, scope.effectiveProfile, scope.expectedConfigFiles, providerInventoryRevision]);
        return { executable: scope.executable, cwd: scope.cwd, args: scope.profileArgs,
          env: { ...process.env }, scopeKey: scope.token, rosterKey };
      },
      extensionPath: unpacked('providers', 'providers-bridge.mjs'),
      openExternal: url => shell.openExternal(url),
      onAuthChanged: (profile, providerId) => {
        providerInventoryRevision++;
        subscriptionUsage?.reset();
        // The always-visible meter must discard any prior account snapshot immediately.
        // Notify only the trusted workspace, with no credential or provider identity.
        try {
          if (contents && !contents.isDestroyed() && contents.mainFrame?.url === pageUrl)
            contents.send('omp:subscription-usage-invalidated');
        } catch { /* the workspace may have closed */ }
        void refreshLiveModels(profile, providerId);
      },
    });
    return providersHost;
  }
  const providersUnavailable = { status: 'unavailable', message: 'Providers are unavailable for this OMP profile.' };
  function providersRequest(request, keys) {
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        Object.keys(request).length !== keys.length || !keys.every(key => Object.hasOwn(request, key)) ||
        !request.profile || typeof request.profile !== 'object' || Array.isArray(request.profile) ||
        switching || setupProcess || !selectedExecutable || !supportsNativeDesktopFeatures(selectedVersion))
      return null;
    try { profileArgs(request.profile); }
    catch { return null; }
    return request;
  }
  function sendProvidersEvent(payload) {
    if (contents && !contents.isDestroyed() && contents.mainFrame.url === pageUrl)
      contents.send('omp:providers-event', payload);
  }
  async function settingsAction(event, request, method, confirm = false) {
    trusted(event);
    if (!request || typeof request !== 'object' || Array.isArray(request) ||
        !request.profile || typeof request.profile !== 'object' || switching || setupProcess ||
        !selectedExecutable || !supportsNativeDesktopFeatures(selectedVersion)) return { status: 'unavailable' };
    try { profileArgs(request.profile); }
    catch { return stale(); }
    const owner = generation;
    const profile = request.profile;
    const adapter = settingsFor(profile);
    const { profile: unused, ...operation } = request;
    try { if (Buffer.byteLength(JSON.stringify(operation), 'utf8') > 65536) return { status: 'unavailable' }; }
    catch { return { status: 'unavailable' }; }
    if (confirm) {
      const { response } = await workspaceMessageBox({
        type: 'question', title: 'Change OMP settings',
        message: operation.scope === 'project' ? 'Change this project’s OMP settings?' :
          'Change the selected OMP profile’s global settings?',
        detail: 'Other profiles and read-only overlays are not changed. OMP decides when the new value takes effect.',
        buttons: ['Cancel', 'Apply setting'], cancelId: 0, defaultId: 0, noLink: true,
      });
      if (response !== 1) return { status: 'canceled' };
      trusted(event);
      if (generation !== owner || adapter !== settingsFor(profile)) return stale();
    }
    try {
      const result = await adapter[method]?.(operation);
      trusted(event);
      return generation === owner && adapter === settingsFor(profile) ? result ?? { status: 'unavailable' } : stale();
    } catch { return { status: 'unavailable', message: 'OMP could not verify these settings.' }; }
  }

  async function startInteractive(event, owner, scope, mode = 'tools', newSession = false) {
    trusted(event);
    if (connection || setupProcess || owner !== generation || !supportsNativeDesktopFeatures(selectedVersion)) return stale();
    const fresh = newSession ? await newSessionDirectory({
      cwd: scope.cwd, profile: scope.profile, version: selectedVersion, env: process.env,
    }).catch(() => null) : null;
    if (newSession && !fresh) return { status: 'unavailable', message: 'OMP could not verify a new persistent chat here.' };
    const validateIdentity = async identity => {
      if (newSession && identity?.newSession && !identity.identity) {
        if (identity.cwd !== scope.cwd || identity.sessionDir !== fresh.directory ||
            !identity.sessionId || typeof identity.sessionFile !== 'string' ||
            path.dirname(identity.sessionFile) !== fresh.directory ||
            !path.basename(identity.sessionFile).endsWith(`_${identity.sessionId}.jsonl`)) return false;
        try { await fs.lstat(identity.sessionFile); }
        catch (error) { return error.code === 'ENOENT'; }
        return verifiedInteractive(identity);
      }
      return verifiedInteractive(identity);
    };
    const selection = { cwd: scope.cwd, profile: scope.profile, mode };
    let candidate, openingSurface, browserSession, terminalPending = [];
    const current = () => candidate === connection && owner === generation &&
      mainWindow && !mainWindow.isDestroyed() && contents.mainFrame.url === pageUrl;
    const flushTerminal = () => {
      if (!current()) return;
      while (terminalPending.length && terminalSurface?.write(terminalPending[0])) terminalPending.shift();
      if (!terminalPending.length) candidate.resumeTerminal?.();
    };
    try {
      openingSurface = terminalSurface = createTerminalSurface({
        window: mainWindow,
        onInput: data => { if (current()) candidate.write(data); },
        onResize: (cols, rows) => { if (current()) candidate.resize(cols, rows); },
      });
      terminalSurface.onDrain(flushTerminal);
      await terminalSurface.ready;
      if (await browserSkillEnabled(selection)) {
        try {
          browserSession = await browserBridge?.issueSession(() =>
            current() && (chatWindows.active === view || isAssistantBrowserTurn(candidate, owner)) &&
              writerWorkspaces.get(candidate)?.key || undefined,
          assistantBrowserBinding(() => candidate, owner, () => candidate?.activeMode === 'plan'));
        } catch { /* Browser availability must not block chat. */ }
      }
      if (owner !== generation || connection) throw new Error('Interactive OMP opening was cancelled.');
      candidate = createInteractiveOwner({
        executable: selectedExecutable, selection, resume: newSession ? undefined : scope, newSession,
        version: selectedVersion, env: { ...process.env, OMP_DESKTOP_COMPUTER_USE: 'managed',
          ...(browserSession && { OMP_DESKTOP_BROWSER_URL: browserSession.url,
            OMP_DESKTOP_BROWSER_TOKEN: browserSession.token, OMP_DESKTOP_BROWSER_PLAN_GUARDED: '1' }),
        },
        extensionEntry: unpacked('chat/interactive', 'bridge.mjs'),
        browserExtension: browserSession && unpacked('browser', 'browser-extension.mjs'),
        isOwner: current, validateIdentity,
        showForm: request => showOwnedForm(candidate, owner, current, request),
        onTerminal: data => {
          if (!current()) return false;
          if (terminalPending.length || !terminalSurface?.write(data)) {
            terminalPending.push(data);
            return false;
          }
          return true;
        },
        onEvent: update => {
          if (!current()) return;
          if (update.type === 'question') {
            contents.send('omp:form-state', { generation: owner, ...update });
          } else if (update.type === 'subagents' && update.sessionId === candidate.target?.id) {
            contents.send('omp:subagents', { generation: owner, sessionId: update.sessionId, children: update.children });
          } else if (update.type === 'plan_review_failed' || update.type === 'plan_review_requested' || update.type === 'plan_review_resolved' ||
              update.type === 'plan_review_receipt') {
            if(update.type==='plan_review_requested') assistantWorkspaces?.onWriterHumanDecision?.(view,candidate,owner,{kind:'plan_review'});
            if(update.type==='plan_review_resolved' && update.choice!=='save' && !candidate.pendingReview) assistantWorkspaces?.onWriterHumanDecisionResolved?.(view,candidate,owner);
            contents.send('omp:plan-review', { ...update, generation: owner });
          } else if (update.type === 'mode') {
            candidate.activeMode = update.mode;
            contents.send('omp:interactive-mode', { ...update, generation: owner });
          } else if (update.type === 'goal') {
            contents.send('omp:goal-state', { goal: update.goal ?? null, generation: owner });
          } else if (update.type === 'bridge-error' || update.type === 'closed') {
            contents.send('omp:plan-review', { type: update.type, generation: owner });
          } else if (update.type === 'session') {
            // An unfiled writer is not an identity transition. It cannot
            // authorize panels until OMP materializes its reported journal.
            if (update.status === 'provisional' || !candidate.target) return;
            const previous = candidate.target;
            const materialized = update.status === 'materialized';
            const same = update.sessionId === previous.id && update.sessionFile === previous.path;
            if (materialized && same && !previous.newSession && previous.identity === update.identity?.identity) return;
            panels.block();
            contents.send('omp:turn-event', { kind: 'identity-check', generation: owner,
              message: 'Verifying the OMP journal…' });
            void (async () => {
              // Recheck the journal reported by the owning OMP process before exposing panels.
              const expected = materialized ? same :
                update.previous?.sessionId === previous.id && (update.status === 'plan-fresh' ||
                  update.status === 'continued' && [update.continuationOf, update.parentSession].includes(previous.id));
              const verified = expected && await verifiedInteractive(update.identity);
              if (!current() || candidate.target !== previous) return;
              if (!verified) {
                const message = 'OMP’s journal could not be verified. Refresh Sessions and reopen the saved chat.';
                contents.send('omp:turn-event', { kind: 'identity-error', generation: owner, message });
                try { await stopOwner(candidate); }
                finally {
                  if (owner === generation && !connection && !contents.isDestroyed())
                    contents.send('omp:connection-closed', { generation: owner, message });
                }
                return;
              }
              candidate.target = update.identity;
              candidate.sessionFile = update.sessionFile;
              const panelHandle = writerPanels(candidate, {
                sessionId: update.sessionId,
                adoptWorkspace: update.status === 'plan-fresh' || update.status === 'continued',
              });
              contents.send('omp:turn-event', { kind: 'identity', generation: owner,
                sessionId: update.sessionId, panelHandle,
                draftKey: writerDraftKey(candidate, { sessionId: update.sessionId }) });
              if (!materialized) contents.send('omp:turn-event', { kind: 'limitation', generation: owner,
                message: 'OMP continued the approved plan in a new verified session.' });
            })();
          }
        },
        onTurn: update => {
          assistantWorkspaces?.onWriterTurn?.(view, candidate, owner, update);
          if (current()) contents.send('omp:turn-event', { ...update, generation: owner });
        },
        onClose: () => {
          assistantWorkspaces?.onWriterClosed?.(view, candidate, owner, 'Interactive OMP closed.');
          browserSession?.revoke();
          interactiveBrowserSessions.delete(candidate);
          if (!current()) return;
          contents.send('omp:plan-review', { type: 'closed', generation: owner });
          connection = undefined;
          terminalSurface?.dispose();
          terminalSurface = undefined;
          contents.send('omp:connection-closed', { generation: owner, message: 'Interactive OMP closed.' });
        },
      });
      connection = candidate;
      if (browserSession) interactiveBrowserSessions.set(candidate, browserSession);
      const result = await candidate.start();
      if (!current() || result.status !== 'ready') throw new Error('Interactive OMP did not verify the selected session.');
      candidate.surface = 'interactive';
      candidate.target = newSession ? result.identity : scope;
      candidate.sessionFile = result.sessionFile;
      candidate.cwd = scope.cwd;
      candidate.effectiveProfile = newSession ? result.identity.profile : scope.profile;
      candidate.activeMode = result.activeMode || 'tools';
      await resolveWriterScope(candidate, scope.sessionDir);
      if (!current()) throw new Error('Interactive OMP selection changed.');
      const panelHandle = result.identity?.identity ? writerPanels(candidate, result) : null;
      if (!result.identity?.identity) syncAssistantScope();
      let pendingReview = candidate.pendingReview;
      if (!pendingReview) {
        try { pendingReview = await candidate.pendingPlan(); }
        catch { /* A missing plan API does not grant plan review authority. */ }
      }
      return { ...result, status: 'ready', generation: owner, panelHandle,
        pendingReview, draftKey: writerDraftKey(candidate, result), interactive: true, protocolVersion: 2 };
    } catch {
      browserSession?.revoke();
      if (connection === candidate) connection = undefined;
      await candidate?.close().catch(() => {});
      openingSurface?.dispose();
      if (terminalSurface === openingSurface) terminalSurface = undefined;
      return { status: 'unavailable', message: 'Interactive OMP could not verify this chat. It remains read-only; refresh and retry.' };
    }
  }

  function createWindow() {
    project = initialTarget?.cwd ?? launchFolder();
    bootPending = true;
    catalog = new SessionCatalog();
    faviconCache = new Map();
    panels = new PanelScope(catalog, revokeWorkspace);
    previewChatImage = createChatImagePreview(panels);
    mainWindow = foregroundWindow;
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = foregroundWindow = new BrowserWindow({
        width: 1080, height: 750, minWidth: 520, minHeight: 510,
        autoHideMenuBar: process.platform === 'linux',
        show: false, backgroundColor: '#1c1c1e',
        title: 'OMP desktop',
        icon: path.join(__dirname, 'features', 'workspace', 'brand', '512x512.png'),
      });
      browserTabStore = createBrowserTabStore(app.getPath('userData'));
      workspaceShells = createWorkspaceShellHost({ window: mainWindow, drain: chatWindows.drain });
      workspaceBrowsers = createWorkspaceBrowserHost({
        window: mainWindow,
        getPrefs: () => browserPrefs,
        onPresenceChanged: () => broadcastAssistantChanged(assistantHost?.snapshot?.().revision ?? 0),
        onUrlChanged: (workspaceKey, url, source = 'user') => {
          if (!browserTabStore) return;
          if (source === 'dot') {
            void browserTabStore.get(workspaceKey).then(prev =>
              browserTabStore.set(workspaceKey, { open: true, active: prev?.active ?? true, url }));
          } else {
            void browserTabStore.set(workspaceKey, { open: true, active: true, url });
          }
        },
        confirmNavigation: async targetUrl => {
          const { response } = await workspaceMessageBox({
            type: 'question',
            title: 'Allow OMP to open website',
            message: 'Allow OMP to navigate the embedded browser to this URL?',
            detail: String(targetUrl).slice(0, 300),
            buttons: ['Cancel', 'Open website'],
            defaultId: 1,
            cancelId: 0,
            noLink: true,
          });
          return response === 1;
        },
      });
      void getBrowserPrefs(app.getPath('userData')).then(prefs => { browserPrefs = prefs; }).catch(() => {});
      const broadcastAssistantChanged = rev => {
        for (const candidateView of allWorkspaceViews) {
          if (!candidateView.webContents.isDestroyed() && candidateView.webContents.mainFrame.url === pageUrl) {
            try { candidateView.webContents.send('omp:assistant-changed', rev); } catch { /* ignore */ }
          }
        }
      };
      assistantWorkspaces = createAssistantWorkspaces({
        chatWindows,
        createWorkspace,
        getShellHost: () => workspaceShells,
        getBrowserHost: () => workspaceBrowsers,
        getLlamaManager: () => getLlamaManager(),
        pinHelper: maintenanceHelper('omp-pin.mjs'),
        onChanged: () => broadcastAssistantChanged(assistantHost?.snapshot?.().revision ?? 0),
      });
      assistantHost = createAssistantHost({
        providers: [{ id: 'dot', label: 'Dot' }],
        workspaces: assistantWorkspaces,
        userDataDir: app.getPath('userData'),
        confirm: async ({ type = 'question', title, message, detail, confirmLabel = 'Allow OMP access' }) => {
          const { response } = await workspaceMessageBox({
            type,
            title,
            message,
            detail,
            buttons: ['Cancel', confirmLabel],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return response === 1;
        },
        onChange: rev => broadcastAssistantChanged(rev),
      });
      codexDotHost = createCodexDotHost({
        window: mainWindow,
        userDataDir: app.getPath('userData'),
        env: process.env,
        executablePath: process.execPath,
        computerEnabled: () => computerUseHost?.enabled === true,
        assistantHost,
        fetchImpl: (url, init) => electronNet.fetch(url, init),
        confirm: async ({ type = 'question', title, message, detail, confirmLabel = 'Continue' }) => {
          const { response } = await workspaceMessageBox({
            type,
            title,
            message,
            detail,
            buttons: ['Cancel', confirmLabel],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          return response === 1;
        },
        openExternal: targetUrl => shell.openExternal(targetUrl),
        onState: state => {
          for (const candidateView of allWorkspaceViews) {
            if (!candidateView.webContents.isDestroyed() && candidateView.webContents.mainFrame.url === pageUrl) {
              try { candidateView.webContents.send('omp:codex-dot-state', state); } catch { /* ignore */ }
            }
          }
        },
      });
      browserBridge = createBrowserBridge({
        dispatch: (workspaceKey, payload, readOnly, opts) => workspaceBrowsers.runAgentAction(workspaceKey, payload, readOnly, opts),
      });
      mainWindow.on('resize', () => {
        const { width, height } = mainWindow.contentView.getBounds();
        chatWindows.resize({ x: 0, y: 0, width, height });
      });
      const releaseOtherComputerUse = () => {
        void computerUseHost?.releaseAll(writer => !callHost?.visibleFor(writer));
      };
      mainWindow.on('minimize', releaseOtherComputerUse);
      mainWindow.on('hide', releaseOtherComputerUse);
      mainWindow.on('close', event => {
        if (!explicitQuit && trayHost?.isActive()) {
          event.preventDefault();
          // Explicitly closing the main window to the tray ends the active call.
          void (async () => {
            try { await callHost?.invalidate(); } catch { /* ignore */ }
            try { await computerUseHost?.releaseAll(); } catch { /* ignore */ }
          })();
          mainWindow.hide();
          return;
        }
        void assistantHost?.shutdown?.();
        workspaceShells?.shutdown();
        workspaceBrowsers?.shutdown();
        void browserBridge?.close();
        void chatWindows.closeAll();
      });
      mainWindow.on('closed', () => {
        subscriptionUsage?.reset();
        providersHost?.dispose(); providersHost = undefined;
        void callHost?.invalidate();
        foregroundWindow = undefined; workspaceShells = undefined; workspaceBrowsers = undefined; browserBridge = undefined;
        assistantHost = undefined; assistantWorkspaces = undefined;
      });
    }
    view = new WebContentsView({ webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
    } });
    contents = view.webContents;
    allWorkspaceViews.add(view);
    contents.once('destroyed', () => {
      clearAssistantScopeBootstrap();
      for (const pending of pendingPrepareTickets.values()) pending.resolve({ status: 'unavailable' });
      pendingPrepareTickets.clear();
      assistantPrepareQueue.length = 0;
      void stopAssistantAudit();
      assistantWorkspaces?.unregisterView?.(view);
      codexDotHost?.releaseWorkspace(contents);
      subscriptionUsage?.reset();
      if (connection) {
        inlineHost.invalidate(connection);
        callBindings.delete(connection);
        void callHost?.invalidate(connection);
      }
      allWorkspaceViews.delete(view);
      if (lastReplyView === view) lastReplyView = null;
      if (busyChatViews.delete(view)) {
        trayHost?.update({ busyCount: busyChatViews.size, mascotVisible: Boolean(mascotHost?.isOpen()) });
        mascotHost?.setBusyCount(busyChatViews.size);
      }
    });
    const { width, height } = mainWindow.contentView.getBounds();
    view.setBounds({ x: 0, y: 0, width, height });
    view.setVisible(false);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    const releaseProfile = () => {
      if (releasingProfile) return releasingProfile;
      clearAssistantScopeBootstrap();
      providersHost?.dispose(); providersHost = undefined;
      const cleanup = [];
      const previousWriter = connection, setup = setupProcess, surface = terminalSurface;
      connection = undefined; setupProcess = undefined; terminalSurface = undefined;
      invalidateScope();
      navigation = requestedJournal = undefined;
      previousWorkspace = undefined; compatibilityShown = false;
      for (const ask of pendingAsks.values()) ask.finish({ cancelled: true });
      surface?.dispose();
      for (const key of new Set([...boundWorkspaceKeys, ...provisionalWorkspaces])) {
        cleanup.push(workspaceShells?.drop(key));
        workspaceBrowsers?.drop(key);
      }
      boundWorkspaceKeys.clear(); provisionalWorkspaces.clear();
      cleanup.push(staticRuns.abort(), stopStatsServer(), stopAuditWarroomServer(), stopAssistantAudit(), stopOwner(previousWriter));
      if (setup?.transport) cleanup.push(setup.transport.close());
      else if (setup?.starting) cleanup.push(setup.starting.then(transport => transport.close(), () => {}));
      if (management?.sender === contents) cleanup.push(management.finished);
      const task = Promise.all(cleanup);
      releasingProfile = task.finally(() => { releasingProfile = undefined; });
      syncAssistantScope();
      return releasingProfile;
    };
    const discardDocument = () => {
      // The first navigation precedes activation; a later renderer replacement
      // cannot inherit its short-lived startup proof.
      if (assistantBootstrapUsed) clearAssistantScopeBootstrap();
      assistantDocReady = false;
      for (const pending of pendingPrepareTickets.values()) pending.resolve({ status: 'unavailable' });
      pendingPrepareTickets.clear();
      assistantPrepareQueue.length = 0;
      chatWindows.drain(stopAssistantAudit());
      chatWindows.drain(staticRuns.abort());
      revokeWorkspace();
      for (const key of provisionalWorkspaces) {
        workspaceShells?.drop(key);
        workspaceBrowsers?.drop(key);
      }
      provisionalWorkspaces.clear();
      previousWorkspace = undefined;
      compatibilityShown = false;
      if (setupProcess) {
        chatWindows.drain(setupProcess.transport?.close());
        setupProcess = undefined;
        terminalSurface?.dispose();
        terminalSurface = undefined;
      }
      invalidateScope();
      if (activeComputerUseWriter) {
        const computerUseWriter = activeComputerUseWriter;
        activeComputerUseWriter = null;
        void computerUseWriter.close();
      }
      if (connection) {
        const writer = connection;
        connection = undefined;
        chatWindows.drain(stopOwner(writer));
      }
    };
    contents.on('did-start-navigation', details => {
      if (details?.isMainFrame && !details.isSameDocument) codexDotHost?.releaseWorkspace(contents);
    });
    contents.on('render-process-gone', () => codexDotHost?.releaseWorkspace(contents));
    contents.on('did-start-navigation', discardDocument);
    if (!initialTarget?.executable) {
      contents.once('did-start-navigation', details => {
        if (!details?.isMainFrame || details.isSameDocument || details.url !== pageUrl) return;
        initialDetection = { generation, promise: detect().catch(() => null) };
      });
    }
    contents.on('render-process-gone', discardDocument);
    chatWindows.register(view, target => {
      if ((selectedExecutable ?? initialTarget?.executable) !== target.executable) return false;
      const profile = connection?.effectiveProfile ?? catalog.currentScope()?.scope.profile ?? requestedJournal?.profile;
      if (!profile || profile.mode !== target.profile.mode || profile.name !== target.profile.name) return false;
      const row = connection?.target || catalog.currentScope()?.byHandle.get(highlightedHandle) || requestedJournal;
      return row && row.id === target.id && row.path === target.path &&
        row.cwd === target.cwd && row.identity === target.identity;
    }, discardDocument, mainWindow, () => {
      assistantOnly = false;
      revealDotBrowserOnBind = true;
      syncAssistantScope();
      assistantWorkspaces?.onViewActivated?.(view);
      releaseDeferredModals();
      require('./features/tools/form-window.cjs').activateForm(contents);
      workspaceEvent('bind');
      const activeMeta = viewChatMeta.get(view);
      if (activeMeta) mascotHost?.setActiveChat(activeMeta);
      if (!terminalSurface) return;
      if (setupProcess) {
        const { width, height } = mainWindow.contentView.getBounds();
        terminalSurface.show({ x: 0, y: 54, width, height: Math.max(1, height - 54) });
      } else {
        terminalSurface.hide();
        contents.send('omp:terminal-layout', { generation });
      }
    }, () => {
      codexDotHost?.releaseWorkspace(contents);
      hideAssistantAudit();
      workspaceBrowsers?.hideAssistantView();
      require('./features/tools/form-window.cjs').deactivateForm(contents);
      revokeWorkspace();
      compatibilityShown = false;
      terminalSurface?.hide();
      if (connection) {
        inlineHost.invalidate(connection);
        callBindings.delete(connection);
        void callHost?.invalidate(connection);
      }
      void activeComputerUseWriter?.release();
    }, isActive => {
      if (isActive) workspaceShells?.relayout(contents);
      if (!terminalSurface) return;
      if (!isActive) return terminalSurface.hide();
      if (setupProcess) {
        const { width, height } = mainWindow.contentView.getBounds();
        terminalSurface.show({ x: 0, y: 54, width, height: Math.max(1, height - 54) });
      } else {
        terminalSurface.hide();
        contents.send('omp:terminal-layout', { generation });
      }
    }, { key: profileKey, profileScopeKey, release: releaseProfile,
      activeTarget() {
        const writer = connection, target = writer?.target, key = profileScopeKey();
        if (!key || !target?.id || !target.cwd || !target.path || writer.stopping || writer.closed ||
            writer.failure || writer.proposed) return undefined;
        // The selected native writer, not the renderer's selected preview or busy flag.
        const attribution = assistantWorkspaces?.getActiveAttribution?.(view);
        return { key, id: target.id, cwd: target.cwd, path: target.path, identity: target.identity, ...(attribution || {}) };
      },
      projectActiveTargets(targets) {
        const snapshot = catalog.currentScope();
        const key = profileScopeKeyOf(selectedExecutable, snapshot?.scope);
        if (!key || releasingProfile || switching) return [];
        return projectActiveTargets(snapshot, key, targets);
      },
    });
    assistantWorkspaces?.registerView?.(view, {
      view,
      contents,
      getScope: currentScopeInfo,
      getWriter: () => connection,
      inspectAssistantUsage: async (writer, current, signal) => {
        const valid = () => writer === connection && current() && !signal?.aborted && !switching && !setupProcess && !releasingProfile;
        if (!valid()) return usageUnavailable();
        try {
          const scope = await resolveSelectedUsageScope(writer.effectiveProfile);
          if (!valid()) return usageSelectionChanged();
          // This request has its own lifetime. Revocation/transport loss
          // cancels only this native read, never the human's shared UI meter.
          const result = await readUsage(scope, signal || new AbortController().signal);
          return valid() ? result : usageSelectionChanged();
        } catch { return valid() ? usageUnavailable() : usageSelectionChanged(); }
      },
      assistantModelChangeAllowed: writer => !switching && !releasingProfile && writer === connection && !callHost?.owns(writer),
      assistantCommandChanged(writer, name, value) {
        if (writer !== connection || switching || contents.isDestroyed() || !['model', 'effort', 'advisor', 'extended-context', 'compact', 'rename', 'pin', 'unpin', 'skillful', 'sampling', 'fast', 'ultrafast', 'slow'].includes(name)) return;
        contents.send('omp:turn-event', { generation, kind: 'assistant-command-changed', name,
          ...(name === 'advisor' && ['enabled', 'disabled', 'no-model'].includes(value) ? { advisor: value } : {}),
          ...(name === 'rename' && typeof value === 'string' ? { title: value } : {}) });
        if (['rename','pin','unpin'].includes(name)) {
          // Notify existing trusted documents without exporting another chat's
          // identity/title to a different profile. Each reads its own catalog.
          for (const candidate of allWorkspaceViews) {
            if (!candidate.webContents.isDestroyed() && candidate.webContents.mainFrame.url === pageUrl)
              candidate.webContents.send('omp:chat-metadata-changed');
          }
          chatWindows.broadcastActivity();
        }
      },
      async confirmAssistantCommand(name, enabled, current, review) {
        if (name === 'compact') return require('./features/ai-assistant/compact-review.cjs').confirmCompact({
          ...review, parent:mainWindow, current, show:(parent, options) => dialog.showMessageBox(parent, options),
        });
        if (['fast','ultrafast','slow'].includes(name)) return require('./features/ai-assistant/compact-review.cjs').confirmServiceTier({
          ...review, name, enabled, parent:mainWindow, current, show:(parent,options)=>dialog.showMessageBox(parent,options),
        });
        if (chatWindows.active !== view || !current() || name !== 'extended-context') return 'open_chat';
        const { response } = await workspaceMessageBox({
          type: 'question', title: 'OMP command requested by Dot',
          message: `Turn extended context ${enabled ? 'on' : 'off'} for this OMP profile?`,
          detail: 'This changes a saved OMP preference. Project overrides may still apply.',
          buttons: ['Cancel', 'Change preference'], defaultId: 0, cancelId: 0, noLink: true,
        });
        return response === 1 && chatWindows.active === view && current() ? 'approved' : 'declined';
      },
      getGeneration: () => generation,
      getTarget: () => connection?.target,
      getWorkspaceIdentity: () => {
        const writer = connection, owner = generation, exec = selectedExecutable, ver = selectedVersion;
        const catalogScope = catalog.currentScope();
        const request = panels.handle ? { handle: panels.handle } : { handle: undefined };
        return resolveWorkspaceIdentity({
          panels,
          request,
          writer,
          project,
          acknowledged: writerWorkspaces.get(writer),
          catalogScope,
          executable: exec,
          version: ver,
          current: () => generation === owner && connection === writer && !releasingProfile && !switching && !contents.isDestroyed(),
        });
      },
      prepareAssistant(action, timeoutMs = 30_000, current = () => false, signal = undefined) {
        if (contents.isDestroyed()) return Promise.resolve({ status: 'unavailable', message: 'Workspace closed.' });
        if (signal?.aborted) return Promise.resolve({ status: 'cancelled', message: 'Workspace preparation aborted.' });
        const ticket = randomUUID();
        const ticketAbort = new AbortController();
        const payload = { ticket, action, newChat: assistantOnly && initialTarget?.assistantBootstrap?.kind === 'new' };
        return new Promise(resolve => {
          let settled = false;
          let timer = null;
          const onAbort = () => finish({ status: 'cancelled', message: 'Workspace preparation aborted.' }, { abort: true });
          const finish = (res, { abort = false } = {}) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            pendingPrepareTickets.delete(ticket);
            const queuedIndex = assistantPrepareQueue.indexOf(payload);
            if (queuedIndex !== -1) assistantPrepareQueue.splice(queuedIndex, 1);
            if (abort && !ticketAbort.signal.aborted) {
              try { ticketAbort.abort(); } catch { /* ignore */ }
            }
            resolve(res);
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          timer = setTimeout(() => finish({ status: 'timeout', message: 'Workspace preparation timed out.' }, { abort: true }), timeoutMs);
          timer.unref?.();
          pendingPrepareTickets.set(ticket, {
            resolve: finish,
            action,
            current: () => Boolean(current()) && !ticketAbort.signal.aborted,
            signal: ticketAbort.signal,
          });
          if (assistantDocReady && !contents.isDestroyed()) {
            contents.send('omp:assistant-prepare', payload);
          } else {
            assistantPrepareQueue.push(payload);
          }
        });
      },
      async sendAssistantPrompt(text, { turnId, providerId, writer, generation: expectedGen, expectedMode, current }) {
        const admitted=()=>current?.()===true && writer===connection && expectedGen===generation && !switching && !releasingProfile;
        if (!writer || !admitted()) {
          return { status: 'unavailable', message: 'Chat writer changed before sending.' };
        }
        try {
          if (!contents.isDestroyed()) {
            contents.send('omp:turn-event', { kind: 'assistant-origin', provider: providerId, generation: expectedGen });
          }
          assistantBrowserGrantEpoch = assistantHost?.getEpoch?.();
          const admission = writer.surface === 'interactive' ? writer.sendAssistantPrompt(text,expectedMode,admitted) : writer.prompt(text, []);
          const native = writer.activeTurn;
          assistantNativeTurn = native || writer.surface==='interactive' ? { id: turnId, native, writer } : null;
          return await admission;
        } catch (err) {
          return { status: err?.uncertain ? 'uncertain' : 'error', message: err?.message || 'Could not send prompt.' };
        }
      },
      abortAssistantTurn(turnId, expectedWriter, expectedGen) {
        if (!expectedWriter || connection !== expectedWriter || expectedGen !== generation ||
            assistantNativeTurn?.id !== turnId || assistantNativeTurn.writer !== expectedWriter ||
            (expectedWriter.surface==='interactive' ? !expectedWriter.activeTurn : expectedWriter.activeTurn !== assistantNativeTurn.native)) {
          return Promise.resolve({ status: 'idle' });
        }
        return abortWriterTurn(expectedWriter);
      },
      releaseDeferredModals,
      trackWorkspaceKey(key, provisional = false) {
        if (!key) return;
        boundWorkspaceKeys.add(key);
        if (provisional) provisionalWorkspaces.add(key);
      },
      async approveAssistantNavigation(url, signal, current) {
        if (!await waitForHumanReveal(signal).then(() => true, () => false) || !current()) return false;
        const { response } = await workspaceMessageBox({
          type: 'question', title: 'Allow Dot browser navigation?',
          message: `Allow Dot to navigate to ${new URL(url).origin}?`,
          detail: 'This opens the site in the browser guest for this chat.',
          buttons: ['Cancel', 'Open site'], defaultId: 0, cancelId: 0, noLink: true,
        });
        return response === 1 && !signal?.aborted && current();
      },
      inspectFiles: args => panels.inspect(panels.handle ? { handle: panels.handle } : { cwd: project }, args, inspectProjectFiles),
      inspectGit: args => panels.inspect(panels.handle ? { handle: panels.handle } : { cwd: project }, args, inspectGit),
      listChildren: () => listChildrenSafe(connection),
      async stopChildWithReview(token, child, signal) {
        const writer = connection, owner = generation;
        if (!writer || typeof writer.stopChild !== 'function') return { status: 'unavailable' };
        const revealed = await waitForHumanReveal(signal).then(() => true, () => false);
        if (!revealed || signal?.aborted || connection !== writer || owner !== generation) return { status: 'canceled' };
        const { response } = await workspaceMessageBox({
          type: 'warning', title: 'Stop subagent',
          message: 'Stop this subagent? Its parent chat will continue.',
          detail: String(child?.task || '').slice(0, 160),
          buttons: ['Keep running', 'Stop this subagent'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1 || signal?.aborted || connection !== writer || owner !== generation) return { status: 'canceled' };
        return writer.stopChild(token);
      },
      async autoresearchRead(query) {
        const resolved = await panels.resolve(panels.handle ? { handle: panels.handle } : { cwd: project });
        if (resolved.status !== 'ready') return resolved;
        return inspectAutoresearch({
          cwd: resolved.cwd,
          executable: selectedExecutable,
          version: selectedVersion,
          profile: resolved.profile || connection?.effectiveProfile || catalog.currentScope()?.request?.profile || { mode: 'inherited' },
          env: process.env,
          helper: unpacked('autoresearch', 'read-bridge.mjs'),
          request: query || {},
        });
      },
      autoresearchControl(action, objective) {
        if (connection?.surface !== 'interactive' || typeof connection.autoresearch !== 'function') {
          return { status: 'unavailable', message: 'Interactive OMP session is required.' };
        }
        return connection.autoresearch(action, objective);
      },
      hasHumanAuditServer: () => Boolean(auditWarroomServer?.getState?.().running),
      getAssistantAuditStatus: () => ({
        running: Boolean(assistantAudit?.server?.getState?.().running),
        loaded: Boolean(assistantAudit?.loaded),
      }),
      closeAssistantAudit: () => stopAssistantAudit(),
      async openAssistantAudit(cwd, current) {
        if (auditWarroomServer?.getState?.().running) {
          return { status: 'conflict', message: 'A manual Audit War Room server is already running on this chat.' };
        }
        if (!current() || !cwd || connection?.target?.cwd !== cwd) {
          return { status: 'unavailable', message: 'Chat directory unavailable for Audit War Room.' };
        }
        const p = connection?.effectiveProfile || catalog.currentScope()?.scope?.profile;
        const profileName = p?.mode === 'named' && p.name ? p.name : 'security';
        if (assistantAudit?.server?.getState?.().running && assistantAudit.cwd === cwd && assistantAudit.loaded) {
          return { status: 'ready', running: true, loaded: true };
        }
        const launch = ++auditLaunch;
        const owner = generation;
        const stillCurrent = () => launch === auditLaunch && owner === generation && current() &&
          !auditWarroomServer?.getState?.().running;
        let srv = null;
        let guestView = null;
        try {
          srv = createAuditWarroomServer({
            cwd,
            profile: profileName,
            env: process.env,
            onDispatchPrompt: () => {},
            onOpenExternal: () => {},
            onRequestStop: () => { void stopAssistantAudit(); },
          });
          const started = await srv.start();
          if (!stillCurrent() || !started?.url) {
            await srv.stop().catch(() => {});
            return { status: 'stale', message: 'Chat changed while starting Audit War Room.' };
          }
          guestView = new WebContentsView({
            webPreferences: {
              partition: `omp-audit-assistant-${randomUUID()}`,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
              webSecurity: true,
              allowRunningInsecureContent: false,
              webviewTag: false,
              backgroundThrottling: false,
              disableDialogs: true,
            },
          });
          const gc = guestView.webContents;
          try { gc.setAudioMuted(true); } catch { /* ignore */ }
          gc.setWindowOpenHandler(() => ({ action: 'deny' }));
          gc.on('will-attach-webview', e => e.preventDefault());
          gc.on('will-navigate', (e, targetUrl) => {
            if (!String(targetUrl || '').startsWith(`http://127.0.0.1:${started.port}/`)) e.preventDefault();
          });
          gc.session.setPermissionRequestHandler((_c, _perm, answer) => answer(false));
          await gc.loadURL(started.url);
          if (!stillCurrent() || gc.isDestroyed()) {
            if (!gc.isDestroyed()) gc.close();
            await srv.stop().catch(() => {});
            return { status: 'stale', message: 'Chat changed while loading Audit War Room.' };
          }
          assistantAudit = { server: srv, guestView, loaded: true, cwd };
          broadcastAuditServerState();
          return { status: 'ready', running: true, loaded: true };
        } catch (err) {
          try { if (guestView && !guestView.webContents.isDestroyed()) guestView.webContents.close(); } catch { /* ignore */ }
          try { await srv?.stop?.(); } catch { /* ignore */ }
          return { status: 'unavailable', message: 'Could not load Web3 Audit War Room.' };
        }
      },
      revealSurface(surface) {
        if (!contents.isDestroyed()) {
          contents.send('omp:assistant-reveal-surface', { surface });
        }
      },
    });
    registerHandlers(contents.ipc);
    void contents.loadFile(page).catch(error => {
      initialDetection = null;
      console.error('Could not load OMP workspace:', error);
    });
    return view;
  }

  async function listChildrenSafe(writer) {
    if (typeof writer?.listChildren !== 'function') return [];
    try {
      const result = await writer.listChildren();
      if (Array.isArray(result)) return result;
      if (Array.isArray(result?.children)) return result.children;
      return [];
    } catch {
      return [];
    }
  }

  async function hasOngoingWork(writer) {
    if (!writer) return false;
    if (writer.activeTurn || writer.checking || writer.dialogWaiting || writer.pendingReview ||
        assistantWorkspaces?.isAssistantBrowsing?.(view, writer, generation)) return true;
    const children = await listChildrenSafe(writer);
    return Boolean(writer.activeTurn || writer.checking || writer.dialogWaiting || writer.pendingReview ||
      assistantWorkspaces?.isAssistantBrowsing?.(view, writer, generation) || children.some(child =>
        !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(child.status)));

  }

  async function abortWriterTurn(writer, callId = undefined) {
    if (!writer || connection !== writer) return { status: 'idle' };
    const turn = writer.activeTurn;
    if (callId) {
      const owned = Boolean(turn && (turn.callId === callId || turn.liveEpoch));
      if (turn && !owned) return { status: 'idle' };
    }
    const browserKey = writerWorkspaces.get(writer)?.key;
    if (browserKey && turn && connection === writer && writer.activeTurn === turn) {
      workspaceBrowsers?.cancelManualBrowserAction?.(browserKey);
    }
    const computerUseWriter = activeComputerUseWriter;
    if (computerUseWriter) {
      try { computerUseWriter.revokeSessionConsent?.('Computer Use was stopped for this turn.'); } catch { /* ignore */ }
      const latest = computerUseWriter.lastState?.generation;
      if (Number.isSafeInteger(latest)) {
        try { await computerUseHost.stop(latest); } catch { /* ignore */ }
      }
      void computerUseWriter.release();
    }
    if (!turn || connection !== writer || writer.activeTurn !== turn) return { status: 'idle' };
    try { return await writer.abortTurn(); }
    catch (error) {
      return { status: error.uncertain ? 'uncertain' : 'error', message: error.message };
    }
  }

  function registerHandlers(ipcMain) {
    ipcMain.handle('omp:workspace-tab-state', (event, scope, ...extra) => {
      trusted(event);
      return extra.length ? stale() : bindWorkspace(event, scope);
    });
    ipcMain.handle('omp:save-workspace-tabs', (event, lease, tabs, active, ...extra) => {
      trusted(event);
      const ok = !extra.length && chatWindows.active === view && workspaceShells.save(contents, lease, tabs, active);
      const workspaceKey = previousWorkspace?.key;
      if (ok && workspaceKey && browserTabStore) {
        const hasBrowser = Array.isArray(tabs) && tabs.some(tab => tab?.kind === 'browser');
        if (!hasBrowser) void browserTabStore.remove(workspaceKey);
        else void browserTabStore.get(workspaceKey).then(prev =>
          browserTabStore.set(workspaceKey, { open: true, active: active === 'browser', url: prev?.url || '' }));
      }
      return ok;
    });
    registerInlineHandlers({ipc:ipcMain, trusted, host:inlineHost,
      confirm: async () => (await workspaceMessageBox({
        type:'question', title:'Start composer dictation', message:'Use the microphone for this draft?',
        detail:'OMP resolves the speech provider from this profile (OMP local, OpenRouter, or an opted-in Codex bridge) and may use a fallback. Audio may leave this device. Desktop cannot verify which model handles this recording. Text goes into the draft only.',
        buttons:['Cancel','Start dictation'], defaultId:0, cancelId:0, noLink:true,
      })).response === 1,
      bind(event,owner) {
        const writer = connection, session = writer?.target?.id, frame = event.senderFrame;
        const targetPath = writer?.target?.path;
        const current = () => !!writer && !!session && generation === owner && connection === writer &&
          chatWindows.active === view && !releasingProfile && !switching && !setupProcess &&
          !compatibilityShown && !terminalSurface && !writer.closed && !writer.stopping && !writer.failure &&
          !writer.proposed && writer.validated && writer.verifiedRevision === writer.revision &&
          writer.target?.id === session && writer.target?.path === targetPath && mainWindow && !mainWindow.isDestroyed() &&
          !contents.isDestroyed() && contents.mainFrame === frame && frame.url === pageUrl;
        const ready = () => writer.mode !== 'startup' && writer.surface !== 'interactive' && writer.validated &&
          writer.decoder?.version === 2 && writer.dailyWire && !writer.checking &&
          writer.verifiedRevision === writer.revision && !writer.activeTurn && !writer.dialogWaiting &&
          typeof writer.startDictation === 'function' && typeof writer.stopDictation === 'function' &&
          typeof writer.dictationIdle === 'function';
        return {owner, writer, session, view, current, ready,
          reset: message => {
            if (!contents.isDestroyed() && contents.mainFrame === frame && frame.url === pageUrl)
              contents.send('omp:inline-dictation-event', {owner, id:message.id, kind:'error', code:'changed'});
          },
          send: message => { if (current()) contents.send('omp:inline-dictation-event', {owner, ...message}); }};
      },
    });
    // App-wide preferences never start a writer or grant media access.
    ipcMain.handle('omp:live-preferences-read', (event, ...extra) => {
      trusted(event);
      if (extra.length || !callHost) return stale();
      return callHost.readPreferences();
    });
    ipcMain.handle('omp:live-preference-set', async (event, name, value, ...extra) => {
      trusted(event);
      const valid = (name === 'preferredVoiceService' && (value === 'omp' || value === 'gemini')) ||
        (name === 'shortcut' && ['off', 'Ctrl+Space', 'Ctrl+Shift+Space'].includes(value)) ||
        (name === 'useXwayland' && typeof value === 'boolean');
      if (extra.length || !valid || !callHost) return stale();
      const result = await callHost.setPreference(name, value);
      trusted(event);
      return result;
    });
    ipcMain.handle('omp:live-assistant-open', async (event, owner, ...extra) => {
      trusted(event);
      if (extra.length || !Number.isSafeInteger(owner)) return stale();
      return withChatWriter(event, owner, async writer => {
        if (owner !== generation || connection !== writer || chatWindows.active !== view) return stale();
        if (switching || setupProcess || compatibilityShown || terminalSurface) {
          return { status: 'unavailable', message: 'Close interactive OMP or setup before opening the Live assistant.' };
        }
        if (writer.mode === 'startup' || writer.surface === 'interactive' || !writer.validated ||
            writer.decoder?.version !== 2 || !writer.dailyWire) {
          return { status: 'unavailable', message: 'OMP Live requires a verified connected RPC v2 chat.' };
        }
        if (writer.checking || writer.verifiedRevision !== writer.revision) {
          return { status: 'unavailable', message: 'Wait for the OMP writer identity to be verified.' };
        }
        if (writer.proposed) {
          return { status: 'unavailable', message: 'Accept or decline the verified continuation before opening the Live assistant.' };
        }
        if (writer.activeTurn || writer.dialogWaiting) {
          return { status: 'unavailable', message: 'Wait for the current reply or OMP dialog to settle before opening the Live assistant.' };
        }
        if (!writer.target?.id || !mainWindow || mainWindow.isDestroyed() || contents.isDestroyed() ||
            contents.mainFrame.url !== pageUrl) return stale();
        if (!callHost) return { status: 'unavailable', message: 'The Live assistant is unavailable on this Desktop.' };
        const sessionId = writer.target.id;
        const binding = {
          view, contents, generation: owner, writer, sessionId,
          current: () => connection === writer && owner === generation && chatWindows.active === view &&
            !writer.stopping && !writer.closed && !writer.failure && !writer.proposed &&
            !switching && !setupProcess && Boolean(mainWindow) && !mainWindow.isDestroyed() &&
            !contents.isDestroyed() && contents.mainFrame.url === pageUrl && writer.target?.id === sessionId,
          computerWriter: activeComputerUseWriter,
          abort: async callId => {
            const result = await abortWriterTurn(writer, callId);
            if (owner === generation && contents && !contents.isDestroyed() && contents.mainFrame.url === pageUrl) {
              try { contents.send('omp:live-assistant-abort', { generation: owner, result }); } catch { /* ignore */ }
            }
            return result;
          },
          showMain: () => showMainWindow(),
          chooseModel: () => {
            if (!binding.current() || writer.checking || writer.verifiedRevision !== writer.revision) return false;
            showMainWindow();
            if (!binding.current()) return false;
            contents.send('omp:live-assistant-choose-model', { generation: owner });
            return true;
          },
        };
        if (inlineHost.busy()) return { status:'busy', message:'Finish or cancel composer dictation first.' };
        callBindings.set(writer, binding);
        ++openingLiveCount;
        let result;
        try { result = await callHost.open(binding); } finally { --openingLiveCount; }
        if (result?.status !== 'ready') callBindings.delete(writer);
        return result;
      });
    });
    ipcMain.handle('omp:live-assistant-stop', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      if (!connection || !callHost?.owns(connection)) return { status: 'idle' };
      return callHost.stop();
    });
    ipcMain.handle('omp:open-workspace-terminal', (event, lease, ...extra) => {
      trusted(event);
      return extra.length ? stale() : workspaceShells.open(contents, lease);
    });
    ipcMain.handle('omp:workspace-browser-open', (event, lease, ...extra) => {
      trusted(event);
      return extra.length || !workspaceBrowsers ? stale() : workspaceBrowsers.open(contents, lease);
    });
    ipcMain.handle('omp:workspace-browser-navigate', (event, lease, url, ...extra) => {
      trusted(event);
      return extra.length || !workspaceBrowsers ? stale() : workspaceBrowsers.navigate(contents, lease, url);
    });
    ipcMain.handle('omp:workspace-browser-control', async (event, lease, instance, action, ...extra) => {
      trusted(event);
      if (extra.length || !workspaceBrowsers) return stale();
      if (action === 'external') {
        const url = workspaceBrowsers.currentUrl(contents, lease, instance);
        if (!url) return stale();
        try { await shell.openExternal(url); return { status: 'opened' }; }
        catch { return { status: 'unavailable', message: 'Could not open this URL externally.' }; }
      }
      return workspaceBrowsers.control(contents, lease, instance, action);
    });
    ipcMain.handle('omp:workspace-browser-layout', (event, lease, instance, bounds, ...extra) => {
      trusted(event);
      return extra.length || !workspaceBrowsers ? stale() : workspaceBrowsers.layout(contents, lease, instance, bounds);
    });
    ipcMain.handle('omp:workspace-browser-close', (event, lease, instance, ...extra) => {
      trusted(event);
      const res = extra.length || !workspaceBrowsers ? stale() : workspaceBrowsers.close(contents, lease, instance);
      if (res?.status === 'closed' && previousWorkspace?.key) void browserTabStore?.remove(previousWorkspace.key);
      return res;
    });
    ipcMain.handle('omp:browser-skill-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        const scope = await resolveMetadataScope({
          cwd: project,
          profile: catalog.currentScope()?.request.profile,
          env: process.env,
          version: selectedVersion,
        });
        return await getBrowserSkillStatus(scope?.agentConfig?.root);
      } catch {
        return { status: 'unavailable', enabled: false, managed: false, message: 'Could not resolve the active OMP profile.' };
      }
    });
    ipcMain.handle('omp:set-browser-skill-enabled', async (event, enabled, ...extra) => {
      trusted(event);
      if (extra.length || typeof enabled !== 'boolean') return stale();
      let agentDir;
      try {
        const scope = await resolveMetadataScope({
          cwd: project,
          profile: catalog.currentScope()?.request.profile,
          env: process.env,
          version: selectedVersion,
        });
        agentDir = scope?.agentConfig?.root;
      } catch {}
      if (!agentDir) return { status: 'unavailable', enabled: false, managed: false, message: 'Could not resolve the active OMP profile.' };
      const { response } = await workspaceMessageBox({
        type: 'question',
        title: enabled ? 'Enable Browser Use skill' : 'Disable Browser Use skill',
        message: enabled
          ? 'Install the browser-use skill in your active OMP profile?'
          : 'Remove the desktop-managed browser-use skill from your active OMP profile?',
        detail: enabled
          ? `Installs ${path.join(agentDir, 'skills', 'browser-use', 'SKILL.md')} and lets OMP control the embedded Browser tab for new tool-enabled chats.`
          : `Removes ${path.join(agentDir, 'skills', 'browser-use')} and revokes agent browser bridge sessions.`,
        buttons: ['Cancel', enabled ? 'Enable Browser Use' : 'Disable Browser Use'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (response !== 1) return { status: 'canceled' };
      const result = await setBrowserSkillEnabled(agentDir, enabled);
      if (!enabled) browserBridge?.revokeAll();
      return result;
    });
    ipcMain.handle('omp:list-profiles', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        const res = await listOmpProfiles({ env: process.env });
        return { status: 'ready', ...res };
      } catch {
        return { status: 'unavailable', profiles: [], security: { name: 'security', status: 'needs-setup', installed: false, hasAgentDb: false } };
      }
    });
    ipcMain.handle('omp:audit-profile-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        const security = await getSecurityProfileStatus({ env: process.env });
        return { status: 'ready', security };
      } catch {
        return { status: 'unavailable', message: 'Could not inspect the security profile.' };
      }
    });
    ipcMain.handle('omp:audit-setup-security-profile', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        return await setupSecurityProfile({ env: process.env });
      } catch (err) {
        return { ok: false, status: 'error', message: err?.message || 'Could not set up the security profile.' };
      }
    });
    ipcMain.handle('omp:audit-remove-security-plugin', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        return await removeSecurityPlugin({ env: process.env });
      } catch (err) {
        return { ok: false, status: 'error', message: err?.message || 'Could not remove the Web3 audit plugin.' };
      }
    });
    function activeAuditCwd() {
      const row = connection?.target || catalog.currentScope()?.byHandle.get(highlightedHandle) || requestedJournal;
      if (typeof row?.cwd === 'string' && path.isAbsolute(row.cwd)) return row.cwd;
      return project;
    }
    ipcMain.handle('omp:audit-generation', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd) return stale();
      try { return {status:'ready', cwd, ...await auditUi.readRefreshMarker(cwd)}; }
      catch { return {status:'error', message:'Audit state is unavailable.'}; }
    });
    ipcMain.handle('omp:audit-inspect', async (event, ...extra) => {
      trusted(event);
      if (extra.length > 1) return stale();
      const cwd = activeAuditCwd();
      if (!cwd) return { status: 'unavailable', message: 'No project directory selected.' };
      try {
        const [view, tools, workspace, security] = await Promise.all([
          auditUi.readState(cwd), detectWeb3Tools(process.env), detectSolidityWorkspace(cwd),
          getSecurityProfileStatus({ env: process.env }),
        ]);
        return {
          status: 'ready', cwd, ...view,
          tools,
          workspace,
          security,
        };
      } catch (err) {
        return { status: 'unavailable', message: err?.message || 'Could not inspect audit workspace.' };
      }
    });
    ipcMain.handle('omp:audit-save-scope', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || typeof request !== 'object') return stale();
      try {
        if ('cwd' in request && request.cwd !== cwd) return stale();
        const saved = await auditUi.approveScope(cwd, request.scope || request, 'desktop-human', request.expectedScopeRevision);
        return {status:'ready', ...saved};
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not save audit scope.' };
      }
    });
    ipcMain.handle('omp:audit-run-slither', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length > 1 || !cwd) return stale();
      try {
        const result = await staticRuns.run(signal => auditUi.runLegacySlither(cwd, {}, {signal}));
        const { findings } = await readAuditFindings(cwd);
        return { ...result, status:result.ok ? 'ready':'error', message:result.error, findings };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Slither execution failed.' };
      }
    });
    auditUi.registerStaticIpc({ipcMain, trusted, activeAuditCwd, stale, staticRuns});
    ipcMain.handle('omp:audit-cite-check', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || typeof request !== 'object') return stale();
      try {
        const { findings } = await readAuditFindings(cwd);
        const existing = request.findingId ? findings.find(f => f.id === request.findingId) : null;
        const file = request.file || existing?.file;
        const line = request.line ?? existing?.line ?? 1;
        if (!file) return { status: 'error', message: 'No file path on this finding to cite-check.' };
        const result = await citeCheckFinding(cwd, { file, line, claimedGuard: request.claimedGuard || '' });
        let locationMismatch = false;
        let expectedLocation = null;
        if (existing) {
          const reqFile = normalizeAuditRelPath(file, cwd);
          const storedFile = normalizeAuditRelPath(existing.file || '', cwd);
          const reqLine = Math.max(0, Math.floor(Number(line) || 0));
          const storedLine = Math.max(0, Math.floor(Number(existing.line) || 0));
          const fileMatches = Boolean(storedFile) && reqFile === storedFile;
          const lineMatches = storedLine > 0 && reqLine === storedLine;
          if (!fileMatches || !lineMatches) {
            locationMismatch = true;
            expectedLocation = `${storedFile}${storedLine ? `:${storedLine}` : ''}`;
          } else {
            await postAuditLead(cwd, {
              id: existing.id, expectedRowVersion: request.expectedRowVersion ?? existing.rowVersion,
              title: existing.title,
              file: existing.file,
              line: existing.line,
              vulnClass: existing.vulnClass,
              enclosing: result.enclosing,
              citeCheck: result,
              provenance: result.verified && existing.provenance === 'hypothesis' ? 'source-anchored' : existing.provenance,
              incrementSmoke: false,
            });
          }
        }
        const payload = locationMismatch
          ? { ...result, locationMismatch: true, findingNotUpdated: true, expectedLocation }
          : result;
        const refreshed = await readAuditFindings(cwd);
        return { status: 'ready', result: payload, findings: refreshed.findings };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Cite-check failed.' };
      }
    });
    ipcMain.handle('omp:audit-run-poc', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || typeof request !== 'object') return stale();
      try {
        const { scope } = await readAuditScope(cwd);
        const result = await runForgePoc(cwd, {
          testPath: request.testPath,
          testName: request.testName,
          forkUrl: request.forkUrl || scope.forkUrl || '',
          forkBlock: request.forkBlock ?? scope.forkBlock ?? null,
        }, { env: process.env });
        if (request.findingId) {
          const { findings } = await readAuditFindings(cwd);
          const existing = findings.find(f => f.id === request.findingId);
          if (existing) {
            await postAuditLead(cwd, {
              id: existing.id,
              title: existing.title,
              file: existing.file,
              line: existing.line,
              vulnClass: existing.vulnClass,
              provenance: result.passed ? 'poc-proven' : (result.ok ? 'poc-compiled' : existing.provenance),
              internalEvidence: true,
              poc: {
                testPath: request.testPath || existing.poc?.testPath || '',
                testName: request.testName || existing.poc?.testName || '',
                command: result.command,
                passed: result.passed,
                output: result.output,
                ranAt: result.ranAt,
              },
              incrementSmoke: false,
            });
          }
        }
        const refreshed = await readAuditFindings(cwd);
        return { status: 'ready', result, findings: refreshed.findings };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Forge PoC execution failed.' };
      }
    });
    ipcMain.handle('omp:audit-export-report', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || typeof request !== 'object') return stale();
      try {
        const [{ scope }, { findings }] = await Promise.all([readAuditScope(cwd), readAuditFindings(cwd)]);
        const finding = findings.find(f => f.id === request.findingId);
        if (!finding) return { status: 'error', message: 'Finding not found.' };
        const exported = await exportBountyReport(cwd, finding, scope, request.format || scope.platform || 'immunefi');
        return { status: 'ready', ...exported };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Report export failed.' };
      }
    });
    ipcMain.handle('omp:audit-recon-status', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length > 1 || !cwd) return stale();
      try {
        const reconStatus = await getReconStatus(cwd);
        return { status: 'ready', cwd, reconStatus };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not inspect Recon status.' };
      }
    });
    ipcMain.handle('omp:audit-recon-get', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd) return stale();
      try {
        const payload = request && typeof request === 'object' ? request : {};
        const result = await getReconSection(cwd, payload);
        return { status: 'ready', result };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not read Recon snapshot.' };
      }
    });
    ipcMain.handle('omp:audit-recon-save', async (event, request, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd || !request || typeof request !== 'object' || Array.isArray(request)) return stale();
      try {
        const result = await saveReconSnapshot(cwd, request);
        if (result.ok === false) {
          return {
            status: 'error',
            message: Array.isArray(result.errors) && result.errors.length
              ? result.errors.join('; ')
              : 'Invalid Recon snapshot.',
            result,
          };
        }
        return { status: 'ready', result };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not save Recon snapshot.' };
      }
    });
    ipcMain.handle('omp:audit-hunt-status', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd) return stale();
      try {
        return { status: 'ready', result: await getHuntStatus(cwd) };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not inspect hunt status.' };
      }
    });
    ipcMain.handle('omp:audit-hunt-start', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd) return stale();
      try {
        const started = await startHunt(cwd, { approvedBy: 'desktop-ui', surface: 'desktop' });
        const status = await getHuntStatus(cwd);
        return {
          status: 'ready',
          result: {
            ...status,
            prompt: started.prompt,
            reused: started.reused,
            huntStatus: status.state,
            runId: status.runId || started.hunt?.runId || null,
          },
        };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not start Stage 2 hunt.' };
      }
    });
    ipcMain.handle('omp:audit-hunt-cancel', async (event, ...extra) => {
      trusted(event);
      const cwd = activeAuditCwd();
      if (extra.length || !cwd) return stale();
      try {
        const status = await cancelHunt(cwd, { approvedBy: 'desktop-ui', surface: 'desktop' });
        return { status: 'ready', result: status };
      } catch (err) {
        return { status: 'error', message: err?.message || 'Could not cancel Stage 2 hunt.' };
      }
    });
    ipcMain.handle('omp:audit-server-start', async (event, profile, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      const cwd = activeAuditCwd();
      if (!cwd) return { status: 'unavailable', message: 'Open a project folder first to launch the Web3 Audit War Room.' };
      const profileName = typeof profile === 'string' && profile.trim()
        ? profile.trim()
        : (profile && typeof profile === 'object' && profile.mode === 'named' && profile.name ? profile.name : 'security');
      const owner = generation;
      const current = auditWarroomServer?.getState();
      if (current?.running && current.cwd === cwd && current.profile === profileName) {
        broadcastAuditServerState();
        return { status: 'ready', url: current.url, port: current.port, cwd: current.cwd };
      }
      await stopAuditWarroomServer();
      try {
        const srv = createAuditWarroomServer({
          cwd,
          profile: profileName,
          env: process.env,
          onDispatchPrompt: payload => {
            if (!contents.isDestroyed()) contents.send('omp:audit-warroom-prompt', payload);
          },
          onOpenExternal: targetUrl => {
            if (typeof targetUrl === 'string' && targetUrl.startsWith('http://127.0.0.1:')) {
              void shell.openExternal(targetUrl);
            }
          },
          onRequestStop: () => {
            void stopAuditWarroomServer();
          },
        });
        const started = await srv.start();
        if (owner !== generation) { await srv.stop(); return stale(); }
        auditWarroomServer = srv;
        broadcastAuditServerState();
        return { status: 'ready', url: started.url, port: started.port, cwd: started.cwd };
      } catch (err) {
        await stopAuditWarroomServer();
        return { status: 'error', message: err?.message || 'Could not start Web3 Audit War Room server.' };
      }
    });
    ipcMain.handle('omp:audit-server-stop', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      await stopAuditWarroomServer();
      return { status: 'stopped' };
    });
    ipcMain.handle('omp:audit-server-status', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      const activeSrv = auditWarroomServer || assistantAudit?.server;
      const st = activeSrv ? activeSrv.getState() : { running: false };
      return st.running ? { running: true, url: st.url, port: st.port, cwd: st.cwd } : { running: false };
    });
    ipcMain.handle('omp:browser-prefs', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        browserPrefs = await getBrowserPrefs(app.getPath('userData'));
        return { status: 'ready', ...browserPrefs };
      } catch {
        return { status: 'ready', ...browserPrefs };
      }
    });
    ipcMain.handle('omp:update-browser-prefs', async (event, patch, ...extra) => {
      trusted(event);
      if (extra.length || !patch || typeof patch !== 'object' || Array.isArray(patch)) return stale();
      try {
        browserPrefs = await updateBrowserPrefs(app.getPath('userData'), patch);
        return { status: 'ready', ...browserPrefs };
      } catch {
        return { status: 'unavailable', ...browserPrefs, message: 'Could not save browser preferences.' };
      }
    });
    ipcMain.handle('omp:set-browser-persist', async (event, persist, ...extra) => {
      trusted(event);
      if (extra.length || typeof persist !== 'boolean') return stale();
      try {
        browserPrefs = await setBrowserPersist(app.getPath('userData'), persist);
        return { status: 'ready', ...browserPrefs };
      } catch {
        return { status: 'unavailable', ...browserPrefs, message: 'Could not save browser persistence preference.' };
      }
    });
    ipcMain.handle('omp:clear-browser-data', async (event, kind = 'all', ...extra) => {
      trusted(event);
      const allowed = new Set(['all', 'cookies', 'site-data', 'cache']);
      const scope = allowed.has(kind) ? kind : 'all';
      if (extra.length) return stale();
      const labels = {
        all: ['Clear all browsing data', 'Clear all saved cookies, logins, site storage, and cache for the embedded browser?'],
        cookies: ['Clear cookies', 'Clear all saved cookies and logins for the embedded browser?'],
        'site-data': ['Clear site data', 'Clear localStorage, IndexedDB, and site data for the embedded browser?'],
        cache: ['Clear cached files', 'Clear cached images and files for the embedded browser?'],
      };
      const [title, message] = labels[scope];
      const { response } = await workspaceMessageBox({
        type: 'warning',
        title,
        message,
        detail: 'This clears only OMP Desktop’s embedded browser storage, not your external browser or OMP data.',
        buttons: ['Cancel', title],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      });
      if (response !== 1) return { status: 'canceled' };
      try {
        await clearPersistentBrowserData(scope);
        return { status: 'cleared', message: `${title} completed.` };
      } catch {
        return { status: 'unavailable', message: 'Could not clear embedded browser data.' };
      }
    });
    ipcMain.handle('omp:layout-workspace-terminal', (event, lease, instance, bounds, ...extra) => {
      trusted(event);
      return extra.length ? stale() : workspaceShells.layout(contents, lease, instance, bounds);
    });
    ipcMain.handle('omp:close-workspace-terminal', (event, lease, instance, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      return workspaceShells.close(contents, lease, instance, async () => {
        const { response } = await workspaceMessageBox({
          type: 'warning', title: 'Close terminal', message: 'Closing this terminal stops its shell and attached jobs.',
          buttons: ['Cancel', 'Close terminal'], defaultId: 0, cancelId: 0, noLink: true,
        });
        return response === 1;
      });
    });
    ipcMain.handle('omp:navigation-target', event => {
      trusted(event);
      if (!navigation) return null;
      const { id, newChat, cwd, profile, assistantBootstrap } = navigation;
      navigation = undefined;
      return {
        ...(id ? { id } : { newChat }),
        cwd,
        profile,
        ...(assistantBootstrap ? { assistantBootstrap: true } : {}),
        canReturn: chatWindows.size > 1 && !chatWindows.isNeverPresented?.(view),
      };
    });
    ipcMain.handle('omp:leave-profile', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      const res = await chatWindows.leaveProfile(view);
      if (res?.status === 'released') codexDotHost?.resetProfile?.();
      return res;
    });
    ipcMain.handle('omp:return-workspace', event => {
      trusted(event);
      return chatWindows.back(view);
    });
    ipcMain.handle('omp:route-chat', async (event, request) => {
      trusted(event);
      if (!request || typeof request !== 'object' || setupProcess || switching ||
          Object.keys(request).some(key => !['handle', 'newChat', 'folderToken', 'retain'].includes(key)) ||
          (request.retain !== undefined && typeof request.retain !== 'boolean')) return stale();
      const before = generation, writer = connection;
      // With one idle workspace there's nothing to reattach. Normal selection
      // will verify the catalog handle; don't scan the profile twice.
      if (chatWindows.size === 1 && !request.retain && !await hasOngoingWork(writer)) return { status: 'local' };
      let target;
      if (isHandle(request.handle) && request.newChat === undefined && request.folderToken === undefined) {
        const row = await catalog.resolve(request.handle);
        if (row.status !== 'ready') return row;
        target = { ...row, executable: selectedExecutable };
      } else if (request.newChat === true && request.handle === undefined) {
        const folder = request.folderToken === undefined ? null : proposedFolder;
        if (request.folderToken !== undefined && (!folder || folder.token !== request.folderToken)) return stale();
        const cwd = folder ? await fs.realpath(folder.path) : project;
        if (folder && (folder !== proposedFolder || !(await fs.stat(cwd)).isDirectory())) return stale();
        target = { newChat: true, executable: selectedExecutable, cwd,
          profile: catalog.currentScope()?.request.profile ?? writer?.effectiveProfile ?? { mode: 'inherited' } };
      } else return stale();
      trusted(event);
      if (before !== generation || writer !== connection) return stale();
      const retain = Boolean(writer && (request.retain || await hasOngoingWork(writer)));
      if (before !== generation || writer !== connection) return stale();
      if (retain && assistantHost?.isGranted?.()) {
        const current = currentScopeInfo(), grantEpoch = assistantHost.getEpoch();
        try {
          const destination = await resolveMetadataScope({
            cwd: target.cwd, profile: target.profile, version: selectedVersion, env: process.env,
          });
          if (before !== generation || writer !== connection || chatWindows.active !== view) return stale();
          if (assistantHost.isGranted() && grantEpoch === assistantHost.getEpoch()) {
            // target is constructed above from trusted catalog/native selection.
            // Never accept a renderer-provided scope or destination identity.
            target.assistantScopeBootstrap = createAssistantScopeBootstrap(current, selectedExecutable, destination, target.cwd, grantEpoch);
          }
        } catch { /* An unknown destination cannot preserve an active grant. */ }
      }
      return chatWindows.route(view, target, retain, createWorkspace);
    });
    ipcMain.handle('omp:start-setup', async (event, request) => {
      trusted(event);
      if (connection || setupProcess || !selectedExecutable || !supportsNativeDesktopFeatures(selectedVersion) ||
          !request || Object.keys(request).some(key => !['profile', 'kind'].includes(key)) ||
          (request.kind && request.kind !== 'providers')) return stale();
      let args;
      try { args = [...profileArgs(request.profile), ...(request.kind === 'providers' ? ['--no-session', '--no-tools'] : ['setup'])]; }
      catch { return stale(); }
      const owner = generation;
      const holder = { transport: null, pending: [] };
      setupProcess = holder;
      workspaceShells.suspend(contents);
      try {
        holder.surface = terminalSurface = createTerminalSurface({
          window: mainWindow,
          onInput: data => { if (setupProcess === holder) holder.transport?.write(data); },
          onResize: (cols, rows) => { if (setupProcess === holder) holder.transport?.resize(cols, rows); },
        });
        await terminalSurface.ready;
        if (setupProcess !== holder || owner !== generation) return stale();
        holder.starting = createPtyTransport({
          executable: selectedExecutable, cwd: project, args,
          env: { ...process.env, OMP_DESKTOP_COMPUTER_USE: 'managed' }, rows: 28, cols: 90,
        });
        holder.transport = await holder.starting;
        if (setupProcess !== holder || owner !== generation) throw new Error('Setup scope changed.');
        const streams = [holder.transport.stdout, holder.transport.stderr];
        const flush = () => {
          if (setupProcess !== holder) return;
          while (holder.pending.length && terminalSurface?.write(holder.pending[0])) holder.pending.shift();
          if (!holder.pending.length) streams.forEach(stream => stream.resume());
        };
        terminalSurface.onDrain(flush);
        for (const stream of streams) stream.on('data', data => {
          if (setupProcess !== holder) return;
          if (holder.pending.length || !terminalSurface?.write(data)) {
            holder.pending.push(Buffer.from(data));
            stream.pause();
          }
        });
        void holder.transport.exited.then(() => {
          if (setupProcess !== holder) return;
          setupProcess = undefined;
          terminalSurface?.dispose();
          terminalSurface = undefined;
          contents?.send('omp:setup-closed', { generation: owner });
        });
        const { width, height } = mainWindow.contentView.getBounds();
        terminalSurface.show({ x: 0, y: 54, width, height: height - 54 });
        return { status: 'ready' };
      } catch {
        if (setupProcess === holder) setupProcess = undefined;
        await holder.transport?.close().catch(() => {});
        holder.surface?.dispose();
        if (terminalSurface === holder.surface) terminalSurface = undefined;
        return { status: 'unavailable', message: 'OMP setup could not open in this window.' };
      }
    });
    ipcMain.handle('omp:stop-setup', async event => {
      trusted(event);
      if (!setupProcess) return stale();
      const holder = setupProcess;
      setupProcess = undefined;
      await holder.transport?.close();
      terminalSurface?.dispose();
      terminalSurface = undefined;
      return { status: 'closed' };
    });
    ipcMain.handle('omp:detect', async (event) => {
      trusted(event);
      if (connection?.stopping) await connection.stop();
      trusted(event);
      if (connection || setupProcess) return { status: 'error', message: 'Close OMP before changing the executable.' };
      const revision = generation;
      const pending = initialDetection;
      initialDetection = null;
      let result;
      if (initialTarget?.executable && bootPending) {
        result = await probe(initialTarget.executable);
      } else if (bootPending && !initialTarget?.executable && pending && pending.generation === revision) {
        result = (await pending.promise) || await detect();
      } else {
        result = await detect();
      }
      trusted(event);
      if (revision !== generation || connection || setupProcess) return stale();
      invalidateScope();
      selectedVersion = result.version;
      selectedExecutable = result.status === 'ready' ? result.path : undefined;
      return detectionResult(result);
    });
    ipcMain.handle('omp:startup-eligibility', async (event, request) => {
      trusted(event);
      if (!request || Object.keys(request).some(key => key !== 'profile') || !request.profile) return stale();
      try { profileArgs(request.profile); }
      catch { return stale(); }
      const owner = generation;
      try {
        const result = await settingsFor(request.profile).eligibility();
        return owner === generation ? result : stale();
      } catch {
        return { status: 'unknown', setupVersion: null, requiredSteps: [], skip: false, modelAvailable: null };
      }
    });
    ipcMain.handle('omp:settings-manifest', event => { trusted(event); return settingsManifest; });
    ipcMain.handle('omp:codex-dictation-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !codexDictationBridge) {
        return { available: false, status: 'unavailable', message: 'Codex Desktop dictation bridge is not running.', model: 'omp-codex-dictation/codex-dictation' };
      }
      return codexDictationBridge.status();
    });
    ipcMain.handle('omp:codex-dot-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost) return stale();
      return codexDotHost.status();
    });
    ipcMain.handle('omp:codex-dot-set-enabled', async (event, enabled, ...extra) => {
      trusted(event);
      if (extra.length || typeof enabled !== 'boolean' || !codexDotHost || chatWindows.active !== view) return stale();
      return codexDotHost.setEnabled(enabled);
    });
    ipcMain.handle('omp:codex-dot-set-persist', async (event, persist, ...extra) => {
      trusted(event);
      if (extra.length || typeof persist !== 'boolean' || !codexDotHost || chatWindows.active !== view) return stale();
      return codexDotHost.setPersistSession(persist);
    });
    ipcMain.handle('omp:codex-dot-open', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost || chatWindows.active !== view) return stale();
      workspaceShells?.suspend(contents);
      workspaceBrowsers?.suspend(contents);
      return codexDotHost.open(contents);
    });
    ipcMain.handle('omp:codex-dot-hide', (event, deactivate = false, ...extra) => {
      trusted(event);
      if (extra.length || typeof deactivate !== 'boolean' || !codexDotHost) return stale();
      if (!codexDotHost.ownsWorkspace(contents)) {
        if (deactivate && chatWindows.active === view) releaseDeferredModals();
        return { status: 'hidden' };
      }
      const result = codexDotHost.hide({ deactivate });
      if (deactivate) releaseDeferredModals();
      if (deactivate && !nativeOverlays) {
        workspaceShells?.relayout(contents);
        workspaceBrowsers?.relayout(contents);
      }
      return result;
    });
    ipcMain.handle('omp:codex-dot-layout', async (event, bounds, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost) return stale();
      if (!codexDotHost.ownsWorkspace(contents) || chatWindows.active !== view) return { status: 'hidden' };
      if (nativeOverlays || compatibilityShown || setupProcess) {
        codexDotHost.hide({ deactivate: false });
        return { status: 'hidden' };
      }
      return codexDotHost.layout(contents, bounds);
    });
    ipcMain.handle('omp:codex-dot-control', async (event, action, ...extra) => {
      trusted(event);
      if (extra.length || typeof action !== 'string' || !codexDotHost) return stale();
      if (!codexDotHost.ownsWorkspace(contents) || chatWindows.active !== view) return stale();
      return codexDotHost.control(action);
    });
    ipcMain.handle('omp:codex-dot-clear-session', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost || chatWindows.active !== view) return stale();
      return codexDotHost.clearSession();
    });
    ipcMain.handle('omp:codex-dot-remote-status', async (event, includeDot = false, ...extra) => {
      trusted(event);
      if (extra.length || typeof includeDot !== 'boolean' || !codexDotHost) return stale();
      return codexDotHost.remoteStatus({ includeDot });
    });
    ipcMain.handle('omp:codex-dot-remote-action', async (event, action, ...extra) => {
      trusted(event);
      if (extra.length || typeof action !== 'string' || !codexDotHost || chatWindows.active !== view) return stale();
      return codexDotHost.remoteAction(action);
    });
    ipcMain.handle('omp:codex-dot-computer-action', async (event, action, payload = null, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost || chatWindows.active !== view) return stale();
      if (action === 'revoke') {
        if (payload !== null) return stale();
        return codexDotHost.computerAction('revoke', null);
      }
      if (action === 'grant') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return stale();
        const keys = Object.keys(payload);
        if (keys.length !== 2 || !keys.includes('mode') || !keys.includes('target')) return stale();
        if ((payload.mode !== 'session' && payload.mode !== 'always') ||
            (payload.target !== 'current' && payload.target !== 'private')) return stale();
        return codexDotHost.computerAction('grant', { mode: payload.mode, target: payload.target });
      }
      return stale();
    });
    ipcMain.handle('omp:codex-dot-computer-preview', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !codexDotHost || chatWindows.active !== view) return stale();
      return codexDotHost.computerPreview();
    });
    ipcMain.handle('omp:assistant-snapshot', (event, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost) return stale();
      return assistantHost.snapshot(profileScopeKey());
    });
    ipcMain.handle('omp:assistant-grant', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost || chatWindows.active !== view) return stale();
      if (!request || typeof request !== 'object' || Array.isArray(request) ||
          Object.keys(request).some(k => k !== 'mode' && k !== 'customWorkspaces')) return stale();
      const mode = request.mode === 'remember' ? 'remember' : 'session';
      const customWorkspaces = Array.isArray(request.customWorkspaces) ? request.customWorkspaces.filter(v => typeof v === 'string').slice(0, 32) : [];
      syncAssistantScope();
      const frame = event.senderFrame;
      const owner = generation;
      return assistantHost.grant({
        providerId: 'dot', mode, customWorkspaces,
        current: () => !contents.isDestroyed() && contents.mainFrame === frame &&
          chatWindows.active === view && generation === owner && !releasingProfile && !switching,
      });
    });
    ipcMain.handle('omp:assistant-revoke', async (event, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost || chatWindows.active !== view) return stale();
      return assistantHost.revoke('OMP access revoked by user.', { forget: true });
    });
    ipcMain.handle('omp:assistant-reveal', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost || chatWindows.active !== view) return { status: 'unavailable' };
      if (!request || typeof request !== 'object' || Array.isArray(request) ||
          typeof request.id !== 'string' || !Number.isInteger(request.revision)) return { status: 'stale' };
      const surface = ['chat', 'audit', 'browser', 'embedded-browser', 'terminal'].includes(request.surface) ? request.surface : 'chat';
      const res = await assistantHost.reveal({
        fromView: view,
        id: request.id,
        revision: request.revision,
        surface,
        expectedScopeKey: profileScopeKey(),
      });
      if (res?.status === 'revealed') {
        codexDotHost?.releaseWorkspace?.(contents);
        assistantWorkspaces?.onViewActivated?.(chatWindows.active);
      }
      return res;
    });
    ipcMain.handle('omp:assistant-stop', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost || chatWindows.active !== view) return { status: 'unavailable' };
      if (!request || typeof request !== 'object' || Array.isArray(request) ||
          typeof request.id !== 'string' || !Number.isInteger(request.revision)) return { status: 'stale' };
      return assistantHost.stopRow({
        id: request.id,
        revision: request.revision,
        expectedScopeKey: profileScopeKey(),
      });
    });
    ipcMain.handle('omp:assistant-prepared', (event, reply, ...extra) => {
      trusted(event);
      if (extra.length || !reply || typeof reply !== 'object' || typeof reply.ticket !== 'string') return false;
      const pending = pendingPrepareTickets.get(reply.ticket);
      if (!pending || !pending.current()) return false;
      const status = ['ready', 'busy', 'unavailable'].includes(reply.status) ? reply.status : 'unavailable';
      pending.resolve({ status, ...(typeof reply.message === 'string' ? { message: reply.message } : {}) });
      return true;
    });
    ipcMain.handle('omp:assistant-ready', (event, ...extra) => {
      trusted(event);
      if (extra.length) return false;
      assistantDocReady = true;
      while (assistantPrepareQueue.length && !contents.isDestroyed()) {
        const next = assistantPrepareQueue.shift();
        contents.send('omp:assistant-prepare', next);
      }
      return true;
    });
    ipcMain.handle('omp:assistant-sync-custom-workspaces', async (event, dirs, ...extra) => {
      trusted(event);
      if (extra.length || !assistantHost || !Array.isArray(dirs)) return false;
      const clean = dirs.filter(d => typeof d === 'string').slice(0, 32);
      await assistantHost.syncCustomWorkspaceCandidates(clean);
      return true;
    });
    ipcMain.handle('omp:assistant-resource-snapshot', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || chatWindows.active !== view || !request || typeof request !== 'object') return { status: 'unavailable' };
      const ws = await resolveWorkspaceIdentity({
        panels,
        request: panels.handle ? { handle: panels.handle } : { handle: undefined },
        writer: connection,
        project,
        acknowledged: writerWorkspaces.get(connection),
        catalogScope: catalog.currentScope(),
        executable: selectedExecutable,
        version: selectedVersion,
        current: () => !releasingProfile && !switching && !contents.isDestroyed(),
      });
      if (!ws?.key) return { status: 'unavailable' };
      if (request.kind === 'terminal') {
        return { status: 'ready', terminal: workspaceShells?.getAssistantShellSnapshot?.(ws.key) || { open: false } };
      }
      if (request.kind === 'browser') {
        return { status: 'ready', browser: workspaceBrowsers?.getAssistantBrowserStatus?.(ws.key) || { open: false } };
      }
      return { status: 'unavailable' };
    });
    ipcMain.on('omp:assistant-browser-input', (event, input) => {
      trusted(event);
      const owner = generation;
      const current = () => chatWindows.active === view && generation === owner && !releasingProfile &&
        !switching && !codexDotHost?.isActive?.() && mainWindow.isVisible() && !mainWindow.isMinimized();
      if (current()) workspaceBrowsers?.inputAssistantBrowser(contents, input, current);
    });
    ipcMain.handle('omp:assistant-browser-layout', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || chatWindows.active !== view || !request || typeof request !== 'object' ||
          !['audit', 'browser'].includes(request.kind)) return { status: 'unavailable' };
      if (request.kind === 'audit') {
        if (request.bounds === null) {
          hideAssistantAudit();
          return { status: 'hidden' };
        }
        const guest = assistantAudit?.guestView;
        const bounds = toSurfaceBounds(contents, request.bounds, mainWindow.contentView.getBounds());
        if (!guest || guest.webContents.isDestroyed() || !bounds || codexDotHost?.isActive?.()) return { status: 'unavailable' };
        guest.setBounds(bounds);
        mainWindow.contentView.addChildView(guest);
        guest.setVisible(true);
        return { status: 'shown' };
      }
      const ws = await resolveWorkspaceIdentity({
        panels,
        request: panels.handle ? { handle: panels.handle } : { handle: undefined },
        writer: connection,
        project,
        acknowledged: writerWorkspaces.get(connection),
        catalogScope: catalog.currentScope(),
        executable: selectedExecutable,
        version: selectedVersion,
        current: () => !releasingProfile && !switching && !contents.isDestroyed(),
      });
      if (!ws?.key || !workspaceBrowsers || chatWindows.active !== view || codexDotHost?.isActive?.()) return { status: 'unavailable' };
      if (request.bounds === null) {
        workspaceBrowsers.hideAssistantView(ws.key);
        return { status: 'hidden' };
      }
      return workspaceBrowsers.layoutAssistantBrowser(contents, ws.key, request.bounds);
    });
    ipcMain.handle('omp:list-settings', (event, request) => settingsAction(event, request, 'read'));
    ipcMain.handle('omp:apply-setting', (event, request) => settingsAction(event, request, 'apply', true));
    ipcMain.handle('omp:role-choices', (event, request) => settingsAction(event, request, 'roles'));
    ipcMain.handle('omp:known-roles', (event, request) => settingsAction(event, request, 'knownRoles'));
    ipcMain.handle('omp:set-role', (event, request) => settingsAction(event, request, 'setRole'));
    ipcMain.handle('omp:open-secret-editor', async (event, request) => {
      trusted(event);
      if (!request || Object.keys(request).some(key => !['profile', 'scope', 'token'].includes(key)) ||
          typeof request.token !== 'string' || request.token.length > 128 ||
          !connection?.settingsEnabled || connection.stopping || !supportsNativeDesktopFeatures(selectedVersion)) return { status: 'unavailable' };
      try { profileArgs(request.profile); }
      catch { return stale(); }
      const owner = generation, writer = connection;
      const adapter = settingsFor(request.profile);
      let info;
      try { info = await adapter.secretEditorInfo({ scope: request.scope, token: request.token }); }
      catch { return { status: 'unavailable' }; }
      if (info?.status !== 'ready' || writer !== connection || owner !== generation) return { status: 'unavailable' };
      return workspaceOverlay(() => openSecretEditor({
        parent: mainWindow, info,
        scopeLabel: request.scope === 'project' ? 'This project' : 'Selected profile · global layer',
        isCurrent: () => writer === connection && owner === generation && !writer.stopping,
        apply: edit => adapter.applySetting({ scope: request.scope, token: request.token, edit }),
      }));
    });
    ipcMain.handle('omp:subscription-usage', async (event, request) => {
      trusted(event);
      const keys = ['profile'];
      if (request && Object.hasOwn(request, 'refresh')) keys.push('refresh');
      const input = providersRequest(request, keys);
      if (!input || (keys.length === 2 && typeof input.refresh !== 'boolean')) return usageUnavailable();
      return readSelectedSubscriptionUsage(input.profile, input.refresh);
    });
    const pluginsHost = createPluginsHost({
      resolveScope: async profile => {
        if (!providersRequest({profile},['profile'])) return null;
        const before = generation;
        const scope = await resolveSettingsScope('global',profile);
        if (before !== generation || switching || setupProcess) return null;
        return { ...scope, profile:scope.effectiveProfile, home:scope.env.HOME || app.getPath('home') };
      },
      helper:unpacked('plugins','plugins-bridge.mjs'),
      confirm:async details => {
        if(details.action==='codex-mcp'){
          const result=await workspaceMessageBox({type:'warning',title:'Add vendor MCP connection',
            message:'Add '+details.id+' vendor connection to OMP?',
            detail:'Source: '+details.source+'\nEndpoint: '+details.endpoint+'\nScope: '+(details.scope==='project'?'This project':'Selected profile')+
              '\n\n'+details.authNote+
              '\n\nThe generated connection starts disabled. Enable it separately in OMP and authorize access through the vendor. No Codex applications, credentials, or account authorizations are imported.',
            buttons:['Cancel','Add disabled connection'],defaultId:0,cancelId:0,noLink:true});
          return result.response===1;
        }
        if(details.action==='codex'){
          const result=await workspaceMessageBox({type:'warning',title:'Adapt Codex plugin',
            message:'Install portable skills from '+details.id+'?',
            detail:'Source: '+details.source+'\nScope: '+(details.scope==='project'?'This project':'Selected profile')+
              '\n\nExactly these upstream files will be copied into a generated OMP package:\n'+details.files.join('\n')+
              '\n\nSkills contain instructions for future OMP sessions. No Codex apps, scripts, authentication, hooks or servers are installed. No marketplace is registered.',
            buttons:['Cancel','Install skills'],defaultId:0,cancelId:0,noLink:true});
          return result.response===1;
        }
        const adding = details.action === 'add';
        const result = await workspaceMessageBox({
          type:'warning', title:adding?'Register marketplace':'Install plugin',
          message:adding ? 'Trust this marketplace source?' : 'Install '+details.id+'?',
          detail:adding ? details.source+'\n\nOMP may fetch this catalog. No plugins are installed by registering it.' :
            'Source: '+details.source+'\nVersion: '+(details.version||'Not specified by catalog')+'\nScope: '+(details.scope==='project'?'This project':'Selected profile')+
            '\n\nInstalling enables third-party plugin capabilities for future OMP sessions. '+(details.pinned?'The catalog declares a commit pin.':'The source may change independently of its catalog version.')+' Only install code you trust. Existing chats will not be reloaded.',
          buttons:['Cancel',adding?'Add marketplace':'Install'], defaultId:0, cancelId:0, noLink:true,
        });
        return result.response===1;
      },
    });
    for(const [channel,method,keys] of [
      ['omp:plugins-codex-catalog','codexCatalog',['profile']],
      ['omp:plugins-codex-preview','codexPreview',['profile','id','scope']],
      ['omp:plugins-codex-install','codexInstall',['profile','id','scope','revision']],
    ]) ipcMain.handle(channel,async(event,request)=>{
      trusted(event);
      const input=providersRequest(request,keys);
      return input ? pluginsHost[method](input.profile,input) : {status:'unavailable'};
    });
    ipcMain.handle('omp:plugins-inventory', async(event,request)=>{
      trusted(event);
      const input=providersRequest(request,['profile']);
      return input ? pluginsHost.inventory(input.profile) : {status:'unavailable'};
    });
    ipcMain.handle('omp:plugins-add', async(event,request)=>{
      trusted(event);
      const input=providersRequest(request,['profile','source']);
      return input ? pluginsHost.mutate(input.profile,'add',{source:input.source}) : {status:'unavailable'};
    });
    ipcMain.handle('omp:plugins-install', async(event,request)=>{
      trusted(event);
      const input=providersRequest(request,['profile','id','scope']);
      if (!input) return {status:'unavailable'};
      const result = await pluginsHost.mutate(input.profile,'install',{id:input.id,scope:input.scope});
      // A native package can register a provider extension in this or another window.
      if (result.status === 'saved' || result.status === 'unverified') providerInventoryRevision++;
      return result;
    });
    ipcMain.handle('omp:providers-list', async (event, request) => {
      trusted(event);
      const keys = request && Object.hasOwn(request, 'refresh') ? ['profile', 'refresh'] : ['profile'];
      const input = providersRequest(request, keys);
      if (!input || (keys.length === 2 && typeof input.refresh !== 'boolean')) return providersUnavailable;
      const owner = generation, revision = providerInventoryRevision;
      try {
        const result = await getProvidersHost().list(input.profile, input.refresh === true);
        return owner === generation && revision === providerInventoryRevision && !switching && !setupProcess ?
          result : providersUnavailable;
      }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-login-start', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'providerId']);
      if (!input || typeof input.providerId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(input.providerId))
        return providersUnavailable;
      try { return await getProvidersHost().startLogin(input.profile, input.providerId, payload => sendProvidersEvent(payload)); }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-login-answer', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'loginId', 'promptId', 'value']);
      if (!input || typeof input.loginId !== 'string' || !input.loginId || input.loginId.length > 128 ||
          typeof input.promptId !== 'string' || !input.promptId || input.promptId.length > 64 ||
          typeof input.value !== 'string') return providersUnavailable;
      try {
        return await getProvidersHost().answerLogin(input.profile, { loginId: input.loginId, promptId: input.promptId, value: input.value });
      } catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-login-cancel', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'loginId']);
      if (!input || typeof input.loginId !== 'string' || !input.loginId || input.loginId.length > 128) return providersUnavailable;
      try { return await getProvidersHost().cancelLogin(input.profile, input.loginId); }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-logout', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'providerId', 'credentialId', 'action']);
      if (!input || typeof input.providerId !== 'string' || typeof input.action !== 'string' ||
          !Number.isSafeInteger(input.credentialId) || input.credentialId <= 0) return providersUnavailable;
      try { return await getProvidersHost().logout(input.profile, input.providerId, input.credentialId, input.action); }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-open-link', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'providerId', 'kind']);
      if (!input || typeof input.providerId !== 'string' || typeof input.kind !== 'string') return providersUnavailable;
      try { return await getProvidersHost().openLink(input.profile, input.providerId, input.kind); }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:providers-open-login-url', async (event, request) => {
      trusted(event);
      const input = providersRequest(request, ['profile', 'loginId']);
      if (!input || typeof input.loginId !== 'string' || !input.loginId || input.loginId.length > 128) return providersUnavailable;
      try { return await getProvidersHost().openLoginUrl(input.profile, input.loginId); }
      catch { return providersUnavailable; }
    });
    ipcMain.handle('omp:locate', async (event) => {
      trusted(event);
      if (connection || setupProcess) return { status: 'error', message: 'Close OMP before changing the executable.' };
      const revision = generation;
      const { canceled, filePaths } = await workspaceOpenDialog({
        title: 'Select the installed omp executable', properties: ['openFile'],
      });
      if (canceled || !filePaths.length) return { status: 'canceled' };
      const result = await probe(filePaths[0]);
      trusted(event);
      if (revision !== generation || connection || setupProcess) return stale();
      if (result.status === 'ready') {
        invalidateScope();
        selectedExecutable = result.path;
        selectedVersion = result.version;
      }
      return detectionResult(result);
    });
    ipcMain.handle('omp:choose-project', async (event) => {
      trusted(event);
      if (setupProcess) return { status: 'unavailable', message: 'Finish OMP setup before changing the project.' };
      const revision = generation;
      proposedFolder = undefined;
      const { canceled, filePaths } = await workspaceOpenDialog({
        title: 'Choose working folder', defaultPath: project, properties: ['openDirectory'],
      });
      trusted(event);
      if (canceled || filePaths.length !== 1) return { status: 'canceled' };
      if (revision !== generation || setupProcess) return stale();
      proposedFolder = { token: randomUUID(), path: filePaths[0] };
      try {
        const canonical = await fs.realpath(filePaths[0]);
        assistantHost?.registerConfirmedCustomWorkspace?.(profileScopeKey(), canonical);
      } catch { /* ignore */ }
      return { status: 'selected', ...proposedFolder };
    });
    ipcMain.handle('omp:resolve-project-folder', async (event, folderPath, ...extra) => {
      trusted(event);
      if (extra.length || typeof folderPath !== 'string' || !folderPath || setupProcess) return stale();
      const revision = generation;
      try {
        const dir = await fs.realpath(folderPath);
        if (!(await fs.stat(dir)).isDirectory()) return { status: 'unavailable', message: 'That folder no longer exists.' };
        trusted(event);
        if (revision !== generation || setupProcess) return stale();
        proposedFolder = { token: randomUUID(), path: dir };
        return { status: 'selected', ...proposedFolder };
      } catch {
        return { status: 'unavailable', message: 'That folder is unavailable.' };
      }
    });
    ipcMain.handle('omp:close-window', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      stopStatsServer();
      void stopAuditWarroomServer();
      const targetWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
      if (targetWindow && !targetWindow.isDestroyed()) targetWindow.close();
      return { status: 'closing' };
    });
    ipcMain.handle('omp:open-stats', async (event, profile, ...extra) => {
      trusted(event);
      if (extra.length || !selectedExecutable) return { status: 'unavailable', message: 'OMP CLI is not detected.' };
      const owner = generation;
      const key = JSON.stringify([selectedExecutable, profile || null]);
      if (statsServer && statsServer.key === key && statsServer.child && !statsServer.child.killed && statsServer.child.exitCode === null) {
        return { status: 'ready', url: statsServer.url };
      }
      stopStatsServer();
      try {
        const port = await findFreeLoopbackPort();
        if (owner !== generation) return stale();
        const url = `http://127.0.0.1:${port}/`;
        const args = ['stats', '--host', '127.0.0.1', '--port', String(port)];
        const env = { ...process.env };
        if (profile?.mode === 'named' && typeof profile.name === 'string' && profile.name.trim()) {
          env.OMP_PROFILE = profile.name.trim();
        } else if (profile?.mode === 'default') {
          delete env.OMP_PROFILE;
        }
        const child = spawn(selectedExecutable, args, {
          cwd: project || process.cwd(),
          env, detached: process.platform !== 'win32',
          stdio: ['ignore', 'ignore', 'ignore'],
        });
        activeStatsChildren.add(child);
        statsServer = { key, url, port, child };
        child.once('exit', () => {
          activeStatsChildren.delete(child);
          if (statsServer?.child === child) {
            statsServer = null;
            broadcastStatsState();
          }
        });
        const ready = await waitForHttpReady(url, 6000);
        if (owner !== generation || statsServer?.child !== child) return stale();
        if (!ready) {
          stopStatsServer();
          return { status: 'unavailable', message: 'OMP stats dashboard did not respond in time.' };
        }
        broadcastStatsState();
        return { status: 'ready', url, port };
      } catch {
        stopStatsServer();
        return { status: 'unavailable', message: 'Could not start OMP stats dashboard.' };
      }
    });
    ipcMain.handle('omp:stop-stats', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      stopStatsServer();
      return { status: 'stopped' };
    });
    ipcMain.handle('omp:llama-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      return getLlamaManager().readStatus();
    });
    ipcMain.handle('omp:llama-refresh', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      return getLlamaManager().refresh();
    });
    ipcMain.handle('omp:llama-start', async (event, key, options, ...extra) => {
      trusted(event);
      if (extra.length || typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key)) return stale();
      if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(option => option !== 'replace') || (options.replace !== undefined && typeof options.replace !== 'boolean'))) {
        return stale();
      }
      return getLlamaManager().start(key, { replace: options?.replace === true });
    });
    ipcMain.handle('omp:llama-stop', async (event, key, ...extra) => {
      trusted(event);
      if (extra.length || typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(key)) return stale();
      return getLlamaManager().stop(key);
    });
    ipcMain.handle('omp:report-chat-busy', (event, sessionId, busy, meta, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      const isBusy = Boolean(busy);
      const chatMeta = {
        sessionId: typeof sessionId === 'string' ? sessionId : '',
        chatTitle: typeof meta?.chatTitle === 'string' && meta.chatTitle.trim() ? meta.chatTitle.trim() : 'OMP chat',
        workspaceName: typeof meta?.workspaceName === 'string' ? meta.workspaceName.trim() : '',
      };
      viewChatMeta.set(view, chatMeta);
      chatWindows.reportActivity(view, chatMeta.sessionId, isBusy);
      if (isBusy) busyChatViews.add(view);
      else busyChatViews.delete(view);
      trayHost?.update({ busyCount: busyChatViews.size, mascotVisible: Boolean(mascotHost?.isOpen()) });
      mascotHost?.setBusyCount(busyChatViews.size, chatWindows.active === view ? chatMeta : undefined);
      return { status: 'ok' };
    });
    ipcMain.handle('omp:report-chat-reply', (event, payload, ...extra) => {
      trusted(event);
      if (extra.length || !payload || typeof payload !== 'object') return stale();
      lastReplyView = view;
      mascotHost?.notifyReply(payload);
      return { status: 'ok' };
    });
    ipcMain.handle('omp:toggle-mascot', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      ensureBackgroundHosts();
      const open = Boolean(mascotHost?.toggle());
      broadcastMascotVisibility();
      return { open };
    });
    ipcMain.handle('omp:get-mascot-state', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      return { open: Boolean(mascotHost?.isOpen()) };
    });
    ipcMain.handle('omp:use-project', async (event, token) => {
      trusted(event);
      if (connection || setupProcess || !proposedFolder || proposedFolder.token !== token) return stale();
      const chosen = proposedFolder.path;
      proposedFolder = undefined;
      const revision = generation;
      try {
        const dir = await fs.realpath(chosen);
        if (!(await fs.stat(dir)).isDirectory()) throw new Error();
        trusted(event);
        if (revision !== generation || connection || setupProcess) return stale();
        invalidateScope();
        project = dir;
        return { status: 'selected', path: project };
      } catch { return { status: 'unavailable', message: 'That folder is no longer available. Choose another folder.' }; }
    });
    ipcMain.handle('omp:inspect-workspace', async (event, selection) => {
      trusted(event);
      if (setupProcess || selection && (typeof selection !== 'object' || 'cwd' in selection)) return stale();
      return inspectWorkspace(selectedExecutable, { cwd: project, profile: selection?.profile });
    });
    ipcMain.handle('omp:clear-session-selection', event => {
      trusted(event);
      if (!connection && !setupProcess) invalidateScope();
    });
    ipcMain.handle('omp:select-session', async (event, request) => {
      trusted(event);
      if (connection || setupProcess || typeof request?.handle !== 'string' || Object.keys(request).length !== 1) return stale();
      const owner = nextGeneration();
      highlightedHandle = request.handle;
      panels.select(highlightedHandle);
      const result = await catalog.resolve(highlightedHandle);
      if (owner !== generation) return stale();
      if (result.status !== 'ready') return result;
      if (requestedJournal) {
        const expected = requestedJournal;
        requestedJournal = null;
        if (result.id !== expected.id || result.path !== expected.path || result.cwd !== expected.cwd || result.identity !== expected.identity) {
          highlightedHandle = undefined;
          panels.block();
          return stale();
        }
      }
      return { status: 'selected', handle: highlightedHandle, draftKey: result.draftKey };
    });
    ipcMain.handle('omp:list-sessions', (event, selection) => {
      trusted(event);
      if (selection && (typeof selection !== 'object' || 'cwd' in selection)) return stale();
      lastProfile = selection?.profile;
      return catalog.list({
        cwd: project, profile: selection?.profile, cursor: selection?.cursor,
        version: selectedVersion, env: process.env,
      }).then(result => { syncAssistantScope(); chatWindows.broadcastActivity(); return result; });
    });
    ipcMain.handle('omp:search-sessions', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || typeof request?.query !== 'string' ||
          Object.keys(request).some(key => key !== 'query' && key !== 'cursor')) return stale();
      const query = request.query.trim(), { cursor } = request;
      if (query.length > 120 || ('cursor' in request && !isHandle(cursor))) return stale();
      const owner = generation;
      const result = await catalog.search({ query, cursor });
      return owner === generation ? result : stale();
    });
    ipcMain.handle('omp:preview-session', async (event, handle) => {
      trusted(event);
      if (typeof handle !== 'string') return stale();
      const owner = generation;
      const result = await catalog.preview(handle);
      trusted(event);
      if (owner !== generation) return stale();
      const { contextAnchor, ...preview } = result;
      if (!contextAnchor || connection || handle !== highlightedHandle) return preview;
      const { model, effort, tokens, cost } = contextAnchor;
      const savedMeta = {
        ...(model && { savedModel: `${model.provider}/${model.id}`, savedModelId: model.id }),
        ...(effort && { savedEffort: effort }),
        ...(Number.isFinite(cost) && { savedCost: cost }),
      };
      if (tokens === undefined || !model || !supportsNativeDesktopFeatures(selectedVersion)) {
        return { ...preview, ...savedMeta, ...(tokens !== undefined && { context: { tokens } }) };
      }
      const cacheKey = `${selectedExecutable || ''}\0${model.provider}/${model.id}`;
      const cachedCapacity = capacityCache.get(cacheKey);
      if (cachedCapacity > 0) {
        return {
          ...preview, ...savedMeta,
          context: { tokens, capacity: cachedCapacity, percent: tokens / cachedCapacity * 100 },
        };
      }
      // Return immediately so chat opening feels instant; resolve capacity asynchronously.
      void (async () => {
        try {
          const row = await catalog.resolve(handle);
          if (owner !== generation || row.status !== 'ready') return;
          const { cwd, profile } = row;
          const scope = await resolveMetadataScope({ cwd, profile, env: process.env, version: selectedVersion });
          const info = await scopedSettingsRead({ executable: selectedExecutable, version: selectedVersion, cwd, profile,
            env: { HOME: process.env.HOME }, agentDir: scope.agentConfig.root, model, purpose: 'saved-model-capacity',
            helper: unpacked('settings', 'settings-bridge.mjs') });
          if (info.status === 'ok' && info.capacity > 0) {
            if (capacityCache.size >= 128) capacityCache.delete(capacityCache.keys().next().value);
            capacityCache.set(cacheKey, info.capacity);
            if (owner === generation && !contents.isDestroyed()) {
              contents.send('omp:preview-context-ready', {
                handle,
                context: { tokens, capacity: info.capacity, percent: tokens / info.capacity * 100 },
              });
            }
          }
        } catch { /* A missing model must not hide the saved conversation. */ }
      })();
      return { ...preview, ...savedMeta, context: { tokens } };
    });
    ipcMain.handle('omp:verified-chat-history', (event, owner, ...extra) =>
      withOwner(event, owner, async writer => {
        if (extra.length || (writer.surface === 'interactive' ?
          !writer.target?.identity || !await verifiedInteractive(writer.target) :
          !writer.hasVerifiedProject() || writer.activeTurn)) return stale();
        const selection = catalog.currentScope()?.request;
        let cursor, row, pages = 0;
        do {
          const page = await catalog.list({ cwd: project, profile: selection?.profile ?? writer.effectiveProfile,
            cursor, version: selectedVersion, env: process.env });
          if (page.status !== 'ready') return stale();
          for (const item of page.sessions) {
            if (item.id === writer.target.id) {
              if (row) return stale();
              row = item;
            }
          }
          cursor = page.nextCursor;
        } while (!row && cursor && ++pages < 20);
        if (!row) return stale();
        const resolved = await catalog.resolve(row.handle);
        if (resolved.status !== 'ready' || resolved.path !== writer.target.path ||
            resolved.identity !== writer.target.identity) return stale();
        const { contextAnchor, ...preview } = await catalog.preview(row.handle);
        return preview.status === 'ready' ? { ...preview, row, sessionId: writer.target.id } : preview;
      }));
    ipcMain.handle('omp:manage-sessions', (event, request) => inMaintenance(event, signal =>
      manageSessions(request, {
        catalog, executable: selectedExecutable, version: selectedVersion, signal,
        helper: maintenanceHelper('omp-manage.mjs'), writer: () => connection,
        confirm: options => { trusted(event); return workspaceMessageBox(options); },
        onRemoved: row => workspaceShells?.drop(savedWorkspaceKey({ executable: selectedExecutable, ...row })),
        onRename: (before, after) => workspaceShells?.migrate(
          savedWorkspaceKey({ executable: selectedExecutable, ...before }), savedWorkspaceKey({ executable: selectedExecutable, ...after })),
      })));
    ipcMain.handle('omp:list-session-archives', (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      const owner = generation;
      return listSessionArchives({ snapshot: catalog.currentScope(), isCurrent: () => owner === generation });
    });
    ipcMain.handle('omp:restore-session-archive', (event, options, ...extra) => inMaintenance(event, signal => {
      if (extra.length) return stale();
      if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) ||
          Object.keys(options).some(key => !['archivePath', 'cwd'].includes(key)) ||
          (options.archivePath !== undefined && typeof options.archivePath !== 'string') ||
          (options.cwd !== undefined && typeof options.cwd !== 'string'))) return stale();
      const owner = generation;
      return restoreSessionArchive({
        catalog, snapshot: catalog.currentScope(), executable: selectedExecutable, version: selectedVersion, signal,
        helper: maintenanceHelper('omp-restore.mjs'), writer: () => connection, isCurrent: () => owner === generation,
        pick: options => { trusted(event); return workspaceOpenDialog(options); },
        confirm: options => { trusted(event); return workspaceMessageBox(options); },
        ...(options?.archivePath ? { archivePath: options.archivePath } : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      });
    }));
    ipcMain.handle('omp:set-session-pinned', (event, request, ...extra) => inMaintenance(event, signal => {
      if (extra.length || !isHandle(request?.handle) || typeof request.pinned !== 'boolean' || Object.keys(request).length !== 2) return stale();
      const owner = generation;
      return setSessionPinned(request, {
        catalog, snapshot: catalog.currentScope(), executable: selectedExecutable, version: selectedVersion, signal,
        helper: maintenanceHelper('omp-pin.mjs'), isCurrent: () => owner === generation,
      });
    }));
    ipcMain.handle('omp:autoresearch-control', (event, owner, action, objective = '') =>
      withOwner(event, owner, writer => writer.surface === 'interactive' &&
        ['state', 'start', 'stop'].includes(action) && typeof objective === 'string' && objective.length <= 10000 ?
        writer.autoresearch(action, objective) : { status: 'unavailable', message: 'Open an interactive OMP session to control autoresearch.' }));
    ipcMain.handle('omp:autoresearch-read', async (event, selection) => {
      trusted(event);
      const generationBefore = generation;
      const resolved = await panels.resolve(panelRequest(selection));
      if (resolved.status !== 'ready') return resolved;
      try {
        const result = await inspectAutoresearch({ cwd: resolved.cwd, executable: selectedExecutable,
          version: selectedVersion, profile: resolved.profile || connection?.effectiveProfile || catalog.currentScope()?.request?.profile || { mode: 'inherited' },
          env: process.env, helper: unpacked('autoresearch', 'read-bridge.mjs'), request: selection?.query || {} });
        return resolved.current() && generationBefore === generation ? result : stale();
      } catch { return { status: 'unavailable', message: 'Autoresearch history is unavailable. Retry after reconnecting OMP.' }; }
    });
    ipcMain.handle('omp:inspect-git', async (event, selection) => {
      trusted(event);
      return panels.inspect(panelRequest(selection), { file: selection?.file, review: selection?.review === true }, inspectGit);
    });
    ipcMain.handle('omp:open-generated-html', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !request || typeof request !== 'object' ||
          Object.keys(request).some(key => !['handle', 'target'].includes(key)) ||
          typeof request.target !== 'string' || ('handle' in request && typeof request.handle !== 'string')) {
        return { status: 'error', message: 'This generated page is unavailable.' };
      }
      const owner = generation;
      const selection = panelRequest(request);
      if (!selection) return { status: 'error', message: 'This generated page is unavailable.' };
      return openGeneratedHtmlFromSelection({
        selection, target: request.target,
        inspect: current => panels.inspect(current, { relative: '', action: 'list' }, inspectProjectFiles),
        isCurrent: () => owner === generation &&
          (!('handle' in request) || panels.handle === request.handle),
        open: async (root, target) => {
          if (browserPrefs.localLinkTarget === 'external') {
            return openGeneratedHtmlInBrowser({
              root, target, shell,
              isCurrent: () => owner === generation && (!('handle' in request) || panels.handle === request.handle),
            });
          }
          let previewUrl;
          const result = await openGeneratedHtmlInBrowser({
            root, target,
            shell: { openExternal: async url => { previewUrl = url; } },
            isCurrent: () => owner === generation && (!('handle' in request) || panels.handle === request.handle),
          });
          return result.status === 'ready' && previewUrl ? { ...result, url: previewUrl } : result;
        },
      });
    });
    ipcMain.handle('omp:project-files', async (event, selection) => {
      trusted(event);
      return panels.inspect(panelRequest(selection), { relative: selection?.relative, action: selection?.action }, inspectProjectFiles);
    });
    ipcMain.handle('omp:reveal-project-file', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !request || typeof request !== 'object' ||
          typeof request.relative !== 'string' || !request.relative.trim()) return { status: 'unavailable' };
      const owner = generation;
      let resolved;
      if (typeof request.handle === 'string' && request.handle) {
        resolved = await panels.inspect(panelRequest({ handle: request.handle }), { relative: request.relative }, resolveProjectEntryPath);
      } else if (project) {
        resolved = await resolveProjectEntryPath({ cwd: project, relative: request.relative });
      }
      trusted(event);
      if (owner !== generation || resolved?.status !== 'ready' || !resolved.fullPath) return { status: 'unavailable' };
      shell.showItemInFolder(resolved.fullPath);
      return { status: 'done' };
    });
    ipcMain.handle('omp:preview-chat-image', async (event, request, ...extra) => {
      trusted(event);
      if (extra.length || !request || Object.keys(request).length !== 2 ||
          typeof request.handle !== 'string' || typeof request.relative !== 'string') return stale();
      const owner = generation;
      const result = await previewChatImage(request);
      trusted(event);
      return owner === generation ? result : stale();
    });
    ipcMain.handle('omp:copy-chat-image', async (event, request, ...extra) => {
      trusted(event);
      const unavailable = { status: 'unavailable', message: 'Image is no longer available.' };
      if (extra.length || !request || typeof request !== 'object' ||
          Object.keys(request).some(key => !['handle', 'relative', 'data', 'sourceData'].includes(key)) ||
          typeof request.data !== 'string' ||
          request.data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4) return unavailable;
      const isProjectImage = Object.hasOwn(request, 'handle') || Object.hasOwn(request, 'relative');
      if (isProjectImage) {
        if (!['handle', 'relative', 'data'].every(key => Object.hasOwn(request, key)) ||
            typeof request.handle !== 'string' || request.handle !== panels.handle ||
            typeof request.relative !== 'string' ||
            ('sourceData' in request && (typeof request.sourceData !== 'string' ||
              request.sourceData.length > Math.ceil(8 * 1024 * 1024 / 3) * 4))) return unavailable;
        const owner = generation;
        const source = await previewChatImage({ handle: request.handle, relative: request.relative });
        trusted(event);
        if (owner !== generation || panels.handle !== request.handle || source.status !== 'ready' ||
            (source.mimeType === 'image/png' ? source.data !== request.data : source.data !== request.sourceData)) return unavailable;
      }
      try {
        validatePngImages([{ type: 'image', mimeType: 'image/png', data: request.data }]);
        const buffer = Buffer.from(request.data, 'base64');
        const image = nativeImage.createFromBuffer(buffer);
        if (image.isEmpty() || image.getSize().width * image.getSize().height > 16 * 1024 * 1024) return unavailable;
        if (typeof clipboard.write === 'function' && typeof ClipboardItem === 'function') {
          try {
            await clipboard.write([new ClipboardItem({ 'image/png': new Blob([buffer], { type: 'image/png' }) })]);
            return { status: 'done' };
          } catch { /* fall through to writeImage */ }
        }
        clipboard.writeImage(image);
        return { status: 'done' };
      } catch { return unavailable; }
    });
    ipcMain.handle('omp:complete-project-files', async (event, request, ...extra) => {
      trusted(event);
      const unavailable = { status: 'unavailable', message: FILE_ERROR };
      if (!supportsDailyChat(selectedVersion, process.platform) || extra.length ||
          typeof request?.query !== 'string' || request.query.length > 120 || Object.keys(request).length !== 2) return unavailable;
      if (isHandle(request.handle) && !connection) {
        const owner = generation;
        const result = await panels.inspect({ handle: request.handle }, { query: request.query }, completeProjectFiles);
        return owner === generation && !connection ? result : unavailable;
      }
      const writer = connection;
      if (writer?.surface === 'interactive' && request.owner === generation && !switching) {
        try { return await writer.completeFiles(request.query); } catch { return unavailable; }
      }
      if (!Number.isSafeInteger(request.owner) || request.owner !== generation || !writer?.hasVerifiedProject()) return unavailable;
      const revision = writer.verifiedRevision;
      const result = await completeProjectFiles({ cwd: writer.cwd, query: request.query });
      return writer === connection && request.owner === generation && writer.hasVerifiedProject() &&
        revision === writer.verifiedRevision ? result : unavailable;
    });
    let mentionMcpCache = { owner: -1, at: 0, servers: [] };
    let mentionModelsCache = { owner: -1, at: 0, models: [] };
    ipcMain.handle('omp:complete-mentions', async (event, request, ...extra) => {
      trusted(event);
      const unavailable = { status: 'unavailable', message: FILE_ERROR };
      if (!supportsDailyChat(selectedVersion, process.platform) || extra.length ||
          !request || typeof request !== 'object' || Array.isArray(request) ||
          typeof request.query !== 'string' || request.query.length > 120) return unavailable;
      const reqScope = typeof request.scope === 'string' && VALID_SCOPES.has(request.scope) ? request.scope : 'all';
      const parsed = parseMentionQuery(request.query, reqScope);
      const wantAll = parsed.scope === 'all';
      const ownerAtStart = generation;
      const writer = connection;

      let cwd;
      let isInteractive = false;
      if (isHandle(request.handle) && !writer) {
        const resolved = await catalog.resolve(request.handle);
        if (ownerAtStart !== generation || connection || resolved.status !== 'ready') return unavailable;
        cwd = resolved.cwd;
      } else if (writer?.surface === 'interactive' && request.owner === generation && !switching) {
        cwd = writer.cwd;
        isInteractive = true;
      } else if (Number.isSafeInteger(request.owner) && request.owner === generation && writer?.hasVerifiedProject()) {
        cwd = writer.cwd;
      } else {
        return unavailable;
      }

      const now = Date.now();
      const loadFiles = async () => {
        if (!wantAll && parsed.scope !== 'files') return [];
        try {
          const res = isInteractive
            ? await writer.completeFiles(parsed.query)
            : await completeProjectFiles({ cwd, query: parsed.query });
          return res?.status === 'ready' && Array.isArray(res.files) ? res.files : [];
        } catch { return []; }
      };
      const loadGit = async () => {
        if (!wantAll && parsed.scope !== 'git') return [];
        return listGitMentions(cwd, parsed.query);
      };
      const loadChats = () => {
        if (!wantAll && parsed.scope !== 'chat') return [];
        const records = catalog.currentScope()?.recencyRecords || [];
        return records.slice(0, 60).map(r => ({ id: r.id, title: r.title, cwd: r.cwd, unavailableReason: r.unavailableReason }));
      };
      const loadMcp = async () => {
        if (!wantAll && parsed.scope !== 'mcp') return [];
        if (!writer || typeof writer.listComposerMcp !== 'function') return [];
        if (mentionMcpCache.owner === ownerAtStart && now - mentionMcpCache.at < 8000) return mentionMcpCache.servers;
        try {
          const res = await writer.listComposerMcp();
          const servers = res?.status === 'ready' && Array.isArray(res.servers) ? res.servers : [];
          mentionMcpCache = { owner: ownerAtStart, at: Date.now(), servers };
          return servers;
        } catch { return []; }
      };
      const loadModels = async () => {
        if (!wantAll && parsed.scope !== 'models') return [];
        if (!writer || typeof writer.getChatOptions !== 'function') return [];
        if (mentionModelsCache.owner === ownerAtStart && now - mentionModelsCache.at < 15000) return mentionModelsCache.models;
        try {
          const res = await writer.getChatOptions('');
          const models = res?.status === 'ready' && Array.isArray(res.models) ? res.models : [];
          mentionModelsCache = { owner: ownerAtStart, at: Date.now(), models };
          return models;
        } catch { return []; }
      };

      const [files, git, mcp, models] = await Promise.all([loadFiles(), loadGit(), loadMcp(), loadModels()]);
      const chats = loadChats();
      if (ownerAtStart !== generation || writer !== connection) return unavailable;
      const palette = buildMentionPalette({
        query: request.query,
        scope: reqScope,
        files,
        git,
        chats,
        mcp,
        models,
      });
      return { status: 'ready', ...palette };
    });
    ipcMain.handle('omp:list-composer-skills', async (event, request, ...extra) => {
      trusted(event);
      const unavailable = { status: 'unavailable', message: SKILLS_UNAVAILABLE };
      if (process.platform !== 'linux' || !supportsNativeDesktopFeatures(selectedVersion) || !selectedExecutable ||
          extra.length || !request || typeof request !== 'object' || Array.isArray(request) || switching || setupProcess)
        return unavailable;
      const keys = Object.keys(request);
      if (keys.length === 1 && Number.isSafeInteger(request.owner)) {
        const result = await withChatWriter(event, request.owner, writer => writer.listComposerSkills());
        return result?.status === 'ready' ? result : unavailable;
      }
      if (connection) return unavailable;
      const owner = generation, snapshot = catalog.currentScope(), handle = highlightedHandle;
      const current = () => generation === owner && !connection && !switching && !setupProcess &&
        highlightedHandle === handle && (handle || catalog.currentScope() === snapshot);
      try {
        let cwd, profile;
        if (handle && keys.length === 1 && isHandle(request.handle) && request.handle === handle) {
          const row = await catalog.resolve(handle);
          if (row.status !== 'ready' || !current()) return unavailable;
          ({ cwd, profile } = row);
        } else if (!handle && keys.length === 0 && snapshot?.request.cwd === project) {
          cwd = project;
          profile = snapshot.scope.profile;
        } else return unavailable;
        const scope = await resolveMetadataScope({ cwd, profile, env: process.env, version: selectedVersion });
        if (!current()) return unavailable;
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          /^(?:HOME$|OMP_|PI_|XDG_|TMPDIR$|TMP$|TEMP$)/.test(key)));
        const result = await scopedSettingsRead({ executable: selectedExecutable, version: selectedVersion, cwd, profile,
          env, agentDir: scope.agentConfig.root, purpose: 'composer-skills', helper: unpacked('settings', 'settings-bridge.mjs') });
        return current() && result.status === 'ok' ? { status: 'ready', skills: result.skills } : unavailable;
      } catch { return unavailable; }
    });
    ipcMain.handle('omp:connect', async (event, selection) => {
      trusted(event);
      if (!selection || selection.newChat !== true || !['text', 'tools'].includes(selection.mode) ||
          Object.keys(selection).some(key => !['newChat', 'mode', 'profile', 'recovery', 'assistantTicket'].includes(key))) return stale();
      if (!consumeAssistantTicket(selection.assistantTicket, 'connect') ||
          (selection.assistantTicket !== undefined && (selection.mode !== 'tools' ||
            initialTarget?.assistantBootstrap?.kind !== 'new' || initialTarget.cwd !== project ||
            initialTarget?.profile?.mode !== selection.profile?.mode ||
            (initialTarget.profile?.name || '') !== (selection.profile?.name || '')))) return stale();
      if (connection || setupProcess) return { status: 'error', message: 'Close the active OMP surface first.' };
      const owner = nextGeneration();
      panels.block();
      highlightedHandle = undefined;
      const prepareEntry = selection.assistantTicket !== undefined
        ? pendingPrepareTickets.get(selection.assistantTicket)
        : null;
      return startWriter(event, owner, {
        cwd: project, profile: selection?.profile, mode: selection?.mode,
      }, { newSession: true, version: selectedVersion, recovery: selection.recovery,
        assistantCurrent: prepareEntry?.current,
        assistantSignal: prepareEntry?.signal });
    });
    ipcMain.handle('omp:resume-session', async (event, request) => {
      trusted(event);
      if (connection || setupProcess) return { status: 'unavailable', message: 'Close the active OMP surface first.' };
      if (!request || !['text', 'tools'].includes(request.mode) || typeof request.handle !== 'string' ||
          Object.keys(request).some(key => !['handle', 'mode', 'recovery', 'assistantTicket'].includes(key))) return stale();
      if (request.handle !== highlightedHandle || !consumeAssistantTicket(request.assistantTicket, 'connect') ||
          (request.assistantTicket !== undefined && request.mode !== 'tools')) return stale();
      const owner = nextGeneration();
      const checked = await prepareResume(catalog, request.handle, selectedExecutable, { version: selectedVersion });
      if (owner !== generation) return stale();
      if (checked.status !== 'ready') return checked;
      const { resume } = checked;
      const prepareEntry = request.assistantTicket !== undefined
        ? pendingPrepareTickets.get(request.assistantTicket)
        : null;
      if (request.assistantTicket !== undefined) {
        const target = initialTarget?.assistantBootstrap?.kind === 'resume' ? initialTarget : null;
        if (!prepareEntry?.current() || (target && (resume.path !== target.path || resume.id !== target.id ||
            resume.identity !== target.identity || resume.cwd !== target.cwd))) return stale();
      }
      return startWriter(event, owner, { cwd: resume.cwd, profile: resume.profile, mode: request.mode }, {
        resume, recovery: request.recovery,
        assistantCurrent: prepareEntry?.current,
        assistantSignal: prepareEntry?.signal,
      });
    });
    ipcMain.handle('omp:switch-interactive', async (event, owner, assistantTicket) => {
      trusted(event);
      const entry=pendingPrepareTickets.get(assistantTicket);
      const modeHandoff=entry?.action==='mode-interactive';
      if (switching || !connection || connection.surface === 'interactive' || owner !== generation ||
          !supportsNativeDesktopFeatures(selectedVersion) || connection.mode !== 'tools' ||
          !consumeAssistantTicket(assistantTicket, modeHandoff?'mode-interactive':'interactive')) {
        return { status: 'unavailable', message: 'This OMP writer cannot switch to interactive mode.' };
      }
      const writer = connection;
      if (writer.activeTurn || writer.checking || writer.dialogWaiting || writer.proposed)
        return { status: 'unavailable', message: 'Wait for the reply, approval and continuation to settle.' };
      const children = writer.listChildren?.() ?? [];
      if (children.some(child => !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(child.status)))
        return { status: 'unavailable', message: 'Wait for the active subagents before switching surfaces.' };
      const target=writer.target;
      const keys=['id','path','identity','cwd'];
      const sameTarget=other=>keys.every(k=>target?.[k] && target[k]===other?.[k]);
      const handle = await writerHandle(writer);
      const canHandoff = () => assistantTicket === undefined ||
        (assistantOnly && pendingPrepareTickets.get(assistantTicket)?.current());
      if (connection !== writer || owner !== generation || !canHandoff() ||
          (modeHandoff && (!sameTarget(writer.target) || writer.activeTurn || writer.checking || writer.dialogWaiting ||
            writer.proposed || callHost?.owns(writer) || !await writer.handoffReady()))) return stale();
      if(connection!==writer || owner!==generation || !canHandoff() || (modeHandoff&&!sameTarget(writer.target))) return stale();
      if (!handle) return { status: 'unavailable',
        reason: writer.newSession && !writer.firstWriteChecked &&
          await writer.handoffReady({ allowUnmaterialized: true }) ? 'unfiled' : undefined,
        message: 'This chat has no verified saved journal to resume. Start a new Plan chat explicitly.' };
      switching = true;
      const successor = nextGeneration();
      panels.block();
      try {
        await stopOwner(writer);
        if (connection === writer) connection = undefined;
        const checked = await prepareResume(catalog, handle, selectedExecutable, { version: selectedVersion });
        if (checked.status !== 'ready') return checked;
        if (!canHandoff() || (modeHandoff&&!sameTarget(checked.resume))) return stale();
        const result=await startInteractive(event, successor, checked.resume);
        if(modeHandoff && (!canHandoff() || (connection && !sameTarget(connection.target)))) {
          if(connection?.surface==='interactive' && successor===generation) await stopOwner(connection);
          return stale();
        }
        return result;
      } finally {
        switching = false;
        if (!connection) contents?.send('omp:connection-closed', { generation: owner,
          message: 'OMP stopped before the interactive handoff. The saved chat is read-only; refresh and retry.' });
      }
    });
    ipcMain.handle('omp:new-plan-chat', async (event, owner) => {
      trusted(event);
      const writer = connection;
      if (switching || !writer || writer.surface === 'interactive' || owner !== generation ||
          !supportsNativeDesktopFeatures(selectedVersion) || writer.mode !== 'tools' || !writer.newSession ||
          !writer.validated || writer.firstWriteChecked || writer.activeTurn ||
          writer.checking || writer.dialogWaiting || writer.proposed || writer.listChildren?.().some(child =>
            child.canSteer || child.canStop)) return stale();
      if (!await writer.handoffReady({ allowUnmaterialized: true }) || connection !== writer || owner !== generation)
        return { status: 'unavailable', message: 'OMP has pending work. Wait until this chat is idle.' };
      switching = true;
      const successor = nextGeneration();
      panels.block();
      const scope = { cwd: writer.cwd, profile: writer.effectiveProfile };
      try {
        await stopOwner(writer);
        if (connection === writer) connection = undefined;
        const result = await startInteractive(event, successor, scope, 'tools', true);
        return result.status === 'ready' ? { ...result, newIdentity: true } : result;
      } finally {
        switching = false;
        if (!connection) contents?.send('omp:connection-closed', { generation: owner,
          message: 'OMP stopped before the new Plan chat opened. Open a saved chat or retry New chat.' });
      }
    });
    ipcMain.handle('omp:recover-question', (event, owner, id, action) => withOwner(event, owner, writer =>
      writer.surface === 'interactive' && chatWindows.active === view && typeof id === 'string' &&
      writer.recoverQuestion(id, action)));
    ipcMain.handle('omp:reopen-question', (event, owner, id) => withOwner(event, owner, () =>
      typeof id === 'string' && require('./features/tools/form-window.cjs').reopenForm(contents, id)));
    ipcMain.handle('omp:show-interactive', (event, owner, bounds) =>
      withOwner(event, owner, writer => {
        if (writer.surface !== 'interactive' || chatWindows.active !== view) return stale();
        workspaceShells.suspend(contents);
        workspaceBrowsers?.suspend(contents);
        compatibilityShown = Boolean(terminalSurface?.show(bounds));
        return compatibilityShown ? { status: 'ready' } : { status: 'unavailable', message: 'Interactive OMP is not available.' };
      }));
    ipcMain.handle('omp:hide-interactive', (event, owner) =>
      withOwner(event, owner, writer => {
        if (writer.surface !== 'interactive') return stale();
        terminalSurface?.hide();
        compatibilityShown = false;
        workspaceShells.relayout(contents);
        workspaceBrowsers?.relayout(contents);
        return { status: 'hidden' };
      }));
    ipcMain.handle('omp:start-plan', (event, owner, text, images = []) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' ?
        writer.enterPlan(text, images) : stale()));
    ipcMain.handle('omp:set-interactive-mode', (event, owner, mode, action, objective, tokenBudget) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' &&
        ['plan', 'goal', 'vibe'].includes(mode) &&
        (mode === 'plan' || mode === 'vibe' ? ['enter', 'exit'].includes(action) : ['enter', 'pause', 'resume', 'drop', 'edit'].includes(action)) &&
        (mode !== 'goal' || !['enter', 'edit'].includes(action) || (typeof objective === 'string' && objective.trim())) ?
        writer.setMode(mode, action, objective, tokenBudget) : stale()));
    ipcMain.handle('omp:vibe-list-workers', (event, owner) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' && typeof writer.listVibeWorkers === 'function' ?
        writer.listVibeWorkers() : { status: 'unavailable', workers: [] }));
    ipcMain.handle('omp:vibe-read-worker', (event, owner, workerId) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' && typeof writer.readVibeWorker === 'function' &&
        typeof workerId === 'string' && workerId.trim() && workerId.length <= 128 ?
        writer.readVibeWorker(workerId) : { status: 'unavailable' }));
    ipcMain.handle('omp:vibe-send-worker', (event, owner, workerId, message) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' && typeof writer.sendVibeWorker === 'function' &&
        typeof workerId === 'string' && workerId.trim() && workerId.length <= 128 &&
        typeof message === 'string' && message.trim() && message.length <= 16000 ?
        writer.sendVibeWorker(workerId, message) : { status: 'refused', message: 'Worker chat is unavailable.' }));
    ipcMain.handle('omp:vibe-kill-worker', (event, owner, workerId) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' && typeof writer.killVibeWorker === 'function' &&
        typeof workerId === 'string' && workerId.trim() && workerId.length <= 128 ?
        writer.killVibeWorker(workerId) : { status: 'refused', message: 'Worker is unavailable.' }));
    ipcMain.handle('omp:start-guided-goal', (event, owner, roughObjective = '') =>
      withOwner(event, owner, writer => writer.surface === 'interactive' && typeof roughObjective === 'string' && roughObjective.length <= 2000 ?
        writer.startGuidedGoal(roughObjective) : stale()));
    ipcMain.handle('omp:open-plan', (event, owner) =>
      withOwner(event, owner, writer => writer.surface === 'interactive' ? writer.openPlanReview() : stale()));
    ipcMain.handle('omp:answer-plan', (event, answer) =>
      withOwner(event, answer?.owner, async writer => {
        if (writer.surface !== 'interactive' || !answer || Object.keys(answer).some(key =>
          !['owner', 'reviewId', 'choice', 'role', 'feedback', 'reopened', 'planContent'].includes(key)) ||
          (answer.reopened !== undefined && typeof answer.reopened !== 'boolean') ||
          (answer.planContent !== undefined && (typeof answer.planContent !== 'string' || answer.planContent.length > 131072))) return stale();
        const result = await writer.answerPlan(answer.reviewId, answer.choice, {
          role: answer.role,
          feedback: answer.feedback,
          ...(answer.reopened ? { reopened: true } : {}),
          ...(answer.planContent !== undefined ? { planContent: answer.planContent } : {}),
        });
        if (result?.status === 'resolved' && ['execute', 'compact', 'keep'].includes(answer.choice))
          writer.activeMode = 'tools';
        return result;
      }));
    ipcMain.handle('omp:list-children', (event, owner) =>
      withOwner(event, owner, writer => writer.listChildren?.() ?? { status: 'unavailable' }));
    ipcMain.handle('omp:read-child', (event, owner, token) =>
      withOwner(event, owner, writer => typeof token === 'string' && token.length < 128 ?
        writer.readChild?.(token) ?? stale() : stale()));
    ipcMain.handle('omp:steer-child', (event, owner, token, text) =>
      withOwner(event, owner, writer => typeof token === 'string' && token.length < 128 &&
        typeof text === 'string' && text.length <= 10000 ? writer.steerChild?.(token, text) ?? stale() : stale()));
    ipcMain.handle('omp:stop-child', async (event, owner, token) =>
      withOwner(event, owner, async writer => {
        if (typeof token !== 'string' || token.length > 128 || typeof writer.stopChild !== 'function') return stale();
        const child = (await listChildrenSafe(writer)).find(row => row.token === token && row.canStop);
        if (!child) return stale();
        const { response } = await workspaceMessageBox({
          type: 'warning', title: 'Stop subagent',
          message: 'Stop this subagent? Its parent chat will continue.',
          detail: String(child.task).slice(0, 160),
          buttons: ['Keep running', 'Stop this subagent'], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (response !== 1 || connection !== writer || owner !== generation) return { status: 'canceled' };
        return writer.stopChild(token);
      }));
    ipcMain.handle('omp:accept-continuation', async (event, owner) => {
      trusted(event);
      if (!connection || owner !== generation) return stale();
      const candidate = connection;
      try {
        const result = await candidate.acceptContinuation();
        return owner === generation && connection === candidate ?
          { ...result, panelHandle: panels.handle, draftKey: writerDraftKey(candidate, result) } : stale();
      }
      catch (error) { return { status: 'error', message: error.message }; }
    });
    ipcMain.handle('omp:disconnect', async (event, owner, forSwitch = false) => {
      trusted(event);
      if (owner !== generation) return stale();
      if (forSwitch && await hasOngoingWork(connection)) {
        return { status: 'unavailable', message: 'OMP started more work before the switch. Select the other chat again; this one is still running.' };
      }
      const writer = connection;
      const emptyNew = !forSwitch && writer?.newSession && writer.validated && !writer.activeTurn &&
        !writer.firstWriteChecked && !writer.proposed && !writer.target?.identity;
      await stopOwner(writer);
      if (owner !== generation) return stale();
      if (emptyNew) {
        // Some OMP builds flush their new journal on EOF. Do not treat a filed
        // chat as an unmaterialized draft merely because no turn was observed.
        try { await fs.stat(writer.sessionFile); }
        catch (error) {
          if (error.code === 'ENOENT' && generation === owner && !connection) {
            invalidateScope();
            return { status: 'disconnected', projectScope: true };
          }
        }
      }
      return { status: 'disconnected' };
    });
    ipcMain.handle('omp:answer-ask', (event, requestId, answer, ...extra) => {
      trusted(event);
      if (extra.length || typeof requestId !== 'string' || !answer || typeof answer !== 'object' ||
          Array.isArray(answer) || !['cancelled', 'answers'].some(key => key in answer)) return false;
      const pending = pendingAsks.get(requestId);
      if (!pending || pending.owner !== generation || connection !== pending.candidate) return false;
      if (answer.cancelled === true) pending.finish({ cancelled: true });
      else {
        const answers = validateAskAnswers(pending.questions, answer.answers);
        if (!answers) return false;
        pending.finish({ answers });
      }
      return true;
    });
    ipcMain.handle('omp:get-chat-options', (event, owner, query) =>
      withChatWriter(event, owner, writer => writer.getChatOptions(query)));
    ipcMain.handle('omp:set-chat-option', (event, owner, choice) =>
      withChatWriter(event, owner, writer => {
        const change = () => writer.setChatOption(choice);
        return choice && Object.hasOwn(choice, 'id') && callHost ? callHost.changeModel(writer, change) : change();
      }));
    ipcMain.handle('omp:invoke-composer-skill', (event, owner, name, args, images, ...extra) =>
      withChatWriter(event, owner, writer => extra.length ? stale() : writer.invokeComposerSkill(name, args, images)));
    ipcMain.handle('omp:list-code-review-targets', (event, owner, kind, ...extra) =>
      withChatWriter(event, owner, writer => extra.length || writer.surface !== 'interactive' ||
        typeof writer.listCodeReviewTargets !== 'function' ? stale() : writer.listCodeReviewTargets(kind)));
    ipcMain.handle('omp:start-code-review', (event, owner, kind, target, ...extra) =>
      withChatWriter(event, owner, writer => extra.length || writer.surface !== 'interactive' ||
        typeof writer.startCodeReview !== 'function' ? stale() : writer.startCodeReview(kind, target)));
    ipcMain.handle('omp:composer-extended-context', (event, owner, action, ...extra) =>
      withChatWriter(event, owner, writer => extra.length || !['read', 'status', 'on', 'off'].includes(action)
        ? stale() : writer.composerExtendedContext(action)));
    ipcMain.handle('omp:set-composer-advisor', (event, owner, enabled, ...extra) =>
      withChatWriter(event, owner, writer => extra.length ? stale() : writer.setComposerAdvisor(enabled)));
    ipcMain.handle('omp:compact-composer-context', (event, owner, ...extra) =>
      withChatWriter(event, owner, writer => extra.length ? stale() : writer.compactComposerContext()));
    ipcMain.handle('omp:list-composer-mcp', (event, owner, ...extra) =>
      withChatWriter(event, owner, writer => extra.length ? stale() : writer.listComposerMcp()));
    ipcMain.handle('omp:btw-ask', (event, owner, request, ...extra) =>
      withChatWriter(event, owner, writer => {
        if (extra.length || !request || typeof request !== 'object') return stale();
        if (typeof writer.btwAsk !== 'function') {
          return { status: 'unavailable', message: 'Side chat (/btw) is unavailable while this chat is in interactive mode.' };
        }
        return writer.btwAsk(request);
      }));
    ipcMain.handle('omp:btw-cancel', (event, owner, recordId, ...extra) =>
      withChatWriter(event, owner, writer => {
        if (extra.length) return stale();
        if (typeof writer.btwCancel !== 'function') return { status: 'idle' };
        return writer.btwCancel(recordId);
      }));
    ipcMain.handle('omp:btw-history', (event, owner, ...extra) =>
      withChatWriter(event, owner, writer => {
        if (extra.length) return stale();
        if (typeof writer.btwHistory !== 'function') return { status: 'ready', records: [] };
        return writer.btwHistory();
      }));
    ipcMain.handle('omp:prompt', (event, owner, message, images = []) => {
      if (assistantWorkspaces?.isAssistantTurnActive?.(view, connection, owner)) {
        return { status: 'busy', message: 'Dot is currently running a turn on this chat. Stop it or wait for it to settle.' };
      }
      return connection?.surface === 'interactive' ? withOwner(event, owner, writer =>
        writer.surface === 'interactive' ? writer.send(message, images) : stale()) :
        withChatWriter(event, owner, writer => writer.prompt(message, images));
    });
    ipcMain.handle('omp:steer', (event, owner, message, images) => {
      if (assistantWorkspaces?.isAssistantTurnActive?.(view, connection, owner)) {
        return { status: 'busy', message: 'Dot is currently running a turn on this chat. Stop it or wait for it to settle.' };
      }
      return withChatWriter(event, owner, writer => writer.steer(message, images));
    });
    async function finishConversationBranch(writer, request, branch, fork = false) {
      const unavailable = { status: 'uncertain',
        message: 'OMP may have created a sibling, but its identity could not be verified. Refresh sessions before sending.' };
      try {
        const selection = catalog.currentScope()?.request;
        if (!selection) throw new Error('source catalog unavailable');
        let cursor, sourceRow, branchRow;
        do {
          const page = await catalog.list({ cwd: selection.cwd, profile: selection.profile,
            cursor, version: selectedVersion, env: process.env });
          if (page.status !== 'ready') throw new Error('catalog unavailable');
          for (const row of page.sessions) {
            if (row.id === branch.sessionId) {
              if (branchRow) throw new Error('ambiguous sibling');
              branchRow = row;
            }
            if (row.id === branch.sourceSessionId) {
              if (sourceRow) throw new Error('ambiguous source');
              sourceRow = row;
            }
          }
          cursor = page.nextCursor;
        } while (cursor && (!sourceRow || !branchRow));
        if (!sourceRow || !branchRow) throw new Error('missing identity');
        const source = await catalog.resolve(sourceRow.handle);
        const sibling = await catalog.resolve(branchRow.handle);
        if (source.status !== 'ready' || source.path !== branch.sourcePath ||
            source.identity !== branch.sourceIdentity ||
            sibling.status !== 'ready' || sibling.path !== branch.branchPath ||
            sibling.identity !== branch.branchIdentity) throw new Error('changed identity');
        const preview = await catalog.preview(branchRow.handle);
        if (preview.status !== 'ready' || preview.leafId !== branch.branchLeafId ||
            preview.history.some(row => row.entryId && !branch.prefixEntryIds.includes(row.entryId))) {
          throw new Error('changed sibling history');
        }
        if (connection !== writer || request.owner !== generation || writer.target?.id !== branch.sessionId ||
            writer.target?.identity !== branch.branchIdentity || (fork &&
            (preview.parentLink?.status !== 'ready' || preview.parentLink.row.handle !== sourceRow.handle))) {
          throw new Error('sibling writer unavailable');
        }
        const panelHandle = writerPanels(writer, { sessionId: branch.sessionId });
        if (!panelHandle) throw new Error('sibling panel unavailable');
        return { status: 'branched', sessionId: branch.sessionId, history: preview.history,
          leafId: preview.leafId, row: branchRow, originalRow: sourceRow,
          panelHandle, draftKey: writerDraftKey(writer, { sessionId: branch.sessionId }),
          ...(preview.parentLink && { parentLink: preview.parentLink }) };
      } catch {
        await writer.stop();
        return unavailable;
      }
    }
    ipcMain.handle('omp:branch-for-edit', (event, request, ...extra) =>
      withChatWriter(event, request?.owner, async writer => {
        if (extra.length || !request || Object.keys(request).length !== 5) return stale();
        const branch = await writer.branchForEdit(request.owner, request.entryId, request.expectedLeafId,
          request.message, request.images);
        if (branch.status !== 'branched') return branch;
        return finishConversationBranch(writer, request, branch);
      }));
    ipcMain.handle('omp:fork-at-message', (event, request, ...extra) =>
      withChatWriter(event, request?.owner, async writer => {
        if (extra.length || !request || typeof request !== 'object' || Array.isArray(request) ||
            Object.keys(request).length !== 3 || !['owner', 'entryId', 'expectedLeafId'].every(key => Object.hasOwn(request, key)))
          return stale();
        if (typeof writer.forkAtMessage !== 'function')
          return { status: 'unavailable', message: 'Branch in new chat requires a structured OMP chat. Close the interactive view and reopen this chat.' };
        const branch = await writer.forkAtMessage(request.entryId, request.expectedLeafId);
        if (branch.status !== 'branched') return branch;
        return finishConversationBranch(writer, request, branch, true);
      }));
    ipcMain.handle('omp:copy-chat-text', (event, ...args) => {
      trusted(event);
      const [text] = args;
      const unavailable = { status: 'unavailable', message: 'Could not copy text.' };
      if (args.length !== 1 || typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_LOGICAL) return unavailable;
      try {
        clipboard.writeText(text);
        return { status: 'done' };
      } catch { return unavailable; }
    });
    ipcMain.handle('omp:open-chat-link', async (event, value, ...extra) => {
      trusted(event);
      const url = !extra.length && externalUrl(value);
      if (!url) return { status: 'unavailable', message: 'This link cannot be opened.' };
      const owner = generation;
      try { await shell.openExternal(url.href); }
      catch { return { status: 'unavailable', message: 'Could not open this link.' }; }
      trusted(event);
      if (owner !== generation) return { status: 'opened' };
      const host = url.hostname.toLowerCase();
      let icon;
      if (faviconCache.has(host)) icon = faviconCache.get(host);
      else {
        icon = await siteFavicon(host, { pagePath: url.pathname }).catch(() => null);
        if (icon) {
          if (faviconCache.size === 64) faviconCache.delete(faviconCache.keys().next().value);
          faviconCache.set(host, icon);
        }
      }
      trusted(event);
      return { status: 'opened', ...(owner === generation && icon && { icon }) };
    });
    ipcMain.handle('omp:fetch-favicon', async (event, value, ...extra) => {
      trusted(event);
      const url = !extra.length && externalUrl(value);
      if (!url) return { status: 'unavailable' };
      const host = url.hostname.toLowerCase();
      if (faviconCache.has(host)) {
        const cached = faviconCache.get(host);
        return cached ? { status: 'ready', host, icon: cached } : { status: 'unavailable', host };
      }
      let pending = faviconInFlight.get(host);
      if (!pending) {
        pending = (async () => {
          let found = await siteFavicon(host, { pagePath: url.pathname }).catch(() => null);
          if (!found && host.includes('.') && !/(?:^|\.)(?:localhost|local|internal|test|example)$/iu.test(host)) {
            try {
              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 3500);
              try {
                const res = await fetch(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`, {
                  signal: controller.signal,
                  headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) OMP-Desktop/1.0' },
                });
                if (res.ok) {
                  const buf = Buffer.from(await res.arrayBuffer());
                  if (buf.length <= 64 * 1024) found = faviconBytes(buf);
                }
              } finally { clearTimeout(timer); }
            } catch {}
          }
          return found;
        })().finally(() => {
          faviconInFlight.delete(host);
        });
        faviconInFlight.set(host, pending);
      }
      const icon = await pending;
      if (faviconCache.size >= 64) faviconCache.delete(faviconCache.keys().next().value);
      faviconCache.set(host, icon || null);
      return icon ? { status: 'ready', host, icon } : { status: 'unavailable', host };
    });
    ipcMain.handle('omp:show-context-menu', (event, payload, ...extra) => {
      trusted(event);
      if (extra.length || !payload || typeof payload !== 'object') return { action: null };
      return new Promise(resolve => {
        let picked = null;
        const choose = action => { picked = action; };
        const template = [];
        const kind = payload.kind;
        if (kind === 'link' && typeof payload.url === 'string') {
          template.push(
            { label: 'Open in embedded browser', click: () => choose('open-embedded') },
            { label: 'Open in external browser', click: () => choose('open-external') },
            { type: 'separator' },
            { label: 'Copy link address', click: () => { clipboard.writeText(payload.url); choose('copied'); } },
          );
        } else if (kind === 'project-html' && typeof payload.path === 'string') {
          template.push(
            { label: 'Open in embedded browser', click: () => choose('open-embedded') },
            { label: 'Open in file explorer', click: () => choose('reveal-in-explorer') },
            { type: 'separator' },
            { label: 'Copy path', click: () => { clipboard.writeText(payload.path); choose('copied'); } },
          );
        } else if (kind === 'project-file' && typeof payload.path === 'string') {
          template.push(
            { label: 'Open in Files panel', click: () => choose('open-files') },
            { label: 'Open in file explorer', click: () => choose('reveal-in-explorer') },
            { type: 'separator' },
            { label: 'Copy path', click: () => { clipboard.writeText(payload.path); choose('copied'); } },
          );
        } else if (kind === 'image') {
          template.push(
            { label: 'Copy image', click: () => choose('copy-image') },
            { label: 'Open full size', click: () => choose('open-image') },
            ...(payload.canReveal ? [
              { type: 'separator' },
              { label: 'Open in file explorer', click: () => choose('reveal-in-explorer') },
            ] : []),
          );
        } else if (kind === 'editable') {
          if (payload.hasSelection) {
            template.push(
              { role: 'cut' },
              { role: 'copy' },
            );
          }
          template.push(
            { role: 'paste' },
            { type: 'separator' },
            { role: 'selectAll' },
          );
        } else if (kind === 'session') {
          template.push(
            { label: 'Rename…', click: () => choose('rename') },
            ...(payload.canPin ? [{ label: payload.pinned ? 'Unpin chat' : 'Pin chat', click: () => choose('pin') }] : []),
            { label: 'Archive…', click: () => choose('archive') },
            { type: 'separator' },
            { label: 'Delete…', click: () => choose('delete') },
          );
        } else if (kind === 'workspace') {
          template.push(
            { label: 'New chat in this folder', click: () => choose('new-chat') },
            ...(payload.canManage !== false ? [
              { type: 'separator' },
              { label: 'Archive all chats…', click: () => choose('archive') },
              { label: 'Delete all chats…', click: () => choose('delete') },
            ] : []),
          );
        } else {
          if (payload.hasSelection) template.push({ role: 'copy' });
          if (payload.canCopyReply) template.push({ label: 'Copy reply', click: () => choose('copy-reply') });
          if (!template.length) template.push({ role: 'selectAll' });
        }
        const targetWindow = BrowserWindow.fromWebContents(event.sender) || mainWindow;
        if (!targetWindow || targetWindow.isDestroyed()) {
          resolve({ action: null });
          return;
        }
        const menu = Menu.buildFromTemplate(template);
        menu.popup({
          window: targetWindow,
          callback: () => resolve({ action: picked }),
        });
      });
    });
    ipcMain.handle('omp:get-chat-session-info', (event, owner, ...extra) =>
      withChatWriter(event, owner, writer => extra.length ? stale() : writer.getSessionInfo()));
    ipcMain.handle('omp:copy-chat-journal-path', (event, owner, ...extra) =>
      withChatWriter(event, owner, async writer => {
        const unavailable = { status: 'unavailable', message: 'Could not copy the journal path.' };
        if (extra.length) return unavailable;
        const file = await writer.verifiedJournalForClipboard();
        if (!file || connection !== writer || owner !== generation) return unavailable;
        try { clipboard.writeText(file); return { status: 'done' }; }
        catch { return unavailable; }
      }));
    ipcMain.handle('omp:retry-reply', (event, owner, failedEntryId, ...extra) =>
      withChatWriter(event, owner, writer => {
        if (extra.length) return stale();
        return writer.retry(failedEntryId, async () => {
          trusted(event);
          if (connection !== writer || owner !== generation) return false;
          const { response } = await workspaceMessageBox({
            type: 'warning', title: 'Retry failed OMP reply',
            message: 'OMP may retry failed tools. Completed calls aren’t replayed by this action.',
            buttons: ['Cancel', 'Retry reply'], defaultId: 0, cancelId: 0, noLink: true,
          });
          return response === 1 && connection === writer && owner === generation;
        });
      }));
    function computerUseReconnectHint() {
      if (connection?.mode === 'text') return 'Computer Use requires a tool-enabled chat.';
      if (!supportsNativeDesktopFeatures(selectedVersion)) return 'Update the installed OMP CLI to use Computer Use.';
      if (connection?.surface === 'interactive')
        return 'Computer Use needs a regular Tools connection. After leaving any active mode, open Chat details → Reconnect chat.';
      return 'Computer Use is enabled. Open Chat details → Reconnect chat to load it for this chat.';
    }
    ipcMain.handle('omp:computer-use-status', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      try {
        const status = await computerUseHost.status(activeComputerUseWriter);
        trusted(event);
        return {
          ...status,
          connected: Boolean(connection),
          instrumented: Boolean(activeComputerUseWriter && status.instrumented),
          ...(status.enabled && connection && !status.instrumented && {
            diagnostic: [status.diagnostic, computerUseReconnectHint()].filter(Boolean).join(' '),
          }),
        };
      } catch {
        return { enabled: false, supported: false, state: 'unavailable', generation: 0, diagnostic: 'Could not read Computer Use availability.', connected: Boolean(connection), instrumented: false };
      }
    });
    ipcMain.handle('omp:computer-use-check', async (event, ...extra) => {
      trusted(event);
      if (extra.length) return stale();
      if (process.platform !== 'linux') return { status: 'unavailable', diagnostic: 'Linux Computer Use is available only on Linux.', readiness: null, limitations: [] };
      try {
        const result = await computerUseHost.check();
        trusted(event);
        return result;
      } catch {
        return { status: 'unavailable', diagnostic: 'Could not check the Linux Computer Use helper.', readiness: null, limitations: [] };
      }
    });
    ipcMain.handle('omp:computer-use-enabled', async (event, enabled, ...extra) => {
      trusted(event);
      if (extra.length || typeof enabled !== 'boolean') return stale();
      if (process.platform !== 'linux') {
        return { status: 'unavailable', state: 'unavailable', enabled: false, supported: false, diagnostic: 'Linux Computer Use is available only on Linux.' };
      }
      if (enabled) {
        if (computerUseHost.enabled) {
          const status = await computerUseHost.status(activeComputerUseWriter);
          trusted(event);
          return {
            ...status, status: status.state, enabled: true, connected: Boolean(connection),
            instrumented: Boolean(activeComputerUseWriter && status.instrumented),
          };
        }
        const { response } = await workspaceMessageBox({
          type: 'question',
          title: 'Enable Linux computer use?',
          message: 'Enable Computer Use for new tool-enabled chats?',
          detail: 'This preference is remembered across Desktop launches and loads the plugin into newly started tool-enabled chats using the external installed helper. Enabling does not observe the screen or control input; per-turn prompts remain the default (first use each Desktop launch asks once until Stop, Disable or quit), and Always allow can be selected separately in Settings → Computer Use. Dot desktop access is a separate permission. OMP tool approvals and OS prompts still apply.',
          buttons: ['Cancel', 'Enable Computer Use'], defaultId: 0, cancelId: 0, noLink: true,
        });
        trusted(event);
        if (response !== 1) return { status: 'canceled', state: 'off', enabled: false };
        const result = await computerUseHost.setEnabled(true);
        if (result.status === 'ready') {
          try { await writeComputerUsePreferences(app.getPath('userData'), { enabled: true }); } catch { /* preference persistence is best-effort */ }
        }
        trusted(event);
        const status = await computerUseHost.status(activeComputerUseWriter);
        const connected = Boolean(connection);
        const instrumented = Boolean(activeComputerUseWriter && status.instrumented);

        const diagnostic = result.status === 'ready' && connected && !instrumented
          ? computerUseReconnectHint()
          : result.diagnostic || status.diagnostic;
        const payload = {
          ...status, ...result,
          status: result.status,
          state: result.status === 'ready' ? 'ready' : result.status === 'off' ? 'off' : 'unavailable',
          enabled: computerUseHost.enabled, supported: true, connected, instrumented,
          ...(diagnostic ? { diagnostic } : {}),
        };
        if (result.status === 'ready' && connected && !instrumented) payload.btnNote = diagnostic;
        if (!contents.isDestroyed() && contents.mainFrame.url === pageUrl) {
          contents.send('omp:computer-use-state', {
            state: payload.state, enabled: payload.enabled, supported: true,
            generation: status.generation, instrumented, connected,
            ...(diagnostic ? { diagnostic } : {}),
          });
        }
        return payload;
      }
      const result = await computerUseHost.setEnabled(false);
      try { await codexDotHost?.revokeComputerAccess?.(); } catch { /* ignore */ }
      try { await writeComputerUsePreferences(app.getPath('userData'), { enabled: false, permission: 'session' }); } catch { /* preference persistence is best-effort */ }
      trusted(event);
      const status = await computerUseHost.status(null);
      const payload = {
        ...status, ...result,
        status: 'off', state: 'off', enabled: false, supported: true,
        permission: 'session', permissionGranted: false,
        connected: Boolean(connection), instrumented: false,
      };
      if (!contents.isDestroyed() && contents.mainFrame.url === pageUrl) {
        contents.send('omp:computer-use-state', {
          state: 'off', enabled: false, supported: true, generation: status.generation,
          permission: 'session', permissionGranted: false,
          connected: Boolean(connection), instrumented: false, diagnostic: 'Computer Use is disabled.',
        });
      }
      return payload;
    });
    ipcMain.handle('omp:computer-use-permission', async (event, permission, ...extra) => {
      trusted(event);
      if (extra.length || (permission !== 'session' && permission !== 'always')) return stale();
      if (process.platform !== 'linux') {
        return { status: 'unavailable', state: 'unavailable', enabled: false, supported: false, permission: 'session', permissionGranted: false, diagnostic: 'Linux Computer Use is available only on Linux.' };
      }
      if (permission === 'always') {
        if (!computerUseHost.enabled) {
          return { status: 'unavailable', state: 'off', enabled: false, supported: true, permission: 'session', permissionGranted: false, diagnostic: 'Enable Computer Use before saving Always allow permission.' };
        }
        const { response } = await workspaceMessageBox({
          type: 'question',
          title: 'Always allow Computer Use?',
          message: 'Allow OMP chats on this Linux desktop to use Computer Use without asking each turn?',
          detail: 'This remembered permission applies to OMP chats using Computer Use while it stays enabled. Screen and accessibility contents may reach the model. Stop ends the current turn but keeps the saved permission. Choosing Ask once or disabling Computer Use revokes it. Locking or suspending stops current activity but does not clear the saved permission.',
          buttons: ['Cancel', 'Always allow'], defaultId: 0, cancelId: 0, noLink: true,
        });
        trusted(event);
        if (response !== 1) return { status: 'canceled' };
        const result = await computerUseHost.setPermission('always');
        if (result.status === 'ready') {
          try { await writeComputerUsePreferences(app.getPath('userData'), { permission: 'always' }); } catch { /* preference persistence is best-effort */ }
        }
        trusted(event);
        const status = await computerUseHost.status(activeComputerUseWriter);
        return { ...result, ...status, status: result.status, connected: Boolean(connection), instrumented: Boolean(activeComputerUseWriter && status.instrumented) };
      }
      const result = await computerUseHost.setPermission('session');
      try { await writeComputerUsePreferences(app.getPath('userData'), { permission: 'session' }); } catch { /* preference persistence is best-effort */ }
      trusted(event);
      const status = await computerUseHost.status(activeComputerUseWriter);
      return { ...result, ...status, status: result.status, connected: Boolean(connection), instrumented: Boolean(activeComputerUseWriter && status.instrumented) };
    });
    ipcMain.handle('omp:computer-use-stop', async (event, expected, ...extra) => {
      trusted(event);
      if (extra.length || !Number.isSafeInteger(expected) || expected < 0 || chatWindows.active !== view) return stale();
      try {
        const result = await computerUseHost.stop(expected);
        trusted(event);
        return result;
      } catch {
        return { status: 'error', message: 'Could not stop Computer Use.' };
      }
    });
    ipcMain.handle('omp:abort-turn', async (event, owner) => {
      trusted(event);
      if (owner !== generation) return stale();
      if (!connection) return { status: 'idle' };
      return abortWriterTurn(connection);
    });
  }
  return createWindow();
}

app.whenReady().then(async () => {
  const userData = app.getPath('userData');
  inkHost = createInkHost({ BrowserWindow, screen, ipcMain });
  computerUseHost = createComputerUseHost({ screen, inkHost });
  codexDictationBridge = createCodexDictationBridge({ env: process.env });
  try { await codexDictationBridge.start(); }
  catch { /* Codex dictation stays unavailable; OMP local/OpenRouter remain usable. */ }
  try {
    const prefs = await readComputerUsePreferences(userData);
    computerUseHost.restorePersistedEnabled(prefs.enabled, prefs.permission);
  } catch { /* fall back to off when preferences cannot be read */ }
  callHost = createCallHost({
    BrowserWindow, ipcMain, screen, dialog, inkHost, globalShortcut, desktopCapturer, MessageChannelMain,
    geminiConnection,
    userDataDir: userData, mainPageUrl: pageUrl, env: process.env,
    hasExplicitOzonePlatform: Boolean(explicitOzonePlatform() !== null && explicitOzonePlatform() !== 'x11'),
    onCallState: state => broadcastLiveAssistantState(state),
    onToggleRequested: () => {
      const target = (chatWindows.active && !chatWindows.active.webContents.isDestroyed())
        ? chatWindows.active
        : [...allWorkspaceViews].find(v => !v.webContents.isDestroyed());
      if (target) {
        try { target.webContents.send('omp:live-assistant-toggle'); } catch { /* ignore */ }
      }
    },
  });
  powerMonitor?.on?.('lock-screen', () => {
    inlineHost.invalidate();
    void callHost?.invalidate();
    void computerUseHost?.releaseAll();
    void codexDotHost?.computerPowerEvent?.('lock');
  });
  powerMonitor?.on?.('unlock-screen', () => {
    void codexDotHost?.computerPowerEvent?.('unlock');
  });
  powerMonitor?.on?.('suspend', () => {
    inlineHost.invalidate();
    void callHost?.invalidate();
    void computerUseHost?.releaseAll();
    void codexDotHost?.computerPowerEvent?.('suspend');
  });
  powerMonitor?.on?.('resume', () => {
    void codexDotHost?.computerPowerEvent?.('resume');
  });
  ensureBackgroundHosts();
  createWorkspace();
});

let quitting, drained = false;
app.on('before-quit', event => {
  explicitQuit = true;
  mascotHost?.destroy();
  trayHost?.destroy();
  stopAllStatsServers();
  closeGeneratedHtmlBrowsers();
  if (drained) return;
  event.preventDefault();
  if (!quitting) {
    inlineHost.invalidate();
    const liveShutdown = callHost ? callHost.shutdown().catch(() => {}) : Promise.resolve();
    void computerUseHost?.releaseAll();
    if (foregroundWindow && !foregroundWindow.isDestroyed()) {
      try { foregroundWindow.destroy(); } catch { /* ignore */ }
    }
    workspaceShells?.shutdown();
    workspaceBrowsers?.shutdown();
    const assistantShutdown = assistantHost?.shutdown?.().catch(() => {}) ?? Promise.resolve();
    const dotShutdown = codexDotHost?.shutdown?.().catch(() => {}) ?? Promise.resolve();
    void browserBridge?.close();
    management?.abort();
    const bridgeShutdown = codexDictationBridge?.shutdown?.().catch(() => {}) ?? Promise.resolve();
    const drainWork = Promise.allSettled([
      chatWindows.shutdown(), management?.finished, liveShutdown, bridgeShutdown, assistantShutdown, dotShutdown,
      liveShutdown.then(() => computerUseHost?.shutdown()), liveShutdown.then(() => inkHost?.shutdown()),
    ]);
    const deadline = new Promise(resolve => {
      const t = setTimeout(resolve, 2500);
      t.unref?.();
    });
    quitting = Promise.race([drainWork, deadline]).then(() => {
      stopAllStatsServers();
      if (foregroundWindow && !foregroundWindow.isDestroyed()) {
        try { foregroundWindow.destroy(); } catch { /* ignore */ }
      }
      drained = true;
      app.exit(0);
    });
  }
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && (explicitQuit || !trayHost?.isActive())) app.quit();
});
app.on('activate', () => {
  showMainWindow();
});
