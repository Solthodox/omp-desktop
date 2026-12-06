const statusText = document.getElementById('status');
const details = document.getElementById('details');
const executable = document.getElementById('executable');
const version = document.getElementById('version');
const rescan = document.getElementById('rescan');
const locate = document.getElementById('locate');
const projectFolder = document.getElementById('project-folder');
let project;
const chooseProject = document.getElementById('choose-project');
const profileMode = document.getElementById('profile-mode');
const profileNameField = document.getElementById('profile-name-field');
const profileName = document.getElementById('profile-name');
const inspect = document.getElementById('inspect-workspace');
const scopeStatus = document.getElementById('scope-status');
const scopeDetails = document.getElementById('scope-details');
const gitHeading = document.getElementById('git-heading');
const refreshGit = document.getElementById('refresh-git');
const gitStatus = document.getElementById('git-status');
const gitRoot = document.getElementById('git-root');
const gitFiles = document.getElementById('git-files');
const gitPreview = document.getElementById('git-preview');
const gitFile = document.getElementById('git-file');
const gitStaged = document.getElementById('git-staged');
const gitUnstaged = document.getElementById('git-unstaged');
const tabGit = document.getElementById('tab-git');
const tabFiles = document.getElementById('tab-files');
const gitPanel = document.getElementById('git-panel');
const filesPanel = document.getElementById('files-panel');
const filesHeading = document.getElementById('files-heading');
const refreshFiles = document.getElementById('refresh-files');
const filesStatus = document.getElementById('files-status');
const filesLocation = document.getElementById('files-location');
const filesList = document.getElementById('files-list');
const filePreview = document.getElementById('file-preview');
const fileName = document.getElementById('file-name');
const fileText = document.getElementById('file-text');
const fileImage = document.getElementById('file-image');
const fileNote = document.getElementById('file-note');
let filesBusy = false;
let filesRevision = 0;
let filesNeedsRefresh = true;
let filesRelative = '';
const disconnectOmp = document.getElementById('disconnect-omp');
const connectionStatus = document.getElementById('connection-status');
const connectionDetails = document.getElementById('connection-details');
const chatMode = document.getElementById('chat-mode');
const uiLimitation = document.getElementById('ui-limitation');
const turnPreview = document.getElementById('turn-preview');
const turns = document.getElementById('turns');
const promptText = document.getElementById('prompt-text');
const sendPrompt = document.getElementById('send-prompt');
const stopPrompt = document.getElementById('stop-prompt');
const turnStatus = document.getElementById('turn-status');
const jumpReply = document.getElementById('jump-reply');
const turnMessages = new Map();
const toolCards = new Map();
let turnBusy = false;
let aborting = false;
let writerMode;
let connected = false;
let gitBusy = false;
let gitRevision = 0;
let gitNeedsRefresh = true;
// Exactly one scope: a Settings project, or a host-validated chat handle.
// A chat without a handle is unavailable, never a request to use Settings.
let panelScope = {};
let writerPanelHandle;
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
const resumeSession = document.getElementById('resume-session');
const chatTitle = document.getElementById('chat-title');
const chatProject = document.getElementById('chat-project');
const chatModel = document.getElementById('chat-model');
const chatState = document.getElementById('chat-state');
const discardDialog = document.getElementById('discard-draft');
const cancelSwitch = document.getElementById('cancel-switch');
const discardSwitch = document.getElementById('discard-switch');
const toggleSessions = document.getElementById('toggle-sessions');
const toggleWorkspace = document.getElementById('toggle-workspace');
const compactLayout = matchMedia('(max-width: 960px)');
const desktopRails = new Map([[toggleSessions, true], [toggleWorkspace, true]]);
const expandWorkspace = document.getElementById('expand-workspace');
const folderName = document.getElementById('chat-folder-name');
const policyButton = document.getElementById('policy-button');
const policyMenu = document.getElementById('policy-menu');
const groups = new Map();
const projectLabels = new Map();
const expandedGroups = new Map();
const listed = new Map();
let selected, selectedButton, selectionProblem = '';
let highlightedHandle;
let writerModel, writerProject;
let openingEvents;
let admitting = false;
let accepting = false;
let rowsLocked;
let owner;
let identityBlocked = false;
let changingOptions = false;
const modelOptions = window.createModelOptions({
  onChanging: changing => { changingOptions = changing; controls(); },
  onSelection: model => {
    writerModel = model;
    document.getElementById('connection-model').textContent = model;
    showSummary();
  },
});
const imageComposer = window.createImageComposer({
  onChange: controls,
  enabled: () => !promptText.disabled,
});

function cannotSwitch() {
  return busy || accepting || admitting || turnBusy || changingOptions || (connected && identityBlocked);
}

function showProject(path) {
  project = path;
  projectFolder.textContent = path.slice(path.lastIndexOf('/') + 1) || '/';
  projectFolder.title = path;
}

function currentProfile() {
  return profileMode.value === 'named' ? { mode: 'named', name: profileName.value.trim() } : { mode: profileMode.value };
}

function panelAvailable() {
  return Boolean('handle' in panelScope ? panelScope.handle : project);
}

function showSummary() {
  chatTitle.textContent = selected ? selected.title || 'Untitled chat' : connected ? 'OMP connection' : 'Conversation';
  chatProject.textContent = selected ? selected.cwd || 'Project unavailable' : writerProject || project || 'Project unavailable';
  const cwd = selected?.cwd || (!selected && (writerProject || project));
  folderName.textContent = cwd ? cwd.split('/').filter(Boolean).pop() || '/' : 'Workspace';
  folderName.title = cwd || 'Project unavailable';
  chatModel.textContent = writerModel || (selected ? 'Unknown until resumed' : 'No model selected');
}

function controls() {
  rescan.disabled = locate.disabled = profileMode.disabled = profileName.disabled = busy || connected;
  chooseProject.disabled = cannotSwitch() || catalogBusy;
  chatMode.disabled = cannotSwitch();
  policyButton.disabled = !connected || chatMode.disabled;
  if (policyButton.disabled && policyMenu.matches(':popover-open')) policyMenu.hidePopover();
  inspect.disabled = busy || connected || !cliReady || !project;
  refreshSessions.disabled = busy || catalogBusy || !cliReady || !project;
  moreSessions.disabled = refreshSessions.disabled || !nextCursor;
  newChat.disabled = cannotSwitch() || catalogBusy || !cliReady || !project;
  inspectSessionFile.disabled = busy || !cliReady;
  refreshGit.disabled = gitBusy || !panelAvailable();
  refreshFiles.disabled = filesBusy || !panelAvailable();
  resumeSession.hidden = !selected?.id || connected;
  resumeSession.disabled = busy || catalogBusy || connected || !selected?.handle || Boolean(selectionProblem);
  disconnectOmp.disabled = busy || changingOptions || !connected;
  modelOptions.enable(connected && !busy && !accepting && !admitting && !turnBusy && !identityBlocked && !selectionProblem);
  promptText.disabled = !connected || cannotSwitch() || Boolean(selectionProblem);
  sendPrompt.disabled = promptText.disabled || imageComposer.busy() ||
    (!promptText.value.trim() && !imageComposer.count());
  stopPrompt.disabled = !connected || !turnBusy || aborting;
  jumpReply.disabled = !turns.lastElementChild?.hasAttribute('data-reply');
  imageComposer.setEnabled(!promptText.disabled);
  acceptContinuation.disabled = busy || accepting || turnBusy || admitting;
  const locked = cannotSwitch() || catalogBusy;
  if (locked !== rowsLocked) {
    rowsLocked = locked;
    for (const { button } of listed.values()) button.disabled = locked;
  }
  const state = connected ? identityBlocked ? 'Writer · waiting for verified identity'
    : turnBusy ? 'Writer · waiting for the reply to settle'
    : selectionProblem ? 'Writer · catalog selection unavailable'
    : writerMode === 'tools' ? 'Writer · configured tools' : 'Writer · connected'
    : selected ? selectionProblem ? 'Read-only · unavailable' : 'Read-only · no writer' : 'No writer';
  if (chatState.textContent !== state) chatState.textContent = state;
}

function clearRows() {
  nextCursor = undefined;
  groups.clear();
  projectLabels.clear();
  listed.clear();
  selectedButton = undefined;
  sessionRows.replaceChildren();
  moreSessions.hidden = true;
}

function clearSessionList() {
  ++catalogRevision;
  catalogBusy = false;
  expandedGroups.clear();
  clearRows();
  sessionListStatus.textContent = 'Refresh to list sessions in this profile.';
}

function explorerIcon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(ns, 'svg');
  icon.setAttribute('class', 'icon');
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', `#i-${name}`);
  icon.append(use);
  return icon;
}

function explorerText(className, text) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

function labelProject(toggle, cwd) {
  const path = cwd.replace(/\/+$/, '');
  const split = path.lastIndexOf('/') + 1;
  const name = path.slice(split) || (cwd ? '/' : 'Project unavailable');
  toggle.title = cwd || name;
  toggle.setAttribute('aria-label', toggle.title);
  toggle.append(explorerIcon('folder'), explorerText('project-name', name));
  if (!path) return;

  // Strip the shared parent prefix, not just the immediate parent: both
  // /north/work/app and /south/work/app must be distinguishable after paging.
  const parent = path.slice(0, split);
  const hint = explorerText('project-context', '');
  toggle.append(hint);
  const peers = projectLabels.get(name);
  if (!peers) {
    projectLabels.set(name, { prefix: parent, hints: new Map([[hint, parent]]) });
    return;
  }
  let prefix = peers.prefix;
  while (!parent.startsWith(prefix)) prefix = prefix.slice(0, prefix.lastIndexOf('/', prefix.length - 2) + 1);
  const context = dir => dir.slice(prefix.length, -1) || (dir === '/' ? '/' : '.');
  if (peers.hints.size === 1 || prefix !== peers.prefix) {
    for (const [label, dir] of peers.hints) label.textContent = context(dir);
    peers.prefix = prefix;
  }
  hint.textContent = context(parent);
  peers.hints.set(hint, parent);
}

function addSessionRow(row) {
  const cwd = row.cwd || '';
  let list = groups.get(cwd);
  if (!list) {
    const item = document.createElement('li');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.dataset.sessionGroup = cwd;
    labelProject(toggle, cwd);
    list = document.createElement('ul');
    list.id = `session-group-${groups.size}`;
    toggle.setAttribute('aria-controls', list.id);
    list.hidden = !(expandedGroups.get(cwd) ?? (cwd === (selected?.cwd || project)));
    toggle.setAttribute('aria-expanded', String(!list.hidden));
    toggle.addEventListener('click', () => {
      list.hidden = !list.hidden;
      expandedGroups.set(cwd, !list.hidden);
      toggle.setAttribute('aria-expanded', String(!list.hidden));
    });
    groups.set(cwd, list);
    item.append(toggle, list);
    sessionRows.append(item);
  }
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.sessionId = row.id;
  const title = row.title || 'Untitled chat';
  button.append(explorerText('session-title', title));
  if (row.unavailableReason) button.append(explorerText('entry-problem', row.unavailableReason));
  button.title = `${title}\n${cwd || 'Project unavailable'}\n${row.id}${row.unavailableReason ? `\n${row.unavailableReason}` : ''}`;
  button.setAttribute('aria-label', button.title);
  button.disabled = rowsLocked;
  button.addEventListener('click', () => highlight(row));
  listed.set(row.handle, { row, button });
  item.append(button);
  list.append(item);
}

function setSelected(row, problem = '') {
  selectedButton?.removeAttribute('aria-current');
  selected = row;
  selectionProblem = problem || row?.unavailableReason || '';
  selectedButton = listed.get(row?.handle)?.button;
  selectedButton?.setAttribute('aria-current', 'true');
  showSummary();
  if (selectionProblem) setPanelScope({ handle: undefined });
}

async function loadSessions(cursor) {
  const refresh = cursor === undefined;
  const target = selected;
  const checkSelection = refresh && !connected && Boolean(target);
  if (checkSelection) {
    highlightedHandle = undefined;
    setPanelScope({ handle: undefined });
  }
  if (refresh) { ++catalogRevision; clearRows(); }
  const revision = catalogRevision;
  catalogBusy = true;
  controls();
  sessionListStatus.textContent = 'Reading saved session metadata…';
  try {
    let match;
    do {
      const result = await window.ompDesktop.listSessions({ profile: currentProfile(), cursor });
      if (revision !== catalogRevision) return;
      nextCursor = undefined;
      if (result.status !== 'ready') {
        sessionListStatus.textContent = result.message || 'Session metadata unavailable.';
        if (refresh && target?.handle && target === selected) setSelected(target, sessionListStatus.textContent);
        return;
      }
      for (const row of result.sessions) {
        addSessionRow(row);
        // Never adopt a same-ID replacement for a catalog selection. Only a
        // newly materialized OMP identity lacks a previously pinned handle.
        if (target && (target.handle ? target.handle === row.handle :
          !row.unavailableReason && row.id === target.id && row.cwd === target.cwd)) match = row;
      }
      cursor = nextCursor = result.nextCursor;
    } while (refresh && target?.id && target === selected && !match && cursor);
    if (match && target === selected) {
      const hadProblem = Boolean(selectionProblem);
      setSelected(match);
      if (checkSelection && !connected && !selectionProblem) {
        const valid = await selectHandle(match);
        if (revision !== catalogRevision) return;
        if (valid) setPanelScope({ handle: match.handle });
      } else if (hadProblem && connected && !selectionProblem && writerPanelHandle) {
        setPanelScope({ handle: writerPanelHandle });
      }
    } else if (refresh && target?.handle && target === selected) {
      setSelected(selected, 'The selected journal no longer matches this catalog. Select a current row.');
      identityStatus.textContent = selectionProblem;
    }
    sessionListStatus.textContent = listed.size ? `${listed.size} saved sessions listed.` : 'No saved sessions in this profile.';
  } catch {
    if (revision === catalogRevision) {
      nextCursor = undefined;
      sessionListStatus.textContent = 'Session metadata unavailable.';
      if (refresh && target?.handle && target === selected) setSelected(target, sessionListStatus.textContent);
    }
  } finally {
    if (revision === catalogRevision) {
      catalogBusy = false;
      moreSessions.hidden = !nextCursor;
      controls();
    }
  }
}

function toggleRail(toggle) {
  const open = toggle.getAttribute('aria-expanded') !== 'true';
  if (compactLayout.matches) {
    const other = toggle === toggleSessions ? toggleWorkspace : toggleSessions;
    other.setAttribute('aria-expanded', 'false');
  } else desktopRails.set(toggle, open);
  toggle.setAttribute('aria-expanded', String(open));
}
toggleSessions.addEventListener('click', () => toggleRail(toggleSessions));
toggleWorkspace.addEventListener('click', () => toggleRail(toggleWorkspace));

function syncRails() {
  for (const [toggle, open] of desktopRails) {
    toggle.setAttribute('aria-expanded', String(!compactLayout.matches && open));
  }
}
compactLayout.addEventListener('change', syncRails);
syncRails();
expandWorkspace.addEventListener('click', () => {
  expandWorkspace.setAttribute('aria-pressed', String(expandWorkspace.getAttribute('aria-pressed') !== 'true'));
});
policyMenu.addEventListener('beforetoggle', event => {
  if (event.newState === 'open') {
    for (const input of policyMenu.querySelectorAll('input')) input.checked = input.value === chatMode.value;
  }
});
policyMenu.addEventListener('change', event => {
  const input = event.target;
  if (policyButton.disabled || input.name !== 'next-mode' || !['text', 'tools'].includes(input.value)) return;
  chatMode.value = input.value; // Only the existing next-chat preference, never a wire permission decision.
  policyMenu.hidePopover();
  policyButton.focus();
});

const settings = document.getElementById('settings');
document.addEventListener('pointerdown', event => {
  if (settings.open && !settings.contains(event.target)) settings.open = false;
});
settings.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || !settings.open) return;
  settings.open = false;
  document.getElementById('settings-summary').focus();
});

function closeSessionsRail(focus) {
  if (!compactLayout.matches || toggleSessions.getAttribute('aria-expanded') !== 'true') return;
  toggleSessions.setAttribute('aria-expanded', 'false');
  if (toggleSessions.getClientRects().length) focus.focus();
}

cancelSwitch.addEventListener('click', () => discardDialog.close('cancel'));
discardSwitch.addEventListener('click', () => discardDialog.close('discard'));

function hasDraft() {
  return Boolean(promptText.value || imageComposer.count() || imageComposer.busy());
}

function confirmDiscard() {
  if (!hasDraft()) return true;
  return new Promise(resolve => {
    discardDialog.returnValue = 'cancel';
    discardDialog.addEventListener('close', () => resolve(discardDialog.returnValue === 'discard'), { once: true });
    discardDialog.showModal();
    cancelSwitch.focus();
  });
}

function clearConversation() {
  changingOptions = false;
  modelOptions.session(undefined);
  document.getElementById('composer-policy').textContent = '';
  writerModel = writerProject = undefined;
  writerPanelHandle = undefined;
  identityBlocked = false;
  identityStatus.textContent = '';
  acceptContinuation.hidden = true;
  writerMode = undefined;
  uiLimitation.textContent = '';
  connectionDetails.hidden = true;
  for (const value of connectionDetails.querySelectorAll('dd')) value.textContent = '';
  turnBusy = admitting = aborting = false;
  turns.replaceChildren();
  turnMessages.clear();
  toolCards.clear();
  promptText.value = '';
  imageComposer.reset();
}

function resetSelection() {
  highlightedHandle = undefined;
  clearSessionList();
  clearConversation();
  setSelected(undefined);
  void window.ompDesktop.clearSessionSelection();
  setPanelScope({});
  turnPreview.hidden = true;
  connectionStatus.className = '';
  connectionStatus.textContent = 'Start a new chat or resume a saved conversation.';
  document.getElementById('external-session-status').textContent = '';
}

refreshSessions.addEventListener('click', () => loadSessions());
moreSessions.addEventListener('click', () => loadSessions(nextCursor));
document.getElementById('open-workspace-settings').addEventListener('click', () => {
  document.getElementById('settings').open = true;
  (cliReady ? chooseProject : locate).focus();
});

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
  resetSelection();
  rememberScope();
  profileNameField.hidden = profileMode.value !== 'named';
  scopeDetails.hidden = true;
  scopeStatus.className = '';
  scopeStatus.textContent = 'Selection changed. Inspect to load the CLI scope.';
  controls();
}

function showCli(result) {
  if (result.project) showProject(result.project);
  if (result.status === 'ready' && result.autoConnect) {
    chatMode.value = 'text';
    profileMode.value = 'inherited';
    profileName.value = '';
    profileNameField.hidden = true;
    rememberScope();
  }
  resetSelection();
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
  if (!cliReady) {
    connectionStatus.className = 'error';
    connectionStatus.textContent = `${statusText.textContent} Open Settings to locate OMP or detect it again.`;
    sessionListStatus.textContent = 'Session metadata unavailable until OMP is found.';
  }
  controls();
}

function openProjectScope(startChat) {
  if (!cliReady || !project) return;
  // The catalog reads metadata independently of whether a writer can start.
  if (startChat) void navigate('new');
  void loadSessions();
}

async function runCli(action) {
  if (busy) return;
  busy = true;
  controls();
  const previous = statusText.textContent;
  statusText.textContent = 'Checking omp…';
  let autoConnect;
  try {
    if (!await confirmDiscard()) { statusText.textContent = previous; return; }
    const result = await action();
    if (result.status === 'canceled') { statusText.textContent = previous; return; }
    showCli(result);
    autoConnect = result.autoConnect;
  } catch {
    showCli({ status: 'error', message: 'Could not check the CLI. Try again.' });
  } finally {
    busy = false;
    controls();
  }
  openProjectScope(autoConnect);
}

rescan.addEventListener('click', () => runCli(() => window.ompDesktop.detect()));
locate.addEventListener('click', () => runCli(() => window.ompDesktop.locate()));
const scopeInputs = [profileMode, profileName];
let previousScope;
function rememberScope() { previousScope = scopeInputs.map(input => input.value); }
rememberScope();
async function changeScopeInput() {
  if (connected || busy) return;
  if (hasDraft()) {
    const proposed = scopeInputs.map(input => input.value);
    scopeInputs.forEach((input, i) => { input.value = previousScope[i]; });
    busy = true;
    controls();
    try {
      if (!await confirmDiscard()) return;
      scopeInputs.forEach((input, i) => { input.value = proposed[i]; });
    } finally { busy = false; controls(); }
  }
  changedScope();
}
profileMode.addEventListener('change', changeScopeInput);
profileName.addEventListener('input', changeScopeInput);
chooseProject.addEventListener('click', async () => {
  if (chooseProject.disabled) return;
  busy = true;
  controls();
  let reopen;
  try {
    const choice = await window.ompDesktop.chooseProject();
    if (choice.status === 'canceled' || (choice.status === 'selected' && choice.path === project)) return;
    if (choice.status !== 'selected') {
      scopeStatus.className = 'error';
      scopeStatus.textContent = choice.message || 'Could not choose this folder.';
      return;
    }
    if (!await confirmDiscard()) return;
    reopen = connected;
    if (!await closeWriter(true)) return;
    const result = await window.ompDesktop.useProject(choice.token);
    if (result.status !== 'selected') {
      scopeStatus.className = 'error';
      scopeStatus.textContent = result.message || 'Could not switch folders. Choose a folder again.';
      return;
    }
    showProject(result.path);
    changedScope();
  } catch {
    scopeStatus.className = 'error';
    scopeStatus.textContent = 'Could not switch folders. Choose a folder again.';
    return;
  } finally {
    busy = false;
    controls();
  }
  openProjectScope(reopen);
});
inspect.addEventListener('click', async () => {
  if (busy || inspect.disabled) return;
  busy = true;
  controls();
  scopeDetails.hidden = true;
  scopeStatus.textContent = 'Asking the installed omp to inspect this project…';
  try {
    const result = await window.ompDesktop.inspectWorkspace({ profile: currentProfile() });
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

function clearGitDiff() {
  gitPreview.hidden = true;
  gitFile.textContent = gitStaged.textContent = gitUnstaged.textContent = '';
}

function clearGitView() {
  clearGitDiff();
  gitRoot.hidden = true;
  gitRoot.textContent = '';
  gitFiles.replaceChildren();
}

function clearFilePreview() {
  filePreview.hidden = fileText.hidden = fileImage.hidden = fileNote.hidden = true;
  fileName.textContent = fileText.textContent = fileNote.textContent = '';
  fileImage.removeAttribute('src');
  fileImage.alt = '';
  fileImage.classList.remove('pixel-preview');
}

function clearFilesView() {
  clearFilePreview();
  filesRelative = '';
  filesList.replaceChildren();
  filesLocation.hidden = true;
  filesLocation.textContent = '';
}

function setPanelScope(scope) {
  panelScope = scope;
  ++gitRevision;
  gitBusy = false;
  gitNeedsRefresh = true;
  clearGitView();
  ++filesRevision;
  filesBusy = false;
  filesNeedsRefresh = true;
  clearFilesView();
  const chat = 'handle' in scope;
  gitHeading.textContent = chat ? 'Git changes · selected chat' : 'Git changes · selected project';
  filesHeading.textContent = chat ? 'Files · selected chat' : 'Files · selected project';
  gitStatus.className = '';
  gitStatus.textContent = chat && !scope.handle ? 'Git unavailable until the selected chat’s project is verified.' :
    panelAvailable() ? 'Refresh to inspect Git changes.' : 'Project unavailable.';
  filesStatus.className = '';
  filesStatus.textContent = chat && !scope.handle ? 'Files unavailable until the selected chat’s project is verified.' :
    panelAvailable() ? 'Refresh to browse files.' : 'Project unavailable.';
  if (panelAvailable() && gitPanel.checkVisibility()) void loadGit();
  else if (panelAvailable() && filesPanel.checkVisibility()) void loadFiles('');
  else controls();
}

function unbindUnavailableChat(result) {
  if (result.status !== 'unavailable' || !panelScope.handle) return false;
  highlightedHandle = writerPanelHandle = undefined;
  setPanelScope({ handle: undefined });
  return true;
}

const gitStates = { M: 'modified', T: 'type changed', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', U: 'unmerged' };

function gitRow(item) {
  const li = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.path = item.path;
  const path = item.previousPath ? `${item.previousPath} → ${item.path}` : item.path;
  const xy = item.index + item.worktree;
  const conflict = xy.includes('U') || xy === 'AA' || xy === 'DD';
  const status = conflict ? `Unmerged (${xy})` : xy === '??' ? 'Untracked' : xy === '!!' ? 'Ignored' :
    [item.index !== ' ' && `Index: ${gitStates[item.index] || item.index}`,
      item.worktree !== ' ' && `Worktree: ${gitStates[item.worktree] || item.worktree}`].filter(Boolean).join('; ');
  const marker = explorerText('git-marker', xy);
  marker.dataset.change = conflict ? 'U' : xy.trim()[0];
  button.title = `${path}\n${status}`;
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-pressed', 'false');
  button.append(marker, explorerText('entry-name', path));
  button.addEventListener('click', () => loadGit(item.path));
  li.append(button);
  return li;
}

function paintDiff(pre, diff, empty) {
  if (!diff) { pre.textContent = empty; return; }
  // Bound both single-line patches (minified files) and alternating +/- runs.
  // Copying the preview preserves the original line breaks and Git prefixes.
  const text = diff.slice(0, 96 * 1024);
  const fragment = document.createDocumentFragment();
  let from = 0, run = 0, kind, inHunk = false;
  for (let line = 0; line < 400 && from < text.length; line++) {
    if (text.startsWith('diff --git ', from)) inHunk = false;
    const header = text.startsWith('@@', from);
    if (header) inHunk = true;
    const next = header ? 'hunk' : !inHunk ? 'meta' : text[from] === '+' ? 'add' : text[from] === '-' ? 'remove' : 'context';
    if (kind !== next) {
      if (from > run) fragment.append(explorerText(`diff-${kind}`, text.slice(run, from)));
      kind = next;
      run = from;
    }
    from = text.indexOf('\n', from) + 1 || text.length;
  }
  fragment.append(explorerText(`diff-${kind}`, text.slice(run, from)));
  if (from < diff.length) fragment.append(explorerText('diff-limit', '\n… Diff preview truncated.'));
  pre.replaceChildren(fragment);
}

async function loadGit(file) {
  if (!panelAvailable()) return;
  const revision = ++gitRevision;
  gitBusy = true;
  gitNeedsRefresh = false;
  controls();
  gitStatus.className = '';
  gitStatus.textContent = 'Reading Git changes…';
  if (file === undefined) clearGitView();
  else clearGitDiff();
  try {
    const result = await window.ompDesktop.inspectGit(file === undefined ? panelScope : { ...panelScope, file });
    if (revision !== gitRevision) return;
    if (result.status === 'not-repository') {
      clearGitView();
      gitStatus.textContent = 'This directory is not a Git repository.';
      return;
    }
    if (result.status !== 'ready') {
      if (!unbindUnavailableChat(result)) clearGitView();
      gitStatus.className = 'error';
      gitStatus.textContent = result.message;
      return;
    }
    gitRoot.hidden = false;
    gitRoot.textContent = `Worktree: ${result.root}`;
    gitStatus.textContent = result.files.length ?
      `${result.files.length} changed file(s). Select one to preview its diff.` : 'No Git changes in this worktree.';
    if (file !== undefined) {
      gitPreview.hidden = false;
      gitFile.textContent = file;
      paintDiff(gitStaged, result.staged, 'No staged diff for this file.');
      paintDiff(gitUnstaged, result.unstaged, result.files.find(item => item.path === file)?.index === '?' ?
        'Untracked file (no tracked diff).' : 'No unstaged diff for this file.');
      gitFiles.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      gitFiles.querySelector(`[data-path="${CSS.escape(file)}"]`)?.setAttribute('aria-pressed', 'true');
    } else {
      const rows = document.createDocumentFragment();
      for (const item of result.files) rows.append(gitRow(item));
      gitFiles.append(rows);
    }
  } catch {
    if (revision === gitRevision) {
      clearGitView();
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

// The selected tab can also become visible by opening the narrow workspace
// rail or widening the window, without a tab change.
const panelVisibility = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) {
    if (!contentRect.width) continue;
    if (target === gitPanel && gitNeedsRefresh) void loadGit();
    if (target === filesPanel && filesNeedsRefresh) void loadFiles('');
  }
});
panelVisibility.observe(gitPanel);
panelVisibility.observe(filesPanel);

function showWorkspaceTab(tab) {
  const files = tab === 'files';
  tabGit.setAttribute('aria-selected', String(!files));
  tabFiles.setAttribute('aria-selected', String(files));
  tabGit.tabIndex = files ? -1 : 0;
  tabFiles.tabIndex = files ? 0 : -1;
  gitPanel.hidden = files;
  filesPanel.hidden = !files;
  if (files && filesNeedsRefresh) void loadFiles('');
}

tabGit.addEventListener('click', () => showWorkspaceTab('git'));
tabFiles.addEventListener('click', () => showWorkspaceTab('files'));
for (const tab of [tabGit, tabFiles]) {
  tab.addEventListener('keydown', event => {
    let next;
    if (event.key === 'Home') next = tabGit;
    else if (event.key === 'End') next = tabFiles;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = tab === tabGit ? tabFiles : tabGit;
    else return;
    event.preventDefault();
    showWorkspaceTab(next === tabGit ? 'git' : 'files');
    next.focus();
  });
}

const entryIcons = { directory: 'folder', symlink: 'symlink', parent: 'parent', file: 'file', unsupported: 'file' };

function fileButton(kind, label, path) {
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.path = path;
  button.append(explorerIcon(entryIcons[kind]), explorerText('entry-name', label));
  button.title = kind === 'parent' ? `Parent directory: ${path || '.'}` : `${path} (${kind})`;
  button.setAttribute('aria-label', button.title);
  button.addEventListener('click', () => kind === 'directory' || kind === 'parent' ? loadFiles(path) : previewFile(path));
  item.append(button);
  filesList.append(item);
}

function showFilesError(result) {
  unbindUnavailableChat(result);
  filesStatus.className = 'error';
  filesStatus.textContent = result.message;
}

async function loadFiles(relative) {
  if (!panelAvailable()) return;
  const revision = ++filesRevision;
  filesBusy = true;
  filesNeedsRefresh = false;
  controls();
  filesStatus.className = '';
  filesStatus.textContent = 'Reading project files…';
  const navigating = filesList.contains(document.activeElement);
  const previous = filesRelative;
  clearFilesView();
  try {
    const result = await window.ompDesktop.projectFiles({ ...panelScope, relative, action: 'list' });
    if (revision !== filesRevision) return;
    if (result.status !== 'ready') {
      showFilesError(result);
      return;
    }
    filesRelative = result.relative;
    filesLocation.hidden = false;
    filesLocation.textContent = `Project: ${result.root}${filesRelative ? ` / ${filesRelative}` : ''}`;
    filesStatus.textContent = result.entries.length ?
      `${result.entries.length} entries. Select a directory or file.` : 'This directory is empty.';
    if (filesRelative) {
      const parent = filesRelative.split('/').slice(0, -1).join('/');
      fileButton('parent', 'Parent directory', parent);
    }
    for (const entry of result.entries) {
      const itemPath = filesRelative ? `${filesRelative}/${entry.name}` : entry.name;
      fileButton(entry.kind, entry.name, itemPath);
    }
    if (navigating && document.activeElement === document.body) {
      const back = filesList.querySelector(`[data-path="${CSS.escape(previous)}"]`);
      (back || filesList.querySelector('button') || refreshFiles).focus();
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
  if (!panelAvailable()) return;
  const revision = ++filesRevision;
  filesBusy = true;
  controls();
  filesStatus.className = '';
  filesStatus.textContent = 'Reading file preview…';
  clearFilePreview();
  filesList.querySelector('[aria-current]')?.removeAttribute('aria-current');
  filesList.querySelector(`[data-path="${CSS.escape(relative)}"]`)?.setAttribute('aria-current', 'true');
  try {
    const result = await window.ompDesktop.projectFiles({ ...panelScope, relative, action: 'preview' });
    if (revision !== filesRevision) return;
    if (result.status !== 'ready' && result.status !== 'unsupported') {
      showFilesError(result);
      return;
    }
    filePreview.hidden = false;
    fileName.textContent = relative;
    if (result.status === 'unsupported') {
      fileNote.hidden = false;
      fileNote.textContent = result.message;
      filesStatus.textContent = 'Preview unavailable for this file.';
    } else if (result.kind === 'text') {
      fileText.hidden = false;
      fileText.textContent = result.text;
      filesStatus.textContent = 'Read-only text preview.';
    } else {
      fileImage.alt = `Preview of ${relative}`;
      fileImage.src = `data:${result.mime};base64,${result.data}`;
      // decode() belongs to this image request, unlike an event handler on
      // the reused element. Keep pixels hidden until that revision is ready.
      try {
        await fileImage.decode();
      } catch {
        if (revision !== filesRevision) return;
        clearFilePreview();
        filesStatus.className = 'error';
        filesStatus.textContent = 'Could not decode this image.';
        return;
      }
      if (revision !== filesRevision) return;
      fileImage.classList.toggle('pixel-preview', fileImage.naturalWidth <= 32 && fileImage.naturalHeight <= 32);
      fileImage.hidden = false;
      filesStatus.textContent = `Read-only image preview: ${fileImage.naturalWidth} × ${fileImage.naturalHeight}.`;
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

function addTurnMessage(label, text, formatted = false) {
  const item = document.createElement('li');
  item.tabIndex = 0;
  item.dataset.role = label === 'You' ? 'user' : 'assistant';
  if (label === 'OMP') item.dataset.reply = '';
  const title = document.createElement('strong');
  title.textContent = label;
  const content = document.createElement('div');
  content.className = 'message-body';
  if (formatted) window.renderMessageText(content, text);
  else content.textContent = text;
  item.append(title, content);
  turns.append(item);
  return content;
}

function renderAttachments(container, entry, name) {
  if (entry.images?.length) imageComposer.renderSent(container, entry.images.map(image => ({
    uri: `data:image/png;base64,${image.data}`, name, width: image.width, height: image.height,
  })));
  if (entry.unavailableAttachments) container.append(document.createTextNode('Attachment unavailable.'));
}

function toolSection(details, title, className) {
  const label = document.createElement('h4');
  label.textContent = title;
  const text = document.createElement('pre');
  text.className = className;
  details.append(label, text);
  return text;
}

function setToolState(card, state) {
  card.item.dataset.toolState = state;
  card.badge.textContent = state;
}

function putTool(update) {
  let card = toolCards.get(update.toolCallId);
  if (!card) {
    const item = document.createElement('li');
    item.tabIndex = -1;
    item.dataset.reply = '';
    item.dataset.toolCallId = update.toolCallId;
    item.dataset.toolName = update.name;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    const badge = document.createElement('span');
    badge.className = 'tool-badge';
    summary.append(document.createTextNode(update.name + ' '), badge);
    details.append(summary);
    const args = toolSection(details, 'Arguments / preview', 'tool-arguments');
    const result = toolSection(details, 'Result', 'tool-result');
    item.append(details);
    turns.append(item);
    toolCards.set(update.toolCallId, card = { item, badge, details, args, result });
  }
  setToolState(card, update.state);
  card.args.textContent = update.argumentsText || 'No displayable arguments.';
  card.result.textContent = update.resultText || (update.images?.length || update.unavailableAttachments ? '' : 'No result received.');
  card.media?.remove();
  card.media = undefined;
  if (update.images?.length || update.unavailableAttachments) {
    card.media = document.createElement('div');
    renderAttachments(card.media, update, 'Tool result PNG');
    card.details.append(card.media);
  }
}

function installHistory(history) {
  turns.replaceChildren();
  turnMessages.clear();
  toolCards.clear();
  for (const entry of history) {
    if (entry.role === 'tool') { putTool(entry); continue; }
    const content = addTurnMessage(entry.role === 'user' ? 'You' : 'OMP', entry.text, entry.role === 'assistant');
    renderAttachments(content.parentElement, entry, 'Saved PNG');
  }
}

function showIdentity(result) {
  identityBlocked = Boolean(result.continuation);
  acceptContinuation.hidden = !identityBlocked;
  identityStatus.textContent = result.continuation ?
    `OMP continued ${result.continuation.from} in ${result.continuation.to}. Confirm the new ID before sending.` : '';
  if (selected && !result.continuation && selected.id !== result.sessionId) {
    // OMP, not a renderer-chosen path, supplies the new/accepted identity.
    setSelected({ id: result.sessionId, cwd: writerProject, title: selected.title });
  }
  writerPanelHandle = result.continuation ? undefined : result.panelHandle;
  setPanelScope({ handle: selectionProblem ? undefined : writerPanelHandle });
  document.getElementById('connection-session').textContent = result.sessionId;
}

acceptContinuation.addEventListener('click', async () => {
  const current = owner;
  accepting = true;
  controls();
  try {
    const result = await window.ompDesktop.acceptContinuation(current);
    if (current !== owner) return;
    if (result.status !== 'ready') {
      writerPanelHandle = undefined;
      setPanelScope({ handle: undefined });
      identityStatus.textContent = result.message;
      return;
    }
    showIdentity(result);
    if (result.history) installHistory(result.history);
    void loadSessions();
  } catch {
    if (owner === current) {
      writerPanelHandle = undefined;
      setPanelScope({ handle: undefined });
      identityStatus.textContent = 'Could not accept the verified continuation.';
    }
  } finally {
    if (owner === current) accepting = false;
    controls();
  }
});

jumpReply.addEventListener('click', () => {
  const card = turns.lastElementChild;
  if (!card?.hasAttribute('data-reply')) return;
  card.focus();
  card.scrollTop = card.scrollHeight;
});

promptText.addEventListener('input', controls);
function applyTurn(update) {
  if (owner === undefined || update.generation !== owner) return;
  if (update.kind === 'limitation') {
    uiLimitation.textContent = update.message;
    return;
  }
  if (update.kind === 'identity-check' || update.kind === 'identity-error') {
    writerPanelHandle = undefined;
    setPanelScope({ handle: undefined });
    identityBlocked = true;
    acceptContinuation.hidden = true;
    identityStatus.textContent = update.message || 'Checking the saved session identity…';
  } else if (update.kind === 'identity') {
    showIdentity(update);
    if (selected && !accepting) void loadSessions();
  } else if (update.kind === 'tool') {
    putTool(update);
  } else if (update.kind === 'delta' || update.kind === 'message') {
    let content = turnMessages.get(update.messageId);
    if (!update.text || (update.kind === 'message' || !content) && !/\S/u.test(update.text)) {
      if (content && update.kind === 'message') {
        content.parentElement.remove();
        turnMessages.delete(update.messageId);
      }
    } else if (!content) {
      content = addTurnMessage('OMP', update.text, update.kind === 'message');
      turnMessages.set(update.messageId, content);
    } else if (update.kind === 'delta') content.append(document.createTextNode(update.text));
    else window.renderMessageText(content, update.text);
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
}
window.ompDesktop.onTurn(update => {
  if (openingEvents && owner === undefined) openingEvents.push(update);
  else applyTurn(update);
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
  admitting = true;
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
  } finally {
    if (current === owner) admitting = false;
    controls();
  }
});

stopPrompt.addEventListener('click', async () => {
  if (stopPrompt.disabled) return;
  const current = owner;
  aborting = true;
  controls();
  turnStatus.textContent = 'Asking OMP to stop the reply…';
  try {
    const result = await window.ompDesktop.abortTurn(current);
    if (result.status === 'error') throw new Error(result.message);
  } catch {
    if (current !== owner) return;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not stop the reply; disconnect if necessary.';
  } finally {
    if (current === owner) aborting = false;
    controls();
  }
});

function connectionClosed({ generation, message }) {
  if (generation !== owner) return;
  owner = undefined;
  changingOptions = false;
  modelOptions.session(undefined);
  document.getElementById('composer-policy').textContent = '';
  for (const card of toolCards.values()) {
    if (['requested', 'running'].includes(card.item.dataset.toolState)) setToolState(card, 'interrupted');
  }
  identityBlocked = accepting = admitting = aborting = false;
  acceptContinuation.hidden = true;
  if (turnBusy) {
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Connection closed before the reply settled. Check the CLI session.';
  }
  connected = false;
  highlightedHandle = writerPanelHandle = undefined;
  setPanelScope({ handle: undefined });
  showSummary();
  connectionDetails.hidden = true;
  connectionStatus.className = message === 'Disconnected from OMP.' ? '' : 'error';
  connectionStatus.textContent = message;
  controls();
}
window.ompDesktop.onConnectionClosed(update => {
  if (openingEvents && owner === undefined) openingEvents.push({ ...update, kind: 'closed' });
  else connectionClosed(update);
});

async function closeWriter(forSwitch) {
  if (!connected) return true;
  const current = owner;
  const result = await window.ompDesktop.disconnect(current, forSwitch);
  if (result.status !== 'disconnected') {
    connectionStatus.className = 'error';
    connectionStatus.textContent = result.message;
    return false;
  }
  // The IPC resolves after EOF. Its close notification may already have run.
  if (owner === current) connectionClosed({ generation: current, message: 'Disconnected from OMP.' });
  return result;
}

async function selectHandle(row) {
  const revision = catalogRevision;
  const result = await window.ompDesktop.selectSession({ handle: row.handle });
  if (revision !== catalogRevision || selected !== row) return false;
  if (result.status === 'selected' && result.handle === row.handle) {
    highlightedHandle = row.handle;
    return true;
  }
  highlightedHandle = undefined;
  setSelected(row, result.message || 'This session is unavailable. Refresh sessions.');
  connectionStatus.className = 'error';
  connectionStatus.textContent = selectionProblem;
  return false;
}

async function startWriter(row) {
  connectionStatus.textContent = row ? 'Checking the saved file and writer lease…' : 'Starting the installed OMP in this project…';
  const item = listed.get(row?.handle);
  item?.error?.remove();
  if (item) item.error = undefined;
  highlightedHandle = undefined;
  openingEvents = [];
  try {
    const mode = chatMode.value;
    const result = row ? await window.ompDesktop.resumeSession({ handle: row.handle, mode }) : await window.ompDesktop.connect({
      profile: currentProfile(), mode, newChat: true,
    });
    if (result.status !== 'ready') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = result.message;
      if (row && result.invalidSelection) {
        highlightedHandle = undefined;
        setSelected(row, result.message);
      }
      if (item) {
        item.error = document.createElement('span');
        item.error.className = 'error';
        item.error.textContent = result.message;
        item.button.after(item.error);
      }
      turnStatus.textContent = row ? 'Read-only. No writer was opened.' : 'No writer was opened. Choose New chat to retry, or select a saved session.';
      return;
    }
    owner = result.generation;
    writerModel = result.model;
    modelOptions.session(owner, writerModel, result.effort);
    writerProject = result.cwd;
    connected = true;
    writerMode = result.mode;
    document.getElementById('composer-policy').textContent = writerMode === 'tools' ? 'Configured tools' : 'Tools off';
    policyButton.dataset.tools = String(writerMode === 'tools');
    showIdentity(result);
    showSummary();
    turnPreview.hidden = false;
    installHistory(result.history || []);
    turnStatus.className = '';
    turnStatus.textContent = result.protocolVersion === 2 ? '' : 'RPC v1: large replies may be elided.';
    document.getElementById('connection-project').textContent = result.cwd;
    document.getElementById('connection-profile').textContent = profileMode.value === 'named' ?
      profileName.value.trim() : profileMode.value === 'default' ? 'default' : 'inherited';
    document.getElementById('connection-model').textContent = result.model ?? 'No model selected';
    const modeLabel = writerMode === 'tools' ? 'configured tools' : 'tools off';
    document.getElementById('connection-protocol').textContent = `v${result.protocolVersion} (${modeLabel})`;
    connectionDetails.hidden = false;
    connectionStatus.className = 'ready';
    connectionStatus.textContent = 'Connected to the installed OMP';
    for (const update of openingEvents) {
      if (update.kind === 'closed') connectionClosed(update);
      else applyTurn(update);
    }
  } finally { openingEvents = undefined; }
}

async function navigate(action, row) {
  if (cannotSwitch() || !cliReady || catalogBusy || !project) return;
  if (row && !listed.has(row.handle)) return;
  if (action === 'highlight' && selected?.handle === row.handle && !selectionProblem &&
      (connected || panelScope.handle === row.handle)) {
    closeSessionsRail(connected ? chatTitle : resumeSession);
    return;
  }
  const trigger = document.activeElement;
  let closeRail = false;
  busy = true;
  controls();
  try {
    if (!await confirmDiscard()) return;
    if (!await closeWriter(true)) return;
    // Commit the switch only after confirmation and the old writer's exit.
    clearConversation();
    setSelected(row || { title: 'New chat', cwd: project });
    setPanelScope({ handle: undefined });
    turnPreview.hidden = false;
    turnStatus.className = '';
    turnStatus.textContent = row ? 'Read-only. Resume this chat to send a message.' : 'Opening a new chat…';
    connectionStatus.className = '';
    closeRail = true;
    if (row) {
      connectionStatus.textContent = 'Checking the selected session metadata…';
      // Materialized/continued chats can acquire a catalog handle while the
      // writer owns them. Bind that handle before Resume; resumeSession itself
      // always revalidates the journal and checks the lease.
      if (highlightedHandle !== row.handle && !await selectHandle(row)) return;
      if (action === 'highlight') {
        setPanelScope({ handle: highlightedHandle });
        connectionStatus.textContent = 'Selected for reading. Resume this chat to load its saved conversation.';
        return;
      }
    }
    await startWriter(row);
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = row ? 'Could not open the selected chat. Try resuming it again.' : 'Could not start OMP. Check Settings and choose New chat to retry.';
  } finally {
    busy = false;
    controls();
    if (closeRail) closeSessionsRail(!promptText.disabled ? promptText : !resumeSession.disabled ? resumeSession : chatTitle);
    else if (trigger?.isConnected) trigger.focus();
  }
}

function highlight(row) { return navigate('highlight', row); }
resumeSession.addEventListener('click', () => {
  if (!resumeSession.disabled) void navigate('resume', selected);
});
newChat.addEventListener('click', () => {
  if (!newChat.disabled) void navigate('new');
});

disconnectOmp.addEventListener('click', async () => {
  if (disconnectOmp.disabled) return;
  busy = true;
  controls();
  try {
    if (!await confirmDiscard()) return;
    const result = await closeWriter(false);
    if (!result) return;
    if (result.projectScope) {
      clearConversation();
      setSelected(undefined);
      turnPreview.hidden = true;
      setPanelScope({});
    } else {
      promptText.value = '';
      imageComposer.reset();
    }
    // OMP may atomically rewrite its journal while flushing on EOF. Refresh
    // before offering Resume again; a changed inode requires a new row choice.
    if (selected) await loadSessions();
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not close the OMP connection.';
  } finally { busy = false; controls(); }
});
controls();
runCli(() => window.ompDesktop.detect());
