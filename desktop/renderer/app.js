const statusText = document.getElementById('status');
const details = document.getElementById('details');
const executable = document.getElementById('executable');
const version = document.getElementById('version');
const rescan = document.getElementById('rescan');
const locate = document.getElementById('locate');
const projectPath = document.getElementById('project-path');
const chooseProject = document.getElementById('choose-project');
const profileMode = document.getElementById('profile-mode');
const profileNameField = document.getElementById('profile-name-field');
const profileName = document.getElementById('profile-name');
const inspect = document.getElementById('inspect-workspace');
const scopeStatus = document.getElementById('scope-status');
const scopeDetails = document.getElementById('scope-details');
const refreshGit = document.getElementById('refresh-git');
const gitStatus = document.getElementById('git-status');
const gitRoot = document.getElementById('git-root');
const gitFiles = document.getElementById('git-files');
const gitPreview = document.getElementById('git-preview');
const tabGit = document.getElementById('tab-git');
const tabFiles = document.getElementById('tab-files');
const gitPanel = document.getElementById('git-panel');
const filesPanel = document.getElementById('files-panel');
const refreshFiles = document.getElementById('refresh-files');
const filesStatus = document.getElementById('files-status');
const filesLocation = document.getElementById('files-location');
const filesList = document.getElementById('files-list');
const filePreview = document.getElementById('file-preview');
const fileText = document.getElementById('file-text');
const fileImage = document.getElementById('file-image');
const fileNote = document.getElementById('file-note');
let filesBusy = false;
let filesRevision = 0;
let filesRelative = '';
const connectOmp = document.getElementById('connect-omp');
const disconnectOmp = document.getElementById('disconnect-omp');
const connectionStatus = document.getElementById('connection-status');
const connectionDetails = document.getElementById('connection-details');
const textOnlyMode = document.getElementById('text-only-mode');
const turnPreview = document.getElementById('turn-preview');
const turns = document.getElementById('turns');
const promptText = document.getElementById('prompt-text');
const sendPrompt = document.getElementById('send-prompt');
const stopPrompt = document.getElementById('stop-prompt');
const turnStatus = document.getElementById('turn-status');
const jumpReply = document.getElementById('jump-reply');
const turnMessages = new Map();
let turnBusy = false;
let aborting = false;
let previewMode = false;
let connected = false;
let gitBusy = false;
let gitRevision = 0;
let busy = false;
let cliReady = false;
const refreshSessions = document.getElementById('refresh-sessions');
const moreSessions = document.getElementById('more-sessions');
const sessionRows = document.getElementById('sessions');
const sessionListStatus = document.getElementById('session-list-status');
let catalogRevision = 0;
let catalogBusy = false;
let nextCursor;
const newChat = document.getElementById('new-chat');
const inspectSessionFile = document.getElementById('inspect-session-file');
const identityStatus = document.getElementById('identity-status');
const acceptContinuation = document.getElementById('accept-continuation');
let owner;
let identityBlocked = false;
const imageComposer = window.createImageComposer({
  onChange: controls,
  enabled: () => connected && previewMode && !turnBusy && !busy,
});

function controls() {
  rescan.disabled = locate.disabled = chooseProject.disabled = busy || connected;
  projectPath.disabled = profileMode.disabled = profileName.disabled = textOnlyMode.disabled = busy || connected;
  inspect.disabled = busy || connected || !cliReady || !projectPath.value.trim();
  refreshSessions.disabled = busy || catalogBusy || !cliReady || !projectPath.value.trim();
  moreSessions.disabled = refreshSessions.disabled || !nextCursor;
  newChat.disabled = busy || connected || !cliReady || !projectPath.value.trim();
  inspectSessionFile.disabled = busy || !cliReady;
  refreshGit.disabled = gitBusy || !projectPath.value.trim();
  refreshFiles.disabled = filesBusy || !projectPath.value.trim();
  connectOmp.disabled = busy || connected || !cliReady || !projectPath.value.trim();
  disconnectOmp.disabled = busy || !connected;
  promptText.disabled = !connected || !previewMode || turnBusy || identityBlocked;
  sendPrompt.disabled = promptText.disabled || busy || imageComposer.busy() ||
    (!promptText.value.trim() && !imageComposer.count());
  stopPrompt.disabled = !connected || !previewMode || !turnBusy || aborting;
  jumpReply.disabled = turnMessages.size === 0;
  imageComposer.setEnabled(connected && previewMode && !turnBusy && !busy);
}

function clearSessionList() {
  catalogRevision++;
  nextCursor = undefined;
  catalogBusy = false;
  sessionRows.replaceChildren();
  moreSessions.hidden = true;
  sessionListStatus.textContent = 'Refresh to list sessions in this profile.';
}

async function loadSessions(cursor) {
  if (!cursor) clearSessionList();
  const revision = catalogRevision;
  catalogBusy = true;
  controls();
  sessionListStatus.textContent = 'Reading saved session metadata…';
  try {
    const result = await window.ompDesktop.listSessions({
      cwd: projectPath.value.trim(), profile: { mode: profileMode.value, name: profileName.value.trim() }, cursor,
    });
    if (revision !== catalogRevision) return;
    nextCursor = undefined;
    if (result.status !== 'ready') {
      sessionListStatus.textContent = result.message || 'Session metadata unavailable.';
      return;
    }
    for (const row of result.sessions) {
      const item = document.createElement('li');
      item.textContent = `${row.title || 'Untitled'} · ${row.cwd || 'Project unavailable'} · ${row.id}`;
      const resume = document.createElement('button');
      resume.type = 'button';
      resume.textContent = 'Resume this chat';
      resume.disabled = Boolean(row.unavailableReason);
      if (row.unavailableReason) item.append(document.createTextNode(` · ${row.unavailableReason}`));
      resume.addEventListener('click', () => openWriter({ row }));
      item.append(resume);
      sessionRows.append(item);
    }
    nextCursor = result.nextCursor;
    sessionListStatus.textContent = sessionRows.childElementCount ?
      `${sessionRows.childElementCount} sessions listed. No writer opened.` : 'No saved sessions in this profile.';
  } catch {
    if (revision === catalogRevision) sessionListStatus.textContent = 'Session metadata unavailable.';
  } finally {
    if (revision === catalogRevision) {
      catalogBusy = false;
      moreSessions.hidden = !nextCursor;
      controls();
    }
  }
}

refreshSessions.addEventListener('click', () => loadSessions());
moreSessions.addEventListener('click', () => loadSessions(nextCursor));

inspectSessionFile.addEventListener('click', async () => {
  const status = document.getElementById('external-session-status');
  const revision = catalogRevision;
  try {
    const result = await window.ompDesktop.inspectSessionFile();
    if (revision !== catalogRevision || result.status === 'canceled') return;
    status.textContent = result.status === 'ready' ?
      `${result.title} · ${result.cwd || 'Project unavailable'} · ${result.id}. Read only: opening an external journal in OMP would also search neighboring files.` :
      result.message;
  } catch { if (revision === catalogRevision) status.textContent = 'Could not inspect the chosen journal.'; }
});

function changedScope() {
  clearSessionList();
  void window.ompDesktop.clearSessionSelection();
  document.getElementById('external-session-status').textContent = '';
  identityStatus.textContent = '';
  gitRevision++;
  turnPreview.hidden = true;
  previewMode = false;
  turnBusy = false;
  turns.replaceChildren();
  turnMessages.clear();
  imageComposer.reset();
  gitBusy = false;
  gitFiles.replaceChildren();
  gitRoot.hidden = gitPreview.hidden = true;
  gitStatus.textContent = 'Selection changed. Refresh to inspect this project’s Git changes.';
  filesRevision++;
  filesBusy = false;
  filesRelative = '';
  filesList.replaceChildren();
  filesLocation.hidden = filePreview.hidden = true;
  fileImage.removeAttribute('src');
  filesStatus.textContent = 'Selection changed. Refresh to browse this project’s files.';
  profileNameField.hidden = profileMode.value !== 'named';
  scopeDetails.hidden = true;
  scopeStatus.className = '';
  scopeStatus.textContent = 'Selection changed. Inspect to load the CLI scope.';
  controls();
}

function showCli(result) {
  if (result.status === 'canceled') return;
  clearSessionList();
  cliReady = result.status === 'ready';
  details.hidden = !cliReady;
  scopeDetails.hidden = true;
  scopeStatus.className = '';
  scopeStatus.textContent = cliReady ? 'Inspect this selection to load its CLI scope.' :
    'Locate omp before inspecting a project.';
  statusText.className = 'status ' + result.status;
  if (cliReady) {
    statusText.textContent = 'OMP is available';
    executable.textContent = result.path;
    version.textContent = result.version;
  } else if (result.status === 'missing') {
    statusText.textContent = 'No OMP CLI found. Locate your existing installation or install the official CLI separately.';
  } else {
    statusText.textContent = result.message || 'Could not check the OMP CLI. Try again.';
  }
  controls();
}

async function runCli(action) {
  if (busy) return;
  busy = true;
  controls();
  const previous = statusText.textContent;
  statusText.textContent = 'Checking omp…';
  try {
    const result = await action();
    if (result.status === 'canceled') statusText.textContent = previous;
    else showCli(result);
  } catch {
    showCli({ status: 'error', message: 'Could not check the CLI. Try again.' });
  } finally {
    busy = false;
    controls();
  }
}

rescan.addEventListener('click', () => runCli(() => window.ompDesktop.detect()));
locate.addEventListener('click', () => runCli(() => window.ompDesktop.locate()));
projectPath.addEventListener('input', changedScope);
profileMode.addEventListener('change', changedScope);
profileName.addEventListener('input', changedScope);
chooseProject.addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  controls();
  try {
    const result = await window.ompDesktop.chooseProject();
    if (result.status === 'selected') {
      projectPath.value = result.path;
      changedScope();
    }
  } catch {
    scopeStatus.textContent = 'Could not open the folder chooser. Try entering an absolute path.';
  } finally {
    busy = false;
    controls();
  }
});
inspect.addEventListener('click', async () => {
  if (busy || inspect.disabled) return;
  busy = true;
  controls();
  scopeDetails.hidden = true;
  scopeStatus.textContent = 'Asking the installed omp to inspect this project…';
  try {
    const result = await window.ompDesktop.inspectWorkspace({
      cwd: projectPath.value.trim(),
      profile: { mode: profileMode.value, name: profileName.value.trim() },
    });
    scopeStatus.className = result.status === 'ready' ? 'ready' : 'error';
    if (result.status === 'ready') {
      document.getElementById('scope-project').textContent = result.cwd;
      document.getElementById('scope-profile').textContent = result.profile;
      document.getElementById('scope-agent').textContent = result.agentDir;
      document.getElementById('scope-composer').textContent = result.composerShape ?? 'Not available';
      document.getElementById('scope-theme').textContent = result.darkTheme ?? 'Not available';
      scopeDetails.hidden = false;
      scopeStatus.textContent = 'OMP resolved this project and profile';
    } else {
      scopeStatus.textContent = result.message;
    }
  } catch {
    scopeStatus.className = 'error';
    scopeStatus.textContent = 'Could not inspect the CLI scope. Try again.';
  } finally {
    busy = false;
    controls();
  }
});

async function loadGit(file) {
  const revision = ++gitRevision;
  gitBusy = true;
  controls();
  gitStatus.className = '';
  gitStatus.textContent = 'Reading Git changes…';
  if (file === undefined) {
    gitFiles.replaceChildren();
    gitRoot.hidden = gitPreview.hidden = true;
  }
  try {
    const result = await window.ompDesktop.inspectGit({ cwd: projectPath.value.trim(), file });
    if (revision !== gitRevision) return;
    if (result.status === 'not-repository') {
      gitStatus.textContent = 'This directory is not a Git repository.';
      return;
    }
    if (result.status !== 'ready') {
      gitStatus.className = 'error';
      gitStatus.textContent = result.message;
      gitPreview.hidden = true;
      return;
    }
    gitRoot.hidden = false;
    gitRoot.textContent = `Worktree: ${result.root}`;
    gitStatus.textContent = result.files.length ?
      `${result.files.length} changed file(s). Select one to preview its diff.` : 'No Git changes in this worktree.';
    if (file !== undefined) {
      gitPreview.hidden = false;
      document.getElementById('git-file').textContent = file;
      document.getElementById('git-staged').textContent = result.staged || 'No staged diff for this file.';
      document.getElementById('git-unstaged').textContent = result.unstaged ||
        (result.files.find(item => item.path === file)?.index === '?' ?
          'Untracked file (no tracked diff).' : 'No unstaged diff for this file.');
      for (const button of gitFiles.querySelectorAll('button')) {
        button.setAttribute('aria-pressed', String(button.dataset.path === file));
      }
    } else {
      for (const item of result.files) {
        const li = document.createElement('li');
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.path = item.path;
        button.textContent = `${item.index}${item.worktree} ${item.previousPath ?
          `${item.previousPath} → ` : ''}${item.path}`;
        button.setAttribute('aria-pressed', 'false');
        button.addEventListener('click', () => loadGit(item.path));
        li.append(button);
        gitFiles.append(li);
      }
    }
  } catch {
    if (revision === gitRevision) {
      gitStatus.className = 'error';
      gitStatus.textContent = 'Could not read Git changes. Try again.';
    }
  } finally {
    if (revision === gitRevision) {
      gitBusy = false;
      controls();
    }
  }
}

refreshGit.addEventListener('click', () => {
  if (!refreshGit.disabled) loadGit();
});

function showWorkspaceTab(tab) {
  const files = tab === 'files';
  tabGit.setAttribute('aria-selected', String(!files));
  tabFiles.setAttribute('aria-selected', String(files));
  gitPanel.hidden = files;
  filesPanel.hidden = !files;
  if (files && projectPath.value.trim() && !filesList.children.length) loadFiles('');
}

tabGit.addEventListener('click', () => showWorkspaceTab('git'));
tabFiles.addEventListener('click', () => showWorkspaceTab('files'));

function fileButton(label, action) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', action);
  item.append(button);
  filesList.append(item);
}

async function loadFiles(relative) {
  const revision = ++filesRevision;
  filesBusy = true;
  controls();
  filesStatus.className = '';
  filesStatus.textContent = 'Reading project files…';
  filePreview.hidden = true;
  try {
    const result = await window.ompDesktop.projectFiles({
      cwd: projectPath.value.trim(), relative, action: 'list',
    });
    if (revision !== filesRevision) return;
    if (result.status !== 'ready') {
      filesStatus.className = 'error';
      filesStatus.textContent = result.message;
      filesLocation.hidden = true;
      filesList.replaceChildren();
      return;
    }
    filesRelative = result.relative;
    filesLocation.hidden = false;
    filesLocation.textContent = `Project: ${result.root}${filesRelative ? ` / ${filesRelative}` : ''}`;
    filesStatus.textContent = result.entries.length ?
      `${result.entries.length} entries. Select a directory or file.` : 'This directory is empty.';
    filesList.replaceChildren();
    if (filesRelative) {
      const parent = filesRelative.split('/').slice(0, -1).join('/');
      fileButton('↑ Parent directory', () => loadFiles(parent));
    }
    for (const entry of result.entries) {
      const itemPath = filesRelative ? `${filesRelative}/${entry.name}` : entry.name;
      fileButton(`${entry.kind === 'directory' ? '▸ ' : ''}${entry.name}${entry.kind === 'symlink' ? ' (symlink)' : ''}`,
        () => entry.kind === 'directory' ? loadFiles(itemPath) : previewFile(itemPath));
    }
  } catch {
    if (revision === filesRevision) {
      filesStatus.className = 'error';
      filesStatus.textContent = 'Could not browse this project. Try again.';
    }
  } finally {
    if (revision === filesRevision) {
      filesBusy = false;
      controls();
    }
  }
}

async function previewFile(relative) {
  const revision = ++filesRevision;
  filesBusy = true;
  controls();
  filesStatus.className = '';
  filesStatus.textContent = 'Reading file preview…';
  filePreview.hidden = true;
  fileImage.onload = fileImage.onerror = null;
  fileImage.removeAttribute('src');
  try {
    const result = await window.ompDesktop.projectFiles({
      cwd: projectPath.value.trim(), relative, action: 'preview',
    });
    if (revision !== filesRevision) return;
    if (result.status === 'error') {
      filesStatus.className = 'error';
      filesStatus.textContent = result.message;
      return;
    }
    filePreview.hidden = false;
    document.getElementById('file-name').textContent = relative;
    fileText.hidden = fileImage.hidden = fileNote.hidden = true;
    if (result.status === 'unsupported') {
      fileNote.hidden = false;
      fileNote.textContent = result.message;
      filesStatus.textContent = 'Preview unavailable for this file.';
    } else if (result.kind === 'text') {
      fileText.hidden = false;
      fileText.textContent = result.text;
      filesStatus.textContent = 'Read-only text preview.';
    } else {
      fileImage.hidden = false;
      fileImage.alt = `Preview of ${relative}`;
      fileImage.onload = () => {
        if (revision === filesRevision) {
          fileImage.classList.toggle('pixel-preview',
            fileImage.naturalWidth <= 32 && fileImage.naturalHeight <= 32);
          filesStatus.textContent =
            `Read-only image preview: ${fileImage.naturalWidth} × ${fileImage.naturalHeight}.`;
        }
      };
      fileImage.onerror = () => {
        if (revision === filesRevision) {
          fileImage.hidden = true;
          filesStatus.className = 'error';
          filesStatus.textContent = 'Could not decode this image.';
        }
      };
      fileImage.src = `data:${result.mime};base64,${result.data}`;
    }
  } catch {
    if (revision === filesRevision) {
      filesStatus.className = 'error';
      filesStatus.textContent = 'Could not preview this file. Try again.';
    }
  } finally {
    if (revision === filesRevision) {
      filesBusy = false;
      controls();
    }
  }
}

refreshFiles.addEventListener('click', () => {
  if (!refreshFiles.disabled) loadFiles(filesRelative);
});

function addTurnMessage(label, text) {
  const item = document.createElement('li');
  item.tabIndex = 0;
  const title = document.createElement('strong');
  title.textContent = label;
  const content = document.createElement('span');
  content.textContent = text;
  item.append(title, content);
  turns.append(item);
  return content;
}

function installHistory(history) {
  turns.replaceChildren();
  turnMessages.clear();
  for (const entry of history) {
    const content = addTurnMessage(entry.role === 'user' ? 'You' : 'OMP', entry.text);
    if (entry.images?.length) {
      imageComposer.renderSent(content.parentElement, entry.images.map(image => ({
        uri: `data:image/png;base64,${image.data}`, name: 'Saved PNG', width: image.width, height: image.height,
      })));
    }
    if (entry.unavailableAttachments) content.parentElement.append(document.createTextNode('Attachment unavailable.'));
  }
}

function showIdentity(result) {
  identityBlocked = Boolean(result.continuation);
  acceptContinuation.hidden = !identityBlocked;
  identityStatus.textContent = result.continuation ?
    `OMP continued ${result.continuation.from} in ${result.continuation.to}. Confirm the new ID before sending.` : '';
  document.getElementById('connection-session').textContent = result.sessionId;
}

acceptContinuation.addEventListener('click', async () => {
  const current = owner;
  acceptContinuation.disabled = true;
  try {
    const result = await window.ompDesktop.acceptContinuation(current);
    if (current !== owner) return;
    if (result.status !== 'ready') { identityStatus.textContent = result.message; return; }
    showIdentity(result);
    if (result.history) installHistory(result.history);
    void loadSessions();
  } finally { acceptContinuation.disabled = false; controls(); }
});

jumpReply.addEventListener('click', () => {
  let content;
  for (const item of turnMessages.values()) content = item;
  if (!content) return;
  const card = content.parentElement;
  card.focus();
  card.scrollTop = card.scrollHeight;
});

promptText.addEventListener('input', controls);
window.ompDesktop.onTurn(update => {
  if (update.generation !== owner || !previewMode) return;
  if (update.kind === 'identity-check' || update.kind === 'identity-error') {
    identityBlocked = true;
    acceptContinuation.hidden = true;
    identityStatus.textContent = update.message || 'Checking the saved session identity…';
  } else if (update.kind === 'identity') {
    showIdentity(update);
    void loadSessions();
  } else if (update.kind === 'delta' || update.kind === 'message') {
    let content = turnMessages.get(update.messageId);
    if (!content) {
      content = addTurnMessage('OMP', '');
      turnMessages.set(update.messageId, content);
    }
    if (update.kind === 'delta') content.append(document.createTextNode(update.text));
    else content.textContent = update.text;
  } else if (update.kind === 'result') {
    turnBusy = !update.settled;
    turnStatus.className = update.status === 'completed' ? '' : 'error';
    const hint = update.status === 'error' && update.errorHint ? ` ${update.errorHint}` : '';
    turnStatus.textContent = (update.settled ?
      `OMP reply ${update.status}; session settled.` :
      `OMP reply ${update.status}; waiting for background work to settle.`) + hint;
  } else if (update.kind === 'settled') {
    turnBusy = false;
    turnStatus.textContent = `OMP reply ${update.status}; session settled.` +
      (update.status === 'error' && update.errorHint ? ` ${update.errorHint}` : '');
  } else if (update.kind === 'error') {
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = update.message;
  } else if (update.kind === 'admitted' && turnBusy) {
    turnStatus.textContent = 'Prompt admitted; waiting for OMP reply…';
  }
  controls();
});

sendPrompt.addEventListener('click', async () => {
  if (sendPrompt.disabled) return;
  const message = promptText.value;
  const current = owner;
  const content = addTurnMessage('You', message);
  const sentImages = imageComposer.snapshot();
  if (sentImages.length) imageComposer.renderSent(content.parentElement, sentImages);
  turnMessages.clear();
  turnBusy = true;
  controls();
  turnStatus.className = '';
  turnStatus.textContent = 'Submitting prompt to OMP…';
  try {
    const result = await window.ompDesktop.prompt(current, message, imageComposer.payload());
    if (current !== owner) return;
    if (result.status === 'admitted') {
      promptText.value = '';
      imageComposer.reset();
    } else {
      content.parentElement.remove();
      turnBusy = false;
      turnStatus.className = 'error';
      turnStatus.textContent = result.message;
    }
  } catch {
    if (current !== owner) return;
    content.parentElement.remove();
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not submit to OMP.';
  } finally { controls(); }
});

stopPrompt.addEventListener('click', async () => {
  if (stopPrompt.disabled) return;
  aborting = true;
  controls();
  turnStatus.textContent = 'Asking OMP to stop the reply…';
  try {
    const result = await window.ompDesktop.abortTurn(owner);
    if (result.status === 'error') throw new Error(result.message);
  } catch {
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not stop the reply; disconnect if necessary.';
  } finally {
    aborting = false;
    controls();
  }
});

window.ompDesktop.onConnectionClosed(({ generation, message }) => {
  if (generation !== owner) return;
  owner = undefined;
  acceptContinuation.hidden = true;
  if (turnBusy) {
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Connection closed before the reply settled. Check the CLI session.';
  }
  connected = false;
  connectionDetails.hidden = true;
  connectionStatus.className = message === 'Disconnected from OMP.' ? '' : 'error';
  connectionStatus.textContent = message;
  controls();
});

async function openWriter({ row, fresh = false } = {}) {
  if (busy || connected || !cliReady) return;
  busy = true;
  controls();
  connectionDetails.hidden = true;
  connectionStatus.className = '';
  connectionStatus.textContent = row ? 'Checking the saved file and writer lease…' : 'Starting the installed OMP in this project…';
  identityStatus.textContent = '';
  turns.replaceChildren();
  turnMessages.clear();
  turnPreview.hidden = true;
  try {
    const result = row ? await window.ompDesktop.resumeSession({ handle: row.handle, mode: 'text' }) : await window.ompDesktop.connect({
      cwd: projectPath.value.trim(),
      profile: { mode: profileMode.value, name: profileName.value.trim() },
      textOnly: fresh || textOnlyMode.checked, newChat: fresh,
    });
    if (result.status !== 'ready') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = result.message;
      if (row) sessionListStatus.textContent = `${row.title} · ${result.message}`;
      return;
    }
    owner = result.generation;
    showIdentity(result);
    connected = true;
    previewMode = result.textOnly === true;
    turnPreview.hidden = !previewMode;
    installHistory(result.history || []);
    imageComposer.reset();
    turnBusy = false;
    promptText.value = '';
    turnStatus.className = '';
    turnStatus.textContent = result.protocolVersion === 2 ?
      'Connected with lossless RPC v2. Send text or attach PNGs; tools and extensions are off for this child.' :
      'Connected with RPC v1: large replies may be elided. Tools and extensions are off for this child.';
    if (previewMode) turnPreview.scrollIntoView({ block: 'start' });
    document.getElementById('connection-project').textContent = result.cwd;
    document.getElementById('connection-profile').textContent = profileMode.value === 'named' ?
      profileName.value.trim() : profileMode.value === 'default' ? 'default' : 'inherited';
    document.getElementById('connection-session').textContent = result.sessionId;
    document.getElementById('connection-model').textContent = result.model ?? 'No model selected';
    document.getElementById('connection-protocol').textContent = `v${result.protocolVersion} (${previewMode ? 'text-only preview' : 'startup only'})`;
    connectionDetails.hidden = false;
    connectionStatus.className = 'ready';
    connectionStatus.textContent = 'Connected to the installed OMP';
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not connect to OMP. Try again.';
  } finally {
    busy = false;
    controls();
  }
}
connectOmp.addEventListener('click', () => openWriter());
newChat.addEventListener('click', () => openWriter({ fresh: true }));

disconnectOmp.addEventListener('click', async () => {
  if (disconnectOmp.disabled) return;
  busy = true;
  controls();
  try { await window.ompDesktop.disconnect(owner); }
  catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not close the OMP connection.';
  } finally {
    busy = false;
    controls();
  }
});
controls();
runCli(() => window.ompDesktop.detect());
