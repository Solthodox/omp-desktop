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
  const waveforms = Array.from(document.querySelectorAll('.level-bars'), wave => wave.children);
  const envelope = new Float32Array(waveforms[0].length);
  const hangUpButtons = [$('call-hang-up'), $('orb-hang-up')];
  let hangUpPending = false;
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
  const drawerComputer = $('drawer-computer');
  const drawerApproval = $('drawer-approval');
  const reviewButton = $('drawer-review-omp');
  const muteButton = $('drawer-mute');
  const dictateButton = $('drawer-dictate');
  const clearInkButton = $('drawer-clear-ink');
  const openChatButton = $('drawer-open-chat');
  const closeButton = $('drawer-close');
  const captionsDetails = $('captions-details');
  const captionList = $('caption-list');
  const emergencyStatus = $('emergency-status');

  let state = null;
  let draft = '';
  let localFolded = false;
  let localError = '';
  let startPending = false;
  let actionPending = false;
  let inputMode = 'voice';
  let lastActivityAt = Date.now();
  let hover = false;
  let focusInside = false;
  let lastAppendId = '';
  let sendingLocal = false;
  let callStartedAt = 0;
  let wasLive = false;
  let captionSignature = '';
  let tickTimer = null;
  let lastElapsedText = '';
  let lastDictationTimerText = '';
  let waveformFlat = false;
  const lastAmplitudes = new Array(envelope.length).fill('');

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
  function voicePhase(s) {
    if (s.ending) return 'ending';
    if (s.starting) return 'confirming';
    if (s.voice?.phase === 'connecting') return 'connecting';
    if (s.voice?.active && s.voice.muted) return 'muted';
    if (s.voice?.active) return s.voice.phase === 'speaking' ? 'speaking' : s.voice.phase === 'working' ? 'working' : 'listening';
    if (startPending) return 'confirming';
    if (s.voice?.phase === 'error' || currentError()) return 'error';
    return 'idle';
  }
  function voiceLabel() {
    const phase = voicePhase(state);
    const provider = ((isLive(state) && !state.starting ? state.voiceService : state.preferredVoiceService) === 'gemini') ? 'Gemini Live' : 'OMP Live';
    const label = { idle: 'Mic off', confirming: 'Waiting for microphone consent', connecting: 'Connecting',
      listening: 'Listening', muted: 'Mic muted', error: 'Error', ending: 'Ending', working: 'Working', speaking: 'Speaking' }[phase];
    return `${provider} · ${label}`;
  }
  function statusText() {
    if (!state) return '';
    if (voicePhase(state) === 'confirming') return voiceLabel();
    if (state.ending) return 'Ending…';
    const error = currentError();
    if (error) return `Error: ${error}`;
    if (state.dictation?.active) {
      if (state.dictation.state === 'starting') return 'Starting microphone and speech model…';
      if (state.dictation.state === 'transcribing') return 'Transcribing…';
    }
    if (sendingLocal || state.sending) return 'Sending…';
    if (state.uncertain) return 'OMP did not confirm admission. Check the chat before sending from Live again.';
    if (state.pendingApproval) return 'Approval waiting in OMP.';
    return voiceLabel();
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
    if (s.starting) return 'Confirm microphone';
    if (s.voice?.phase === 'connecting') return 'Connecting';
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
      state.ending || hangUpPending || state.expanded || hover || focusInside || document.activeElement === input);
    const auto = live && !blockers && Date.now() - lastActivityAt >= 2800;
    const compact = Boolean(explicit || auto);
    root.dataset.compact = String(compact);
    const label = compactText();
    if (orbLabel.textContent !== label) orbLabel.textContent = label;
    orbStop.hidden = !live;
    orbStop.disabled = Boolean(state.ending);
  }
  function paintWaveform() {
    const center = (envelope.length - 1) / 2;
    let allZero = true;
    for (let i = 0; i < envelope.length; i++) {
      if (envelope[i] !== 0) allZero = false;
      const taper = 1 - Math.abs(i - center) * .16;
      const scale = (.14 + .86 * taper * envelope[i]).toFixed(2);
      if (lastAmplitudes[i] !== scale) {
        lastAmplitudes[i] = scale;
        for (const bars of waveforms) bars[i].style.setProperty('--amplitude', scale);
      }
    }
    waveformFlat = allZero;
  }
  function updateLevels() {
    if (!state?.voice?.active || state.ending || hangUpPending) return;
    const levels = state.levels;
    const age = levels?.at ? Date.now() - levels.at : Infinity;
    const decay = Math.max(0, 1 - Math.max(0, age - 180) / 480);
    const inputLevel = state.voice.muted ? 0 : Number(levels?.input) || 0;
    const outputLevel = Number(levels?.output) || 0;
    // Scroll recent amplitude samples. No oscillation when neither side is audible.
    envelope.copyWithin(0, 1);
    envelope[envelope.length - 1] = Math.sqrt(Math.min(1, Math.max(0, inputLevel, outputLevel) * decay));
    paintWaveform();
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
    const nextTimer = formatTime(seconds * 1000);
    if (lastDictationTimerText !== nextTimer) {
      lastDictationTimerText = nextTimer;
      dictationTimer.textContent = nextTimer;
    }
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
    const nextElapsed = `Elapsed ${formatTime(callStartedAt ? Date.now() - callStartedAt : 0)}`;
    if (lastElapsedText !== nextElapsed) {
      lastElapsedText = nextElapsed;
      drawerElapsed.textContent = nextElapsed;
    }
  }
  function stopTickTimer() {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }
  function syncTickTimer() {
    const shouldRun = Boolean(state && (isLive(state) || state.dictation?.active));
    if (shouldRun && tickTimer === null) {
      tickTimer = setInterval(() => {
        updateCompact();
        updateLevels();
        updateDictationTimer();
        updateElapsed();
      }, 120);
    } else if (!shouldRun) {
      stopTickTimer();
    }
  }
  function updateDrawer() {
    if (!state) return;
    const expanded = Boolean(state.expanded);
    drawer.hidden = !expanded;
    drawerToggle.setAttribute('aria-expanded', String(expanded));
    drawerToggle.title = expanded ? 'Hide Live assistant details' : 'Live assistant details';
    drawerToggle.setAttribute('aria-label', expanded ? 'Hide Live assistant details' : 'Live assistant details');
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
    muteButton.disabled = actionPending || !live || state.starting || state.ending || state.voice?.phase === 'connecting';
    muteButton.textContent = state.voice?.muted ? 'Unmute mic' : 'Mute mic';
    muteButton.setAttribute('aria-pressed', String(Boolean(state.voice?.muted)));
    dictateButton.disabled = Boolean(live || state.dictation?.active || state.starting || state.ending || sendingLocal);
    dictateButton.textContent = state.dictation?.active ? 'Dictating…' : 'Dictate';
    clearInkButton.disabled = Boolean(state.ending);
    openChatButton.disabled = false;
    closeButton.disabled = false;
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
    root.dataset.voicePhase = voicePhase(state);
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
    micButton.disabled = Boolean(startPending || state.starting || state.ending);
    micButton.title = state.preferredVoiceService === 'gemini' ? 'Start Gemini Live voice' : 'Start OMP Live voice';
    micButton.setAttribute('aria-label', micButton.title);
    levelsButton.hidden = !live || dictating;
    levelsButton.disabled = actionPending || state.ending || !state.voice?.active;
    levelsButton.title = state.voice?.muted ? 'Unmute mic' : 'Mute mic';
    levelsButton.setAttribute('aria-label', levelsButton.title);
    levelsButton.setAttribute('aria-pressed', String(Boolean(state.voice?.muted)));
    for (const button of hangUpButtons) {
      button.hidden = !(live || state.voice?.error || state.ending);
      button.disabled = Boolean(state.starting || state.ending || hangUpPending);
    }
    stopButton.hidden = !(live || state.busy || state.activity || state.pendingApproval) || dictating;
    stopButton.disabled = Boolean(state.ending);
    foldButton.hidden = !live;
    orbStop.hidden = !live;
    orbStop.disabled = Boolean(state.ending);
    statusLine.hidden = !status;
    if (statusLine.textContent !== status) statusLine.textContent = status;
    statusLine.title = status;
    statusLine.dataset.error = String(Boolean(error));
    updateNote();
    updateDictationTimer();
    updateElapsed();
    updateDrawer();
    if (!state.voice?.active || state.ending || hangUpPending) {
      if (!waveformFlat) {
        envelope.fill(0);
        paintWaveform();
      }
    }
    if (!live && state.folded) {
      state.folded = false;
      void api.expand(false).catch(() => {});
    }
    wasLive = live;
    updateCompact();
    syncTickTimer();
  }

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    if (Object.keys(next).length === 1 && Object.hasOwn(next, 'levels') &&
        next.levels && typeof next.levels === 'object') {
      if (!state) return;
      state.levels = next.levels;
      return;
    }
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
    if (startPending || isLive(state) || state.ending || state.dictation?.active) return;
    const google = state.preferredVoiceService === 'gemini';
    startPending = true;
    render();
    const result = await callApi(google ? api.startGemini() : api.start(), 'Could not start Live voice.');
    startPending = false;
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
    if (hangUpPending || state?.starting || state?.ending) return;
    const restoreFocus = hangUpButtons.includes(document.activeElement);
    hangUpPending = true;
    localError = '';
    lastActivityAt = Date.now();
    render();
    const result = await callApi(api.end(), 'Could not end the Live call.');
    hangUpPending = false;
    if (result.message && result.status === 'error') localError = result.message;
    localFolded = false;
    render();
    if (restoreFocus && !micButton.hidden && !micButton.disabled) micButton.focus();
  }
  async function muteAction() {
    localError = '';
    if (actionPending || !state?.voice?.active || state.ending) return;
    actionPending = true;
    render();
    const muted = !(state?.voice?.muted);
    const result = await callApi(api.mute(muted), 'Could not change microphone mute.');
    actionPending = false;
    if (result.status !== 'ready' && result.message) localError = result.message;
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
  levelsButton.addEventListener('click', () => void muteAction());
  stopButton.addEventListener('click', () => void stopWorkAction());
  orbStop.addEventListener('click', event => { event.stopPropagation(); void stopWorkAction(); });
  foldButton.addEventListener('click', () => void foldAction());
  orbButton.addEventListener('click', () => void expandOrbAction());
  drawerToggle.addEventListener('click', () => void toggleDrawerAction());
  muteButton.addEventListener('click', () => void muteAction());
  for (const button of hangUpButtons) button.addEventListener('click', () => void endLiveAction());
  dictateButton.addEventListener('click', () => void dictateAction());
  clearInkButton.addEventListener('click', () => void clearInkAction());
  openChatButton.addEventListener('click', () => void openChatAction());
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
  window.addEventListener('focus', () => { focusInside = true; lastActivityAt = Date.now(); updateCompact(); });
  window.addEventListener('blur', () => {
    focusInside = root.contains(document.activeElement);
    hover = false;
    updateCompact();
  });

  window.addEventListener('pagehide', stopTickTimer);
  api.onState(applyState);
  void api.state().then(initial => { if (!state) applyState(initial); }).catch(() => {
    if (!state) root.hidden = true;
    stopTickTimer();
  });
})();
