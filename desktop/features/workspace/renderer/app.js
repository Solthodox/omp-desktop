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
let activeEvidence;
let followTail = true, feedFrame, programmaticTop;
let primaryOrigin;
let turnBusy = false;
let aborting = false;
let writerMode;
let connected = false;
let writerPanelHandle;
let busy = false;
let cliReady = false;
let catalogRevision = 0;
let catalogBusy = false;
let nextCursor;
const identityStatus = document.getElementById('identity-status');
const acceptContinuation = document.getElementById('accept-continuation');
const declineContinuation = document.getElementById('decline-continuation');
const draftImages = document.getElementById('draft-images');
const composerPolicy = document.getElementById('composer-policy');
const chatTitle = document.getElementById('chat-title');
const chatProject = document.getElementById('chat-project');
const chatModel = document.getElementById('chat-model');
const chatState = document.getElementById('chat-state');
const discardDialog = document.getElementById('discard-draft');
const cancelSwitch = document.getElementById('cancel-switch');
const discardSwitch = document.getElementById('discard-switch');
const { closeSessions: closeSessionsRail } = window.createWorkspaceRails();
const folderName = document.getElementById('chat-folder-name');
const policyButton = document.getElementById('policy-button');
const policyMenu = document.getElementById('policy-menu');
let selected, selectionProblem = '';
let highlightedHandle;
let writerModel, writerProject;
let openingEvents;
let admitting = false;
let accepting = false;
let pendingSendTo;
let owner;
let identityBlocked = false;
let changingOptions = false;
const gitView = window.createGitView({
  inspectGit: window.ompDesktop.inspectGit, text: explorerText, onUnavailable: unbindUnavailableChat,
});
const filesView = window.createFilesView({
  projectFiles: window.ompDesktop.projectFiles, icon: explorerIcon, text: explorerText, onUnavailable: unbindUnavailableChat,
});
const workspacePanels = window.createWorkspacePanels({ git: gitView, files: filesView });
const sessionNavigator = window.createSessionNavigator({
  icon: explorerIcon, text: explorerText,
  onRefresh: () => loadSessions(), onMore: () => loadSessions(nextCursor),
  onNavigate: navigate, onManage: manageSessions,
  onRestore: () => libraryMutation(window.ompDesktop.restoreSessionArchive),
  onPin: row => libraryMutation(() => window.ompDesktop.setSessionPinned({ handle: row.handle, pinned: !row.pinned }), row.handle),
});
const canNavigate = () => !cannotSwitch() && cliReady && !catalogBusy && project;
const searchView = window.createSessionSearch({ search: window.ompDesktop.searchSessions, canOpen: canNavigate, onOpen: navigate });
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

function showSummary() {
  chatTitle.textContent = selected ? selected.title || 'Untitled chat' : connected ? 'OMP connection' : 'Conversation';
  chatProject.textContent = selected ? selected.cwd || 'Project unavailable' : writerProject || project || 'Project unavailable';
  const cwd = selected?.cwd || (!selected && (writerProject || project));
  folderName.textContent = cwd ? cwd.split('/').filter(Boolean).pop() || '/' : 'Workspace';
  folderName.title = cwd || 'Project unavailable';
  chatModel.textContent = writerModel || (selected ? 'Verified when sending' : 'No model selected');
}

function controls() {
  rescan.disabled = locate.disabled = profileMode.disabled = profileName.disabled = busy || connected;
  chooseProject.disabled = cannotSwitch() || catalogBusy;
  chatMode.disabled = cannotSwitch();
  const preview = Boolean(highlightedHandle && highlightedHandle === selected?.handle && !catalogBusy);
  policyButton.disabled = (!connected && !preview) || chatMode.disabled;
  const mode = connected ? writerMode : preview ? chatMode.value : undefined;
  const label = mode ? mode === 'tools' ? 'Configured tools' : 'Tools off' : '';
  if (composerPolicy.textContent !== label) composerPolicy.textContent = label;
  policyButton.dataset.tools = String(mode === 'tools');
  if (policyButton.disabled && policyMenu.matches(':popover-open')) policyMenu.hidePopover();
  inspect.disabled = busy || connected || !cliReady || !project;
  sessionNavigator.setControls(cannotSwitch() || catalogBusy, cliReady && project, Boolean(nextCursor));
  searchView.setEnabled(cliReady && project && !catalogBusy && !busy);
  disconnectOmp.disabled = busy || accepting || admitting || changingOptions || !connected;
  modelOptions.enable(connected && !busy && !accepting && !admitting && !turnBusy && !identityBlocked && !selectionProblem);
  promptText.disabled = (!connected && !preview) || cannotSwitch() || Boolean(selectionProblem);
  sendPrompt.disabled = promptText.disabled || imageComposer.busy() ||
    (!promptText.value.trim() && !imageComposer.count());
  sendPrompt.hidden = turnBusy;
  stopPrompt.hidden = !turnBusy;
  stopPrompt.disabled = !connected || !turnBusy || admitting || aborting;
  if (!promptText.disabled && primaryOrigin) {
    const restore = document.activeElement === document.body || document.activeElement === primaryOrigin;
    primaryOrigin = undefined;
    if (restore) promptText.focus({ preventScroll: true });
  }
  imageComposer.setEnabled(!promptText.disabled);
  draftImages.inert = promptText.disabled;
  acceptContinuation.disabled = busy || accepting || turnBusy || admitting;
  declineContinuation.hidden = acceptContinuation.hidden;
  declineContinuation.disabled = disconnectOmp.disabled;
  const state = connected ? identityBlocked ? 'Writer · waiting for verified identity'
    : turnBusy ? 'Writer · waiting for the reply to settle'
    : selectionProblem ? 'Writer · catalog selection unavailable'
    : writerMode === 'tools' ? 'Writer · configured tools' : 'Writer · connected'
    : selected ? selectionProblem ? 'Read-only · unavailable' : 'Read-only · no writer' : 'No writer';
  if (chatState.textContent !== state) chatState.textContent = state;
}

function clearSessionList() {
  ++catalogRevision;
  searchView.invalidate();
  catalogBusy = false;
  nextCursor = undefined;
  sessionNavigator.reset();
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

async function manageSessions(action, scope, row) {
  const affectsSelection = scope === 'workspace' ? Boolean(selected && selected.cwd === row.cwd) : selected?.handle === row.handle;
  busy = true;
  controls();
  try {
    if (!connected && affectsSelection && !await confirmDiscard()) return;
    const result = await window.ompDesktop.manageSessions({ action, scope, handle: row.handle });
    if (result.status === 'canceled') return;
    if (result.changed || result.status === 'partial') {
      if (!connected && affectsSelection && result.status === 'done') resetSelection();
      await loadSessions();
      if (!connected && affectsSelection && result.status === 'partial' && !sessionNavigator.has(selected?.handle)) {
        resetSelection();
        await loadSessions();
      }
      sessionNavigator.focusRefresh();
    }
    sessionNavigator.showActionResult(result.message, result.status !== 'done');
  } catch {
    sessionNavigator.showActionResult('Could not complete the action. Refresh sessions before retrying.', true);
  } finally {
    busy = false;
    controls();
  }
}

async function libraryMutation(invoke, actionHandle) {
  busy = true;
  controls();
  try {
    const result = await invoke();
    if (result.status === 'canceled') return;
    if (result.status === 'done' || result.status === 'partial') await loadSessions();
    sessionNavigator.showActionResult(result.message, result.status !== 'done');
  } catch {
    sessionNavigator.showActionResult('Could not complete the saved chat operation. Refresh sessions before retrying.', true);
  } finally {
    busy = false;
    controls();
    if (actionHandle) sessionNavigator.focusAction(actionHandle);
  }
}

function setSelected(row, problem = '') {
  selected = row;
  selectionProblem = problem || row?.unavailableReason || '';
  sessionNavigator.select(row?.handle);
  showSummary();
  if (selectionProblem) {
    highlightedHandle = undefined;
    if (!connected) installHistory([]);
    setPanelScope({ handle: undefined });
  }
}

async function loadSessions(cursor) {
  const refresh = cursor === undefined;
  const target = selected;
  const checkSelection = refresh && !connected && Boolean(target);
  if (checkSelection) {
    highlightedHandle = undefined;
    setPanelScope({ handle: undefined });
  }
  if (refresh) {
    ++catalogRevision;
    searchView.invalidate();
    nextCursor = undefined;
    sessionNavigator.clearRows();
  }
  const revision = catalogRevision;
  catalogBusy = true;
  controls();
  sessionNavigator.setStatus('Reading saved session metadata…');
  try {
    let match;
    do {
      const result = await window.ompDesktop.listSessions({ profile: currentProfile(), cursor });
      if (revision !== catalogRevision) return;
      nextCursor = undefined;
      if (result.status !== 'ready') {
        const message = result.message || 'Session metadata unavailable.';
        sessionNavigator.setStatus(message);
        if (refresh && target?.handle && target === selected) setSelected(target, message);
        return;
      }
      sessionNavigator.setPinsAvailable(result.pinsAvailable);
      for (const row of result.sessions) {
        sessionNavigator.addRow(row, selected?.cwd || project);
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
        await openPreview(match);
        if (revision !== catalogRevision) return;
      } else if (hadProblem && connected && !selectionProblem && writerPanelHandle) {
        setPanelScope({ handle: writerPanelHandle });
      }
    } else if (refresh && target?.handle && target === selected) {
      setSelected(selected, 'The selected journal no longer matches this catalog. Select a current row.');
      identityStatus.textContent = selectionProblem;
    }
    sessionNavigator.showCount();
  } catch {
    if (revision === catalogRevision) {
      nextCursor = undefined;
      const message = 'Session metadata unavailable.';
      sessionNavigator.setStatus(message);
      if (refresh && target?.handle && target === selected) setSelected(target, message);
    }
  } finally {
    if (revision === catalogRevision) {
      catalogBusy = false;
      controls();
    }
  }
}

chatMode.addEventListener('change', controls);
policyMenu.addEventListener('beforetoggle', event => {
  if (event.newState === 'open') {
    for (const input of policyMenu.querySelectorAll('input')) input.checked = input.value === chatMode.value;
  }
});
policyMenu.addEventListener('change', event => {
  const input = event.target;
  if (policyButton.disabled || input.name !== 'next-mode' || !['text', 'tools'].includes(input.value)) return;
  chatMode.value = input.value; // Only the existing next-chat preference, never a wire permission decision.
  controls();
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
  highlightedHandle = pendingSendTo = undefined;
  installHistory([]);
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
  connectionStatus.textContent = 'Start a new chat or open a saved conversation.';
}

document.getElementById('open-workspace-settings').addEventListener('click', () => {
  document.getElementById('settings').open = true;
  (cliReady ? chooseProject : locate).focus();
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
    sessionNavigator.setStatus('Session metadata unavailable until OMP is found.');
  }
  controls();
}

function openProjectScope(startChat) {
  if (!cliReady || !project) return;
  // The catalog reads metadata independently of whether a writer can start.
  if (startChat) void navigate();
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

function setPanelScope(scope) {
  // A chat without a host-validated handle is unavailable, never a request to use Settings.
  workspacePanels.setScope(scope, Boolean('handle' in scope ? scope.handle : project));
  controls();
}

function unbindUnavailableChat() {
  highlightedHandle = writerPanelHandle = undefined;
  setPanelScope({ handle: undefined });
}

function messageRow(label) {
  const item = document.createElement('li');
  item.tabIndex = -1;
  item.dataset.role = label === 'You' ? 'user' : label === 'OMP' ? 'assistant' : 'notice';
  const title = document.createElement('strong');
  title.textContent = label;
  const content = document.createElement('div');
  content.className = 'message-body';
  item.append(title, content);
  return { item, content };
}

function addTurnMessage(label, text, formatted = false) {
  const row = messageRow(label);
  if (formatted) window.renderMessageText(row.content, text);
  else row.content.textContent = text;
  turns.append(row.item);
  return row.content;
}

function reasoningRow(update, row) {
  const item = row?.item ?? document.createElement('li');
  item.dataset.role = 'thinking';
  item.dataset.reasoningState = update.state;
  const label = update.summary ? 'Reasoning summary' : {
    running: 'Thinking…', completed: 'Thinking completed',
    unavailable: 'Reasoning unavailable', interrupted: 'Thinking interrupted',
  }[update.state];
  function reasoningLabel(disclosure) {
    const node = explorerText('reasoning-label', label);
    node.prepend(explorerIcon('reasoning'));
    if (disclosure) node.prepend(explorerIcon('disclosure'));
    return node;
  }
  if (update.summary) {
    const disclosure = row?.disclosure ?? document.createElement('details');
    const title = row?.title ?? document.createElement('summary');
    const content = row?.summaryContent ?? document.createElement('div');
    content.className = 'message-body';
    if (!row?.disclosure) {
      title.append(reasoningLabel(true));
      disclosure.append(title, content);
      item.replaceChildren(disclosure);
    }
    window.renderMessageText(content, update.summary);
    return { item, disclosure, title, summaryContent: content };
  }
  item.replaceChildren(reasoningLabel(false));
  return { item };
}

function finishAssistantRows() {
  for (const rows of turnMessages.values()) {
    for (const row of rows.values()) {
      if (row.item.dataset.reasoningState === 'running') reasoningRow({ state: 'interrupted' }, row);
    }
  }
  turnMessages.clear();
}

function applyAssistant(update) {
  let rows = turnMessages.get(update.messageId);
  if (!rows) turnMessages.set(update.messageId, rows = new Map());
  if (update.kind !== 'message') {
    let row = rows.get(update.contentIndex);
    if (!row) {
      row = update.kind === 'thinking' ? reasoningRow(update) : messageRow('OMP');
      rows.set(update.contentIndex, row);
      turns.append(row.item);
    }
    if (update.kind === 'delta') row.content?.append(update.text);
    return;
  }
  const canonical = [], retained = new Set();
  for (let i = 0; i < update.blocks.length;) {
    const block = update.blocks[i++];
    let row = rows.get(block.contentIndex);
    if (block.role === 'tool') {
      const card = toolCards.get(block.toolCallId);
      if (card) canonical.push(card.item);
      continue;
    }
    if (block.role === 'assistant') {
      const texts = [block.text];
      let index = block.contentIndex;
      while (update.blocks[i]?.role === 'assistant' && update.blocks[i].contentIndex === index + 1) {
        const next = update.blocks[i++];
        texts.push(next.text);
        row ??= rows.get(next.contentIndex);
        index = next.contentIndex;
      }
      const text = texts.join('\n');
      if (!/\S/u.test(text)) continue;
      if (!row?.content) {
        const replacement = messageRow('OMP');
        row?.item.replaceWith(replacement.item);
        row = replacement;
      }
      window.renderMessageText(row.content, text);
    } else if (block.role === 'thinking') {
      if (row?.content) {
        const replacement = reasoningRow(block);
        row.item.replaceWith(replacement.item);
        row = replacement;
      } else row = reasoningRow(block, row);
    }
    canonical.push(row.item);
    retained.add(row.item);
  }
  for (const { item } of rows.values()) if (!retained.has(item)) item.remove();
  turnMessages.delete(update.messageId);

  // Existing items are anchors, not nodes to move. Fill the gaps in their own
  // message without reordering or moving another message's activity.
  const last = canonical.findLastIndex(item => item.parentNode === turns);
  let next = last < 0 ? null : canonical[last].nextSibling;
  for (let i = canonical.length - 1; i >= 0; i--) {
    const item = canonical[i];
    if (item.parentNode !== turns) turns.insertBefore(item, next);
    next = item;
  }
}

function renderAttachments(container, entry, name) {
  if (entry.images?.length) imageComposer.renderSent(container, entry.images.map(image => ({
    uri: `data:image/png;base64,${image.data}`, name, width: image.width, height: image.height,
  })));
  if (entry.unavailableAttachments) container.append(document.createTextNode('Attachment unavailable.'));
}

const toolView = window.createToolView({ icon: explorerIcon, renderAttachments });

function putTool(update, cards = toolCards) {
  const previous = cards.get(update.toolCallId);
  const card = toolView.render(update, previous);
  if (!previous && !update.deferPlacement) turns.append(card.item);
  cards.set(update.toolCallId, card);
  return card;
}

const turnEvidence = window.createTurnEvidence({
  icon: explorerIcon,
  jumpToActivity(card) {
    if (!turns.contains(card.item)) return;
    card.details.open = true;
    focusFeedRow(card.summary);
  },
});

function appendEvidence(cards) {
  const footer = turnEvidence(cards);
  if (footer) turns.append(footer);
}

function flushEvidence(connectionLost = false) {
  if (!activeEvidence?.finished || (!activeEvidence.admitted && !connectionLost)) return;
  appendEvidence(activeEvidence.cards);
  activeEvidence = undefined;
  scheduleFeed();
}

function finishTurnFeed(connectionLost = false) {
  finishAssistantRows();
  for (const card of toolCards.values()) toolView.interrupt(card);
  toolCards.clear();
  if (activeEvidence) {
    activeEvidence.finished = true;
    flushEvidence(connectionLost);
  }
}

function installHistory(history, match) {
  const matched = match?.entryId && history.findLast(entry =>
    entry.entryId === match.entryId && searchView.matches(entry.text, match.query));
  let target;
  pauseFeedFollow();
  followTail = !matched;
  turns.replaceChildren();
  turnMessages.clear();
  toolCards.clear();
  activeEvidence = undefined;
  const savedTools = new Map();
  let savedTurn;
  for (const entry of history) {
    if (entry.role === 'user') {
      if (savedTurn) appendEvidence(savedTurn);
      savedTurn = [];
    }
    if (entry.role === 'tool') {
      const card = putTool(entry, savedTools);
      savedTurn?.push(card);
      continue;
    }
    if (entry.role === 'thinking') { turns.append(reasoningRow(entry).item); continue; }
    const label = entry.role === 'user' ? 'You' : entry.role === 'notice' ? 'Session notice' : 'OMP';
    const content = addTurnMessage(label, entry.text, entry.role === 'assistant');
    renderAttachments(content.parentElement, entry, 'Saved PNG');
    if (entry === matched) target = content.parentElement;
  }
  if (savedTurn) appendEvidence(savedTurn);
  programmaticTop = turns.scrollTop;
  scheduleFeed();
  return target;
}

function showIdentity(result) {
  identityBlocked = Boolean(result.continuation);
  acceptContinuation.hidden = !identityBlocked;
  if (result.continuation) {
    if (pendingSendTo && !accepting) pendingSendTo = result.continuation.to;
    acceptContinuation.textContent = pendingSendTo === result.continuation.to
      ? 'Send in the new session' : 'Continue in the new session';
  }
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
  if (acceptContinuation.hidden || acceptContinuation.disabled) return;
  const current = owner;
  const consentedSend = pendingSendTo;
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
    const sendAfterConsent = consentedSend === result.sessionId && !identityBlocked;
    pendingSendTo = undefined;
    await loadSessions();
    if (sendAfterConsent && current === owner && !identityBlocked && !selectionProblem &&
        await refreshWriterHistory(current)) await submitDraft(current);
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

function nearTail() {
  return turns.scrollHeight - turns.clientHeight - turns.scrollTop <= 48;
}

function selectionInFeed() {
  const selection = document.getSelection();
  return selection && !selection.isCollapsed && (turns.contains(selection.anchorNode) || turns.contains(selection.focusNode));
}

function updateJump() {
  const hidden = !turns.childElementCount || nearTail();
  if (hidden && document.activeElement === jumpReply) turns.focus({ preventScroll: true });
  jumpReply.hidden = hidden;
}

function pauseFeedFollow() {
  followTail = false;
  if (feedFrame !== undefined) cancelAnimationFrame(feedFrame);
  feedFrame = undefined;
}

function scrollFeedToTail() {
  turns.scrollTop = turns.scrollHeight;
  programmaticTop = turns.scrollTop;
}

function scheduleFeed() {
  if (feedFrame !== undefined) return;
  feedFrame = requestAnimationFrame(() => {
    feedFrame = undefined;
    if (followTail && turns.clientHeight && turns.childElementCount && !selectionInFeed()) {
      scrollFeedToTail();
    }
    updateJump();
  });
}

function focusFeedRow(row) {
  pauseFeedFollow();
  row.focus({ preventScroll: true });
  row.scrollIntoView({ block: 'nearest', container: 'nearest' });
  programmaticTop = turns.scrollTop;
  updateJump();
}

turns.addEventListener('scroll', () => {
  // Content can grow between our scroll write and its scroll event. Do not
  // mistake that newly increased distance from the end for user intent.
  if (programmaticTop !== turns.scrollTop) followTail = nearTail() && !selectionInFeed();
  programmaticTop = undefined;
  updateJump();
});
turns.addEventListener('wheel', event => {
  if (event.deltaY < 0) pauseFeedFollow();
}, { passive: true });
turns.addEventListener('click', event => {
  if (event.target.closest('summary')) pauseFeedFollow();
}, { capture: true });
turns.addEventListener('toggle', updateJump, { capture: true });
turns.addEventListener('load', updateJump, { capture: true });
new ResizeObserver(updateJump).observe(turns);
document.addEventListener('selectionchange', () => {
  if (selectionInFeed()) pauseFeedFollow();
});
document.addEventListener('focusin', event => {
  if (primaryOrigin && event.target !== primaryOrigin && event.target !== document.body) primaryOrigin = undefined;
});
document.addEventListener('pointerdown', () => { primaryOrigin = undefined; });
window.addEventListener('blur', () => { primaryOrigin = undefined; });

jumpReply.addEventListener('click', () => {
  followTail = true;
  turns.focus({ preventScroll: true });
  scrollFeedToTail();
  updateJump();
});

const macShortcuts = navigator.platform.startsWith('Mac');
promptText.addEventListener('keydown', event => {
  const modifier = macShortcuts ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (event.key !== 'Enter' || !modifier || event.shiftKey || event.altKey ||
      event.repeat || event.isComposing || event.keyCode === 229 || sendPrompt.disabled) return;
  event.preventDefault();
  sendPrompt.click();
});

function rememberPrimaryFocus(button) {
  if (document.activeElement === button && button.matches(':focus-visible')) primaryOrigin = button;
}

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
    const first = !toolCards.has(update.toolCallId);
    const card = putTool(update);
    if (first) activeEvidence?.cards.push(card);
    scheduleFeed();
    return;
  } else if (update.kind === 'delta' || update.kind === 'thinking' || update.kind === 'message') {
    applyAssistant(update);
    scheduleFeed();
    return;
  } else if (update.kind === 'result') {
    turnBusy = !update.settled;
    if (update.settled) {
      aborting = false;
      finishTurnFeed();
    } else if (update.status !== 'completed') finishAssistantRows();
    turnStatus.className = update.status === 'completed' ? '' : 'error';
    const hint = update.status === 'error' && update.errorHint ? ` ${update.errorHint}` : '';
    turnStatus.textContent = (update.settled ?
      `OMP reply ${update.status}; session settled.` :
      `OMP reply ${update.status}; waiting for background work to settle.`) + hint;
  } else if (update.kind === 'settled') {
    turnBusy = false;
    aborting = false;
    finishTurnFeed();
    turnStatus.textContent = `OMP reply ${update.status}; session settled.` +
      (update.status === 'error' && update.errorHint ? ` ${update.errorHint}` : '');
  } else if (update.kind === 'error') {
    turnBusy = false;
    aborting = false;
    finishTurnFeed(true);
    turnStatus.className = 'error';
    turnStatus.textContent = update.message;
  } else if (update.kind === 'admitted' && turnBusy) {
    turnStatus.textContent = 'Prompt admitted; waiting for OMP reply…';
  }
  controls();
  scheduleFeed();
}
window.ompDesktop.onTurn(update => {
  if (openingEvents && owner === undefined) openingEvents.push(update);
  else applyTurn(update);
});

async function submitDraft(current) {
  if (!connected || current !== owner || identityBlocked || selectionProblem || turnBusy || admitting) return;
  pendingSendTo = undefined;
  programmaticTop = turns.scrollTop;
  followTail = true;
  const message = promptText.value;
  const content = addTurnMessage('You', message);
  const sentImages = imageComposer.snapshot();
  if (sentImages.length) imageComposer.renderSent(content.parentElement, sentImages);
  activeEvidence = { cards: [], admitted: false, finished: false };
  turnBusy = true;
  admitting = true;
  controls();
  scheduleFeed();
  turnStatus.className = '';
  turnStatus.textContent = 'Submitting prompt to OMP…';
  try {
    const result = await window.ompDesktop.prompt(current, message, imageComposer.payload());
    if (current !== owner) return;
    if (result.status === 'admitted') {
      promptText.value = '';
      imageComposer.reset();
      if (activeEvidence) {
        activeEvidence.admitted = true;
        flushEvidence();
      }
    } else {
      content.parentElement.remove();
      activeEvidence = undefined;
      turnBusy = false;
      turnStatus.className = 'error';
      turnStatus.textContent = result.message;
    }
  } catch {
    if (current !== owner) return;
    content.parentElement.remove();
    activeEvidence = undefined;
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not submit to OMP.';
  } finally {
    if (current === owner) admitting = false;
    controls();
    scheduleFeed();
  }
}

// Only an explicit Send (or consent to that Send's proposed continuation)
// reaches prompt(). Keep the composer intact until OMP acknowledges admission.
sendPrompt.addEventListener('click', async () => {
  if (sendPrompt.disabled) return;
  rememberPrimaryFocus(sendPrompt);
  if (connected) return submitDraft(owner);
  const row = selected;
  pendingSendTo = row.id;
  busy = true;
  controls();
  try {
    const current = await startWriter(row);
    if (!connected || current !== owner || identityBlocked || selected?.handle !== row.handle) return;
    if (await refreshWriterHistory(current)) await submitDraft(current);
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not connect to this chat. Your draft was kept.';
  } finally {
    if (!identityBlocked || acceptContinuation.hidden) pendingSendTo = undefined;
    busy = false;
    controls();
  }
});

stopPrompt.addEventListener('click', async () => {
  if (stopPrompt.disabled) return;
  rememberPrimaryFocus(stopPrompt);
  const current = owner;
  aborting = true;
  controls();
  turnStatus.textContent = 'Asking OMP to stop the reply…';
  try {
    const result = await window.ompDesktop.abortTurn(current);
    if (result.status === 'error') throw new Error(result.message);
  } catch {
    if (current !== owner) return;
    aborting = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not stop the reply; disconnect if necessary.';
    controls();
  }
});

function connectionClosed({ generation, message }) {
  if (generation !== owner) return;
  owner = undefined;
  pendingSendTo = undefined;
  writerModel = writerProject = undefined;
  changingOptions = false;
  modelOptions.session(undefined);
  finishTurnFeed(true);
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
  scheduleFeed();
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

async function openPreview(row, match) {
  const revision = catalogRevision;
  const current = () => revision === catalogRevision && selected === row && !connected;
  let message;
  try {
    const selection = await window.ompDesktop.selectSession({ handle: row.handle });
    if (!current()) return;
    message = selection.message;
    if (selection.status === 'selected' && selection.handle === row.handle) {
      const preview = await window.ompDesktop.previewSession(row.handle);
      if (!current()) return;
      if (preview.status === 'ready') {
        const anchor = installHistory(preview.history, match);
        highlightedHandle = row.handle;
        setPanelScope({ handle: row.handle });
        identityStatus.textContent = '';
        connectionStatus.className = '';
        connectionStatus.textContent = match?.entryId && !anchor ? 'This match changed. Search again.' :
          'Viewing saved conversation. Sending a message connects to this chat.';
        turnStatus.textContent = '';
        return anchor;
      }
      message = preview.message;
    }
  } catch {
    if (!current()) return;
  }
  setSelected(row, message || 'The saved conversation could not be read. Refresh sessions to retry.');
  connectionStatus.className = 'error';
  connectionStatus.textContent = selectionProblem;
  turnStatus.textContent = '';
}

async function refreshWriterHistory(current) {
  // RPC verifies the writer, model and canonical leaf. Re-read the pinned
  // active branch too: RPC context pages may omit turns before compaction.
  const row = selected;
  let result;
  try {
    if (row?.handle) result = await window.ompDesktop.previewSession(row.handle);
  } catch { /* Report a failed read just like an unavailable journal. */ }
  if (current !== owner || identityBlocked || selected?.handle !== row?.handle || selectionProblem) return false;
  if (result?.status === 'ready') {
    installHistory(result.history);
    return true;
  }
  const message = result?.message || 'Could not verify this chat’s saved conversation. Refresh sessions to retry.';
  setSelected(row, message);
  await closeWriter(false);
  if (selected?.id !== row?.id) return false;
  connectionStatus.className = 'error';
  connectionStatus.textContent = message;
  return false;
}

async function startWriter(row) {
  connectionStatus.textContent = row ? 'Checking the saved file and writer lease…' : 'Starting the installed OMP in this project…';
  sessionNavigator.setRowError(row?.handle);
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
        setSelected(row, result.message);
      } else if (row && result.status === 'error') {
        // A failed RPC handshake may already have closed a candidate writer
        // and unbound the host's panels. Re-select without discarding the draft.
        await openPreview(row);
        connectionStatus.className = 'error';
        connectionStatus.textContent = selectionProblem || result.message;
      }
      sessionNavigator.setRowError(row?.handle, result.message);
      turnStatus.textContent = row ? 'Read-only. No writer was opened.' : 'No writer was opened. Choose New chat to retry, or select a saved session.';
      return;
    }
    highlightedHandle = undefined;
    owner = result.generation;
    writerModel = result.model;
    modelOptions.session(owner, writerModel, result.effort);
    writerProject = result.cwd;
    connected = true;
    writerMode = result.mode;
    showIdentity(result);
    showSummary();
    turnPreview.hidden = false;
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
    return result.generation;
  } finally { openingEvents = undefined; }
}

async function navigate(row, match) {
  if (!canNavigate()) return;
  if (row && !match && !sessionNavigator.has(row.handle)) return;
  const sameChat = row && selected?.handle === row.handle;
  if (!match && sameChat && !selectionProblem && (connected || highlightedHandle === row.handle)) {
    closeSessionsRail(promptText);
    promptText.focus();
    return;
  }
  const trigger = document.activeElement;
  let closeRail = false, anchor;
  busy = true;
  controls();
  try {
    // Rechecking the same pinned row is not a draft-discarding navigation.
    const keepDraft = sameChat && !connected;
    if (!keepDraft && !await confirmDiscard()) return;
    if (!await closeWriter(true)) return;
    // Commit the switch only after confirmation and the old writer's exit.
    if (!keepDraft) clearConversation();
    setSelected(row || { title: 'New chat', cwd: project });
    setPanelScope({ handle: undefined });
    turnPreview.hidden = false;
    turnStatus.className = '';
    turnStatus.textContent = row ? '' : 'Opening a new chat…';
    connectionStatus.className = '';
    closeRail = true;
    if (row) {
      connectionStatus.textContent = 'Reading saved conversation…';
      anchor = await openPreview(row, match);
    } else await startWriter();
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = row ? 'Could not open the selected chat. Refresh sessions to retry.' : 'Could not start OMP. Check Settings and choose New chat to retry.';
  } finally {
    busy = false;
    controls();
    if (closeRail) {
      const focus = anchor ?? (promptText.disabled ? chatTitle : promptText);
      closeSessionsRail(focus);
      if (anchor) focusFeedRow(anchor);
      else if (row) {
        focus.focus({ preventScroll: true });
        scheduleFeed();
      }
    } else if (trigger?.isConnected) trigger.focus();
  }
}

async function disconnectChat() {
  if (disconnectOmp.disabled) return;
  const keepDraft = Boolean(pendingSendTo);
  busy = true;
  controls();
  try {
    if (!keepDraft && !await confirmDiscard()) return;
    const result = await closeWriter(false);
    if (!result) return;
    if (result.projectScope) {
      clearConversation();
      setSelected(undefined);
      turnPreview.hidden = true;
      setPanelScope({});
    } else if (!keepDraft) {
      promptText.value = '';
      imageComposer.reset();
    }
    // OMP may atomically rewrite its journal while flushing on EOF. Refresh
    // before enabling Send again; a changed inode requires a new row choice.
    if (selected) await loadSessions();
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not close the OMP connection.';
  } finally { busy = false; controls(); }
}
disconnectOmp.addEventListener('click', disconnectChat);
declineContinuation.addEventListener('click', disconnectChat);
controls();
runCli(() => window.ompDesktop.detect());
