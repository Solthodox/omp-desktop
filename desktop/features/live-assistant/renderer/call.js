(function ompLiveAssistantRenderer() {
  'use strict';

  const api = window.ompCall;
  if (!api) return;
  const $ = id => document.getElementById(id);
  const root = $('call-root');
  const input = $('call-input');
  const sendButton = $('call-send');
  const sendLabel = $('send-label');
  const micButton = $('call-mic');
  const levelsButton = $('levels-button');
  const levelBars = Array.from(document.querySelectorAll('#level-bars span'));
  const stopButton = $('stop-button');
  const foldButton = $('fold-button');
  const drawerToggle = $('drawer-toggle');
  const orbButton = $('orb-button');
  const orbLabel = $('orb-label');
  const orbStop = $('orb-stop');
  const statusLine = $('call-status');
  const note = $('call-note');
  const noteRole = $('note-role');
  const noteText = $('note-text');
  const dictationStrip = $('dictation-strip');
  const dictationState = $('dictation-state');
  const dictationPreview = $('dictation-preview');
  const dictationTimer = $('dictation-timer');
  const dictationFinish = $('dictation-finish');
  const dictationCancel = $('dictation-cancel');
  const drawer = $('call-drawer');
  const drawerElapsed = $('drawer-elapsed');
  const drawerModel = $('drawer-model');
  const serviceSelect = $('voice-service');
  let selectedVoiceService = 'omp';
  const drawerComputer = $('drawer-computer');
  const drawerApproval = $('drawer-approval');
  const reviewButton = $('drawer-review-omp');
  const muteButton = $('drawer-mute');
  const endButton = $('drawer-end');
  const dictateButton = $('drawer-dictate');
  const clearInkButton = $('drawer-clear-ink');
  const openChatButton = $('drawer-open-chat');
  const closeButton = $('drawer-close');
  const captionsDetails = $('captions-details');
  const captionList = $('caption-list');
  const shortcutSelect = $('shortcut-select');
  const shortcutStatus = $('shortcut-status');
  const xwaylandToggle = $('xwayland-toggle');
  const xwaylandStatus = $('xwayland-status');
  const emergencyStatus = $('emergency-status');

  let state = null;
  let draft = '';
  let localFolded = false;
  let localError = '';
  let localShortcutMessage = '';
  let localXwaylandMessage = '';
  let inputMode = 'voice';
  let lastActivityAt = Date.now();
  let hover = false;
  let focusInside = false;
  let lastAppendId = '';
  let sendingLocal = false;
  let callStartedAt = 0;
  let wasLive = false;
  let captionSignature = '';

  function clean(value, limit = 200) {
    return typeof value === 'string' ? value.slice(0, limit) : '';
  }
  function isLive(s) {
    if (!s) return false;
    const phase = s.voice?.phase;
    return Boolean(s.voice?.active || s.starting ||
      ['connecting', 'listening', 'working', 'speaking', 'muted'].includes(phase));
  }
  function formatTime(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
  }
  function roleLabel(role) {
    if (role === 'live-request') return 'Live request';
    if (role === 'user') return 'You';
    if (role === 'assistant') return 'Task reply';
    if (role === 'status') return 'Task';
    if (role === 'spoken-user') return 'Spoken · You';
    if (role === 'spoken-assistant') return 'Spoken · OMP';
    return 'Update';
  }
  function currentError() {
    return localError || clean(state?.voice?.error, 400) || clean(state?.dictation?.error, 400);
  }
  function statusText() {
    if (!state) return '';
    if (state.starting) return 'Confirming Live call…';
    if (state.ending) return 'Ending…';
    const error = currentError();
    if (error) return error;
    if (state.dictation?.active) {
      if (state.dictation.state === 'starting') return 'Starting microphone and speech model…';
      if (state.dictation.state === 'transcribing') return 'Transcribing…';
    }
    if (sendingLocal || state.sending) return 'Sending…';
    if (state.uncertain) return 'OMP did not confirm admission. Check the chat before sending from Live again.';
    if (state.pendingApproval) return 'Approval waiting in OMP.';
    return '';
  }
  function compactText() {
    const s = state;
    if (!s) return 'Live assistant';
    if (s.activity) {
      const verb = s.computer?.state === 'controlling' ? 'Controlling' : 'Observing';
      return s.activity.label ? `${verb} · ${clean(s.activity.label, 80)}` : verb;
    }
    if (s.pendingApproval) return 'Approval needed';
    if (s.voice?.phase === 'speaking') return 'Speaking';
    if (s.busy || s.voice?.phase === 'working') return 'Working';
    if (s.starting || s.voice?.phase === 'connecting') return 'Connecting';
    if (s.voice?.muted) return 'Muted';
    if (isLive(s)) return 'Listening';
    return 'Live assistant';
  }

  function syncDraftValue(next) {
    if (input.value !== next) input.value = next;
    draft = next;
  }
  function appendDraft(text) {
    const addition = clean(text, 8192);
    if (!addition) return;
    const current = input.value || draft;
    const joined = current ? `${current.trimEnd()} ${addition}` : addition;
    syncDraftValue(joined.slice(0, 10000));
    if (document.activeElement === input) {
      try { input.setSelectionRange(input.value.length, input.value.length); } catch { /* ignore */ }
    }
  }

  function updateNote() {
    const item = state?.note;
    if (!item || typeof item.text !== 'string' || !item.text) {
      note.hidden = true;
      noteRole.textContent = '';
      noteText.textContent = '';
      return;
    }
    note.hidden = false;
    noteRole.textContent = roleLabel(item.role);
    noteText.textContent = item.text;
    note.title = item.text;
  }
  function updateCaptions() {
    const captions = Array.isArray(state?.captions) ? state.captions : [];
    const signature = JSON.stringify(captions);
    if (signature === captionSignature) return;
    captionSignature = signature;
    captionList.replaceChildren();
    if (!captions.length) {
      const empty = document.createElement('p');
      empty.className = 'caption-empty';
      empty.textContent = 'No spoken captions yet.';
      captionList.append(empty);
      return;
    }
    for (const caption of captions) {
      const row = document.createElement('div');
      row.className = 'caption-row';
      const role = document.createElement('span');
      role.className = 'caption-role';
      role.textContent = caption.role === 'user' ? 'You · spoken' : 'OMP Live · spoken';
      const text = document.createElement('span');
      text.className = 'caption-text';
      text.textContent = `${clean(caption.text, 8192)}${caption.final ? '' : '…'}`;
      row.append(role, text);
      captionList.append(row);
    }
    captionList.scrollTop = captionList.scrollHeight;
  }
  function updateCompact() {
    if (!state) return;
    const live = isLive(state);
    if (!live) localFolded = false;
    const explicit = Boolean((state.folded || localFolded) && live);
    const blockers = Boolean(currentError() || state.pendingApproval || state.starting || state.sending ||
      state.ending || state.expanded || hover || focusInside || document.activeElement === input);
    const auto = live && !blockers && Date.now() - lastActivityAt >= 2800;
    const compact = Boolean(explicit || auto);
    root.dataset.compact = String(compact);
    const label = compactText();
    if (orbLabel.textContent !== label) orbLabel.textContent = label;
    orbStop.hidden = !live;
    orbStop.disabled = Boolean(state.ending);
  }
  function updateLevels() {
    if (!state) return;
    const levels = state.levels || { input: 0, output: 0, at: 0 };
    const age = levels.at ? Date.now() - levels.at : 1e9;
    const decay = age > 160 ? Math.pow(0.78, Math.min(12, (age - 160) / 110)) : 1;
    const muted = Boolean(state.voice?.muted);
    const inputLevel = muted ? 0 : Math.max(0, Math.min(1, Number(levels.input) || 0)) * decay;
    const outputLevel = Math.max(0, Math.min(1, Number(levels.output) || 0)) * decay;
    const values = [
      inputLevel,
      inputLevel * 0.55 + outputLevel * 0.55,
      outputLevel,
      outputLevel * 0.72 + inputLevel * 0.28,
    ];
    levelBars.forEach((bar, index) => {
      const height = 4 + Math.round(Math.min(1, values[index] || 0) * 18);
      bar.style.height = `${height}px`;
    });
  }
  function updateDictationTimer() {
    if (!state) return;
    const active = Boolean(state.dictation?.active);
    dictationStrip.hidden = !active;
    if (!active) return;
    const startedAt = Number.isFinite(state.dictation.startedAt) && state.dictation.startedAt > 0 ?
      state.dictation.startedAt : Date.now();
    const elapsed = Math.max(0, Date.now() - startedAt);
    const seconds = Math.min(state.dictation.capSeconds || 120, Math.floor(elapsed / 1000));
    dictationTimer.textContent = formatTime(seconds * 1000);
    dictationTimer.title = `Recording cap ${state.dictation.capSeconds || 120} seconds`;
    const dictState = state.dictation.state || 'idle';
    dictationState.textContent = dictState === 'starting' ? 'Starting' : dictState === 'transcribing' ? 'Transcribing' : 'Dictating';
    dictationPreview.textContent = state.dictation.preview ||
      (dictState === 'starting' ? 'Opening microphone and speech model…' : dictState === 'transcribing' ? 'Finishing transcription…' : 'Speak to dictate…');
    dictationFinish.disabled = state.ending || dictState === 'starting' || dictState === 'transcribing';
    dictationCancel.disabled = Boolean(state.ending);
  }
  function updateElapsed() {
    if (!state) return;
    const live = isLive(state);
    if (live && !callStartedAt) callStartedAt = Date.now();
    if (!live) callStartedAt = 0;
    drawerElapsed.textContent = `Elapsed ${formatTime(callStartedAt ? Date.now() - callStartedAt : 0)}`;
  }
  function updateDrawer() {
    if (!state) return;
    const expanded = Boolean(state.expanded);
    drawer.hidden = !expanded;
    drawerToggle.setAttribute('aria-expanded', String(expanded));
    drawerToggle.title = expanded ? 'Hide Live assistant details' : 'Live assistant details';
    drawerToggle.setAttribute('aria-label', expanded ? 'Hide Live assistant details' : 'Live assistant details');
    endButton.disabled = Boolean(state.ending);
    const share = state.screenShare || {};
    const sharePhase = share.phase || 'idle';
    $('screen-strip').hidden = sharePhase === 'idle' && !share.message;
    $('screen-status').textContent = share.message || (sharePhase === 'sharing' && share.mode === 'watch'
      ? `Watching · ${share.recipient} · ${share.count}/${share.limit}`
      : { preparing: 'Checking model capability…', prepared: 'Choose a screen to share.',
        choosing: 'Choosing screen…', sharing: 'Sharing', checking: 'Checking screen…' }[sharePhase] || '');
    $('choose-screen').hidden = sharePhase !== 'prepared';
    $('stop-sharing').hidden = sharePhase === 'idle';
    $('stop-sharing').textContent = share.mode === 'watch' ? 'Stop watching' : 'Stop sharing';
    const google = state.voiceService === 'gemini' && isLive(state);
    $('check-screen').disabled = $('watch-screen').disabled = google || sharePhase !== 'idle';
    $('share-gemini').hidden = !google;
    $('share-gemini').disabled = sharePhase !== 'idle';
    $('screen-note').hidden = !share.note;
    $('screen-note-model').textContent = `Screen · ${share.recipient || ''}`;
    $('screen-note-text').textContent = share.note || '';
    serviceSelect.disabled = Boolean(isLive(state) || state.starting || state.ending || state.dictation?.active);
    serviceSelect.value = isLive(state) ? state.voiceService : selectedVoiceService;
    const usage = $('gemini-usage');
    usage.hidden = !google;
    usage.textContent = state.usage?.totalTokenCount !== undefined
      ? `Last reported use: ${state.usage.totalTokenCount} tokens` : 'Usage unavailable';
    $('voice-review').hidden = !state.voiceReview;
    $('voice-review').textContent = state.voiceReview ? `Review spoken request: ${state.voiceReview}` : '';
    $('use-voice-review').hidden = !state.voiceReview;
    $('use-voice-review').disabled = Boolean(draft.trim());
    if (!expanded) return;
    updateElapsed();
    updateCaptions();
    drawerModel.textContent = `Task & screen model · ${state.taskModel || '—'}`;
    const computer = state.computer || {};
    if (state.computerReady) {
      if (computer.state === 'observing') drawerComputer.textContent = 'Computer Use: Observing' +
        (computer.label ? ` · ${clean(computer.label, 80)}` : '');
      else if (computer.state === 'controlling') drawerComputer.textContent = 'Computer Use: Controlling' +
        (computer.label ? ` · ${clean(computer.label, 80)}` : '');
      else drawerComputer.textContent = 'Computer Use ready';
    } else if (computer.state === 'unavailable') {
      drawerComputer.textContent = `Computer Use unavailable${computer.diagnostic ? ` — ${clean(computer.diagnostic, 180)}` : ''}. Open Settings → Integrations → Computer Use to check setup.`;
    } else {
      drawerComputer.textContent = 'Computer Use off — enable or check it in Settings → Integrations → Computer Use. Text and voice still work.';
    }
    drawerApproval.hidden = !state.pendingApproval;
    reviewButton.hidden = !state.pendingApproval;
    const live = isLive(state);
    muteButton.disabled = !live || state.starting || state.ending || state.voice?.phase === 'connecting';
    muteButton.textContent = state.voice?.muted ? 'Unmute mic' : 'Mute mic';
    muteButton.setAttribute('aria-pressed', String(Boolean(state.voice?.muted)));
    dictateButton.disabled = Boolean(live || state.dictation?.active || state.starting || state.ending || sendingLocal);
    dictateButton.textContent = state.dictation?.active ? 'Dictating…' : 'Dictate';
    clearInkButton.disabled = Boolean(state.ending);
    openChatButton.disabled = false;
    closeButton.disabled = false;
    shortcutSelect.value = state.shortcut?.choice || 'off';
    const shortcutNote = localShortcutMessage || state.shortcut?.message ||
      (state.shortcut?.registered ? `Registered ${state.shortcut.choice}.` :
        state.shortcut?.choice === 'off' ? 'Off — use the tray or sidebar.' : 'Unavailable — use the tray or sidebar.');
    shortcutStatus.textContent = shortcutNote;
    shortcutStatus.dataset.error = String(Boolean(localShortcutMessage || state.shortcut?.unavailable || (state.shortcut?.message && !state.shortcut?.registered)));
    xwaylandToggle.checked = Boolean(state.useXwayland);
    const platform = state.platform || {};
    const baseXwayland = state.useXwayland
      ? `Enabled for the next manual launch (${platform.xwaylandCommand || 'omp-desktop --ozone-platform=x11'}). No automatic relaunch.`
      : platform.wayland
        ? `Native Wayland placement, topmost and click-through ink can be limited by the compositor. If you have XWayland installed, launch \`${platform.xwaylandCommand || 'omp-desktop --ozone-platform=x11'}\`. This affects only Desktop’s next launch and never changes the Linux helper environment.`
        : !platform.display
          ? 'DISPLAY is not set. XWayland screen ink needs an X11 display; restart from a session where DISPLAY is available.'
          : 'Optional for Wayland sessions where screen ink cannot be positioned reliably. Applies only at the next manual launch.';
    xwaylandStatus.textContent = localXwaylandMessage || baseXwayland;
    xwaylandStatus.dataset.error = String(Boolean(localXwaylandMessage));
    emergencyStatus.textContent = state.emergencyStop?.registered
      ? 'Ctrl+Shift+Esc emergency stop: registered while this call window is open.'
      : `Ctrl+Shift+Esc emergency stop: ${state.emergencyStop?.message || 'unavailable. Stop and End remain available in the bar and tray.'}`;
    emergencyStatus.dataset.error = String(!state.emergencyStop?.registered);
  }

  function render() {
    if (!state || (state.open === false && state.unavailable)) {
      root.hidden = true;
      return;
    }
    root.hidden = false;
    const live = isLive(state);
    const dictating = Boolean(state.dictation?.active);
    const error = currentError();
    const status = statusText();
    root.dataset.live = String(live);
    root.dataset.dictating = String(dictating);
    root.dataset.muted = String(Boolean(state.voice?.muted));
    root.dataset.expanded = String(Boolean(state.expanded));
    root.dataset.mode = inputMode;
    input.placeholder = live || dictating ? 'Talk or type' : 'Control computer';
    input.setAttribute('aria-label', live || dictating ? 'Talk or type' : 'Control computer');
    input.disabled = Boolean(state.starting || state.ending);
    input.maxLength = 10000;
    sendButton.hidden = !draft.trim();
    sendButton.disabled = Boolean(state.sending || sendingLocal || state.uncertain || state.sendMode === 'blocked' ||
      state.starting || state.ending);
    const sendText = state.sendMode === 'steer' ? 'Steer' : 'Send';
    sendLabel.textContent = sendText;
    sendButton.setAttribute('aria-label', state.sendMode === 'steer' ? 'Steer current call-owned reply' : 'Send to OMP');
    sendButton.title = state.sendMode === 'steer' ? 'Steer current call-owned reply' : 'Send to OMP';
    micButton.hidden = live || dictating;
    micButton.disabled = Boolean(state.starting || state.ending);
    levelsButton.hidden = !live || dictating;
    levelsButton.disabled = Boolean(state.ending);
    stopButton.hidden = !(live || state.busy || state.activity || state.pendingApproval) || dictating;
    stopButton.disabled = Boolean(state.ending);
    foldButton.hidden = !live;
    orbStop.hidden = !live;
    orbStop.disabled = Boolean(state.ending);
    statusLine.hidden = !status;
    statusLine.textContent = status;
    statusLine.dataset.error = String(Boolean(error));
    updateNote();
    updateDictationTimer();
    updateDrawer();
    updateLevels();
    if (!live && state.folded) {
      state.folded = false;
      void api.expand(false).catch(() => {});
    }
    wasLive = live;
    updateCompact();
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    const prevShare = state?.screenShare;
    const nextShare = next.screenShare;
    if (nextShare?.mode === 'watch' && (prevShare?.note !== nextShare.note ||
        prevShare?.count !== nextShare.count || prevShare?.message !== nextShare.message))
      window.ompScreenMedia.rebaseAfterPaint();
    state = { ...(state || {}), ...next };
    if (next.append && typeof next.append === 'object' &&
        typeof next.append.id === 'string' && typeof next.append.text === 'string') {
      if (next.append.id !== lastAppendId) {
        lastAppendId = next.append.id;
        appendDraft(next.append.text);
      }
    }
    if (state.voice?.error || state.dictation?.error) localError = '';
    render();
  }

  async function callApi(promise, fallback) {
    try {
      const result = await promise;
      return result && typeof result === 'object' ? result : { status: 'error', message: fallback };
    } catch {
      return { status: 'error', message: fallback };
    }
  }
  async function startLiveAction() {
    localError = '';
    lastActivityAt = Date.now();
    localFolded = false;
    const google = selectedVoiceService === 'gemini';
    const result = await callApi(google ? api.startGemini() : api.start(), 'Could not start Live voice.');
    if (result.message && result.status !== 'ready') localError = result.message;
    render();
  }
  async function submitDraft() {
    if (sendingLocal) return;
    const text = input.value;
    if (!text.trim()) {
      localError = 'Enter plain text to send.';
      render();
      return;
    }
    if (text.length > 10000) {
      localError = 'Enter plain text (max 10000 characters).';
      render();
      return;
    }
    sendingLocal = true;
    localError = '';
    lastActivityAt = Date.now();
    render();
    const result = await callApi(api.send(text), 'Could not reach the Live assistant host. Your draft was kept.');
    sendingLocal = false;
    if (result.status === 'admitted') {
      syncDraftValue('');
      localError = '';
    } else if (result.message) {
      localError = result.message;
    } else if (result.status === 'uncertain') {
      localError = 'OMP did not confirm admission. Check the chat before sending again.';
    }
    render();
    if (result.status === 'admitted' && !input.disabled) input.focus();
  }
  async function stopWorkAction() {
    localError = '';
    lastActivityAt = Date.now();
    const result = await callApi(api.stop(), 'Could not stop the call work.');
    if (result.message && result.status === 'error') localError = result.message;
    render();
  }
  async function endLiveAction() {
    localError = '';
    lastActivityAt = Date.now();
    const result = await callApi(api.end(), 'Could not end the Live call.');
    if (result.message && result.status === 'error') localError = result.message;
    localFolded = false;
    render();
  }
  async function muteAction() {
    localError = '';
    const muted = !(state?.voice?.muted);
    const result = await callApi(api.mute(muted), 'Could not change microphone mute.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function dictateAction() {
    localError = '';
    lastActivityAt = Date.now();
    const result = await callApi(api.dictate(), 'Could not start OMP Dictation.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function finishAction() {
    localError = '';
    const result = await callApi(api.finish(), 'OMP Dictation could not finish.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function cancelAction() {
    localError = '';
    const result = await callApi(api.cancel(), 'OMP Dictation could not cancel.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function foldAction() {
    localFolded = true;
    lastActivityAt = Date.now();
    if (state?.expanded) await callApi(api.expand(false), 'Could not fold the Live assistant.');
    render();
  }
  async function expandOrbAction() {
    localFolded = false;
    lastActivityAt = Date.now();
    if (state?.folded) {
      const result = await callApi(api.expand(false), 'Could not expand the Live assistant.');
      if (result.status === 'error' && result.message) localError = result.message;
      else state.folded = false;
    }
    render();
    if (!input.disabled) input.focus();
  }
  async function toggleDrawerAction() {
    localError = '';
    lastActivityAt = Date.now();
    const result = await callApi(api.expand(!Boolean(state?.expanded)), 'Could not change the Live assistant details.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function clearInkAction() {
    localError = '';
    const result = await callApi(api.clearInk(), 'Could not clear screen ink.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function openChatAction() {
    localError = '';
    const result = await callApi(api.openChat(), 'Could not open the OMP chat.');
    if (result.status === 'error' && result.message) localError = result.message;
    render();
  }
  async function closeAction() {
    localError = '';
    await callApi(api.close(), 'Could not close the Live assistant.');
  }

  input.addEventListener('input', () => {
    draft = input.value;
    lastActivityAt = Date.now();
    localError = '';
    render();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void submitDraft();
    }
  });
  input.addEventListener('focus', () => {
    focusInside = true;
    lastActivityAt = Date.now();
    updateCompact();
  });
  root.addEventListener('focusin', () => { focusInside = true; lastActivityAt = Date.now(); updateCompact(); });
  root.addEventListener('focusout', () => {
    setTimeout(() => {
      focusInside = root.contains(document.activeElement);
      updateCompact();
    }, 0);
  });
  root.addEventListener('mouseenter', () => { hover = true; lastActivityAt = Date.now(); updateCompact(); });
  root.addEventListener('mouseleave', () => { hover = false; updateCompact(); });
  document.addEventListener('pointerdown', () => { lastActivityAt = Date.now(); updateCompact(); }, { capture: true });
  document.addEventListener('keydown', event => {
    lastActivityAt = Date.now();
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      inputMode = inputMode === 'voice' ? 'typing' : 'voice';
      if (inputMode === 'typing' && !input.disabled) input.focus();
      render();
      return;
    }
    if (event.key === 'Escape' && !event.defaultPrevented) {
      const now = performance.now();
      if (now - lastEscape <= 1000) {
        lastEscape = 0;
        void stopWorkAction();
      } else lastEscape = now;
    }
  }, { capture: true });
  let lastEscape = 0;

  micButton.addEventListener('click', () => void startLiveAction());
  sendButton.addEventListener('click', () => void submitDraft());
  levelsButton.addEventListener('click', () => void endLiveAction());
  stopButton.addEventListener('click', () => void stopWorkAction());
  orbStop.addEventListener('click', event => { event.stopPropagation(); void stopWorkAction(); });
  foldButton.addEventListener('click', () => void foldAction());
  orbButton.addEventListener('click', () => void expandOrbAction());
  drawerToggle.addEventListener('click', () => void toggleDrawerAction());
  muteButton.addEventListener('click', () => void muteAction());
  endButton.addEventListener('click', () => void endLiveAction());
  dictateButton.addEventListener('click', () => void dictateAction());
  clearInkButton.addEventListener('click', () => void clearInkAction());
  openChatButton.addEventListener('click', () => void openChatAction());
  serviceSelect.addEventListener('change', () => {
    selectedVoiceService = serviceSelect.value === 'gemini' ? 'gemini' : 'omp';
    localError = '';
    render();
  });
  $('use-voice-review').addEventListener('click', () => {
    if (draft.trim() || !state?.voiceReview) return;
    draft = input.value = state.voiceReview;
    input.focus();
    render();
  });
  async function prepareScreen(mode) {
    const result = await callApi(api.prepareScreen(mode, mode === 'gemini' ? '' : $('screen-question').value), 'Screen checks unavailable.');
    localError = result.status === 'ready' ? '' : result.message || 'Screen check unavailable.';
    render();
  }
  $('check-screen').addEventListener('click', () => void prepareScreen('once'));
  $('watch-screen').addEventListener('click', () => void prepareScreen('watch'));
  $('share-gemini').addEventListener('click', () => void prepareScreen('gemini'));
  $('choose-screen').addEventListener('click', () => void window.ompScreenMedia.choose());
  $('stop-sharing').addEventListener('click', () => void callApi(api.stopSharing(), 'Could not stop sharing.'));
  $('choose-model').addEventListener('click', async () => {
    const message = 'Wait for this chat to be ready to change models.';
    const result = await callApi(api.chooseModel(), message);
    localError = result.status === 'ready' ? '' : result.message || message;
    render();
  });
  reviewButton.addEventListener('click', () => void openChatAction());
  closeButton.addEventListener('click', () => void closeAction());
  dictationFinish.addEventListener('click', () => void finishAction());
  dictationCancel.addEventListener('click', () => void cancelAction());
  shortcutSelect.addEventListener('change', async () => {
    localError = '';
    localShortcutMessage = '';
    const result = await callApi(api.setShortcut(shortcutSelect.value), 'Could not change the Live assistant shortcut.');
    if (result.status !== 'ready') localShortcutMessage = result.message || 'That shortcut is unavailable.';
    render();
  });
  xwaylandToggle.addEventListener('change', async () => {
    localError = '';
    localXwaylandMessage = '';
    const result = await callApi(api.setUseXwayland(xwaylandToggle.checked), 'Could not change the screen ink launch preference.');
    if (result.status !== 'ready') {
      localXwaylandMessage = result.message || 'That launch preference is unavailable.';
      xwaylandToggle.checked = Boolean(state?.useXwayland);
    } else {
      localXwaylandMessage = result.message || '';
    }
    render();
  });
  shortcutSelect.addEventListener('pointerdown', event => event.stopPropagation());
  window.addEventListener('focus', () => { focusInside = true; lastActivityAt = Date.now(); updateCompact(); });
  window.addEventListener('blur', () => {
    focusInside = root.contains(document.activeElement);
    hover = false;
    updateCompact();
  });

  api.onState(applyState);
  void api.state().then(applyState).catch(() => { root.hidden = true; });
  setInterval(() => {
    updateCompact();
    updateLevels();
    updateDictationTimer();
    updateElapsed();
  }, 120);
})();
