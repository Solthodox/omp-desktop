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
const turnMessages = new Map();
let turnBusy = false;
let aborting = false;
let previewMode = false;
let connected = false;
let gitBusy = false;
let gitRevision = 0;
let busy = false;
let cliReady = false;

function controls() {
  rescan.disabled = locate.disabled = chooseProject.disabled = busy || connected;
  projectPath.disabled = profileMode.disabled = profileName.disabled = textOnlyMode.disabled = busy || connected;
  inspect.disabled = busy || connected || !cliReady || !projectPath.value.trim();
  refreshGit.disabled = gitBusy || !projectPath.value.trim();
  connectOmp.disabled = busy || connected || !cliReady || !projectPath.value.trim();
  disconnectOmp.disabled = busy || !connected;
  promptText.disabled = !connected || !previewMode || turnBusy;
  sendPrompt.disabled = !connected || !previewMode || turnBusy || !promptText.value.trim();
  stopPrompt.disabled = !connected || !previewMode || !turnBusy || aborting;
}

function changedScope() {
  gitRevision++;
  turnPreview.hidden = true;
  previewMode = false;
  turnBusy = false;
  turns.replaceChildren();
  turnMessages.clear();
  gitBusy = false;
  gitFiles.replaceChildren();
  gitRoot.hidden = gitPreview.hidden = true;
  gitStatus.textContent = 'Selection changed. Refresh to inspect this project’s Git changes.';
  profileNameField.hidden = profileMode.value !== 'named';
  scopeDetails.hidden = true;
  scopeStatus.className = '';
  scopeStatus.textContent = 'Selection changed. Inspect to load the CLI scope.';
  controls();
}

function showCli(result) {
  if (result.status === 'canceled') return;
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

function addTurnMessage(label, text) {
  const item = document.createElement('li');
  const title = document.createElement('strong');
  title.textContent = label;
  const content = document.createElement('span');
  content.textContent = text;
  item.append(title, content);
  turns.append(item);
  return content;
}

promptText.addEventListener('input', controls);
window.ompDesktop.onTurn(update => {
  if (!previewMode) return;
  if (update.kind === 'delta' || update.kind === 'message') {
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
    turnStatus.textContent = update.settled ?
      `OMP reply ${update.status}; session settled.` :
      `OMP reply ${update.status}; waiting for background work to settle.`;
  } else if (update.kind === 'settled') {
    turnBusy = false;
    turnStatus.textContent = `OMP reply ${update.status}; session settled.`;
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
  const content = addTurnMessage('You', message);
  turnMessages.clear();
  turnBusy = true;
  controls();
  turnStatus.className = '';
  turnStatus.textContent = 'Submitting prompt to OMP…';
  try {
    const result = await window.ompDesktop.prompt(message);
    if (result.status === 'admitted') {
      promptText.value = '';
    } else {
      content.textContent = `Not sent: ${message}`;
      turnBusy = false;
      turnStatus.className = 'error';
      turnStatus.textContent = result.message;
    }
  } catch {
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
    const result = await window.ompDesktop.abortTurn();
    if (result.status === 'error') throw new Error(result.message);
  } catch {
    turnStatus.className = 'error';
    turnStatus.textContent = 'Could not stop the reply; disconnect if necessary.';
  } finally {
    aborting = false;
    controls();
  }
});

window.ompDesktop.onConnectionClosed(message => {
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

connectOmp.addEventListener('click', async () => {
  if (connectOmp.disabled) return;
  busy = true;
  controls();
  connectionDetails.hidden = true;
  connectionStatus.className = '';
  connectionStatus.textContent = 'Starting the installed OMP in this project…';
  try {
    const result = await window.ompDesktop.connect({
      cwd: projectPath.value.trim(),
      profile: { mode: profileMode.value, name: profileName.value.trim() },
      textOnly: textOnlyMode.checked,
    });
    if (result.status !== 'ready') {
      connectionStatus.className = 'error';
      connectionStatus.textContent = result.message;
      return;
    }
    connected = true;
    previewMode = result.textOnly === true;
    turnPreview.hidden = !previewMode;
    turns.replaceChildren();
    turnMessages.clear();
    turnBusy = false;
    promptText.value = '';
    turnStatus.className = '';
    turnStatus.textContent = 'Connected. Send a plain-text prompt; tools and extensions are off for this child.';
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
});

disconnectOmp.addEventListener('click', async () => {
  if (disconnectOmp.disabled) return;
  busy = true;
  controls();
  try { await window.ompDesktop.disconnect(); }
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
