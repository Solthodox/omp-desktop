const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, shell } = require('electron');
const { detect, probe } = require('./features/installation/discovery.cjs');
const { inspectWorkspace } = require('./features/workspace/workspace.cjs');
const { inspectGit } = require('./features/git/git-panel.cjs');
const { RpcConnection } = require('./features/chat/rpc-connection.cjs');
const { MAX_LOGICAL } = require('./features/chat/rpc-frame.cjs');
const { externalUrl, siteFavicon } = require('./features/chat/external-links.cjs');
const { inspectProjectFiles } = require('./features/files/project-files.cjs');
const { completeProjectFiles, FILE_ERROR } = require('./features/files/file-mentions.cjs');
const { createChatImagePreview } = require('./features/files/chat-image-preview.cjs');
const { validatePngImages } = require('./features/attachments/image-input.cjs');
const { SessionCatalog } = require('./features/sessions/session-catalog.cjs');
const { prepareResume } = require('./features/sessions/session-resume.cjs');
const { PanelScope } = require('./features/workspace/panel-scope.cjs');
const { manageSessions } = require('./features/sessions/session-management.cjs');
const { restoreSessionArchive } = require('./features/sessions/session-restore.cjs');
const { setSessionPinned } = require('./features/sessions/session-pin.cjs');

const page = path.join(__dirname, 'features', 'workspace', 'renderer', 'index.html');
const pageUrl = pathToFileURL(page).href;
let mainWindow;
let selectedExecutable;
let selectedVersion;
let catalog;
let panels;
let previewChatImage;
let connection;
let generation = 0;
let highlightedHandle;
let management;
let project, proposedFolder, bootPending;
let faviconCache = new Map();

function launchFolder() {
  const cwd = process.cwd();
  const install = path.dirname(process.execPath);
  return cwd === path.parse(cwd).root || (app.isPackaged && (cwd === install || cwd.startsWith(install + path.sep))) ?
    app.getPath('home') : cwd;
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

function nextGeneration() {
  management?.abort();
  proposedFolder = undefined;
  return ++generation;
}

function invalidateScope() {
  nextGeneration();
  highlightedHandle = undefined;
  catalog.clear();
  panels.project();
}

const stale = () => ({ status: 'unavailable', message: 'This selection changed. Refresh sessions and retry.' });
const isHandle = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

async function withChatWriter(event, owner, operation) {
  trusted(event);
  const writer = connection;
  if (!writer || owner !== generation) return stale();
  try {
    const result = await operation(writer);
    if (owner !== generation) return stale();
    if (connection === writer) return result;
    if (result?.status === 'uncertain') return result;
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

async function startWriter(event, owner, selection, options) {
  if (owner !== generation || connection) return stale();
  if (management) return { status: 'unavailable', message: 'Wait for the saved chat operation to finish.' };
  trusted(event);
  const candidate = new RpcConnection(selectedExecutable, selection, {
    ...options, isOwner: () => current() && !candidate.stopping,
    showDialog: options => {
      if (!current() || candidate.stopping) throw new Error('The requesting OMP session has closed.');
      return dialog.showMessageBox(mainWindow, options);
    },
  });
  connection = candidate;
  const current = () => connection === candidate && owner === generation &&
    mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.mainFrame.url === pageUrl;
  candidate.onClose = message => {
    if (current()) {
      if (candidate.mode !== 'startup') panels.block();
      mainWindow.webContents.send('omp:connection-closed', { generation: owner, message });
    }
    if (connection === candidate) connection = undefined;
  };
  candidate.onTurn = update => {
    if (!current()) return;
    if (update.kind === 'identity-check' || update.kind === 'identity-error') panels.block();
    if (update.kind === 'identity') {
      update = { ...update, panelHandle: panels.writer(candidate, update, selectedVersion), draftKey: writerDraftKey(candidate, update) };
    }
    mainWindow.webContents.send('omp:turn-event', { ...update, generation: owner });
  };
  try {
    const result = await candidate.start();
    if (current()) {
      const panelHandle = result.mode === 'startup' ? null : panels.writer(candidate, result, selectedVersion);
      return { ...result, generation: owner, panelHandle, draftKey: writerDraftKey(candidate, result) };
    }
    await candidate.stop();
    return stale();
  } catch (error) {
    if (connection === candidate) connection = undefined;
    return { status: 'error', message: error.message };
  }
}

function trusted(event) {
  if (!mainWindow || mainWindow.isDestroyed() ||
      event.sender !== mainWindow.webContents ||
      event.senderFrame !== mainWindow.webContents.mainFrame ||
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
  management = { abort: () => controller.abort(), finished };
  try { return await perform(controller.signal); }
  finally { management = undefined; resolve(); }
}

function createWindow() {
  project = launchFolder();
  bootPending = true;
  catalog = new SessionCatalog();
  faviconCache = new Map();
  panels = new PanelScope(catalog);
  previewChatImage = createChatImagePreview(panels);
  mainWindow = new BrowserWindow({
    width: 1080, height: 750, minWidth: 520, minHeight: 510,
    title: 'OMP desktop',
    icon: path.join(__dirname, 'features', 'workspace', 'brand', '512x512.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false, contextIsolation: true, sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', event => event.preventDefault());
  mainWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  const discardDocument = () => {
    invalidateScope();
    void connection?.stop();
  };
  mainWindow.webContents.on('did-start-navigation', discardDocument);
  mainWindow.webContents.on('render-process-gone', discardDocument);
  mainWindow.on('closed', () => {
    discardDocument();
    mainWindow = undefined;
  });
  mainWindow.loadFile(page);
}

app.whenReady().then(() => {
  ipcMain.handle('omp:detect', async (event) => {
    trusted(event);
    if (connection?.stopping) await connection.stop();
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect before changing the executable.' };
    const revision = generation;
    const result = await detect();
    trusted(event);
    if (revision !== generation || connection) return stale();
    invalidateScope();
    selectedVersion = result.version;
    selectedExecutable = result.status === 'ready' ? result.path : undefined;
    return detectionResult(result);
  });
  ipcMain.handle('omp:locate', async (event) => {
    trusted(event);
    if (connection) return { status: 'error', message: 'Disconnect before changing the executable.' };
    const revision = generation;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Select the installed omp executable', properties: ['openFile'],
    });
    if (canceled || !filePaths.length) return { status: 'canceled' };
    const result = await probe(filePaths[0]);
    trusted(event);
    if (revision !== generation || connection) return stale();
    if (result.status === 'ready') {
      invalidateScope();
      selectedExecutable = result.path;
      selectedVersion = result.version;
    }
    return detectionResult(result);
  });
  ipcMain.handle('omp:choose-project', async (event) => {
    trusted(event);
    const revision = generation;
    proposedFolder = undefined;
    const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
      title: 'Choose working folder', defaultPath: project, properties: ['openDirectory'],
    });
    trusted(event);
    if (canceled || filePaths.length !== 1) return { status: 'canceled' };
    if (revision !== generation) return stale();
    proposedFolder = { token: randomUUID(), path: filePaths[0] };
    return { status: 'selected', ...proposedFolder };
  });
  ipcMain.handle('omp:use-project', async (event, token) => {
    trusted(event);
    if (connection || !proposedFolder || proposedFolder.token !== token) return stale();
    const chosen = proposedFolder.path;
    proposedFolder = undefined;
    const revision = generation;
    try {
      const dir = await fs.realpath(chosen);
      if (!(await fs.stat(dir)).isDirectory()) throw new Error();
      trusted(event);
      if (revision !== generation || connection) return stale();
      invalidateScope();
      project = dir;
      return { status: 'selected', path: project };
    } catch { return { status: 'unavailable', message: 'That folder is no longer available. Choose another folder.' }; }
  });
  ipcMain.handle('omp:inspect-workspace', async (event, selection) => {
    trusted(event);
    if (selection && (typeof selection !== 'object' || 'cwd' in selection)) return stale();
    return inspectWorkspace(selectedExecutable, { cwd: project, profile: selection?.profile });
  });
  ipcMain.handle('omp:clear-session-selection', event => {
    trusted(event);
    if (!connection) invalidateScope();
  });
  ipcMain.handle('omp:select-session', async (event, request) => {
    trusted(event);
    if (connection || typeof request?.handle !== 'string' || Object.keys(request).length !== 1) return stale();
    const owner = nextGeneration();
    highlightedHandle = request.handle;
    panels.select(highlightedHandle);
    const result = await catalog.resolve(highlightedHandle);
    if (owner !== generation) return stale();
    if (result.status !== 'ready') return result;
    return { status: 'selected', handle: highlightedHandle, draftKey: result.draftKey };
  });
  ipcMain.handle('omp:list-sessions', (event, selection) => {
    trusted(event);
    if (selection && (typeof selection !== 'object' || 'cwd' in selection)) return stale();
    return catalog.list({
      cwd: project, profile: selection?.profile, cursor: selection?.cursor,
      version: selectedVersion, env: process.env,
    });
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
    return owner === generation ? result : stale();
  });
  ipcMain.handle('omp:verified-chat-history', (event, owner, ...extra) =>
    withChatWriter(event, owner, async writer => {
      if (extra.length || !writer.hasVerifiedProject() || writer.activeTurn) return stale();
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
      const preview = await catalog.preview(row.handle);
      return preview.status === 'ready' ? { ...preview, row, sessionId: writer.target.id } : preview;
    }));
  ipcMain.handle('omp:manage-sessions', (event, request) => inMaintenance(event, signal =>
    manageSessions(request, {
      catalog, executable: selectedExecutable, version: selectedVersion, signal,
      helper: maintenanceHelper('omp-manage.mjs'), writer: () => connection,
      confirm: options => { trusted(event); return dialog.showMessageBox(mainWindow, options); },
    })));
  ipcMain.handle('omp:restore-session-archive', (event, ...args) => inMaintenance(event, signal => {
    if (args.length) return stale();
    const owner = generation;
    return restoreSessionArchive({
      catalog, snapshot: catalog.currentScope(), executable: selectedExecutable, version: selectedVersion, signal,
      helper: maintenanceHelper('omp-restore.mjs'), writer: () => connection, isCurrent: () => owner === generation,
      pick: options => { trusted(event); return dialog.showOpenDialog(mainWindow, options); },
      confirm: options => { trusted(event); return dialog.showMessageBox(mainWindow, options); },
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
  ipcMain.handle('omp:inspect-git', async (event, selection) => {
    trusted(event);
    return panels.inspect(panelRequest(selection), { file: selection?.file }, inspectGit);
  });
  ipcMain.handle('omp:project-files', async (event, selection) => {
    trusted(event);
    return panels.inspect(panelRequest(selection), { relative: selection?.relative, action: selection?.action }, inspectProjectFiles);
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
        !['handle', 'relative', 'data'].every(key => Object.hasOwn(request, key)) ||
        typeof request.handle !== 'string' || request.handle !== panels.handle ||
        typeof request.relative !== 'string' || typeof request.data !== 'string' ||
        request.data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4 ||
        ('sourceData' in request && (typeof request.sourceData !== 'string' ||
          request.sourceData.length > Math.ceil(8 * 1024 * 1024 / 3) * 4))) return unavailable;
    const owner = generation;
    const source = await previewChatImage({ handle: request.handle, relative: request.relative });
    trusted(event);
    if (owner !== generation || panels.handle !== request.handle || source.status !== 'ready' ||
        (source.mimeType === 'image/png' ? source.data !== request.data : source.data !== request.sourceData)) return unavailable;
    try {
      validatePngImages([{ type: 'image', mimeType: 'image/png', data: request.data }]);
      const image = nativeImage.createFromBuffer(Buffer.from(request.data, 'base64'));
      if (image.isEmpty() || image.getSize().width * image.getSize().height > 16 * 1024 * 1024) return unavailable;
      await clipboard.write([new ClipboardItem({
        'image/png': new Blob([Buffer.from(request.data, 'base64')], { type: 'image/png' }),
      })]);
      return { status: 'done' };
    } catch { return unavailable; }
  });
  ipcMain.handle('omp:complete-project-files', async (event, request, ...extra) => {
    trusted(event);
    const unavailable = { status: 'unavailable', message: FILE_ERROR };
    if (process.platform !== 'linux' || !['19.4.5', '19.4.7'].includes(selectedVersion) || extra.length ||
        typeof request?.query !== 'string' || request.query.length > 120 || Object.keys(request).length !== 2) return unavailable;
    if (isHandle(request.handle) && !connection) {
      const owner = generation;
      const result = await panels.inspect({ handle: request.handle }, { query: request.query }, completeProjectFiles);
      return owner === generation && !connection ? result : unavailable;
    }
    const writer = connection;
    if (!Number.isSafeInteger(request.owner) || request.owner !== generation || !writer?.hasVerifiedProject()) return unavailable;
    const revision = writer.verifiedRevision;
    const result = await completeProjectFiles({ cwd: writer.cwd, query: request.query });
    return writer === connection && request.owner === generation && writer.hasVerifiedProject() &&
      revision === writer.verifiedRevision ? result : unavailable;
  });
  ipcMain.handle('omp:connect', async (event, selection) => {
    trusted(event);
    if (!selection || selection.newChat !== true || !['text', 'tools'].includes(selection.mode) ||
        Object.keys(selection).some(key => !['newChat', 'mode', 'profile'].includes(key))) return stale();
    if (connection) return { status: 'error', message: 'Disconnect the active OMP session first.' };
    const owner = nextGeneration();
    panels.block();
    highlightedHandle = undefined;
    return startWriter(event, owner, {
      cwd: project, profile: selection?.profile, mode: selection?.mode,
    }, { newSession: true, version: selectedVersion });
  });
  ipcMain.handle('omp:resume-session', async (event, request) => {
    trusted(event);
    if (connection) return { status: 'unavailable', message: 'Disconnect the active OMP session first.' };
    if (!request || !['text', 'tools'].includes(request.mode) || typeof request.handle !== 'string' ||
        Object.keys(request).some(key => key !== 'handle' && key !== 'mode')) return stale();
    if (request.handle !== highlightedHandle) return stale();
    const owner = nextGeneration();
    const checked = await prepareResume(catalog, request.handle, selectedExecutable, { version: selectedVersion });
    if (owner !== generation) return stale();
    if (checked.status !== 'ready') return checked;
    const { resume } = checked;
    return startWriter(event, owner, { cwd: resume.cwd, profile: resume.profile, mode: request.mode }, { resume });
  });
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
    if (forSwitch && (connection?.activeTurn || connection?.checking)) {
      return { status: 'unavailable', message: 'Stop the current turn and wait for OMP to settle before switching chats.' };
    }
    const writer = connection;
    const emptyNew = !forSwitch && writer?.newSession && writer.validated && !writer.activeTurn &&
      !writer.firstWriteChecked && !writer.proposed && !writer.target?.identity;
    await writer?.stop();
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
  ipcMain.handle('omp:get-chat-options', (event, owner, query) =>
    withChatWriter(event, owner, writer => writer.getChatOptions(query)));
  ipcMain.handle('omp:set-chat-option', (event, owner, choice) =>
    withChatWriter(event, owner, writer => writer.setChatOption(choice)));
  ipcMain.handle('omp:prompt', (event, owner, message, images) =>
    withChatWriter(event, owner, writer => writer.prompt(message, images)));
  ipcMain.handle('omp:steer', (event, owner, message, images) =>
    withChatWriter(event, owner, writer => writer.steer(message, images)));
  ipcMain.handle('omp:branch-for-edit', (event, request, ...extra) =>
    withChatWriter(event, request?.owner, async writer => {
      if (extra.length || !request || Object.keys(request).length !== 5) return stale();
      const branch = await writer.branchForEdit(request.owner, request.entryId, request.expectedLeafId,
        request.message, request.images);
      if (branch.status !== 'branched') return branch;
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
        const panelHandle = panels.writer(writer, { sessionId: branch.sessionId }, selectedVersion);
        if (!panelHandle) throw new Error('sibling panel unavailable');
        return { status: 'branched', sessionId: branch.sessionId, history: preview.history,
          leafId: preview.leafId, row: branchRow, originalRow: sourceRow,
          panelHandle, draftKey: writerDraftKey(writer, { sessionId: branch.sessionId }) };
      } catch {
        await writer.stop();
        return unavailable;
      }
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
        const { response } = await dialog.showMessageBox(mainWindow, {
          type: 'warning', title: 'Retry failed OMP reply',
          message: 'OMP may retry failed tools. Completed calls aren’t replayed by this action.',
          buttons: ['Cancel', 'Retry reply'], defaultId: 0, cancelId: 0, noLink: true,
        });
        return response === 1 && connection === writer && owner === generation;
      });
    }));
  ipcMain.handle('omp:abort-turn', async (event, owner) => {
    trusted(event);
    if (owner !== generation) return stale();
    if (!connection) return { status: 'idle' };
    try { return await connection.abortTurn(); }
    catch (error) {
      if (owner !== generation) return stale();
      return { status: error.uncertain ? 'uncertain' : 'error', message: error.message };
    }
  });
  createWindow();
});

app.on('before-quit', event => {
  if (!management) return;
  event.preventDefault();
  management.abort();
  void management.finished.then(() => app.quit());
});
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
