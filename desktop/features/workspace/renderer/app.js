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
const connectionStatus = document.getElementById('connection-status');
const sessionLoadStatus = window.createSessionLoadStatus(document.getElementById('session-load-status'));
const connectionDetails = document.getElementById('connection-details');
const chatMode = document.getElementById('chat-mode');
const uiLimitation = document.getElementById('ui-limitation');
const turnPreview = document.getElementById('turn-preview');
const turns = document.getElementById('turns');
const promptText = document.getElementById('prompt-text');
const sendPrompt = document.getElementById('send-prompt');
const stopPrompt = document.getElementById('stop-prompt');
const modelTrigger = document.getElementById('model-options-trigger');
const usageTrigger = document.getElementById('session-usage');
const subscriptionUsage = window.bindSubscriptionUsage({
  currentProfile, currentProject: () => project, currentCli: () => [executable.textContent, version.textContent],
  canRead: () => cliReady && !!project && !setupPurpose && firstRun.hidden,
  canPrefetch: () => !busy && !catalogBusy && !closingWriter,
  read: request => window.ompDesktop.getSubscriptionUsage(request),
});
window.ompDesktop.onSubscriptionUsageInvalidated?.(() => subscriptionUsage.authChanged());
const newChatDialog = document.getElementById('new-chat-workspace');
const turnStatus = document.getElementById('turn-status');
const retryReply = document.getElementById('retry-reply');
let retryOffer = false, savedRetryEntry;
const jumpReply = document.getElementById('jump-reply');
let timelineScroller;
let turnRail;
const turnMessages = new Map();
const toolCards = new Map();
let turnBusy = false;
let compaction;
let aborting = false;
let writerMode;
let connected = false;
let dailyWire = false;
let dialogWaiting = false;
let queueReady = false;
let writerPanelHandle;
let busy = false;
let pendingPlanLabel = '';
let cliReady = false;
let catalogRevision = 0;
let catalogBusy = false;
let chatMetadataRefreshPending = false, chatMetadataRefreshQueued = false;
let nextCursor;
const identityStatus = document.getElementById('identity-status');
const acceptContinuation = document.getElementById('accept-continuation');
const declineContinuation = document.getElementById('decline-continuation');
const draftImages = document.getElementById('draft-images');
const chatTitle = document.getElementById('chat-title');
const chatProject = document.getElementById('chat-project');
const chatModel = document.getElementById('chat-model');
const chatState = document.getElementById('chat-state');
const discardDialog = document.getElementById('discard-draft');
const cancelSwitch = document.getElementById('cancel-switch');
const discardSwitch = document.getElementById('discard-switch');
const { closeSessions: closeSessionsRail } = window.createWorkspaceRails();
const folderName = document.getElementById('chat-folder-name');
const returnToOtherChat = document.getElementById('return-to-other-chat');
let selected, selectionProblem = '';
let highlightedHandle;
let savedContext;
let writerModel, writerProject;
let openingEvents;
let admitting = false;
let pendingOptimisticUser = null;
let accepting = false;
let pendingSendTo;
let owner;
let backgroundSubagentsBusy = false;
let identityBlocked = false;
let changingOptions = false;
let draftKey, filedDraft = false;
let unfiledPreview = false;
let closingWriter = false;
let pendingDraftKey;
let activeLeafId;
let displayedEntryIds = [];
let branchSelection, originalChatRow;
let forkMenuChoice, parentChatLink;
let settlingHistory = false, settledRefreshStarted = false, settlementEpoch = 0;
let interactive = false;
let planRequested = false;
let activeMode = 'tools';
let activeGoalObjective = '';
let activeGoal = null;
let pendingGoalDraft = null; // null | 'enter' | 'edit'
let guidedGoalInterviewActive = false;
const goalBudgetChip = document.getElementById('goal-budget-chip');
const goalBudgetChipLabel = document.getElementById('goal-budget-chip-label');
const goalBudgetPopover = document.getElementById('goal-budget-popover');
const goalBudgetSlider = document.getElementById('goal-budget-slider');
const goalBudgetCost = document.getElementById('goal-budget-cost');
const goalBudgetNote = document.getElementById('goal-budget-note');
const goalBudgetInline = document.getElementById('goal-budget-inline');
const goalObjectiveDialog = document.getElementById('goal-objective-dialog');
const goalObjectiveInput = document.getElementById('goal-objective');
const goalTokenBudgetInput = document.getElementById('goal-token-budget');
const goalObjectiveHeading = document.getElementById('goal-objective-heading');
const goalObjectiveSubmit = document.getElementById('goal-objective-submit');
const mcpStatusDialog = document.getElementById('mcp-status-dialog');
const mcpStatusRefresh = document.getElementById('mcp-status-refresh');
let mcpStatusView;
let goalModeIntent;
let setupPurpose;
let providerFromFirstRun = false;
const firstRun = document.getElementById('first-run');
const firstRunStatus = document.getElementById('first-run-status');
function showFirstRun(visible) {
  firstRun.hidden = !visible;
  document.querySelector('.workspace-layout').inert = visible;
  if (visible) document.getElementById('first-run-setup').focus();
}
const settingsDialog = document.getElementById('omp-settings-dialog');
const settingsManifest = window.ompDesktop.settingsManifest();
let activityScopeKey = '', activitySummary = {}, activityTimer, gitRequest = 0;
function refreshActivityGit() {
  clearTimeout(activityTimer);
  const request = ++gitRequest;
  const handle = workspaceScope?.handle;
  if (!handle || workspaceOpen || document.hidden) return;
  activityTimer = setTimeout(async () => {
    const result = await window.ompDesktop.inspectGit({ handle }).catch(() => null);
    if (request !== gitRequest || handle !== workspaceScope?.handle) return;
    const summary = result?.status === 'ready' && result.summary;
    publishActivitySummary(summary || { branch: undefined, changedFiles: undefined, additions: undefined, deletions: undefined });
  }, 180);
}
window.addEventListener('focus', refreshActivityGit);
document.addEventListener('visibilitychange', refreshActivityGit);
function publishActivitySummary(patch) {
  activitySummary = { ...activitySummary, ...patch };
  subagentsView.updateSummary(activitySummary);
}
let settingsPage;
const gitView = window.createGitView({
  inspectGit: window.ompDesktop.inspectGit, text: explorerText, onUnavailable: unbindUnavailableChat,
  onOpenFile: (relative, line) => {
    workspacePanels.selectFiles();
    void filesView.openFile(relative, { line, fromDiff: true });
  },
});
const reportedChanges = window.createReportedChanges({ icon: window.filePresentation.icon });
const filesView = window.createFilesView({
  projectFiles: window.ompDesktop.projectFiles, openGeneratedHtml: window.ompDesktop.openGeneratedHtml,
  icon: explorerIcon, text: explorerText, onUnavailable: unbindUnavailableChat,
  onReturnToDiff: () => {
    workspacePanels.openTab('git');
    gitView.focusDiff();
  },
});
const subagentsView = window.createSubagentsView({
  listChildren: scope => window.ompDesktop.listChildren(scope?.owner),
  readChild: (scope, token) => window.ompDesktop.readChild(scope?.owner, token),
  steerChild: (scope, token, text) => window.ompDesktop.steerChild(scope?.owner, token, text),
  stopChild: (scope, token) => window.ompDesktop.stopChild(scope?.owner, token),
  onWorkspaceTab: kind => {
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openTab(kind);
  },
  onPlanOpen: () => {
    const card = document.getElementById('plan-review-card');
    const target = !card.hidden ? card : [...turns.querySelectorAll('[data-plan-receipt]')].at(-1);
    if (target) {
      target.tabIndex = -1;
      target.scrollIntoView({ block: 'center' });
      target.focus({ preventScroll: true });
    }
  },
  onSourceOpen: card => {
    if (!card || !turns.contains(card)) return;
    const disclosure = card.closest('.processing-activity');
    if (disclosure) disclosure.open = true;
    else if (card.closest('.activity-body[hidden]')) card.closest('.activity-body').hidden = false;
    const toolDetails = card.querySelector?.(':scope > .tool-card-presenter > .tool-card-details') ||
      card.querySelector?.('.tool-card-details');
    if (toolDetails) {
      toolDetails.open = true;
      const focusTarget = toolDetails.querySelector(':scope > summary') || toolDetails.firstElementChild || card;
      focusTarget.scrollIntoView({ block: 'center' });
      focusTarget.focus({ preventScroll: true });
      return;
    }
    card.scrollIntoView({ block: 'center' });
    card.focus({ preventScroll: true });
  },
  onOpenChild: child => {
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openChild(child);
  },
  onRemoveChild: key => workspacePanels.removeChild(key),
  onOpenVibeWorker: worker => {
    if (!worker?.id) return;
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openVibeWorker(worker);
  },
  onKillVibeWorker: async worker => {
    if (!worker?.id || !connected || !interactive) return;
    const res = await window.ompDesktop.killVibeWorker(owner, worker.id).catch(() => null);
    if (res?.status === 'killed') {
      const list = await window.ompDesktop.listVibeWorkers(owner).catch(() => null);
      if (list?.status === 'ready') {
        subagentsView.updateVibeWorkers(list.workers);
        vibeWorkerPanels.updateWorkers(list.workers);
      }
    }
  },
});
const todoCard = window.createTodoCard();
const vibeWorkerPanels = window.createVibeWorkerPanels({
  readWorker: workerId => (connected && interactive && owner !== undefined
    ? window.ompDesktop.readVibeWorker(owner, workerId)
    : Promise.resolve({ status: 'unavailable' })),
  sendWorker: (workerId, message) => (connected && interactive && owner !== undefined
    ? window.ompDesktop.sendVibeWorker(owner, workerId, message)
    : Promise.resolve({ status: 'refused', message: 'Connect to this interactive Vibe chat first.' })),
  killWorker: workerId => (connected && interactive && owner !== undefined
    ? window.ompDesktop.killVibeWorker(owner, workerId)
    : Promise.resolve({ status: 'refused', message: 'Worker is unavailable.' })),
  renderMarkdown: text => window.renderMarkdown(text),
  onWorkerUpdated: worker => {
    if (!worker?.id) return;
    void window.ompDesktop.listVibeWorkers(owner).then(res => {
      if (res?.status === 'ready') subagentsView.updateVibeWorkers(res.workers);
    }).catch(() => {});
  },
});
const workspaceShellPanel = window.createWorkspaceShellPanel(window.ompDesktop, {
  refresh: () => {
    void bindWorkspaceTabs();
    if (aiAssistant?.isActive?.()) void aiAssistant.reacquire?.();
  },
  escape: () => workspacePanels.focusTerminalTab(),
});
const workspaceBrowserPanel = window.createWorkspaceBrowserPanel(window.ompDesktop, {
  onAgentOpen: () => {
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openBrowser();
  },
  onBrowserAvailable: () => {
    workspacePanels.ensureBrowserTab();
  },
  onSkillInstalled: () => {
    if (connected && !turnBusy && !closingWriter) void closeWriter(false);
  },
});
const sideChatPanel = window.createSideChatPanel({
  onAsk: async (req, stillCurrent = () => true) => {
    const scope = draftScope(), id = selected?.id;
    const current = connected ? owner : await openControlWriter(true);
    if (!stillCurrent() || current === undefined || current !== owner || scope !== draftScope() || id !== selected?.id || identityBlocked || selectionProblem) {
      return { status: 'error', message: 'Could not connect to this chat for Side chat.' };
    }
    return window.ompDesktop.btwAsk(current, req);
  },
  onCancel: recordId => (connected && owner !== undefined
    ? window.ompDesktop.btwCancel(owner, recordId)
    : Promise.resolve({ status: 'idle' })),
  onLoadHistory: () => (connected && owner !== undefined
    ? window.ompDesktop.btwHistory(owner)
    : Promise.resolve({ status: 'ready', records: [] })),
  onCompleteFiles: async query => {
    const scope = connected && !identityBlocked ? { owner } : highlightedHandle ? { handle: highlightedHandle } : undefined;
    if (!scope) return [];
    const res = await window.ompDesktop.completeProjectFiles({ ...scope, query: String(query || '') });
    return res?.status === 'ready' && Array.isArray(res.items) ? res.items : [];
  },
  onInjectToMain: text => {
    if (typeof text !== 'string' || !text.trim() || promptText.disabled) return;
    promptText.value = promptText.value.trim() ? `${promptText.value.trimEnd()}\n\n${text.trim()}` : text.trim();
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
    promptText.focus();
  },
  onCopy: text => void window.ompDesktop.copyChatText?.(text),
});
// Selection actions operate only on the currently bound structured transcript.
const selectionActions = window.createChatSelectionActions({
  turns,
  getContext() {
    if (!composerScope() || !draftKey || busy || accepting || identityBlocked || selectionProblem ||
        closingWriter || setupPurpose || dialogWaiting || !document.getElementById('app-boot-splash').hidden ||
        document.querySelector('dialog[open]')) return undefined;
    return JSON.stringify([draftScope(), draftKey, selected?.id, selected?.handle, owner, activeLeafId]);
  },
  canAsk: () => cliSupports('19.4.7') && !compaction && !setupPurpose && sideChatPanel.canStageQuote(),
  addToChat(excerpt) {
    if (promptText.disabled || pendingPlanLabel || composerSkill.name() || /^[\/!$^?]/u.test(promptText.value.trimStart()))
      return { message: 'Finish the current command or unlock the composer before adding a quote.' };
    const result = window.quoteChatSelectionDraft(promptText.value, excerpt, promptText.maxLength);
    if (result.message) return result;
    promptText.value = result.value;
    promptText.setSelectionRange(result.value.length, result.value.length);
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
    promptText.focus();
    return result;
  },
  askInSideChat(excerpt) {
    if (!cliSupports('19.4.7') || compaction || setupPurpose) return { message: 'Side chat is unavailable here.' };
    const result = sideChatPanel.stageQuote(excerpt);
    if (result.message) return result;
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openSideChat();
    return result;
  },
});

let auditServerState = { running: false, url: '', port: null };
const auditPanel = window.createAuditPanel ? window.createAuditPanel({
  panel: document.getElementById('audit-panel'),
  getProfile: () => currentProfile(),
  onSwitchSecurity: () => void switchToProfile('named', 'security', { setupSecurity: true }),
  onOpenProviders: async () => {
    if (busy || setupPurpose) return;
    if (connected) {
      if (hasDraft() && !await confirmDiscard()) return;
      if (!await closeWriter(true)) return;
    }
    void reopenSetup('providers');
  },
  onRunPrompt: text => {
    if (typeof text !== 'string' || !text.trim() || promptText.disabled) return;
    promptText.value = promptText.value.trim() ? `${promptText.value.trimEnd()}\n\n${text.trim()}` : text.trim();
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
    promptText.focus();
  },
  onStartVibeHunt: (prompt, huntStatus) => {
    void startAuditVibeHunt({ kind: 'vibe-hunt', prompt, huntStatus });
  },
  onOpenFile: () => {
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.selectFiles();
  },
  onOpenWarroom: () => void launchAuditWarroom(),
  onStopWarroom: () => void stopAuditWarroom(),
  getWarroomState: () => auditServerState,
}) : { show() {}, hide() {}, refresh() {}, setServerState() {} };
const researchCard = document.getElementById('research-card');
const researchCardStatus = document.getElementById('research-card-status');
const researchCardMeta = document.getElementById('research-card-meta');
const researchCardSummary = document.getElementById('research-card-summary');
const researchCardProgress = document.getElementById('research-card-progress');
const researchCardProgressFill = document.getElementById('research-card-progress-fill');
const researchStopButton = document.getElementById('research-stop');
const researchIterationsChip = document.getElementById('research-iterations-chip');
const researchIterationsChipLabel = document.getElementById('research-iterations-chip-label');
const researchIterationsPopover = document.getElementById('research-iterations-popover');
const researchIterationsSummary = document.getElementById('research-iterations-summary');
const researchMaxIterationsInput = document.getElementById('research-max-iterations');
const researchState = {
  enabled: false,
  objective: '',
  starting: false,
  stopping: false,
  error: '',
  summaryExperiment: null,
  summaryLast: null,
  loaded: false,
};
let researchStateRequest = 0;
let pendingResearchDraft = false;
let researchView;
const researchBusy = () => researchState.starting || researchState.stopping;

function researchControlMessage(message, error = true) {
  turnStatus.className = error ? 'error' : '';
  turnStatus.textContent = message;
}

function renderResearchCard() {
  if (!researchCard) return;
  const active = researchState.enabled || researchState.starting || researchState.stopping;
  researchCard.hidden = !active;
  const experiment = researchState.summaryExperiment;
  const last = researchState.summaryLast;
  const activityButton = document.getElementById('activity-research');
  if (activityButton) activityButton.hidden = !(active || experiment);
  const status = researchState.starting ? 'Starting…'
    : researchState.stopping ? 'Stopping…'
    : researchState.enabled ? 'Active' : 'Inactive';
  researchCard.dataset.status = researchState.starting || researchState.stopping ? 'pending'
    : researchState.enabled ? 'active' : 'inactive';
  researchCardStatus.textContent = status;
  const metadata = researchState.starting ? 'Connecting to OMP…'
    : researchState.stopping ? 'Ending the experiment loop…'
    : experiment ? [
        experiment.branch || 'Experiment branch',
        `Iteration ${last?.id ?? '—'}`,
        last?.best !== undefined && last?.best !== null ? `Best ${last.best}` : null,
    ].filter(Boolean).join(' · ')
    : researchState.enabled ? 'Waiting for the first iteration…' : '';
  researchCardMeta.textContent = metadata;
  const objective = researchState.objective || experiment?.goal || experiment?.name || '';
  researchCardSummary.textContent = objective || 'Autoresearch';
  researchCardSummary.title = objective || 'Autoresearch';
  const busy = researchState.starting || researchState.stopping || (researchState.enabled && turnBusy);
  researchCardProgress.hidden = !busy;
  researchCardProgress.toggleAttribute('data-indeterminate', busy);
  researchCardProgressFill.style.width = busy ? '100%' : '0%';
  researchStopButton.disabled = researchBusy() || !researchState.enabled;
  researchView?.setState?.({ enabled: researchState.enabled, busy: researchBusy(), starting: researchState.starting, stopping: researchState.stopping });
}

function captureResearchDraft({ onChanged } = {}) {
  const text = composerSkill.text(), revision = chatDrafts.revision(), projectProfile = draftScope();
  const key = draftKey;
  const unchanged = () => revision === chatDrafts.revision() && text === composerSkill.text() && projectProfile === draftScope();
  return {
    owner, key, scope: projectProfile, text, unchanged,
    clear() {
      if (!unchanged()) return false;
      if (typeof onChanged === 'function') { onChanged(); return true; }
      if (/^\/autoresearch(?:\s|$)/iu.test(text.trim())) {
        promptText.value = '';
        promptText.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      }
      return false;
    },
  };
}

function prepareResearchComposer(draft) {
  if (!pendingResearchDraft) researchMaxIterationsInput.value = '';
  pendingResearchDraft = true;
  draft?.clear();
  closeModesMenu();
  composerCommands.dismiss();
  controls();
  promptText.focus();
  promptText.setSelectionRange(promptText.value.length, promptText.value.length);
}

function configuredResearchObjective(objective, maxIterations) {
  if (maxIterations === undefined) return objective;
  return `${objective}\n\nAutoresearch setting: call init_experiment with max_iterations=${maxIterations}, and preserve that per-segment cap when starting a new segment.`;
}

function resetResearchState() {
  researchState.enabled = false;
  researchState.objective = '';
  researchState.starting = false;
  researchState.stopping = false;
  researchState.error = '';
  researchState.summaryExperiment = null;
  researchState.summaryLast = null;
  researchState.loaded = false;
  ++researchStateRequest;
  pendingResearchDraft = false;
  researchMaxIterationsInput.value = '';
  closeResearchIterationsPopover();
  renderResearchCard();
}

async function syncResearchState() {
  if (!connected || !interactive || owner === undefined || researchBusy()) return;
  const current = owner;
  const request = ++researchStateRequest;
  try {
    const result = await window.ompDesktop.controlAutoresearch(current, 'state', '');
    if (request !== researchStateRequest || owner !== current || !connected || !interactive) return;
    if (result?.status !== 'ready') return;
    researchState.loaded = true;
    researchState.enabled = Boolean(result.enabled);
    researchState.objective = result.objective || (result.enabled ? researchState.objective : '');
    renderResearchCard();
    researchView?.refresh();
  } catch { /* State is rechecked on the next interactive connection. */ }
}

async function stopResearch(draft) {
  if (researchBusy()) return false;
  if (!connected || !interactive || owner === undefined) {
    researchControlMessage('Open an interactive OMP chat before stopping autoresearch.');
    return false;
  }
  const current = owner;
  researchState.stopping = true;
  researchState.error = '';
  renderResearchCard();
  controls();
  let result;
  try { result = await window.ompDesktop.controlAutoresearch(current, 'stop', ''); }
  catch { result = { status: 'uncertain', message: 'Could not confirm autoresearch stop. Your draft was kept.' }; }
  if (owner !== current) return false;
  researchState.loaded = true;
  if (result?.status === 'ready') {
    if (result.enabled) {
      researchState.enabled = true;
      researchState.objective = result.objective || researchState.objective;
      researchState.error = 'OMP did not confirm autoresearch stop. Your draft was kept.';
      researchControlMessage(researchState.error);
    } else {
      researchState.enabled = false;
      researchState.objective = result.objective || researchState.objective || '';
      researchState.error = '';
      draft?.clear();
      researchControlMessage('Autoresearch stopped.', false);
      researchView?.refresh();
    }
  } else {
    if (typeof result?.enabled === 'boolean') researchState.enabled = result.enabled;
    if (result?.objective) researchState.objective = result.objective;
    researchState.error = result?.message || 'Could not confirm autoresearch stop. Your draft was kept.';
    researchControlMessage(researchState.error);
  }
  researchState.stopping = false;
  renderResearchCard();
  controls();
  return result?.status === 'ready' && !result.enabled;
}

async function performResearchStart(intent, rawObjective) {
  const objective = String(rawObjective || '').trim();
  if (!objective || researchBusy()) return false;
  if (!intent || intent.owner !== owner || intent.draftKey !== draftKey || intent.scope !== draftScope()) return false;
  if (!intent.draft.unchanged()) {
    researchControlMessage('The draft changed, so autoresearch was not started.');
    return false;
  }
  if (!canPrepareMode() || turnBusy || followUps.hasRows() || compaction) {
    researchControlMessage('Wait for the current chat work and queue to settle, then start autoresearch.');
    return false;
  }
  const draft = intent.draft, wasReady = queueReady;
  let optimistic = null, current;
  researchState.starting = true;
  researchState.error = '';
  researchState.objective = objective;
  researchControlMessage('Starting autoresearch…', false);
  renderResearchCard();
  controls();
  try {
    const opened = await openControlWriter(true);
    if (opened === undefined) throw new Error('Could not connect to OMP to start autoresearch. Your draft was kept.');
    if (!await ensureInteractive('tools'))
      throw Object.assign(new Error(turnStatus.textContent || 'Could not open interactive OMP for autoresearch.'), { preserved: true });
    if (!connected || !interactive || owner === undefined)
      throw new Error('OMP disconnected before autoresearch started. Your draft was kept.');
    if (!draft.unchanged()) {
      researchControlMessage('The draft changed, so autoresearch was not started.');
      return false;
    }
    current = owner;
    optimistic = addTurnMessage('You', objective).parentElement;
    attachMessageFooter(optimistic, objective, Date.now());
    pendingOptimisticUser = optimistic;
    beginSettlementEpoch();
    turnBusy = true;
    queueReady = false;
    turnMessages.clear();
    turnStatus.className = '';
    turnStatus.textContent = 'Starting autoresearch…';
    activity.start(optimistic);
    activity.phase('working');
    controls();
    let result;
    try { result = await window.ompDesktop.controlAutoresearch(current, 'start', objective); }
    catch { result = { status: 'uncertain', message: 'Could not confirm autoresearch start. Check the chat before retrying.' }; }
    const ownActivity = () => Boolean(activity.current && !activity.current.finished &&
      activity.current.root.previousElementSibling === optimistic &&
      !activity.current.body.childElementCount && !activity.current.lastAssistant);
    if (owner !== current) {
      const discardActivity = ownActivity();
      if (pendingOptimisticUser === optimistic) pendingOptimisticUser = null;
      optimistic?.remove();
      if (discardActivity) activity.discard();
      return false;
    }
    researchState.loaded = true;
    if (result?.status === 'ready' && result.enabled) {
      researchState.enabled = true;
      researchState.objective = result.objective || objective;
      researchState.error = '';
      if (pendingOptimisticUser === optimistic) pendingOptimisticUser = null;
      draft.clear();
      researchControlMessage('Autoresearch started — OMP is running the experiment loop.', false);
      researchState.starting = false;
      renderResearchCard();
      researchView?.refresh();
    } else {
      const discardActivity = ownActivity();
      if (pendingOptimisticUser === optimistic) pendingOptimisticUser = null;
      optimistic?.remove();
      if (discardActivity) activity.discard();
      turnBusy = false;
      queueReady = wasReady;
      if (typeof result?.enabled === 'boolean') researchState.enabled = result.enabled;
      if (result?.objective) researchState.objective = result.objective;
      const message = result?.message || 'OMP did not confirm autoresearch start. Your draft was kept.';
      researchState.error = message;
      researchControlMessage(message);
      researchState.starting = false;
      renderResearchCard();
    }
    return result?.status === 'ready' && Boolean(result.enabled);
  } catch (error) {
    if (current === undefined || owner === current) {
      researchState.error = error?.message || 'Could not start autoresearch. Your draft was kept.';
      if (error?.preserved) {
        turnStatus.className = 'error';
        turnStatus.textContent = researchState.error;
      } else researchControlMessage(researchState.error);
    }
    return false;
  } finally {
    if (current === undefined || owner === current) {
      researchState.starting = false;
      renderResearchCard();
      controls();
    }
  }
}

async function researchControl(action, suppliedObjective, options = {}) {
  if (action === 'stop') {
    if (researchBusy()) return false;
    return stopResearch(captureResearchDraft(options));
  }
  if (action !== 'start' || researchBusy()) return false;
  const draft = captureResearchDraft(options);
  const objective = typeof suppliedObjective === 'string' ? suppliedObjective.trim() : '';
  if (!objective) {
    prepareResearchComposer(draft);
    return false;
  }
  return performResearchStart({ owner, draftKey, scope: draftScope(), draft }, objective);
}

const researchViewAssigned = window.createAutoresearchView({ read: window.ompDesktop.readAutoresearch,
  control: researchControl,
  onSummary: (experiment, last) => {
    researchState.summaryExperiment = experiment || null;
    researchState.summaryLast = last || null;
    renderResearchCard();
  }, openFile: relative => { workspacePanels.selectFiles(); void filesView.openFile(relative); } });
researchView = researchViewAssigned;
const llamaPanel = window.createLlamaPanel({
  api: window.ompDesktop,
  onOpen: () => workspacePanels.openLlama(),
});
function bindSubagentScope(scope, available) {
  // A first native task may already have pushed its roster while its journal is unmaterialized.
  // Correlate those push-only rows to this exact writer/document WITHOUT granting panel capability.
  const hasLease = Boolean(available && scope?.handle && Number.isSafeInteger(scope?.owner));
  const sameLiveSession = !scope?.handle && connected && Number.isSafeInteger(owner) && !identityBlocked &&
    scope?.sessionId && scope.sessionId === document.getElementById('connection-session').textContent;
  subagentsView.setScope(sameLiveSession ? { ...scope, owner } : scope, hasLease);
}
const workspacePanels = window.createWorkspacePanels({
  autoresearch: researchView,
  llama: llamaPanel,
  git: gitView, files: filesView, changes: reportedChanges, subagents: {
    show: () => subagentsView.show(),
    setScope: bindSubagentScope,
  },
  terminal: workspaceShellPanel,
  browser: workspaceBrowserPanel,
  sideChat: sideChatPanel,
  audit: auditPanel,
  createDetail: (key, panel) => subagentsView.createDetail(key, panel),
  createVibeWorker: (key, panel) => vibeWorkerPanels.createPanel(key, panel),
  save: (lease, tabs, active) => void window.ompDesktop.saveWorkspaceTabs(lease, tabs, active).catch(() => {}),
});
window.ompDesktop.onTurn(update => {
  if (update.generation === owner) researchView.accept(update);
});
for (const id of ['research-open', 'activity-research']) document.getElementById(id).onclick = () => {
  if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
  workspacePanels.openTab('autoresearch');
};
document.getElementById('research-stop').onclick = () => void researchControl('stop');
let workspaceScope, workspaceBinding = 0;
const workspaceToggle = document.getElementById('toggle-workspace');
let workspaceOpen = workspaceToggle.getAttribute('aria-expanded') === 'true';
subagentsView.setWorkspaceOpen(workspaceOpen);
function updateActivityVisibility() {
  const next = workspaceToggle.getAttribute('aria-expanded') === 'true';
  if (next !== workspaceOpen) {
    workspaceOpen = next;
    subagentsView.setWorkspaceOpen(next);
    refreshActivityGit();
  }
  document.getElementById('activity-float').hidden = workspaceOpen || (!connected && !selected?.handle);
}
new MutationObserver(updateActivityVisibility).observe(workspaceToggle, { attributes: true, attributeFilter: ['aria-expanded'] });
async function openNewChatInFolder(folderPath) {
  if (!canNavigate() || !folderPath) return;
  busy = true;
  controls();
  let choice;
  try { choice = await window.ompDesktop.resolveProjectFolder(folderPath); }
  catch { choice = { status: 'unavailable', message: 'Could not open a new chat in that folder.' }; }
  finally { busy = false; controls(); }
  if (choice?.status === 'selected') await navigate(undefined, undefined, undefined, choice);
  else if (choice?.message) {
    connectionStatus.className = 'error';
    connectionStatus.textContent = choice.message;
  }
}

const sessionNavigator = window.createSessionNavigator({
  icon: explorerIcon, text: explorerText,
  onRefresh: () => loadSessions(), onMore: () => loadSessions(nextCursor),
  onNavigate: row => {
    if (row) return navigate(row);
    if (selected?.cwd && selected.cwd !== project) return void openNewChatInFolder(selected.cwd);
    return navigate();
  },
  onNewChatInFolder: cwd => void openNewChatInFolder(cwd),
  onManage: manageSessions,
  onRestore: () => libraryMutation(window.ompDesktop.restoreSessionArchive),
  onPin: row => libraryMutation(() => window.ompDesktop.setSessionPinned({ handle: row.handle, pinned: !row.pinned }), row.handle),
  onContextMenu: async (event, scope, row, meta = {}) => {
    event.preventDefault();
    event.stopPropagation();
    const res = await window.ompDesktop.showContextMenu?.({
      kind: scope,
      pinned: Boolean(row?.pinned),
      canPin: Boolean(meta.canPin),
      canManage: meta.canManage !== false,
    });
    const action = res?.action;
    if (!action) return;
    if (action === 'new-chat' && row?.cwd) void openNewChatInFolder(row.cwd);
    else if (action === 'pin') void libraryMutation(() => window.ompDesktop.setSessionPinned({ handle: row.handle, pinned: !row.pinned }), row.handle);
    else if (['rename', 'archive', 'delete'].includes(action)) void manageSessions(action, scope, row);
  },
  onRevealAssistant: row => {
    if (!row?.revealId || !Number.isSafeInteger(row.revealRevision)) return;
    void window.ompDesktop.assistantReveal?.({ id: row.revealId, revision: row.revealRevision, surface: 'chat' });
  },
  onMaterializeRefresh: () => queueMicrotask(() => {
    if (cliReady && project && !catalogBusy && !busy) void loadSessions(undefined, { background: true });
  }),
});
let latestBusyIds = new Set();
function flushChatMetadataRefresh() {
  if (!chatMetadataRefreshPending || chatMetadataRefreshQueued || !cliReady || !project || catalogBusy || busy) return;
  chatMetadataRefreshQueued = true;
  queueMicrotask(() => {
    chatMetadataRefreshQueued = false;
    if (!chatMetadataRefreshPending || !cliReady || !project || catalogBusy || busy) return;
    chatMetadataRefreshPending = false;
    void loadSessions(undefined, { background: true });
  });
}
window.ompDesktop.onChatMetadataChanged?.(() => {
  chatMetadataRefreshPending = true;
  flushChatMetadataRefresh();
});
window.ompDesktop.onChatActivityState?.(state => {
  latestBusyIds = new Set(Array.isArray(state?.busyIds) ? state.busyIds : []);
  sessionNavigator.setActivityState(state);
});
window.ompDesktop.onRetainedWorkspaces(state => {
  returnToOtherChat.hidden = state?.available !== true;
  if (cliReady && project && !catalogBusy && !busy) {
    void loadSessions(undefined, { background: true });
  }
});
returnToOtherChat.addEventListener('click', async () => {
  returnToOtherChat.disabled = true;
  try {
    const result = await window.ompDesktop.returnWorkspace();
    if (result.status !== 'activated') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = result.message || 'The other chat window is no longer available.';
    }
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not return to the other chat.';
  } finally { returnToOtherChat.disabled = false; }
});
const planReviewPending = () => !document.getElementById('plan-review-card').hidden;
function canOpenCodeReview() {
  return Boolean(cliReady && cliSupports('19.4.7') && project && chatMode.value === 'tools' &&
    !cannotSwitch() && !catalogBusy && !backgroundSubagentsBusy && !planReviewPending() && !selectionProblem);
}
async function prepareCodeReview(kind, scope) {
  const refused = { status: 'refused', message: 'The workspace or active chat changed. Check the workspace and try again.' };
  if (!canOpenCodeReview() || project !== scope) return refused;
  const previous = draftKey;
  // Use the existing new-chat navigation/parking path rather than opening
  // a review against a stale saved chat or copying its journal.
  await navigate(undefined, undefined, undefined, undefined, true);
  if (!connected || project !== scope || writerProject !== scope || selected?.cwd !== scope ||
      draftKey === previous || identityBlocked || selectionProblem) return refused;
  busy = true;
  controls();
  try {
    if (!await ensureInteractive('tools') || identityBlocked || selectionProblem ||
        project !== scope || writerProject !== scope) return refused;
    const current = owner;
    const result = await window.ompDesktop.listCodeReviewTargets(current, kind);
    if (owner !== current || project !== scope || writerProject !== scope) return refused;
    return result?.status === 'ready' ? { ...result, owner: current, scope } : result;
  } finally { busy = false; controls(); }
}
async function runCodeReview(prepared, kind, target) {
  if (!connected || !interactive || prepared.owner !== owner || project !== prepared.scope ||
      writerProject !== prepared.scope || !canOpenCodeReview())
    return { status: 'refused', message: 'The review chat changed. Close this dialog and prepare a new review.' };
  const text = kind === 'uncommitted' ? 'Code review · Uncommitted changes' :
    'Code review · ' + (kind === 'base' ? 'Base branch: ' : 'Commit: ') + target;
  // Reuse ordinary turn admission and rendering without submitting the draft,
  // synthesizing a provider prompt, or inventing a separate review history.
  return submitSnapshot(prepared.owner, { text, images: [] }, { review: { kind, target } });
}
window.createCodeReview?.({ canOpen: canOpenCodeReview, scope: () => project,
  prepare: prepareCodeReview, run: runCodeReview });

const canNavigate = () => {
  const retainedWork = connected && (turnBusy || dialogWaiting || backgroundSubagentsBusy || planReviewPending()) &&
    !busy && !accepting && !admitting && !aborting && !changingOptions && !researchBusy() &&
    !followUps.editing() && !identityBlocked;
  return (!cannotSwitch() || retainedWork) && cliReady && !catalogBusy && project;
};
const searchView = window.createSessionSearch({ search: window.ompDesktop.searchSessions, canOpen: canNavigate, onOpen: navigate });
const sessionInfo = window.createSessionInfo({
  read: window.ompDesktop.getChatSessionInfo, copyJournal: window.ompDesktop.copyChatJournalPath,
  onContextUsage: percent => composerCommands.setUsage(percent),
});
const modelOptions = window.createModelOptions({
  onChanging: changing => { changingOptions = changing; controls(); },
  onBeforeSelect: choice => llamaPanel.ensureModelSelected(choice),
  onSelection: model => {
    writerModel = model;
    document.getElementById('connection-model').textContent = model;
    showSummary();
    sessionInfo.refresh(true);
  },
});
window.ompDesktop.onProvidersModelsRefreshed?.(() => { void modelOptions.refresh(); });
const imageComposer = window.createImageComposer({
  onChange: controls,
  enabled: () => !promptText.disabled,
  onCopyImage: img => copyDomImageToClipboard(img),
  onCopyText: text => void window.ompDesktop.copyChatText?.(text),
});

function parsePromptFromToolText(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const patterns = [
    /(?:^|\s)--prompt(?:=|\s+)(?:"([^"\n]{4,800})"|'([^'\n]{4,800})')/i,
    /(?:"prompt"|'prompt'|\bprompt)\s*[:=]\s*(?:"([^"\n]{4,800})"|'([^'\n]{4,800})')/i,
    /\bprompt\s*[:=]\s*([^\n]{4,600})/i,
  ];
  for (const re of patterns) {
    const match = text.match(re);
    const found = (match?.[1] || match?.[2] || '').trim();
    if (found) return found;
  }
  return '';
}

function extractImageGenerationPrompt(relative, anchorEl, cardMap = toolCards) {
  const shortName = typeof relative === 'string' && relative ? (relative.split('/').pop() || relative) : '';
  const cards = [...cardMap.values()].reverse();
  if (shortName) {
    for (const card of cards) {
      const u = card.update || {};
      const blob = [u.primaryTarget, u.progress, u.resultText, card.item?.textContent].filter(Boolean).join('\n');
      if (!blob.includes(shortName) && !blob.includes(relative)) continue;
      if (u.name === 'generate_image' && u.primaryTarget) return u.primaryTarget.trim();
      const parsed = parsePromptFromToolText(blob);
      if (parsed) return parsed;
    }
  }
  for (const card of cards) {
    const u = card.update || {};
    if (u.name === 'generate_image') {
      const candidate = u.primaryTarget?.trim() || parsePromptFromToolText(u.resultText || '');
      if (candidate) return candidate;
    }
  }
  if (anchorEl instanceof Element) {
    let row = anchorEl.closest('li');
    while (row && row.parentElement === turns) {
      const prev = row.previousElementSibling;
      if (!prev) break;
      if (prev.dataset?.role === 'user') {
        const userText = prev.querySelector('.message-body')?.textContent?.trim();
        if (userText) return userText.slice(0, 600);
        break;
      }
      row = prev;
    }
  }
  return '';
}

function collectGeneratedGallery(clickedEl) {
  const nodes = [...turns.querySelectorAll('img[data-generated-image="true"], .project-image-view img')];
  const gallery = nodes.map((img, idx) => ({
    uri: img.src,
    name: img.alt || `Generated image ${idx + 1}`,
    width: img.naturalWidth || undefined,
    height: img.naturalHeight || undefined,
    prompt: img.dataset.generationPrompt || '',
  }));
  const index = Math.max(0, nodes.indexOf(clickedEl));
  return { gallery, index };
}

function openActivityImage(image, index, meta = {}) {
  const prompt = meta.element?.dataset?.generationPrompt ||
    (meta.generated ? extractImageGenerationPrompt('', meta.element) : '');
  if (prompt && meta.element) meta.element.dataset.generationPrompt = prompt;
  const item = {
    uri: `data:${image.mimeType};base64,${image.data}`,
    name: meta.generated ? `Generated image ${index + 1}` : `Seen image ${index + 1}`,
    width: image.width, height: image.height, prompt,
  };
  if (meta.generated && meta.element) {
    const { gallery, index: gIdx } = collectGeneratedGallery(meta.element);
    if (gallery.length > 1) { imageComposer.showImage(item, { gallery, index: gIdx }); return; }
  }
  imageComposer.showImage(item);
}
const activity = window.createConversationActivity({ turns, onImage: openActivityImage });
const chatFind = window.createChatFind({
  turns,
  bar: document.getElementById('chat-find-bar'),
  input: document.getElementById('chat-find-input'),
  count: document.getElementById('chat-find-count'),
  prev: document.getElementById('chat-find-prev'),
  next: document.getElementById('chat-find-next'),
  close: document.getElementById('chat-find-close'),
});
document.getElementById('chat-find-trigger').addEventListener('click', () => {
  if (!turnPreview.hidden) chatFind.show();
});
const composerSkill = window.createComposerSkill({
  editor: promptText, button: document.getElementById('prompt-skill'),
});
const chatDrafts = window.createChatDrafts({
  editor: promptText, skill: composerSkill, attachments: imageComposer, onOpen: key => navigate(undefined, undefined, key),
  hasPendingQueue: key => followUps.hasRows(key),
  onDiscard: key => promptRecall.forget(key),
});
const planCard = window.createPlanReviewCard({
  root: document.getElementById('plan-review-card'),
  onAnswer: async answer => {
    let liveReviewId = answer.reviewId;
    if (!connected || !interactive) {
      busy = true;
      controls();
      try {
        if (!connected && await openControlWriter() === undefined) {
          return { status: 'refused', message: 'Could not reconnect to OMP to apply your plan choice.' };
        }
        let restoredReview = null;
        if (!interactive && !await ensureInteractive('plan', {
          preservePlanCard: true,
          onPendingReview: review => { restoredReview = review; },
        })) {
          return { status: 'refused', message: 'Could not reconnect to OMP to apply your plan choice.' };
        }
        if (restoredReview?.reviewId) liveReviewId = restoredReview.reviewId;
      } catch {
        return { status: 'refused', message: 'Could not reconnect to OMP to apply your plan choice.' };
      } finally {
        busy = false;
        controls();
      }
    }
    const result = await window.ompDesktop.answerPlan({ owner, ...answer, reviewId: liveReviewId });
    if (result?.status === 'resolved' && answer.choice !== 'save')
      publishActivitySummary({ plan: { title: activitySummary.plan?.title,
        status: answer.choice === 'refine' ? 'Revising' : 'Resolved' } });
    return result;
  },
});
const goalCard = window.createGoalCard({
  root: document.getElementById('goal-card'),
  onEdit: goal => {
    if (!canChangeMode()) return;
    openGoalDialog({ editing: true, goal });
  },
  onTogglePause: goal => {
    if (!canChangeMode()) return;
    const action = goal.status === 'paused' ? 'resume' : 'pause';
    void changeInteractiveMode('goal', undefined, undefined, { goalAction: action });
  },
  onDrop: () => {
    if (!canChangeMode()) return;
    void changeInteractiveMode('goal', undefined, undefined, { goalAction: 'drop' });
  },
});
const settingsView = document.getElementById('settings-view');
const workspaceLayout = document.querySelector('.workspace-layout');
const workspaceCliSettings = document.getElementById('workspace-cli-settings');
const archivedChatsSettings = document.getElementById('archived-chats-settings');
let fullSettingsPage, modelsSettingsPage, settingsReturnFocus;

// The host owns the sanitized roster and deduplicates the startup read with Settings.
// Do not turn session-catalog refreshes into a discovery loop, even on failure.
let lastPrimedProviderScope;
function primeProvidersForSelection(selectionKey) {
  if (!cliReady || !project || setupPurpose || !cliSupports('19.4.7') ||
      selectionKey !== subscriptionUsage.selectionKey() || selectionKey === lastPrimedProviderScope ||
      typeof window.ompDesktop.providersList !== 'function') return;
  lastPrimedProviderScope = selectionKey;
  void window.ompDesktop.providersList({ profile: currentProfile() }).catch(() => {
    // Opening Settings or clicking Refresh can retry; never block the workspace.
  });
}

function makeSettingsApi() {
  return {
    listSettings: request => window.ompDesktop.listSettings({ ...request, profile: currentProfile() }),
    applySetting: request => window.ompDesktop.applySetting({ ...request, profile: currentProfile() }),
    providersList: request => window.ompDesktop.providersList({ ...request, profile: currentProfile() }),
    providersLoginStart: request => window.ompDesktop.providersLoginStart({ ...request, profile: currentProfile() }),
    providersLoginAnswer: request => window.ompDesktop.providersLoginAnswer({ ...request, profile: currentProfile() }),
    providersLoginCancel: request => window.ompDesktop.providersLoginCancel({ ...request, profile: currentProfile() }),
    providersLogout: request => window.ompDesktop.providersLogout({ ...request, profile: currentProfile() }),
    providersOpenLink: request => window.ompDesktop.providersOpenLink({ ...request, profile: currentProfile() }),
    providersOpenLoginUrl: request => window.ompDesktop.providersOpenLoginUrl({ ...request, profile: currentProfile() }),
    onProvidersEvent: callback => window.ompDesktop.onProvidersEvent(callback),
    onProvidersModelsRefreshed: callback => window.ompDesktop.onProvidersModelsRefreshed(callback),
    onProvidersChanged: () => { void modelOptions.refresh(); },
    openSecretEditor: request => window.ompDesktop.openSecretEditor({
      scope: request.scope, token: request.token, profile: currentProfile(),
    }),
    knownRoles: request => window.ompDesktop.getKnownRoleIds({ ...request, profile: currentProfile() }),
    roleChoices: request => window.ompDesktop.roleChoices({ ...request, profile: currentProfile() }),
    setRole: request => window.ompDesktop.setRole({ ...request, profile: currentProfile() }),
    readLivePreferences: () => window.ompDesktop.readLivePreferences(),
    setLivePreference: (name, value) => window.ompDesktop.setLivePreference(name, value),
    browserSkillStatus: () => window.ompDesktop.browserSkillStatus(),
    setBrowserSkillEnabled: enabled => window.ompDesktop.setBrowserSkillEnabled(enabled),
    codexDictationStatus: () => typeof window.ompDesktop.codexDictationStatus === 'function'
      ? window.ompDesktop.codexDictationStatus() : Promise.resolve(null),
    ...(typeof window.ompDesktop.codexDotStatus === 'function' ? {
      codexDotStatus: () => window.ompDesktop.codexDotStatus(),
      codexDotSetEnabled: enabled => window.ompDesktop.codexDotSetEnabled(enabled),
      codexDotSetPersist: persist => window.ompDesktop.codexDotSetPersist(persist),
      codexDotClearSession: () => window.ompDesktop.codexDotClearSession(),
      codexDotRemoteStatus: includeDot => window.ompDesktop.codexDotRemoteStatus(includeDot),
      refreshAssistantSettings: () => Promise.all([
        codexDot?.refreshSettings?.(),
        aiAssistant?.refreshSnapshot?.(),
      ]),
      onAssistantSettingsVisibility: visible => codexDot?.setSettingsVisible?.(visible),
      onCodexDotSettingsChange: state => aiAssistant?.applyProviderState('dot', state),
    } : {}),
    ...(/linux/i.test(navigator.platform || '') && typeof window.ompDesktop.computerUseStatus === 'function' ? {
      computerUseStatus: () => window.ompDesktop.computerUseStatus(),
      checkComputerUse: () => window.ompDesktop.checkComputerUse(),
      setComputerUseEnabled: enabled => window.ompDesktop.setComputerUseEnabled(enabled),
      setComputerUsePermission: permission => window.ompDesktop.setComputerUsePermission(permission),
      stopComputerUse: generation => window.ompDesktop.stopComputerUse(generation),
    } : {}),
    getBrowserPrefs: () => window.ompDesktop.getBrowserPrefs(),
    updateBrowserPrefs: patch => window.ompDesktop.updateBrowserPrefs(patch),
    clearBrowserData: kind => window.ompDesktop.clearBrowserData(kind),
    listSkills: () => window.ompDesktop.listComposerSkills(composerScope() || {}),
    listMcp: () => connected ? window.ompDesktop.listComposerMcp(owner) : Promise.resolve({ status: 'unavailable', message: 'Connect to a chat to inspect live MCP server connections.' }),
  };
}

const browserExpandBtn = document.getElementById('workspace-browser-expand');
const browserExpandIcon = document.getElementById('workspace-browser-expand-icon');
const browserFullscreenDock = document.getElementById('browser-fullscreen-dock');
const browserComposerSlot = document.getElementById('browser-composer-slot');
const browserReplyPopup = document.getElementById('browser-reply-popup');
const browserReplyStatus = document.getElementById('browser-reply-popup-status');
const browserReplyBody = document.getElementById('browser-reply-popup-body');
const browserReplyReopen = document.getElementById('browser-reply-reopen');
const composerEl = document.querySelector('.composer');
const browserPanelEl = document.getElementById('browser-panel');
let browserFullscreen = false;
let browserReplyDismissed = false;
let browserReplyHasContent = false;
let browserReplyPending = null;
const streamingTextNodes = new WeakMap();

function cancelBrowserReply() {
  if (!browserReplyPending) return;
  cancelAnimationFrame(browserReplyPending.frame);
  browserReplyPending = null;
}

function flushBrowserReply() {
  const pending = browserReplyPending;
  if (!pending) return;
  browserReplyPending = null;
  cancelAnimationFrame(pending.frame);
  if (!browserFullscreen || pending.owner !== owner || pending.epoch !== settlementEpoch) return;
  if (!pending.content?.isConnected || !turns.contains(pending.content)) return;
  syncBrowserReplyPopup({ text: pending.content.textContent, working: true });
}

function scheduleBrowserReply(content) {
  if (!browserFullscreen || !content) return;
  if (browserReplyPending) {
    browserReplyPending.content = content;
    browserReplyPending.owner = owner;
    browserReplyPending.epoch = settlementEpoch;
    return;
  }
  const entry = { content, owner, epoch: settlementEpoch, frame: 0 };
  entry.frame = requestAnimationFrame(() => {
    if (browserReplyPending !== entry) return;
    browserReplyPending = null;
    if (!browserFullscreen || entry.owner !== owner || entry.epoch !== settlementEpoch) return;
    if (!entry.content?.isConnected || !turns.contains(entry.content)) return;
    syncBrowserReplyPopup({ text: entry.content.textContent, working: true });
  });
  browserReplyPending = entry;
}

function appendStreamingText(content, chunk) {
  let node = streamingTextNodes.get(content);
  if (node && node.parentNode === content && node.length < 4096) {
    node.appendData(chunk);
    return;
  }
  node = document.createTextNode(chunk);
  content.append(node);
  streamingTextNodes.set(content, node);
}

function syncBrowserReplyPopup({ text, working, forceShow = false } = {}) {
  if (!browserFullscreen) return;
  if (typeof text === 'string' && text.trim()) {
    browserReplyHasContent = true;
    window.renderMessageText(browserReplyBody, text);
    browserReplyBody.scrollTop = browserReplyBody.scrollHeight;
  }
  if (working) {
    browserReplyStatus.textContent = 'Working…';
    if (forceShow) browserReplyDismissed = false;
  } else if (browserReplyHasContent) {
    browserReplyStatus.textContent = 'Latest reply';
  }
  const shouldShow = (working || browserReplyHasContent) && !browserReplyDismissed;
  browserReplyPopup.hidden = !shouldShow;
  browserReplyReopen.hidden = shouldShow || !browserReplyHasContent;
}

function setBrowserFullscreen(next) {
  const want = Boolean(next) && !browserPanelEl.hidden;
  if (want === browserFullscreen) return;
  cancelBrowserReply();
  browserFullscreen = want;
  document.body.classList.toggle('browser-fullscreen', want);
  browserExpandBtn.setAttribute('aria-pressed', String(want));
  browserExpandBtn.title = want ? 'Exit full screen browser' : 'Expand browser full screen';
  browserExpandBtn.setAttribute('aria-label', browserExpandBtn.title);
  browserExpandIcon.setAttribute('href', want ? '#i-collapse' : '#i-expand');
  browserFullscreenDock.hidden = !want;
  if (want) {
    browserComposerSlot.append(composerEl);
    browserReplyDismissed = false;
    browserReplyHasContent = false;
    browserReplyPopup.hidden = true;
    browserReplyReopen.hidden = true;
    if (turnBusy) syncBrowserReplyPopup({ working: true, forceShow: true });
  } else {
    turnPreview.append(composerEl);
    browserReplyPopup.hidden = true;
    browserReplyReopen.hidden = true;
  }
}

browserExpandBtn?.addEventListener('click', () => setBrowserFullscreen(!browserFullscreen));
document.getElementById('browser-reply-popup-close')?.addEventListener('click', () => {
  browserReplyDismissed = true;
  browserReplyPopup.hidden = true;
  browserReplyReopen.hidden = !browserReplyHasContent;
});
document.getElementById('browser-reply-popup-chat')?.addEventListener('click', () => setBrowserFullscreen(false));
browserReplyReopen?.addEventListener('click', () => {
  browserReplyDismissed = false;
  syncBrowserReplyPopup({ working: turnBusy });
});
if (browserPanelEl) {
  new MutationObserver(() => {
    if (browserPanelEl.hidden && browserFullscreen) setBrowserFullscreen(false);
  }).observe(browserPanelEl, { attributes: true, attributeFilter: ['hidden'] });
}

function closeFullSettings() {
  if (settingsView.hidden) return;
  codexDot?.setSettingsVisible?.(false);
  settingsView.hidden = true;
  refreshContextChip();
  workspaceLayout.hidden = false;
  aiAssistant?.resumeSurface();
  settingsReturnFocus?.focus();
  settingsReturnFocus = undefined;
}

async function openSettings(section, trigger) {
  if (setupPurpose) return;
  pluginsExplorer?.close();
  if (browserFullscreen) setBrowserFullscreen(false);
  document.getElementById('profile-popover')?.hidePopover?.();
  document.getElementById('model-options').hidePopover?.();
  const closeView = document.getElementById('close-interactive-view');
  if (interactive && !closeView.hidden) {
    await window.ompDesktop.hideInteractive(owner);
    closeView.hidden = true;
  }
  const settingsScopeKey = JSON.stringify([project, currentProfile(), connected, owner, selected?.id]);
  if (section === 'models') {
    if (!cliReady || !project) return;
    aiAssistant?.pauseSurface();
    settingsDialog.showModal();
    if (!modelsSettingsPage) modelsSettingsPage = window.createSettingsPage({
      api: makeSettingsApi(),
      container: document.getElementById('omp-settings-page'),
      mode: 'models',
      initialSection: 'models',
      initialScopeKey: settingsScopeKey,
      settingsManifest: await settingsManifest,
      onClose: () => settingsDialog.close(),
    });
    else void modelsSettingsPage.openSection('models', settingsScopeKey);
    modelsSettingsPage.focus();
    settingsDialog.addEventListener('close', () => {
      if (settingsView.hidden) aiAssistant?.resumeSurface();
      trigger?.focus();
    }, { once: true });
    return;
  }
  settingsReturnFocus = trigger || document.activeElement;
  aiAssistant?.pauseSurface();
  workspaceLayout.hidden = true;
  settingsView.hidden = false;
  if (!fullSettingsPage) fullSettingsPage = window.createSettingsPage({
    api: makeSettingsApi(),
    container: document.getElementById('omp-settings-full-page'),
    mode: 'full',
    initialSection: section || 'general',
    initialScopeKey: settingsScopeKey,
    settingsManifest: await settingsManifest,
    workspacePanel: workspaceCliSettings,
    archivePanel: archivedChatsSettings,
    assistantControls: document.getElementById('assistant-settings-controls'),
    onSelectSection: active => { if (active === 'archived') void refreshArchivedChats(); },
    onClose: closeFullSettings,
  });
  else void fullSettingsPage.openSection(section, settingsScopeKey);
  fullSettingsPage.focus();
}

document.getElementById('model-settings-gear').addEventListener('click', event => openSettings('models', event.currentTarget));

// Profile footer & popover
const profilePopover = document.getElementById('profile-popover');
let aiAssistant = null;
const codexDot = typeof window.createCodexDotController === 'function'
  ? window.createCodexDotController({
    api: window.ompDesktop,
    view: document.getElementById('codex-dot-view'),
    headerTitle: document.getElementById('codex-dot-title'),
    chatToggle: document.getElementById('codex-dot-chat-toggle'),
    chatError: document.getElementById('codex-dot-chat-error'),
    landingView: document.getElementById('codex-dot-landing'),
    connectionSettingsBtn: document.getElementById('codex-dot-connection-settings'),
    stage: document.getElementById('codex-dot-stage'),
    stageMessage: document.getElementById('codex-dot-stage-message'),
    backBtn: document.getElementById('codex-dot-back'),
    reloadBtn: document.getElementById('codex-dot-reload'),
    homeBtn: document.getElementById('codex-dot-home'),
    externalBtn: document.getElementById('codex-dot-external'),
    settingsBtn: document.getElementById('assistant-settings'),
    returnBtn: document.getElementById('codex-dot-return'),
    micIndicator: document.getElementById('codex-dot-mic-indicator'),
    pcToggleBtn: document.getElementById('codex-dot-pc-toggle'),
    pcStatusLabel: document.getElementById('codex-dot-pc-label'),
    pcDrawerBadge: document.getElementById('codex-dot-pc-drawer-badge'),
    pcAuthState: document.getElementById('codex-dot-pc-auth'),
    pcCliState: document.getElementById('codex-dot-pc-cli'),
    pcDaemonState: document.getElementById('codex-dot-pc-daemon'),
    pcMessage: document.getElementById('codex-dot-pc-message'),
    pcRefreshBtn: document.getElementById('codex-dot-pc-refresh'),
    pcStartBtn: document.getElementById('codex-dot-pc-start'),
    pcStartupBtn: document.getElementById('codex-dot-pc-startup'),
    pcStartupStatus: document.getElementById('codex-dot-pc-startup-status'),
    pcStopBtn: document.getElementById('codex-dot-pc-stop'),
    pcDetachBtn: document.getElementById('codex-dot-pc-detach'),
    computerTargetSelect: document.getElementById('codex-dot-computer-target'),
    computerModeSelect: document.getElementById('codex-dot-computer-mode'),
    computerStatus: document.getElementById('codex-dot-computer-status'),
    computerApplyBtn: document.getElementById('codex-dot-computer-apply'),
    computerRevokeBtn: document.getElementById('codex-dot-computer-revoke'),
    computerPreviewBtn: document.getElementById('codex-dot-computer-preview'),
    computerPreviewDialog: document.getElementById('codex-dot-computer-preview-dialog'),
    computerPreviewImage: document.getElementById('codex-dot-computer-preview-image'),
    computerPreviewStatus: document.getElementById('codex-dot-computer-preview-status'),
    computerPreviewCloseBtn: document.getElementById('codex-dot-computer-preview-close'),
    onProviderState: state => aiAssistant?.handleProviderState('dot', state),
    onReturn: () => { void aiAssistant?.deactivate({ notify: true }); },
    onOpenSettings: (section, trigger) => {
      void openSettings(section, trigger);
    },
  })
  : null;
aiAssistant = typeof window.createAssistantController === 'function'
  ? window.createAssistantController({
    api: window.ompDesktop,
    navButton: document.getElementById('assistant-nav'),
    navBadge: document.getElementById('assistant-nav-badge'),
    navMicBadge: document.getElementById('assistant-nav-mic'),
    view: document.getElementById('assistant-view'),
    rail: document.getElementById('assistant-rail'),
    railToggle: document.getElementById('assistant-rail-toggle'),
    railCloseBtn: document.getElementById('assistant-rail-close'),
    railCountEl: document.getElementById('assistant-rail-count'),
    railSearchInput: document.getElementById('assistant-rail-search'),
    railSearchStatusEl: document.getElementById('assistant-rail-search-status'),
    railStatusWrapEl: document.getElementById('assistant-rail-status-wrap'),
    railStatusEl: document.getElementById('assistant-rail-status'),
    railRetryBtn: document.getElementById('assistant-rail-retry'),
    railOffCalloutEl: document.getElementById('assistant-rail-off-callout'),
    railOffTextEl: document.getElementById('assistant-rail-off-text'),
    railSettingsBtn: document.getElementById('assistant-rail-settings-btn'),
    accessCardEl: document.getElementById('assistant-access-card'),
    profileEl: document.getElementById('assistant-profile'),
    accessStatusEl: document.getElementById('assistant-access-status'),
    discoveredStatusEl: document.getElementById('assistant-discovered-status'),
    lastEndReasonEl: document.getElementById('assistant-last-end-reason'),
    accessInlineStatusEl: document.getElementById('assistant-access-inline-status'),
    persistWarningEl: document.getElementById('assistant-persist-warning'),
    grantBtn: document.getElementById('assistant-grant-btn'),
    rememberCheckbox: document.getElementById('assistant-remember-checkbox'),
    revokeBtn: document.getElementById('assistant-revoke-btn'),
    emptyEl: document.getElementById('assistant-empty'),
    listEl: document.getElementById('assistant-chat-list'),
    providers: codexDot ? [{ id: 'dot', label: 'Dot', controller: codexDot }] : [],
    getCustomWorkspaces: () => loadCustomWorkspaces(),
    onOpenSettings: (section, trigger) => {
      void openSettings(section, trigger);
    },
    onActivate: () => {
      pluginsExplorer?.close();
      if (browserFullscreen) setBrowserFullscreen(false);
      document.getElementById('profile-popover')?.hidePopover?.();
      document.getElementById('model-options')?.hidePopover?.();
      const closeView = document.getElementById('close-interactive-view');
      if (interactive && closeView && !closeView.hidden) {
        void window.ompDesktop.hideInteractive(owner);
        closeView.hidden = true;
      }
      closeSessionsRail();
    },
  })
  : null;
const pluginsExplorer = window.createPluginsExplorer?.({
  api: window.ompDesktop,
  getProfile: currentProfile,
  getScope: () => project,
  onOpen: async () => {
    if (aiAssistant?.isActive()) await aiAssistant.deactivate();
    if (browserFullscreen) setBrowserFullscreen(false);
    document.getElementById('profile-popover')?.hidePopover?.();
    const interactiveView = document.getElementById('close-interactive-view');
    if (interactive && interactiveView && !interactiveView.hidden) {
      await window.ompDesktop.hideInteractive(owner);
      interactiveView.hidden = true;
    }
    closeSessionsRail();
  },
});
document.getElementById('sessions-rail')?.addEventListener('click', event => {
  if (!pluginsExplorer?.isActive() || event.target.closest('#plugins-nav, #toggle-sessions, #profile-trigger')) return;
  if (event.target.closest('button, a, [role=button]')) pluginsExplorer.close();
}, true);
profilePopover?.addEventListener('toggle', event => {
  if (event.newState === 'open') aiAssistant?.pauseSurface();
  else if (settingsView.hidden && !settingsDialog.open) aiAssistant?.resumeSurface();
});
document.getElementById('toggle-sessions')?.addEventListener('click', () => {
  requestAnimationFrame(() => aiAssistant?.syncBounds());
});
const profileAvatar = document.getElementById('profile-avatar');
const profilePopoverAvatar = document.getElementById('profile-popover-avatar');
const profileLabel = document.getElementById('profile-label');
const profilePopoverName = document.getElementById('profile-popover-name');
const profilePopoverSub = document.getElementById('profile-popover-sub');
const profileSwitcherList = document.getElementById('profile-switcher-list');

async function switchToProfile(targetMode, targetName = '', { setupSecurity = false } = {}) {
  pluginsExplorer?.close();
  profilePopover?.hidePopover?.();
  if (busy) return;
  const cur = currentProfile();
  const sameProfile = (targetMode === 'default' && cur.mode === 'default')
    || (targetMode === 'named' && cur.mode === 'named' && cur.name === targetName);

  if (setupSecurity && targetMode === 'named' && targetName === 'security') {
    const setupRes = await window.ompDesktop.setupSecurityProfile?.();
    if (!setupRes?.ok) {
      managementStatus.textContent = setupRes?.message || 'Could not set up the security profile.';
      return;
    }
  }

  if (sameProfile) {
    if (targetMode === 'named' && targetName === 'security') {
      if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
      workspacePanels.openAudit();
    }
    auditPanel.refresh();
    return;
  }

  busy = true;
  controls();
  try {
    if (hasDraft() && !await confirmDiscard()) return;
    const leavingOwner = owner;
    closingWriter = true;
    followUps.pause();
    try {
      const released = await sessionLoadStatus.track('Closing the previous profile…', () => window.ompDesktop.leaveProfile());
      if (released?.status !== 'released') {
        connectionStatus.className = 'error';
        connectionStatus.textContent = released?.message || 'Could not close the previous profile. Try switching again.';
        return;
      }
      if (connected && owner === leavingOwner) {
        connectionClosed({ generation: leavingOwner, message: 'Disconnected from OMP.' });
      }
    } catch {
      connectionStatus.className = 'error';
      connectionStatus.textContent = 'Could not close the previous profile. Try switching again.';
      return;
    } finally {
      closingWriter = false;
    }
    closeFullSettings();
    profileMode.value = targetMode;
    profileName.value = targetMode === 'named' ? targetName : '';
    profileNameField.hidden = targetMode !== 'named';
    rememberScope();
    changedScope();
    updateProfileFooter();
    await sessionLoadStatus.track('Loading sessions for this profile…', () => loadSessions());
    if (targetMode === 'named' && targetName === 'security') {
      if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
      workspacePanels.openAudit();
    } else {
      auditPanel.refresh();
    }
  } finally {
    busy = false;
    controls();
  }
  void openProjectScope(true);
}

async function renderProfileSwitcher() {
  if (!profileSwitcherList) return;
  const res = await window.ompDesktop.listProfiles?.().catch(() => null);
  const cur = currentProfile();
  profileSwitcherList.textContent = '';

  const addItem = ({ label, badge, badgeClass, active, onClick }) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitemradio');
    btn.setAttribute('aria-checked', String(Boolean(active)));
    btn.className = `profile-switcher-item${active ? ' is-active' : ''}`;
    const check = document.createElement('span');
    check.textContent = active ? '✓' : '·';
    check.setAttribute('aria-hidden', 'true');
    const nameSpan = document.createElement('span');
    nameSpan.textContent = label;
    btn.append(check, nameSpan);
    if (badge) {
      const b = document.createElement('span');
      b.className = `profile-switcher-badge${badgeClass ? ` ${badgeClass}` : ''}`;
      b.textContent = badge;
      btn.append(b);
    }
    btn.addEventListener('click', onClick);
    profileSwitcherList.append(btn);
  };

  addItem({
    label: 'Default profile',
    active: cur.mode !== 'named',
    onClick: () => void switchToProfile('default'),
  });

  const sec = res?.security;
  const secActive = cur.mode === 'named' && cur.name === 'security';
  addItem({
    label: 'security',
    badge: sec?.installed ? 'Web3 Audit' : (sec?.conflict ? 'Conflict' : 'Set up'),
    badgeClass: 'is-security',
    active: secActive,
    onClick: () => void switchToProfile('named', 'security', { setupSecurity: !sec?.installed }),
  });

  for (const p of (res?.profiles || [])) {
    addItem({
      label: p.name,
      active: cur.mode === 'named' && cur.name === p.name,
      onClick: () => void switchToProfile('named', p.name),
    });
  }
}

function updateProfileFooter() {
  subscriptionUsage.refreshReadiness();
  const mode = profileMode.value;
  const name = mode === 'named' && profileName.value.trim()
    ? profileName.value.trim()
    : mode === 'default' ? 'Default profile' : 'OMP profile';
  const initials = name.split(/[\s_-]+/).filter(Boolean).slice(0, 2).map(s => s[0].toUpperCase()).join('') || 'OM';
  profileAvatar.textContent = profilePopoverAvatar.textContent = initials;
  profileLabel.textContent = profilePopoverName.textContent = name;
  const ver = version.textContent ? `omp ${version.textContent}` : (cliReady ? 'OMP ready' : 'CLI not detected');
  profilePopoverSub.textContent = ver;
}

profilePopover?.addEventListener('beforetoggle', event => {
  if (event.newState === 'open') {
    updateProfileFooter();
    void renderProfileSwitcher();
  }
});
document.getElementById('profile-settings-btn').addEventListener('click', event => openSettings(undefined, event.currentTarget));
document.getElementById('profile-models-btn').addEventListener('click', event => openSettings('models', event.currentTarget));
const statsServerPill = document.getElementById('stats-server-pill');
const statsServerOpen = document.getElementById('stats-server-open');
const statsServerStop = document.getElementById('stats-server-stop');
let activeStatsUrl = '';

function updateStatsPill(state) {
  const running = Boolean(state?.running && state?.url);
  activeStatsUrl = running ? state.url : '';
  statsServerPill.hidden = !running;
  if (running) {
    statsServerOpen.textContent = state.port ? `Stats :${state.port}` : 'Stats server';
  }
}
window.ompDesktop.onStatsServerState?.(updateStatsPill);
statsServerOpen.addEventListener('click', () => {
  if (!activeStatsUrl) return;
  closeFullSettings();
  if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
  workspacePanels.openBrowser(activeStatsUrl);
});
statsServerStop.addEventListener('click', async () => {
  await window.ompDesktop.stopStats?.();
  updateStatsPill({ running: false });
});

document.getElementById('profile-stats-btn').addEventListener('click', async () => {
  profilePopover?.hidePopover?.();
  closeFullSettings();
  const result = await window.ompDesktop.openStats?.(currentProfile());
  if (result?.status === 'ready' && result.url) {
    updateStatsPill({ running: true, url: result.url, port: result.port });
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openBrowser(result.url);
  } else {
    connectionStatus.className = 'error';
    connectionStatus.textContent = result?.message || 'Could not open OMP stats dashboard.';
  }
});

const auditServerPill = document.getElementById('audit-server-pill');
const auditServerOpen = document.getElementById('audit-server-open');
const auditServerStop = document.getElementById('audit-server-stop');

function updateAuditServerPill(state) {
  const running = Boolean(state?.running && state?.url);
  auditServerState = running ? { running: true, url: state.url, port: state.port } : { running: false, url: '', port: null };
  if (auditServerPill) auditServerPill.hidden = !running;
  if (running && auditServerOpen) {
    auditServerOpen.textContent = state.port ? `Audit :${state.port}` : 'Audit War Room';
  }
  auditPanel.setServerState?.(auditServerState);
}

async function launchAuditWarroom() {
  profilePopover?.hidePopover?.();
  closeFullSettings();
  const result = await window.ompDesktop.auditStartServer?.(currentProfile());
  if (result?.status === 'ready' && result.url) {
    updateAuditServerPill({ running: true, url: result.url, port: result.port });
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openBrowser(result.url);
  } else {
    connectionStatus.className = 'error';
    connectionStatus.textContent = result?.message || 'Could not start Web3 Audit War Room.';
  }
}

async function stopAuditWarroom() {
  await window.ompDesktop.auditStopServer?.();
  updateAuditServerPill({ running: false });
}

window.ompDesktop.onAuditServerState?.(updateAuditServerPill);
window.ompDesktop.onAuditWarroomPrompt?.(payload => {
  if (payload?.kind === 'vibe-hunt') {
    void startAuditVibeHunt(payload);
    return;
  }
  const text = payload?.prompt;
  if (typeof text !== 'string' || !text.trim() || promptText.disabled) return;
  promptText.value = promptText.value.trim() ? `${promptText.value.trimEnd()}\n\n${text.trim()}` : text.trim();
  promptText.dispatchEvent(new Event('input', { bubbles: true }));
  promptText.focus();
});
auditServerOpen?.addEventListener('click', () => {
  if (!auditServerState.url) return;
  closeFullSettings();
  if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
  workspacePanels.openBrowser(auditServerState.url);
});
auditServerStop?.addEventListener('click', () => {
  void stopAuditWarroom();
});
document.getElementById('profile-audit-btn')?.addEventListener('click', () => {
  void launchAuditWarroom();
});
const profileMascotHint = document.getElementById('profile-mascot-hint');
function updateMascotMenuHint(state) {
  if (!profileMascotHint) return;
  const isOpen = Boolean(state?.open);
  profileMascotHint.textContent = isOpen ? 'On' : 'Pip';
  profileMascotHint.classList.toggle('is-on', isOpen);
}
window.ompDesktop.onMascotState?.(updateMascotMenuHint);
void window.ompDesktop.getMascotState?.().then(updateMascotMenuHint).catch(() => {});
document.getElementById('profile-mascot-btn')?.addEventListener('click', async () => {
  profilePopover?.hidePopover?.();
  const state = await window.ompDesktop.toggleMascot?.();
  updateMascotMenuHint(state);
});
window.ompDesktop.onMascotFollowUp?.(text => {
  if (typeof text !== 'string' || !text.trim() || promptText.disabled) return;
  promptText.value = text.trim();
  promptText.dispatchEvent(new Event('input', { bubbles: true }));
  void dispatchComposer();
});
document.getElementById('profile-close-btn').addEventListener('click', () => {
  profilePopover?.hidePopover?.();
  void window.ompDesktop.closeWindow?.();
});
let liveAssistantOpening = false;
const liveAssistantButton = document.getElementById('live-assistant-btn');
const liveAssistantMic = document.getElementById('voice-prompt');
let liveAssistantSummary = { open: false, active: false, voiceActive: false, busy: false, dictationActive: false, phase: 'idle' };
function applyLiveAssistantState(state) {
  if (!state || typeof state !== 'object') return;
  liveAssistantSummary = { ...liveAssistantSummary, ...state };
  const open = Boolean(state.open);
  const busy = Boolean(state.busy || state.voiceActive || state.dictationActive || state.sending || state.ending);
  const listening = Boolean(state.voiceActive || ['connecting', 'listening', 'speaking', 'muted'].includes(state.phase));
  for (const button of [liveAssistantButton]) {
    if (!button) continue;
    button.classList.toggle('is-open', open);
    button.classList.toggle('is-busy', busy);
    button.classList.toggle('is-listening', listening);
    button.classList.toggle('is-active', open);
    button.setAttribute('aria-pressed', String(open));
    button.setAttribute('aria-label', 'Open Live assistant');
    const title = open
      ? `Open Live assistant${state.phase && state.phase !== 'idle' ? ` · ${state.phase}` : ''}${busy ? ' · working' : ''}`
      : 'Open Live assistant';
    button.title = title;
  }
}
window.ompDesktop.onLiveAssistantState?.(applyLiveAssistantState);

async function openLiveAssistant() {
  if (liveAssistantOpening) return;
  liveAssistantOpening = true;
  busy = true;
  controls();
  composerStatus('', false);
  try {
    if (identityBlocked || selectionProblem) {
      composerStatus(selectionProblem || identityStatus.textContent || 'Verify the session identity before using the Live assistant.', true);
      return;
    }
    let current = connected ? owner : undefined;
    if (!connected) {
      const failedLookup = Boolean(selectionProblem) ||
        (highlightedHandle && selected?.handle !== highlightedHandle && !unfiledPreview);
      if (failedLookup) {
        composerStatus(selectionProblem || 'Could not verify the selected chat. Refresh sessions and retry.', true);
        return;
      }
      current = await openControlWriter(true);
      if (current === undefined) {
        if (unfiledPreview || selected || highlightedHandle) {
          composerStatus('Could not open a verified writer for the selected chat. Refresh sessions and retry.', true);
          return;
        }
        // A fresh empty project with no saved selection uses the normal new-chat path.
        current = await startWriter();
        if (current === undefined || owner !== current || identityBlocked || selectionProblem) return;
      }
      if (current === undefined || owner !== current || identityBlocked || selectionProblem) return;
    }
    if (current === undefined || current !== owner) {
      composerStatus('This chat is not connected. Reopen the chat before using the Live assistant.', true);
      return;
    }
    const result = await window.ompDesktop.openLiveAssistant(current);
    if (!result || result.status !== 'ready') {
      composerStatus(result?.message || 'Could not open the Live assistant for this chat.', true);
      return;
    }
    composerStatus('', false);
  } catch {
    composerStatus('Could not open the Live assistant.', true);
  } finally {
    liveAssistantOpening = false;
    busy = false;
    controls();
    if (liveAssistantButton) liveAssistantButton.focus({ preventScroll: true });
  }
}
liveAssistantButton?.addEventListener('click', () => void openLiveAssistant());
// Dictation edits only the selection captured at start. Interim words are a
// separate text-only composer preview and never enter parked drafts or queues.
const dictateCancel = document.getElementById('inline-dictation-cancel');
const dictateLabel = document.getElementById('inline-dictation-label');
const dictatePreview = document.getElementById('inline-dictation-preview');
let dictatePhase = 'idle', openingMic = null, dictationOwner, openingSel = null;
var inlineController = window.ompInlineDictation.create({
  snapshot() {
    if (!connected || owner !== dictationOwner || identityBlocked || selectionProblem || !draftKey) return null;
    return {key:JSON.stringify([owner, draftScope(), draftKey]), revision:chatDrafts.revision(),
      start:openingSel?.start ?? promptText.selectionStart, end:openingSel?.end ?? promptText.selectionEnd};
  },
  commit(base, text) {
    if (promptText.disabled || owner !== dictationOwner || base.key !== JSON.stringify([owner,draftScope(),draftKey]) ||
        chatDrafts.revision() !== base.revision || base.end > promptText.value.length ||
        promptText.value.length - (base.end-base.start) + text.length > promptText.maxLength) return false;
    promptText.setRangeText(text, base.start, base.end, 'end');
    promptText.dispatchEvent(new Event('input', {bubbles:true}));
    return true;
  },
  view: renderDictation,
  host: {
    start:id => window.ompDesktop.startInlineDictation(dictationOwner, id),
    finish:id => window.ompDesktop.finishInlineDictation(dictationOwner, id),
    cancel:id => window.ompDesktop.cancelInlineDictation(dictationOwner, id),
  },
});
function renderDictation({phase, preview = '', message = ''}) {
  dictatePhase = phase;
  const active = phase !== 'idle';
  const captions = {opening:'Opening chat for dictation…', starting:'Starting dictation…', recording:'Recording…', transcribing:'Transcribing…'};
  dictateLabel.textContent = message || captions[phase] || '';
  dictatePreview.textContent = preview;
  dictateCancel.hidden = !active;
  liveAssistantMic.setAttribute('aria-pressed', String(active));
  liveAssistantMic.classList.toggle('is-active', active);
  const title = phase === 'recording' ? 'Finish dictation' : active ? captions[phase] : 'Dictate into draft';
  liveAssistantMic.setAttribute('aria-label', title);
  liveAssistantMic.title = title;
}
function cancelInline() {
  if (openingMic) { openingMic = null; renderDictation({phase:'idle'}); return true; }
  return inlineController.cancel();
}
async function toggleInline() {
  if (dictatePhase === 'recording') { inlineController.finish(); return; }
  if (dictatePhase !== 'idle' || busy || accepting || admitting || changingOptions) return;
  if (liveAssistantOpening || liveAssistantSummary.open || liveAssistantSummary.voiceActive || liveAssistantSummary.dictationActive) {
    renderDictation({phase:'idle', message:'Close the floating Live assistant before dictating here.'}); return;
  }
  if (!project || !cliReady || interactive || setupPurpose || turnBusy || dialogWaiting || identityBlocked || selectionProblem ||
      followUps.editing() || (highlightedHandle && selected?.handle !== highlightedHandle) ||
      (!connected && selected && !highlightedHandle)) {
    renderDictation({phase:'idle', message:'Open a verified structured chat before dictating.'}); return;
  }
  const token = {}; openingMic = token;
  const value = promptText.value, revision = chatDrafts.revision(), scope = draftScope();
  const range = {start:promptText.selectionStart, end:promptText.selectionEnd};
  // Decide before the await. A failed resume must never fall through to new chat.
  const intent = { connected, owner, selected, highlighted:highlightedHandle, unfiled:unfiledPreview,
    openPreview:() => openControlWriter(true), openNew:() => startWriter() };
  const openingWriter = !connected;
  renderDictation({phase:'opening'});
  if (openingWriter) { busy = true; controls(); }
  try {
    const next = await window.ompInlineDictation.openWriter(intent);
    if (openingMic !== token) return;
    if (next === undefined || owner !== next || !connected || identityBlocked || selectionProblem ||
        scope !== draftScope() || promptText.value !== value || chatDrafts.revision() !== revision) {
      renderDictation({phase:'idle', message:'The chat or draft changed, or could not be opened. Dictation did not start.'}); return;
    }
    dictationOwner = next; openingSel = range; openingMic = null;
    inlineController.start();
  } catch {
    if (openingMic === token) renderDictation({phase:'idle', message:'Could not open this chat for dictation.'});
  } finally {
    if (openingMic === token) openingMic = null;
    openingSel = null;
    if (openingWriter) { busy = false; controls(); }
  }
}
liveAssistantMic.addEventListener('click', () => void toggleInline());
dictateCancel.addEventListener('click', cancelInline);
promptText.addEventListener('input', () => inlineController.contextChanged());
window.ompDesktop.onInlineDictation?.(event => {
  if (event?.owner === dictationOwner && event.owner === owner) inlineController.frame(event);
});
window.addEventListener('pagehide', () => { openingMic = null; inlineController.dispose(); }, {once:true});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]') && cancelInline()) {
    event.preventDefault(); event.stopPropagation();
  }
}, {capture:true});
window.ompDesktop.onLiveAssistantToggle?.(() => void openLiveAssistant());
window.ompDesktop.onLiveAssistantChooseModel?.(payload => {
  if (payload?.generation !== owner) return;
  if (!connected || interactive) return composerStatus('Wait for this chat to be ready to change models.');
  modelOptions.openView('model');
});
window.ompDesktop.onLiveAssistantAbort?.(payload => {
  if (!payload || payload.generation !== owner) return;
  followUps.pause();
  if (payload.result) followUps.recover(payload.result);
});
let lastLiveAssistantEscape = 0;
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented) return;
  if (document.querySelector('dialog[open]')) return;
  const now = performance.now();
  if (now - lastLiveAssistantEscape <= 1000) {
    lastLiveAssistantEscape = 0;
    void window.ompDesktop.stopLiveAssistant?.().catch(() => {});
  } else lastLiveAssistantEscape = now;
});

// Global shortcuts: Ctrl+, (Settings) and Ctrl+F (Find in chat)
document.addEventListener('keydown', event => {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && !event.altKey && !event.shiftKey && event.key === ',') {
    event.preventDefault();
    if (!settingsView.hidden) closeFullSettings();
    else void openSettings();
    return;
  }
  if (mod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
    if (settingsView.hidden && !turnPreview.hidden) {
      event.preventDefault();
      chatFind.show();
    }
    return;
  }
  if (event.key === 'Escape' && !settingsView.hidden && !document.querySelector('dialog[open]')) {
    event.preventDefault();
    closeFullSettings();
  }
});

const followUps = window.createFollowUpQueue({ onSteer: steerFollowUp, onResume: resumeFollowUps, onChange: controls });
const fileMentions = window.createFileMentions({
  editor: promptText,
  complete: window.ompDesktop.completeMentions || window.ompDesktop.completeProjectFiles,
});
const addMenu = document.getElementById('add-menu');
const addTrigger = document.getElementById('composer-plus');
const modeSuggestions = document.getElementById('mode-suggestions');
const composerCommands = window.createComposerCommands({
  editor: promptText, list: modeSuggestions, load: window.ompDesktop.listComposerSkills,
  hasSkill: composerSkill.name,
  pick: command => { void runComposerCommand(command); },
  onOpen() { closeModesMenu(); sessionInfo.refresh(); },
});
const promptRecall = window.createPromptHistory({
  editor: promptText, drafts: chatDrafts, mentions: fileMentions, onChange: controls,
});
window.addEventListener('follow-up-menu-open', fileMentions.invalidate);
for (const panel of [document.getElementById('model-options'), document.getElementById('session-info-dialog')]) {
  panel.addEventListener('beforetoggle', fileMentions.invalidate);
}
function draftScope() {
  const { mode, name } = currentProfile();
  return JSON.stringify([project, mode, name]);
}

function queueMutationBlocked() {
  return busy || accepting || admitting || aborting || changingOptions || dialogWaiting ||
    identityBlocked || Boolean(selectionProblem) || followUps.editing() || researchBusy();
}

function canSteer() {
  return connected && (dailyWire || interactive) && turnBusy && !compaction && !queueMutationBlocked();
}

function canDrain() {
  return connected && (interactive || dailyWire) && queueReady && !turnBusy && !compaction && !queueMutationBlocked() &&
    document.getElementById('plan-review-card').hidden && !followUps.paused() && followUps.head()?.phase === 'waiting';
}

function tryDrain() {
  if (queuedModeAction && !turnBusy && !busy && !compaction && !admitting && !aborting && !dialogWaiting && !researchBusy()) {
    const next = queuedModeAction;
    queuedModeAction = null;
    queueMicrotask(() => {
      void changeInteractiveMode(next.mode, next.objective, next.onChanged, next.options);
    });
    return;
  }
  if (!canDrain()) return;
  queueMicrotask(() => {
    if (!canDrain()) return;
    const row = followUps.head();
    void submitSnapshot(owner, row.snapshot, { row });
  });
}

function switchDraft(key, filed = false) {
  if (inlineController) cancelInline();
  draftKey = key;
  filedDraft = filed;
  followUps.bind(key);
  promptRecall.bind(key);
  chatDrafts.restore(key);
  chatDrafts.render(draftScope());
}

function adoptWriterDraftKey(key) {
  if (!key || key === draftKey) return;
  if (admitting) { pendingDraftKey = key; return; }
  chatDrafts.rekey(draftKey, key);
  if (!filedDraft && !accepting) followUps.migrate(draftKey, key);
  promptRecall.rekey(draftKey, key);
  draftKey = key;
  followUps.bind(key);
  promptRecall.bind(key);
  filedDraft = true;
  unfiledPreview = false;
}

function parkDraft(snapshot) {
  chatDrafts.park(draftKey, { unfiled: !filedDraft && !selected?.handle, scope: draftScope() }, snapshot);
}

function showDraftLimit() {
  connectionStatus.className = 'error';
  connectionStatus.textContent = 'Too many parked drafts. Open or discard a draft before switching.';
  chatDrafts.offerDiscard();
}

function cannotSwitch() {
  return busy || Boolean(setupPurpose) || accepting || admitting || aborting || turnBusy || Boolean(compaction) ||
    changingOptions || dialogWaiting || followUps.editing() || (connected && identityBlocked) || researchBusy();
}

function showProject(path) {
  project = path;
  subscriptionUsage.scopeChanged();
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

const computerUseComposer = typeof window.createComputerUseComposer === 'function'
  ? window.createComputerUseComposer({ api: window.ompDesktop }) : null;
computerUseComposer?.start();
window.addEventListener('focus', () => { void computerUseComposer?.refresh?.(); });
const advisorChip = document.getElementById('advisor-chip');
const advisorChipLabel = document.getElementById('advisor-chip-label');
const clearAdvisorChip = document.getElementById('clear-advisor-chip');
let profileAdvisorEnabled = false;
let advisorOverriddenForChat = false;
let advisorState = { enabled: false, noModel: false };
let queuedModeAction = null;
const contextChip = document.getElementById('extended-context-chip');
const clearContextChip = document.getElementById('clear-extended-context-chip');
let contextPolicyKey, contextReadEpoch = 0;
function liveContextKey() {
  return connected && owner !== undefined && !identityBlocked && !selectionProblem && cliSupports('19.4.7')
    ? JSON.stringify([owner, document.getElementById('connection-session').textContent, draftScope(), writerModel, interactive]) : undefined;
}
// Event driven: at most one passive read per writer/model, no timers or discovery.
function bindContextChip() {
  const key = liveContextKey();
  if (key === contextPolicyKey) return;
  contextPolicyKey = key;
  const epoch = ++contextReadEpoch;
  contextChip.hidden = true;
  if (!key) return;
  void window.ompDesktop.composerExtendedContext(owner, 'read').then(result => {
    if (epoch === contextReadEpoch && key === liveContextKey())
      contextChip.hidden = result?.status !== 'ready' || result.enabled !== true;
  }).catch(() => {});
}
function refreshContextChip() {
  contextPolicyKey = undefined;
  bindContextChip();
}
clearContextChip.addEventListener('click', () => {
  void runComposerCommand({ action: 'extended-context', value: 'off', keepDraft: true });
});

async function refreshProfileAdvisor() {
  if (!cliReady) return;
  try {
    const result = await window.ompDesktop.inspectWorkspace({ profile: currentProfile() });
    if (result?.status === 'ready') {
      profileAdvisorEnabled = Boolean(result.advisorEnabled);
      if (!advisorOverriddenForChat) {
        advisorState = { enabled: profileAdvisorEnabled, noModel: false };
        renderAdvisorChip();
      }
    }
  } catch { /* best-effort */ }
}

function renderAdvisorChip() {
  if (!advisorChip) return;
  advisorChip.hidden = !advisorState.enabled;
  advisorChip.classList.toggle('is-warn', Boolean(advisorState.enabled && advisorState.noModel));
  if (advisorChipLabel) {
    advisorChipLabel.textContent = advisorState.noModel ? 'Advisor (no model)' : 'Advisor';
  }
  advisorChip.title = advisorState.noModel
    ? 'Advisor is enabled, but no model is assigned to the Advisor role'
    : 'Advisor is enabled for this chat';
}

clearAdvisorChip?.addEventListener('click', () => {
  void runComposerCommand({ action: 'advisor', enabled: false });
});

function cliSupports(minVersion) {
  const parse = text => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text || '').trim());
    return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || '' } : null;
  };
  const a = parse(version.textContent);
  const b = parse(minVersion);
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  if (a.patch !== b.patch) return a.patch > b.patch;
  return !a.pre || Boolean(b.pre && a.pre >= b.pre);
}

function controls() {
  flushChatMetadataRefresh();
  document.getElementById('code-review-nav').disabled = !canOpenCodeReview();
  inlineController?.contextChanged();
  rescan.disabled = locate.disabled = profileMode.disabled = profileName.disabled =
    busy || connected || Boolean(setupPurpose);
  document.getElementById('run-setup-again').disabled =
    document.getElementById('open-provider-signin').disabled = busy || connected ||
      Boolean(setupPurpose) || !cliReady || !cliSupports('19.4.7');
  updateActivityVisibility();
  chooseProject.disabled = cannotSwitch() || catalogBusy;
  chatMode.disabled = cannotSwitch();
  renderResearchCard();
  const reviewPending = !document.getElementById('plan-review-card').hidden;
  const modeBlocked = !canPrepareMode();
  const researchModeBlocked = researchBusy() || turnBusy || followUps.hasRows();
  for (const item of addMenu.querySelectorAll('[data-mode]')) {
    item.disabled = modeBlocked || (item.dataset.mode === 'autoresearch' && researchModeBlocked);
  }
  addTrigger.disabled = modeBlocked;
  if (modeBlocked || addMenu.querySelectorAll('[data-mode]:not(:disabled)').length === 0) closeModesMenu();
  document.getElementById('clear-active-mode').disabled = modeBlocked || (activeMode === 'tools' && !queuedModeAction);
  const activeChip = document.getElementById('active-mode');
  const goalActiveOrPaused = activeMode === 'goal' || activeGoal?.status === 'active' || activeGoal?.status === 'paused';
  const showGuidedChip = guidedGoalInterviewActive && !goalActiveOrPaused && !pendingGoalDraft;
  const showGoalChip = goalActiveOrPaused || Boolean(pendingGoalDraft);
  const queuedLabel = queuedModeAction
    ? (queuedModeAction.mode === 'plan' ? 'Plan (queued)'
      : queuedModeAction.mode === 'vibe' ? 'Vibe (queued)'
      : queuedModeAction.mode === 'guided-goal' ? 'Guided goal (queued)' : 'Goal (queued)')
    : '';
  activeChip.hidden = activeMode === 'tools' && !pendingResearchDraft && !showGoalChip && !showGuidedChip && !pendingPlanLabel && !queuedLabel;
  activeChip.dataset.mode = pendingResearchDraft ? 'autoresearch'
    : queuedModeAction?.mode || (showGuidedChip ? 'guided-goal' : showGoalChip ? 'goal' : activeMode);
  const goalLabel = pendingGoalDraft === 'edit' ? 'Edit goal'
    : pendingGoalDraft === 'enter' ? 'Goal'
    : showGuidedChip ? 'Guided goal'
    : goalActiveOrPaused ? (activeGoal?.status === 'paused' ? 'Goal · Paused' : 'Goal')
    : activeMode === 'vibe' ? 'Vibe'
    : 'Plan mode';
  document.getElementById('active-mode-label').textContent = pendingResearchDraft ? 'Autoresearch'
    : pendingPlanLabel || queuedLabel || goalLabel;
  document.getElementById('active-mode-icon').setAttribute('href',
    pendingResearchDraft ? '#i-autoresearch'
      : (queuedModeAction?.mode === 'guided-goal' || showGuidedChip) ? '#i-compass'
      : (queuedModeAction?.mode === 'vibe' || activeMode === 'vibe') ? '#i-layers'
      : (queuedModeAction?.mode === 'goal' || showGoalChip) ? '#i-goal' : '#i-plan');
  document.getElementById('clear-active-mode').disabled = (pendingResearchDraft || pendingGoalDraft || showGuidedChip || queuedModeAction)
    ? false : (modeBlocked || (activeMode === 'tools' && !goalActiveOrPaused));
  researchIterationsChip.hidden = !pendingResearchDraft;
  researchIterationsChip.disabled = busy || researchBusy();
  if (!pendingResearchDraft) closeResearchIterationsPopover();
  syncResearchIterationsUi();
  goalBudgetChip.hidden = !pendingGoalDraft;
  goalBudgetChip.disabled = busy;
  if (!pendingGoalDraft) closeGoalBudgetPopover();
  syncGoalBudgetUi();
  promptText.placeholder = pendingResearchDraft ? 'Describe what to optimize and press Enter…'
    : pendingGoalDraft === 'edit' ? 'Edit your goal objective and press Enter…'
    : pendingGoalDraft === 'enter' ? 'Describe your goal objective and press Enter…'
    : showGuidedChip ? 'Answer OMP’s guided goal interview…'
    : activeMode === 'plan' ? 'Message in Plan mode…'
    : activeMode === 'vibe' ? 'Direct Vibe workers…'
    : goalActiveOrPaused ? `Message for goal: ${activeGoalObjective || '…'}` : 'Message…';
  activeChip.title = pendingResearchDraft ? 'The next message starts Autoresearch'
    : showGuidedChip ? 'Guided Goal interview in progress'
    : activeMode === 'vibe' ? 'Vibe mode (persistent fast/good workers)'
    : showGoalChip ? (activeGoalObjective || 'Goal mode') : '';
  goalCard.setBusy(busy || turnBusy || Boolean(compaction));
  document.getElementById('open-interactive-omp').disabled = !connected || busy ||
    (!interactive && cannotSwitch()) || chatMode.value !== 'tools';
  const reconnect = document.getElementById('reconnect-chat');
  reconnect.disabled = !canReconnectChat();
  reconnect.title = !filedDraft ? 'Available after this chat is saved' :
    reconnect.disabled ? 'Available when the chat is idle' : 'Restart this chat’s OMP connection without sending anything';
  const preview = unfiledPreview || Boolean(highlightedHandle && highlightedHandle === selected?.handle);
  inspect.disabled = busy || connected || !cliReady || !project;
  sessionNavigator.setControls(!canNavigate(), cliReady && project, Boolean(nextCursor));
  chatDrafts.setEnabled(canNavigate());
  searchView.setEnabled(cliReady && project && !catalogBusy && !busy);
  const savedPreview = preview && Boolean(highlightedHandle);
  const canOpenControls = !busy && !accepting && !admitting && !turnBusy && !compaction && !identityBlocked &&
    !selectionProblem && !dialogWaiting && !reviewPending && !researchBusy();
  const canChangeModel = !busy && !accepting && !admitting && !compaction && !identityBlocked &&
    !selectionProblem && !dialogWaiting && !reviewPending && !researchBusy();
  modelOptions.enable((connected || savedPreview) && canChangeModel);
  const inFlightQueue = connected && (Boolean(compaction) || (dailyWire || interactive) && turnBusy);
  // Local draft edits are not sends. Keep the draft writable while processing a
  // turn, its acknowledgment, or a model change. takeAndCommit checks the edit
  // revision before clearing an admitted draft. Modal/identity/switch gates stay.
  const draftBlocked = busy || accepting || dialogWaiting || identityBlocked || Boolean(selectionProblem) ||
    followUps.editing() || researchBusy();
  chatDrafts.setEditorDisabled((!connected && !preview) || (!pendingPlanLabel && draftBlocked),
    document.getElementById('prompt-history-dialog').open);
  document.getElementById('prompt-history').disabled = promptText.disabled || !draftKey;
  fileMentions.setScope(promptText.disabled ? undefined :
    connected && !identityBlocked ? { owner } : highlightedHandle ? { handle: highlightedHandle } : undefined);
  const commandScope = composerScope();
  const commandReady = Boolean(commandScope) && canOpenControls && !cannotSwitch() && !followUps.hasRows();
  const nativeCommands = commandReady && cliSupports('19.4.7');
  const hasConversation = Boolean(turns.children.length > 0);
  const btwAvailable = hasConversation && cliSupports('19.4.7');
  sideChatPanel.setAvailable(btwAvailable);
  workspacePanels.setSideChatAvailable(btwAvailable);
  selectionActions.refresh();
  renderAdvisorChip();
  bindContextChip();
  clearContextChip.disabled = !nativeCommands;
  composerCommands.bind(commandScope, commandScope && JSON.stringify([
    draftScope(), draftKey, commandScope, document.getElementById('connection-session').textContent,
  ]), { plan: !modeBlocked, vibe: !modeBlocked, goal: !modeBlocked, 'guided-goal': !modeBlocked,
    autoresearch: !modeBlocked && !researchBusy(),
    btw: btwAvailable && Boolean(commandScope) && !busy && !compaction && !setupPurpose,
    model: commandReady, effort: commandReady,
    advisor: nativeCommands, 'extended-context': nativeCommands, skill: nativeCommands, compact: nativeCommands, mcp: nativeCommands && connected });
  composerSkill.setDisabled(promptText.disabled);
  const hasInput = Boolean(composerSkill.name() || promptText.value.trim() || imageComposer.count() || imageComposer.busy());
  const showStop = connected && turnBusy && !compaction;
  sendPrompt.hidden = showStop && (!inFlightQueue || !hasInput);
  sendPrompt.disabled = Boolean(pendingPlanLabel) || sendPrompt.hidden || promptText.disabled ||
    queueMutationBlocked() || (turnBusy && !inFlightQueue) || imageComposer.busy() || !hasInput;
  stopPrompt.hidden = !showStop;
  stopPrompt.disabled = !showStop || aborting || admitting;
  const activeBusy = Boolean(connected && (turnBusy || backgroundSubagentsBusy));
  const activeId = selected?.id || '';
  const activeTitle = chatTitle?.textContent?.trim() || 'OMP chat';
  if (activeBusy !== lastReportedBusy || connected !== lastReportedConnected || activeId !== lastReportedSessionId || activeTitle !== lastReportedTitle) {
    const wasBusySameChat = lastReportedBusy && !activeBusy && (!lastReportedSessionId || lastReportedSessionId === activeId);
    if (!lastReportedBusy && activeBusy) lastLiveReplyText = '';
    lastReportedBusy = activeBusy;
    lastReportedConnected = connected;
    lastReportedSessionId = activeId;
    lastReportedTitle = activeTitle;
    const workspaceName = folderName?.textContent?.trim() || '';
    void window.ompDesktop.reportChatBusy?.(activeId, activeBusy, { chatTitle: activeTitle, workspaceName });
    if (wasBusySameChat) {
      void window.ompDesktop.reportChatReply?.({
        sessionId: activeId,
        chatTitle: activeTitle,
        workspaceName,
        text: lastLiveReplyText || 'Work finished.',
        kind: 'done',
      });
    }
  }
  updateProfileFooter();
  followUps.controls({
    steer: canSteer(),
    resume: !queueMutationBlocked() && !turnBusy && !compaction && !reviewPending &&
      (connected ? (interactive || dailyWire) && queueReady : preview && cliSupports('19.4.5')),
    edit: !queueMutationBlocked(),
  });
  updateChatForkControls();
  const retryCandidate = connected ? dailyWire && (retryOffer || Boolean(savedRetryEntry)) :
    preview && cliSupports('19.4.5') && Boolean(savedRetryEntry);
  retryReply.hidden = !retryCandidate || identityBlocked || Boolean(selectionProblem) || turnBusy || Boolean(compaction);
  retryReply.disabled = retryReply.hidden || queueMutationBlocked();
  tryDrain();
  imageComposer.setEnabled(!promptText.disabled);
  draftImages.inert = promptText.disabled;
  acceptContinuation.disabled = busy || accepting || turnBusy || admitting;
  declineContinuation.hidden = acceptContinuation.hidden;
  sessionInfo.bind(connected ? owner : undefined, dailyWire || interactive, identityBlocked || changingOptions || Boolean(selectionProblem), dialogWaiting);
  if (!connected) {
    usageTrigger.hidden = !savedPreview;
    composerCommands.setUsage(savedPreview ? savedContext?.percent : undefined, true);
    if (savedPreview) {
      usageTrigger.textContent = savedContext ? window.formatSessionContextUsage(savedContext) : 'Session Info';
      const percent = savedContext && Number.isFinite(savedContext.percent) ? savedContext.percent : undefined;
      if (percent === undefined) {
        usageTrigger.style.removeProperty('--usage-percent');
        usageTrigger.dataset.usageLevel = 'unknown';
      } else {
        usageTrigger.style.setProperty('--usage-percent', String(Math.max(0, Math.min(100, percent))));
        usageTrigger.dataset.usageLevel = percent >= 80 ? 'high' : percent >= 60 ? 'warn' : 'normal';
      }
      usageTrigger.title = savedContext ? 'Last saved context usage. Click for live session info without sending a prompt.' :
        'Connect to this saved chat to see live usage without sending a prompt.';
      usageTrigger.ariaLabel = savedContext ? `Last saved context usage: ${usageTrigger.textContent}` : 'Session Info';
    }
  }
  usageTrigger.disabled = !connected && !canOpenControls;
  declineContinuation.disabled = busy || Boolean(compaction) || accepting || admitting || changingOptions || researchBusy() || !connected;
  const state = connected ? identityBlocked ? 'Checking chat identity…'
    : turnBusy ? 'Waiting for the reply to settle…'
    : selectionProblem ? 'Chat unavailable' : ''
    : selected ? selectionProblem ? 'Read-only · unavailable' : 'Read-only · no writer' : 'No writer';
  if (chatState.textContent !== state) chatState.textContent = state;
  chatState.dataset.connected = String(connected);
  chatState.hidden = !state;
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
    const rename = action === 'rename';
    let title;
    if (rename) {
      title = await sessionNavigator.requestTitle(row);
      if (!title || title === row.title) return;
    } else if (!connected && affectsSelection && !await confirmDiscard()) return;
    const result = await window.ompDesktop.manageSessions({ action, scope, handle: row.handle, ...(rename && { title }) });
    if (result.status === 'canceled') return;
    if (rename && result.status === 'done' && result.rekey) {
      const { before, after } = result.rekey;
      if (before && after && before !== after) {
        chatDrafts.rekey(before, after);
        followUps.migrate(before, after);
        promptRecall.rekey(before, after);
        if (draftKey === before) {
          draftKey = after;
          followUps.bind(after);
        }
      }
    }
    if (result.changed || result.status === 'partial') {
      if (!rename && !connected && affectsSelection && result.status === 'done') {
        chatDrafts.forget(draftKey);
        followUps.forget(draftKey);
        resetSelection();
      }
      if (!rename && !connected && affectsSelection && result.status === 'partial' && !sessionNavigator.has(selected?.handle)) {
        resetSelection();
      }
      await loadSessions();
      sessionNavigator.focusRefresh();
    }
    sessionNavigator.showActionResult(result.message, result.status !== 'done');
  } catch {
    sessionNavigator.showActionResult('Could not complete the action. Refresh sessions before retrying.', true);
  } finally {
    busy = false;
    controls();
    if (action === 'rename') sessionNavigator.focusRefresh();
  }
}

const archivedChatsList = document.getElementById('archived-chats-list');
const archivedChatsStatus = document.getElementById('archived-chats-status');
const refreshArchivedChatsBtn = document.getElementById('refresh-archived-chats');
let archivedChatsRequest = 0;

async function refreshArchivedChats() {
  if (!archivedChatsList || !archivedChatsStatus || typeof window.ompDesktop.listSessionArchives !== 'function') return;
  const req = ++archivedChatsRequest;
  archivedChatsStatus.textContent = 'Loading archived chats…';
  try {
    const result = await window.ompDesktop.listSessionArchives();
    if (req !== archivedChatsRequest) return;
    archivedChatsList.replaceChildren();
    if (result?.status !== 'ready') {
      archivedChatsStatus.textContent = result?.message || 'Archived chats are unavailable.';
      return;
    }
    const archives = Array.isArray(result.archives) ? result.archives : [];
    if (!archives.length) {
      archivedChatsStatus.textContent = 'No archived chats found for this profile.';
      return;
    }
    archivedChatsStatus.textContent = `${archives.length} archived ${archives.length === 1 ? 'chat' : 'chats'}.`;
    for (const entry of archives) {
      const item = document.createElement('li');
      item.className = 'archived-chat-row';
      const meta = document.createElement('div');
      meta.className = 'archived-chat-meta';
      const title = document.createElement('div');
      title.className = 'archived-chat-title';
      title.textContent = entry.title || entry.id;
      const detail = document.createElement('div');
      detail.className = 'archived-chat-detail';
      const dateStr = entry.archivedAt ? new Date(entry.archivedAt).toLocaleString() : '';
      detail.textContent = [entry.cwd, dateStr].filter(Boolean).join(' · ');
      meta.append(title, detail);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Restore';
      btn.addEventListener('click', () => void libraryMutation(() =>
        window.ompDesktop.restoreSessionArchive({ archivePath: entry.archivePath, cwd: entry.cwd })));
      item.append(meta, btn);
      archivedChatsList.append(item);
    }
  } catch {
    if (req === archivedChatsRequest) archivedChatsStatus.textContent = 'Could not load archived chats.';
  }
}
refreshArchivedChatsBtn?.addEventListener('click', () => void refreshArchivedChats());

async function libraryMutation(invoke, actionHandle) {
  busy = true;
  controls();
  try {
    const result = await invoke();
    if (result.status === 'canceled') return;
    if (result.status === 'done' || result.status === 'partial') {
      await loadSessions();
      if (!settingsView.hidden) void refreshArchivedChats();
    }
    sessionNavigator.showActionResult(result.message, result.status !== 'done');
  } catch {
    sessionNavigator.showActionResult('Could not complete the saved chat operation. Refresh sessions before retrying.', true);
  } finally {
    busy = false;
    controls();
    if (actionHandle) sessionNavigator.focusAction(actionHandle);
  }
}

const CUSTOM_WORKSPACES_KEY = 'omp-desktop:custom-workspaces';
function loadCustomWorkspaces() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(CUSTOM_WORKSPACES_KEY) || '[]');
    return Array.isArray(raw) ? [...new Set(raw.filter(p => typeof p === 'string' && p.startsWith('/')))] : [];
  } catch { return []; }
}
function saveCustomWorkspaces(list) {
  try { window.localStorage.setItem(CUSTOM_WORKSPACES_KEY, JSON.stringify(list)); } catch { /* ignore */ }
}
function renderCustomWorkspaces() {
  const activeCwd = selected?.cwd || project;
  const more = Boolean(nextCursor);
  for (const dir of loadCustomWorkspaces()) {
    sessionNavigator.ensureWorkspace(dir, activeCwd, {
      emptyMessage: more ? 'No chats among loaded sessions. Click Load more to check older chats.' : undefined,
      onRemove: target => {
        saveCustomWorkspaces(loadCustomWorkspaces().filter(item => item !== target));
        void loadSessions();
      },
    });
  }
}
document.getElementById('add-workspace')?.addEventListener('click', async () => {
  const picked = await window.ompDesktop.chooseProject();
  if (picked?.status !== 'selected' || !picked.path) return;
  const list = loadCustomWorkspaces();
  if (!list.includes(picked.path)) {
    list.unshift(picked.path);
    saveCustomWorkspaces(list);
  }
  sessionNavigator.ensureWorkspace(picked.path, selected?.cwd || project, {
    onRemove: target => {
      saveCustomWorkspaces(loadCustomWorkspaces().filter(item => item !== target));
      void loadSessions();
    },
  });
});

function setSelected(row, problem = '') {
  if (row?.id !== selected?.id) {
    selectionActions.dismiss({ clearSelection: true });
    advisorOverriddenForChat = false;
    advisorState = { enabled: profileAdvisorEnabled, noModel: false };
    queuedModeAction = null;
    renderAdvisorChip();
    sideChatPanel.reset();
  }
  if (row?.id !== selected?.id || problem || row?.unavailableReason) savedContext = undefined;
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

async function loadSessions(cursor, { background = false } = {}) {
  const refresh = cursor === undefined;
  const target = selected;
  // Background window announcements refresh rows, not an already-verified
  // preview. Explicit refresh still invalidates the handle before reading.
  const keepPreview = background && highlightedHandle && highlightedHandle === target?.handle && !selectionProblem;
  const checkSelection = refresh && !connected && Boolean(target) && !keepPreview;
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
    const seenIds = new Set();
    const customProjects = new Set(loadCustomWorkspaces().map(dir => dir.replace(/\/+$/, '')));
    const seenProjects = new Set();
    let pages = 0;
    do {
      const usageScope = subscriptionUsage.selectionKey();
      const readPage = () => window.ompDesktop.listSessions({ profile: currentProfile(), cursor });
      const result = checkSelection && !target.handle
        ? await sessionLoadStatus.track('Locating saved chat…', readPage) : await readPage();
      if (revision !== catalogRevision) return;
      nextCursor = undefined;
      if (result.status !== 'ready') {
        const message = result.message || 'Session metadata unavailable.';
        sessionNavigator.setStatus(message);
        if (refresh && target?.handle && target === selected) setSelected(target, message);
        return;
      }
      subscriptionUsage.scopeReady(usageScope);
      primeProvidersForSelection(usageScope);
      sessionNavigator.setPinsAvailable(result.pinsAvailable);
      for (const row of result.sessions) {
        seenIds.add(row.id);
        if (row.cwd) seenProjects.add(row.cwd.replace(/\/+$/, ''));
        sessionNavigator.addRow(row, selected?.cwd || project);
        // Never adopt a same-ID replacement for a catalog selection. Only a
        // newly materialized OMP identity lacks a previously pinned handle.
        if (target && (target.handle ? target.handle === row.handle :
          !row.unavailableReason && row.id === target.id && row.cwd === target.cwd)) match = row;
      }
      pages++;
      cursor = nextCursor = result.nextCursor;
      const missingBusy = latestBusyIds.size > 0 && [...latestBusyIds].some(id => !seenIds.has(id));
      if (!refresh || !cursor) break;
      const needTarget = Boolean(target?.id && target === selected && !match);
      const missingCustom = [...customProjects].some(dir => !seenProjects.has(dir));
      // Custom workspace folders have no separate query; keep reading pages
      // until their chats appear instead of falsely presenting them as empty.
      if (!needTarget && !(missingBusy && pages < 4) && !(missingCustom && pages < 8)) break;
    } while (true);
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
    sessionNavigator.showCount(Boolean(nextCursor));
    renderCustomWorkspaces();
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

let lastReportedBusy = false, lastReportedConnected = false, lastReportedSessionId = '', lastReportedTitle = '', lastLiveReplyText = '';
chatMode.addEventListener('change', controls);

cancelSwitch.addEventListener('click', () => discardDialog.close('cancel'));
discardSwitch.addEventListener('click', () => discardDialog.close('discard'));

function hasDraft() {
  return Boolean(composerSkill.name() || promptText.value || imageComposer.count() || imageComposer.busy());
}

let discardDecision;
function confirmDiscard() {
  if (!hasDraft()) return true;
  if (discardDecision) return discardDecision;
  const decision = new Promise(resolve => {
    discardDialog.returnValue = 'cancel';
    const closed = () => resolve(discardDialog.returnValue === 'discard');
    discardDialog.addEventListener('close', closed, { once: true });
    try {
      if (!discardDialog.open) discardDialog.showModal();
      cancelSwitch.focus();
    } catch {
      discardDialog.removeEventListener('close', closed);
      resolve(false);
    }
  });
  discardDecision = decision.finally(() => { discardDecision = undefined; });
  return discardDecision;
}


function clearConversation() {
  activeMode = 'tools';
  activeGoalObjective = '';
  activeGoal = null;
  pendingGoalDraft = null;
  guidedGoalInterviewActive = false;
  goalBudgetInline.value = '';
  goalCard.clear();
  interactive = false;
  planCard.clear();
  subagentsView.setScope(undefined, false);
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
  document.getElementById('connection-session').textContent = '';
  for (const value of connectionDetails.querySelectorAll('dd')) value.textContent = '';
  beginSettlementEpoch();
  turnBusy = accepting = admitting = aborting = backgroundSubagentsBusy = false;
  pendingPlanLabel = '';
  queuedModeAction = null;
  compaction = savedContext = undefined;
  dailyWire = dialogWaiting = queueReady = false;
  retryOffer = false;
  savedRetryEntry = undefined;
  highlightedHandle = pendingSendTo = undefined;
  pendingOptimisticUser = null;
  todoCard.clear();
  chatFind.hide();
  sessionInfo.setPreview(undefined);
  installHistory([]);
  pendingDraftKey = undefined;
  resetResearchState();
}

function resetSelection() {
  sessionLoadStatus.clear();
  highlightedHandle = undefined;
  clearSessionList();
  clearConversation();
  unfiledPreview = false;
  switchDraft(undefined);
  setSelected(undefined);
  void window.ompDesktop.clearSessionSelection();
  setPanelScope({});
  turnPreview.hidden = true;
  connectionStatus.className = '';
  connectionStatus.textContent = 'Start a new chat or open a saved conversation.';
}

document.getElementById('open-workspace-settings').addEventListener('click', event => {
  void openSettings('workspace', event.currentTarget);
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
    chatMode.value = 'tools';
    profileMode.value = 'inherited';
    profileName.value = '';
    profileNameField.hidden = true;
    rememberScope();
  }
  resetSelection();
  cliReady = result.status === 'ready';
  if (cliReady) void refreshProfileAdvisor();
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

async function openProjectScope(startChat) {
  if (!cliReady || !project) return;
  if (startChat) {
    if (!cliSupports('19.4.7')) {
      void navigate();
      void loadSessions();
      return;
    }
    const targetScope = draftScope(), targetSelection = selected;
    const result = await sessionLoadStatus.track('Checking session and model setup…', () =>
      window.ompDesktop.startupEligibility({ profile: currentProfile() }))
      .catch(() => ({ status: 'unknown', modelAvailable: null }));
    if (targetScope !== draftScope() || targetSelection !== selected || connected || setupPurpose) return;
    if (result.status === 'ready') void navigate();
    else {
      showFirstRun(true);
      document.getElementById('first-run-scope').textContent = `${projectFolder.textContent} · ${currentProfile().mode === 'named' ? currentProfile().name : currentProfile().mode}`;
      firstRunStatus.textContent = result.status === 'unknown' ?
        'OMP setup status could not be verified. Choose setup or continue with your existing configuration.' :
        result.modelAvailable === false ? 'No usable default model is selected. Configure a provider before sending.' :
          'OMP setup has applicable steps for this profile; OMP will choose which scenes to show.';
      document.getElementById('first-run-setup').focus();
    }
  }
  void loadSessions();
}

async function runCli(action) {
  if (busy) return;
  busy = true;
  controls();
  const previous = statusText.textContent;
  statusText.textContent = 'Checking omp…';
  let autoConnect, target;
  try {
    if (!await confirmDiscard()) { statusText.textContent = previous; return; }
    target = await window.ompDesktop.navigationTarget().catch(() => null);
    const result = await action();
    if (result.status === 'canceled') { statusText.textContent = previous; return; }
    if (target?.profile) {
      profileMode.value = target.profile.mode;
      profileName.value = target.profile.name || '';
      profileNameField.hidden = profileMode.value !== 'named';
      rememberScope();
    }
    showCli(target ? { ...result, project: target.cwd, autoConnect: false } : result);
    document.getElementById('return-to-other-chat').hidden = !target?.canReturn;
    autoConnect = target ? false : result.autoConnect;
    if (target?.id) setSelected({ id: target.id, cwd: target.cwd, title: 'Opening chat…' });
  } catch {
    showCli({ status: 'error', message: 'Could not check the CLI. Try again.' });
  } finally {
    busy = false;
    controls();
  }
  if (target?.assistantBootstrap) {
    if (target.assistantBootstrap.kind === 'new' && !target.id) {
      void window.ompDesktop.assistantReady?.();
      return;
    }
    await loadSessions();
    if (target.id && selected?.handle) {
      await openPreview(selected);
    }
    void window.ompDesktop.assistantReady?.();
    return;
  }
  if (target?.newChat) {
    await navigate(undefined, undefined, undefined, undefined, true);
    void loadSessions();
    void window.ompDesktop.assistantReady?.();
    return;
  }
  await openProjectScope(autoConnect);
  void window.ompDesktop.assistantReady?.();
}

rescan.addEventListener('click', () => runCli(() => window.ompDesktop.detect()));
locate.addEventListener('click', () => runCli(() => window.ompDesktop.locate()));
document.getElementById('official-install-help').addEventListener('click', event => {
  event.preventDefault();
  void window.ompDesktop.openChatLink('https://omp.sh/docs/install');
});
document.getElementById('first-run-existing').addEventListener('click', () => {
  showFirstRun(false);
  void navigate();
});
document.getElementById('first-run-setup').addEventListener('click', async () => {
  const setup = document.getElementById('first-run-setup');
  setup.disabled = true;
  setupPurpose = 'starting';
  controls();
  firstRunStatus.textContent = 'Opening OMP setup in this window…';
  try {
    const result = await window.ompDesktop.startSetup({ profile: currentProfile() });
    if (result.status !== 'ready') firstRunStatus.textContent = result.message || 'OMP setup could not start.';
    else {
      setupPurpose = 'first-run';
      showFirstRun(false);
      const close = document.getElementById('close-interactive-view');
      close.dataset.setup = 'true';
      close.textContent = 'Cancel setup';
      close.hidden = false;
    }
  } catch { firstRunStatus.textContent = 'OMP setup could not start.'; }
  finally {
    if (setupPurpose === 'starting') setupPurpose = undefined;
    setup.disabled = false;
    controls();
  }
});
async function reopenSetup(kind) {
  if (busy || connected || !cliReady || setupPurpose) return;
  closeFullSettings();
  setupPurpose = 'starting';
  controls();
  let result;
  try { result = await window.ompDesktop.startSetup({ profile: currentProfile(), ...(kind === 'providers' && { kind }) }); }
  catch { result = { status: 'unavailable', message: 'OMP could not open this interactive setup.' }; }
  if (result.status !== 'ready') {
    setupPurpose = undefined;
    controls();
    connectionStatus.className = 'error';
    connectionStatus.textContent = result.message || 'OMP could not open this interactive setup.';
    return;
  }
  if (kind === 'providers' && !firstRun.hidden) {
    providerFromFirstRun = true;
    showFirstRun(false);
  }
  setupPurpose = kind || 'manual';
  controls();
  const hint = document.getElementById('interactive-hint');
  hint.hidden = kind !== 'providers';
  hint.textContent = kind === 'providers' ? 'Type /providers in OMP to sign in.' : '';
  const close = document.getElementById('close-interactive-view');
  close.dataset.setup = 'true';
  close.textContent = kind === 'providers' ? 'Close provider sign-in' : 'Cancel setup';
  close.hidden = false;
}
document.getElementById('run-setup-again').addEventListener('click', () => void reopenSetup());
document.getElementById('open-provider-signin').addEventListener('click', () => void reopenSetup('providers'));
document.getElementById('first-run-provider').addEventListener('click', () => void reopenSetup('providers'));
window.ompDesktop.onSetupClosed(async () => {
  const purpose = setupPurpose;
  setupPurpose = undefined;
  document.getElementById('interactive-hint').hidden = true;
  document.getElementById('close-interactive-view').hidden = true;
  auditPanel.refresh();
  if (!cliReady || !project) return;
  if (providerFromFirstRun) {
    providerFromFirstRun = false;
    showFirstRun(true);
    firstRunStatus.textContent = 'Provider sign-in closed. Choose Use existing configuration to retry OMP.';
    return;
  }
  if (purpose !== 'first-run') {
    connectionStatus.textContent = purpose === 'providers' ?
      'Provider sign-in closed. Changes saved by OMP apply to your selected profile.' :
      'OMP setup closed. Changes saved by OMP remain in your selected profile.';
    return;
  }
  const result = await window.ompDesktop.startupEligibility({ profile: currentProfile() })
    .catch(() => ({ status: 'unknown', modelAvailable: null }));
  if (result.status === 'ready') {
    showFirstRun(false);
    void navigate();
  } else {
    showFirstRun(true);
    firstRunStatus.textContent = result.status === 'unknown' ?
      'OMP setup ended. Verify this profile before starting a chat.' :
      'OMP setup ended. Configure a usable default model or continue with the current configuration.';
  }
});
document.getElementById('close-interactive-view').addEventListener('click', async () => {
  const button = document.getElementById('close-interactive-view');
  button.disabled = true;
  const result = button.dataset.setup === 'true' ?
    await window.ompDesktop.stopSetup() : await window.ompDesktop.hideInteractive(owner);
  button.hidden = true;
  document.getElementById('interactive-hint').hidden = true;
  button.disabled = false;
  button.dataset.setup = '';
  if (result.status === 'closed') {
    if (providerFromFirstRun) {
      providerFromFirstRun = false;
      showFirstRun(true);
      firstRunStatus.textContent = 'Provider sign-in canceled. Choices already saved by OMP remain.';
    } else if (setupPurpose === 'first-run') {
      showFirstRun(true);
      firstRunStatus.textContent = 'Setup was canceled. Choices already saved by OMP remain in this profile.';
    } else connectionStatus.textContent = 'OMP interactive setup closed; choices already saved by OMP remain.';
    setupPurpose = undefined;
  }
  if (!firstRun.hidden) document.getElementById('first-run-setup').focus();
  else if (connected && !promptText.disabled) promptText.focus();
  else chatTitle.focus();
});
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

async function bindWorkspaceTabs() {
  const scope = workspaceScope;
  if (!scope) return;
  const revision = ++workspaceBinding;
  workspacePanels.suspend();
  let result;
  try { result = await window.ompDesktop.workspaceTabState('handle' in scope ? { handle: scope.handle } : {}); }
  catch { result = { status: 'unavailable' }; }
  if (revision !== workspaceBinding) return;
  if (result.workspaceKey && result.workspaceKey !== scope.workspaceKey) {
    scope.workspaceKey = result.workspaceKey;
    bindSubagentScope(scope, Boolean(scope.handle));
  }
  workspacePanels.bind(result);
  if (result.restoredBrowser && workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
}

function setPanelScope(scope) {
  clearChatImagePreviews();
  fileMentions.invalidate();
  // A chat without a host-validated handle is unavailable, never a request to use Settings.
  const sessionId = selected?.id || document.getElementById('connection-session').textContent || undefined;
  const panelScope = { ...scope, sessionId, ...(connected && writerPanelHandle && { owner }) };
  workspacePanels.setScope(panelScope, Boolean('handle' in scope ? scope.handle : project));
  workspaceScope = panelScope;
  void bindWorkspaceTabs();
  const key = JSON.stringify([sessionId, currentProfile(), selected?.cwd || writerProject || project]);
  if (key !== activityScopeKey) {
    activityScopeKey = key;
    const cwd = selected?.cwd || writerProject || project;
    activitySummary = { project: cwd?.split('/').filter(Boolean).pop() || undefined };
  }
  if (!scope.handle) Object.assign(activitySummary, { branch: undefined, changedFiles: undefined, additions: undefined, deletions: undefined });
  subagentsView.updateSummary(activitySummary);
  refreshActivityGit();
  controls();
}

function unbindUnavailableChat() {
  highlightedHandle = writerPanelHandle = undefined;
  setPanelScope({ handle: undefined });
}

function renderUserMessageBody(container, text) {
  const raw = typeof text === 'string' ? text : '';
  const extracted = typeof window.extractAttachedFilesFromText === 'function'
    ? window.extractAttachedFilesFromText(raw)
    : { text: raw, files: [] };
  const source = extracted.text;
  const pattern = /(^|\s)\/skill:([^\s\p{C}/\\]+(?:\/[^\s\p{C}/\\]+)?)/giu;
  let lastIndex = 0;
  let match;
  let found = false;
  while ((match = pattern.exec(source))) {
    found = true;
    const prefix = match[1];
    const name = match[2];
    const start = match.index + prefix.length;
    if (start > lastIndex) {
      container.append(document.createTextNode(source.slice(lastIndex, start)));
    }
    const badge = document.createElement('span');
    badge.className = 'user-skill-badge';
    badge.title = `/skill:${name}`;
    const label = name.replace(/[-_]+/gu, ' ').replace(/(^|[\s/])\p{L}/gu, letter => letter.toUpperCase());
    badge.append(explorerIcon('skill'), document.createTextNode(label));
    container.append(badge);
    lastIndex = pattern.lastIndex;
    // Consume one trailing space after the skill pill so spacing looks natural.
    if (source[lastIndex] === ' ') lastIndex += 1;
  }
  if (!found) {
    if (source) container.textContent = source;
  } else if (lastIndex < source.length) {
    container.append(document.createTextNode(source.slice(lastIndex)));
  }
  if (extracted.files.length) {
    imageComposer.renderSentFiles(container, extracted.files);
  }
}

function addTurnMessage(label, text = '', target = turns) {
  const item = document.createElement('li');
  item.tabIndex = 0;
  item.dataset.role = label === 'You' ? 'user' : label === 'OMP' ? 'assistant' : 'notice';
  if (label === 'OMP') item.dataset.reply = '';
  const title = document.createElement('strong');
  title.textContent = label;
  const content = document.createElement('div');
  content.className = 'message-body';
  if (label === 'You' && text) renderUserMessageBody(content, text);
  else content.textContent = text;
  item.append(title, content);
  target.append(item);
  return content;
}

function appendTurnErrorCard(message, { at, target = turns } = {}) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) return null;
  const last = turns.lastElementChild;
  if (last?.classList.contains('turn-error-card') && last.dataset.errorText === text) return last;
  const item = document.createElement('li');
  item.className = 'turn-error-card';
  item.dataset.role = 'error';
  item.dataset.errorText = text;
  item.setAttribute('role', 'alert');
  if (Number.isFinite(at)) item.dataset.at = String(at);
  const head = document.createElement('div');
  head.className = 'turn-error-head';
  const badge = document.createElement('span');
  badge.className = 'turn-error-badge';
  badge.textContent = 'Error';
  head.append(badge);
  const body = document.createElement('div');
  body.className = 'turn-error-body';
  body.textContent = text;
  item.append(head, body);
  target.append(item);
  return item;
}

function appendContextDivider(text, entry, target = turns) {
  const item = document.createElement('li');
  item.className = 'context-divider';
  item.dataset.role = 'compaction';
  if (entry?.text) {
    const details = document.createElement('details'), summary = document.createElement('summary');
    summary.className = 'context-divider-line';
    summary.append(explorerText('', text));
    details.append(summary, explorerText('message-body', entry.text));
    item.append(details);
  } else {
    item.append(explorerText('context-divider-line', text));
    if (!entry) item.setAttribute('role', 'status');
  }
  target.append(item);
  return item;
}

const compactionLabels = new Map([
  ['remote', 'Remote-compacted'], ['soft', 'Soft-compacted'], ['handoff', 'Handed off'],
  ['snapcompact', 'Snap-compacted'], ['shake', 'Shaken'],
]);
function compactedLabel({ method, tokensBefore, tokensAfter }) {
  const label = compactionLabels.get(method) || 'Context compacted';
  return tokensBefore > 0 && tokensAfter !== undefined ?
    `${label} · ${compactUsageNumber(tokensBefore)} → ${compactUsageNumber(tokensAfter)} tokens` : label;
}
function renderPlanReceipt(content, receipt) {
  if (receipt.kind === 'preview') {
    const details = document.createElement('details');
    details.className = 'plan-receipt-details';
    const summary = document.createElement('summary');
    const [heading, ...body] = receipt.content.split('\n');
    const title = document.createElement('strong');
    title.textContent = heading.replace(/^# Plan review: /u, '');
    const excerpt = document.createElement('span');
    excerpt.textContent = body.find(line => line.trim() && !line.startsWith('#'))?.slice(0, 220) || 'Read reviewed plan';
    summary.append(title, excerpt);
    const markdown = document.createElement('div');
    markdown.className = 'message-body';
    window.renderMessageText(markdown, body.join('\n').trimStart());
    details.append(summary, markdown);
    content.replaceChildren(details);
  } else content.textContent = receipt.content;
}
function renderAdvisorNotes(content, notes) {
  const row = content.parentElement;
  row.dataset.role = 'advisor';
  row.firstElementChild.remove();
  const card = document.createElement('section');
  card.className = 'tool-card advisor-card';
  card.setAttribute('aria-label', 'Advisor feedback');
  const header = document.createElement('header');
  header.className = 'tool-card-summary';
  const glyph = explorerText('advisor-glyph', '✦');
  glyph.setAttribute('aria-hidden', 'true');
  header.append(glyph, explorerText('tool-card-name', 'Advisor'),
    explorerText('advisor-card-count', `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`));
  card.append(header);
  for (const note of notes) {
    const item = document.createElement('div');
    item.className = 'advisor-note';
    const severity = explorerText('tool-card-state advisor-note-severity', note.severity || 'note');
    severity.dataset.severity = note.severity || 'note';
    item.append(severity);
    if (note.advisor) item.append(explorerText('advisor-card-count', ` ${note.advisor}`));
    const body = document.createElement('p');
    body.className = 'advisor-note-body';
    body.textContent = note.note;
    item.append(body);
    card.append(item);
  }
  content.replaceChildren(card);
}
turnPreview.addEventListener('click', async event => {
  const projectLink = event.target.closest?.('a.project-html-link[data-project-html-url]');
  if (projectLink) {
    event.preventDefault();
    const target = projectLink.dataset.projectHtmlUrl;
    const handle = connected ? writerPanelHandle : highlightedHandle || selected?.handle;
    let result;
    try {
      result = await window.ompDesktop.openGeneratedHtml({ ...(handle && { handle }), target });
    } catch { result = { status: 'error' }; }
    if (!projectLink.isConnected || projectLink.dataset.projectHtmlUrl !== target) return;
    if (result.status === 'ready') {
      if (result.url) {
        if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
        workspacePanels.openBrowser(result.url);
      }
      return;
    }
    let status = projectLink.nextElementSibling;
    if (!status?.classList.contains('chat-link-status')) {
      status = document.createElement('span');
      status.className = 'chat-link-status';
      status.setAttribute('role', 'status');
      projectLink.after(status);
    }
    status.textContent = result.message || 'Could not open this project page.';
    return;
  }
  const link = event.target.closest?.('a.chat-link[data-external-url]');
  if (!link) return;
  event.preventDefault();
  const url = link.dataset.externalUrl;
  let target = 'embedded';
  try {
    const prefs = await window.ompDesktop.getBrowserPrefs?.();
    const parsed = new URL(url);
    const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname.toLowerCase());
    target = isLocal ? (prefs?.localLinkTarget || 'embedded') : (prefs?.webLinkTarget || 'embedded');
  } catch {}
  if (target === 'external') {
    void window.ompDesktop.openChatLink(url);
    return;
  }
  if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
  workspacePanels.openBrowser(url);
});

async function copyDomImageToClipboard(img) {
  if (!img || !img.src) return;
  try {
    let data;
    const prefix = 'data:image/png;base64,';
    if (img.src.startsWith(prefix)) data = img.src.slice(prefix.length);
    else {
      const width = img.naturalWidth, height = img.naturalHeight;
      if (!width || !height || width * height > 16 * 1024 * 1024) return;
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      const uri = canvas.toDataURL('image/png');
      if (!uri.startsWith(prefix)) return;
      data = uri.slice(prefix.length);
    }
    const result = await window.ompDesktop.copyChatImage({ data });
    const status = document.getElementById('clipboard-status');
    status.textContent = result?.status === 'done' ? 'Copied image.' : 'Could not copy image.';
  } catch {
    document.getElementById('clipboard-status').textContent = 'Could not copy image.';
  }
}

document.addEventListener('contextmenu', async event => {
  if (event.defaultPrevented) return;
  if (typeof window.ompDesktop?.showContextMenu !== 'function') return;
  const target = event.target;
  if (!(target instanceof Element)) return;

  const link = target.closest('a.chat-link[data-external-url]');
  if (link) {
    event.preventDefault();
    const url = link.dataset.externalUrl;
    const res = await window.ompDesktop.showContextMenu({ kind: 'link', url });
    if (res?.action === 'open-embedded') {
      if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
      workspacePanels.openBrowser(url);
    } else if (res?.action === 'open-external') {
      void window.ompDesktop.openChatLink(url);
    }
    return;
  }

  const htmlLink = target.closest('a.project-html-link[data-project-html-url]');
  if (htmlLink) {
    event.preventDefault();
    const res = await window.ompDesktop.showContextMenu({ kind: 'project-html', path: htmlLink.dataset.projectHtmlUrl });
    if (res?.action === 'open-embedded') htmlLink.click();
    else if (res?.action === 'reveal-in-explorer') {
      const handle = connected ? writerPanelHandle : highlightedHandle || selected?.handle;
      void window.ompDesktop.revealProjectFile?.({ ...(handle && { handle }), relative: htmlLink.dataset.projectHtmlUrl });
    }
    return;
  }

  const projectFileLink = target.closest('a.project-file-link[data-project-relative], a.project-directory-link[data-project-relative], a.project-image-link[data-project-relative]');
  if (projectFileLink) {
    event.preventDefault();
    const relative = projectFileLink.dataset.projectRelative;
    const handle = projectFileLink.dataset.projectHandle || (connected ? writerPanelHandle : highlightedHandle || selected?.handle);
    const res = await window.ompDesktop.showContextMenu({ kind: 'project-file', path: relative });
    if (res?.action === 'open-files') projectFileLink.click();
    else if (res?.action === 'reveal-in-explorer') {
      void window.ompDesktop.revealProjectFile?.({ ...(handle && { handle }), relative });
    }
    return;
  }

  const img = target.closest('#turns img, #image-full');
  if (img instanceof HTMLImageElement) {
    event.preventDefault();
    const relative = img.dataset.projectRelative;
    const handle = img.dataset.projectHandle || (connected ? writerPanelHandle : highlightedHandle || selected?.handle);
    const res = await window.ompDesktop.showContextMenu({ kind: 'image', canReveal: Boolean(relative) });
    if (res?.action === 'copy-image') {
      void copyDomImageToClipboard(img);
    } else if (res?.action === 'open-image' && img.id !== 'image-full') {
      const btn = img.closest('button');
      if (btn) btn.click();
      else imageComposer.showImage({ uri: img.src, name: img.alt || 'Image', width: img.naturalWidth, height: img.naturalHeight });
    } else if (res?.action === 'reveal-in-explorer' && relative) {
      void window.ompDesktop.revealProjectFile?.({ ...(handle && { handle }), relative });
    }
    return;
  }

  const editable = target.closest('input, textarea, [contenteditable="true"]');
  if (editable) {
    event.preventDefault();
    const hasSelection = (editable.selectionStart !== editable.selectionEnd) || Boolean(window.getSelection()?.toString());
    await window.ompDesktop.showContextMenu({ kind: 'editable', hasSelection });
    return;
  }

  const selection = window.getSelection()?.toString() || '';
  const assistantRow = target.closest('#turns li[data-role="assistant"]');
  if (selection || assistantRow) {
    event.preventDefault();
    const res = await window.ompDesktop.showContextMenu({
      kind: 'message',
      hasSelection: Boolean(selection),
      canCopyReply: Boolean(assistantRow),
    });
    if (res?.action === 'copy-reply' && assistantRow) {
      assistantRow.querySelector('.chat-copy-reply')?.click();
    }
  }
});

let imagePreviewGeneration = 0;
const imagePreviewReleases = new Set();
const imageReleasesByContent = new WeakMap();
let imageContextMenu;
function closeImageContextMenu() {
  imageContextMenu?.remove();
  imageContextMenu = undefined;
}
document.addEventListener('pointerdown', event => {
  if (imageContextMenu && !imageContextMenu.contains(event.target)) closeImageContextMenu();
}, { capture: true });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && imageContextMenu) {
    event.preventDefault();
    closeImageContextMenu();
  }
}, { capture: true });
function openImageContextMenu(event, copy, reveal) {
  closeImageContextMenu();
  const menu = document.createElement('div');
  menu.className = 'image-context-menu';
  menu.setAttribute('role', 'menu');
  const action = document.createElement('button');
  action.type = 'button';
  action.setAttribute('role', 'menuitem');
  action.textContent = 'Copy image';
  action.addEventListener('click', () => { closeImageContextMenu(); void copy(); });
  menu.append(action);
  if (typeof reveal === 'function') {
    const revealBtn = document.createElement('button');
    revealBtn.type = 'button';
    revealBtn.setAttribute('role', 'menuitem');
    revealBtn.textContent = 'Open in file explorer';
    revealBtn.addEventListener('click', () => { closeImageContextMenu(); void reveal(); });
    menu.append(revealBtn);
  }
  document.body.append(menu);
  menu.style.left = `${Math.max(8, Math.min(event.clientX, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(event.clientY, innerHeight - menu.offsetHeight - 8))}px`;
  imageContextMenu = menu;
  action.focus();
}
function clearChatImagePreviews() {
  closeImageContextMenu();
  imagePreviewGeneration++;
  for (const release of imagePreviewReleases) release();
  imagePreviewReleases.clear();
}

function projectImagesForReply(content) {
  let openers;
  const currentHandle = () => connected ? writerPanelHandle : highlightedHandle || selected?.handle;
  const chatId = selected?.id, key = draftKey;
  function offer(relative, temporary) {
    const name = temporary ? relative.split('/').at(-1) : relative;
    const description = temporary ? 'Generated image' : 'Current project image';
    const region = document.createElement('figure');
    region.className = 'project-image-offer';
    const view = document.createElement('button');
    view.type = 'button';
    view.className = 'project-image-view';
    view.setAttribute('aria-label', `Open ${name} at full size`);
    view.hidden = true;
    const caption = document.createElement('figcaption');
    caption.textContent = `${description} · ${name}`;
    const status = document.createElement('span');
    status.className = 'project-image-status';
    status.setAttribute('role', 'status');
    status.textContent = 'Loading image…';
    const unavailable = temporary ? 'This generated image is no longer available.' :
      'Project image unavailable. Refresh the chat and try again.';
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'project-image-retry';
    retry.textContent = 'Retry image';
    retry.hidden = true;
    region.append(view, caption, status, retry);
    content.parentElement.append(region);
    let serial = 0, picture, observer;
    const sameChat = () => selected?.id === chatId && draftKey === key;
    const release = () => {
      serial++;
      observer?.disconnect();
      view.replaceChildren();
      view.hidden = true;
      picture = undefined;
      status.textContent = '';
      retry.hidden = !region.isConnected;
    };
    imagePreviewReleases.add(release);
    if (!imageReleasesByContent.has(content)) imageReleasesByContent.set(content, []);
    imageReleasesByContent.get(content).push(release);
    async function load() {
      release();
      const handle = currentHandle(), generation = imagePreviewGeneration, request = serial;
      if (!handle || !sameChat()) {
        status.textContent = unavailable;
        return;
      }
      retry.hidden = true;
      status.textContent = 'Loading image…';
      const valid = () => request === serial && generation === imagePreviewGeneration &&
        region.isConnected && sameChat() && handle === currentHandle();
      let response;
      try { response = await window.ompDesktop.previewChatImage({ handle, relative }); }
      catch { response = { status: 'error' }; }
      if (!valid()) return;
      if (response?.status !== 'ready' || !['image/png', 'image/jpeg', 'image/webp'].includes(response.mimeType) ||
          typeof response.data !== 'string') {
        status.textContent = unavailable;
        retry.hidden = false;
        return;
      }
      const decoded = new Image();
      decoded.src = `data:${response.mimeType};base64,${response.data}`;
      decoded.alt = `${description}: ${name}`;
      try { await decoded.decode(); } catch {
        if (valid()) {
          status.textContent = 'Could not decode the project image.';
          retry.hidden = false;
        }
        return;
      }
      if (!valid()) return;
      decoded.classList.toggle('pixel-preview', decoded.naturalWidth <= 32 && decoded.naturalHeight <= 32);
      if (!temporary) {
        decoded.dataset.projectRelative = relative;
        decoded.dataset.projectHandle = handle;
      }
      const genPrompt = extractImageGenerationPrompt(relative, region);
      if (genPrompt) decoded.dataset.generationPrompt = genPrompt;
      picture = decoded;
      view.append(decoded);
      view.hidden = false;
      status.textContent = '';
      const shortName = relative.split('/').pop() || relative;
      publishActivitySummary({
        results: recentActivity('results', [{
          label: `Image · ${shortName}`,
          target: region,
          onOpen: () => void open(),
        }]),
      });
    }
    async function open() {
      if (!region.isConnected || !sameChat()) return;
      if (!picture) await load();
      if (picture) {
        const prompt = picture.dataset.generationPrompt || extractImageGenerationPrompt(relative, region);
        if (prompt) picture.dataset.generationPrompt = prompt;
        const item = { uri: picture.src, name: `${description}: ${name}`,
          width: picture.naturalWidth, height: picture.naturalHeight, prompt };
        const { gallery, index } = collectGeneratedGallery(picture);
        if (gallery.length > 1) imageComposer.showImage(item, { gallery, index });
        else imageComposer.showImage(item);
      }
      else if (region.isConnected) region.scrollIntoView({ block: 'nearest' });
    }
    view.addEventListener('click', open);
    openers.set(relative, open);
    if (!temporary) view.addEventListener('contextmenu', event => {
      if (!picture) return;
      event.preventDefault();
      const selectedPicture = picture, handle = currentHandle(), generation = imagePreviewGeneration, request = serial;
      openImageContextMenu(event, async () => {
        if (!handle || !sameChat() || picture !== selectedPicture || generation !== imagePreviewGeneration) return;
        let data, sourceData;
        try {
          const prefix = 'data:image/png;base64,';
          if (selectedPicture.src.startsWith(prefix)) data = selectedPicture.src.slice(prefix.length);
          else {
            const width = selectedPicture.naturalWidth, height = selectedPicture.naturalHeight;
            if (!width || !height || width * height > 16 * 1024 * 1024) throw new Error();
            const canvas = document.createElement('canvas');
            canvas.width = width; canvas.height = height;
            const context = canvas.getContext('2d');
            if (!context) throw new Error();
            context.drawImage(selectedPicture, 0, 0);
            const uri = canvas.toDataURL('image/png');
            if (!uri.startsWith(prefix)) throw new Error();
            data = uri.slice(prefix.length);
            sourceData = selectedPicture.src.slice(selectedPicture.src.indexOf(',') + 1);
          }
          if (data.length > Math.ceil(8 * 1024 * 1024 / 3) * 4) throw new Error();
        } catch {
          if (picture === selectedPicture) status.textContent = 'Could not copy this image.';
          return;
        }
        let result;
        try { result = await window.ompDesktop.copyChatImage({ handle, relative, data, ...(sourceData && { sourceData }) }); }
        catch { result = { status: 'unavailable' }; }
        if (request !== serial || generation !== imagePreviewGeneration || !region.isConnected ||
            picture !== selectedPicture || !sameChat() || handle !== currentHandle()) return;
        status.textContent = result.status === 'done' ? 'Image copied.' : 'Image is no longer available.';
      }, async () => {
        if (!handle || !sameChat() || !region.isConnected) return;
        await window.ompDesktop.revealProjectFile?.({ handle, relative });
      });
    });
    retry.addEventListener('click', () => { void load(); });
    observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) void load();
    }, { root: turns, rootMargin: '120px 0px' });
    observer.observe(region);
  }
  return (destination, label, standalone) => {
    if (!destination || destination.length > 2048 || !/\.(?:png|jpe?g|webp)$/iu.test(destination) ||
        /%2f|%5c/iu.test(destination)) return null;
    let path;
    try { path = decodeURIComponent(destination.replace(/^\.\//u, '')); } catch { return null; }
    if (/[\\?#\p{C}]/u.test(path)) return null;
    const temporary = /^sandbox:\/(?:[^/]+\/)*omp-image-[a-f0-9]{1,16}\.(?:png|jpg|webp)$/u.test(path);
    if (!temporary && (/^[a-z][a-z\d+.-]*:/iu.test(path) ||
        path.split('/').some(part => !part || part.startsWith('.')))) return null;
    if (temporary && path.slice('sandbox:/'.length).split('/').some(part => part === '.' || part === '..')) return null;
    openers ??= new Map();
    if (!openers.has(path)) {
      if (openers.size >= 4) return null;
      offer(path, temporary);
    }
    if (standalone && !temporary) return document.createDocumentFragment();
    const open = openers.get(path);
    const link = document.createElement('a');
    link.href = '#';
    link.className = 'project-image-link';
    if (!temporary) {
      link.dataset.projectRelative = path;
      const h = currentHandle();
      if (h) link.dataset.projectHandle = h;
    }
    link.textContent = label || path;
    link.title = temporary ? path.split('/').at(-1) : path;
    link.addEventListener('click', event => { event.preventDefault(); void open(); });
    return link;
  };
}

function projectDirectoriesForReply(content) {
  const chatId = selected?.id, key = draftKey;
  const root = selected?.cwd || writerProject || project;
  const handle = connected ? writerPanelHandle : highlightedHandle || selected?.handle;
  if (!handle || typeof root !== 'string' || !root) return null;
  const rootPath = root.replaceAll('\\', '/').replace(/\/+$/u, '') || '/';
  const mentions = new Map();
  const current = () => content.isConnected && selected?.id === chatId && draftKey === key &&
    (connected ? writerPanelHandle : highlightedHandle || selected?.handle) === handle;
  async function resolveMentions() {
    if (!current()) return;
    const result = await window.ompDesktop.projectFiles({ handle, action: 'references', relative: [...mentions.keys()] });
    if (!current() || result?.status !== 'ready') return;
    for (const [paths, directory] of [[result.directories, true], [result.files || [], false]]) {
      for (const relative of paths) for (const { node, label, line, fileCandidate } of mentions.get(relative) || []) {
        if (!node.isConnected || (!directory && !fileCandidate)) continue;
        const link = document.createElement('a');
        link.href = '#';
        link.className = directory ? 'project-directory-link' : 'project-file-link';
        link.dataset.projectRelative = relative;
        link.dataset.projectHandle = handle;
        link.title = 'Open ' + relative + ' in Files';
        link.append(explorerIcon(directory ? 'folder' : 'file'), label);
        link.addEventListener('click', event => {
          event.preventDefault();
          if (!current()) return;
          if (workspaceToggle.getAttribute('aria-expanded') !== 'true') workspaceToggle.click();
          workspacePanels.selectFiles();
          if (directory) filesView.openDirectory(relative);
          else void filesView.openFile(relative, { line });
        });
        node.replaceWith(link);
      }
    }
  }
  return (destination, label, fallback = label, code = false, explicitLink = false) => {
    if (typeof destination !== 'string' || !destination || destination.length > 4096 ||
        /[\u0000-\u001f\u007f?]|%2f|%5c/iu.test(destination)) return null;
    const line = Number((/#L(\d+)(?:-L?\d+)?$/iu.exec(destination) ||
      /:(\d+)(?::\d+)?$/u.exec(destination))?.[1]);
    const stripped = destination.replace(/#[^#]*$/u, '').replace(/:\d+(?::\d+)?$/u, '');
    if (!stripped) return null;
    let candidate;
    try { candidate = decodeURIComponent(stripped).replaceAll('\\', '/').replace(/\/+$/u, ''); }
    catch { return null; }
    if (/[\u0000-\u001f\u007f#]/u.test(candidate) || /^[a-z][a-z\d+.-]*:/iu.test(candidate) && !/^[A-Za-z]:\//u.test(candidate)) return null;
    let relative;
    const absolute = candidate.startsWith('/') || /^[A-Za-z]:\//u.test(candidate);
    if (absolute) {
      if (rootPath === '/') {
        if (!candidate.startsWith('/') || candidate.startsWith('//')) return null;
        relative = candidate.slice(1);
      } else {
        const windows = /^win/iu.test(navigator.platform);
        const compareCandidate = windows ? candidate.toLowerCase() : candidate;
        const compareRoot = windows ? rootPath.toLowerCase() : rootPath;
        if (compareCandidate === compareRoot || !compareCandidate.startsWith(`${compareRoot}/`)) return null;
        relative = candidate.slice(rootPath.length + 1);
      }
    } else relative = candidate.replace(/^(?:\.\/)+/u, '');
    if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..') ||
        /\.(?:html?)$/iu.test(relative)) return null;
    if (!mentions.has(relative) && mentions.size >= 64) return null;
    if (!mentions.size) queueMicrotask(() => { void resolveMentions().catch(() => {}); });
    const node = code ? document.createElement('code') : document.createTextNode(fallback);
    if (code) node.textContent = fallback;
    if (!mentions.has(relative)) mentions.set(relative, []);
    mentions.get(relative).push({ node, label, line, fileCandidate: explicitLink || code || Number.isSafeInteger(line) });
    return node;
  };
}

function recentActivity(key, fresh) {
  const entries = new Map();
  for (const item of [...fresh, ...(activitySummary[key] || [])]) {
    const id = item.key || item.target?.dataset?.externalUrl || (key === 'sources' ? item.label : item.target);
    if (!entries.has(id)) entries.set(id, item);
  }
  return [...entries.values()];
}

function formatMessageTime(ms) {
  if (!Number.isFinite(ms)) return null;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const shortText = sameDay
    ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return { shortText, fullText: d.toLocaleString(), iso: d.toISOString() };
}

function attachMessageFooter(li, text, at) {
  if (!li) return;
  li.querySelector(':scope > .message-footer')?.remove();
  const hasText = typeof text === 'string' && /\S/u.test(text);
  const formatted = formatMessageTime(at);
  if (!hasText && !formatted) return;
  const footer = document.createElement('div');
  footer.className = 'message-footer';
  if (hasText) {
    const copyBtn = window.createChatCopyButton(text, 'reply');
    if (li.dataset.role === 'user') copyBtn.ariaLabel = copyBtn.title = 'Copy message';
    footer.append(copyBtn);
  }
  if (formatted) {
    const time = document.createElement('time');
    time.className = 'message-time';
    time.dateTime = formatted.iso;
    time.title = formatted.fullText;
    time.textContent = formatted.shortText;
    footer.append(time);
  }
  li.append(footer);
}

function finishAssistantMessage(content, text, at, { live = true } = {}) {
  streamingTextNodes.delete(content);
  cancelBrowserReply();
  for (const release of imageReleasesByContent.get(content) || []) {
    release();
    imagePreviewReleases.delete(release);
  }
  imageReleasesByContent.delete(content);
  content.parentElement.querySelector(':scope > .message-footer')?.remove();
  content.parentElement.querySelector('.chat-copy-reply')?.remove();
  for (const offer of content.parentElement.querySelectorAll('.project-image-offer')) offer.remove();
  window.renderMessageText(content, text, projectImagesForReply(content), projectDirectoriesForReply(content));
  if (live) {
    const citations = Array.from(content.querySelectorAll('a.chat-link[data-external-url]'))
      .map(link => ({ label: link.textContent.trim() || link.dataset.siteHost, target: link }));
    const excerpt = text.trim().split('\n', 1)[0];
    if (citations.length || excerpt) publishActivitySummary({
      ...(citations.length && { sources: recentActivity('sources', citations) }),
      ...(excerpt && { results: recentActivity('results', [{ label: excerpt.slice(0, 140), target: content.parentElement }]) }),
    });
  }
  attachMessageFooter(content.parentElement, text, at ?? Number(content.parentElement.dataset.at || Date.now()));
  if (live && connected && typeof text === 'string' && text.trim()) lastLiveReplyText = text.trim();
  if (live && browserFullscreen) syncBrowserReplyPopup({ text, working: false, forceShow: true });
}

function renderAttachments(container, entry, name) {
  if (entry.images?.length) imageComposer.renderSent(container, entry.images.map(image => ({
    uri: `data:${image.mimeType};base64,${image.data}`, name, width: image.width, height: image.height,
  })));
  if (entry.unavailableAttachments) container.append(document.createTextNode('Attachment unavailable.'));
}

const toolView = window.createToolView({
  turns, toolCards, onImage: image => imageComposer.showImage({
    uri: `data:${image.mimeType};base64,${image.data}`, name: 'Tool result image',
    width: image.width, height: image.height,
  }),
});

function finishActivity() {
  for (const card of toolCards.values()) {
    if (['requested', 'running'].includes(card.item.dataset.toolState)) setToolState(card, 'interrupted');
  }
  activity.finish();
  refreshActivityGit();
}

function setToolState(card, state, { attach = false } = {}) {
  card.item.dataset.toolState = state;
  card.update = { ...card.update, state };
  toolView.putTool(card.update);
  if (attach || (!activity.current?.finished && activity.current?.body === card.item.parentElement)) {
    activity.tool(card.update, card.item);
  }
}

function putTool(update, render = null) {
  if (!update?.toolCallId) return;
  const cards = render?.toolCards || toolCards;
  let card = cards.get(update.toolCallId);
  if (!card) {
    const item = document.createElement('li');
    item.tabIndex = -1;
    item.dataset.reply = '';
    item.dataset.toolCallId = update.toolCallId;
    item.dataset.toolName = update.name;
    cards.set(update.toolCallId, card = { item });
  }
  card.update = update;
  const hostActivity = render?.activity || activity;
  if (render) {
    card.item.dataset.toolState = update.state;
    render.toolView.putTool(update);
    hostActivity.tool(update, card.item);
  } else {
    setToolState(card, update.state, { attach: true });
  }
  if (!render?.historical) reportedChanges.update(update);
  if (update.images?.length && update.name === 'generate_image') {
    hostActivity.generated(update.images, `tool:${update.toolCallId}`);
    {
      const genPrompt = update.primaryTarget?.trim() || parsePromptFromToolText(update.resultText || '');
      const container = render?.target || turns;
      if (genPrompt) {
        for (const img of container.querySelectorAll('img[data-generated-image="true"]:not([data-generation-prompt])')) {
          img.dataset.generationPrompt = genPrompt;
        }
      }
      const imageResults = update.images
        .filter(img => ['image/png', 'image/jpeg', 'image/webp'].includes(img?.mimeType) && typeof img.data === 'string')
        .map((img, idx) => {
          const item = {
            uri: `data:${img.mimeType};base64,${img.data}`,
            name: `Generated image ${idx + 1}`,
            width: img.width,
            height: img.height,
            prompt: genPrompt,
          };
          const shortLabel = genPrompt ? `Image · ${genPrompt.slice(0, 72)}` : `Image · Generated image ${idx + 1}`;
          return {
            label: shortLabel,
            key: update.toolCallId + ':image:' + idx,
            target: card.item,
            onOpen: () => imageComposer.showImage(item),
          };
        });
      if (imageResults.length && !render?.historical) publishActivitySummary({ results: recentActivity('results', imageResults) });
    }
  }
  if (!['completed', 'denied', 'failed'].includes(update.state)) return;
  if (!render?.historical && connected && ['edit', 'write', 'bash', 'apply_patch'].includes(update.name)) refreshActivityGit();
  const withReference = (key, label) => recentActivity(key, [{ label, target: card.item }]);
  const refs = {};
  if (update.name === 'read' && update.state === 'completed' && update.primaryTarget)
    refs.sources = withReference('sources', update.primaryTarget);
  const preview = update.resultText?.trim().split('\n', 1)[0] ||
    (update.images?.length ? `${update.images.length} image${update.images.length === 1 ? '' : 's'}` : '');
  if (preview) refs.results = withReference('results', `${update.name} · ${preview.slice(0, 140)}`);
  if ((refs.sources || refs.results) && !render?.historical) publishActivitySummary(refs);
}

function renderChildOutcomes(children, targetActivity = activity) {
  if (!children?.length) return;
  const row = document.createElement('li');
  row.className = 'subagent-feed-event';
  row.dataset.role = 'subagents';
  row.append(window.createChildOutcomes(children));
  targetActivity.event(row);
}

const HISTORY_CHUNK_SIZE = 50;
let olderHistoryQueue = [];
let loadingOlderChunk = false;

function findChunkStart(entries, targetIndex) {
  let idx = Math.max(0, targetIndex);
  while (idx > 0 && entries[idx]?.role !== 'user' && entries[idx]?.role !== 'compaction') {
    idx -= 1;
  }
  return idx;
}

function createHistoryEntryRenderer({
  target = turns, targetActivity = activity, renderTool = entry => putTool(entry),
  matched, mergeSavedChild, historical = false,
} = {}) {
  let matchTarget, groupStart, groupEnd;
  function finishGroup() {
    if (!targetActivity.current) return;
    if (!targetActivity.current.body.childElementCount && !targetActivity.current.lastAssistant) targetActivity.discard();
    else targetActivity.finish(Number.isFinite(groupStart) && Number.isFinite(groupEnd) && groupEnd >= groupStart ?
      groupEnd - groupStart : undefined, true);
  }
  function add(entry) {
    if (entry.historyBoundary) {
      finishGroup();
      targetActivity.reset();
      groupStart = groupEnd = undefined;
    }
    if (entry.role === 'compaction') {
      finishGroup();
      targetActivity.reset();
      groupStart = groupEnd = undefined;
      appendContextDivider(compactedLabel(entry), entry, target);
      return;
    }
    if (entry.role === 'user' || entry.role === 'live') finishGroup();
    if (entry.role === 'subagents') {
      renderChildOutcomes(entry.children, targetActivity);
      if (mergeSavedChild && !entry.archived) for (const child of entry.children || []) mergeSavedChild(child);
      if (Number.isFinite(entry.at)) groupEnd = entry.at;
      return;
    }
    if (entry.role === 'tool') {
      if (mergeSavedChild && !entry.archived) for (const child of entry.children || []) mergeSavedChild(child);
      renderTool(entry);
      if (Number.isFinite(entry.at)) groupEnd = entry.at;
      return;
    }
    if (entry.role === 'error') {
      finishGroup();
      const card = appendTurnErrorCard(entry.text, { at: entry.at, target });
      if (entry === matched && card) matchTarget = card;
      return;
    }
    if (entry.role === 'irc') {
      const item = document.createElement('li');
      item.className = 'irc-message-card';
      item.dataset.role = 'irc';
      if (Number.isFinite(entry.at)) item.dataset.at = String(entry.at);
      const head = document.createElement('div');
      head.className = 'irc-message-head';
      const badge = document.createElement('span');
      badge.className = 'irc-message-badge';
      badge.textContent = entry.from ? `From ${entry.from}` : 'Agent message';
      head.append(badge);
      const body = document.createElement('div');
      body.className = 'message-body irc-message-body';
      window.renderMessageText(body, entry.text, projectImagesForReply(body), projectDirectoriesForReply(body));
      item.append(head, body);
      target.append(item);
      targetActivity.event(item);
      if (Number.isFinite(entry.at)) groupEnd = entry.at;
      if (entry === matched) matchTarget = item;
      return;
    }
    const advisor = entry.role === 'advisor';
    const label = entry.planReceipt?.kind === 'preview' ? 'Plan review' :
      entry.planReceipt?.kind === 'decision' ? 'You' :
        entry.role === 'user' ? 'You' : entry.role === 'live' ? 'Live request' :
          entry.role === 'notice' ? 'Session notice' : advisor ? 'Advisor' : 'OMP';
    const assistant = entry.role === 'assistant';
    const content = addTurnMessage(label, assistant || entry.planReceipt || advisor ? '' : entry.text, target);
    if (entry.role === 'live') {
      content.parentElement.dataset.role = 'live';
      content.parentElement.classList.add('live-delegation-turn');
    }
    if (entry.planReceipt) {
      content.parentElement.dataset.planReceipt = entry.planReceipt.recordId;
      renderPlanReceipt(content, { ...entry.planReceipt, content: entry.text });
    }
    if (advisor) renderAdvisorNotes(content, entry.notes);
    if (Number.isFinite(entry.at)) content.parentElement.dataset.at = String(entry.at);
    if (assistant) {
      finishAssistantMessage(content, entry.text, entry.at, { live: !historical });
      if (entry.entryId && !entry.archived && entry.text?.trim()) attachForkAction(content.parentElement, entry.entryId);
    }
    else if (entry.role === 'notice' && !entry.planReceipt && entry.text) {
      window.renderMessageText(content, entry.text, projectImagesForReply(content), projectDirectoriesForReply(content));
    }
    renderAttachments(content.parentElement, entry, 'Saved image');
    if (entry.role === 'user') {
      window.renderCodeReviewRequest?.(content, entry.text);
      attachMessageFooter(content.parentElement, entry.text, entry.at);
      groupStart = groupEnd = entry.at;
      targetActivity.start(content.parentElement, { startedAt: entry.at });
    } else if (entry.role === 'live') {
      attachMessageFooter(content.parentElement, entry.text, entry.at);
      groupStart = groupEnd = entry.at;
      targetActivity.start(content.parentElement, { startedAt: entry.at });
    } else if (advisor) {
      targetActivity.event(content.parentElement);
      if (Number.isFinite(entry.at)) groupEnd = entry.at;
    } else if (assistant) {
      targetActivity.assistant(content.parentElement);
      if (Number.isFinite(entry.at)) groupEnd = entry.at;
    }
    if (entry.role === 'user' && entry.entryId) {
      const edit = document.createElement('button');
      edit.type = 'button';
      edit.className = 'edit-resend-action icon-button';
      edit.setAttribute('aria-label', 'Edit and resend this prompt on a new branch');
      edit.title = 'Edit and resend on a new branch';
      edit.append(explorerIcon('edit'));
      const reason = !entry.originalPrompt ? 'Original prompt unavailable.' :
        entry.originalPrompt.unavailableAttachments ? 'An original attachment is unavailable.' :
        entry.originalPrompt.images.some(image => !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType)) ?
          'An original attachment cannot be restored.' :
        !activeLeafId ? 'The active branch is not yet verified.' : '';
      edit.disabled = Boolean(reason);
      if (reason) edit.title = reason;
      else edit.addEventListener('click', () => openEditResend(entry));
      content.parentElement.append(edit);
    }
    if (entry === matched) matchTarget = content.parentElement;
  }
  return { add, finish() { finishGroup(); return matchTarget; } };
}

function renderHistoryChunk(chunkEntries, matched, mergeSavedChild, baseOffset = 0, options = {}) {
  const renderer = createHistoryEntryRenderer({ ...options, matched, mergeSavedChild });
  for (const entry of chunkEntries) renderer.add(entry);
  return renderer.finish();
}

let historyChunkEpoch = 0;

function yieldToMain() {
  if (typeof window.scheduler?.yield === 'function') return window.scheduler.yield();
  return new Promise(resolve => setTimeout(resolve, 0));
}

function loadOlderHistoryChunk() {
  if (loadingOlderChunk || !olderHistoryQueue.length) return false;
  loadingOlderChunk = true;
  const epoch = historyChunkEpoch;
  const start = findChunkStart(olderHistoryQueue, olderHistoryQueue.length - HISTORY_CHUNK_SIZE);
  const chunk = olderHistoryQueue.slice(start);
  olderHistoryQueue = olderHistoryQueue.slice(0, start);
  const staging = document.createElement('ol');
  staging.hidden = true;
  staging.setAttribute('aria-hidden', 'true');
  document.body.append(staging);
  const stagedCards = new Map();
  const stagedActivity = window.createConversationActivity({ turns: staging, onImage: openActivityImage });
  const stagedView = window.createToolView({
    turns: staging,
    toolCards: stagedCards,
    onImage: image => imageComposer.showImage({
      uri: `data:${image.mimeType};base64,${image.data}`,
      name: 'Tool result image',
      width: image.width,
      height: image.height,
    }),
  });
  const renderer = createHistoryEntryRenderer({
    target: staging,
    targetActivity: stagedActivity,
    historical: true,
    renderTool: entry => putTool(entry, {
      target: staging, toolCards: stagedCards, toolView: stagedView,
      activity: stagedActivity, historical: true,
    }),
  });
  const work = async () => {
    try {
      await yieldToMain();
      for (let index = 0; index < chunk.length;) {
        if (epoch !== historyChunkEpoch) return;
        const sliceStart = performance.now();
        do renderer.add(chunk[index++]);
        while (index < chunk.length && performance.now() - sliceStart < 8);
        if (index < chunk.length) await yieldToMain();
      }
      if (epoch !== historyChunkEpoch) return;
      renderer.finish();
      if (epoch !== historyChunkEpoch) return;
      for (const [id, card] of stagedCards) toolCards.set(id, card);
      const fragment = document.createDocumentFragment();
      while (staging.firstChild) fragment.append(staging.firstChild);
      timelineScroller.prependNodes(fragment);
      turnRail?.refresh();
      timelineScroller.ensureScrollable();
      updateChatForkControls();
    } finally {
      stagedActivity.reset();
      staging.remove();
      if (epoch === historyChunkEpoch) {
        loadingOlderChunk = false;
        timelineScroller.syncSentinel();
      }
    }
  };
  void work().catch(() => {});
  return true;
}

function installHistory(history, match, leafId, parentLink) {
  closeChatForkMenu();
  renderChatParent(parentLink);
  selectionActions.dismiss({ clearSelection: true });
  historyChunkEpoch++;
  loadingOlderChunk = false;
  cancelBrowserReply();
  reportedChanges.setHistory(history);
  const matched = match?.entryId && history.findLast(entry =>
    entry.entryId === match.entryId && searchView.matches(entry.text, match.query));
  const savedChildren = new Map();
  const mergeSavedChild = child => {
    const prior = savedChildren.get(child.key);
    if (!prior) { savedChildren.set(child.key, child); return; }
    const keepTerminal = !['running', 'pending', 'started'].includes(prior.status) &&
      ['running', 'pending', 'started'].includes(child.status);
    savedChildren.set(child.key, { ...prior, ...child,
      ...(keepTerminal && { status: prior.status }),
      result: child.result || prior.result, durationMs: child.durationMs ?? prior.durationMs });
  };
  activeLeafId = leafId;
  displayedEntryIds = history.filter(entry => entry.entryId).map(entry => entry.entryId);
  clearChatImagePreviews();
  promptRecall.setHistory(history.some(entry => entry.archived) ? history.filter(entry => !entry.archived) : history);
  activity.reset();
  olderHistoryQueue = [];
  turns.replaceChildren();
  turnMessages.clear();
  toolView.clear();
  toolCards.clear();
  if (activitySummary.sources?.length || activitySummary.results?.length)
    publishActivitySummary({ sources: [], results: [] });

  let renderStart = 0;
  if (history.length > HISTORY_CHUNK_SIZE) {
    renderStart = findChunkStart(history, history.length - HISTORY_CHUNK_SIZE);
    if (matched) {
      const matchedIdx = history.indexOf(matched);
      if (matchedIdx >= 0 && matchedIdx < renderStart) {
        renderStart = findChunkStart(history, matchedIdx);
      }
    }
  }
  for (let i = 0; i < renderStart; i++) {
    const entry = history[i];
    if ((entry.role === 'subagents' || entry.role === 'tool') && !entry.archived) {
      for (const child of entry.children || []) mergeSavedChild(child);
    }
  }
  let latestTodoPhases = null;
  let latestVibeWorkers = null;
  for (const entry of history) {
    if (Array.isArray(entry.todoPhases)) latestTodoPhases = entry.todoPhases;
    if (Array.isArray(entry.vibeWorkers)) latestVibeWorkers = entry.vibeWorkers;
  }
  todoCard.update(latestTodoPhases || []);
  const lastHistoryEntry = history[history.length - 1];
  if (lastHistoryEntry?.role === 'error' && latestTodoPhases?.length) {
    todoCard.setPaused(true, 'Stopped on error');
  }
  if (latestVibeWorkers && !interactive) {
    subagentsView.updateVibeWorkers(latestVibeWorkers.map(w => ({ ...w, state: 'dead' })));
  }
  olderHistoryQueue = history.slice(0, renderStart);
  const target = renderHistoryChunk(history.slice(renderStart), matched, mergeSavedChild, renderStart);
  subagentsView.setHistory(selected?.id || document.getElementById('connection-session').textContent,
    [...savedChildren.values()]);
  timelineScroller.mount({ stickToBottom: !target, target });
  turnRail?.refresh();
  updateChatForkControls();
  return target;
}

const chatForkMenu = document.getElementById('chat-fork-menu');
const chatForkAction = document.getElementById('chat-fork-action');
const chatForkHint = document.getElementById('chat-fork-hint');
const chatParentDivider = document.getElementById('chat-parent-divider');
const chatParentButton = document.getElementById('chat-parent-link');
const chatParentUnavailable = document.getElementById('chat-parent-unavailable');

function chatForkUnavailable(entryId, { allowPreview = false } = {}) {
  if (typeof window.ompDesktop.forkAtMessage !== 'function') return 'Native chat branching is unavailable in this build.';
  if (!selected?.handle || !activeLeafId || !displayedEntryIds.includes(entryId) || selectionProblem || identityBlocked)
    return 'The saved conversation is not verified. Refresh the chat first.';
  if (interactive) return 'Return to the structured chat before branching.';
  if (cannotSwitch() || catalogBusy || settlingHistory || backgroundSubagentsBusy || planReviewPending() ||
      followUps.hasRows(draftKey) || queuedModeAction || pendingPlanLabel || imageComposer.busy())
    return 'Wait for work to finish and clear queued messages before branching.';
  // Opening a saved journal can create an OMP continuation on contention.
  // A reply fork is never authority to open another writer implicitly.
  if (!allowPreview && (!connected || owner === undefined))
    return 'Open this chat first: Chat details → Reconnect chat. Close any other writer of this chat before connecting.';
  return '';
}

function updateChatForkAction(entryId) {
  const reason = chatForkUnavailable(entryId);
  chatForkAction.disabled = Boolean(reason);
  chatForkHint.textContent = reason;
  chatForkHint.hidden = !reason;
}

function attachForkAction(row, entryId) {
  const footer = row.querySelector(':scope > .message-footer');
  if (!footer) return;
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'icon-button chat-fork-trigger';
  trigger.dataset.forkEntryId = entryId;
  trigger.setAttribute('aria-label', 'More actions for this reply');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-controls', 'chat-fork-menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.append(explorerIcon('more'));
  updateChatForkTrigger(trigger);
  trigger.addEventListener('click', () => {
    if (forkMenuChoice?.trigger === trigger) { closeChatForkMenu(true); return; }
    closeChatForkMenu();
    const reason = chatForkUnavailable(entryId, { allowPreview: true });
    if (reason) return;
    forkMenuChoice = { trigger, entryId, leafId: activeLeafId,
      row: selected, key: draftKey, owner };
    updateChatForkAction(entryId);
    trigger.setAttribute('aria-expanded', 'true');
    chatForkMenu.showPopover();
    const rect = trigger.getBoundingClientRect();
    const menu = chatForkMenu.getBoundingClientRect();
    chatForkMenu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.width - 8)) + 'px';
    chatForkMenu.style.top = Math.max(8, rect.bottom + menu.height + 8 <= window.innerHeight
      ? rect.bottom + 5 : rect.top - menu.height - 5) + 'px';
    (chatForkAction.disabled ? chatForkMenu : chatForkAction).focus({ preventScroll: true });
  });
  footer.append(trigger);
}

function updateChatForkTrigger(trigger) {
  const reason = chatForkUnavailable(trigger.dataset.forkEntryId, { allowPreview: true });
  trigger.disabled = Boolean(reason);
  trigger.title = reason || 'More actions for this saved reply';
}

function updateChatForkControls() {
  for (const trigger of turns.querySelectorAll('.chat-fork-trigger')) updateChatForkTrigger(trigger);
  if (forkMenuChoice && (chatForkUnavailable(forkMenuChoice.entryId, { allowPreview: true }) ||
      forkMenuChoice.row?.handle !== selected?.handle || forkMenuChoice.leafId !== activeLeafId ||
      forkMenuChoice.owner !== owner)) closeChatForkMenu();
  else if (forkMenuChoice) updateChatForkAction(forkMenuChoice.entryId);
  chatParentButton.disabled = !canNavigate();
}

function closeChatForkMenu(returnFocus = false) {
  const trigger = forkMenuChoice?.trigger;
  forkMenuChoice = undefined;
  trigger?.setAttribute('aria-expanded', 'false');
  if (chatForkMenu.matches(':popover-open')) chatForkMenu.hidePopover();
  if (returnFocus && trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
}

chatForkMenu.addEventListener('beforetoggle', event => {
  if (event.newState !== 'closed') return;
  forkMenuChoice?.trigger.setAttribute('aria-expanded', 'false');
  forkMenuChoice = undefined;
});
chatForkMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeChatForkMenu(true);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
    event.preventDefault();
    if (!chatForkAction.disabled) chatForkAction.focus();
  }
});
turns.addEventListener('scroll', () => closeChatForkMenu());
window.addEventListener('resize', () => closeChatForkMenu());

function renderChatParent(link) {
  // The native journal proves only its parent, not the precise fork point after
  // either chat is edited. Keep the lineage above the transcript, never guess a cut.
  parentChatLink = link?.status === 'ready' && link.row?.handle ? link.row : undefined;
  chatParentDivider.hidden = !link;
  chatParentButton.hidden = !parentChatLink;
  chatParentUnavailable.hidden = Boolean(parentChatLink);
}

chatParentButton.addEventListener('click', () => {
  const row = parentChatLink;
  if (!row || !canNavigate()) return;
  // The parent may not be on the first catalog page. Navigation still uses
  // the normal trusted host route and journal checks, not the renderer's path.
  void navigate(row, undefined, undefined, undefined, false, true);
});

chatForkAction.addEventListener('click', async () => {
  const choice = forkMenuChoice;
  closeChatForkMenu();
  if (!choice || choice.key !== draftKey || choice.row?.handle !== selected?.handle ||
      choice.owner !== owner || choice.leafId !== activeLeafId || chatForkUnavailable(choice.entryId)) return;
  if (!chatDrafts.canPark(draftKey, chatDrafts.capture(), undefined, false)) { showDraftLimit(); return; }
  const fail = message => {
    connectionStatus.className = 'error';
    connectionStatus.textContent = message;
    turnStatus.className = 'error';
    turnStatus.textContent = message;
  };
  let focusDraft = false;
  busy = true;
  controls();
  try {
    const current = choice.owner;
    if (!connected || current === undefined || current !== owner || choice.key !== draftKey || choice.row?.handle !== selected?.handle ||
        choice.leafId !== activeLeafId || !displayedEntryIds.includes(choice.entryId) ||
        turnBusy || backgroundSubagentsBusy || planReviewPending() || followUps.hasRows(draftKey) || identityBlocked) {
      fail('The original chat or queued work changed. No branch was created.');
      return;
    }
    const previous = chatDrafts.capture();
    if (!chatDrafts.canPark(draftKey, previous, undefined, false)) { showDraftLimit(); return; }
    beginSettlementEpoch();
    const result = await sessionLoadStatus.track('Branching into a new chat…', () => window.ompDesktop.forkAtMessage({
      owner: current, entryId: choice.entryId, expectedLeafId: choice.leafId,
    }));
    if (current !== owner) {
      fail(result?.message || 'The writer disconnected. Refresh sessions to check whether the branch was created.');
      return;
    }
    if (result.status !== 'branched') {
      fail(result.message || (result.status === 'cancelled' ? 'OMP canceled the branch. Your original chat was kept.' :
        'Branch refused. Your original draft was kept.'));
      return;
    }
    if (!result.draftKey || !result.panelHandle || !result.row?.handle || !Array.isArray(result.history) ||
        !result.leafId || result.sessionId === choice.row.id) {
      fail('OMP may have created a new chat, but its identity could not be verified. Refresh sessions before sending.');
      await closeWriter(false);
      return;
    }
    // OMP already transitioned its writer to the verified sibling. Park the
    // source draft under its original key and open the new identity exactly as
    // for an edit branch, but never submit, copy or replay a prompt.
    parkDraft(previous);
    switchDraft(result.draftKey, true);
    originalChatRow = undefined;
    viewOriginal.hidden = true;
    highlightedHandle = result.row.handle;
    setSelected(result.row);
    writerPanelHandle = result.panelHandle;
    setPanelScope({ handle: writerPanelHandle });
    installHistory(result.history, undefined, result.leafId, result.parentLink);
    document.getElementById('connection-session').textContent = result.sessionId;
    identityStatus.textContent = '';
    sessionInfo.refresh(true);
    turnStatus.className = '';
    turnStatus.textContent = '';
    connectionStatus.className = '';
    connectionStatus.textContent = 'New branch created. Your original chat and draft were kept.';
    await loadSessions();
    focusDraft = true;
  } catch {
    fail('Could not verify the requested branch. Refresh sessions before trying again.');
  } finally {
    busy = false;
    controls();
    if (focusDraft && !promptText.disabled) promptText.focus();
    else if (choice.trigger.isConnected && !choice.trigger.disabled) choice.trigger.focus({ preventScroll: true });
  }
});

const editDialog = document.getElementById('edit-resend-dialog');
const editText = document.getElementById('edit-resend-text');
const editImages = document.getElementById('edit-resend-images');
const editStatus = document.getElementById('edit-resend-status');
const viewOriginal = document.getElementById('view-original-chat');
viewOriginal.addEventListener('click', () => {
  if (originalChatRow && sessionNavigator.has(originalChatRow.handle)) void navigate(originalChatRow);
});
document.getElementById('edit-resend-cancel').addEventListener('click', () => editDialog.close());
editDialog.addEventListener('close', () => { if (!editDialog.open) branchSelection = undefined; controls(); });

function openEditResend(entry) {
  if (!activeLeafId || !entry.originalPrompt || entry.originalPrompt.unavailableAttachments ||
      !selected?.handle || entry.originalPrompt.images.some(image =>
        !['image/png', 'image/jpeg', 'image/webp'].includes(image.mimeType))) return;
  const choice = { entryId: entry.entryId, leafId: activeLeafId, entryIds: displayedEntryIds.slice(),
    row: selected, key: draftKey, images: entry.originalPrompt.images };
  branchSelection = choice;
  editText.value = entry.originalPrompt.text;
  editImages.replaceChildren();
  imageComposer.renderSent(editImages, choice.images.map((image, index) => ({
    uri: `data:${image.mimeType};base64,${image.data}`, name: `Saved image ${index + 1}`,
    width: image.width, height: image.height,
  })));
  editStatus.textContent = 'Preparing saved attachments…';
  const send = document.getElementById('edit-resend-send');
  send.disabled = true;
  editDialog.showModal();
  editText.focus();
  void window.restoreSavedPromptImages(choice.images).then(images => {
    if (branchSelection !== choice || !editDialog.open) return;
    choice.preparedImages = images;
    send.disabled = false;
    editStatus.textContent = choice.images.some(image => image.mimeType !== 'image/png') ?
      'OMP saved this attachment in another format. A PNG copy will be sent.' : '';
  }).catch(() => {
    if (branchSelection === choice && editDialog.open) editStatus.textContent =
      'An original attachment could not be restored. No branch was created.';
  });
}

document.getElementById('edit-resend-send').addEventListener('click', async () => {
  const choice = branchSelection;
  if (!choice || choice.key !== draftKey || choice.row?.handle !== selected?.handle || choice.leafId !== activeLeafId ||
      turnBusy || cannotSwitch() || followUps.hasRows(draftKey) || imageComposer.busy()) {
    editStatus.textContent = 'This chat changed or has pending work. Clear its queue and reopen the edit.';
    return;
  }
  const text = editText.value;
  const images = choice.preparedImages;
  if (!images) {
    editStatus.textContent = 'Wait for the saved attachments to be checked.';
    return;
  }
  const revised = { text, images, selectionStart: text.length, selectionEnd: text.length, selectionDirection: 'none' };
  const previous = chatDrafts.capture();
  if (!chatDrafts.canPark(draftKey, previous, undefined, false)) {
    editStatus.textContent = 'Too many parked drafts. Discard one before branching.';
    return;
  }
  const send = document.getElementById('edit-resend-send');
  send.disabled = true;
  busy = true;
  controls();
  try {
    let current = owner;
    if (!connected) {
      current = await startWriter(choice.row);
      if (!connected || current !== owner || identityBlocked) {
        editStatus.textContent = 'Could not open the original writer. The edit was not sent.';
        return;
      }
      await loadSessions();
      if (!await refreshWriterHistory(current) ||
          JSON.stringify(choice.entryIds) !== JSON.stringify(displayedEntryIds)) {
        editStatus.textContent = 'The original branch changed. Refresh and reopen this edit.';
        return;
      }
      // Opening OMP may append model metadata after the last conversation turn.
      // Re-fence the same verified user/assistant ancestry at its current leaf.
      choice.leafId = activeLeafId;
    }
    if (choice.row?.handle !== selected?.handle || followUps.hasRows(draftKey)) {
      editStatus.textContent = 'The original chat or queue changed. The edit was not sent.';
      return;
    }
    const result = await window.ompDesktop.branchForEdit({
      owner: current, entryId: choice.entryId, expectedLeafId: choice.leafId,
      message: text, images: imageComposer.payload(images),
    });
    if (current !== owner) {
      editStatus.textContent = 'The writer disconnected. Refresh before sending again.';
      return;
    }
    if (result.status !== 'branched') {
      editStatus.textContent = result.message || (result.status === 'cancelled' ?
        'OMP canceled the branch. The original chat is unchanged.' : 'Branch refused. The edit was not sent.');
      if (result.status === 'uncertain') {
        chatDrafts.replace(revised);
        editDialog.close();
      }
      return;
    }
    if (!result.draftKey || !result.panelHandle || !result.row?.handle || !Array.isArray(result.history)) {
      chatDrafts.replace(revised);
      editStatus.textContent = 'The new branch cannot be displayed safely. Refresh before sending.';
      return;
    }
    parkDraft(previous);
    switchDraft(result.draftKey, true);
    chatDrafts.replace(revised);
    originalChatRow = result.originalRow;
    viewOriginal.hidden = !originalChatRow;
    setSelected(result.row);
    writerPanelHandle = result.panelHandle;
    setPanelScope({ handle: writerPanelHandle });
    installHistory(result.history, undefined, result.leafId, result.parentLink);
    document.getElementById('connection-session').textContent = result.sessionId;
    editDialog.close();
    if (current === owner && !identityBlocked) {
      const admission = chatDrafts.takeAndCommit(draftKey, key => key === draftKey && current === owner);
      await submitSnapshot(current, admission.snapshot, { didAdmit: admission.commit });
    }
  } catch {
    editStatus.textContent = 'Could not verify the branch. Refresh sessions before trying again.';
  } finally {
    send.disabled = false;
    busy = false;
    controls();
  }
});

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
  if (!result.continuation) adoptWriterDraftKey(result.draftKey);
  writerPanelHandle = result.continuation ? undefined : result.panelHandle;
  const idNode = document.getElementById('connection-session');
  if (idNode.textContent !== result.sessionId) {
    if (idNode.textContent) sideChatPanel.reset();
    sessionInfo.refresh(true);
  }
  idNode.textContent = result.sessionId;
  setPanelScope({ handle: selectionProblem ? undefined : writerPanelHandle });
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
    savedRetryEntry = result.failedEntryId;
    if (result.history) installHistory(result.history, undefined, result.leafId, result.parentLink);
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

timelineScroller = window.createTimelineScroller({
  scroller: turns,
  jumpButton: jumpReply,
  hasOlder: () => olderHistoryQueue.length > 0,
  onLoadOlder: () => loadOlderHistoryChunk(),
  onJumpFocus: () => (promptText.disabled ? turns : promptText).focus({ preventScroll: true }),
});
turnRail = window.createTurnRail({
  scroller: turns,
  rail: document.getElementById('turn-rail'),
  list: document.getElementById('turn-rail-list'),
  preview: document.getElementById('turn-rail-preview'),
  previewIndex: document.getElementById('turn-rail-preview-index'),
  previewText: document.getElementById('turn-rail-preview-text'),
  reduceMotion: () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true,
});
function atConversationEnd() { return timelineScroller.atEnd(); }
function followConversation() { timelineScroller.follow(); }

async function openControlWriter(allowDraft = false) {
  if (connected) return owner;
  const row = highlightedHandle && selected?.handle === highlightedHandle ? selected : undefined;
  if (!row && !(allowDraft && unfiledPreview)) return;
  const current = await startWriter(row);
  if (current === undefined || owner !== current || identityBlocked || selectionProblem) return;
  if (row && (selected?.handle !== row.handle || !await refreshWriterHistory(current))) return;
  return current;
}

for (const trigger of [modelTrigger, usageTrigger]) trigger.addEventListener('click', async event => {
  if (connected) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (cannotSwitch() || trigger.disabled || selected?.handle !== highlightedHandle || !highlightedHandle) return;
  busy = true;
  controls();
  let opened = false;
  try {
    opened = await openControlWriter() !== undefined;
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not connect to this saved chat. No prompt was sent.';
  } finally {
    busy = false;
    controls();
    if (opened) trigger.click();
  }
}, { capture: true });

promptText.addEventListener('input', controls);
function beginSettlementEpoch() {
  cancelBrowserReply();
  ++settlementEpoch;
  settlingHistory = settledRefreshStarted = false;
}
async function refreshSettledHistory(current, epoch) {
  if (current !== owner || epoch !== settlementEpoch || !connected || identityBlocked || accepting) return;
  const result = await window.ompDesktop.verifiedChatHistory(current);
  if (current !== owner || epoch !== settlementEpoch || result.status !== 'ready' || selected?.id !== result.sessionId ||
      identityBlocked || selectionProblem) return;
  const wasFollowing = timelineScroller.isFollowingTail();
  const previousScroll = turns.scrollTop;
  const openOuterIds = new Set();
  for (const group of turns.querySelectorAll('details.processing-activity[open]')) {
    for (const li of group.querySelectorAll('li[data-tool-call-id]')) {
      if (li.dataset.toolCallId) openOuterIds.add(li.dataset.toolCallId);
    }
  }
  const openInnerIds = new Set();
  const savedTimes = new Map();
  for (const [id, card] of toolCards.entries()) {
    if (card.item.querySelector('.tool-card-details')?.open) openInnerIds.add(id);
    const timeEl = card.item.querySelector('.tool-card-time');
    if (timeEl && !timeEl.hidden && timeEl.textContent) savedTimes.set(id, timeEl.textContent);
  }
  const active = document.activeElement;
  let focusToolId = null;
  let focusOuterToolId = null;
  if (active && turns.contains(active)) {
    const activeToolRow = active.closest('li[data-tool-call-id]');
    if (activeToolRow && active.closest('.tool-card-details > summary')) {
      focusToolId = activeToolRow.dataset.toolCallId || null;
    } else if (active.matches('.processing-activity > summary')) {
      const firstRow = active.parentElement?.querySelector('li[data-tool-call-id]');
      focusOuterToolId = firstRow?.dataset.toolCallId || null;
    }
  }
  setSelected(result.row);
  installHistory(result.history, undefined, result.leafId, result.parentLink);
  for (const id of openOuterIds) {
    const outer = toolCards.get(id)?.item?.closest?.('.processing-activity');
    if (outer) outer.open = true;
  }
  for (const id of openInnerIds) {
    const inner = toolCards.get(id)?.item?.querySelector?.('.tool-card-details');
    if (inner) inner.open = true;
  }
  for (const [id, timeText] of savedTimes.entries()) {
    const timeEl = toolCards.get(id)?.item?.querySelector?.('.tool-card-time');
    if (timeEl) {
      timeEl.textContent = timeText;
      timeEl.hidden = false;
      const summary = timeEl.closest('summary');
      if (summary?.dataset?.baseLabel) {
        summary.setAttribute('aria-label', `${summary.dataset.baseLabel}, ${timeText}`);
      }
    }
  }
  if (focusToolId) {
    toolCards.get(focusToolId)?.item?.querySelector?.('.tool-card-details > summary')?.focus({ preventScroll: true });
  } else if (focusOuterToolId) {
    toolCards.get(focusOuterToolId)?.item?.closest?.('.processing-activity')
      ?.querySelector?.(':scope > summary')?.focus({ preventScroll: true });
  }
  if (wasFollowing) {
    timelineScroller.setFollowTail(true);
    followConversation();
  } else {
    timelineScroller.setFollowTail(false);
    turns.scrollTop = previousScroll;
  }
  return true;
}
function finishSettledHistory(current, epoch = settlementEpoch) {
  if (current !== owner || epoch !== settlementEpoch || !settlingHistory || admitting || identityBlocked) return;
  if (!interactive && !writerPanelHandle) return;
  settlingHistory = false;
  // Terminal protocol events own the busy flag. A delayed journal read (or an
  // older turn's deferred refresh) must never acquire/release a newer turn.
  if (!interactive) void refreshSettledHistory(current, epoch).catch(() => {});
}
function requestSettledHistory(current) {
  if (settledRefreshStarted) return;
  settledRefreshStarted = settlingHistory = true;
  finishSettledHistory(current, settlementEpoch);
}

function applyTurn(update) {
  if (owner === undefined || update.generation !== owner) return;
  if (update.kind === 'assistant-command-changed') {
    if (['model', 'effort'].includes(update.name)) void modelOptions.refresh();
    else if (update.name === 'extended-context') refreshContextChip();
    else if (['compact','skillful','sampling','fast','ultrafast','slow'].includes(update.name)) sessionInfo.refresh(true);
    else if (update.name === 'rename' && typeof update.title === 'string' && selected?.id === document.getElementById('connection-session').textContent) {
      selected = { ...selected, title: update.title };
      showSummary();
    }
    else if (update.name === 'advisor' && ['enabled', 'disabled', 'no-model'].includes(update.advisor)) {
      advisorOverriddenForChat = true;
      advisorState = { enabled: update.advisor !== 'disabled', noModel: update.advisor === 'no-model' };
      renderAdvisorChip();
    }
    return;
  }
  if (update.kind === 'btw-delta') {
    sideChatPanel.ingestDelta(update.recordId, update.delta);
    return;
  }
  if (update.kind === 'btw-record') {
    sideChatPanel.ingestRecord(update.record);
    return;
  }
  if (update.kind === 'btw-notice') {
    sideChatPanel.showNotice(update.message);
    return;
  }
  if (update.kind === 'vibe-workers') {
    subagentsView.updateVibeWorkers(update.workers);
    vibeWorkerPanels.updateWorkers(update.workers);
    return;
  }
  if (update.kind === 'todo') {
    todoCard.update(update.phases);
    return;
  }
  if (update.kind === 'advisor') {
    advisorState = { enabled: true, noModel: false };
    renderAdvisorChip();
  }
  if (update.kind === 'retry-available') {
    retryOffer = update.available;
    controls();
    return;
  }
  if (update.kind === 'usage-refresh') {
    sessionInfo.refresh();
    return;
  }
  if (update.kind === 'queue-ready') {
    // Both backends issue this only after observing the current writer idle.
    // Recover if an earlier terminal rendering event was missed. A new send
    // still awaiting admission is not settled by an older queued notification.
    if (!admitting && turnBusy) { turnBusy = false; finishActivity(); }
    queueReady = true;
    sessionInfo.refresh();
    controls();
    return;
  }
  if (update.kind === 'dialog-waiting') {
    dialogWaiting = update.waiting;
    controls();
    return;
  }
  if (update.kind === 'steering-count') {
    followUps.count(update.count);
    return;
  }
  if (update.kind === 'limitation') {
    uiLimitation.textContent = update.message;
    return;
  }
  if (update.kind === 'identity-check' || update.kind === 'identity-error') {
    queueReady = false;
    if (update.kind === 'identity-error') followUps.pause();
    writerPanelHandle = undefined;
    setPanelScope({ handle: undefined });
    identityBlocked = true;
    acceptContinuation.hidden = true;
    identityStatus.textContent = update.message || 'Checking the saved session identity…';
  } else if (update.kind === 'identity') {
    if (update.continuation) {
      retryOffer = false;
      savedRetryEntry = undefined;
      queueReady = false;
      followUps.pause();
    }
    showIdentity(update);
    if (!identityBlocked) void modelOptions.refresh();
    const current = owner, epoch = settlementEpoch;
    const refreshed = selected && !accepting ? loadSessions() : Promise.resolve();
    if (settlingHistory) void refreshed.finally(() => finishSettledHistory(current, epoch));
  } else if (update.kind === 'live-delegation') {
    todoCard.setPaused(false);
    beginSettlementEpoch();
    const content = addTurnMessage('Live request', update.text || '');
    content.parentElement.dataset.role = 'live';
    content.parentElement.classList.add('live-delegation-turn');
    attachMessageFooter(content.parentElement, update.text || '', Date.now());
    pendingOptimisticUser = null;
    activity.start(content.parentElement);
    activity.phase('waiting');
  } else if (update.kind === 'assistant-origin') {
    pendingAssistantOrigin = update.provider === 'dot' ? 'Dot' : (update.provider || 'Assistant');
  } else if (update.kind === 'user') {
    todoCard.setPaused(false);
    beginSettlementEpoch();
    const content = addTurnMessage('You', update.text);
    attachMessageFooter(content.parentElement, update.text, Date.now());
    if (pendingAssistantOrigin) {
      const originBadge = explorerText('assistant-origin-badge', pendingAssistantOrigin);
      content.parentElement.firstElementChild.append(originBadge);
      pendingAssistantOrigin = null;
    }
    if (update.steered) {
      const badge = explorerText('steered-label', 'Steered');
      content.parentElement.firstElementChild.append(badge);
    }
    renderAttachments(content.parentElement, update, 'Sent PNG');
    if (pendingOptimisticUser?.isConnected) {
      pendingOptimisticUser.replaceWith(content.parentElement);
      pendingOptimisticUser = null;
    } else {
      pendingOptimisticUser = null;
    }
    activity.start(content.parentElement);
    activity.phase('waiting');
  } else if (update.kind === 'turn-active') {
    todoCard.setPaused(false);
    if (!turnBusy) beginSettlementEpoch();
    turnBusy = true;
    queueReady = false;
    if (!activity.current || activity.current.finished) activity.start();
    activity.phase('working');
  } else if (update.kind === 'phase') {
    if (!turnBusy) {
      beginSettlementEpoch();
      turnBusy = true;
      queueReady = false;
      if (!activity.current || activity.current.finished) activity.start();
    }
    activity.phase(update.phase);
  } else if (update.kind === 'advisor') {
    const content = addTurnMessage('Advisor', '');
    renderAdvisorNotes(content, update.notes);
    activity.event(content.parentElement);
  } else if (update.kind === 'child-outcomes') {
    renderChildOutcomes(update.children);
  } else if (update.kind === 'tool') {
    putTool(update);
  } else if (update.kind === 'delta' || update.kind === 'message') {
    if (update.phase) activity.phase(update.phase);
    let content = turnMessages.get(update.messageId);
    let skipControls = false;
    const finalMedia = update.kind === 'message' && (update.images?.length || update.unavailableAttachments);
    if (!update.text && !finalMedia || (update.kind === 'message' || !content) && !/\S/u.test(update.text) && !finalMedia) {
      if (content && update.kind === 'message') {
        streamingTextNodes.delete(content);
        cancelBrowserReply();
        content.parentElement.remove();
        turnMessages.delete(update.messageId);
      }
    } else {
      if (!content) {
        content = addTurnMessage('OMP', '');
        turnMessages.set(update.messageId, content);
        if (update.kind === 'delta') appendStreamingText(content, update.text);
      } else if (update.kind === 'delta') {
        appendStreamingText(content, update.text);
        skipControls = true;
      }
      if (browserFullscreen && update.kind === 'delta') scheduleBrowserReply(content);
      if (update.kind === 'message') {
        finishAssistantMessage(content, update.text);
        content.parentElement.querySelector('.assistant-media')?.remove();
        if (finalMedia) {
          const media = document.createElement('div');
          media.className = 'assistant-media';
          renderAttachments(media, update, 'Generated PNG');
          content.parentElement.append(media);
          activity.generated(update.images, `assistant:${update.messageId}`);
          const genPrompt = extractImageGenerationPrompt('', content.parentElement);
          const imageResults = update.images
            .filter(img => ['image/png', 'image/jpeg', 'image/webp'].includes(img?.mimeType) && typeof img.data === 'string')
            .map((img, idx) => {
              const item = {
                uri: `data:${img.mimeType};base64,${img.data}`,
                name: `Generated image ${idx + 1}`,
                width: img.width,
                height: img.height,
                prompt: genPrompt,
              };
              const shortLabel = genPrompt ? `Image · ${genPrompt.slice(0, 72)}` : `Image · Generated image ${idx + 1}`;
              return { label: shortLabel, target: media, onOpen: () => imageComposer.showImage(item) };
            });
          if (imageResults.length) publishActivitySummary({ results: recentActivity('results', imageResults) });
        }
      }
    }
    if (content?.parentElement?.isConnected) activity.assistant(content.parentElement);
    if (skipControls) return;
  } else if (update.kind === 'result') {
    flushBrowserReply();
    if (update.settled) {
      sessionInfo.refresh();
      if (interactive) void modelOptions.refresh();
    }
    if (update.status !== 'completed') followUps.pause();
    turnBusy = !update.settled;
    turnStatus.className = update.status === 'completed' ? '' : 'error';
    const errText = update.status === 'error' ? (update.errorHint || 'OMP reply failed.') : '';
    turnStatus.textContent = errText;
    if (update.status === 'error' && errText) {
      appendTurnErrorCard(errText);
      todoCard.setPaused(true, 'Stopped on error');
    } else if (update.status === 'interrupted' || update.status === 'aborted') {
      todoCard.setPaused(true, 'Interrupted');
    }
    if (update.settled) {
      finishActivity();
      if (interactive) void window.ompDesktop.listVibeWorkers?.(owner).then(res => {
        if (res?.status === 'ready') subagentsView.updateVibeWorkers(res.workers);
      }).catch(() => {});
    }
    if (update.settled && update.status === 'completed') requestSettledHistory(owner);
  } else if (update.kind === 'settled') {
    flushBrowserReply();
    sessionInfo.refresh();
    if (update.status !== 'completed') followUps.pause();
    turnBusy = false;
    const errText = update.status === 'error' ? (update.errorHint || 'OMP reply failed.') : '';
    turnStatus.className = update.status === 'completed' ? '' : 'error';
    turnStatus.textContent = errText;
    if (update.status === 'error' && errText) {
      appendTurnErrorCard(errText);
      todoCard.setPaused(true, 'Stopped on error');
    } else if (update.status === 'interrupted' || update.status === 'aborted') {
      todoCard.setPaused(true, 'Interrupted');
    }
    finishActivity();
    if (update.status === 'completed') requestSettledHistory(owner);
  } else if (update.kind === 'error') {
    flushBrowserReply();
    queueReady = false;
    followUps.pause('', true);
    retryOffer = false;
    savedRetryEntry = undefined;
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = update.message;
    if (update.message) appendTurnErrorCard(update.message);
    todoCard.setPaused(true, 'Stopped on error');
    finishActivity();
  }
  controls();
}
window.ompDesktop.onPlanReview(update => {
  if (update.generation !== owner) return;
  planCard.event(update);
  if (update.type === 'plan_review_receipt' && update.receipt &&
      ![...turns.children].some(item => item.dataset.planReceipt === update.receipt.recordId)) {
    const content = addTurnMessage(update.receipt.kind === 'preview' ? 'Plan review' : 'You');
    content.parentElement.dataset.planReceipt = update.receipt.recordId;
    renderPlanReceipt(content, update.receipt);
  }
  if (update.type === 'plan_review_requested' && update.review)
    publishActivitySummary({ plan: { title: update.review.title, status: 'Review' } });
  else if (update.type === 'plan_review_failed')
    publishActivitySummary({ plan: { title: activitySummary.plan?.title, status: 'Interrupted' } });
  else if (update.type === 'plan_review_resolved')
    publishActivitySummary({ plan: { title: activitySummary.plan?.title, status: update.choice === 'refine' ? 'Revising' : 'Resolved' } });
  if (update.type === 'plan_review_requested' && !document.getElementById('close-interactive-view').hidden) {
    void window.ompDesktop.hideInteractive(owner);
    document.getElementById('close-interactive-view').hidden = true;
  }
  controls();
});
window.ompDesktop.onFormState(update => {
  if (!interactive || update.generation !== owner) return;
  dialogWaiting = update.active === true;
  controls();
});
window.ompDesktop.onSubagents(update => {
  if (update.generation !== owner) return;
  backgroundSubagentsBusy = Array.isArray(update.children) && update.children.some(child =>
    !['completed', 'failed', 'error', 'cancelled', 'canceled', 'stopped'].includes(child.status));
  subagentsView.update(update.children, {
    handle: writerPanelHandle, owner, sessionId: update.sessionId,
  });
});
window.ompDesktop.onTurn(update => {
  if (openingEvents && owner === undefined) openingEvents.push(update);
  else applyTurn(update);
});

function submitDraft(current, skill) {
  const admission = chatDrafts.takeAndCommit(draftKey, key => current === owner && key === draftKey);
  return submitSnapshot(current, admission.snapshot, { didAdmit: admission.commit, skill });
}

async function submitSnapshot(current, { text, images, files = [] }, { row, steer = false, didAdmit, skill, review } = {}) {
  if (!connected || current !== owner || identityBlocked || selectionProblem || dialogWaiting || admitting ||
      compaction || (steer ? !canSteer() : turnBusy)) return;
  const activeCwd = selected?.cwd || writerProject || project || '';
  const submittedText = files.length && typeof window.formatAttachedFilesPrompt === 'function'
    ? window.formatAttachedFilesPrompt(text, files, activeCwd) : text;
  const key = draftKey, wasReady = queueReady;
  pendingSendTo = undefined;
  admitting = true;
  if (!steer) {
    beginSettlementEpoch();
    turnBusy = true;
    queueReady = false;
    turnMessages.clear();
    turnStatus.className = '';
    turnStatus.textContent = '';
  }
  if (row && !followUps.reserve(row, steer)) {
    admitting = false;
    if (!steer) { turnBusy = false; queueReady = wasReady; }
    controls();
    return;
  }
  let optimistic;
  const optimisticText = skill ? `/skill:${skill.name}${skill.args ? ` ${skill.args}` : ''}` : text;
  if (optimisticText || images.length || files.length) {
    optimistic = addTurnMessage('You', optimisticText).parentElement;
    attachMessageFooter(optimistic, submittedText || optimisticText, Date.now());
    if (steer) {
      const badge = explorerText('steered-label', 'Steered');
      optimistic.firstElementChild?.append(badge);
    }
    if (browserFullscreen) syncBrowserReplyPopup({ working: true, forceShow: true });
    if (images.length) imageComposer.renderSent(optimistic, images);
    if (files.length) imageComposer.renderSentFiles(optimistic.querySelector('.message-body') || optimistic, files);
    pendingOptimisticUser = optimistic;
  }
  if (!steer) {
    activity.start(optimistic);
  }
  controls();
  let result;
  const uncertain = { status: 'uncertain', message: 'OMP did not confirm admission. Check the chat before sending again.' };
  try {
    const payload = imageComposer.payload(images);
    if (review) {
      result = await window.ompDesktop.startCodeReview(current, review.kind, review.target);
    } else if (skill) {
      const skillArgs = files.length && typeof window.formatAttachedFilesPrompt === 'function'
        ? window.formatAttachedFilesPrompt(skill.args || '', files, activeCwd) : skill.args;
      result = await window.ompDesktop.invokeComposerSkill(current, skill.name, skillArgs, payload);
    } else {
      const invoke = steer ? window.ompDesktop.steer :
        planRequested && !interactive ? window.ompDesktop.startPlan : window.ompDesktop.prompt;
      result = await invoke(current, submittedText, payload);
    }
  } catch { result = uncertain; }
  if (current !== owner || key !== draftKey) {
    if (row && result.status === 'admitted') followUps.complete(key, row, 'admitted');
    if (current === owner) {
      // The same writer can acquire a new draft key (e.g. metadata rename).
      // Do not commit the old snapshot into its replacement, or strand the
      // writer's admission flag on this early-return path.
      admitting = false;
      if (!steer && result.status !== 'admitted') turnBusy = false;
      if (settlingHistory) finishSettledHistory(current);
      adoptWriterDraftKey(pendingDraftKey);
      pendingDraftKey = undefined;
      controls();
    }
    return;
  }
  if (row) followUps.complete(key, row, result.status, result.message);
  if (result.status === 'admitted') {
    promptRecall.clear();
    savedRetryEntry = undefined;
    didAdmit?.();
  } else {
    if (pendingOptimisticUser === optimistic) pendingOptimisticUser = null;
    optimistic?.remove();
    if (!steer) activity.discard();
    if (!steer) {
      turnBusy = false;
      queueReady = result.status !== 'uncertain' && wasReady && !identityBlocked;
      turnStatus.className = 'error';
      turnStatus.textContent = result.message;
    }
  }
  admitting = false;
  if (settlingHistory) finishSettledHistory(current);
  adoptWriterDraftKey(pendingDraftKey);
  pendingDraftKey = undefined;
  controls();
  return result;
}

function steerFollowUp(row) {
  if (canSteer()) void submitSnapshot(owner, row.snapshot, { row, steer: true });
}

async function resumeFollowUps() {
  if (queueMutationBlocked() || turnBusy || compaction || !followUps.paused() || followUps.head()?.phase !== 'waiting') return;
  if (connected) {
    if ((interactive || dailyWire) && queueReady) followUps.resume();
    return;
  }
  const key = draftKey, row = highlightedHandle && selected;
  if (!row && !unfiledPreview) return;
  busy = true;
  controls();
  try {
    const current = await startWriter(row);
    if (current !== undefined && current === owner && dailyWire && queueReady && !identityBlocked &&
        (key === draftKey || !row) && (!row || await refreshWriterHistory(current))) followUps.resume();
  } catch {
    followUps.pause('Could not reopen the verified chat. The queued follow-ups were kept.');
  } finally {
    busy = false;
    controls();
  }
}

// Sending in a busy chat only parks a snapshot. An idle ordinary send keeps
// the composer intact until this writer acknowledges admission.
async function dispatchComposer() {
  if (sendPrompt.disabled) return;
  const command = composerCommands.highlighted() || window.classifyComposerCommand(composerSkill.text());
  if (command) {
    composerCommands.dismiss();
    return runComposerCommand(command);
  }
  if (pendingResearchDraft) {
    const objective = promptText.value.trim();
    if (!objective) {
      composerStatus('Describe what Autoresearch should optimize before pressing Enter.');
      promptText.focus();
      return;
    }
    const rawIterations = researchMaxIterationsInput.value.trim();
    const maxIterations = rawIterations ? Number(rawIterations) : undefined;
    if (rawIterations && (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 10000)) {
      composerStatus('Max iterations must be a whole number from 1 to 10,000.');
      researchMaxIterationsInput.focus();
      return;
    }
    const submitted = configuredResearchObjective(objective, maxIterations);
    if (submitted.length > 10000) {
      composerStatus('Shorten the objective so the Autoresearch settings fit within 10,000 characters.');
      promptText.focus();
      return;
    }
    return researchControl('start', submitted, { onChanged: () => {
      pendingResearchDraft = false;
      researchMaxIterationsInput.value = '';
      closeResearchIterationsPopover();
      if (promptText.value.trim() === objective) {
        promptText.value = '';
        promptText.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } });
  }
  if (pendingGoalDraft) {
    const objective = promptText.value.trim();
    if (!objective) {
      composerStatus('Describe your goal objective before pressing Enter.');
      promptText.focus();
      return;
    }
    const rawBudget = goalBudgetInline.value.trim();
    const tokenBudget = rawBudget ? Number(rawBudget) : undefined;
    if (rawBudget && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
      composerStatus('Token budget must be a positive whole number.');
      goalBudgetInline.focus();
      return;
    }
    const action = pendingGoalDraft;
    return changeInteractiveMode('goal', objective, () => {
      pendingGoalDraft = null;
      goalBudgetInline.value = '';
      if (promptText.value.trim() === objective) {
        promptText.value = '';
        promptText.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, { goalAction: action, tokenBudget });
  }
  if (compaction || turnBusy || followUps.hasRows()) {
    const admission = chatDrafts.takeAndCommit(draftKey, key => key === draftKey);
    if (followUps.enqueue(admission.snapshot)) { admission.commit(); promptRecall.clear(); }
    return;
  }
  if (connected) return submitDraft(owner);
  const row = unfiledPreview ? undefined : selected;
  pendingSendTo = row?.id;
  busy = true;
  controls();
  try {
    const current = await startWriter(row);
    if (!connected || current !== owner || identityBlocked || (row && selected?.handle !== row.handle)) return;
    if (!row || await refreshWriterHistory(current)) await submitDraft(current);
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not connect to this chat. Your draft was kept.';
  } finally {
    if (!identityBlocked || acceptContinuation.hidden) pendingSendTo = undefined;
    busy = false;
    controls();
  }
}
sendPrompt.addEventListener('click', dispatchComposer);
promptText.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.isComposing ||
      event.keyCode === 229 || event.defaultPrevented) return;
  // A held Enter must neither submit another turn nor insert a stray newline.
  event.preventDefault();
  if (!event.repeat) void dispatchComposer();
});

retryReply.addEventListener('click', async () => {
  if (retryReply.disabled) return;
  const expected = savedRetryEntry;
  const row = connected ? undefined : selected;
  let current = owner, wasReady = queueReady;
  busy = true;
  controls();
  try {
    if (row) {
      current = await startWriter(row);
      if (current === undefined || owner !== current || identityBlocked) return;
      if (!await refreshWriterHistory(current)) return;
      wasReady = queueReady;
    }
    followUps.pause();
    beginSettlementEpoch();
    admitting = turnBusy = true;
    queueReady = false;
    controls();
    turnStatus.className = '';
    turnStatus.textContent = '';
    const result = await window.ompDesktop.retryReply(current, expected);
    if (current !== owner) return;
    if (result.status === 'admitted') {
      savedRetryEntry = undefined;
    } else {
      turnBusy = false;
      queueReady = wasReady && result.status !== 'uncertain';
      turnStatus.className = result.status === 'canceled' ? '' : 'error';
      turnStatus.textContent = result.status === 'canceled' ? 'Retry canceled.' : result.message;
    }
  } catch {
    if (current !== owner) return;
    turnBusy = false;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not confirm the retry. Check the chat before trying again.';
  } finally {
    if (current === owner) {
      admitting = false;
      if (settlingHistory) finishSettledHistory(current);
      adoptWriterDraftKey(pendingDraftKey);
      pendingDraftKey = undefined;
    }
    busy = false;
    controls();
  }
});

stopPrompt.addEventListener('click', async () => {
  if (stopPrompt.disabled) return;
  const current = owner, abortEpoch = settlementEpoch;
  followUps.pause();
  aborting = true;
  controls();
  turnStatus.textContent = '';
  try {
    const result = await window.ompDesktop.abortTurn(current);
    if (!['aborting', 'idle'].includes(result.status)) throw new Error(result.message);
    if (current === owner) {
      followUps.recover(result);
      // If OMP was already idle there will be no further abort/settled event.
      if (result.status === 'idle' && abortEpoch === settlementEpoch) {
        turnBusy = false;
        finishActivity();
      }
    }
  } catch {
    if (current !== owner) return;
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not stop the reply; disconnect if necessary.';
  } finally {
    if (current === owner) aborting = false;
    controls();
  }
});
let pendingAssistantOrigin = null;

async function ensureInteractive(mode, { preservePlanCard = false, onPendingReview, allowUnfiledFallback = true, assistantTicket } = {}) {
  if (interactive) return true;
  let result = await window.ompDesktop.switchInteractive(owner, assistantTicket);
  if (result.reason === 'unfiled' && allowUnfiledFallback) {
    result = await window.ompDesktop.newPlanChat(owner);
  }
  if (result.status !== 'ready') {
    turnStatus.className = 'error';
    turnStatus.textContent = result.message || 'Cannot open interactive OMP for this chat.';
    return false;
  }
  owner = result.generation;
  modelOptions.session(owner, result.model, result.effort);
  interactive = true;
  dailyWire = false;
  writerMode = 'tools';
  activeMode = ['plan', 'goal', 'vibe'].includes(result.activeMode) ? result.activeMode : 'tools';
  activeGoalObjective = activeMode === 'goal' ? result.activeObjective || '' : '';
  planRequested = activeMode === 'plan';
  writerProject = result.cwd;
  if (result.newIdentity) installHistory([]);
  showIdentity(result);
  if (result.pendingReview) {
    onPendingReview?.(result.pendingReview);
    if (!preservePlanCard) planCard.render(result.pendingReview);
  }
  void syncResearchState();
  return true;
}
function canPrepareMode() {
  const hardBusy = busy || Boolean(setupPurpose) || accepting || admitting || aborting || Boolean(compaction) ||
    changingOptions || dialogWaiting || followUps.editing() || researchBusy() || (connected && identityBlocked);
  return cliReady && cliSupports('19.4.7') && chatMode.value === 'tools' &&
    (connected || unfiledPreview || Boolean(highlightedHandle && highlightedHandle === selected?.handle && !catalogBusy)) &&
    !hardBusy && !selectionProblem &&
    document.getElementById('plan-review-card').hidden;
}

function canChangeMode() {
  return canPrepareMode() && !turnBusy && !followUps.hasRows();
}
function applyGoalState(goal) {
  activeGoal = goal || null;
  if (goal && (goal.status === 'active' || goal.status === 'paused')) {
    guidedGoalInterviewActive = false;
    activeMode = 'goal';
    activeGoalObjective = goal.objective || '';
  } else if (activeMode === 'goal') {
    activeMode = 'tools';
    activeGoalObjective = '';
  }
  goalCard.update(goal);
  controls();
}

function openGoalDialog({ editing = false, goal = null, onChanged } = {}) {
  pendingGoalDraft = editing ? 'edit' : 'enter';
  onChanged?.();
  if (editing) {
    promptText.value = goal?.objective || activeGoalObjective || '';
    goalBudgetInline.value = goal?.tokenBudget ? String(goal.tokenBudget) : '';
  } else {
    goalBudgetInline.value = '';
  }
  promptText.dispatchEvent(new Event('input', { bubbles: true }));
  controls();
  promptText.focus();
}

async function changeInteractiveMode(mode, objective, onChanged, options = {}) {
  if (mode === 'autoresearch') {
    if (!canPrepareMode() || researchBusy() || turnBusy || followUps.hasRows() || compaction)
      return composerStatus('Wait for the current chat work and queue to settle, then start autoresearch.');
    await researchControl('start', objective, { onChanged });
    return;
  }
  if (!canPrepareMode() || !['plan', 'vibe', 'goal', 'guided-goal'].includes(mode)) return;
  const explicitAction = options.goalAction;
  const action = mode === 'goal'
    ? (explicitAction || (activeMode === 'goal' ? 'drop' : 'enter'))
    : (activeMode === mode ? 'exit' : 'enter');
  if (mode === 'goal' && (action === 'enter' || action === 'edit') && !objective?.trim()) {
    openGoalDialog({ editing: action === 'edit', goal: activeGoal, onChanged });
    return;
  }
  if (turnBusy || followUps.hasRows()) {
    queuedModeAction = { mode, objective, onChanged, options };
    const label = mode === 'plan' ? 'Plan mode'
      : mode === 'vibe' ? 'Vibe mode'
      : mode === 'guided-goal' ? 'Guided goal' : 'Goal mode';
    turnStatus.className = '';
    turnStatus.textContent = `Queued: ${label} will activate when this turn finishes.`;
    controls();
    return;
  }
  if (mode === 'guided-goal') {
    busy = true;
    controls();
    let started = false;
    try {
      if (await openControlWriter(true) === undefined || !await ensureInteractive('goal')) return;
      if (!document.getElementById('plan-review-card').hidden || dialogWaiting || identityBlocked) return;
      const current = owner;
      const result = await window.ompDesktop.startGuidedGoal(current, objective?.trim() || '');
      if (current !== owner) return;
      if (result?.status !== 'started') {
        turnStatus.className = 'error';
        turnStatus.textContent = result?.message || 'OMP could not start Guided Goal.';
        return;
      }
      guidedGoalInterviewActive = true;
      turnStatus.className = '';
      turnStatus.textContent = 'Guided Goal interview started…';
      started = true;
      onChanged?.();
    } catch {
      turnStatus.className = 'error';
      turnStatus.textContent = 'Could not start Guided Goal. Your draft was kept.';
    } finally {
      busy = false;
      controls();
    }
    if (started) promptText.focus();
    return;
  }
  if (mode === 'plan') pendingPlanLabel = activeMode === mode ? 'Leaving Plan…' : 'Entering Plan…';
  else if (mode === 'vibe') pendingPlanLabel = activeMode === mode ? 'Leaving Vibe…' : 'Entering Vibe…';
  busy = true;
  controls();
  let changed = false;
  try {
    if (await openControlWriter(true) === undefined || !await ensureInteractive(mode)) return;
    if (!document.getElementById('plan-review-card').hidden || dialogWaiting || identityBlocked) return;
    const current = owner;
    const result = await window.ompDesktop.setInteractiveMode(current, mode, action, objective?.trim(), options.tokenBudget);
    if (current !== owner) return;
    if (result.status !== 'changed') {
      turnStatus.className = 'error';
      turnStatus.textContent = result.message || `OMP could not ${action} ${mode} mode.`;
      return;
    }
    activeMode = result.mode;
    activeGoalObjective = activeMode === 'goal' ? result.objective || objective || '' : '';
    if (mode === 'goal') {
      activeGoal = result.goal ?? (action === 'drop' ? null : activeGoal);
      goalCard.update(activeGoal);
    }
    planRequested = activeMode === 'plan';
    if (mode === 'vibe') {
      void window.ompDesktop.listVibeWorkers(current).then(res => {
        if (current === owner && res?.status === 'ready') {
          subagentsView.updateVibeWorkers(res.workers);
          vibeWorkerPanels.updateWorkers(res.workers);
        }
      }).catch(() => {});
    }
    turnStatus.textContent = '';
    changed = true;
    onChanged?.();
  } catch {
    turnStatus.className = 'error';
    turnStatus.textContent = `Could not confirm ${mode === 'plan' ? 'Plan' : mode === 'vibe' ? 'Vibe' : 'Goal'} mode. Your draft was kept.`;
  } finally {
    pendingPlanLabel = '';
    busy = false;
    controls();
  }
  if (changed) promptText.focus();
}

async function startAuditVibeHunt(payload) {
  const prompt = typeof payload?.prompt === 'string' ? payload.prompt.trim() : '';
  if (!prompt) {
    composerStatus('Stage 2 hunt prompt is empty.');
    return { status: 'error', message: 'Empty hunt prompt.' };
  }
  const profile = currentProfile();
  if (!(profile?.mode === 'named' && profile?.name === 'security')) {
    composerStatus('Switch to the `security` OMP profile to start Stage 2 Vibe Hunt.');
    auditPanel.refresh?.();
    return { status: 'error', message: 'Security profile required.' };
  }
  if (payload?.reused && payload?.huntStatus && !['pending', 'awaiting_gap_closure'].includes(payload.huntStatus)) {
    composerStatus(`Hunt ${payload.runId || ''} is already ${payload.huntStatus}; inspect Vibe workers or cancel it first.`);
    auditPanel.refresh?.();
    return { status: 'error', message: 'Hunt is already active.' };
  }
  const reviewPending = !document.getElementById('plan-review-card').hidden;
  const idle = connected && owner !== undefined && !turnBusy && !followUps.hasRows() && !compaction &&
    !dialogWaiting && !reviewPending && !busy && !admitting && !aborting && !changingOptions &&
    !identityBlocked && !selectionProblem;
  if (!idle) {
    composerStatus('Wait for the active security chat to settle before starting the Vibe Hunt. The pending hunt can be retried.');
    auditPanel.refresh?.();
    return { status: 'error', message: 'Chat is not idle.' };
  }
  if (activeMode !== 'vibe') {
    await changeInteractiveMode('vibe');
    if (activeMode !== 'vibe') {
      composerStatus('Could not enter Vibe mode; the pending hunt was left retryable.');
      auditPanel.refresh?.();
      return { status: 'error', message: 'Vibe mode not confirmed.' };
    }
  }
  await submitSnapshot(owner, { text: prompt, images: [], files: [] }, {});
  auditPanel.refresh?.();
  return { status: 'submitted', runId: payload?.runId || null };
}

goalObjectiveDialog.addEventListener('close', () => {
  const intent = goalModeIntent;
  goalModeIntent = undefined;
  if (!intent || intent.owner !== owner || intent.draftKey !== draftKey) return;
  if (goalObjectiveDialog.returnValue !== 'enter') { promptText.focus(); return; }
  const objective = goalObjectiveInput.value.trim();
  const rawBudget = goalTokenBudgetInput.value.trim();
  const tokenBudget = rawBudget ? Number(rawBudget) : undefined;
  if (rawBudget && (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0)) {
    composerStatus('Token budget must be a positive whole number.');
    return;
  }
  void changeInteractiveMode('goal', objective, intent.onChanged, { goalAction: intent.action, tokenBudget });
});
goalObjectiveDialog.addEventListener('click', event => {
  if (event.target === goalObjectiveDialog) goalObjectiveDialog.close('cancel');
});
// Per-million-token approximate rates [inputPer1M, outputPer1M] in USD
const MODEL_PRICING_TABLE = [
  [/opus/i, 15, 75],
  [/sonnet/i, 3, 15],
  [/haiku/i, 0.8, 4],
  [/gpt-5|gpt-6|codex/i, 2.5, 10],
  [/gpt-4o-mini|o4-mini|o3-mini/i, 0.6, 2.4],
  [/gpt-4o|o3|o1/i, 2.5, 10],
  [/gemini.*pro/i, 1.25, 10],
  [/gemini.*flash/i, 0.15, 0.6],
  [/deepseek/i, 0.27, 1.1],
];

function estimateGoalCostUsd(tokens) {
  if (!Number.isFinite(tokens) || tokens <= 0) return null;
  const modelName = writerModel || document.getElementById('model-options-label')?.textContent || '';
  let inputRate = 2.5, outputRate = 10;
  for (const [pattern, inR, outR] of MODEL_PRICING_TABLE) {
    if (pattern.test(modelName)) { inputRate = inR; outputRate = outR; break; }
  }
  const usd = (tokens * 0.70 / 1e6) * inputRate + (tokens * 0.30 / 1e6) * outputRate;
  return { usd, inputRate, outputRate, modelLabel: modelName.replace(/^[^/]+\//, '').split(' · ')[0] || 'current model' };
}

function formatBudgetCompact(tokens) {
  if (tokens >= 1e6) return `${Number((tokens / 1e6).toFixed(2))}M`;
  if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}K`;
  return String(tokens);
}

function formatUsdApprox(usd) {
  if (usd < 0.01) return '<$0.01';
  if (usd < 1) return `~$${usd.toFixed(2)}`;
  return `~$${usd.toFixed(2)}`;
}

function syncResearchIterationsUi() {
  const raw = researchMaxIterationsInput.value.trim();
  const value = raw ? Number(raw) : undefined;
  const valid = Number.isSafeInteger(value) && value >= 1 && value <= 10000;
  researchIterationsChip.dataset.hasBudget = valid ? 'true' : 'false';
  researchIterationsChipLabel.textContent = valid ? `Max ${value} iteration${value === 1 ? '' : 's'}` : 'Max iterations (optional)';
  researchIterationsSummary.textContent = valid ? `${value} per segment` : raw ? 'Invalid value' : 'No limit';
  for (const button of researchIterationsPopover.querySelectorAll('[data-iterations]')) {
    const preset = button.dataset.iterations;
    button.setAttribute('aria-pressed', String(valid ? String(value) === preset : !raw && preset === ''));
  }
}

function closeResearchIterationsPopover() {
  if (researchIterationsPopover.hidden) return;
  researchIterationsPopover.hidePopover?.();
  researchIterationsPopover.hidden = true;
  researchIterationsChip.setAttribute('aria-expanded', 'false');
}

researchIterationsChip.addEventListener('click', () => {
  if (!researchIterationsPopover.hidden) { closeResearchIterationsPopover(); return; }
  closeModesMenu();
  composerCommands.dismiss();
  syncResearchIterationsUi();
  researchIterationsPopover.hidden = false;
  researchIterationsPopover.showPopover?.();
  const rect = researchIterationsChip.getBoundingClientRect();
  const popH = researchIterationsPopover.offsetHeight || 170;
  const popW = researchIterationsPopover.offsetWidth || 304;
  const left = Math.max(8, Math.min(rect.left, innerWidth - popW - 8));
  const top = rect.top - popH - 8 >= 8 ? rect.top - popH - 8 : Math.min(innerHeight - popH - 8, rect.bottom + 8);
  researchIterationsPopover.style.left = `${left}px`;
  researchIterationsPopover.style.top = `${top}px`;
  researchIterationsChip.setAttribute('aria-expanded', 'true');
});

for (const button of researchIterationsPopover.querySelectorAll('[data-iterations]')) {
  button.addEventListener('click', () => {
    researchMaxIterationsInput.value = button.dataset.iterations;
    syncResearchIterationsUi();
  });
}
researchMaxIterationsInput.addEventListener('input', syncResearchIterationsUi);
document.getElementById('research-iterations-done').addEventListener('click', () => {
  syncResearchIterationsUi();
  closeResearchIterationsPopover();
  promptText.focus();
});
researchMaxIterationsInput.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || !pendingResearchDraft) return;
  event.preventDefault();
  closeResearchIterationsPopover();
  promptText.focus();
});

function syncGoalBudgetUi() {
  const raw = goalBudgetInline.value.trim();
  const num = raw ? Number(raw) : 0;
  const valid = Number.isSafeInteger(num) && num > 0;
  goalBudgetChip.dataset.hasBudget = valid ? 'true' : 'false';
  if (valid) {
    const est = estimateGoalCostUsd(num);
    const costStr = est ? formatUsdApprox(est.usd) : '';
    goalBudgetChipLabel.textContent = `${formatBudgetCompact(num)} tokens${costStr ? ` (${costStr})` : ''}`;
    goalBudgetCost.textContent = costStr || `${formatBudgetCompact(num)} tokens`;
    goalBudgetNote.textContent = est
      ? `Approx. 70% in ($${est.inputRate}/M) + 30% out ($${est.outputRate}/M) · ${est.modelLabel}`
      : 'Approx. cost assumes 70% input / 30% output tokens.';
    goalBudgetSlider.value = String(Math.min(2000000, num));
  } else {
    goalBudgetChipLabel.textContent = 'Token budget (optional)';
    goalBudgetCost.textContent = 'No limit';
    goalBudgetNote.textContent = 'Approx. cost assumes 70% input / 30% output tokens.';
    goalBudgetSlider.value = '0';
  }
  for (const btn of goalBudgetPopover.querySelectorAll('[data-budget]')) {
    const val = btn.dataset.budget;
    btn.setAttribute('aria-pressed', String(valid ? String(num) === val : val === ''));
  }
}

function closeGoalBudgetPopover() {
  if (goalBudgetPopover.hidden) return;
  goalBudgetPopover.hidePopover?.();
  goalBudgetPopover.hidden = true;
  goalBudgetChip.setAttribute('aria-expanded', 'false');
}

goalBudgetChip?.addEventListener('click', () => {
  if (!goalBudgetPopover.hidden) { closeGoalBudgetPopover(); return; }
  closeModesMenu();
  composerCommands.dismiss();
  syncGoalBudgetUi();
  goalBudgetPopover.hidden = false;
  goalBudgetPopover.showPopover?.();
  const rect = goalBudgetChip.getBoundingClientRect();
  const popH = goalBudgetPopover.offsetHeight || 210;
  const popW = goalBudgetPopover.offsetWidth || 312;
  const left = Math.max(8, Math.min(rect.left, innerWidth - popW - 8));
  const top = rect.top - popH - 8 >= 8 ? rect.top - popH - 8 : Math.min(innerHeight - popH - 8, rect.bottom + 8);
  goalBudgetPopover.style.left = `${left}px`;
  goalBudgetPopover.style.top = `${top}px`;
  goalBudgetChip.setAttribute('aria-expanded', 'true');
});

for (const btn of goalBudgetPopover?.querySelectorAll('[data-budget]') || []) {
  btn.addEventListener('click', () => {
    goalBudgetInline.value = btn.dataset.budget;
    syncGoalBudgetUi();
  });
}
goalBudgetSlider?.addEventListener('input', () => {
  const val = Number(goalBudgetSlider.value);
  goalBudgetInline.value = val > 0 ? String(val) : '';
  syncGoalBudgetUi();
});
goalBudgetInline?.addEventListener('input', syncGoalBudgetUi);
document.getElementById('goal-budget-done')?.addEventListener('click', () => {
  syncGoalBudgetUi();
  closeGoalBudgetPopover();
  promptText.focus();
});
document.addEventListener('pointerdown', event => {
  if (!researchIterationsPopover.hidden && !researchIterationsChip.contains(event.target) && !researchIterationsPopover.contains(event.target)) {
    closeResearchIterationsPopover();
  }
  if (!goalBudgetPopover.hidden && !goalBudgetChip.contains(event.target) && !goalBudgetPopover.contains(event.target)) {
    closeGoalBudgetPopover();
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !researchIterationsPopover.hidden) {
    event.preventDefault();
    closeResearchIterationsPopover();
    researchIterationsChip.focus();
    return;
  }
  if (event.key === 'Escape' && !goalBudgetPopover.hidden) {
    event.preventDefault();
    closeGoalBudgetPopover();
    goalBudgetChip.focus();
  }
});

goalBudgetInline?.addEventListener('keydown', event => {
  if (event.key === 'Enter' && pendingGoalDraft) {
    event.preventDefault();
    closeGoalBudgetPopover();
    promptText.focus();
  }
});
document.getElementById('clear-active-mode').addEventListener('click', () => {
  if (queuedModeAction) {
    queuedModeAction = null;
    turnStatus.textContent = '';
    controls();
    promptText.focus();
    return;
  }
  if (pendingResearchDraft) {
    pendingResearchDraft = false;
    researchMaxIterationsInput.value = '';
    closeResearchIterationsPopover();
    controls();
    promptText.focus();
    return;
  }
  if (pendingGoalDraft) {
    pendingGoalDraft = null;
    goalBudgetInline.value = '';
    controls();
    promptText.focus();
    return;
  }
  if (guidedGoalInterviewActive && activeMode !== 'goal') {
    guidedGoalInterviewActive = false;
    controls();
    promptText.focus();
    return;
  }
  if (activeMode === 'goal' || activeGoal?.status === 'active' || activeGoal?.status === 'paused') {
    void changeInteractiveMode('goal', undefined, undefined, { goalAction: 'drop' });
  } else {
    void changeInteractiveMode(activeMode);
  }
});
window.ompDesktop.onInteractiveMode(update => {
  if (update.generation !== owner || !['tools', 'plan', 'goal', 'vibe'].includes(update.mode)) return;
  activeMode = update.mode;
  void modelOptions.refresh();
  if (activeMode === 'vibe') {
    const current = owner;
    void window.ompDesktop.listVibeWorkers(current).then(res => {
      if (current === owner && res?.status === 'ready') {
        subagentsView.updateVibeWorkers(res.workers);
        vibeWorkerPanels.updateWorkers(res.workers);
      }
    }).catch(() => {});
  }
  if (activeMode === 'goal') guidedGoalInterviewActive = false;
  activeGoalObjective = activeMode === 'goal' ? update.objective || '' : '';
  if (update.goal !== undefined) {
    activeGoal = update.goal || null;
    goalCard.update(activeGoal);
  } else if (activeMode !== 'goal' && activeGoal && (activeGoal.status === 'active' || activeGoal.status === 'paused')) {
    activeGoal = null;
    goalCard.update(null);
  }
  planRequested = activeMode === 'plan';
  controls();
});
window.ompDesktop.onGoalState?.(update => {
  if (!update || update.generation !== owner) return;
  applyGoalState(update.goal);
});
function closeModesMenu() {
  if (addMenu.hidden) return;
  addMenu.hidePopover();
  addMenu.hidden = true;
  addTrigger.setAttribute('aria-expanded', 'false');
}
addTrigger.addEventListener('click', () => {
  if (!addMenu.hidden) { closeModesMenu(); return; }
  composerCommands.dismiss();
  addMenu.hidden = false;
  addMenu.showPopover();
  const rect = addTrigger.getBoundingClientRect();
  const menuHeight = addMenu.offsetHeight || 88;
  const menuWidth = addMenu.offsetWidth || 184;
  const left = Math.max(8, Math.min(rect.left, innerWidth - menuWidth - 8));
  const top = rect.top - menuHeight - 8 >= 8 ? rect.top - menuHeight - 8 : Math.min(innerHeight - menuHeight - 8, rect.bottom + 8);
  addMenu.style.left = `${left}px`;
  addMenu.style.top = `${top}px`;
  addTrigger.setAttribute('aria-expanded', 'true');
});
addMenu.addEventListener('click', event => {
  const mode = event.target.closest('[data-mode]')?.dataset.mode;
  if (!mode) return;
  closeModesMenu();
  void changeInteractiveMode(mode);
});
document.addEventListener('pointerdown', event => {
  if (!addTrigger.contains(event.target) && !addMenu.contains(event.target)) closeModesMenu();
  if (!modeSuggestions.contains(event.target) && !promptText.contains(event.target) && !sendPrompt.contains(event.target))
    composerCommands.dismiss();
});
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || addMenu.hidden) return;
  const restore = addMenu.contains(document.activeElement);
  closeModesMenu();
  if (restore) addTrigger.focus();
});

function composerScope() {
  if (!cliReady || identityBlocked || selectionProblem) return;
  if (connected) return { owner };
  if (highlightedHandle && highlightedHandle === selected?.handle && !catalogBusy) return { handle: highlightedHandle };
  if (unfiledPreview) return {};
}

function composerStatus(message, error = true) {
  turnStatus.className = error ? 'error' : '';
  turnStatus.textContent = message;
}

function renderComposerMcp({ servers, limited, toolsDisabled }) {
  const labels = { connected: 'Connected', connecting: 'Connecting', disconnected: 'Disconnected' };
  const list = document.getElementById('mcp-status-servers');
  list.replaceChildren();
  for (const { name, status } of servers) {
    const term = document.createElement('dt'), value = document.createElement('dd');
    term.textContent = name;
    value.textContent = labels[status];
    list.append(term, value);
  }
  document.getElementById('mcp-status-message').textContent = toolsDisabled ? 'Tools are off in this chat.' :
    limited ? 'Showing the first 100 servers.' : servers.length ? '' : 'OMP hasn’t reported any MCP servers for this chat.';
  mcpStatusRefresh.disabled = Boolean(toolsDisabled);
}
mcpStatusRefresh.addEventListener('click', async () => {
  const view = mcpStatusView;
  if (!view || view.owner !== owner) return;
  mcpStatusRefresh.disabled = true;
  try {
    const result = await window.ompDesktop.listComposerMcp(view.owner);
    if (view !== mcpStatusView || view.owner !== owner || !mcpStatusDialog.open) return;
    if (result.status === 'ready') renderComposerMcp(result);
    else throw new Error();
  } catch {
    if (view !== mcpStatusView || !mcpStatusDialog.open) return;
    document.getElementById('mcp-status-servers').replaceChildren();
    document.getElementById('mcp-status-message').textContent = 'OMP could not refresh MCP server status.';
    mcpStatusRefresh.disabled = false;
  }
});
mcpStatusDialog.addEventListener('close', () => {
  mcpStatusView = undefined;
  if (!promptText.disabled) promptText.focus();
});

async function compactContext(current, clearCommand, command) {
  const divider = appendContextDivider('Compacting context…');
  compaction = divider;
  busy = false;
  composerStatus('', false);
  clearCommand();
  const clearedRevision = chatDrafts.revision();
  const epoch = settlementEpoch;
  controls();
  promptText.focus();

  try {
    const result = await window.ompDesktop.compactComposerContext(current).catch(() => ({ status: 'uncertain' }));
    if (current !== owner || compaction !== divider) return;
    if (result.status === 'completed') {
      savedRetryEntry = undefined;
      sessionInfo.refresh();
      divider.firstElementChild.textContent = 'Context compacted';
      // The CLI has completed. Refresh is presentation only: leave
      // the editor and model picker available while a long journal is read.
      void refreshSettledHistory(current, epoch).catch(() => {});
    } else {
      const uncertain = result.status === 'uncertain' || identityBlocked;
      divider.firstElementChild.textContent = uncertain ? 'Compaction not confirmed. Check this chat before retrying.' :
        result.message || 'OMP did not confirm compaction.';
      if (uncertain) followUps.pause();
      if (chatDrafts.revision() === clearedRevision && !promptText.value) {
        promptText.value = command;
        promptText.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  } finally {
    if (compaction === divider) { compaction = undefined; controls(); }
  }
}

async function runComposerCommand(command) {
  if (command.message) return composerStatus(command.message);
  const { action } = command;
  if (action === 'autoresearch') {
    const scope = composerScope();
    if (!scope) return composerStatus('Open a chat with OMP before using /autoresearch.');
    const text = composerSkill.text(), revision = chatDrafts.revision(), projectProfile = draftScope();
    const unchanged = () => revision === chatDrafts.revision() && text === composerSkill.text() && projectProfile === draftScope();
    const clearDraft = () => {
      if (!unchanged()) return;
      promptText.value = '';
      promptText.dispatchEvent(new Event('input', { bubbles: true }));
    };
    if (command.stop) {
      if (researchBusy()) return composerStatus('Wait for the current autoresearch action to finish.');
      if (!connected || !interactive || owner === undefined)
        return composerStatus('Open an interactive OMP chat before stopping autoresearch.');
      return researchControl('stop', undefined, { onChanged: clearDraft });
    }
    if (researchBusy()) return composerStatus('Wait for the current autoresearch action to finish.');
    if (!canPrepareMode() || turnBusy || followUps.hasRows() || compaction)
      return composerStatus('Wait for the current chat work and queue to settle, then start autoresearch.');
    return researchControl('start', command.objective, { onChanged: clearDraft });
  }
  const allowDuringTurn = action === 'btw' || action === 'plan' || action === 'vibe' || action === 'goal' || action === 'guided-goal';
  if ((!allowDuringTurn && (turnBusy || followUps.hasRows())) || compaction) {
    return composerStatus('Wait for the current chat work and queue to settle, then send the command again.');
  }
  const scope = composerScope();
  if (!scope || (!allowDuringTurn && cannotSwitch()) || busy || Boolean(setupPurpose) || !document.getElementById('plan-review-card').hidden)
    return composerStatus('Finish the current chat action before using a command.');
  const text = composerSkill.text(), revision = chatDrafts.revision(), projectProfile = draftScope();
  const unchanged = () => revision === chatDrafts.revision() && text === composerSkill.text() && projectProfile === draftScope();
  const replaceText = value => {
    if (!unchanged()) return;
    promptText.value = value;
    promptText.dispatchEvent(new Event('input', { bubbles: true }));
  };
  if (action === 'plan' || action === 'vibe' || action === 'goal' || action === 'guided-goal') {
    if (!canPrepareMode()) return composerStatus('Plan, Vibe, and Goal require a configured-tools chat.');
    return changeInteractiveMode(action, command.objective, () => replaceText(''), { goalAction: command.goalAction });
  }
  if (action === 'btw') {
    if (turns.children.length === 0) return composerStatus('Side chat (/btw) requires a chat with existing conversation.');
    if (!cliSupports('19.4.7')) return composerStatus('This installed OMP version cannot run Side chat (/btw).');
    // Picked from the / suggestion menu: prefill "/btw " so the user can type their prompt and hit Enter.
    if (command.text === '/btw' && !command.question) {
      replaceText('/btw ');
      promptText.focus();
      promptText.setSelectionRange(promptText.value.length, promptText.value.length);
      return;
    }
    const draft = promptText.value, currentOwner = owner;
    composerStatus('', false);
    if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click();
    workspacePanels.openSideChat();
    if (command.question) {
      if (await sideChatPanel.askNewTopic(command.question) && owner === currentOwner && promptText.value === draft)
        replaceText('');
    } else {
      sideChatPanel.focusInput();
    }
    return;
  }
  if (['skill', 'advisor', 'extended-context', 'compact', 'mcp'].includes(action) && !cliSupports('19.4.7'))
    return composerStatus('This installed OMP version cannot verify that command.');
  if (action === 'mcp' && !connected) return composerStatus('MCP status is only available in a connected chat.');
  if (action === 'skill') {
    if (command.range) {
      if (!composerSkill.select(command.name, command.range)) return composerStatus('This skill name does not fit in the composer.');
      return;
    }
    if (connected) return submitDraft(owner, command);
  }

  let current;
  busy = true;
  controls();
  try {
    if (action === 'skill') {
      // A passive result cannot authorize dispatch, but a missing skill must
      // not claim a writer just to discover that it is unavailable.
      const offers = await window.ompDesktop.listComposerSkills(scope);
      if (!unchanged()) return;
      if (offers.status !== 'ready') return composerStatus(offers.message || 'OMP could not verify skills for this chat.');
      if (!offers.skills.some(skill => skill.name === command.name))
        return composerStatus('This skill is not offered in this chat. Reopen the command picker and choose again.');
    }
    current = await openControlWriter(true);
    if (current === undefined || current !== owner || !unchanged()) return;
    if (action === 'skill') await submitDraft(current, command);
    if (action === 'advisor') {
      const result = await window.ompDesktop.setComposerAdvisor(current, command.enabled);
      if (current !== owner || !unchanged()) return;
      if (result.status !== 'changed') return composerStatus(result.message || 'OMP did not confirm the Advisor change.');
      const status = { enabled: 'Advisor enabled for this chat.', disabled: 'Advisor disabled for this chat.',
        'no-model': 'Advisor enabled, but no model is assigned to the Advisor role.' }[result.advisor];
      if (!status) return composerStatus('OMP did not confirm the Advisor change.');
      advisorOverriddenForChat = true;
      advisorState = {
        enabled: result.advisor === 'enabled' || result.advisor === 'no-model',
        noModel: result.advisor === 'no-model',
      };
      renderAdvisorChip();
      replaceText('');
      composerStatus(status, false);
    }
    if (action === 'extended-context') {
      const key = liveContextKey();
      ++contextReadEpoch;
      const result = await window.ompDesktop.composerExtendedContext(current, command.value);
      if (current !== owner || key !== liveContextKey()) return;
      ++contextReadEpoch;
      contextChip.hidden = result?.status !== 'ready' || result.enabled !== true;
      if (result?.status !== 'ready' || typeof result.enabled !== 'boolean')
        return composerStatus(result?.message || 'OMP did not confirm Extended context. Your draft was kept.');
      if (!command.keepDraft) replaceText('');
      const state = result.enabled ? 'on' : 'off';
      composerStatus(command.value !== 'status' && command.value !== state
        ? 'OMP reports Extended context is still ' + state + '. A higher-priority setting may override your choice.'
        : 'Extended context is ' + state + (result.enabled ? ' where the model supports it.' : '.'), false);
    }
    if (action === 'compact') await compactContext(current, () => replaceText(''), text);
    if (action === 'mcp') {
      const result = await window.ompDesktop.listComposerMcp(current);
      if (current !== owner || !unchanged()) return;
      if (result.status !== 'ready') return composerStatus('OMP could not report this chat’s MCP server status.');
      replaceText('');
      composerStatus('', false);
      mcpStatusView = { owner: current };
      renderComposerMcp(result);
      mcpStatusDialog.showModal();
    }
  } catch { composerStatus('OMP could not confirm this command. Your draft was kept.'); }
  finally { busy = false; controls(); }
  if (['advisor', 'extended-context'].includes(action) && current === owner && connected) promptText.focus();
  if ((action === 'model' || action === 'effort') && current !== undefined && current === owner && unchanged())
    modelOptions.openView(action, () => { if (current === owner) replaceText(''); });
}
async function showInteractiveView() {
  if (!connected) return;
  if (!interactive) {
    const result = await window.ompDesktop.switchInteractive(owner);
    if (result.status !== 'ready') {
      connectionStatus.textContent = result.message || 'Interactive OMP is unavailable.';
      return;
    }
    owner = result.generation;
    modelOptions.session(owner, result.model, result.effort);
    interactive = true;
    writerProject = result.cwd;
    activeMode = ['plan', 'goal'].includes(result.activeMode) ? result.activeMode : 'tools';
    activeGoalObjective = activeMode === 'goal' ? result.activeObjective || '' : '';
    planRequested = activeMode === 'plan';
    showIdentity(result);
    if (result.pendingReview) planCard.render(result.pendingReview);
    void syncResearchState();
    controls();
  }
  const rect = document.querySelector('.conversation').getBoundingClientRect();
  const result = await window.ompDesktop.showInteractive(owner, {
    x: Math.floor(rect.x), y: Math.floor(rect.y), width: Math.floor(rect.width), height: Math.floor(rect.height),
  });
  if (result.status !== 'ready') connectionStatus.textContent = result.message || 'Terminal view could not open.';
  else {
    const close = document.getElementById('close-interactive-view');
    close.dataset.setup = '';
    close.textContent = 'Return to chat';
    close.hidden = false;
  }
}
document.getElementById('open-interactive-omp').addEventListener('click', showInteractiveView);
window.ompDesktop.onTerminalLayout(update => {
  if (update.generation === owner && interactive && !document.getElementById('close-interactive-view').hidden)
    void showInteractiveView();
});
new ResizeObserver(() => {
  if (interactive && !document.getElementById('close-interactive-view').hidden) void showInteractiveView();
}).observe(document.querySelector('.conversation'));
function connectionClosed({ generation, message }) {
  if (generation !== owner) return;
  flushBrowserReply();
  planCard.event({ type: 'closed' });
  planRequested = false;
  activeMode = 'tools';
  activeGoalObjective = '';
  activeGoal = null;
  pendingGoalDraft = null;
  guidedGoalInterviewActive = false;
  goalBudgetInline.value = '';
  goalCard.clear();
  interactive = false;
  document.getElementById('close-interactive-view').hidden = true;
  const unconfirmed = admitting;
  const wasWorking = turnBusy || unconfirmed;
  beginSettlementEpoch();
  pendingPlanLabel = '';
  queuedModeAction = null;
  pendingOptimisticUser = null;
  backgroundSubagentsBusy = false;
  if (compaction) compaction.firstElementChild.textContent = 'Connection closed before compaction was confirmed.';
  compaction = undefined;
  followUps.pause('', true);
  followUps.count(0);
  dailyWire = dialogWaiting = queueReady = false;
  retryOffer = false;
  savedRetryEntry = undefined;
  owner = undefined;
  pendingSendTo = undefined;
  pendingDraftKey = undefined;
  resetResearchState();
  settlingHistory = settledRefreshStarted = false;
  writerModel = writerProject = undefined;
  changingOptions = false;
  modelOptions.session(undefined);
  for (const card of toolCards.values()) {
    if (['requested', 'running'].includes(card.item.dataset.toolState)) setToolState(card, 'interrupted');
  }
  activity.finish();
  identityBlocked = accepting = admitting = aborting = false;
  acceptContinuation.hidden = true;
  turnBusy = false;
  if (wasWorking) {
    turnStatus.className = 'error';
    turnStatus.textContent = unconfirmed ? 'OMP did not confirm admission. Your draft was kept; check the chat before sending again.' :
      'Connection closed before the reply settled. Check the CLI session.';
  }
  connected = false;
  highlightedHandle = writerPanelHandle = undefined;
  document.getElementById('connection-session').textContent = '';
  setPanelScope({ handle: undefined });
  showSummary();
  connectionDetails.hidden = true;
  connectionStatus.className = message === 'Disconnected from OMP.' ? '' : 'error';
  connectionStatus.textContent = unconfirmed ?
    'OMP did not confirm admission. Your draft was kept; check the chat before sending again.' : message;
  if (!closingWriter) {
    if (!filedDraft && draftKey && hasDraft()) {
      // No real journal yet: keep the same editable local draft. Do not
      // auto-retry a prompt whose admission may have been interrupted.
      unfiledPreview = true;
    } else if (!filedDraft) leaveUnfiledChat();
    else if (selected) {
      // Re-enable a filed composer/model picker only after the host revalidates
      // this preview against its original identity. Never reconnect or resend.
      void loadSessions();
    }
  }
  controls();
}
window.ompDesktop.onConnectionClosed(update => {
  if (openingEvents && owner === undefined) openingEvents.push({ ...update, kind: 'closed' });
  else connectionClosed(update);
});

async function closeWriter(forSwitch) {
  if (!connected) return true;
  followUps.pause();
  const current = owner;
  closingWriter = true;
  let result;
  try {
    const disconnect = () => window.ompDesktop.disconnect(current, forSwitch);
    result = forSwitch ? await sessionLoadStatus.track('Closing previous chat…', disconnect) : await disconnect();
    if (result.status === 'disconnected' && owner === current) {
      connectionClosed({ generation: current, message: 'Disconnected from OMP.' });
    }
  } finally { closingWriter = false; }
  if (result.status !== 'disconnected') {
    connectionStatus.className = 'error';
    connectionStatus.textContent = result.message;
    return false;
  }
  return result;
}

async function openPreview(row, match) {
  const revision = catalogRevision;
  const current = () => revision === catalogRevision && selected === row && !connected;
  let message;
  try {
    const selection = await sessionLoadStatus.track('Opening saved session…', () =>
      window.ompDesktop.selectSession({ handle: row.handle }));
    if (!current()) return;
    message = selection.message;
    if (selection.status === 'selected' && selection.handle === row.handle) {
      if (!selection.draftKey || (filedDraft && draftKey !== selection.draftKey && hasDraft())) {
        setSelected(row, 'This saved chat changed. Open its current row to continue.');
        return;
      }
      if (draftKey !== selection.draftKey) switchDraft(selection.draftKey, true);
      highlightedHandle = row.handle;
      setPanelScope({ handle: row.handle });
      const preview = await sessionLoadStatus.track('Loading messages…', () => window.ompDesktop.previewSession(row.handle));
      if (!current()) return;
      if (preview.status === 'ready') {
        turnPreview.hidden = false;
        savedContext = preview.context;
        savedPreviewCost = preview.savedCost;
        if (preview.savedModel) {
          modelOptions.preview(preview.savedModel, preview.savedEffort);
          chatModel.textContent = preview.savedModel;
        }
        if (preview.context || preview.savedCost != null) {
          sessionInfo.setPreview({ context: preview.context, cost: preview.savedCost });
        }
        const anchor = installHistory(preview.history, match, preview.leafId, preview.parentLink);
        if (preview.pendingPlanReview) planCard.render({ ...preview.pendingPlanReview, reopened: true });
        savedRetryEntry = preview.failedEntryId;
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
    installHistory(result.history, undefined, result.leafId, result.parentLink);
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

async function startWriter(row, recovery, assistantTicket) {
  connectionStatus.textContent = row ? 'Checking the saved file and writer lease…' : 'Starting the installed OMP in this project…';
  sessionNavigator.setRowError(row?.handle);
  openingEvents = [];
  try {
    const mode = assistantTicket ? 'tools' : chatMode.value;
    const options = { mode, ...(recovery && { recovery }), ...(assistantTicket && { assistantTicket }) };
    const result = await sessionLoadStatus.track(row ? 'Resuming saved chat…' : 'Starting chat…', () => row
      ? window.ompDesktop.resumeSession({ handle: row.handle, ...options })
      : window.ompDesktop.connect({ profile: currentProfile(), newChat: true, ...options }));
    if (result.status !== 'ready') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = result.message;
      if (typeof result.message === 'string' && /No default OMP model/i.test(result.message)) {
        showFirstRun(true);
        document.getElementById('first-run-provider').hidden = false;
        firstRunStatus.textContent = 'No default OMP model is selected. Configure a provider or run setup, then retry.';
      }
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
      if (result.modelRetry) {
        const scope = JSON.stringify([project, currentProfile(), row?.handle, mode]);
        const current = () => !connected && !busy &&
          JSON.stringify([project, currentProfile(), selected?.handle, chatMode.value]) === scope;
        window.offerModelRetry({ container: turnStatus, from: result.modelRetry.from, current,
          list: () => window.ompDesktop.roleChoices({ profile: currentProfile(), scope: 'global', role: 'default', query: '' }),
          retry: async model => {
            if (!current()) return;
            busy = true; controls();
            try { await startWriter(row, { token: result.modelRetry.token, model }); }
            catch { connectionStatus.textContent = 'Could not reopen the chat. No prompt was sent.'; }
            finally { busy = false; controls(); }
          },
        });
      }
      return;
    }
    highlightedHandle = undefined;
    owner = result.generation;
    writerModel = result.model;
    modelOptions.session(owner, writerModel, result.effort);
    writerProject = result.cwd;
    connected = true;
    dailyWire = result.dailyWire === true;
    queueReady = dailyWire && !result.continuation;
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

function chooseNewChatWorkspace() {
  if (!canNavigate()) return;
  if (aiAssistant?.isActive()) void aiAssistant.deactivate();
  document.getElementById('new-chat-folder').textContent = project;
  newChatDialog.returnValue = '';
  newChatDialog.showModal();
}
newChatDialog.addEventListener('close', async () => {
  if (!canNavigate()) return;
  if (newChatDialog.returnValue === 'current') return navigate();
  if (newChatDialog.returnValue !== 'browse') return;
  busy = true;
  controls();
  let choice;
  try { choice = await window.ompDesktop.chooseProject(); }
  catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not choose a workspace. Your chat was kept.';
  }
  finally { busy = false; controls(); }
  if (choice?.status === 'selected') await navigate(undefined, undefined, undefined, choice);
});

async function navigate(row, match, unsentKey, folder, localTarget = false, verifiedCatalogLink = false) {
  if (localTarget ? (!cliReady || !project || busy) : !canNavigate()) return;
  if (aiAssistant?.isActive()) await aiAssistant.deactivate();
  if (row && !match && !verifiedCatalogLink && !sessionNavigator.has(row.handle)) return;
  const sameChat = row && selected?.handle === row.handle;
  if (!match && sameChat && !selectionProblem && (connected || highlightedHandle === row.handle)) {
    closeSessionsRail(promptText);
    promptText.focus();
    return;
  }
  const retain = connected && (turnBusy || dialogWaiting || backgroundSubagentsBusy || planReviewPending());
  if (!localTarget && !unsentKey && (row || !folder || folder.token)) {
    let routed;
    busy = true;
    controls();
    try {
      const target = row ? { handle: row.handle } : { newChat: true, ...(folder?.token && { folderToken: folder.token }) };
      routed = await sessionLoadStatus.track(row ? 'Opening selected chat…' : 'Opening new chat…', () =>
        window.ompDesktop.routeChat({ ...target, retain }));
    } catch { routed = undefined; }
    finally { busy = false; controls(); }
    if (routed?.status === 'activated') return;
    if (routed?.status !== 'local') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = routed?.message || 'Could not open that chat in another workspace. Your current chat was kept.';
      return;
    }
    if (retain) {
      connectionStatus.className = 'error';
      connectionStatus.textContent = 'This active chat must remain open while its work is in progress.';
      return;
    }
  }
  if (retain && (unsentKey || folder?.path !== undefined && folder.path !== project)) {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'This active chat must remain open while its work is in progress.';
    return;
  }
  const snapshot = sameChat ? undefined : chatDrafts.capture();
  if (snapshot && !chatDrafts.canPark(draftKey, snapshot, unsentKey, !filedDraft && !selected?.handle)) {
    showDraftLimit();
    return;
  }
  const trigger = document.activeElement;
  let closeRail = false, anchor;
  busy = true;
  controls();
  try {
    if (!await closeWriter(true)) return;
    originalChatRow = undefined;
    viewOriginal.hidden = true;
    let nextProject;
    if (folder && folder.path !== project) {
      const result = await window.ompDesktop.useProject(folder.token);
      if (result.status !== 'selected') {
        connectionStatus.className = 'error';
        connectionStatus.textContent = result.message;
        return;
      }
      nextProject = result.path;
    }
    if (!sameChat) {
      parkDraft(snapshot);
      if (nextProject) {
        showProject(nextProject);
        clearSessionList();
        scopeDetails.hidden = true;
      }
      clearConversation();
      unfiledPreview = Boolean(unsentKey);
      switchDraft(row ? undefined : unsentKey || crypto.randomUUID());
    }
    setSelected(row || { title: 'New chat', cwd: project });
    setPanelScope({ handle: undefined });
    turnPreview.hidden = false;
    turnStatus.className = '';
    turnStatus.textContent = '';
    connectionStatus.className = '';
    closeRail = true;
    if (row) {
      connectionStatus.textContent = 'Reading saved conversation…';
      anchor = await openPreview(row, match);
    } else if (unsentKey) connectionStatus.textContent = 'Unsent chat. Sending a message starts a new OMP session.';
    else await startWriter();
    if (nextProject || (verifiedCatalogLink && selected?.handle === row?.handle && !sessionNavigator.has(row.handle))) await loadSessions();
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = row ? 'Could not open the selected chat. Refresh sessions to retry.' : 'Could not start OMP. Check Settings and choose New chat to retry.';
  } finally {
    busy = false;
    controls();
    if (closeRail) {
      const focus = anchor ?? (promptText.disabled ? chatTitle : promptText);
      closeSessionsRail(focus);
      focus.focus();
    } else if (trigger?.isConnected) trigger.focus();
  }
}

function leaveUnfiledChat(projectScope) {
  const snapshot = chatDrafts.capture();
  if (!chatDrafts.canPark(draftKey, snapshot, undefined, true)) {
    unfiledPreview = true;
    setSelected({ title: 'New chat', cwd: project });
    showDraftLimit();
    return;
  }
  parkDraft(snapshot);
  clearConversation();
  unfiledPreview = false;
  switchDraft(undefined);
  setSelected(undefined);
  turnPreview.hidden = true;
  setPanelScope(projectScope ? {} : { handle: undefined });
}

function canReconnectChat() {
  return cliReady && filedDraft && Boolean(selected?.id) && !selectionProblem &&
    !cannotSwitch() && !catalogBusy && !settlingHistory && !backgroundSubagentsBusy && !planReviewPending();
}

document.getElementById('reconnect-chat').addEventListener('click', async () => {
  if (!canReconnectChat()) return;
  const { id, cwd } = selected;
  // An interactive writer in ordinary Tools mode needs no PTY on reconnect.
  // The RPC writer reloads the enabled desktop extensions, including Computer Use.
  const restoreMode = interactive && activeMode !== 'tools' ? activeMode : undefined;
  document.getElementById('chat-info').hidePopover();
  busy = true;
  controls();
  try {
    if (!await closeWriter(true)) return;
    await loadSessions();
    if (selected?.id !== id || selected.cwd !== cwd || !highlightedHandle || selectionProblem) return;
    const current = await openControlWriter();
    if (current === undefined) return;
    if (restoreMode && !await ensureInteractive(restoreMode)) return;
    connectionStatus.textContent = 'Reconnected to OMP. No prompt was sent.';
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not reconnect to this saved chat. Your draft was kept; no prompt was sent.';
  } finally {
    busy = false;
    controls();
  }
});

async function disconnectChat() {
  if (busy || compaction || accepting || admitting || changingOptions || researchBusy() || !connected) return;
  const unfiled = !filedDraft;
  if (interactive && connected && turnBusy &&
      !window.confirm('OMP is still working on this reply. Disconnect and lose the unfinished reply?')) return;
  busy = true;
  controls();
  try {
    const result = await closeWriter(interactive && !turnBusy);
    if (!result) return;
    if (unfiled) leaveUnfiledChat(result.projectScope);
    // OMP may atomically rewrite its journal while flushing on EOF. Refresh
    // before enabling Send again; a changed inode requires a new row choice.
    if (selected) await loadSessions();
  } catch {
    connectionStatus.className = 'error';
    connectionStatus.textContent = 'Could not close the OMP connection.';
  } finally { busy = false; controls(); }
}
declineContinuation.addEventListener('click', disconnectChat);
let savedPreviewCost;
window.ompDesktop.onPreviewContextReady?.(update => {
  if (!update || connected || update.handle !== highlightedHandle) return;
  savedContext = update.context;
  sessionInfo.setPreview({ context: update.context, cost: savedPreviewCost });
});

function dismissBootSplash() {
  const splash = document.getElementById('app-boot-splash');
  if (!splash || splash.hidden) return;
  splash.classList.add('is-fading');
  setTimeout(() => { splash.hidden = true; }, 230);
}
const bootSafetyTimer = setTimeout(dismissBootSplash, 3000);
// Assistant preparation & reveal surface handlers (never mutate drafts or steal focus).
const assistantResourceDialog = document.getElementById('assistant-resource-dialog');
const assistantResourceTitle = document.getElementById('assistant-resource-title');
const assistantResourceStatus = document.getElementById('assistant-resource-status');
const assistantTerminalStream = document.getElementById('assistant-terminal-stream');
const assistantBrowserSlot = document.getElementById('assistant-browser-slot');
const assistantBrowserFrame = document.getElementById('assistant-browser-frame');
window.ompDesktop.onAssistantBrowserFrame?.(jpeg => {
  if (assistantGuestViewing !== 'browser' || !assistantResourceDialog.open) return;
  assistantBrowserFrame.src = `data:image/jpeg;base64,${jpeg}`;
});
for (const kind of ['click', 'wheel']) {
  assistantBrowserFrame.addEventListener(kind, event => {
    if (!event.isTrusted || assistantGuestViewing !== 'browser') return;
    event.preventDefault();
    const rect = assistantBrowserFrame.getBoundingClientRect();
    window.ompDesktop.assistantBrowserInput?.({
      kind: kind === 'wheel' ? 'scroll' : 'click',
      x: (event.clientX - rect.left) / rect.width,
      y: (event.clientY - rect.top) / rect.height,
      ...(kind === 'wheel' && { deltaY: event.deltaY }),
    });
  }, { passive: false });
}
assistantBrowserFrame.addEventListener('keydown', event => {
  if (!event.isTrusted || assistantGuestViewing !== 'browser' || event.key === 'Escape' ||
      event.ctrlKey || event.metaKey || event.altKey) return;
  event.preventDefault();
  window.ompDesktop.assistantBrowserInput?.({ kind: 'key', key: event.key });
});
let assistantGuestViewing = '';

function hideAssistantGuest() {
  if (!assistantGuestViewing) return;
  const kind = assistantGuestViewing;
  assistantGuestViewing = '';
  assistantBrowserFrame.hidden = true;
  assistantBrowserFrame.removeAttribute('src');
  void window.ompDesktop.assistantBrowserLayout?.({ kind, bounds: null });
}

function closeAssistantResourceDialog() {
  hideAssistantGuest();
  if (assistantResourceDialog?.open) {
    try { assistantResourceDialog.close(); } catch { /* ignore */ }
  }
}
document.getElementById('assistant-resource-close')?.addEventListener('click', closeAssistantResourceDialog);
assistantResourceDialog?.addEventListener('close', hideAssistantGuest);
new ResizeObserver(() => {
  const kind = assistantGuestViewing;
  if (!kind || !assistantResourceDialog.open) return;
  const rect = assistantBrowserSlot.getBoundingClientRect();
  if (rect.width < 32 || rect.height < 32) return;
  const bounds = { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) };
  void window.ompDesktop.assistantBrowserLayout?.({ kind, bounds }).then(result => {
    if (assistantGuestViewing !== kind) return;
    assistantResourceStatus.textContent = result?.status === 'shown'
      ? (kind === 'browser' ? 'Remote browser input stopped.' : '')
      : result?.status === 'busy' ? 'The browser is busy. Close and reopen this view after it settles.' : 'The guest cannot be displayed.';
  }).catch(() => {});
}).observe(assistantBrowserSlot);

window.ompDesktop.onAssistantRevealSurface?.(async req => {
  if (aiAssistant?.isActive()) await aiAssistant.deactivate();
  if (!req?.surface) return;
  hideAssistantGuest();
  if (req.surface === 'chat') return;
  if (req.surface === 'embedded-browser' || req.surface === 'embedded-browser-default') {
    workspacePanels.revealBrowser({
      explicit: req.surface === 'embedded-browser',
      showRail: () => { if (workspaceToggle.ariaExpanded !== 'true') workspaceToggle.click(); },
    });
    return;
  }
  if (req.surface === 'audit' && assistantResourceDialog) {
    assistantResourceTitle.textContent = 'Dot · Web3 Audit War Room';
    assistantResourceStatus.textContent = '';
    assistantTerminalStream.hidden = true;
    assistantGuestViewing = 'audit';
    assistantBrowserSlot.hidden = false;
    if (!assistantResourceDialog.open) assistantResourceDialog.showModal();
    return;
  }
  if (req.surface === 'terminal' && assistantResourceDialog) {
    const res = await window.ompDesktop.assistantResourceSnapshot?.({ kind: 'terminal' }).catch(() => null);
    assistantResourceTitle.textContent = 'Dot terminal (read-only view)';
    assistantBrowserSlot.hidden = true;
    assistantTerminalStream.hidden = false;
    if (res?.status === 'ready' && res.terminal?.open) {
      assistantResourceStatus.textContent = `State: ${res.terminal.state || 'running'}${res.terminal.truncated ? ' (rolling 64 KiB buffer truncated)' : ''}`;
      assistantTerminalStream.textContent = res.terminal.output || '(no output yet)';
    } else {
      assistantResourceStatus.textContent = 'No active Dot terminal on this chat.';
      assistantTerminalStream.textContent = '';
    }
    if (!assistantResourceDialog.open) assistantResourceDialog.showModal();
    return;
  }
  if (req.surface === 'browser' && assistantResourceDialog) {
    const res = await window.ompDesktop.assistantResourceSnapshot?.({ kind: 'browser' }).catch(() => null);
    assistantResourceTitle.textContent = 'Dot browser (manual takeover)';
    assistantTerminalStream.hidden = true;
    assistantBrowserSlot.hidden = false;
    assistantResourceStatus.textContent = res?.browser?.open ? '' : 'No active Dot browser on this chat.';
    assistantGuestViewing = res?.browser?.open ? 'browser' : '';
    assistantBrowserFrame.hidden = !assistantGuestViewing;
    if (!assistantResourceDialog.open) assistantResourceDialog.showModal();
    if (assistantGuestViewing) assistantBrowserFrame.focus();
  }
});

window.ompDesktop.onAssistantPrepare?.(async req => {
  if (!req?.ticket) return;
  const reply = (status, message) => void window.ompDesktop.assistantPrepared?.({
    ticket: req.ticket,
    status,
    ...(message ? { message } : {}),
  });
  const hasConflict = () => Boolean(
    busy || setupPurpose || accepting || admitting || aborting || compaction ||
    changingOptions || dialogWaiting || turnBusy || followUps.hasRows() ||
    !document.getElementById('plan-review-card').hidden || selectionProblem ||
    (connected && identityBlocked) || researchBusy(),
  );
  try {
    if (req.action === 'probe') {
      return reply(hasConflict() ? 'busy' : 'ready');
    }
    if (req.action === 'connect') {
      if (hasConflict()) return reply('busy', 'Chat has active work or a conflicting state.');
      if (connected && owner !== undefined) return reply('ready');
      if (selected?.handle && highlightedHandle === selected.handle) {
        const gen = await startWriter(selected, undefined, req.ticket);
        return reply(gen !== undefined && connected ? 'ready' : 'unavailable', connectionStatus.textContent);
      }
      if (req.newChat !== true) return reply('unavailable', 'No verified chat selected.');
      const gen = await startWriter(undefined, undefined, req.ticket);
      return reply(gen !== undefined && connected ? 'ready' : 'unavailable', connectionStatus.textContent);
    }
    if (req.action === 'interactive' || req.action === 'mode-interactive') {
      if (hasConflict() || !connected || interactive) {
        return reply(interactive ? 'ready' : 'busy', 'Chat cannot hand off to interactive mode right now.');
      }
      const ok = await ensureInteractive('tools', { allowUnfiledFallback: false, assistantTicket: req.ticket });
      return reply(ok && interactive ? 'ready' : 'unavailable', turnStatus.textContent);
    }
    reply('unavailable', 'Unknown assistant preparation action.');
  } catch {
    reply('unavailable', 'Assistant preparation failed.');
  }
});

controls();
void window.ompDesktop.assistantSyncCustomWorkspaces?.(loadCustomWorkspaces()).catch(() => {});
void aiAssistant?.init();
void runCli(() => window.ompDesktop.detect()).finally(() => {
  clearTimeout(bootSafetyTimer);
  dismissBootSplash();
});
